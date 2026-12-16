/*
 * Helpers for the API route handlers in server-tablet.js (Team C, server routes).
 *
 * - promisified sqlite3 calls (run/get/all)
 * - withTransaction(): sync-schema's queued BEGIN IMMEDIATE ... COMMIT/ROLLBACK
 * - softDeleteInTx()/markDeleted(): soft deletes inside a route transaction
 * - HttpError + sendError(): consistent 400/404/409/423/500 responses
 * - session lock helpers: a completed session is read-only (HTTP 423)
 * - ensureRouteColumns(): idempotent ADD COLUMN for columns the routes need
 *   (fallback in case the startup schema does not create them yet)
 * - esc()/escapeDeep(): HTML escaping for PDF templates
 * - createPdfRenderer(): one shared, lazily launched Chromium for all PDF routes
 */
'use strict';

const crypto = require('crypto');

// ---------------------------------------------------------------------------
// time / ids
// ---------------------------------------------------------------------------
const nowIso = () => new Date().toISOString();
const newUuid = () => crypto.randomUUID();

// SQL expression that yields a random RFC 4122 v4 UUID (for INSERT ... SELECT).
const SQL_UUID = "(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || " +
  "substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', 1 + (abs(random()) % 4), 1) || " +
  "substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6))))";

// `deleted` filter used by every read of user data.
const LIVE = (alias) => `COALESCE(${alias ? alias + '.' : ''}deleted, 0) = 0`;

// ---------------------------------------------------------------------------
// promisified sqlite3
// ---------------------------------------------------------------------------
function run(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
      if (err) reject(err);
      else resolve({ lastID: this.lastID, changes: this.changes });
    });
  });
}
function get(db, sql, params = []) {
  return new Promise((resolve, reject) => db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row))));
}
function all(db, sql, params = []) {
  return new Promise((resolve, reject) => db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || []))));
}

// ---------------------------------------------------------------------------
// transactions
// ---------------------------------------------------------------------------
// node-sqlite3 uses ONE connection per Database object, so two overlapping
// BEGINs fail with "cannot start a transaction within a transaction". Route
// transactions therefore go through the SAME per-db queue as the sync engine:
// sync-schema.js (Team A) exports withTransaction(db, fn), which queues every
// transaction/VACUUM it starts. Inside fn, never call anything that queues another
// transaction (softDeleteCascade, R.withTransaction): it would wait forever.
// Use softDeleteInTx() there instead.
const syncSchema = () => require('./sync-schema'); // lazy: sync-schema may require this file

function withTransaction(db, fn) {
  return syncSchema().withTransaction(db, fn);
}

// Soft delete with cascade, for use INSIDE withTransaction (sync-schema's
// softDeleteCascadeNoTx). Returns { deleted: {table: count} }.
async function softDeleteInTx(db, table, id) {
  const r = await syncSchema().softDeleteCascadeNoTx(db, table, id);
  return { deleted: (r && r.deleted) || {} };
}

// Soft delete of the rows of `table` matching `whereSql` WITHOUT the cascade map
// (used where a cascade would be wrong, e.g. completed-session history, see the
// node routes). Same marks as softDeleteCascade: deleted=1, synced=0, updated_at,
// and deleted_by (cascade root tag) when the sync schema has that column.
async function markDeleted(db, table, whereSql, params, tag) {
  const cols = await tableColumns(db, table);
  const sets = ['deleted = 1'];
  const p = [];
  if (cols.has('synced')) sets.push('synced = 0');
  if (cols.has('updated_at')) { sets.push('updated_at = ?'); p.push(nowIso()); }
  if (cols.has('deleted_by') && tag) { sets.push('deleted_by = COALESCE(deleted_by, ?)'); p.push(tag); }
  const r = await run(db, `UPDATE ${table} SET ${sets.join(', ')} WHERE COALESCE(deleted, 0) = 0 AND (${whereSql})`, [...p, ...params]);
  return r.changes;
}

