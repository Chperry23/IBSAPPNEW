const fs = require('fs');
const path = require('path');
const os = require('os');
const { launchCdpBrowser } = require('./cdp-pdf');

const CHROME_CANDIDATES = (() => {
  if (os.platform() === 'win32') {
    return [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      path.join(os.homedir(), 'AppData\\Local\\Google\\Chrome\\Application\\chrome.exe'),
      // Edge ships with Windows 10/11, so every tablet has at least this one.
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    ];
  }
  if (os.platform() === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ];
  }
  return ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium-browser', '/usr/bin/chromium', '/snap/bin/chromium'];
})();

function findChromeSync() {
  const override = process.env.CABINET_PM_CHROME_PATH;
  if (override && fs.existsSync(override)) return override;
  return CHROME_CANDIDATES.find((p) => fs.existsSync(p));
}

async function findChrome() {
  const found = findChromeSync();
  if (found) console.log(`🌐 Found Chrome/Edge at: ${found}`);
  else console.log('❌ No Chrome or Edge found. Install Microsoft Edge or Google Chrome to print PDF reports.');
  return found;
}

/** True when this machine has a browser the app can print reports with. */
function pdfSupported() {
  return Boolean(findChromeSync());
}

/** Reports are HTML we already built. Chrome must not reach the internet to print them. */
const PDF_BROWSER_ARGS = [
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu',
  '--disable-background-networking',
  '--disable-component-update',
  '--disable-sync',
  '--no-first-run',
  '--disable-extensions',
  '--allow-file-access-from-files',
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
];

function pdfRequestIsLocal(url) {
  return !/^https?:/i.test(String(url || ''));
}

/** Load report HTML into a PDF page with all web requests refused. */
async function setOfflinePdfContent(page, html, timeout = 60000) {
  await page.setContentOffline(html, timeout);
}

// One headless Chrome is kept open between reports (starting it takes about
// two seconds) and closed after a few idle minutes. Jobs run one at a time so
// two reports cannot fight over memory on a tablet.
const PDF_IDLE_CLOSE_MS = 3 * 60 * 1000;
let pdfBrowserPromise = null;
let pdfIdleTimer = null;
let pdfQueue = Promise.resolve();

async function getPdfBrowser() {
  if (pdfBrowserPromise) {
    const existing = await pdfBrowserPromise.catch(() => null);
    if (existing && existing.isConnected()) return existing;
    pdfBrowserPromise = null;
  }
  pdfBrowserPromise = launchCdpBrowser(await findChrome(), PDF_BROWSER_ARGS);
  pdfBrowserPromise.catch(() => { pdfBrowserPromise = null; });
  return pdfBrowserPromise;
}

function scheduleIdleClose() {
  if (pdfIdleTimer) clearTimeout(pdfIdleTimer);
  pdfIdleTimer = setTimeout(async () => {
    pdfIdleTimer = null;
    const browser = pdfBrowserPromise ? await pdfBrowserPromise.catch(() => null) : null;
    pdfBrowserPromise = null;
    if (browser) await browser.close().catch(() => {});
  }, PDF_IDLE_CLOSE_MS);
  if (typeof pdfIdleTimer.unref === 'function') pdfIdleTimer.unref();
}

/** Close the shared PDF browser now (app shutdown). */
async function closePdfBrowser() {
  if (pdfIdleTimer) { clearTimeout(pdfIdleTimer); pdfIdleTimer = null; }
  const browser = pdfBrowserPromise ? await pdfBrowserPromise.catch(() => null) : null;
  pdfBrowserPromise = null;
  if (browser) await browser.close().catch(() => {});
}

/**
 * Run fn(page) on the shared PDF browser and return its result.
 * page.setContentOffline(html) and page.pdf(options) match the old Puppeteer calls.
 * A crashed or closed browser is relaunched once.
 */
function withPdfPage(fn) {
  const job = pdfQueue.then(async () => {
    if (pdfIdleTimer) { clearTimeout(pdfIdleTimer); pdfIdleTimer = null; }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const browser = await getPdfBrowser();
      let page;
      try {
        page = await browser.newPage();
        return await fn(page);
      } catch (err) {
        const lost = !browser.isConnected() || /Chrome closed|not running|Target closed|No target/i.test(String(err && err.message));
        if (attempt === 0 && lost) {
          pdfBrowserPromise = null;
          await browser.close().catch(() => {});
          page = null;
          continue;
        }
        throw err;
      } finally {
        if (page) await page.close().catch(() => {});
      }
    }
    throw new Error('Could not start Chrome for the PDF');
  });
  pdfQueue = job.then(() => scheduleIdleClose(), () => scheduleIdleClose());
  return job;
}

module.exports = {
  findChrome,
  findChromeSync,
  pdfSupported,
  PDF_BROWSER_ARGS,
  pdfRequestIsLocal,
  setOfflinePdfContent,
  withPdfPage,
  closePdfBrowser,
};
