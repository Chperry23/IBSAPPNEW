/**
 * Print HTML to PDF with the Chrome or Edge already on the tablet, talking to
 * it over the DevTools pipe (fd 3 / fd 4). No npm browser library is needed,
 * so report printing does not depend on the Node version the app runs on.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const COMMAND_TIMEOUT_MS = 60 * 1000;

const PAPER = {
  Letter: { width: 8.5, height: 11 },
  Legal: { width: 8.5, height: 14 },
  A4: { width: 8.27, height: 11.69 },
};

/** '0.5in' | '12mm' | '1cm' | '48px' | number (px) -> inches */
function toInches(value, fallback = 0.4) {
  if (value == null || value === '') return fallback;
  if (typeof value === 'number') return value / 96;
  const m = String(value).trim().match(/^([\d.]+)\s*(in|mm|cm|px)?$/i);
  if (!m) return fallback;
  const n = parseFloat(m[1]);
  switch ((m[2] || 'px').toLowerCase()) {
    case 'in': return n;
    case 'mm': return n / 25.4;
    case 'cm': return n / 2.54;
    default: return n / 96;
  }
}

/** Puppeteer-style page.pdf() options -> Page.printToPDF params. */
function printParams(options = {}) {
  const paper = PAPER[options.format] || PAPER.Letter;
  const margin = options.margin || {};
  return {
    printBackground: options.printBackground !== false,
    landscape: Boolean(options.landscape),
    paperWidth: paper.width,
    paperHeight: paper.height,
    marginTop: toInches(margin.top),
    marginBottom: toInches(margin.bottom),
    marginLeft: toInches(margin.left),
    marginRight: toInches(margin.right),
    displayHeaderFooter: Boolean(options.displayHeaderFooter),
    headerTemplate: options.headerTemplate || '<span></span>',
    footerTemplate: options.footerTemplate || '<span></span>',
    preferCSSPageSize: false,
    transferMode: 'ReturnAsStream',
  };
}