// ---------------------------------------------------------------------------
// errors
// ---------------------------------------------------------------------------
class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra || {};
  }
}
const badRequest = (msg, extra) => new HttpError(400, msg, extra);
const notFound = (msg) => new HttpError(404, msg || 'Not found');
const conflict = (msg, extra) => new HttpError(409, msg, extra);

function isUniqueError(err) {
  return !!err && (err.code === 'SQLITE_CONSTRAINT' || err.code === 'SQLITE_CONSTRAINT_UNIQUE') &&
    /UNIQUE/i.test(String(err.message));
}

function sendError(res, err, label, uniqueMessage) {
  if (err instanceof HttpError) {
    return res.status(err.status).json({ success: false, error: err.message, ...err.extra });
  }
  if (isUniqueError(err)) {
    return res.status(409).json({ success: false, error: uniqueMessage || 'Record already exists' });
  }
  console.error(`${label}:`, err);
  return res.status(500).json({ success: false, error: 'Database error' });
}

// ---------------------------------------------------------------------------
// validation helpers
// ---------------------------------------------------------------------------
const isNonEmptyString = (v) => typeof v === 'string' && v.trim().length > 0;
function requireString(body, key, label) {
  const v = body ? body[key] : undefined;
  if (!isNonEmptyString(v)) throw badRequest(`${label || key} is required`);
  return v.trim();
}
const has = (obj, key) => obj != null && Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined;

// Builds "a = ?, b = ?" for the keys of `fields` that are present in `body`.
// fields: { column: (value) => dbValue | undefined (identity if true) }
function buildPartialSet(body, fields) {
  const sets = [];
  const params = [];
  for (const [col, conv] of Object.entries(fields)) {
    if (!has(body, col)) continue;
    const v = typeof conv === 'function' ? conv(body[col]) : body[col];
    sets.push(`${col} = ?`);
    params.push(v);
  }
  return { sets, params };
}

// ---------------------------------------------------------------------------
// completed-session lock (API-09)
// ---------------------------------------------------------------------------
const SESSION_LOCKED_STATUS = 423;
function sessionLockedError(what) {
  return new HttpError(SESSION_LOCKED_STATUS,
    `Cannot ${what || 'modify this data'} - session is completed`, {
      code: 'SESSION_COMPLETED',
      message: 'This session has been completed and is read-only. Reopen it or create a new session to make changes.',
    });
}

async function getLiveSession(db, sessionId) {
  if (sessionId === undefined || sessionId === null || sessionId === '') return null;
  return get(db, `SELECT * FROM sessions WHERE id = ? AND ${LIVE()}`, [sessionId]);
}

// Throws 404 if the session does not exist (or is deleted), 423 if completed.
async function assertSessionWritable(db, sessionId, what) {
  const s = await getLiveSession(db, sessionId);
  if (!s) throw notFound('Session not found');
  if (s.status === 'completed') throw sessionLockedError(what);
  return s;
}

// ---------------------------------------------------------------------------
// Columns the routes need. ADDED ONLY IF MISSING (idempotent). The startup
// schema (Team B) and ensureSyncSchema (Team A) own these columns; this is a
// fallback so the routes work on a DB created by an older build either way.
// ---------------------------------------------------------------------------
const ROUTE_COLUMNS = [
  // UI-17 customer contact fields
  ['customers', 'contact_person', 'TEXT'],
  ['customers', 'email', 'TEXT'],
  ['customers', 'phone', 'TEXT'],
  ['customers', 'address', 'TEXT'],
  // API-01 cabinet columns used by create/save
  ['cabinets', 'cabinet_type', "TEXT DEFAULT 'cabinet'"],
  ['cabinets', 'cabinet_location', 'TEXT'],
  ['cabinets', 'workstations', "TEXT DEFAULT '[]'"],
  ['cabinets', 'location_id', 'TEXT'],
  // API-02 I&I child tables
  ['session_ii_equipment', 'session_id', 'TEXT'],
  ['session_ii_checklist', 'session_id', 'TEXT'],
  ['session_ii_equipment_used', 'session_id', 'TEXT'],
  // sync columns the routes read/write (soft delete filter, uuid on insert)
];
const SYNC_COLUMN_TABLES = [
  'customers', 'sessions', 'cabinets', 'nodes', 'cabinet_names', 'session_node_maintenance',
  'session_node_tracker', 'session_diagnostics', 'session_pm_notes', 'session_node_snapshots',
  'session_ii_documents', 'session_ii_equipment', 'session_ii_checklist', 'session_ii_equipment_used',
];
for (const t of SYNC_COLUMN_TABLES) {
  ROUTE_COLUMNS.push([t, 'uuid', 'TEXT'], [t, 'synced', 'INTEGER DEFAULT 0'], [t, 'deleted', 'INTEGER DEFAULT 0'], [t, 'updated_at', 'TEXT']);
}

const tableColumnsCache = new Map();
async function tableColumns(db, table) {
  if (!tableColumnsCache.has(table)) {
    const cols = await all(db, `PRAGMA table_info(${table})`);
    tableColumnsCache.set(table, new Set(cols.map((c) => c.name)));
  }
  return tableColumnsCache.get(table);
}

// SET fragment that revives a soft-deleted row in an upsert: deleted = 0 and, when
// the sync schema has it, deleted_by = NULL (the cascade tag must not outlive the delete).
// Uses the column cache primed by ensureRouteColumns (runs before every /api request).
function reviveSet(table) {
  const cols = tableColumnsCache.get(table);
  return cols && cols.has('deleted_by') ? 'deleted = 0, deleted_by = NULL' : 'deleted = 0';
}

let routeColumnsPromise = null;
function ensureRouteColumns(db) {
  if (!routeColumnsPromise) {
    routeColumnsPromise = (async () => {
      const added = [];
      for (const [table, col, type] of ROUTE_COLUMNS) {
        const cols = new Set((await all(db, `PRAGMA table_info(${table})`)).map((c) => c.name));
        if (cols.size === 0 || cols.has(col)) continue; // table missing or column present
        try {
          await run(db, `ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
          added.push(`${table}.${col}`);
        } catch (err) {
          if (!/duplicate column/i.test(String(err.message))) throw err;
        }
      }
      tableColumnsCache.clear();
      for (const t of SYNC_COLUMN_TABLES) await tableColumns(db, t); // primes reviveSet()
      if (added.length) console.log(`[routes] added missing columns: ${added.join(', ')}`);
      return added;
    })().catch((err) => {
      routeColumnsPromise = null; // retry on next request
      throw err;
    });
  }
  return routeColumnsPromise;
}

// ---------------------------------------------------------------------------
// HTML escaping for PDF templates (API-19 / SEC-09)
// ---------------------------------------------------------------------------
const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
function esc(v) {
  if (v === null || v === undefined) return '';
  return String(v).replace(/[&<>"']/g, (c) => ESC_MAP[c]);
}
// Returns a copy in which every string (recursively) is HTML-escaped.
// Numbers/booleans/null keep their type so template logic keeps working.
function escapeDeep(value) {
  if (typeof value === 'string') return esc(value);
  if (Array.isArray(value)) return value.map(escapeDeep);
  if (value && typeof value === 'object' && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = escapeDeep(v);
    return out;
  }
  return value;
}

// Safe filename fragment for Content-Disposition.
const fileSafe = (s, repl = '-') => String(s || 'report').replace(/[^a-zA-Z0-9]/g, repl);

// ---------------------------------------------------------------------------
// Shared PDF renderer (API-26 / PERF-08)
// ---------------------------------------------------------------------------
function createPdfRenderer({ puppeteer, findChrome, maxConcurrentPages = 2, idleCloseMs = 5 * 60 * 1000 }) {
  let browserPromise = null;
  let chromePathPromise = null;
  let active = 0;
  const waiters = [];
  let idleTimer = null;

  const launchArgs = ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu'];

  async function launch() {
    if (!chromePathPromise) chromePathPromise = Promise.resolve(findChrome()).catch(() => undefined);
    const executablePath = await chromePathPromise;
    // pipe transport: Chromium exits when the server process goes away. Puppeteer's own
    // signal handlers are off: its SIGTERM/SIGHUP handler only closes the browser and
    // would keep the server from exiting; hookSignals() kills Chromium and re-raises.
    const browser = await puppeteer.launch({
      headless: 'new', args: launchArgs, executablePath, timeout: 60000, pipe: true,
      handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
    });
    hookSignals();
    browser.on('disconnected', () => { if (browserPromise && browserPromise.__browser === browser) browserPromise = null; });
    return browser;
  }

  async function getBrowser() {
    if (browserPromise) {
      const b = await browserPromise.catch(() => null);
      if (b && b.isConnected()) return b;
      browserPromise = null;
    }
    const p = launch();
    browserPromise = p;
    try {
      const b = await p;
      p.__browser = b;
      return b;
    } catch (err) {
      if (browserPromise === p) browserPromise = null;
      throw err;
    }
  }

  async function acquire() {
    if (active < maxConcurrentPages) { active++; return; }
    await new Promise((resolve) => waiters.push(resolve));
    active++;
  }
  function release() {
    active--;
    const next = waiters.shift();
    if (next) next();
    scheduleIdleClose();
  }
  function scheduleIdleClose() {
    if (idleTimer) clearTimeout(idleTimer);
    if (!idleCloseMs) return;
    idleTimer = setTimeout(() => {
      if (active === 0 && waiters.length === 0) close().catch(() => {});
    }, idleCloseMs);
    if (idleTimer.unref) idleTimer.unref();
  }

  async function close() {
    const p = browserPromise;
    browserPromise = null;
    if (p) {
      const b = await p.catch(() => null);
      if (b) await b.close().catch(() => {});
    }
  }

  // Renders HTML to a PDF buffer. JavaScript is disabled and every request
  // that is not a data: URL is blocked, so injected markup cannot fetch anything.
  async function render(html, pdfOptions, { timeout = 120000 } = {}) {
    await acquire();
    let page = null;
    try {
      let browser = await getBrowser();
      try {
        page = await browser.newPage();
      } catch (err) {
        // browser died between the check and newPage: relaunch once
        browserPromise = null;
        browser = await getBrowser();
        page = await browser.newPage();
      }
      page.setDefaultTimeout(timeout);
      await page.setJavaScriptEnabled(false);
      await page.setRequestInterception(true);
      page.on('request', (r) => {
        const u = r.url();
        if (u.startsWith('data:') || u === 'about:blank') r.continue().catch(() => {});
        else r.abort().catch(() => {});
      });
      await page.setContent(html, { waitUntil: 'load', timeout });
      return await page.pdf({ ...pdfOptions, timeout });
    } finally {
      if (page) await page.close().catch(() => {});
      release();
    }
  }

  function killBrowserNow() {
    const p = browserPromise;
    const proc = p && p.__browser && p.__browser.process();
    if (proc) {
      try { proc.kill('SIGKILL'); } catch (_) { /* ignore */ }
    }
  }
  let signalsHooked = false;
  function hookSignals() {
    if (signalsHooked) return;
    signalsHooked = true;
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
      const handler = () => {
        killBrowserNow();
        // keep Node's default behaviour (exit) unless the app has its own handler
        if (process.listenerCount(sig) === 1) {
          process.removeListener(sig, handler);
          process.kill(process.pid, sig);
        }
      };
      process.on(sig, handler);
    }
  }
  process.once('exit', killBrowserNow);

  return { render, close, getBrowser };
}

module.exports = {
  nowIso, newUuid, SQL_UUID, LIVE,
  run, get, all, withTransaction, softDeleteInTx, markDeleted,
  HttpError, badRequest, notFound, conflict, isUniqueError, sendError,
  isNonEmptyString, requireString, has, buildPartialSet,
  SESSION_LOCKED_STATUS, sessionLockedError, getLiveSession, assertSessionWritable,
  ensureRouteColumns, tableColumns, reviveSet, ROUTE_COLUMNS,
  esc, escapeDeep, fileSafe,
  createPdfRenderer,
};