class CdpBrowser {
  constructor(child, profileDir) {
    this.child = child;
    this.profileDir = profileDir;
    this.nextId = 0;
    this.pending = new Map();
    this.listeners = new Set();
    this.connected = true;
    this.buffer = '';
    this.writer = child.stdio[3];
    const reader = child.stdio[4];
    reader.setEncoding('utf8');
    reader.on('data', (chunk) => this.onData(chunk));
    const lost = (reason) => {
      if (!this.connected) return;
      this.connected = false;
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(new Error(`Chrome closed (${reason})`));
      }
      this.pending.clear();
    };
    child.on('exit', (code) => lost(`exit ${code}`));
    child.on('error', (err) => lost(err.message));
    reader.on('close', () => lost('pipe closed'));
    this.writer.on('error', () => lost('pipe error'));
  }

  isConnected() {
    return this.connected;
  }

  onData(chunk) {
    this.buffer += chunk;
    let end;
    while ((end = this.buffer.indexOf('\0')) !== -1) {
      const raw = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 1);
      let msg;
      try { msg = JSON.parse(raw); } catch (_) { continue; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id);
        clearTimeout(timer);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || 'Chrome command failed'));
        else resolve(msg.result || {});
      } else if (msg.method) {
        for (const listener of this.listeners) listener(msg);
      }
    }
  }

  send(method, params = {}, sessionId, timeout = COMMAND_TIMEOUT_MS) {
    if (!this.connected) return Promise.reject(new Error('Chrome is not running'));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Chrome did not answer ${method} in ${Math.round(timeout / 1000)} s`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.writer.write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
    });
  }

  /** Resolve on the first event matching method (and sessionId when given). */
  waitFor(method, sessionId, timeout) {
    return new Promise((resolve, reject) => {
      const listener = (msg) => {
        if (msg.method !== method || (sessionId && msg.sessionId !== sessionId)) return;
        clearTimeout(timer);
        this.listeners.delete(listener);
        resolve(msg.params || {});
      };
      const timer = setTimeout(() => {
        this.listeners.delete(listener);
        reject(new Error(`Timed out waiting for ${method}`));
      }, timeout);
      this.listeners.add(listener);
    });
  }

  on(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async newPage() {
    const { targetId } = await this.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    return new CdpPage(this, targetId, sessionId);
  }

  async close() {
    if (this.connected) {
      await this.send('Browser.close', {}, undefined, 5000).catch(() => {});
    }
    await new Promise((resolve) => {
      if (this.child.exitCode != null) return resolve();
      const timer = setTimeout(() => {
        try { this.child.kill(); } catch (_) { /* gone */ }
        resolve();
      }, 3000);
      this.child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
    try { fs.rmSync(this.profileDir, { recursive: true, force: true }); } catch (_) { /* still locked */ }
  }
}

class CdpPage {
  constructor(browser, targetId, sessionId) {
    this.browser = browser;
    this.targetId = targetId;
    this.sessionId = sessionId;
    this.htmlFile = null;
    this.offFetch = null;
  }

  send(method, params, timeout) {
    return this.browser.send(method, params, this.sessionId, timeout);
  }

  /**
   * Load report HTML with every http(s) request refused, so a report can
   * never wait on the internet. Data: URIs (logo, photos) still load.
   */
  async setContentOffline(html, timeout = COMMAND_TIMEOUT_MS) {
    this.offFetch = this.browser.on((msg) => {
      if (msg.method !== 'Fetch.requestPaused' || msg.sessionId !== this.sessionId) return;
      this.send('Fetch.failRequest', { requestId: msg.params.requestId, errorReason: 'BlockedByClient' }).catch(() => {});
    });
    await this.send('Fetch.enable', { patterns: [{ urlPattern: 'http://*' }, { urlPattern: 'https://*' }] });
    await this.send('Page.enable');
    this.htmlFile = path.join(os.tmpdir(), `cabinetpm-report-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.html`);
    fs.writeFileSync(this.htmlFile, html, 'utf8');
    const loaded = this.browser.waitFor('Page.loadEventFired', this.sessionId, timeout);
    await this.send('Page.navigate', { url: `file:///${this.htmlFile.replace(/\\/g, '/')}` }, timeout);
    await loaded;
  }

  async pdf(options = {}) {
    const timeout = options.timeout || 15 * 60 * 1000;
    const { stream } = await this.send('Page.printToPDF', printParams(options), timeout);
    const chunks = [];
    for (;;) {
      const part = await this.send('IO.read', { handle: stream, size: 4 * 1024 * 1024 }, timeout);
      if (part.data) chunks.push(Buffer.from(part.data, part.base64Encoded ? 'base64' : 'utf8'));
      if (part.eof) break;
    }
    await this.send('IO.close', { handle: stream }).catch(() => {});
    return Buffer.concat(chunks);
  }

  async close() {
    if (this.offFetch) this.offFetch();
    await this.browser.send('Target.closeTarget', { targetId: this.targetId }).catch(() => {});
    if (this.htmlFile) {
      try { fs.unlinkSync(this.htmlFile); } catch (_) { /* already gone */ }
    }
  }
}

/** Start headless Chrome/Edge with a throwaway profile. */
async function launchCdpBrowser(executablePath, extraArgs = []) {
  if (!executablePath) throw new Error('Chrome or Microsoft Edge was not found on this tablet');
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cabinetpm-pdf-'));
  const child = spawn(executablePath, [
    '--headless=new',
    '--remote-debugging-pipe',
    `--user-data-dir=${profileDir}`,
    '--no-default-browser-check',
    ...extraArgs,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], windowsHide: true });
  const browser = new CdpBrowser(child, profileDir);
  // First command doubles as a startup check.
  await browser.send('Browser.getVersion', {}, undefined, 30000);
  return browser;
}

module.exports = { launchCdpBrowser, printParams, toInches };
