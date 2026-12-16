const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const path = require('path');
const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const puppeteer = require('puppeteer');
const sqlite3 = require('sqlite3').verbose();
const fs = require('fs');
const os = require('os');

// ---------------------------------------------------------------------------
// Paths, configuration and logging
// ---------------------------------------------------------------------------
// Determine if running as packaged executable
const isPackaged = typeof process.pkg !== 'undefined';

// Set up proper paths for packaged executable
const appBasePath = isPackaged ? path.dirname(process.execPath) : __dirname;
const dataDir = path.join(appBasePath, 'data');
const logDir = path.join(appBasePath, 'logs');
const dbPath = path.join(dataDir, 'cabinet_pm_tablet.db');
for (const dir of [dataDir, logDir]) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { /* reported when used */ }
}

// Verbose per-request / debug logging only when DEBUG is set (PERF-11).
const DEBUG = /^(1|true|yes|on)$/i.test(process.env.DEBUG || '') || /cabinet/i.test(process.env.DEBUG || '');
function debugLog(...args) { if (DEBUG) console.log(...args); }

function logError(label, error) {
  const detail = error && error.stack ? error.stack : String(error);
  console.error(`❌ ${label}:`, detail);
  try {
    fs.appendFileSync(path.join(logDir, 'error.log'), `${new Date().toISOString()} - ${label}: ${detail}\n`);
  } catch (e) {
    console.error('Failed to write error log:', e.message);
  }
}

// config.json is written by the installer next to the exe (cabinet-pm-installer.iss).
// Lookup order: CABINET_PM_CONFIG env, <app>/config.json, <app>/data/config.json.
// Recognised keys: mongodbUri (also mongoUri / mongoUrl), port, host, autoOpenBrowser.
function loadConfig() {
  const candidates = [process.env.CABINET_PM_CONFIG, path.join(appBasePath, 'config.json'), path.join(dataDir, 'config.json')].filter(Boolean);
  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue;
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      console.log(`⚙️  Loaded configuration from ${file}`);
      return { file, values: parsed && typeof parsed === 'object' ? parsed : {} };
    } catch (e) {
      logError(`Could not read config file ${file} (ignored)`, e);
    }
  }
  return { file: null, values: {} };
}
const config = loadConfig().values;

const DEFAULT_MONGODB_URI = 'mongodb://172.16.10.124:27017/cabinet_pm_db';
const mongoConnectionString = process.env.MONGODB_URI
  || [config.mongodbUri, config.mongoUri, config.mongoUrl].find((v) => typeof v === 'string' && v.trim())
  || DEFAULT_MONGODB_URI;

function parsePort(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : null;
}
const PORT = parsePort(process.env.PORT) || parsePort(config.port) || 3000;
// Bind address (SEC-06). Default: all interfaces, as before, so the app stays reachable from
// other devices on the LAN. Set HOST=127.0.0.1 (or "host": "127.0.0.1" in config.json) to
// allow only local access on the tablet itself.
const HOST = (process.env.HOST || (typeof config.host === 'string' ? config.host : '') || '').trim() || undefined;
const AUTO_OPEN_BROWSER = process.env.AUTO_OPEN_BROWSER !== undefined
  ? /^(1|true|yes|on)$/i.test(process.env.AUTO_OPEN_BROWSER)
  : config.autoOpenBrowser !== false;

function redactUri(uri) {
  return String(uri).replace(/\/\/([^@/]*)@/, '//***@');
}

// ---------------------------------------------------------------------------
// Process-level error handling (SEC-12)
// ---------------------------------------------------------------------------
let db; // opened below
let httpServer = null;

// An uncaught exception leaves the process in an unknown state: log it, close the DB and exit
// non-zero so the launcher / service manager restarts a clean process.
process.on('uncaughtException', (error) => {
  logError('UNCAUGHT EXCEPTION (exiting)', error);
  const finish = () => process.exit(1);
  try {
    if (db) db.close(() => finish()); else finish();
    setTimeout(finish, 2000).unref();
  } catch (e) {
    finish();
  }
});

// Route handlers are wrapped (see wrapAsyncRoutes) so their rejections become HTTP 500s.
// Anything else (e.g. background sync work) is logged; the process keeps serving.
process.on('unhandledRejection', (reason) => {
  logError('UNHANDLED REJECTION', reason);
});

// Log startup information
console.log('🚀 Starting Cabinet PM Tablet Server...');
debugLog('📁 Working directory:', process.cwd());
debugLog('📁 __dirname:', __dirname);
debugLog('📁 Node version:', process.version);

const app = express();
app.disable('x-powered-by');

// Forward errors from async route handlers to the error middleware so no request hangs (SEC-11).
// Installed before any route is registered; wraps only (req, res, next) handlers.
(function wrapAsyncRoutes(application) {
  const wrap = (fn) => {
    if (typeof fn !== 'function' || fn.length > 3) return fn;
    const wrapped = function (req, res, next) {
      try {
        const result = fn.call(this, req, res, next);
        if (result && typeof result.then === 'function') result.catch(next);
        return result;
      } catch (err) {
        return next(err);
      }
    };
    return wrapped;
  };
  for (const method of ['get', 'post', 'put', 'patch', 'delete', 'all']) {
    const original = application[method].bind(application);
    application[method] = function (...args) {
      if (method === 'get' && args.length === 1) return original(...args); // app.get(setting)
      return original(...args.map((a) => (Array.isArray(a) ? a.map(wrap) : wrap(a))));
    };
  }
})(app);

console.log('🔧 Environment Setup:');
console.log(`   Packaged: ${isPackaged}`);
console.log(`   Base Path: ${appBasePath}`);
console.log(`   Database Path: ${dbPath}`);
console.log(`   MongoDB: ${redactUri(mongoConnectionString)}${mongoConnectionString === DEFAULT_MONGODB_URI ? ' (built-in default; set MONGODB_URI or config.json mongodbUri)' : ''}`);

// Chrome detection function for PDF generation
async function findChrome() {
  const platform = os.platform();
  const possiblePaths = [];
  
  if (platform === 'win32') {
    possiblePaths.push(
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      path.join(os.homedir(), 'AppData\\Local\\Google\\Chrome\\Application\\chrome.exe'),
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
    );
  } else if (platform === 'darwin') {
    possiblePaths.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
    );
  } else {
    possiblePaths.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium-browser',
      '/usr/bin/chromium',
      '/snap/bin/chromium'
    );
  }
  
  // Check for existing Chrome installations
  for (const chromePath of possiblePaths) {
    if (fs.existsSync(chromePath)) {
      console.log(`🌐 Found Chrome/Edge at: ${chromePath}`);
      return chromePath;
    }
  }
  
  // If no Chrome found, try to use Puppeteer's bundled Chromium
  try {
    const puppeteerChrome = puppeteer.executablePath();
    if (fs.existsSync(puppeteerChrome)) {
      console.log(`🌐 Using Puppeteer bundled Chromium: ${puppeteerChrome}`);
      return puppeteerChrome;
    }
  } catch (error) {
    console.log('⚠️ Puppeteer bundled Chromium not available');
  }
  
  console.log('❌ No Chrome/Edge installation found. PDF generation may fail.');
  console.log('   Please install Google Chrome or Microsoft Edge to enable PDF generation.');

  // Return undefined to let Puppeteer try its default behavior
  return undefined;
}

// Single-instance lock (SEC-12): a second copy (e.g. a double-clicked exe) must not open and
// migrate the same DB file while the first one is running.
const lockFile = path.join(dataDir, 'cabinet_pm.lock');
function acquireInstanceLock() {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(lockFile, String(process.pid), { flag: 'wx' });
      process.on('exit', () => {
        try { if (fs.readFileSync(lockFile, 'utf8') === String(process.pid)) fs.unlinkSync(lockFile); } catch (e) { /* ignore */ }
      });
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') { logError('Could not create instance lock (continuing)', e); return true; }
      const pid = parseInt(fs.readFileSync(lockFile, 'utf8'), 10);
      let alive = false;
      try { if (pid && pid !== process.pid) { process.kill(pid, 0); alive = true; } } catch (err) { alive = err.code === 'EPERM'; }
      if (alive) return false;
      try { fs.unlinkSync(lockFile); } catch (err) { /* retry once */ }
    }
  }
  return false;
}
const haveInstanceLock = acquireInstanceLock();

// SQLite Database setup for tablet deployment (using sqlite3)
console.log('📊 Opening database...');
const dbExistedAtStartup = fs.existsSync(dbPath) && fs.statSync(dbPath).size > 0;
const dbReady = new Promise((resolve, reject) => {
  db = new sqlite3.Database(dbPath, (err) => {
    if (err) {
      logError('DATABASE OPEN FAILED', err);
      reject(err);
    } else {
      console.log('✅ Database connected successfully');
      resolve();
    }
  });
});
dbReady.catch(() => {}); // handled in startServer
// Wait up to 5 s for a lock instead of failing immediately with SQLITE_BUSY (PERF-04).
db.configure('busyTimeout', 5000);

// Create a better-sqlite3 compatible wrapper for easier migration
db.prepare = function(sql) {
  return {
    get: function(params) {
      return new Promise((resolve, reject) => {
        if (params === undefined) {
          db.get(sql, [], (err, row) => {
            if (err) reject(err);
            else resolve(row);
          });
        } else if (Array.isArray(params)) {
          db.get(sql, params, (err, row) => {
            if (err) reject(err);
            else resolve(row);
          });
        } else {
          db.get(sql, [params], (err, row) => {
            if (err) reject(err);
            else resolve(row);
          });
        }
      });
    },
    all: function(params) {
      return new Promise((resolve, reject) => {
        if (params === undefined) {
          db.all(sql, [], (err, rows) => {
            if (err) reject(err);
            else resolve(rows || []);
          });
        } else if (Array.isArray(params)) {
          db.all(sql, params, (err, rows) => {
            if (err) reject(err);
            else resolve(rows || []);
          });
        } else {
          db.all(sql, [params], (err, rows) => {
            if (err) reject(err);
            else resolve(rows || []);
          });
        }
      });
    },
    run: function(params) {
      return new Promise((resolve, reject) => {
        if (params === undefined) {
          db.run(sql, [], function(err) {
            if (err) reject(err);
            else resolve({ lastInsertRowid: this.lastID, changes: this.changes });
          });
        } else if (Array.isArray(params)) {
          db.run(sql, params, function(err) {
            if (err) reject(err);
            else resolve({ lastInsertRowid: this.lastID, changes: this.changes });
          });
        } else {
          db.run(sql, [params], function(err) {
            if (err) reject(err);
            else resolve({ lastInsertRowid: this.lastID, changes: this.changes });
          });
        }
      });
    }
  };
};

// ---------------------------------------------------------------------------
// Database schema and startup migrations (API-01/02/18/21/27, PERF-02/04/15, SEC-07)
// ---------------------------------------------------------------------------
// The schema below is the single source of truth for the tablet DB. A fresh DB gets every
// table with every column; an existing DB gets the missing columns added (one PRAGMA per table,
// ALTER only for columns that are really missing, all inside one transaction). Sync columns and
// triggers beyond uuid/synced/deleted/device_id/updated_at are added by Team A's ensureSyncSchema.
const SCHEMA_VERSION = 3; // stored in PRAGMA user_version after a successful migration
const NOW_ISO = "(strftime('%Y-%m-%dT%H:%M:%fZ','now'))";
const TS = `DATETIME DEFAULT ${NOW_ISO}`;
const SYNC_COLUMNS = [
  ['uuid', 'TEXT'],
  ['synced', 'INTEGER DEFAULT 0'],
  ['deleted', 'INTEGER DEFAULT 0'],
  ['device_id', 'TEXT'],
];
const TIMESTAMPS = [['created_at', TS], ['updated_at', TS]];

const SCHEMA = [
  {
    name: 'users',
    columns: [
      ['id', 'INTEGER PRIMARY KEY AUTOINCREMENT'],
      ['username', 'TEXT UNIQUE NOT NULL'],
      ['password_hash', 'TEXT NOT NULL'],
      ['email', 'TEXT'],
      ...SYNC_COLUMNS, ...TIMESTAMPS,
    ],
  },
  {
    name: 'customers',
    columns: [
      ['id', 'INTEGER PRIMARY KEY AUTOINCREMENT'],
      ['name', 'TEXT NOT NULL'],
      ['location', 'TEXT'],
      ['contact_info', 'TEXT'],
      ['contact_person', 'TEXT'],
      ['email', 'TEXT'],
      ['phone', 'TEXT'],
      ['address', 'TEXT'],
      ...SYNC_COLUMNS, ...TIMESTAMPS,
    ],
  },
  {
    name: 'sessions',
    columns: [
      ['id', 'TEXT PRIMARY KEY'],
      ['customer_id', 'INTEGER NOT NULL'],
      ['user_id', 'INTEGER NOT NULL'],
      ['session_name', 'TEXT NOT NULL'],
      ['session_type', "TEXT DEFAULT 'pm'"],
      ['status', "TEXT DEFAULT 'active'"],
      ['deltav_system_id', 'TEXT'],
      ['ii_location', 'TEXT'],
      ['ii_performed_by', 'TEXT'],
      ['ii_date_performed', 'DATE'],
      ['ii_customer_name', 'TEXT'],
      ...SYNC_COLUMNS, ...TIMESTAMPS,
      ['completed_at', 'DATETIME'],
    ],
    constraints: [
      'FOREIGN KEY (customer_id) REFERENCES customers(id)',
      'FOREIGN KEY (user_id) REFERENCES users(id)',
    ],
  },
  {
    name: 'cabinets',
    columns: [
      ['id', 'TEXT PRIMARY KEY'],
      ['pm_session_id', 'TEXT NOT NULL'],
      ['cabinet_name', 'TEXT NOT NULL'],
      ['cabinet_location', 'TEXT'],
      ['cabinet_type', "TEXT DEFAULT 'cabinet'"],
      ['cabinet_date', 'DATE'],
      ['status', "TEXT DEFAULT 'active'"],
      ['location_id', 'TEXT'],
      ['power_supplies', "TEXT DEFAULT '[]'"],
      ['distribution_blocks', "TEXT DEFAULT '[]'"],
      ['diodes', "TEXT DEFAULT '[]'"],
      ['network_equipment', "TEXT DEFAULT '[]'"],
      ['controllers', "TEXT DEFAULT '[]'"],
      ['workstations', "TEXT DEFAULT '[]'"],
      ['inspection_data', "TEXT DEFAULT '{}'"],
      ...SYNC_COLUMNS, ...TIMESTAMPS,
    ],
    constraints: ['FOREIGN KEY (pm_session_id) REFERENCES sessions(id)'],
  },
  {
    name: 'nodes',
    columns: [
      ['id', 'INTEGER PRIMARY KEY AUTOINCREMENT'],
      ['customer_id', 'INTEGER NOT NULL'],
      ['node_name', 'TEXT NOT NULL'],
      ['node_type', 'TEXT NOT NULL'],
      ['model', 'TEXT'],
      ['description', 'TEXT'],
      ['serial', 'TEXT'],
      ['firmware', 'TEXT'],
      ['version', 'TEXT'],
      ['status', 'TEXT'],
      ['redundant', 'TEXT'],
      ['os_name', 'TEXT'],
      ['os_service_pack', 'TEXT'],
      ['bios_version', 'TEXT'],
      ['oem_type_description', 'TEXT'],
      ['assigned_cabinet_id', 'TEXT'],
      ['assigned_at', 'DATETIME'],
      ...SYNC_COLUMNS, ...TIMESTAMPS,
    ],
    constraints: [
      'FOREIGN KEY (customer_id) REFERENCES customers(id)',
      'FOREIGN KEY (assigned_cabinet_id) REFERENCES cabinets(id)',
      'UNIQUE(customer_id, node_name)',
    ],
  },
  {
    name: 'session_node_maintenance',
    columns: [
      ['id', 'INTEGER PRIMARY KEY AUTOINCREMENT'],
      ['session_id', 'TEXT NOT NULL'],
      ['node_id', 'INTEGER NOT NULL'],
      ['dv_checked', 'BOOLEAN DEFAULT FALSE'],
      ['os_checked', 'BOOLEAN DEFAULT FALSE'],
      ['macafee_checked', 'BOOLEAN DEFAULT FALSE'],
      ['free_time', 'TEXT'],
      ['redundancy_checked', 'BOOLEAN DEFAULT FALSE'],
      ['cold_restart_checked', 'BOOLEAN DEFAULT FALSE'],
      ['no_errors_checked', 'BOOLEAN DEFAULT FALSE'],
      ['hdd_replaced', 'BOOLEAN DEFAULT FALSE'],
      ['performance_type', "TEXT DEFAULT 'free_time'"],
      ['performance_value', 'TEXT'],
      ['hf_updated', 'BOOLEAN DEFAULT FALSE'],
      ['firmware_updated_checked', 'BOOLEAN DEFAULT FALSE'],
      ['completed', 'BOOLEAN DEFAULT FALSE'],
      ...SYNC_COLUMNS, ...TIMESTAMPS,
    ],
    constraints: [
      'FOREIGN KEY (session_id) REFERENCES sessions(id)',
      'FOREIGN KEY (node_id) REFERENCES nodes(id)',
      'UNIQUE(session_id, node_id)',
    ],
  },
  {
    name: 'session_node_tracker',
    columns: [
      ['id', 'INTEGER PRIMARY KEY AUTOINCREMENT'],
      ['session_id', 'TEXT NOT NULL'],
      ['node_id', 'INTEGER NOT NULL'],
      ['completed', 'BOOLEAN DEFAULT FALSE'],
      ['notes', 'TEXT'],
      ...SYNC_COLUMNS, ...TIMESTAMPS,
    ],
    constraints: [
      'FOREIGN KEY (session_id) REFERENCES sessions(id)',
      'FOREIGN KEY (node_id) REFERENCES nodes(id)',
      'UNIQUE(session_id, node_id)',
    ],
  },
  {
    // Node data frozen at session completion
    name: 'session_node_snapshots',
    columns: [
      ['id', 'INTEGER PRIMARY KEY AUTOINCREMENT'],
      ['session_id', 'TEXT NOT NULL'],
      ['original_node_id', 'INTEGER NOT NULL'],
      ['node_name', 'TEXT NOT NULL'],
      ['node_type', 'TEXT NOT NULL'],
      ['model', 'TEXT'],
      ['description', 'TEXT'],
      ['serial', 'TEXT'],
      ['firmware', 'TEXT'],
      ['version', 'TEXT'],
      ['status', 'TEXT'],
      ['redundant', 'TEXT'],
      ['os_name', 'TEXT'],
      ['os_service_pack', 'TEXT'],
      ['bios_version', 'TEXT'],
      ['oem_type_description', 'TEXT'],
      ['assigned_cabinet_name', 'TEXT'],
      ...SYNC_COLUMNS, ...TIMESTAMPS,
    ],
    constraints: [
      'FOREIGN KEY (session_id) REFERENCES sessions(id)',
      'UNIQUE(session_id, original_node_id)',
    ],
  },
  {
    name: 'session_diagnostics',
    columns: [
      ['id', 'INTEGER PRIMARY KEY AUTOINCREMENT'],
      ['session_id', 'TEXT NOT NULL'],
      ['controller_name', 'TEXT NOT NULL'],
      ['card_number', 'INTEGER NOT NULL'],
      ['channel_number', 'INTEGER'],
      ['error_type', 'TEXT NOT NULL'],
      ['error_description', 'TEXT'],
      ['notes', 'TEXT'],
      ...SYNC_COLUMNS, ...TIMESTAMPS,
    ],
    constraints: ['FOREIGN KEY (session_id) REFERENCES sessions(id)'],
  },
  {
    // Cabinet locations (renamed from cabinet_locations in v2.2.0; see migrateCabinetLocations)
    name: 'cabinet_names',
    columns: [
      ['id', 'TEXT PRIMARY KEY'],
      ['session_id', 'TEXT NOT NULL'],
      ['location_name', 'TEXT NOT NULL'],
      ['description', 'TEXT'],
      ['is_collapsed', 'BOOLEAN DEFAULT 0'],
      ['sort_order', 'INTEGER DEFAULT 0'],
      ...SYNC_COLUMNS, ...TIMESTAMPS,
    ],
    constraints: [
      'FOREIGN KEY (session_id) REFERENCES sessions(id)',
      'UNIQUE(session_id, location_name)',
    ],
  },
  {
    name: 'session_pm_notes',
    columns: [
      ['id', 'INTEGER PRIMARY KEY AUTOINCREMENT'],
      ['session_id', 'TEXT NOT NULL'],
      ['common_tasks', 'TEXT'],
      ['additional_work_notes', 'TEXT'],
      ['troubleshooting_notes', 'TEXT'],
      ['recommendations_notes', 'TEXT'],
      ...SYNC_COLUMNS, ...TIMESTAMPS,
    ],
    constraints: [
      'FOREIGN KEY (session_id) REFERENCES sessions(id)',
      'UNIQUE(session_id)',
    ],
  },
  {
    // I&I documents (multiple per session)
    name: 'session_ii_documents',
    columns: [
      ['id', 'TEXT PRIMARY KEY'],
      ['session_id', 'TEXT NOT NULL'],
      ['document_name', 'TEXT NOT NULL'],
      ['deltav_system_id', 'TEXT'],
      ['location', 'TEXT'],
      ['revision_number', 'INTEGER DEFAULT 1'],
      ['performed_by', 'TEXT'],
      ['date_performed', 'DATE'],
      ['status', "TEXT DEFAULT 'active'"],
      ...SYNC_COLUMNS, ...TIMESTAMPS,
    ],
    constraints: ['FOREIGN KEY (session_id) REFERENCES sessions(id)'],
  },
  {
    name: 'session_ii_equipment',
    columns: [
      ['id', 'INTEGER PRIMARY KEY AUTOINCREMENT'],
      ['document_id', 'TEXT NOT NULL'],
      ['session_id', 'TEXT'],
      ['clamp_on_rms_ammeter', 'BOOLEAN DEFAULT FALSE'],
      ['digit_dvm', 'BOOLEAN DEFAULT FALSE'],
      ['fluke_1630_earth_ground', 'BOOLEAN DEFAULT FALSE'],
      ['fluke_mt8200_micromapper', 'BOOLEAN DEFAULT FALSE'],
      ['notes', 'TEXT'],
      ...SYNC_COLUMNS, ...TIMESTAMPS,
    ],
    constraints: [
      'FOREIGN KEY (document_id) REFERENCES session_ii_documents(id)',
      'UNIQUE(document_id)',
    ],
  },
  {
    name: 'session_ii_checklist',
    columns: [
      ['id', 'INTEGER PRIMARY KEY AUTOINCREMENT'],
      ['document_id', 'TEXT NOT NULL'],
      ['session_id', 'TEXT'],
      ['section_name', 'TEXT NOT NULL'],
      ['item_name', 'TEXT NOT NULL'],
      ['answer', 'TEXT'], // Pass/Fail/N.A.
      ['comments', 'TEXT'],
      ['performed_by', 'TEXT'],
      ['date_completed', 'DATE'],
      ['enclosure_location', 'TEXT'],
      ['breaker_location', 'TEXT'],
      ['recorded_value', 'TEXT'],
      ['measurement_ohms', 'TEXT'],
      ['measurement_ac_ma', 'TEXT'],
      ['measurement_dc_ma', 'TEXT'],
      ['measurement_voltage', 'TEXT'],
      ['measurement_frequency', 'TEXT'],
      ...SYNC_COLUMNS, ...TIMESTAMPS,
    ],
    constraints: ['FOREIGN KEY (document_id) REFERENCES session_ii_documents(id)'],
  },
  {
    name: 'session_ii_equipment_used',
    columns: [
      ['id', 'INTEGER PRIMARY KEY AUTOINCREMENT'],
      ['document_id', 'TEXT NOT NULL'],
      ['session_id', 'TEXT'],
      ['manufacturer', 'TEXT'],
      ['type', 'TEXT'],
      ['serial_number', 'TEXT'],
      ['recalibration_date', 'DATE'],
      ['used_in_section', 'TEXT'],
      ...SYNC_COLUMNS, ...TIMESTAMPS,
    ],
    constraints: ['FOREIGN KEY (document_id) REFERENCES session_ii_documents(id)'],
  },
  {
    // Key/value store used by the sync engine (device id, cursors)
    name: 'sync_metadata',
    columns: [
      ['key', 'TEXT PRIMARY KEY'],
      ['value', 'TEXT'],
      ['updated_at', TS],
    ],
  },
];

// Lookup / foreign-key indexes (PERF-02). Sync-column indexes (synced, uuid, deleted) belong to
// ensureSyncSchema (Team A).
const INDEXES = [
  ['idx_sessions_customer_id', 'sessions(customer_id)'],
  ['idx_sessions_user_id', 'sessions(user_id)'],
  ['idx_cabinets_pm_session_id', 'cabinets(pm_session_id)'],
  ['idx_cabinets_location_id', 'cabinets(location_id)'],
  ['idx_nodes_customer_id_node_name', 'nodes(customer_id, node_name)'],
  ['idx_nodes_assigned_cabinet_id', 'nodes(assigned_cabinet_id)'],
  ['idx_snm_session_id', 'session_node_maintenance(session_id)'],
  ['idx_snm_node_id', 'session_node_maintenance(node_id)'],
  ['idx_snt_session_id', 'session_node_tracker(session_id)'],
  ['idx_snt_node_id', 'session_node_tracker(node_id)'],
  ['idx_sns_session_id', 'session_node_snapshots(session_id)'],
  ['idx_sdiag_session_id', 'session_diagnostics(session_id)'],
  ['idx_cabinet_names_session_id', 'cabinet_names(session_id)'],
  ['idx_ii_documents_session_id', 'session_ii_documents(session_id)'],
  ['idx_ii_equipment_document_id', 'session_ii_equipment(document_id)'],
  ['idx_ii_checklist_document_id', 'session_ii_checklist(document_id)'],
  ['idx_ii_checklist_session_id', 'session_ii_checklist(session_id)'],
  ['idx_ii_equipment_used_document_id', 'session_ii_equipment_used(document_id)'],
  ['idx_ii_equipment_used_session_id', 'session_ii_equipment_used(session_id)'],
];

// Promise helpers on the raw sqlite3 callback API (used during startup)
function dbRun(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (err) { if (err) reject(err); else resolve({ lastID: this.lastID, changes: this.changes }); });
  });
}
function dbAll(sql, params = []) {
  return new Promise((resolve, reject) => db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || []))));
}
function dbGet(sql, params = []) {
  return new Promise((resolve, reject) => db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row))));
}
function dbExec(sql) {
  return new Promise((resolve, reject) => db.exec(sql, (err) => (err ? reject(err) : resolve())));
}

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

// ALTER TABLE ADD COLUMN cannot use PRIMARY KEY / UNIQUE, a non-constant default, or NOT NULL
// without a default. Strip those for columns added to an existing table.
function alterColumnType(type) {
  let t = type.replace(/\s+DEFAULT\s+\(.*\)\s*$/i, '');
  if (!/DEFAULT/i.test(t)) t = t.replace(/\s+NOT NULL/i, '');
  return t.replace(/\s+UNIQUE/i, '').trim();
}

async function tableColumns(table) {
  const rows = await dbAll(`PRAGMA table_info(${quoteIdent(table)})`);
  return rows.map((r) => r.name);
}

async function tableExists(table) {
  const row = await dbGet("SELECT name FROM sqlite_master WHERE type='table' AND name = ?", [table]);
  return !!row;
}

// Back up the DB before any startup migration (SEC-07). Prefers Team A's backupDatabase,
// falls back to VACUUM INTO data/backups/<reason>-<ts>.db keeping the newest 10.
async function backupBeforeMigration(syncSchema) {
  if (syncSchema && typeof syncSchema.backupDatabase === 'function') {
    return syncSchema.backupDatabase(db, dataDir, 'startup');
  }
  const backupDir = path.join(dataDir, 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = path.join(backupDir, `startup-${stamp}.db`);
  await dbRun('VACUUM INTO ?', [file]);
  const old = fs.readdirSync(backupDir)
    .filter((f) => /^startup-.*\.db$/.test(f))
    .sort()
    .reverse()
    .slice(10);
  for (const f of old) {
    try { fs.unlinkSync(path.join(backupDir, f)); } catch (e) { /* ignore */ }
  }
  return file;
}

function hoursSinceLastStartupBackup() {
  try {
    const dir = path.join(dataDir, 'backups');
    const newest = fs.readdirSync(dir)
      .filter((f) => /^startup-.*\.db$/.test(f))
      .map((f) => fs.statSync(path.join(dir, f)).mtimeMs)
      .reduce((a, b) => Math.max(a, b), 0);
    return newest ? (Date.now() - newest) / 3600000 : Infinity;
  } catch (e) {
    return Infinity;
  }
}

// API-18: v2.2.0 renamed cabinet_locations to cabinet_names without moving the data. Copy any
// rows that are only in the old table and repoint cabinets.location_id when a same-named
// location already exists in cabinet_names. The old table is left in place. Idempotent.
async function migrateCabinetLocations() {
  if (!(await tableExists('cabinet_locations'))) return 0;
  const oldCols = await tableColumns('cabinet_locations');
  const newCols = await tableColumns('cabinet_names');
  const shared = oldCols.filter((c) => newCols.includes(c) && c !== 'synced');
  if (!shared.includes('id') || !shared.includes('session_id') || !shared.includes('location_name')) return 0;
  const colList = shared.map(quoteIdent).join(', ');
  const selList = shared.map((c) => `cl.${quoteIdent(c)}`).join(', ');
  const inserted = await dbRun(
    `INSERT INTO cabinet_names (${colList}, synced)
     SELECT ${selList}, 0 FROM cabinet_locations cl
     WHERE NOT EXISTS (
       SELECT 1 FROM cabinet_names cn
       WHERE cn.id = cl.id OR (cn.session_id = cl.session_id AND cn.location_name = cl.location_name)
     )`
  );
  const repointed = await dbRun(
    `UPDATE cabinets SET location_id = (
       SELECT cn.id FROM cabinet_locations cl
       JOIN cabinet_names cn ON cn.session_id = cl.session_id AND cn.location_name = cl.location_name
       WHERE cl.id = cabinets.location_id
     )
     WHERE location_id IS NOT NULL
       AND location_id NOT IN (SELECT id FROM cabinet_names)
       AND location_id IN (
         SELECT cl.id FROM cabinet_locations cl
         JOIN cabinet_names cn ON cn.session_id = cl.session_id AND cn.location_name = cl.location_name
       )`
  );
  if (inserted.changes || repointed.changes) {
    console.log(`🔄 Migrated ${inserted.changes} location(s) from cabinet_locations to cabinet_names, repointed ${repointed.changes} cabinet(s)`);
  }
  return inserted.changes;
}

function loadSyncSchemaModule() {
  try {
    return require('./backend/services/sync-schema');
  } catch (e) {
    if (e && e.code === 'MODULE_NOT_FOUND' && /sync-schema/.test(e.message)) {
      console.warn('⚠️  backend/services/sync-schema.js not found: sync triggers/columns not ensured (sync engine update not installed)');
      return null;
    }
    throw e;
  }
}

async function initializeDatabase() {
  // PERF-04: WAL lets UI reads continue while a sync writes. foreign_keys stays OFF on purpose:
  // existing field DBs contain orphan rows that would start failing writes.
  await dbGet('PRAGMA journal_mode=WAL');
  await dbRun('PRAGMA synchronous=NORMAL');

  const check = await dbAll('PRAGMA quick_check');
  const checkResult = check.map((r) => Object.values(r)[0]).join('; ');
  if (checkResult !== 'ok') {
    throw new Error(`Database integrity check failed (${checkResult}). Restore a copy from ${path.join(dataDir, 'backups')} or contact support.`);
  }

  const syncSchema = loadSyncSchemaModule();

  const existingTables = new Set((await dbAll("SELECT name FROM sqlite_master WHERE type='table'")).map((r) => r.name));
  const hasUserTables = SCHEMA.some((t) => existingTables.has(t.name));
  const { user_version: fromVersion } = await dbGet('PRAGMA user_version');
  let schemaOutdated = fromVersion < SCHEMA_VERSION;
  for (const table of SCHEMA) {
    if (schemaOutdated) break;
    if (!existingTables.has(table.name)) { schemaOutdated = true; break; }
    const have = new Set(await tableColumns(table.name));
    schemaOutdated = table.columns.some(([c]) => !have.has(c));
  }
  // Back up an existing DB before migrating it, and otherwise at most once a day at startup
  // (the tablet DB is often the only copy of unsynced work).
  if (dbExistedAtStartup && hasUserTables && (schemaOutdated || hoursSinceLastStartupBackup() >= 24)) {
    const backupFile = await backupBeforeMigration(syncSchema);
    console.log(`💾 Database backed up${schemaOutdated ? ' before migration' : ''}: ${backupFile}`);
  }

  let added = 0;
  await dbExec('BEGIN IMMEDIATE');
  try {
    for (const table of SCHEMA) {
      if (!existingTables.has(table.name)) {
        const defs = table.columns.map(([c, t]) => `${c} ${t}`).concat(table.constraints || []);
        await dbRun(`CREATE TABLE IF NOT EXISTS ${table.name} (\n  ${defs.join(',\n  ')}\n)`);
        continue;
      }
      const have = new Set(await tableColumns(table.name));
      for (const [col, type] of table.columns) {
        if (have.has(col)) continue;
        await dbRun(`ALTER TABLE ${table.name} ADD COLUMN ${col} ${alterColumnType(type)}`);
        added++;
        console.log(`   + ${table.name}.${col}`);
      }
    }
    await migrateCabinetLocations();
    for (const [name, target] of INDEXES) {
      await dbRun(`CREATE INDEX IF NOT EXISTS ${name} ON ${target}`);
    }
    await dbRun(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    await dbExec('COMMIT');
  } catch (err) {
    await dbExec('ROLLBACK').catch(() => {});
    throw err;
  }
  console.log(`✅ Database schema ready (version ${fromVersion} -> ${SCHEMA_VERSION}, ${added} column(s) added)`);

  // Self-check: every expected column must now exist.
  for (const table of SCHEMA) {
    const have = new Set(await tableColumns(table.name));
    const missing = table.columns.map(([c]) => c).filter((c) => !have.has(c));
    if (missing.length) throw new Error(`Schema self-check failed: ${table.name} is missing ${missing.join(', ')}`);
  }

  if (syncSchema && typeof syncSchema.ensureSyncSchema === 'function') {
    await syncSchema.ensureSyncSchema(db);
    console.log('✅ Sync schema ensured');
  }

  await createDefaultUser();
  console.log('✅ Database ready for tablet deployment');
  return true;
}

// Seed the default admin only on a brand-new install (empty users table). SEC-04: the password is
// not printed; techs are told it out of band and should change it (POST /api/auth/change-password).
const DEFAULT_ADMIN_USERNAME = 'admin';
const DEFAULT_ADMIN_PASSWORD = 'cabinet123';
async function createDefaultUser() {
  const row = await dbGet('SELECT COUNT(*) AS n FROM users');
  if (row && row.n > 0) {
    const admin = await dbGet('SELECT password_hash FROM users WHERE username = ?', [DEFAULT_ADMIN_USERNAME]);
    if (admin && admin.password_hash && await bcrypt.compare(DEFAULT_ADMIN_PASSWORD, admin.password_hash)) {
      console.warn('⚠️  The admin account still uses the factory default password. Change it in the app.');
    }
    return;
  }
  const hashedPassword = await bcrypt.hash(DEFAULT_ADMIN_PASSWORD, 10);
  await dbRun('INSERT INTO users (username, password_hash, email) VALUES (?, ?, ?)',
    [DEFAULT_ADMIN_USERNAME, hashedPassword, 'admin@cabinet-pm.tablet']);
  console.log(`✅ Default user "${DEFAULT_ADMIN_USERNAME}" created with the factory default password (change it after first login)`);
}

// Helper function to check if session is completed
async function isSessionCompleted(sessionId) {
  const session = await db.prepare('SELECT status FROM sessions WHERE id = ?').get([sessionId]);
  return session && session.status === 'completed';
}

// ---------------------------------------------------------------------------
// Middleware, session and authentication
// ---------------------------------------------------------------------------
// Body parsing (JSON only; the UIs never post url-encoded forms). Malformed JSON -> 400 (API-24).
app.use(express.json({ limit: '10mb' }));

// Per-request logging only with DEBUG=1 (PERF-11)
if (DEBUG) {
  app.use((req, res, next) => {
    console.log(`📨 ${req.method} ${req.path}`);
    next();
  });
}

// SEC-10: per-install random session secret, stored in the data dir (created on first run).
function loadSessionSecret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  const secretFile = path.join(dataDir, 'session-secret');
  try {
    const existing = fs.readFileSync(secretFile, 'utf8').trim();
    if (existing.length >= 32) return existing;
  } catch (e) { /* not created yet */ }
  const secret = crypto.randomBytes(48).toString('hex');
  try {
    fs.writeFileSync(secretFile, secret, { mode: 0o600 });
  } catch (e) {
    logError('Could not persist session secret (sessions will not survive a restart)', e);
  }
  return secret;
}

// Session configuration
app.use(session({
  name: 'connect.sid',
  secret: loadSessionSecret(),
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    secure: false, // served over plain HTTP on the tablet / LAN
    maxAge: 24 * 60 * 60 * 1000 // 24 hours
  }
}));

// Serve static files. On-disk folders next to the exe win (so the UI can be updated without a
// rebuild); otherwise the copy embedded in the exe (pkg snapshot) is used.
const basePath = appBasePath;
function firstExisting(candidates) {
  return candidates.find((p) => { try { return fs.existsSync(p); } catch (e) { return false; } });
}
const reactBuildPath = firstExisting([
  path.join(basePath, 'frontend-react', 'dist', 'index.html'),
  path.join(__dirname, 'frontend-react', 'dist', 'index.html'),
]);
const useReactBuild = !!reactBuildPath;
const reactBuildDir = useReactBuild ? path.dirname(reactBuildPath) : null;

if (useReactBuild) {
  console.log('✨ Serving React build from:', reactBuildDir);
  app.use(express.static(reactBuildDir));
} else {
  const legacyDir = firstExisting([
    path.join(basePath, 'frontend', 'public'),
    path.join(__dirname, 'frontend', 'public'),
  ]) || path.join(basePath, 'frontend', 'public');
  console.log('📄 Serving HTML frontend from:', legacyDir);
  // Serve static files from frontend/public directory (legacy)
  app.use(express.static(legacyDir));
  app.use('/assets', express.static(path.join(legacyDir, 'assets')));
}

// Authentication middleware
function requireAuth(req, res, next) {
  if (req.session && req.session.userId) {
    return next();
  } else {
    return res.status(401).json({ error: 'Authentication required' });
  }
}

// SEC-04: simple in-memory login throttle, per IP+username and per IP.
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_PER_USER = 5;
const LOGIN_MAX_PER_IP = 30;
const loginFailures = new Map(); // key -> { count, first }
function failureEntry(key, now) {
  const e = loginFailures.get(key);
  if (!e || now - e.first > LOGIN_WINDOW_MS) return null;
  return e;
}
function loginBlockedFor(ip, username) {
  const now = Date.now();
  const user = failureEntry(`u|${ip}|${username}`, now);
  const host = failureEntry(`i|${ip}`, now);
  const blockedBy = (user && user.count >= LOGIN_MAX_PER_USER && user) || (host && host.count >= LOGIN_MAX_PER_IP && host);
  return blockedBy ? Math.ceil((blockedBy.first + LOGIN_WINDOW_MS - now) / 1000) : 0;
}
function recordLoginFailure(ip, username) {
  const now = Date.now();
  for (const key of [`u|${ip}|${username}`, `i|${ip}`]) {
    const e = failureEntry(key, now);
    if (e) e.count++; else loginFailures.set(key, { count: 1, first: now });
  }
}
setInterval(() => {
  const now = Date.now();
  for (const [key, e] of loginFailures) if (now - e.first > LOGIN_WINDOW_MS) loginFailures.delete(key);
}, 5 * 60 * 1000).unref();

function validCredentialsBody(body, { minPassword = 1 } = {}) {
  if (!body || typeof body !== 'object') return 'Request body must be JSON';
  const { username, password } = body;
  if (typeof username !== 'string' || !username.trim()) return 'Username is required';
  if (username.trim().length > 64 || /[\u0000-\u001f]/.test(username)) return 'Invalid username';
  if (typeof password !== 'string' || !password) return 'Password is required';
  if (password.length > 256) return 'Password is too long';
  if (password.length < minPassword) return `Password must be at least ${minPassword} characters long`;
  return null;
}

function regenerateSession(req) {
  return new Promise((resolve, reject) => req.session.regenerate((err) => (err ? reject(err) : resolve())));
}

// Routes
// Note: All page routes are now handled by React Router via the catch-all route at the end

// Auth check endpoint (for persistent login)
app.get('/api/auth/check', (req, res) => {
  if (req.session && req.session.userId) {
    res.json({
      authenticated: true,
      user: {
        id: req.session.userId,
        username: req.session.username
      },
      mustChangePassword: !!req.session.mustChangePassword
    });
  } else {
    res.json({ authenticated: false });
  }
});

// Login endpoint
app.post('/login', async (req, res) => {
  const invalid = validCredentialsBody(req.body);
  if (invalid) return res.status(400).json({ error: invalid });
  const username = req.body.username.trim();
  const { password } = req.body;
  const ip = req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
  const key = username.toLowerCase();

  const retryAfter = loginBlockedFor(ip, key);
  if (retryAfter) {
    res.set('Retry-After', String(retryAfter));
    return res.status(429).json({ error: 'Too many failed login attempts. Try again later.' });
  }

  const user = await db.prepare('SELECT * FROM users WHERE username = ? AND (deleted IS NULL OR deleted = 0)').get([username]);
  const passwordMatch = !!(user && user.password_hash) && await bcrypt.compare(password, user.password_hash);
  if (!passwordMatch) {
    recordLoginFailure(ip, key);
    return res.status(401).json({ error: 'Invalid credentials' });
  }

  loginFailures.delete(`u|${ip}|${key}`);
  await regenerateSession(req); // avoid session fixation
  req.session.userId = user.id;
  req.session.username = user.username;
  req.session.mustChangePassword = user.username === DEFAULT_ADMIN_USERNAME && password === DEFAULT_ADMIN_PASSWORD;
  res.json({ success: true, message: 'Login successful', mustChangePassword: req.session.mustChangePassword });
});

// Register endpoint (SEC-03): open only to create the very first account on an empty DB;
// afterwards only a logged-in user can add accounts. The caller's own session is kept.
app.post('/register', async (req, res) => {
  const invalid = validCredentialsBody(req.body, { minPassword: 8 });
  if (invalid) return res.status(400).json({ error: invalid });
  const username = req.body.username.trim();
  const email = typeof req.body.email === 'string' && req.body.email.trim() ? req.body.email.trim().slice(0, 254) : null;

  const loggedIn = !!(req.session && req.session.userId);
  const { n: userCount } = await db.prepare('SELECT COUNT(*) AS n FROM users').get();
  if (!loggedIn && userCount > 0) {
    return res.status(403).json({ error: 'Registration is closed. Ask an existing user to create your account.' });
  }

  const existing = await db.prepare('SELECT id FROM users WHERE username = ?').get([username]);
  if (existing) return res.status(400).json({ error: 'Username already exists' });

  const hashedPassword = await bcrypt.hash(req.body.password, 10);
  let result;
  try {
    result = await db.prepare('INSERT INTO users (username, password_hash, email) VALUES (?, ?, ?)').run([username, hashedPassword, email]);
  } catch (err) {
    if (err && /UNIQUE/i.test(err.message || '')) return res.status(400).json({ error: 'Username already exists' });
    throw err;
  }

  if (!loggedIn) {
    await regenerateSession(req);
    req.session.userId = result.lastInsertRowid;
    req.session.username = username;
  }
  res.json({ success: true, message: 'Registration successful', user: { id: result.lastInsertRowid, username } });
});

// Change own password
app.post('/api/auth/change-password', requireAuth, async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (typeof currentPassword !== 'string' || typeof newPassword !== 'string') {
    return res.status(400).json({ error: 'currentPassword and newPassword are required' });
  }
  if (newPassword.length < 8 || newPassword.length > 256) {
    return res.status(400).json({ error: 'New password must be 8-256 characters long' });
  }
  const user = await db.prepare('SELECT id, password_hash FROM users WHERE id = ?').get([req.session.userId]);
  if (!user || !(await bcrypt.compare(currentPassword, user.password_hash))) {
    return res.status(401).json({ error: 'Current password is incorrect' });
  }
  const hash = await bcrypt.hash(newPassword, 10);
  await db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run([hash, user.id]);
  req.session.mustChangePassword = false;
  res.json({ success: true, message: 'Password changed' });
});

// Logout endpoint
app.post('/logout', (req, res) => {
  req.session.destroy((err) => {
    if (err) {
      return res.status(500).json({ error: 'Could not log out' });
    }
    res.clearCookie('connect.sid');
    res.json({ success: true, message: 'Logout successful' });
  });
});

// Dashboard and other pages are now served by React Router (see catch-all route at end)

// Legacy File Sync removed - no longer needed

// API Routes

// ---------------------------------------------------------------------------
// Route helpers (Team C, server routes). See backend/services/route-helpers.js.
// Conventions used by every handler below:
//   - reads of user data filter (deleted IS NULL OR deleted = 0)
//   - deletes are soft, through softDeleteCascade() (sync tombstones)
//   - a completed session is read-only: writes to its data return 423
//   - 400 invalid input, 404 missing parent/row, 409 duplicate
//   - inserts set uuid, updates set updated_at (ISO-8601 UTC); no REPLACE-style upserts (ids and uuids stay)
// ---------------------------------------------------------------------------
const R = require('./backend/services/route-helpers');
const { softDeleteCascade } = require('./backend/services/sync-schema');
const pdfRenderer = R.createPdfRenderer({ puppeteer, findChrome });
const PDF_MARGINS = { top: '0.5in', bottom: '0.5in', left: '0.5in', right: '0.5in' };

// Columns the routes rely on, added once if the schema lacks them (idempotent).
app.use('/api', (req, res, next) => {
  R.ensureRouteColumns(db).then(() => next(), (err) => {
    console.error('ensureRouteColumns failed:', err);
    res.status(500).json({ error: 'Database schema error' });
  });
});

function parseJsonField(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value !== 'string') return value;
  try {
    const parsed = JSON.parse(value);
    return parsed === null ? fallback : parsed;
  } catch (e) {
    return fallback;
  }
}

// Cabinet row -> API shape. Comments live in inspection.comments (what the PDF
// and the legacy UI read); they are also exposed top-level for the React page (UI-02).
function parseCabinetRow(row) {
  const inspection = parseJsonField(row.inspection_data, {}) || {};
  return {
    ...row,
    power_supplies: parseJsonField(row.power_supplies, []),
    distribution_blocks: parseJsonField(row.distribution_blocks, []),
    diodes: parseJsonField(row.diodes, []),
    network_equipment: parseJsonField(row.network_equipment, []),
    controllers: parseJsonField(row.controllers, []),
    workstations: parseJsonField(row.workstations, []),
    inspection,
    comments: typeof inspection.comments === 'string' ? inspection.comments : '',
  };
}

// PERF-09: node details for all controllers of all given cabinets in one query.
async function enrichControllers(controllerLists) {
  const ids = [...new Set(controllerLists.flat()
    .map((c) => (c ? c.node_id : undefined))
    .filter((id) => id !== undefined && id !== null && id !== ''))];
  if (!ids.length) return;
  const rows = await R.all(db, `SELECT id, node_name, model, serial, firmware, node_type FROM nodes WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
  const byId = new Map(rows.map((r) => [String(r.id), r]));
  for (const list of controllerLists) {
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      const n = c && byId.get(String(c.node_id));
      if (n) list[i] = { ...c, node_name: n.node_name, model: n.model, serial: n.serial, firmware: n.firmware, node_type: n.node_type };
    }
  }
}

// Live cabinet with the status of its (live) session.
function getLiveCabinet(cabinetId) {
  return R.get(db, `
    SELECT c.*, s.status AS session_status, s.customer_id AS session_customer_id
    FROM cabinets c
    JOIN sessions s ON s.id = c.pm_session_id
    WHERE c.id = ? AND COALESCE(c.deleted, 0) = 0 AND COALESCE(s.deleted, 0) = 0
  `, [cabinetId]);
}

// location_id from a request body: undefined = not sent, null = unassign, else a
// live location of the given session (400 otherwise).
async function resolveLocationId(sessionId, body) {
  if (!R.has(body, 'location_id')) return undefined;
  const v = body.location_id;
  if (v === null || v === '') return null;
  const loc = await R.get(db, `SELECT id FROM cabinet_names WHERE id = ? AND session_id = ? AND COALESCE(deleted, 0) = 0`, [String(v), sessionId]);
  if (!loc) throw R.badRequest('location_id does not refer to a location of this session');
  return loc.id;
}

// Creates a location, or revives a soft-deleted one with the same name (keeps id/uuid).
// Returns { id, existed } where existed=true means a live location already had that name.
async function upsertLocation(sessionId, name, description) {
  const now = R.nowIso();
  const r = await R.run(db, `
    INSERT INTO cabinet_names (id, session_id, location_name, description, sort_order, uuid, synced, deleted, created_at, updated_at)
    VALUES (?, ?, ?, ?, 0, ?, 0, 0, ?, ?)
    ON CONFLICT(session_id, location_name) DO UPDATE SET
      ${R.reviveSet('cabinet_names')}, synced = 0, description = excluded.description, updated_at = excluded.updated_at
    WHERE COALESCE(cabinet_names.deleted, 0) = 1
  `, [uuidv4(), sessionId, name, description || '', R.newUuid(), now, now]);
  const row = await R.get(db, 'SELECT id FROM cabinet_names WHERE session_id = ? AND location_name = ?', [sessionId, name]);
  return { id: row && row.id, existed: r.changes === 0 };
}

const CUSTOMER_FIELDS = ['name', 'location', 'contact_info', 'contact_person', 'email', 'phone', 'address'];
const optText = (v) => (v === null || v === undefined ? null : String(v).trim());

async function getLiveCustomer(customerId) {
  return R.get(db, `SELECT * FROM customers WHERE id = ? AND COALESCE(deleted, 0) = 0`, [customerId]);
}

// For GET routes under /api/sessions/:sessionId and /api/customers/:customerId:
// unknown or deleted parent -> 404 (instead of an empty list that hides typos/deletes).
async function require404Session(sessionId) {
  const s = await R.getLiveSession(db, sessionId);
  if (!s) throw R.notFound('Session not found');
  return s;
}
async function require404Customer(customerId) {
  const c = await getLiveCustomer(customerId);
  if (!c) throw R.notFound('Customer not found');
  return c;
}

// Get all customers
app.get('/api/customers', requireAuth, async (req, res) => {
  try {
    res.json(await R.all(db, `SELECT * FROM customers WHERE COALESCE(deleted, 0) = 0 ORDER BY name`));
  } catch (error) {
    R.sendError(res, error, 'Get customers error');
  }
});

// NEW: Efficient endpoint to get all customers with session counts
app.get('/api/customers/with-counts', requireAuth, async (req, res) => {
  try {
    // Customers with session counts in one query (deleted customers/sessions excluded)
    const customersWithCounts = await R.all(db, `
      SELECT c.*,
             COUNT(s.id) as session_count,
             COUNT(CASE WHEN s.status != 'completed' THEN 1 END) as active_sessions
      FROM customers c
      LEFT JOIN sessions s ON c.id = s.customer_id AND COALESCE(s.deleted, 0) = 0
      WHERE COALESCE(c.deleted, 0) = 0
      GROUP BY c.id
      ORDER BY c.name
    `);
    res.json(customersWithCounts);
  } catch (error) {
    R.sendError(res, error, 'Get customers with counts error');
  }
});

// Get individual customer
app.get('/api/customers/:customerId', requireAuth, async (req, res) => {
  try {
    const customer = await getLiveCustomer(parseInt(req.params.customerId, 10));
    if (!customer) return res.status(404).json({ error: 'Customer not found' });
    res.json(customer);
  } catch (error) {
    R.sendError(res, error, 'Get customer error');
  }
});

// Create customer
app.post('/api/customers', requireAuth, async (req, res) => {
  try {
    const body = req.body || {};
    const name = R.requireString(body, 'name', 'Customer name');
    const now = R.nowIso();
    const values = CUSTOMER_FIELDS.map((f) => (f === 'name' ? name : optText(body[f])));
    const result = await R.run(db, `
      INSERT INTO customers (${CUSTOMER_FIELDS.join(', ')}, uuid, synced, deleted, created_at, updated_at)
      VALUES (${CUSTOMER_FIELDS.map(() => '?').join(', ')}, ?, 0, 0, ?, ?)
    `, [...values, R.newUuid(), now, now]);
    const customer = await R.get(db, 'SELECT * FROM customers WHERE id = ?', [result.lastID]);
    res.json({ success: true, customer });
  } catch (error) {
    R.sendError(res, error, 'Create customer error');
  }
});

// Update customer
app.put('/api/customers/:customerId', requireAuth, async (req, res) => {
  const customerId = parseInt(req.params.customerId, 10);
  try {
    const body = req.body || {};
    if (!(await getLiveCustomer(customerId))) return res.status(404).json({ error: 'Customer not found' });
    if (R.has(body, 'name')) R.requireString(body, 'name', 'Customer name');
    // API-11: only the fields that were sent are changed
    const fields = {};
    for (const f of CUSTOMER_FIELDS) fields[f] = optText;
    const { sets, params } = R.buildPartialSet(body, fields);
    if (!sets.length) return res.status(400).json({ error: 'No fields to update' });
    await R.run(db, `UPDATE customers SET ${sets.join(', ')}, synced = 0, updated_at = ? WHERE id = ?`, [...params, R.nowIso(), customerId]);
    res.json({ success: true, customer: await getLiveCustomer(customerId) });
  } catch (error) {
    R.sendError(res, error, 'Update customer error');
  }
});

// Delete customer
app.delete('/api/customers/:customerId', requireAuth, async (req, res) => {
  const customerId = parseInt(req.params.customerId, 10);
  try {
    // API-06: soft delete of the customer, its sessions (and all their data) and its nodes
    const result = await softDeleteCascade(db, 'customers', customerId);
    if (!result.deleted.customers) return res.status(404).json({ error: 'Customer not found' });
    res.json({ success: true, deleted: result.deleted });
  } catch (error) {
    R.sendError(res, error, 'Delete customer error');
  }
});

// Get PM sessions for a customer
app.get('/api/customers/:customerId/sessions', requireAuth, async (req, res) => {
  const customerId = parseInt(req.params.customerId);
  
  try {
    await require404Customer(customerId);
    // Get sessions with user info and cabinet count (exclude deleted)
    const customerSessions = await db.prepare(`
      SELECT s.*, u.username,
             (SELECT COUNT(*) FROM cabinets c WHERE c.pm_session_id = s.id AND COALESCE(c.deleted, 0) = 0) as cabinet_count
      FROM sessions s
      LEFT JOIN users u ON s.user_id = u.id
      WHERE s.customer_id = ? AND (s.deleted IS NULL OR s.deleted = 0)
      ORDER BY s.created_at DESC
    `).all([customerId]);
    
    res.json(customerSessions);
  } catch (error) {
    R.sendError(res, error, 'Get customer sessions error');
  }
});

// NEW: Efficient endpoint to get ALL sessions with customer info in one call
app.get('/api/sessions/all', requireAuth, async (req, res) => {
  try {
    // Get all sessions with customer and user info in one efficient query (exclude deleted)
    const allSessions = await db.prepare(`
      SELECT s.*, 
             c.name as customer_name,
             c.location as customer_location,
             s.customer_id,
             u.username,
             (SELECT COUNT(*) FROM cabinets cab WHERE cab.pm_session_id = s.id AND COALESCE(cab.deleted, 0) = 0) as cabinet_count
      FROM sessions s
      LEFT JOIN customers c ON s.customer_id = c.id
      LEFT JOIN users u ON s.user_id = u.id
      WHERE (s.deleted IS NULL OR s.deleted = 0)
      ORDER BY s.created_at DESC
    `).all();
    
    res.json(allSessions);
  } catch (error) {
    console.error('Get all sessions error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// NEW: Optimized dashboard statistics endpoint
app.get('/api/dashboard/stats', requireAuth, async (req, res) => {
  try {
    const stats = await R.get(db, `
      SELECT
        (SELECT COUNT(*) FROM customers WHERE COALESCE(deleted, 0) = 0) as total_customers,
        (SELECT COUNT(*) FROM sessions WHERE COALESCE(deleted, 0) = 0) as total_sessions,
        (SELECT COUNT(*) FROM sessions WHERE status = 'completed' AND COALESCE(deleted, 0) = 0) as completed_sessions,
        (SELECT COUNT(*) FROM cabinets c JOIN sessions s ON s.id = c.pm_session_id
          WHERE COALESCE(c.deleted, 0) = 0 AND COALESCE(s.deleted, 0) = 0) as total_cabinets
    `);
    res.json(stats);
  } catch (error) {
    R.sendError(res, error, 'Get dashboard stats error');
  }
});

// Create new session (PM or I&I)
app.post('/api/sessions', requireAuth, async (req, res) => {
  try {
    const body = req.body || {};
    const sessionName = R.requireString(body, 'session_name', 'Session name');
    const sessionType = body.session_type === undefined || body.session_type === null || body.session_type === '' ? 'pm' : body.session_type;
    if (!['pm', 'ii'].includes(sessionType)) return res.status(400).json({ error: "session_type must be 'pm' or 'ii'" });
    const customerId = parseInt(body.customer_id, 10);
    if (!Number.isInteger(customerId)) return res.status(400).json({ error: 'customer_id is required' });
    if (!(await getLiveCustomer(customerId))) return res.status(404).json({ error: 'Customer not found' });

    const sessionId = uuidv4();
    const now = R.nowIso();
    await R.run(db, `
      INSERT INTO sessions (id, customer_id, user_id, session_name, session_type, status, uuid, synced, deleted, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'active', ?, 0, 0, ?, ?)
    `, [sessionId, customerId, req.session.userId, sessionName, sessionType, R.newUuid(), now, now]);
    const session = await R.get(db, 'SELECT * FROM sessions WHERE id = ?', [sessionId]);
    res.json({ success: true, session });
  } catch (error) {
    R.sendError(res, error, 'Create session error');
  }
});

// Snapshot the customer's nodes and mark the session completed, in one transaction.
async function completeSession(sessionId, extra = {}) {
  return R.withTransaction(db, async () => {
    const session = await R.getLiveSession(db, sessionId);
    if (!session) throw R.notFound('Session not found');
    if (session.status === 'completed') return { alreadyCompleted: true };
    const now = R.nowIso();
    // PERF: one INSERT ... SELECT instead of one statement per node; real upsert keeps snapshot ids/uuids
    await R.markDeleted(db, 'session_node_snapshots', `session_id = ?
        AND original_node_id NOT IN (SELECT id FROM nodes WHERE customer_id = ? AND COALESCE(deleted, 0) = 0)`,
    [sessionId, session.customer_id], `snapshots:${sessionId}:${now}`);
    await R.run(db, `
      INSERT INTO session_node_snapshots (
        session_id, original_node_id, node_name, node_type, model, description,
        serial, firmware, version, status, redundant, os_name, os_service_pack,
        bios_version, oem_type_description, assigned_cabinet_name, uuid, synced, deleted, created_at, updated_at
      )
      SELECT ?, n.id, n.node_name, n.node_type, n.model, n.description,
             n.serial, n.firmware, n.version, n.status, n.redundant, n.os_name, n.os_service_pack,
             n.bios_version, n.oem_type_description, c.cabinet_name, ${R.SQL_UUID}, 0, 0, ?, ?
      FROM nodes n
      LEFT JOIN cabinets c ON n.assigned_cabinet_id = c.id AND COALESCE(c.deleted, 0) = 0
      WHERE n.customer_id = ? AND COALESCE(n.deleted, 0) = 0
      ON CONFLICT(session_id, original_node_id) DO UPDATE SET
        node_name = excluded.node_name, node_type = excluded.node_type, model = excluded.model,
        description = excluded.description, serial = excluded.serial, firmware = excluded.firmware,
        version = excluded.version, status = excluded.status, redundant = excluded.redundant,
        os_name = excluded.os_name, os_service_pack = excluded.os_service_pack,
        bios_version = excluded.bios_version, oem_type_description = excluded.oem_type_description,
        assigned_cabinet_name = excluded.assigned_cabinet_name, ${R.reviveSet('session_node_snapshots')}, synced = 0, updated_at = excluded.updated_at
    `, [sessionId, now, now, session.customer_id]);
    const sets = ["status = 'completed'", 'completed_at = ?', 'updated_at = ?', 'synced = 0'];
    const params = [now, now];
    if (extra.session_name) { sets.push('session_name = ?'); params.push(extra.session_name); }
    await R.run(db, `UPDATE sessions SET ${sets.join(', ')} WHERE id = ?`, [...params, sessionId]);
    return { alreadyCompleted: false };
  });
}

// Update session (rename / status). API-11: partial. API-09: status 'completed' goes
// through completeSession (snapshots); a completed session can only be renamed or
// explicitly reopened with status 'active'.
app.put('/api/sessions/:sessionId', requireAuth, async (req, res) => {
  const sessionId = req.params.sessionId;
  try {
    const body = req.body || {};
    const session = await R.getLiveSession(db, sessionId);
    if (!session) return res.status(404).json({ error: 'Session not found' });
    const sessionName = R.has(body, 'session_name') ? R.requireString(body, 'session_name', 'Session name') : undefined;
    const status = R.has(body, 'status') && body.status !== null && body.status !== '' ? body.status : undefined;
    if (status !== undefined && !['active', 'completed'].includes(status)) {
      return res.status(400).json({ error: "status must be 'active' or 'completed'" });
    }
    if (status === 'completed' && session.status !== 'completed') {
      await completeSession(sessionId, { session_name: sessionName });
      return res.json({ success: true, message: 'Session marked as completed' });
    }
    const sets = [];
    const params = [];
    if (sessionName !== undefined) { sets.push('session_name = ?'); params.push(sessionName); }
    if (status === 'active' && session.status === 'completed') sets.push("status = 'active'", 'completed_at = NULL');
    if (!sets.length) return res.json({ success: true, message: 'Nothing to change' });
    await R.run(db, `UPDATE sessions SET ${sets.join(', ')}, synced = 0, updated_at = ? WHERE id = ?`, [...params, R.nowIso(), sessionId]);
    res.json({ success: true });
  } catch (error) {
    R.sendError(res, error, 'Update session error');
  }
});

// Delete PM session (soft delete for sync)
app.delete('/api/sessions/:sessionId', requireAuth, async (req, res) => {
  const sessionId = req.params.sessionId;
  try {
    // API-03/08: one transaction soft-deletes the session and all of its data
    const result = await R.withTransaction(db, async () => {
      const r = await R.softDeleteInTx(db, 'sessions', sessionId);
      if (!r.deleted.sessions) throw R.notFound('Session not found');
      // Controllers assigned to the deleted cabinets become available again (one statement, PERF-09)
      await R.run(db, `
        UPDATE nodes SET assigned_cabinet_id = NULL, assigned_at = NULL
        WHERE assigned_cabinet_id IN (SELECT id FROM cabinets WHERE pm_session_id = ?)
      `, [sessionId]);
      return r;
    });
    res.json({ success: true, message: 'Session marked for deletion and will be synced to cloud', deleted: result.deleted });
  } catch (error) {
    R.sendError(res, error, 'Delete session error');
  }
});

// Get session details
// Check if session is completed (for frontend)
app.get('/api/sessions/:sessionId/status', requireAuth, async (req, res) => {
  const sessionId = req.params.sessionId;
  try {
    const session = await R.getLiveSession(db, sessionId);
    if (!session) return res.status(404).json({ error: 'Session not found' });
    res.json({ sessionId, status: session.status, isCompleted: session.status === 'completed' });
  } catch (error) {
    R.sendError(res, error, 'Get session status error');
  }
});

app.get('/api/sessions/:sessionId', requireAuth, async (req, res) => {
  const sessionId = req.params.sessionId;
  try {
    const session = await R.get(db, `
      SELECT s.*, c.name as customer_name, c.location
      FROM sessions s
      LEFT JOIN customers c ON s.customer_id = c.id
      WHERE s.id = ? AND COALESCE(s.deleted, 0) = 0
    `, [sessionId]);
    if (!session) return res.status(404).json({ error: 'Session not found' });

    const sessionCabinets = await R.all(db, `
      SELECT c.*, cl.location_name, cl.id as location_id
      FROM cabinets c
      LEFT JOIN cabinet_names cl ON c.location_id = cl.id AND COALESCE(cl.deleted, 0) = 0
      WHERE c.pm_session_id = ? AND COALESCE(c.deleted, 0) = 0
      ORDER BY cl.sort_order, cl.location_name, c.created_at
    `, [sessionId]);
    const locations = await R.all(db, `
      SELECT * FROM cabinet_names
      WHERE session_id = ? AND COALESCE(deleted, 0) = 0
      ORDER BY sort_order, location_name
    `, [sessionId]);

    res.json({ ...session, cabinets: sessionCabinets.map(parseCabinetRow), locations });
  } catch (error) {
    R.sendError(res, error, 'Get session details error');
  }
});

// Complete PM session
app.put('/api/sessions/:sessionId/complete', requireAuth, async (req, res) => {
  try {
    const r = await completeSession(req.params.sessionId);
    res.json({
      success: true,
      alreadyCompleted: r.alreadyCompleted,
      message: r.alreadyCompleted ? 'Session was already completed' : 'Session marked as completed',
    });
  } catch (error) {
    R.sendError(res, error, 'Complete session error');
  }
});

// Duplicate a session (API-15). Everything happens in one transaction:
//  - session_type and the I&I header are copied, new uuid
//  - live locations are copied and cabinets point at the COPIED locations
//  - live cabinets are copied (readings cleared, inspection reset)
//  - controllers keep their assignment; a controller is only assigned to the new
//    cabinet when it is currently unassigned (it is not taken from the source session)
//  - live maintenance rows are copied as empty rows
app.post('/api/sessions/:sessionId/duplicate', requireAuth, async (req, res) => {
  const sourceSessionId = req.params.sessionId;
  try {
    const sessionName = R.requireString(req.body || {}, 'session_name', 'Session name');
    const newSessionId = await R.withTransaction(db, async () => {
      const src = await R.getLiveSession(db, sourceSessionId);
      if (!src) throw R.notFound('Source session not found');
      const now = R.nowIso();
      const newId = uuidv4();
      await R.run(db, `
        INSERT INTO sessions (id, customer_id, user_id, session_name, session_type, status, uuid, synced, deleted,
                              deltav_system_id, ii_location, ii_performed_by, ii_customer_name, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'active', ?, 0, 0, ?, ?, ?, ?, ?, ?)
      `, [newId, src.customer_id, req.session.userId, sessionName, src.session_type || 'pm', R.newUuid(),
        src.deltav_system_id || null, src.ii_location || null, src.ii_performed_by || null, src.ii_customer_name || null, now, now]);

      const locationMap = new Map();
      const srcLocations = await R.all(db, `SELECT * FROM cabinet_names WHERE session_id = ? AND COALESCE(deleted, 0) = 0`, [sourceSessionId]);
      for (const loc of srcLocations) {
        const locId = uuidv4();
        locationMap.set(loc.id, locId);
        await R.run(db, `
          INSERT INTO cabinet_names (id, session_id, location_name, description, is_collapsed, sort_order, uuid, synced, deleted, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
        `, [locId, newId, loc.location_name, loc.description || '', loc.is_collapsed || 0, loc.sort_order || 0, R.newUuid(), now, now]);
      }

      const srcCabinets = await R.all(db, `SELECT * FROM cabinets WHERE pm_session_id = ? AND COALESCE(deleted, 0) = 0 ORDER BY created_at`, [sourceSessionId]);
      for (const cab of srcCabinets) {
        const cabId = uuidv4();
        const powerSupplies = parseJsonField(cab.power_supplies, []).map((ps) => ({
          voltage_type: ps.voltage_type, dc_reading: '', line_neutral: '', line_ground: '', neutral_ground: '', status: 'pass',
        }));
        const diodes = parseJsonField(cab.diodes, []).map(() => ({ dc_reading: '', status: 'pass' }));
        const controllers = parseJsonField(cab.controllers, []);
        await R.run(db, `
          INSERT INTO cabinets (id, pm_session_id, cabinet_name, cabinet_type, cabinet_location, cabinet_date, status,
                                power_supplies, distribution_blocks, diodes, network_equipment, inspection_data, controllers,
                                workstations, location_id, uuid, synced, deleted, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, '{}', ?, ?, ?, ?, 0, 0, ?, ?)
        `, [cabId, newId, cab.cabinet_name, cab.cabinet_type || 'cabinet', cab.cabinet_location || cab.cabinet_name, cab.cabinet_date,
          JSON.stringify(powerSupplies), cab.distribution_blocks || '[]', JSON.stringify(diodes), cab.network_equipment || '[]',
          JSON.stringify(controllers), cab.workstations || '[]', cab.location_id ? (locationMap.get(cab.location_id) || null) : null,
          R.newUuid(), now, now]);
        const nodeIds = controllers.map((c) => c && c.node_id).filter((id) => id !== undefined && id !== null && id !== '');
        if (nodeIds.length) {
          await R.run(db, `
            UPDATE nodes SET assigned_cabinet_id = ?, assigned_at = ?, updated_at = ?
            WHERE id IN (${nodeIds.map(() => '?').join(',')}) AND customer_id = ? AND COALESCE(deleted, 0) = 0
              AND (assigned_cabinet_id IS NULL OR assigned_cabinet_id NOT IN (
                SELECT c.id FROM cabinets c JOIN sessions s ON s.id = c.pm_session_id
                WHERE COALESCE(c.deleted, 0) = 0 AND COALESCE(s.deleted, 0) = 0))
          `, [cabId, now, now, ...nodeIds, src.customer_id]);
        }
      }

      await R.run(db, `
        INSERT INTO session_node_maintenance (
          session_id, node_id, dv_checked, os_checked, macafee_checked, free_time, redundancy_checked,
          cold_restart_checked, no_errors_checked, hdd_replaced, performance_type, performance_value,
          hf_updated, firmware_updated_checked, completed, uuid, synced, deleted, created_at, updated_at
        )
        SELECT ?, m.node_id, 0, 0, 0, NULL, 0, 0, 0, 0, COALESCE(m.performance_type, 'free_time'), NULL, 0, 0, 0,
               ${R.SQL_UUID}, 0, 0, ?, ?
        FROM session_node_maintenance m
        JOIN nodes n ON n.id = m.node_id AND COALESCE(n.deleted, 0) = 0
        WHERE m.session_id = ? AND COALESCE(m.deleted, 0) = 0
      `, [newId, now, now, sourceSessionId]);
      return newId;
    });

    const newSession = await R.get(db, `
      SELECT s.*, c.name as customer_name, c.location
      FROM sessions s LEFT JOIN customers c ON s.customer_id = c.id
      WHERE s.id = ?
    `, [newSessionId]);
    res.json({ success: true, session: newSession, message: 'Session duplicated successfully' });
  } catch (error) {
    R.sendError(res, error, 'Duplicate session error');
  }
});

// Create cabinet / rack. UI-16: stores the location chosen at create time
// (location_id, or free-text `location` which is matched to / creates a location).
app.post('/api/cabinets', requireAuth, async (req, res) => {
  try {
    const body = req.body || {};
    const sessionId = body.pm_session_id;
    if (!R.isNonEmptyString(sessionId)) return res.status(400).json({ error: 'pm_session_id is required' });
    const cabinetName = R.requireString(body, 'cabinet_name', 'Cabinet name');
    const cabinetType = R.isNonEmptyString(body.cabinet_type) ? body.cabinet_type.trim() : 'cabinet';
    for (const key of ['power_supplies', 'distribution_blocks', 'diodes', 'network_equipment', 'controllers', 'workstations']) {
      if (R.has(body, key) && body[key] !== null && !Array.isArray(body[key])) return res.status(400).json({ error: `${key} must be an array` });
    }
    const inspection = {
      cabinet_fans: 'pass', controller_leds: 'pass', io_status: 'pass', network_status: 'pass', temperatures: 'pass',
      is_clean: 'pass', clean_filter_installed: 'pass', ground_inspection: 'pass', comments: '',
      ...(body.inspection && typeof body.inspection === 'object' ? body.inspection : {}),
    };
    if (typeof body.comments === 'string') inspection.comments = body.comments;

    const cabinetId = uuidv4();
    await R.withTransaction(db, async () => {
      await R.assertSessionWritable(db, sessionId, 'add a cabinet');
      let locationId = await resolveLocationId(sessionId, body);
      if (locationId === undefined && R.isNonEmptyString(body.location)) {
        locationId = (await upsertLocation(sessionId, body.location.trim(), '')).id;
      }
      const now = R.nowIso();
      await R.run(db, `
        INSERT INTO cabinets (id, pm_session_id, cabinet_name, cabinet_type, cabinet_location, cabinet_date, status,
                              power_supplies, distribution_blocks, diodes, network_equipment, controllers, workstations,
                              inspection_data, location_id, uuid, synced, deleted, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
      `, [cabinetId, sessionId, cabinetName, cabinetType, cabinetName, body.cabinet_date || null,
        JSON.stringify(body.power_supplies || []), JSON.stringify(body.distribution_blocks || []),
        JSON.stringify(body.diodes || []), JSON.stringify(body.network_equipment || []),
        JSON.stringify(body.controllers || []), JSON.stringify(body.workstations || []),
        JSON.stringify(inspection), locationId || null, R.newUuid(), now, now]);
    });
    const row = await R.get(db, 'SELECT * FROM cabinets WHERE id = ?', [cabinetId]);
    res.json({ success: true, cabinet: parseCabinetRow(row) });
  } catch (error) {
    R.sendError(res, error, 'Create cabinet error');
  }
});

// Get cabinet details
app.get('/api/cabinets/:cabinetId', requireAuth, async (req, res) => {
  try {
    const row = await getLiveCabinet(req.params.cabinetId);
    if (!row) return res.status(404).json({ error: 'Cabinet not found' });
    const cabinet = parseCabinetRow(row);
    await enrichControllers([cabinet.controllers]);
    delete cabinet.session_status;
    delete cabinet.session_customer_id;
    res.json(cabinet);
  } catch (error) {
    R.sendError(res, error, 'Get cabinet details error');
  }
});

// Save cabinet. API-11: only the sent fields change. UI-02: top-level `comments`
// is stored in inspection.comments.
app.put('/api/cabinets/:cabinetId', requireAuth, async (req, res) => {
  const cabinetId = req.params.cabinetId;
  try {
    const body = req.body || {};
    await R.withTransaction(db, async () => {
      const cab = await getLiveCabinet(cabinetId);
      if (!cab) throw R.notFound('Cabinet not found');
      if (cab.session_status === 'completed') throw R.sessionLockedError('modify cabinet data');

      const sets = [];
      const params = [];
      const set = (col, val) => { sets.push(`${col} = ?`); params.push(val); };
      if (R.has(body, 'cabinet_name')) {
        const name = R.requireString(body, 'cabinet_name', 'Cabinet name');
        set('cabinet_name', name);
        set('cabinet_location', name); // legacy column kept in sync with the name
      }
      if (R.has(body, 'cabinet_type')) set('cabinet_type', R.isNonEmptyString(body.cabinet_type) ? body.cabinet_type.trim() : 'cabinet');
      if (R.has(body, 'cabinet_date')) set('cabinet_date', body.cabinet_date || null);
      if (R.has(body, 'status')) set('status', body.status || 'active');
      for (const key of ['power_supplies', 'distribution_blocks', 'diodes', 'network_equipment', 'controllers', 'workstations']) {
        if (!R.has(body, key)) continue;
        if (body[key] !== null && !Array.isArray(body[key])) throw R.badRequest(`${key} must be an array`);
        set(key, JSON.stringify(body[key] || []));
      }
      if (R.has(body, 'inspection') || typeof body.comments === 'string') {
        if (R.has(body, 'inspection') && (typeof body.inspection !== 'object' || Array.isArray(body.inspection))) {
          throw R.badRequest('inspection must be an object');
        }
        const stored = parseJsonField(cab.inspection_data, {}) || {};
        const inspection = R.has(body, 'inspection') && body.inspection !== null ? { ...body.inspection } : stored;
        if (typeof body.comments === 'string') inspection.comments = body.comments;
        // UI-02: an inspection object without `comments` must not wipe the stored notes
        else if (!R.has(inspection, 'comments') && R.has(stored, 'comments')) inspection.comments = stored.comments;
        set('inspection_data', JSON.stringify(inspection));
      }
      const locationId = await resolveLocationId(cab.pm_session_id, body);
      if (locationId !== undefined) set('location_id', locationId);
      if (!sets.length) throw R.badRequest('No fields to update');
      await R.run(db, `UPDATE cabinets SET ${sets.join(', ')}, synced = 0, updated_at = ? WHERE id = ?`, [...params, R.nowIso(), cabinetId]);
    });
    res.json({ success: true, message: 'Cabinet data saved successfully' });
  } catch (error) {
    R.sendError(res, error, 'Save cabinet data error');
  }
});

// Delete cabinet
app.delete('/api/cabinets/:cabinetId', requireAuth, async (req, res) => {
  const cabinetId = req.params.cabinetId;
  try {
    // API-07: soft delete (sync tombstone) and freeing its controllers, atomically
    await R.withTransaction(db, async () => {
      const cab = await getLiveCabinet(cabinetId);
      if (!cab) throw R.notFound('Cabinet not found');
      if (cab.session_status === 'completed') throw R.sessionLockedError('delete a cabinet');
      const r = await R.softDeleteInTx(db, 'cabinets', cabinetId);
      if (!r.deleted.cabinets) throw R.notFound('Cabinet not found');
      // free the controllers assigned to it (one statement, PERF-09)
      await R.run(db, `UPDATE nodes SET assigned_cabinet_id = NULL, assigned_at = NULL WHERE assigned_cabinet_id = ?`, [cabinetId]);
    });
    res.json({ success: true, message: 'Cabinet deleted successfully' });
  } catch (error) {
    R.sendError(res, error, 'Delete cabinet error');
  }
});

// Bulk import customers
app.post('/api/customers/bulk-import', requireAuth, async (req, res) => {
  const { customers } = req.body || {};
  if (!customers || !Array.isArray(customers) || customers.length === 0) {
    return res.status(400).json({ error: 'No customer data provided' });
  }
  try {
    // PERF/API-13: one transaction, one lookup of existing names
    const imported = await R.withTransaction(db, async () => {
      const existing = new Set((await R.all(db, `SELECT name FROM customers WHERE COALESCE(deleted, 0) = 0`)).map((r) => r.name));
      const now = R.nowIso();
      let count = 0;
      for (const customer of customers) {
        if (!customer || !R.isNonEmptyString(customer.name)) continue;
        const name = customer.name.trim();
        if (existing.has(name)) continue;
        existing.add(name);
        await R.run(db, `
          INSERT INTO customers (name, location, contact_info, contact_person, email, phone, address, uuid, synced, deleted, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
        `, [name, optText(customer.location) || '', optText(customer.contact_info) || '', optText(customer.contact_person),
          optText(customer.email), optText(customer.phone), optText(customer.address), R.newUuid(), now, now]);
        count++;
      }
      return count;
    });
    res.json({ success: true, imported, total: customers.length });
  } catch (error) {
    R.sendError(res, error, 'Bulk import customers error');
  }
});

// Cabinet Location Management API Endpoints

// Get all locations for a session
app.get('/api/sessions/:sessionId/locations', requireAuth, async (req, res) => {
  try {
    await require404Session(req.params.sessionId);
    const locations = await R.all(db, `
      SELECT * FROM cabinet_names
      WHERE session_id = ? AND COALESCE(deleted, 0) = 0
      ORDER BY sort_order, location_name
    `, [req.params.sessionId]);
    res.json(locations);
  } catch (error) {
    R.sendError(res, error, 'Get locations error');
  }
});

// Create new location
app.post('/api/sessions/:sessionId/locations', requireAuth, async (req, res) => {
  const sessionId = req.params.sessionId;
  try {
    const body = req.body || {};
    const name = R.requireString(body, 'location_name', 'Location name');
    const result = await R.withTransaction(db, async () => {
      await R.assertSessionWritable(db, sessionId, 'add a location');
      const r = await upsertLocation(sessionId, name, typeof body.description === 'string' ? body.description : '');
      if (r.existed) throw R.conflict('Location name already exists in this session');
      return r;
    });
    const location = await R.get(db, 'SELECT * FROM cabinet_names WHERE id = ?', [result.id]);
    res.json({ success: true, location });
  } catch (error) {
    R.sendError(res, error, 'Create location error', 'Location name already exists in this session');
  }
});

// Update location
app.put('/api/locations/:locationId', requireAuth, async (req, res) => {
  const locationId = req.params.locationId;
  try {
    const body = req.body || {};
    const loc = await R.get(db, `SELECT * FROM cabinet_names WHERE id = ? AND COALESCE(deleted, 0) = 0`, [locationId]);
    if (!loc) return res.status(404).json({ error: 'Location not found' });
    await R.assertSessionWritable(db, loc.session_id, 'modify a location');
    if (R.has(body, 'location_name')) body.location_name = R.requireString(body, 'location_name', 'Location name');
    const { sets, params } = R.buildPartialSet(body, {
      location_name: true,
      description: (v) => (v === null ? '' : String(v)),
      is_collapsed: (v) => (v ? 1 : 0),
      sort_order: (v) => parseInt(v, 10) || 0,
    });
    if (!sets.length) return res.status(400).json({ error: 'No fields to update' });
    await R.run(db, `UPDATE cabinet_names SET ${sets.join(', ')}, synced = 0, updated_at = ? WHERE id = ?`, [...params, R.nowIso(), locationId]);
    res.json({ success: true, message: 'Location updated successfully' });
  } catch (error) {
    R.sendError(res, error, 'Update location error', 'Location name already exists in this session');
  }
});

// Delete location
app.delete('/api/locations/:locationId', requireAuth, async (req, res) => {
  const locationId = req.params.locationId;
  try {
    await R.withTransaction(db, async () => {
      const loc = await R.get(db, `SELECT * FROM cabinet_names WHERE id = ? AND COALESCE(deleted, 0) = 0`, [locationId]);
      if (!loc) throw R.notFound('Location not found');
      await R.assertSessionWritable(db, loc.session_id, 'delete a location');
      const r = await R.softDeleteInTx(db, 'cabinet_names', locationId);
      if (!r.deleted.cabinet_names) throw R.notFound('Location not found');
      // cabinets in it become unassigned (same transaction)
      await R.run(db, `UPDATE cabinets SET location_id = NULL, synced = 0, updated_at = ? WHERE location_id = ?`, [R.nowIso(), locationId]);
    });
    res.json({ success: true, message: 'Location deleted successfully' });
  } catch (error) {
    R.sendError(res, error, 'Delete location error');
  }
});

// Assign cabinet to location
// NOTE (DEAD-06): no caller in the React or legacy UI; kept for compatibility.
app.post('/api/cabinets/:cabinetId/assign-location', requireAuth, async (req, res) => {
  const cabinetId = req.params.cabinetId;
  try {
    const body = req.body || {};
    const cab = await getLiveCabinet(cabinetId);
    if (!cab) return res.status(404).json({ error: 'Cabinet not found' });
    if (cab.session_status === 'completed') throw R.sessionLockedError('change a cabinet location');
    const locationId = await resolveLocationId(cab.pm_session_id, { location_id: R.has(body, 'location_id') ? body.location_id : null });
    await R.run(db, `UPDATE cabinets SET location_id = ?, synced = 0, updated_at = ? WHERE id = ?`, [locationId, R.nowIso(), cabinetId]);
    res.json({ success: true, message: 'Cabinet assigned to location successfully' });
  } catch (error) {
    R.sendError(res, error, 'Assign cabinet to location error');
  }
});

// Bulk import cabinets
app.post('/api/cabinets/bulk-import', requireAuth, async (req, res) => {
  const { cabinets, session_id } = req.body || {};
  if (!cabinets || !Array.isArray(cabinets) || cabinets.length === 0) {
    return res.status(400).json({ error: 'No cabinet data provided' });
  }
  if (!session_id) return res.status(400).json({ error: 'Session ID is required' });
  try {
    const imported = await R.withTransaction(db, async () => {
      await R.assertSessionWritable(db, session_id, 'add cabinets');
      const existing = new Set((await R.all(db, `SELECT cabinet_name FROM cabinets WHERE pm_session_id = ? AND COALESCE(deleted, 0) = 0`, [session_id])).map((r) => r.cabinet_name));
      const now = R.nowIso();
      let count = 0;
      for (const cabinet of cabinets) {
        if (!cabinet || !R.isNonEmptyString(cabinet.cabinet_name)) continue;
        const name = cabinet.cabinet_name.trim();
        if (existing.has(name)) continue;
        existing.add(name);
        await R.run(db, `
          INSERT INTO cabinets (id, pm_session_id, cabinet_name, cabinet_type, cabinet_location, cabinet_date, status,
                                power_supplies, distribution_blocks, diodes, network_equipment, controllers, workstations,
                                inspection_data, uuid, synced, deleted, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, 'active', '[]', '[]', '[]', '[]', '[]', '[]', '{}', ?, 0, 0, ?, ?)
        `, [uuidv4(), session_id, name, R.isNonEmptyString(cabinet.cabinet_type) ? cabinet.cabinet_type : 'cabinet', name,
          cabinet.cabinet_date || now.split('T')[0], R.newUuid(), now, now]);
        count++;
      }
      return count;
    });
    res.json({ success: true, imported, total: cabinets.length });
  } catch (error) {
    R.sendError(res, error, 'Bulk import cabinets error');
  }
});

// Professional PDF generation
app.post('/api/cabinets/:cabinetId/pdf', requireAuth, async (req, res) => {
  const cabinetId = req.params.cabinetId;
  try {
    const cabinetData = await R.get(db, `
      SELECT c.*, s.session_name, cu.name as customer_name, cu.location
      FROM cabinets c
      JOIN sessions s ON c.pm_session_id = s.id AND COALESCE(s.deleted, 0) = 0
      LEFT JOIN customers cu ON s.customer_id = cu.id
      WHERE c.id = ? AND COALESCE(c.deleted, 0) = 0
    `, [cabinetId]);
    if (!cabinetData) return res.status(404).json({ error: 'Cabinet not found' });

    const cabinet = parseCabinetRow(cabinetData);
    await enrichControllers([cabinet.controllers]);

    // API-19: every user-supplied string is HTML-escaped before it reaches the template
    const pdfHtml = generatePDFHtml(R.escapeDeep({
      cabinet,
      sessionInfo: {
        session_name: cabinetData.session_name || '',
        customer_name: cabinetData.customer_name || '',
        location: cabinetData.location || '',
      },
    }));

    const pdfBuffer = await pdfRenderer.render(pdfHtml, {
      format: 'A4', printBackground: true, margin: PDF_MARGINS,
      preferCSSPageSize: true, displayHeaderFooter: false, tagged: false, outline: false, scale: 0.9,
    }, { timeout: 60000 });
    console.log(`📊 PDF generated: ${(pdfBuffer.length / 1024).toFixed(1)} KB`);

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="cabinet-pm-${R.fileSafe(cabinetData.cabinet_name)}-${new Date().toISOString().split('T')[0]}.pdf"`);
    res.send(pdfBuffer);
  } catch (error) {
    if (error instanceof R.HttpError) return R.sendError(res, error);
    console.error('Error generating PDF:', error);
    res.status(500).json({ error: 'Error generating PDF' });
  }
});

// Bulk PDF export for entire session - Combined into single PDF
// Options for the combined session report, from the JSON body (POST) or the query (GET).
function readSessionPdfOptions(req) {
  const src = req.method === 'GET' ? (req.query || {}) : (req.body || {});
  let { nodeFilterMode, selectedNodeIds, customCustomerName, diagnostics } = src;
  if (req.method === 'GET') {
    if (typeof selectedNodeIds === 'string') selectedNodeIds = selectedNodeIds.split(',').filter(Boolean);
    diagnostics = undefined; // only accepted in a POST body
  }
  if (selectedNodeIds === undefined || selectedNodeIds === null) selectedNodeIds = [];
  if (!Array.isArray(selectedNodeIds)) throw R.badRequest('selectedNodeIds must be an array of node ids');
  const ids = selectedNodeIds.map((v) => Number(v));
  if (ids.some((v) => !Number.isInteger(v))) throw R.badRequest('selectedNodeIds must be an array of node ids');
  if (ids.length && !['include', 'exclude'].includes(nodeFilterMode)) throw R.badRequest("nodeFilterMode must be 'include' or 'exclude'");
  if (customCustomerName !== undefined && customCustomerName !== null && typeof customCustomerName !== 'string') {
    throw R.badRequest('customCustomerName must be a string');
  }
  if (diagnostics !== undefined && diagnostics !== null && !Array.isArray(diagnostics)) throw R.badRequest('diagnostics must be an array');
  return { nodeFilterMode, selectedNodeIds: ids, customCustomerName: customCustomerName || '', diagnostics: diagnostics || undefined };
}

// Combined session PM report (single PDF). Also served as /api/sessions/:id/pdf (DEAD-13 / UI-11).
async function exportSessionPdf(req, res) {
  const sessionId = req.params.sessionId;
  try {
    const { nodeFilterMode, selectedNodeIds, customCustomerName, diagnostics } = readSessionPdfOptions(req);
    const session = await R.get(db, `
      SELECT s.*, c.name as customer_name, c.location
      FROM sessions s
      LEFT JOIN customers c ON s.customer_id = c.id
      WHERE s.id = ? AND COALESCE(s.deleted, 0) = 0
    `, [sessionId]);
    if (!session) return res.status(404).json({ error: 'Session not found' });

    const cabinetRows = await R.all(db, `SELECT * FROM cabinets WHERE pm_session_id = ? AND COALESCE(deleted, 0) = 0 ORDER BY created_at`, [sessionId]);
    const sessionCabinets = cabinetRows.map(parseCabinetRow);
    await enrichControllers(sessionCabinets.map((c) => c.controllers));
    if (selectedNodeIds.length) {
      const selected = new Set(selectedNodeIds);
      for (const cab of sessionCabinets) {
        cab.controllers = cab.controllers.filter((c) => (nodeFilterMode === 'include') === selected.has(Number(c && c.node_id)));
      }
    }

    const maintCols = `snm.dv_checked, snm.os_checked, snm.macafee_checked, snm.free_time,
                 snm.redundancy_checked, snm.cold_restart_checked, snm.no_errors_checked,
                 snm.hdd_replaced, snm.performance_type, snm.performance_value,
                 snm.hf_updated, snm.firmware_updated_checked`;
    let nodeMaintenanceData;
    if (selectedNodeIds.length) {
      const placeholders = selectedNodeIds.map(() => '?').join(',');
      nodeMaintenanceData = await R.all(db, `
        SELECT n.id as node_id, n.node_name, n.node_type, n.model, ${maintCols}
        FROM nodes n
        LEFT JOIN session_node_maintenance snm ON n.id = snm.node_id AND snm.session_id = ? AND COALESCE(snm.deleted, 0) = 0
        WHERE n.customer_id = ? AND COALESCE(n.deleted, 0) = 0
          AND n.id ${nodeFilterMode === 'include' ? 'IN' : 'NOT IN'} (${placeholders})
      `, [sessionId, session.customer_id, ...selectedNodeIds]);
    } else {
      nodeMaintenanceData = await R.all(db, `
        SELECT snm.*, n.node_name, n.node_type, n.model
        FROM session_node_maintenance snm
        LEFT JOIN nodes n ON snm.node_id = n.id
        WHERE snm.session_id = ? AND COALESCE(snm.deleted, 0) = 0
      `, [sessionId]);
    }

    // API-19: escape all user text before it is put into the report HTML
    const combinedHtml = await generateCombinedPDFHtml({
      session: R.escapeDeep(session),
      cabinets: R.escapeDeep(sessionCabinets),
      customer: R.escapeDeep({ name: customCustomerName || session.customer_name, location: session.location }),
      nodeMaintenanceData: R.escapeDeep(nodeMaintenanceData),
      // UI-13: client-sent diagnostics may use `description` instead of `error_description`
      diagnosticsData: diagnostics ? R.escapeDeep(diagnostics.map((d) => (d && typeof d === 'object'
        ? { ...d, error_description: d.error_description != null ? d.error_description : d.description } : d))) : undefined,
      sessionId,
    });

    const pdfBuffer = await pdfRenderer.render(combinedHtml, {
      format: 'A4', printBackground: true, margin: PDF_MARGINS,
      preferCSSPageSize: true, displayHeaderFooter: false, tagged: false, outline: false, scale: 0.9,
    }, { timeout: 120000 });
    console.log(`📊 Combined PDF generated: ${(pdfBuffer.length / 1024).toFixed(1)} KB`);

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${R.fileSafe(session.session_name)}-Complete-PM-Report.pdf"`);
    res.send(pdfBuffer);
  } catch (error) {
    if (error instanceof R.HttpError) return R.sendError(res, error);
    console.error('Error generating combined PDF:', error);
    res.status(500).json({ error: 'Error generating combined PDF' });
  }
}

app.post('/api/sessions/:sessionId/export-pdfs', requireAuth, exportSessionPdf);
// DEAD-13 / UI-11: the React session page calls /api/sessions/:id/pdf; same report.
app.post('/api/sessions/:sessionId/pdf', requireAuth, exportSessionPdf);
app.get('/api/sessions/:sessionId/pdf', requireAuth, exportSessionPdf);

// Voltage range specifications
const VOLTAGE_RANGES = {
  '24VDC': { min: 22.8, max: 25.2, type: 'DC' },
  '12VDC': { min: 11.4, max: 12.6, type: 'DC' },
  // AC voltage ranges
  'line_neutral': { min: 100, max: 130, type: 'AC', unit: 'V' },
  'line_ground': { min: 100, max: 130, type: 'AC', unit: 'V' },
  'neutral_ground': { min: 0, max: 1000, type: 'AC', unit: 'mV' }
};

function checkVoltageInRange(voltage, voltageType) {
  const numVoltage = parseFloat(voltage);
  if (isNaN(numVoltage)) return { inRange: true, message: '' };
  
  const range = VOLTAGE_RANGES[voltageType];
  if (!range) return { inRange: true, message: '' };
  
  const inRange = numVoltage >= range.min && numVoltage <= range.max;
  const unit = range.unit || 'V';
  const message = inRange ? '' : `${voltageType} reading ${numVoltage}${unit} is outside normal range (${range.min}-${range.max}${unit})`;
  
  return { inRange, message };
}

// Weighted risk scoring system
const RISK_WEIGHTS = {
  // Inspection items
  cabinet_fans: { weight: 8, level: 'MODERATE', description: 'affects controller efficiency and hardware lifetime' },
  controller_leds: { weight: 25, level: 'SUPER CRITICAL', description: 'indicates critical system fault' },
  io_status: { weight: 20, level: 'CRITICAL', description: 'communication failure affects process control' },
  network_status: { weight: 20, level: 'CRITICAL', description: 'network failure affects system connectivity' },
  temperatures: { weight: 4, level: 'SLIGHT', description: 'environmental conditions outside optimal range' },
  is_clean: { weight: 3, level: 'SLIGHT', description: 'cleanliness affects long-term reliability' },
  clean_filter_installed: { weight: 3, level: 'SLIGHT', description: 'filter maintenance affects air quality' },
  ground_inspection: { weight: 10, level: 'MODERATE', description: 'electrical safety concern' },
  
  // Power supply failures
  power_supply_fail: { weight: 8, level: 'MODERATE', description: 'power supply voltage out of spec' },
  voltage_out_of_range: { weight: 12, level: 'MODERATE', description: 'voltage deviation may cause instability' },
  
  // Network equipment specific
  network_equipment_entron: { weight: 20, level: 'CRITICAL', description: 'Entron switch failure is critical' },
  network_equipment_other: { weight: 8, level: 'MODERATE', description: 'network equipment failure' }
};

function generateRiskAssessment(cabinets, nodeMaintenanceData = []) {
  let riskScore = 0;
  let criticalIssues = [];
  let warnings = [];
  let moderateIssues = [];
  let slightIssues = [];
  let totalComponents = 0;
  let failedComponents = 0;
  let riskBreakdown = [];
  
  // Performance risk assessment from node maintenance data
  nodeMaintenanceData.forEach(maintenance => {
    if (maintenance.performance_value && maintenance.performance_type) {
      const nodeName = maintenance.node_name || `Node ${maintenance.node_id}`;
      
      if (maintenance.performance_type === 'perf_index' && maintenance.performance_value <= 2) {
        const weight = 15; // High risk for poor performance index
        riskScore += weight;
                 riskBreakdown.push(`${nodeName}: Poor performance index (${maintenance.performance_value}/5)`);
         moderateIssues.push(`${nodeName}: Performance index ${maintenance.performance_value}/5 indicates degraded controller performance`);
       } else if (maintenance.performance_type === 'free_time' && maintenance.performance_value <= 28) {
         const weight = 12; // Moderate risk for low free time
         riskScore += weight;
         riskBreakdown.push(`${nodeName}: Low free time (${maintenance.performance_value}%)`);
        moderateIssues.push(`${nodeName}: Free time ${maintenance.performance_value}% indicates high controller utilization`);
      }
    }
  });
  
  cabinets.forEach((cabinet, cabinetIndex) => {
    const cabinetName = cabinet.cabinet_name || `Cabinet ${cabinetIndex + 1}`;
    
    // Check power supplies
    if (cabinet.power_supplies) {
      cabinet.power_supplies.forEach((ps, psIndex) => {
        totalComponents++;
        
        // Check status
        if (ps.status === 'fail') {
          failedComponents++;
          const weight = RISK_WEIGHTS.power_supply_fail.weight;
          riskScore += weight;
          riskBreakdown.push(`${cabinetName}: Power Supply ${psIndex + 1} voltage out of spec`);
          moderateIssues.push(`${cabinetName}: Power Supply ${psIndex + 1} (${ps.voltage_type}) voltage out of spec`);
        }
        
        // Check DC voltage ranges
        if (ps.dc_reading) {
          const voltageCheck = checkVoltageInRange(ps.dc_reading, ps.voltage_type);
          if (!voltageCheck.inRange) {
            const weight = RISK_WEIGHTS.voltage_out_of_range.weight;
            riskScore += weight;
            riskBreakdown.push(`${cabinetName}: DC voltage out of range`);
            moderateIssues.push(`${cabinetName}: ${voltageCheck.message}`);
          }
        }
        
        // Check AC voltage ranges (slight risk)
        ['line_neutral', 'line_ground', 'neutral_ground'].forEach(measurement => {
          if (ps[measurement] !== undefined && ps[measurement] !== '') {
            const voltageCheck = checkVoltageInRange(ps[measurement], measurement);
            if (!voltageCheck.inRange) {
              const weight = 3; // Slight risk for AC voltage issues
              riskScore += weight;
              riskBreakdown.push(`${cabinetName}: ${measurement.replace('_', ' ')} out of range`);
              slightIssues.push(`${cabinetName}: ${voltageCheck.message}`);
            }
          }
        });
      });
    }
    
    // Check distribution blocks
    if (cabinet.distribution_blocks) {
      cabinet.distribution_blocks.forEach((db, dbIndex) => {
        totalComponents++;
        if (db.status === 'fail') {
          failedComponents++;
          const weight = 8; // Moderate risk
          riskScore += weight;
          riskBreakdown.push(`${cabinetName}: Distribution Block ${dbIndex + 1} voltage out of spec`);
          moderateIssues.push(`${cabinetName}: Distribution Block ${dbIndex + 1} voltage out of spec`);
        }
      });
    }
    
    // Check diodes
    if (cabinet.diodes) {
      cabinet.diodes.forEach((diode, diodeIndex) => {
        totalComponents++;
        if (diode.status === 'fail') {
          failedComponents++;
          const weight = 6; // Moderate risk
          riskScore += weight;
          riskBreakdown.push(`${cabinetName}: Diode ${diodeIndex + 1} voltage out of spec`);
          moderateIssues.push(`${cabinetName}: Diode ${diodeIndex + 1} voltage out of spec`);
        }
      });
    }
    
    // Check network equipment with special Entron handling
    if (cabinet.network_equipment) {
      cabinet.network_equipment.forEach((ne, neIndex) => {
        totalComponents++;
        if (ne.status === 'fail') {
          failedComponents++;
          const isEntron = ne.model_number && ne.model_number.toLowerCase().includes('entron');
          const weight = isEntron ? RISK_WEIGHTS.network_equipment_entron.weight : RISK_WEIGHTS.network_equipment_other.weight;
          riskScore += weight;
          riskBreakdown.push(`${cabinetName}: ${ne.equipment_type} ${ne.model_number || ''} voltage out of spec`);
          
          if (isEntron) {
            criticalIssues.push(`${cabinetName}: Entron switch voltage out of spec - Critical network infrastructure failure`);
          } else {
            moderateIssues.push(`${cabinetName}: ${ne.equipment_type} ${ne.model_number || ''} voltage out of spec`);
          }
        }
      });
    }
    
    // Check inspection items with weighted scoring
    const inspection = cabinet.inspection || {};
    
    Object.keys(RISK_WEIGHTS).forEach(key => {
      if (key.startsWith('power_supply') || key.startsWith('network_equipment') || key === 'voltage_out_of_range') return;
      
      if (inspection[key] === 'fail') {
        totalComponents++; // Count inspection items as components
        failedComponents++;
        const riskItem = RISK_WEIGHTS[key];
        const weight = riskItem.weight;
        riskScore += weight;
        riskBreakdown.push(`${cabinetName}: ${key.replace(/_/g, ' ')} failed inspection`);
        
        const message = `${cabinetName}: ${getInspectionDescription(key)} - ${riskItem.description}`;
        
        switch (riskItem.level) {
          case 'SUPER CRITICAL':
          case 'CRITICAL':
            criticalIssues.push(message);
            break;
          case 'MODERATE':
            moderateIssues.push(message);
            break;
          case 'SLIGHT':
            slightIssues.push(message);
            break;
        }
      } else if (inspection[key] === 'pass') {
        totalComponents++; // Count passing inspection items too
      }
    });
  });
  
  // Determine risk level based on actual issue severity, not just score
  let riskLevel = 'LOW';
  let riskColor = '#28a745';
  let recommendations = [];
  
  // Check if we actually have critical issues
  const hasCriticalIssues = criticalIssues.length > 0;
  const hasModerateIssues = moderateIssues.length > 0;
  const hasSlightIssues = slightIssues.length > 0;
  
  if (hasCriticalIssues) {
    riskLevel = 'CRITICAL';
    riskColor = '#dc3545';
    recommendations.push('Critical issues identified - Schedule priority maintenance');
    recommendations.push('Address critical items within 1-2 weeks');
    recommendations.push('Monitor affected systems closely until resolved');
  } else if (hasModerateIssues) {
    riskLevel = 'MODERATE';
    riskColor = '#fd7e14';
    recommendations.push('Moderate issues identified - Schedule maintenance');
    recommendations.push('Address issues within 30-60 days');
    recommendations.push('Continue normal system monitoring');
  } else if (hasSlightIssues) {
    riskLevel = 'LOW';
    riskColor = '#ffc107';
    recommendations.push('Minor issues identified - Include in next maintenance cycle');
    recommendations.push('Continue regular maintenance schedule');
    recommendations.push('Monitor for any developing issues');
  } else {
    recommendations.push('System is operating within acceptable parameters');
    recommendations.push('Continue regular maintenance schedule');
    recommendations.push('Monitor for any developing issues');
  }
  
  return {
    riskScore,
    riskLevel,
    riskColor,
    criticalIssues,
    warnings: moderateIssues, // Rename for consistency
    slightIssues,
    recommendations,
    totalComponents,
    failedComponents,
    riskBreakdown
  };
}

function getInspectionDescription(key) {
  const descriptions = {
    cabinet_fans: 'Cabinet cooling fans failed',
    controller_leds: 'Controller status LEDs indicate fault',
    io_status: 'I/O module status indicates failure',
    network_status: 'Network equipment status failed',
    temperatures: 'Environmental temperatures out of range',
    is_clean: 'Enclosure cleanliness below standard',
    clean_filter_installed: 'Clean filter not properly installed',
    ground_inspection: 'Ground connection inspection failed'
  };
  return descriptions[key] || key.replace(/_/g, ' ');
}

async function generateCombinedPDFHtml(data) {
  const { session, cabinets, customer, nodeMaintenanceData = [], diagnosticsData, sessionId } = data;
  
  const formatDate = (dateStr) => dateStr ? new Date(dateStr).toLocaleDateString() : 'Not specified';
  const formatStatus = (status) => status ? status.toUpperCase() : 'PASS';
  const formatValue = (value) => value !== null && value !== undefined ? value : '';
  
  // Clean session name to remove date if present
  const cleanSessionName = session.session_name ? 
    session.session_name.replace(/\s*-\s*\d{1,2}\/\d{1,2}\/\d{4}.*$/, '').trim() : '';
  
  const sessionInfo = {
    session_name: cleanSessionName || session.session_name,
    customer_name: customer ? customer.name : '',
    location: customer ? customer.location : ''
  };
  
  // Generate risk assessment with node maintenance data
  const riskAssessment = generateRiskAssessment(cabinets, nodeMaintenanceData);
  
  // Logo (read and base64-encoded once per process, PERF-13)
  const logoBase64 = getBase64Logo();
  const logoData = logoBase64 ? `data:image/png;base64,${logoBase64}` : '';
  
  // Generate title page
  const titlePage = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="UTF-8">
      <title>DeltaV Preventive Maintenance Report - ${session.session_name}</title>
      <style>
        body { 
          font-family: Arial, sans-serif; 
          margin: 0;
          padding: 20px;
          color: #333;
        }
        .title-page {
          text-align: center;
          padding: 100px 20px;
          min-height: 80vh;
          display: flex;
          flex-direction: column;
          justify-content: center;
        }
        .logo-container {
          margin-bottom: 40px;
        }
        .logo-image {
          max-width: 300px;
          max-height: 150px;
        }
        .main-title {
          font-size: 42px;
          font-weight: 900;
          color: #2563eb;
          margin-bottom: 30px;
          text-shadow: 1px 1px 2px rgba(0,0,0,0.1);
        }
        .session-title {
          font-size: 28px;
          color: #333;
          margin-bottom: 40px;
        }
        .summary-box {
          background: #f8f9fa;
          border: 3px solid #2563eb;
          border-radius: 12px;
          padding: 30px;
          margin: 40px auto;
          max-width: 600px;
          box-shadow: 0 4px 6px rgba(0,0,0,0.1);
        }
        .summary-item {
          display: flex;
          justify-content: space-between;
          margin: 15px 0;
          font-size: 18px;
        }
        .summary-label {
          font-weight: 900;
          color: #2563eb;
        }
        .page-break { page-break-before: always; }
        ${getSharedStyles()}
      </style>
    </head>
    <body>
      <div class="title-page">
        <div class="logo-container">
          ${logoData ? `<img src="${logoData}" alt="Lifecycle Logo" class="logo-image">` : `
            <div class="logo">
              ECI
              <div class="logo-subtitle">Emerson Impact Partner</div>
            </div>
          `}
        </div>
        <div class="main-title">DeltaV Preventative Maintenance Report</div>
        
        <div class="summary-box">
          <div class="summary-item">
            <span class="summary-label">Date:</span>
            <span>${formatDate(new Date().toISOString())}</span>
          </div>
          <div class="summary-item">
            <span class="summary-label">Customer:</span>
            <span>${sessionInfo.customer_name || 'Not specified'}</span>
          </div>
          <div class="summary-item">
            <span class="summary-label">Session:</span>
            <span>${sessionInfo.session_name || 'Not specified'}</span>
          </div>
        </div>
        
        <p style="margin-top: 60px; font-size: 16px; color: #666;">
          This document includes the Summary of the PM for all equipment for <strong>${sessionInfo.customer_name || 'Customer'}</strong>.
        </p>
      </div>
  `;
  
  // Generate risk assessment page (no page break, continues from title page)
  const riskAssessmentPage = `
      <div class="header">
        <div class="logo">
          ECI
          <div class="logo-subtitle">Emerson Impact Partner</div>
        </div>
        <div class="title">Risk Assessment Summary</div>
      </div>
      
      <div class="risk-summary">
        <div class="risk-score-box" style="background: ${riskAssessment.riskColor}; color: white;">
          <div class="risk-score">${riskAssessment.riskScore}</div>
          <div class="risk-level">${riskAssessment.riskLevel} RISK</div>
        </div>
        
        <div class="risk-stats">
          <div class="stat-item">
            <span class="stat-label">Total Components Inspected:</span>
            <span class="stat-value">${riskAssessment.totalComponents}</span>
          </div>
          <div class="stat-item">
            <span class="stat-label">Failed Components:</span>
            <span class="stat-value">${riskAssessment.failedComponents}</span>
          </div>
          <div class="stat-item">
            <span class="stat-label">Success Rate:</span>
            <span class="stat-value">${riskAssessment.totalComponents > 0 ? Math.round((1 - riskAssessment.failedComponents / riskAssessment.totalComponents) * 100) : 100}%</span>
          </div>
        </div>
      </div>
      
      ${riskAssessment.criticalIssues.length > 0 ? `
        <div class="issues-section critical">
          <div class="issues-header">🚨 CRITICAL ISSUES - IMMEDIATE ACTION REQUIRED</div>
          <ul class="issues-list">
            ${riskAssessment.criticalIssues.map(issue => `<li>${issue}</li>`).join('')}
          </ul>
        </div>
      ` : ''}
      
      ${riskAssessment.warnings.length > 0 ? `
        <div class="issues-section warning">
          <div class="issues-header">⚠️ MODERATE ISSUES - ATTENTION NEEDED</div>
          <ul class="issues-list">
            ${riskAssessment.warnings.map(warning => `<li>${warning}</li>`).join('')}
          </ul>
        </div>
      ` : ''}
      
      ${riskAssessment.slightIssues && riskAssessment.slightIssues.length > 0 ? `
        <div class="issues-section slight">
          <div class="issues-header">ℹ️ MINOR ISSUES - ROUTINE MAINTENANCE</div>
          <ul class="issues-list">
            ${riskAssessment.slightIssues.map(issue => `<li>${issue}</li>`).join('')}
          </ul>
        </div>
      ` : ''}
      
      <div class="recommendations-section">
        <div class="recommendations-header">📋 RECOMMENDATIONS</div>
        <ul class="recommendations-list">
          ${riskAssessment.recommendations.map(rec => `<li>${rec}</li>`).join('')}
        </ul>
      </div>
      
             <div class="voltage-specs">
         <div class="specs-header">Voltage Specifications</div>
        <table>
          <thead>
            <tr>
              <th>Voltage Type</th>
              <th>Nominal Range</th>
              <th>Measurement Points</th>
            </tr>
          </thead>
                     <tbody>
             <tr>
               <td><strong>24VDC</strong></td>
               <td>22.8 to 25.2V</td>
               <td>Power Supply DC Output</td>
             </tr>
             <tr>
               <td><strong>12VDC</strong></td>
               <td>11.4 to 12.6V</td>
               <td>Power Supply DC Output</td>
             </tr>
                           <tr>
                <td><strong>Line to Neutral AC</strong></td>
                <td>100 to 130V</td>
                <td>AC Input Voltage</td>
              </tr>
              <tr>
                <td><strong>Line to Ground AC</strong></td>
                <td>100 to 130V</td>
                <td>AC Input Voltage</td>
              </tr>
             <tr>
               <td><strong>Neutral to Ground</strong></td>
               <td>0 to 1000mV</td>
               <td>AC Ground Reference</td>
             </tr>
           </tbody>
        </table>
      </div>
    </div>
  `;
  
  // Get diagnostics data - prefer client-sent data over database
  console.log('🔧 DEBUG: diagnosticsData parameter:', typeof diagnosticsData, diagnosticsData);
  console.log('🔧 DEBUG: sessionId parameter:', sessionId);
  
  let finalDiagnosticsData = [];
  if (diagnosticsData && Array.isArray(diagnosticsData) && diagnosticsData.length > 0) {
    finalDiagnosticsData = diagnosticsData;
    console.log('✅ Using client-sent diagnostics data:', finalDiagnosticsData.length, 'errors');
  } else {
    console.log('🔧 DEBUG: No client diagnostics data, trying database...');
    // Fallback to database if no client data provided (will be empty until server restart)
    try {
      console.log('🔧 DEBUG: Attempting database query for sessionId:', sessionId);
      // Use the Promise-based wrapper and await it
      const queryResult = await db.prepare(`
        SELECT * FROM session_diagnostics 
        WHERE session_id = ? AND (deleted IS NULL OR deleted = 0)
        ORDER BY controller_name, card_number, channel_number
      `).all([sessionId]);
      console.log('🔧 DEBUG: Database query result:', typeof queryResult, queryResult);
      finalDiagnosticsData = Array.isArray(queryResult) ? R.escapeDeep(queryResult) : []; // API-19
      console.log('⚠️ Using database diagnostics data:', finalDiagnosticsData.length, 'errors');
    } catch (dbError) {
      console.log('❌ Database diagnostics error:', dbError);
      console.log('⚠️ Database diagnostics table not available, using empty array');
      finalDiagnosticsData = [];
    }
  }
  
  console.log('🔧 DEBUG: Final finalDiagnosticsData:', typeof finalDiagnosticsData, 'isArray:', Array.isArray(finalDiagnosticsData), 'length:', finalDiagnosticsData ? finalDiagnosticsData.length : 'N/A');
  
  // Get PM notes data for the session
  let pmNotesData = null;
  try {
    const pmNotesResult = await db.prepare(`
      SELECT common_tasks, additional_work_notes, troubleshooting_notes, recommendations_notes, updated_at FROM session_pm_notes 
      WHERE session_id = ? AND COALESCE(deleted, 0) = 0
    `).get([sessionId]);
    pmNotesData = pmNotesResult;
    console.log('✅ Retrieved PM notes for PDF:', pmNotesData ? 'Found notes' : 'No notes');
  } catch (pmNotesError) {
    console.log('❌ PM notes error:', pmNotesError);
    console.log('⚠️ PM notes table not available, using null');
    pmNotesData = null;
  }
  
  // Generate maintenance report section
  const maintenanceReportPage = generateMaintenanceReportPage(nodeMaintenanceData);
  
  // Generate PM notes section
  const pmNotesPage = generatePMNotesPage(pmNotesData, sessionInfo, logoData);
  
  // Generate diagnostics table section
  const diagnosticsPage = generateDiagnosticsPage(finalDiagnosticsData);
  
  // Generate individual cabinet pages
  const cabinetPages = cabinets.map((cabinet, index) => `
    <div class="page-break">
      ${generateSingleCabinetHtml(cabinet, sessionInfo, index + 1)}
    </div>
  `).join('');
  
  // New order: Title → Risk Assessment → Node Maintenance → PM Notes → Diagnostics → Cabinets
  return titlePage + riskAssessmentPage + maintenanceReportPage + pmNotesPage + diagnosticsPage + cabinetPages + `
    </body>
    </html>
  `;
}

function generatePMNotesPage(pmNotesData, sessionInfo, logoData) {
  // Check if any PM notes data exists
  const hasCommonTasks = pmNotesData && pmNotesData.common_tasks;
  const hasAdditionalWork = pmNotesData && pmNotesData.additional_work_notes && pmNotesData.additional_work_notes.trim() !== '';
  const hasTroubleshooting = pmNotesData && pmNotesData.troubleshooting_notes && pmNotesData.troubleshooting_notes.trim() !== '';
  const hasRecommendations = pmNotesData && pmNotesData.recommendations_notes && pmNotesData.recommendations_notes.trim() !== '';
  
  // If no PM notes data exists at all, don't include this section
  if (!hasCommonTasks && !hasAdditionalWork && !hasTroubleshooting && !hasRecommendations) {
    return '';
  }

  const lastUpdated = pmNotesData && pmNotesData.updated_at ? 
    new Date(pmNotesData.updated_at).toLocaleString() : 
    'Unknown';

  // Common task definitions for display
  const commonTaskLabels = {
    'backup-charts': 'Charts Backup',
    'backup-graphics': 'Graphics Backup',
    'power-up-backup': 'Power-up Backup',
    'sound-backup': 'Sound Backup',
    'events-backup': 'Events Backup',
    'fhx-backup': 'FHX Backup',
    'sure-service-report': 'Sure Service Report',
    'machine-cleaning': 'Machine Cleaning (Blowing out)'
  };

  // Parse common tasks if they exist
  let commonTasksList = [];
  if (hasCommonTasks) {
    try {
      const tasks = JSON.parse(pmNotesData.common_tasks);
      if (Array.isArray(tasks)) {
        commonTasksList = tasks.map(taskId => commonTaskLabels[taskId] || taskId).filter(Boolean);
      }
    } catch (e) {
      console.error('Error parsing common_tasks:', e);
    }
  }

  // Helper function to escape HTML and convert line breaks
  const formatText = (text) => {
    if (!text) return '';
    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/\n/g, '<br>');
  };

  return `
    <div class="page-break">
      <div class="header">
        <div class="logo">
          ${logoData ? `<img src="${logoData}" alt="Lifecycle Logo" class="logo-image">` : 'ECI'}
        </div>
        <div class="header-text">
          <div>ECI</div>
          <div>Emerson Impact Partner</div>
          <div>DeltaV Preventive Maintenance Report</div>
        </div>
      </div>

      <div class="content">
        <div class="cabinet-title">PM Notes & Additional Work</div>

        <div class="pm-notes-section">

          ${commonTasksList.length > 0 || hasAdditionalWork ? `
          <div class="pm-section">
            <h2 class="pm-section-title">Additional Work Performed</h2>
            
            ${commonTasksList.length > 0 ? `
            <div class="common-tasks-section">
              <h3 class="pm-subsection-title">Other PM Tasks Completed:</h3>
              <ul class="pm-tasks-bulleted-list">
                ${commonTasksList.map(task => `<li>• ${R.esc(task)}</li>`).join('')}
              </ul>
            </div>
            ` : ''}
            
            ${hasAdditionalWork ? `
            <div class="notes-subsection">
              <h3 class="pm-subsection-title">Additional Work Details:</h3>
              <div class="notes-text">
                ${formatText(pmNotesData.additional_work_notes)}
              </div>
            </div>
            ` : ''}
          </div>
          ` : ''}

          ${hasTroubleshooting ? `
          <div class="pm-section">
            <h2 class="pm-section-title">Troubleshooting Performed</h2>
            <div class="notes-text">
              ${formatText(pmNotesData.troubleshooting_notes)}
            </div>
          </div>
          ` : ''}

          ${hasRecommendations ? `
          <div class="pm-section">
            <h2 class="pm-section-title">Recommendations</h2>
            <div class="notes-text">
              ${formatText(pmNotesData.recommendations_notes)}
            </div>
          </div>
          ` : ''}
        </div>
      </div>
    </div>
  `;
}

// Helper function to get base64 logo (cached after the first call, PERF-13)
let cachedBase64Logo = null;
function getBase64Logo() {
  if (cachedBase64Logo !== null) return cachedBase64Logo;
  let logoData = '';
  
  // Try multiple logo paths - prioritize Lifecycle logo
  const logoPaths = [
    path.join(basePath, 'assets', 'Lifecycle logo.png'),
    path.join(__dirname, 'assets', 'Lifecycle logo.png'),
    path.join(basePath, 'assets', 'deltav-logo.png'),
    path.join(basePath, 'assets', 'eci-logo.png'),
    path.join(__dirname, 'assets', 'deltav-logo.png'),
    path.join(__dirname, 'assets', 'eci-logo.png')
  ];
  
  for (const logoPath of logoPaths) {
    try {
      if (fs.existsSync(logoPath)) {
        const logoBuffer = fs.readFileSync(logoPath);
        logoData = logoBuffer.toString('base64');
        console.log(`✅ DEBUG: Logo loaded from: ${logoPath}`);
        break;
      }
    } catch (error) {
      console.log(`⚠️  DEBUG: Could not load logo from ${logoPath}:`, error.message);
    }
  }
  
  if (!logoData) {
    console.log('⚠️  DEBUG: No logo found, using text logo');
  }
  
  cachedBase64Logo = logoData;
  return logoData;
}

// Generate combined I&I PDF for all documents in a session
async function generateCombinedIIPDF(session, documents) {
  const logoData = getBase64Logo();
  const currentDate = new Date().toLocaleDateString('en-US');
  
  console.log(`🔍 DEBUG: Generating combined PDF for ${documents.length} documents`);
  
  // Generate cover page
  const coverPage = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="UTF-8">
      <title>DeltaV I&I Report - ${session.session_name}</title>
      <style>
        body { 
          font-family: Arial, sans-serif; 
          margin: 0; 
          padding: 40px; 
          font-size: 12px; 
          line-height: 1.4;
          text-align: center;
        }
        .logo { 
          max-width: 150px; 
          height: auto; 
          margin-bottom: 30px;
        }
        .main-title {
          font-size: 24px;
          font-weight: bold;
          margin-bottom: 10px;
          color: #2563eb;
        }
        .subtitle {
          font-size: 16px;
          margin-bottom: 20px;
          color: #374151;
        }
        .for-section {
          font-size: 14px;
          margin: 30px 0;
        }
        .customer-info {
          margin: 20px 0;
          font-size: 14px;
        }
        .revision-table {
          width: 100%;
          border-collapse: collapse;
          margin: 30px 0;
          font-size: 10px;
        }
        .revision-table th, .revision-table td {
          border: 1px solid #000;
          padding: 8px;
          text-align: left;
        }
        .revision-table th {
          background-color: #f0f0f0;
        }
        .note-section {
          font-size: 10px;
          text-align: left;
          margin: 20px 0;
        }
        .signature-section {
          margin: 40px 0;
          text-align: left;
        }
        .footer-text {
          position: fixed;
          bottom: 30px;
          left: 50%;
          transform: translateX(-50%);
          font-size: 12px;
          color: #374151;
        }
      </style>
    </head>
    <body>
      ${logoData ? `<img src="data:image/png;base64,${logoData}" alt="Lifecycle Logo" class="logo">` : ''}
      
      <div class="main-title">DeltaV</div>
      <div class="main-title">Installation & Integration Procedure</div>
      
      <div class="for-section">
        <strong>for</strong><br>
        <strong>${session.ii_customer_name || session.customer_name}</strong>
      </div>
      
      <div class="customer-info">
        <strong>DeltaV System ID: ${session.deltav_system_id || session.customer_name}</strong>
      </div>
      
      <table class="revision-table">
        <thead>
          <tr>
            <th>Rev.</th>
            <th>Date</th>
            <th>Description</th>
            <th>By</th>
            <th>Reviewed By / Date</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>1</td>
            <td></td>
            <td>Prepared for</td>
            <td></td>
            <td></td>
          </tr>
          <tr><td></td><td></td><td></td><td></td><td></td></tr>
          <tr><td></td><td></td><td></td><td></td><td></td></tr>
          <tr><td></td><td></td><td></td><td></td><td></td></tr>
          <tr><td></td><td></td><td></td><td></td><td></td></tr>
        </tbody>
      </table>
      
      <div class="note-section">
        <strong>Note:</strong> Number in Rev. identifies version sent to customer. Lower case letter in Rev. identifies internal version
      </div>
      
      <div class="signature-section">
        <strong>Performed By:</strong> ${session.ii_performed_by || '_____________'} &nbsp;&nbsp;&nbsp;&nbsp; <strong>Date:</strong> ${currentDate}
      </div>
      
      <div class="footer-text">
        An Emerson Process Management Local Business Partner
      </div>
    </body>
    </html>
  `;
  
  // Generate introduction pages (beginning 3 pages)
  const introPages = generateIIIntroPages(session, logoData);
  
  // Generate document sections
  const documentSections = [];
  
  for (let i = 0; i < documents.length; i++) {
    const document = documents[i];
    console.log(`🔍 DEBUG: Processing document ${i + 1}: ${document.document_name}`);
    
    // Get checklist items for this document
    const checklistItems = R.escapeDeep(await db.prepare('SELECT * FROM session_ii_checklist WHERE document_id = ? AND COALESCE(deleted, 0) = 0 ORDER BY section_name, item_name').all([document.id]));
    
    // Get equipment used for this document (escaped for the HTML template, API-19)
    const equipmentUsed = R.escapeDeep(await db.prepare('SELECT * FROM session_ii_equipment_used WHERE document_id = ? AND COALESCE(deleted, 0) = 0 ORDER BY manufacturer, type').all([document.id]));
    
    // Generate document content
    const documentContent = generateSingleIIDocumentContent(document, session, checklistItems, equipmentUsed, i + 1);
    documentSections.push(documentContent);
  }
  
  // Generate final pages (equipment reference tables)
  const finalPages = generateIIFinalPages(session, logoData);
  
  // Combine all sections
  const combinedContent = `
    ${coverPage}
    ${introPages}
    ${documentSections.join('')}
    ${finalPages}
  `;
  
  console.log(`✅ DEBUG: Combined PDF content generated successfully`);
  console.log(`📊 DEBUG: Combined content size: ${Math.round(combinedContent.length / 1024)} KB`);
  return combinedContent;
}

// Generate introduction pages for I&I report
function generateIIIntroPages(session, logoData) {
  return `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="UTF-8">
      <style>
        body { 
          font-family: Arial, sans-serif; 
          margin: 0; 
          padding: 20px; 
          font-size: 11px; 
          line-height: 1.5;
        }
        .page {
          min-height: 100vh;
          padding: 20px;
        }
        .header {
          display: flex;
          justify-content: space-between;
          align-items: center;
          margin-bottom: 30px;
          border-bottom: 2px solid #2563eb;
          padding-bottom: 20px;
        }
        .page-header {
          position: fixed;
          top: 10px;
          left: 0;
          right: 0;
          text-align: center;
          font-size: 10px;
          color: #666;
          border-bottom: 1px solid #ccc;
          padding-bottom: 5px;
          background: white;
          z-index: 1000;
        }
        .logo { max-width: 120px; height: auto; }
        h1 { color: #2563eb; font-size: 24px; margin: 0; }
        h2 { color: #2563eb; font-size: 18px; margin-top: 30px; margin-bottom: 15px; }
        h3 { color: #2563eb; font-size: 14px; margin-top: 20px; margin-bottom: 10px; }
        .toc { margin: 20px 0; }
        .toc-item { 
          display: flex; 
          justify-content: space-between; 
          padding: 8px 0; 
          border-bottom: 1px dotted #ccc; 
        }
        .intro-text { 
          text-align: justify; 
          margin: 15px 0; 
        }
        .equipment-list {
          margin: 20px 0;
        }
        .equipment-item {
          margin: 8px 0;
          padding-left: 20px;
        }
      </style>
    </head>
    <body>
      <div class="page-header">DeltaV Installation & Integration Procedure - ${session.ii_customer_name || session.customer_name}</div>
      
      <!-- Page 1: Table of Contents -->
      <div class="page" style="page-break-before: always; margin-top: 60px; padding-top: 15px;">
        <div class="header">
          ${logoData ? `<img src="data:image/png;base64,${logoData}" alt="Lifecycle Logo" class="logo">` : '<div style="font-size: 20px; font-weight: bold;">ECI</div>'}
          <div>
            <h1>DeltaV Installation & Integration Procedure</h1>
            <div><strong>Customer:</strong> ${session.ii_customer_name || session.customer_name}</div>
            <div><strong>DeltaV System ID:</strong> ${session.deltav_system_id || session.customer_name}</div>
          </div>
        </div>
        
        <h2>Table of Contents</h2>
        <div class="toc">
          <div class="toc-item"><span>1. Introduction</span><span>2</span></div>
          <div class="toc-item"><span>2. Equipment Necessary</span><span>2</span></div>
          <div class="toc-item"><span>3. Good Engineering Practices for General Systems</span><span>3</span></div>
          <div class="toc-item"><span>4. Power and Grounding Connections</span><span>3</span></div>
          <div class="toc-item"><span>5. Enclosures</span><span>3</span></div>
          <div class="toc-item"><span>6. AC Power System and Distribution</span><span>3</span></div>
          <div class="toc-item"><span>7. DC Power System and Distribution</span><span>3</span></div>
          <div class="toc-item"><span>8. DeltaV Controllers</span><span>3</span></div>
          <div class="toc-item"><span>9. List of Equipment Used</span><span>3</span></div>
          <div class="toc-item"><span>10. Ground Cable Sizing - Reference</span><span>3</span></div>
        </div>
      </div>
      
      <!-- Page 2: Introduction and Equipment Necessary -->
      <div class="page" style="page-break-before: always; margin-top: 60px; padding-top: 15px;">
        <h2>1. Introduction</h2>
        <div class="intro-text">
          The Installation and Integration (I&I) checklists in this document help to properly verify and document power and grounding for Emerson's CHARMs, S-series, and M-series products. For more thorough information on other aspects of site preparation please refer to the Site Preparation and Design for DeltaV Digital Automation Systems.
        </div>
        <div class="intro-text">
          All of the inspection criteria in this document are based on good engineering practice and apply to any control system, and were derived from the Emerson Process management guidelines contained in the DeltaV Quick Start Guide for DeltaV Power, Grounding, and Surge Suppression, and the Site Preparation and Design for DeltaV Digital Automation Systems.
        </div>
        <div class="intro-text">
          The DeltaV system itself has already been verified in the Factory Acceptance Test (FAT). This I&I does not repeat that verification. This I&I is limited to the verification that all components of the DeltaV system have been properly installed, including power, grounding, and intra-system communications, in the field before initial application of power.
        </div>
        <div class="intro-text">
          Checks of the installation and operation of the entire instrumentation and control system, including additional checks of the DeltaV operation, are performed in the Site Acceptance Test (SAT) and loop checks for the project and are not part of this I&I.
        </div>
        
        <h2 style="margin-top: 40px;">2. Equipment Necessary</h2>
        <div class="intro-text">
          The following equipment is needed to perform the checks in this I&I:
        </div>
        <div class="equipment-list">
          <div class="equipment-item">• Clamp-on RMS ammeter (for AC and DC current measurements)</div>
          <div class="equipment-item">• 4-1/2 digit DVM with accuracy of ± 0.05%, or better.</div>
          <div class="equipment-item">• Fluke 1630 Earth Ground Clamp Meter</div>
          <div class="equipment-item">• Fluke MT-8200-49A Micromapper</div>
        </div>
        <div class="intro-text">
          <strong>Note:</strong> Equivalent equipment may be substituted for the equipment listed above. Review the most current revision of product manuals and installation manuals prior to checkout.
        </div>
      </div>
    </body>
    </html>
  `;
}

// Generate single document content for combined PDF
function generateSingleIIDocumentContent(document, session, checklistItems, equipmentUsed, documentNumber) {
  // Group checklist items by section
  const sectionGroups = {};
  checklistItems.forEach(item => {
    if (!sectionGroups[item.section_name]) {
      sectionGroups[item.section_name] = [];
    }
    sectionGroups[item.section_name].push(item);
  });
  
  // Define the correct section order
  const sectionOrder = [
    'Good Engineering Practices',
    'Power and Grounding Connections',
    'Enclosures',
    'AC Power System and Distribution',
    'DC Power System and Distribution',
    'DeltaV Controllers',
    'List of Equipment Used'
  ];
  
  // Sort sections according to the defined order
  const sortedSectionNames = Object.keys(sectionGroups).sort((a, b) => {
    const indexA = sectionOrder.indexOf(a);
    const indexB = sectionOrder.indexOf(b);
    // If section not in order array, put it at the end
    if (indexA === -1) return 1;
    if (indexB === -1) return -1;
    return indexA - indexB;
  });
  
  // Generate checklist sections HTML
  const checklistSectionsHTML = sortedSectionNames.map(sectionName => {
    const items = sectionGroups[sectionName];
    const itemsHTML = items.map(item => {
      let measurementCells = '';
      
      // Add measurement columns if this item has measurements
      if (item.measurement_ohms || item.measurement_ac_ma || item.measurement_voltage || item.measurement_frequency) {
        const measurements = [];
        if (item.measurement_ohms) measurements.push(`<strong>${item.measurement_ohms} Ω</strong>`);
        if (item.measurement_ac_ma) measurements.push(`<strong>${item.measurement_ac_ma} AC mA</strong>`);
        // Removed DC mA as requested
        if (item.measurement_voltage) measurements.push(`<strong>${item.measurement_voltage} V</strong>`);
        if (item.measurement_frequency) measurements.push(`<strong>${item.measurement_frequency} Hz</strong>`);
        
        measurementCells = `
          <td style="border: 1px solid #ccc; padding: 8px; font-size: 10px;">
            ${measurements.join('<br>')}
          </td>
        `;
      }
      
      return `
        <tr>
          <td style="border: 1px solid #ccc; padding: 8px; vertical-align: top; width: 50%;">
            ${item.item_name}
          </td>
          <td style="border: 1px solid #ccc; padding: 8px; text-align: center; width: 12%;">
            ${item.answer || ''}
          </td>
          ${measurementCells || '<td style="border: 1px solid #ccc; padding: 8px; width: 15%;">&nbsp;</td>'}
          <td style="border: 1px solid #ccc; padding: 8px; width: 23%;">
            ${item.comments || '&nbsp;'}
          </td>
        </tr>
      `;
    }).join('');
    
    return `
      <div style="page-break-before: always; page-break-inside: avoid; margin-bottom: 30px; margin-top: 60px; padding-top: 15px;">
        <h3 style="color: #2563eb; border-bottom: 2px solid #2563eb; padding-bottom: 5px; margin-bottom: 15px; font-size: 16px; font-weight: bold; text-align: center;">
          ${sectionName}
        </h3>
        <table style="width: 100%; border-collapse: collapse; font-size: 11px;">
          <thead>
            <tr style="background-color: #f8fafc;">
              <th style="border: 1px solid #ccc; padding: 8px; text-align: left;">Verification</th>
              <th style="border: 1px solid #ccc; padding: 8px;">Answer</th>
              <th style="border: 1px solid #ccc; padding: 8px;">Measurements</th>
              <th style="border: 1px solid #ccc; padding: 8px;">Comments</th>
            </tr>
          </thead>
          <tbody>
            ${itemsHTML}
          </tbody>
        </table>
      </div>
    `;
  }).join('');
  
  // Generate equipment used table
  const equipmentHTML = equipmentUsed.length > 0 ? `
    <div style="page-break-inside: avoid; margin-bottom: 30px;">
      <h3 style="color: #2563eb; border-bottom: 2px solid #2563eb; padding-bottom: 5px; margin-bottom: 15px; font-size: 16px; font-weight: bold; text-align: center;">
        Equipment Used
      </h3>
      <table style="width: 100%; border-collapse: collapse; font-size: 11px;">
        <thead>
          <tr style="background-color: #f8fafc;">
            <th style="border: 1px solid #ccc; padding: 8px;">Manufacturer</th>
            <th style="border: 1px solid #ccc; padding: 8px;">Type</th>
            <th style="border: 1px solid #ccc; padding: 8px;">Serial Number</th>
            <th style="border: 1px solid #ccc; padding: 8px;">Re-calibration Date</th>
            <th style="border: 1px solid #ccc; padding: 8px;">Used in Section</th>
          </tr>
        </thead>
        <tbody>
          ${equipmentUsed.map(item => `
            <tr>
              <td style="border: 1px solid #ccc; padding: 8px;">${item.manufacturer || ''}</td>
              <td style="border: 1px solid #ccc; padding: 8px;">${item.type || ''}</td>
              <td style="border: 1px solid #ccc; padding: 8px;">${item.serial_number || ''}</td>
              <td style="border: 1px solid #ccc; padding: 8px;">${item.recalibration_date || ''}</td>
              <td style="border: 1px solid #ccc; padding: 8px;">${item.used_in_section || ''}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    </div>
  ` : '';
  
    return `
    <div style="page-break-before: always;">
      <div style="position: fixed; top: 10px; left: 0; right: 0; text-align: center; font-size: 10px; color: #666; border-bottom: 1px solid #ccc; padding-bottom: 5px; background: white; z-index: 1000;">DeltaV Installation & Integration Procedure - ${session.ii_customer_name || session.customer_name}</div>
      <div style="margin-top: 60px; margin-bottom: 20px; padding-top: 15px;">
        <h2 style="color: #2563eb; border-bottom: 2px solid #2563eb; padding-bottom: 10px; margin-top: 0; margin-bottom: 20px; font-size: 20px; text-align: center;">Document ${documentNumber}: ${document.document_name}</h2>
      </div>
      
      ${checklistSectionsHTML}
      ${equipmentHTML}
    </div>
  `;
}

// Generate final pages for I&I report
function generateIIFinalPages(session, logoData) {
  return `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="UTF-8">
      <style>
        body { 
          font-family: Arial, sans-serif; 
          margin: 0; 
          padding: 20px; 
          font-size: 10px; 
          line-height: 1.4;
        }
        h2 { 
          color: #2563eb; 
          border-bottom: 2px solid #2563eb; 
          padding-bottom: 10px; 
          margin-top: 0; 
          margin-bottom: 20px; 
          font-size: 18px;
        }
        table { 
          width: 100%; 
          border-collapse: collapse; 
          margin-bottom: 20px; 
          font-size: 9px;
        }
        th, td { 
          border: 1px solid #ccc; 
          padding: 4px; 
          text-align: center; 
        }
        th { 
          background-color: #f8fafc; 
          font-weight: bold; 
        }
        .intro-text { 
          text-align: justify; 
          margin: 15px 0; 
          font-size: 10px;
        }
        .page-header {
          position: fixed;
          top: 10px;
          left: 0;
          right: 0;
          text-align: center;
          font-size: 10px;
          color: #666;
          border-bottom: 1px solid #ccc;
          padding-bottom: 5px;
          background: white;
          z-index: 1000;
        }
      </style>
    </head>
    <body>
      <div class="page-header">DeltaV Installation & Integration Procedure - ${session.ii_customer_name || session.customer_name}</div>
      <div style="page-break-before: always; margin-top: 60px; padding-top: 15px;">
      <h2>Ground Cable Sizing - Reference</h2>
      <div class="intro-text">
        DeltaV is a ground referenced system. To maintain high integrity it is important that careful consideration be paid to ground conductor sizing. The original site preparation manual, Site Preparation and Design for DeltaV Digital Automation Systems, lists some typical methods of connecting grounding networks.
      </div>
      <div class="intro-text">
        Typically for large high-integrity systems, shields are connected to the chassis ground bar. One of the most cost efficient grounding method uses a star topology with larger conductor sizes at the sections located a greater distance from the cabinets.
      </div>
      <div class="intro-text">
        The following tables are applicable for all DeltaV products. Table 5-1 lists the appropriate wire size with respect to the distance between a cabinet and the closest ground bar or between individual ground bars.
      </div>
      
      <h3>Table 5-1: Ground wire sizing</h3>
      <table>
        <thead>
          <tr>
            <th>I/O points</th>
            <th>10 ft</th>
            <th>25 ft</th>
            <th>50 ft</th>
            <th>100 ft</th>
            <th>300 ft</th>
          </tr>
        </thead>
        <tbody>
          <tr><td>64</td><td>8 AWG</td><td>8 AWG</td><td>8 AWG</td><td>6 AWG</td><td>2 AWG</td></tr>
          <tr><td>128</td><td>8 AWG</td><td>8 AWG</td><td>6 AWG</td><td>2 AWG</td><td>1/0</td></tr>
          <tr><td>256</td><td>8 AWG</td><td>6 AWG</td><td>2 AWG</td><td>1/0</td><td>2/0</td></tr>
          <tr><td>512</td><td>6 AWG</td><td>2 AWG</td><td>1/0</td><td>2/0</td><td>3/0</td></tr>
          <tr><td>1024</td><td>2 AWG</td><td>1/0</td><td>2/0</td><td>3/0</td><td>4/0</td></tr>
          <tr><td>2048</td><td>1/0</td><td>2/0</td><td>3/0</td><td>4/0</td><td>---</td></tr>
          <tr><td>4096</td><td>2/0</td><td>3/0</td><td>4/0</td><td>---</td><td>---</td></tr>
          <tr><td>8192</td><td>3/0</td><td>4/0</td><td>---</td><td>---</td><td>---</td></tr>
        </tbody>
      </table>
      
      <h3 style="margin-top: 30px;">Table 5-3: Braided cable system</h3>
      <table>
        <thead>
          <tr>
            <th>I/O points</th>
            <th>10 ft</th>
            <th>25 ft</th>
            <th>50 ft</th>
            <th>100 ft</th>
          </tr>
        </thead>
        <tbody>
          <tr><td>128</td><td>N30-36T-762-2ULG</td><td>N30-36T-762-2ULG</td><td>N30-36T-762-2ULG</td><td>N30-30T-652-2UL</td></tr>
          <tr><td>256</td><td>N30-36T-762-2ULG</td><td>N30-36T-762-2ULG</td><td>N30-30T-652-2UL</td><td>---</td></tr>
          <tr><td>512</td><td>N30-36T-762-2ULG</td><td>N30-30T-652-2UL</td><td>---</td><td>---</td></tr>
          <tr><td>1024</td><td>N30-30T-652-2UL</td><td>---</td><td>---</td><td>---</td></tr>
        </tbody>
      </table>
      
      <h3 style="margin-top: 30px;">Table 5-4: Single cable length with chassis ground and DC ground connected in enclosure</h3>
      <table>
        <thead>
          <tr>
            <th>I/O points</th>
            <th>10 ft</th>
            <th>25 ft</th>
            <th>50 ft</th>
            <th>100 ft</th>
          </tr>
        </thead>
        <tbody>
          <tr><td>64</td><td>8 AWG</td><td>8 AWG</td><td>6 AWG</td><td>2 AWG</td></tr>
          <tr><td>128</td><td>8 AWG</td><td>6 AWG</td><td>2 AWG</td><td>1/0</td></tr>
          <tr><td>256</td><td>6 AWG</td><td>2 AWG</td><td>1/0</td><td>2/0</td></tr>
          <tr><td>512</td><td>2 AWG</td><td>1/0</td><td>2/0</td><td>3/0</td></tr>
          <tr><td>1024</td><td>1/0</td><td>2/0</td><td>3/0</td><td>4/0</td></tr>
        </tbody>
      </table>
      
      <div style="margin-top: 40px; text-align: center; font-size: 10px; color: #6b7280; border-top: 1px solid #e5e7eb; padding-top: 20px;">
        <p><strong>Equipment & Controls, Inc. Confidential</strong></p>
        <p>Generated on ${new Date().toLocaleString()}</p>
        <p>Performed by: ${session.ii_performed_by || 'Not specified'}</p>
      </div>
      </div>
    </body>
    </html>
  `;
}

function generateIIPDF(document, session, checklistItems, equipmentUsed) {
  const logoData = getBase64Logo();
  const currentDate = new Date().toLocaleDateString('en-US');
  
  // Group checklist items by section
  const sectionGroups = {};
  checklistItems.forEach(item => {
    if (!sectionGroups[item.section_name]) {
      sectionGroups[item.section_name] = [];
    }
    sectionGroups[item.section_name].push(item);
  });
  
  // Define the correct section order
  const sectionOrder = [
    'Good Engineering Practices',
    'Power and Grounding Connections',
    'Enclosures',
    'AC Power System and Distribution',
    'DC Power System and Distribution',
    'DeltaV Controllers',
    'List of Equipment Used'
  ];
  
  // Sort sections according to the defined order
  const sortedSectionNames = Object.keys(sectionGroups).sort((a, b) => {
    const indexA = sectionOrder.indexOf(a);
    const indexB = sectionOrder.indexOf(b);
    // If section not in order array, put it at the end
    if (indexA === -1) return 1;
    if (indexB === -1) return -1;
    return indexA - indexB;
  });
  
  // Generate checklist sections HTML
  const checklistSectionsHTML = sortedSectionNames.map(sectionName => {
    const items = sectionGroups[sectionName];
    const itemsHTML = items.map(item => {
      // Check if this item has measurements
      const hasMeasurements = item.measurement_ohms || item.measurement_ac_ma || item.measurement_voltage || item.measurement_frequency;
      
      let measurementCell = '';
      if (hasMeasurements) {
        const measurements = [];
        if (item.measurement_ohms) measurements.push(`<strong>${item.measurement_ohms} Ω</strong>`);
        if (item.measurement_ac_ma) measurements.push(`<strong>${item.measurement_ac_ma} AC mA</strong>`);
        // Removed DC mA as requested
        if (item.measurement_voltage) measurements.push(`<strong>${item.measurement_voltage} V</strong>`);
        if (item.measurement_frequency) measurements.push(`<strong>${item.measurement_frequency} Hz</strong>`);
        
        measurementCell = `
          <td style="border: 1px solid #ccc; padding: 8px; font-size: 10px; width: 15%;">
            ${measurements.join('<br>')}
          </td>
        `;
      }
      
      return `
        <tr>
          <td style="border: 1px solid #ccc; padding: 8px; vertical-align: top; width: 45%;">
            ${item.item_name}
          </td>
          <td style="border: 1px solid #ccc; padding: 8px; text-align: center; width: 15%;">
            ${item.answer || ''}
          </td>
          ${measurementCell || '<td style="border: 1px solid #ccc; padding: 8px; width: 15%;">&nbsp;</td>'}
          <td style="border: 1px solid #ccc; padding: 8px; width: 25%;">
            ${item.comments || '&nbsp;'}
          </td>
        </tr>
      `;
    }).join('');
    
    // Check if any items in this section have measurements
    const sectionHasMeasurements = items.some(item => 
      item.measurement_ohms || item.measurement_ac_ma || 
      item.measurement_voltage || item.measurement_frequency
    );
    
    return `
      <div style="page-break-before: always; page-break-inside: avoid; margin-bottom: 30px; margin-top: 60px; padding-top: 15px;">
        <h3 style="color: #2563eb; border-bottom: 2px solid #2563eb; padding-bottom: 5px; margin-bottom: 15px; font-size: 16px; font-weight: bold; text-align: center;">
          ${sectionName}
        </h3>
        <table style="width: 100%; border-collapse: collapse; font-size: 12px;">
          <thead>
            <tr style="background-color: #f8fafc;">
              <th style="border: 1px solid #ccc; padding: 8px; text-align: left;">Verification</th>
              <th style="border: 1px solid #ccc; padding: 8px;">Answer</th>
              <th style="border: 1px solid #ccc; padding: 8px;">Measurements</th>
              <th style="border: 1px solid #ccc; padding: 8px;">Comments</th>
            </tr>
          </thead>
          <tbody>
            ${itemsHTML}
          </tbody>
        </table>
      </div>
    `;
  }).join('');
  
  // Generate equipment used table
  const equipmentHTML = equipmentUsed.length > 0 ? `
    <div style="page-break-inside: avoid; margin-bottom: 30px;">
      <h3 style="color: #2563eb; border-bottom: 2px solid #2563eb; padding-bottom: 5px; margin-bottom: 15px; font-size: 16px; font-weight: bold; text-align: center;">
        List of Equipment Used
      </h3>
      <table style="width: 100%; border-collapse: collapse; font-size: 12px;">
        <thead>
          <tr style="background-color: #f8fafc;">
            <th style="border: 1px solid #ccc; padding: 8px;">Manufacturer</th>
            <th style="border: 1px solid #ccc; padding: 8px;">Type</th>
            <th style="border: 1px solid #ccc; padding: 8px;">Serial Number</th>
            <th style="border: 1px solid #ccc; padding: 8px;">Re-calibration Date</th>
            <th style="border: 1px solid #ccc; padding: 8px;">Used in Section</th>
          </tr>
        </thead>
        <tbody>
          ${equipmentUsed.map(item => `
            <tr>
              <td style="border: 1px solid #ccc; padding: 8px;">${item.manufacturer || ''}</td>
              <td style="border: 1px solid #ccc; padding: 8px;">${item.type || ''}</td>
              <td style="border: 1px solid #ccc; padding: 8px;">${item.serial_number || ''}</td>
              <td style="border: 1px solid #ccc; padding: 8px;">${item.recalibration_date || ''}</td>
              <td style="border: 1px solid #ccc; padding: 8px;">${item.used_in_section || ''}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    </div>
  ` : '';

  return `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="UTF-8">
      <title>I&I Document - ${document.document_name}</title>
      <style>
        body { 
          font-family: Arial, sans-serif; 
          margin: 0; 
          padding: 20px; 
          font-size: 11px; 
          line-height: 1.4;
        }
        .header { 
          display: flex; 
          justify-content: space-between; 
          align-items: flex-start; 
          margin-bottom: 30px; 
          border-bottom: 2px solid #2563eb; 
          padding-bottom: 20px;
        }
        .logo { max-width: 120px; height: auto; }
        .header-info { text-align: right; }
        .header-info h1 { 
          margin: 0 0 10px 0; 
          color: #2563eb; 
          font-size: 18px; 
        }
        .document-info {
          background: #f8fafc;
          padding: 15px;
          border-radius: 5px;
          margin-bottom: 20px;
        }
        .info-row {
          display: flex;
          margin-bottom: 8px;
        }
        .info-label {
          font-weight: bold;
          width: 150px;
          color: #374151;
        }
        .info-value {
          color: #6b7280;
        }
        h2 { 
          color: #2563eb; 
          border-bottom: 1px solid #2563eb; 
          padding-bottom: 5px; 
          margin-top: 25px; 
          margin-bottom: 15px; 
        }
        h3 { 
          color: #2563eb; 
          margin-top: 20px; 
          margin-bottom: 10px; 
        }
        table { 
          width: 100%; 
          border-collapse: collapse; 
          margin-bottom: 20px; 
        }
        th, td { 
          border: 1px solid #ccc; 
          padding: 8px; 
          text-align: left; 
        }
        th { 
          background-color: #f8fafc; 
          font-weight: bold; 
        }
        .footer {
          margin-top: 40px;
          text-align: center;
          font-size: 10px;
          color: #6b7280;
          border-top: 1px solid #e5e7eb;
          padding-top: 10px;
        }
        @media print {
          body { margin: 0; padding: 15px; }
          .header { page-break-inside: avoid; }
        }
      </style>
    </head>
    <body>
      <div class="header">
        <div>
          ${logoData ? `<img src="data:image/png;base64,${logoData}" alt="Lifecycle Logo" class="logo">` : ''}
        </div>
        <div class="header-info">
          <h1>DeltaV Installation & Integration Procedure</h1>
          <div><strong>Document:</strong> ${document.document_name}</div>
          <div><strong>Customer:</strong> ${session.customer_name}</div>
          <div><strong>Date:</strong> ${currentDate}</div>
        </div>
      </div>

      <div class="document-info">
        <div class="info-row">
          <div class="info-label">Customer Name:</div>
          <div class="info-value">${session.customer_name}</div>
        </div>
        <div class="info-row">
          <div class="info-label">Location:</div>
          <div class="info-value">${document.location || session.customer_location || 'Not specified'}</div>
        </div>
        <div class="info-row">
          <div class="info-label">DeltaV System ID:</div>
          <div class="info-value">${document.deltav_system_id || 'Not specified'}</div>
        </div>
        <div class="info-row">
          <div class="info-label">Performed By:</div>
          <div class="info-value">${session.ii_performed_by || 'Not specified'}</div>
        </div>
        <div class="info-row">
          <div class="info-label">Date Performed:</div>
          <div class="info-value">${document.date_performed || 'Not specified'}</div>
        </div>
      </div>

      ${checklistSectionsHTML}
      ${equipmentHTML}

      <div class="footer">
        <p>Equipment & Controls, Inc. Confidential</p>
        <p>Generated on ${new Date().toLocaleString()}</p>
      </div>
    </body>
    </html>
  `;
}

function generateMaintenanceReportPage(nodeMaintenanceData) {
  if (!nodeMaintenanceData || nodeMaintenanceData.length === 0) {
    return '';
  }

  // Categorize nodes
  const controllers = nodeMaintenanceData.filter(node => {
    const nodeType = (node.node_type || '').toLowerCase();
    const nodeName = (node.node_name || '').toLowerCase();
    const model = (node.model || '').toLowerCase();
    return nodeType.includes('controller') || 
           nodeType.includes('cioc') || 
           nodeType.includes('sis') ||
           nodeType.includes('eioc') ||
           nodeName.includes('csls') ||
           nodeName.includes('-sz') ||
           nodeName.includes('eioc') ||
           model.includes('se4101') ||
           model.includes('ve4021') ||
           /sz0[1-9]/.test(nodeName);
  });

  const computers = nodeMaintenanceData.filter(node => {
    const nodeType = (node.node_type || '').toLowerCase();
    const nodeName = (node.node_name || '').toLowerCase();
    
    return nodeType.includes('workstation') || 
           nodeType.includes('computer') || 
           nodeType.includes('pc') ||
           nodeType.includes('local application') ||
           nodeType.includes('local operator') ||
           nodeType.includes('local professionalplus') ||
           nodeType.includes('hmi') ||
           nodeType.includes('operator') ||
           nodeName.includes('cpu') ||
           nodeName.includes('hmi') ||
           nodeName.includes('workstation') ||
           nodeName.includes('operator');
  });

  const switches = nodeMaintenanceData.filter(node => {
    const nodeType = (node.node_type || '').toLowerCase();
    return nodeType.includes('switch') || 
           nodeType.includes('network');
  });

  // Helper functions
  const getControllerType = (node) => {
    // Check for VE4021 specifically and return RIU
    if (node.model && node.model.toLowerCase().includes('ve4021')) {
      return 'RIU';
    }
    
    // Check for SE4101 specifically and return EIOC
    if (node.model && node.model.toLowerCase().includes('se4101')) {
      return 'EIOC';
    }
    
    // Return the actual model/type from the model field if available (full description)
    if (node.model && node.model.trim()) {
      return node.model.trim();
    }
    
    // Fallback to detection based on node name and type
    const nodeType = (node.node_type || '').toLowerCase();
    const nodeName = (node.node_name || '').toLowerCase();
    
    if (nodeType.includes('sis') || nodeName.includes('csls') || nodeName.includes('-sz') || /sz0[1-9]/.test(nodeName)) {
      return 'SIS';
    } else if (nodeType.includes('cioc')) {
      return 'CIOC';
    }
    return node.node_type || 'Controller';
  };

  const getDefaultPerformanceType = (node) => {
    // Use node_type field (contains short codes like SE3007, KL2001X1-BA1) for performance detection
    const nodeType = (node.node_type || '').toLowerCase();
    const nodeName = (node.node_name || '').toLowerCase();
    const model = (node.model || '').toLowerCase();
    
    // Performance Index controllers: S-Series codes (SE*, SZ*, SX*, SQ*, MQ*), CSLS, SIS, PK, EIOC
    if (nodeType.startsWith('se') || nodeType.startsWith('sz') || 
        nodeType.startsWith('sx') || nodeType.startsWith('sq') ||
        nodeType.startsWith('mq') ||
        nodeType.includes('csls') || nodeType.includes('pk') ||
        nodeType.includes('eioc') || nodeType.includes('sis') ||
        (nodeType.includes('kl') && nodeType.includes('ba1'))) { // CHARM Logic Solver codes
      return 'perf_index';
    }
    
    // Free Time controllers: M-Series codes (VE*, MD*, MX*), SD Plus, CIOC
    if (nodeType.startsWith('ve') || nodeType.startsWith('md') || 
        nodeType.startsWith('mx') ||
        nodeType.includes('sd plus') || nodeType.includes('cioc')) {
      return 'free_time';
    }
    
         // Fallback to model field patterns (for full descriptions)
     if (model.includes('sx controller') || model.includes('sz controller') || 
         model.includes('sq controller') || model.includes('mq controller') ||
         model.includes('csls') || model.includes('logic solver') || 
         model.includes('sis') || model.includes('pk') || 
         model.includes('pk controller')) {
       return 'perf_index';
     }
    
    if (model.includes('md controller') || model.includes('mx controller') || 
        model.includes('md plus') || model.includes('sd plus') || 
        model.includes('cioc')) {
      return 'free_time';
    }
    
    return null; // Unable to determine
  };

  const formatPerformance = (node) => {
    if (!node.performance_value || !node.performance_type) return 'N/A';
    
    if (node.performance_type === 'perf_index') {
      const value = node.performance_value;
      const status = value <= 2 ? '⚠️ RISKY' : 'Good';
      return `${value}/5 (${status})`;
    } else if (node.performance_type === 'free_time') {
      const value = node.performance_value;
      const status = value <= 28 ? '⚠️ RISKY' : 'Good';
      return `${value}% (${status})`;
    }
    return 'N/A';
  };

  const generateMaintenanceTable = (nodes, title, includePerformance = false, includeWorkstationColumns = false, includeFirmware = false) => {
    if (nodes.length === 0) return '';

    let headers = ['Node Name', 'Serial'];
    if (includePerformance) {
      headers.push('Type', 'Performance', 'HF Updated', 'Errors');
    } else if (includeWorkstationColumns) {
      headers.push('DeltaV HotFixes', 'OS Updates', 'McAfee Updates', 'HDD Replaced');
    } else if (includeFirmware) {
      headers.push('HF Updated', 'Firmware Updated');
    } else {
      headers.push('HF Updated');
    }
    headers.push('Notes');

    return `
      <div class="maintenance-section">
        <h3 class="section-title">${title}</h3>
        <table class="maintenance-table">
          <thead>
            <tr>
              ${headers.map(header => `<th>${header}</th>`).join('')}
            </tr>
          </thead>
          <tbody>
            ${nodes.map(node => {
              const controllerType = getControllerType(node);
              const isRIU = controllerType === 'RIU';
              
              return `
              <tr>
                <td>${node.node_name || 'Unknown'}</td>
                <td>${isRIU ? 'N/A' : (node.serial || 'N/A')}</td>
                ${includePerformance ? `
                  <td><span class="controller-type ${controllerType.toLowerCase()}">${controllerType}</span></td>
                  <td>${formatPerformance(node)}</td>
                  <td class="${node.hf_updated ? 'checked-cell' : ''}">${node.hf_updated ? '✅' : ''}</td>
                  <td class="${node.no_errors_checked ? 'error-cell' : 'no-error-cell'}">${node.no_errors_checked ? 'Has Errors' : 'No Error'}</td>
                ` : includeWorkstationColumns ? `
                  <td class="${node.dv_checked ? 'checked-cell' : ''}">${node.dv_checked ? '✅' : ''}</td>
                  <td class="${node.os_checked ? 'checked-cell' : ''}">${node.os_checked ? '✅' : ''}</td>
                  <td class="${node.macafee_checked ? 'checked-cell' : ''}">${node.macafee_checked ? '✅' : ''}</td>
                  <td class="${node.hdd_replaced ? 'checked-cell' : ''}">${node.hdd_replaced ? '❌' : ''}</td>
                ` : includeFirmware ? `
                  <td class="${node.hf_updated ? 'checked-cell' : ''}">${node.hf_updated ? '✅' : ''}</td>
                  <td class="${node.firmware_updated_checked ? 'checked-cell' : ''}">${node.firmware_updated_checked ? '✅' : ''}</td>
                ` : `
                  <td class="${node.hf_updated ? 'checked-cell' : ''}">${node.hf_updated ? '✅' : ''}</td>
                `}
                <td>${node.notes || ''}</td>
              </tr>
              `;
            }).join('')}
          </tbody>
        </table>
      </div>
    `;
  };

  // Generate maintenance summary
  const totalNodes = nodeMaintenanceData.length;
  const hfUpdated = nodeMaintenanceData.filter(n => n.hf_updated).length;
  const hddReplaced = computers.filter(n => n.hdd_replaced).length;
  const firmwareUpdated = switches.filter(n => n.firmware_updated_checked).length;
  const performanceIssues = controllers.filter(n => {
    if (!n.performance_value || !n.performance_type) return false;
    return (n.performance_type === 'perf_index' && n.performance_value <= 2) ||
           (n.performance_type === 'free_time' && n.performance_value <= 28);
  }).length;

  return `
    <div class="page-break">
      <div class="header">
        <div class="logo">
          ECI
          <div class="logo-subtitle">Emerson Impact Partner</div>
        </div>
        <div class="title">Node Maintenance Report</div>
      </div>
      ${generateMaintenanceTable(controllers, 'Controllers', true, false, false)}
      ${generateMaintenanceTable(computers, 'Workstations/Computers', false, true, false)}
      ${generateMaintenanceTable(switches, 'Network Switches', false, false, true)}

      ${hddReplaced > 0 ? `
        <div class="maintenance-section">
          <h3 class="section-title">HDD Replacement Reports</h3>
          <ul class="maintenance-reports">
            ${computers.filter(n => n.hdd_replaced).map(node => 
              `<li>Bad hard drive found on station '${node.node_name}' and was replaced</li>`
            ).join('')}
          </ul>
        </div>
      ` : ''}

      ${performanceIssues > 0 ? `
        <div class="maintenance-section">
          <h3 class="section-title">Performance Concerns</h3>
          <ul class="maintenance-reports warning">
            ${controllers.filter(n => {
              if (!n.performance_value || !n.performance_type) return false;
              return (n.performance_type === 'perf_index' && n.performance_value <= 2) ||
                     (n.performance_type === 'free_time' && n.performance_value <= 28);
            }).map(node => {
              const perfText = node.performance_type === 'perf_index' 
                ? `Performance Index ${node.performance_value}/5`
                : `Free Time ${node.performance_value}%`;
              return `<li>Controller '${node.node_name}' showing ${perfText} - Monitor for degraded performance</li>`;
            }).join('')}
          </ul>
        </div>
      ` : ''}
    </div>
  `;
}

function generateDiagnosticsPage(diagnosticsData) {
  if (!diagnosticsData || diagnosticsData.length === 0) {
    return `
      <div class="page-break">
        <div class="header">
          <div class="logo">
            ECI
            <div class="logo-subtitle">Emerson Impact Partner</div>
          </div>
          <div class="title">DeltaV Preventive Maintenance Report</div>
        </div>
        <div class="diagnostics-content">
          <div class="no-errors-section">
            <div class="success-icon">✅</div>
            <h2>All Systems Operating Normally</h2>
            <p>No controller errors were detected during this maintenance session.</p>
            <p><strong>Report Generated:</strong> ${new Date().toLocaleString()}</p>
          </div>
        </div>
      </div>
    `;
  }

  // Group diagnostics by controller
  const controllerGroups = {};
  diagnosticsData.forEach(diagnostic => {
    if (!controllerGroups[diagnostic.controller_name]) {
      controllerGroups[diagnostic.controller_name] = [];
    }
    controllerGroups[diagnostic.controller_name].push(diagnostic);
  });

  // Calculate error type counts globally and per controller
  const globalErrorCounts = {};
  const controllerErrorCounts = {};
  
  diagnosticsData.forEach(diagnostic => {
    const errorType = diagnostic.error_type;
    globalErrorCounts[errorType] = (globalErrorCounts[errorType] || 0) + 1;
    
    if (!controllerErrorCounts[diagnostic.controller_name]) {
      controllerErrorCounts[diagnostic.controller_name] = {};
    }
    controllerErrorCounts[diagnostic.controller_name][errorType] = 
      (controllerErrorCounts[diagnostic.controller_name][errorType] || 0) + 1;
  });

  // Generate global summary section
  const errorTypeLabels = {
    'bad': 'Component Fault',
    'not_communicating': 'Communication Failure',
    'open_loop': 'Open Loop',
    'loop_current_saturated': 'Current Saturation',
    'device_error': 'Device Error',
    'short_circuit': 'Short Circuit',
    'no_card': 'Missing Card',
    'other': 'Other Issues'
  };

  const globalSummaryCards = Object.entries(globalErrorCounts)
    .sort(([,a], [,b]) => b - a) // Sort by count descending
    .map(([errorType, count]) => {
      const label = errorTypeLabels[errorType] || errorType.replace(/_/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
      const percentage = ((count / diagnosticsData.length) * 100).toFixed(1);
      return `
        <div class="error-summary-card error-type-${errorType}">
          <div class="error-count">${count}</div>
          <div class="error-label">${label}</div>
          <div class="error-percentage">${percentage}%</div>
        </div>
      `;
    }).join('');

  // Generate controller-specific sections
  const controllerSections = Object.entries(controllerGroups)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([controllerName, errors]) => {
      const controllerErrorTypeCounts = controllerErrorCounts[controllerName];
      const totalControllerErrors = errors.length;
      const cardsAffected = new Set(errors.map(e => e.card_number)).size;
      
      // Generate error type breakdown for this controller
      const controllerErrorCards = Object.entries(controllerErrorTypeCounts)
        .sort(([,a], [,b]) => b - a)
        .map(([errorType, count]) => {
          const label = errorTypeLabels[errorType] || errorType.replace(/_/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
          const percentage = ((count / totalControllerErrors) * 100).toFixed(1);
          return `
            <div class="controller-error-card error-type-${errorType}">
              <span class="error-count">${count}</span>
              <span class="error-label">${label}</span>
              <span class="error-percentage">${percentage}%</span>
            </div>
          `;
        }).join('');

      // Generate detailed error table for this controller
      const sortedControllerErrors = errors.sort((a, b) => {
        if (a.card_number !== b.card_number) {
          return a.card_number - b.card_number;
        }
        return (a.channel_number || 0) - (b.channel_number || 0);
      });

      // Limit detailed table to first 50 errors per controller to prevent PDF timeout
      const maxErrorsPerController = 50;
      const displayErrors = sortedControllerErrors.slice(0, maxErrorsPerController);
      const hasMoreErrors = sortedControllerErrors.length > maxErrorsPerController;

      const controllerTableRows = displayErrors.map(diagnostic => {
        const errorTypeDisplay = errorTypeLabels[diagnostic.error_type] || 
          diagnostic.error_type.replace(/_/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
        const description = diagnostic.error_description || '';
        const createdAt = diagnostic.created_at ? new Date(diagnostic.created_at).toLocaleDateString() : 'N/A';
        
        return `
          <tr class="error-type-${diagnostic.error_type}">
            <td class="card-cell">Card ${diagnostic.card_number}</td>
            <td class="channel-cell">Ch ${diagnostic.channel_number}</td>
            <td class="error-type-cell">${errorTypeDisplay}</td>
            <td class="description-cell">${description}</td>
            <td class="date-cell">${createdAt}</td>
          </tr>
        `;
      }).join('');

      // Add note if there are more errors
      const moreErrorsNote = hasMoreErrors ? `
        <tr class="more-errors-note">
          <td colspan="5" style="text-align: center; font-style: italic; color: #6b7280; padding: 15px;">
            ... and ${sortedControllerErrors.length - maxErrorsPerController} more errors. 
            View complete details in the application.
          </td>
        </tr>
      ` : '';

      return `
        <div class="controller-section">
          <div class="controller-header">
            <h3 class="controller-name">🎛️ ${controllerName}</h3>
            <div class="controller-stats">
              <span class="stat-item">
                <span class="stat-number">${totalControllerErrors}</span>
                <span class="stat-label">Total Errors</span>
              </span>
              <span class="stat-item">
                <span class="stat-number">${cardsAffected}</span>
                <span class="stat-label">Cards Affected</span>
              </span>
            </div>
          </div>
          
          <div class="controller-error-breakdown">
            <h4>Error Type Breakdown</h4>
            <div class="controller-error-cards">
              ${controllerErrorCards}
            </div>
          </div>
          
          <div class="controller-details-table">
            <h4>Detailed Error List</h4>
            <table class="controller-table">
              <thead>
                <tr>
                  <th>Card</th>
                  <th>Channel</th>
                  <th>Error Type</th>
                  <th>Description</th>
                  <th>Date</th>
                </tr>
              </thead>
              <tbody>
                ${controllerTableRows}
                ${moreErrorsNote}
              </tbody>
            </table>
          </div>
        </div>
      `;
    }).join('');

  // Generate summary page
  const summaryPage = `
    <div class="page-break">
      <div class="header">
        <div class="logo">
          ECI
          <div class="logo-subtitle">Emerson Impact Partner</div>
        </div>
        <div class="title">DeltaV Preventive Maintenance Report</div>
      </div>
      <div class="diagnostics-summary-content">
        
        <!-- Executive Summary -->
        <div class="summary-section">
          <div class="summary-box">
            <p><strong>Total Errors Found:</strong> ${diagnosticsData.length}</p>
            <p><strong>Controllers Affected:</strong> ${Object.keys(controllerGroups).length}</p>
            <p><strong>Cards Affected:</strong> ${new Set(diagnosticsData.map(d => d.card_number)).size}</p>
            <p><strong>Report Generated:</strong> ${new Date().toLocaleString()}</p>
          </div>
        </div>

        <!-- Error Type Distribution -->
        <div class="error-distribution-section">
          <h3>Error Type Distribution</h3>
          <div class="error-distribution-grid">
            ${globalSummaryCards}
          </div>
        </div>

        <!-- Controller Overview -->
        <div class="controller-overview-section">
          <h3>Controller Summary</h3>
          <table class="overview-table">
            <thead>
              <tr>
                <th>Controller</th>
                <th>Total Errors</th>
                <th>Cards Affected</th>
                <th>Most Common Error</th>
              </tr>
            </thead>
            <tbody>
              ${Object.entries(controllerGroups).map(([controllerName, errors]) => {
                const cardsAffected = new Set(errors.map(e => e.card_number)).size;
                const errorTypeCounts = {};
                errors.forEach(e => {
                  errorTypeCounts[e.error_type] = (errorTypeCounts[e.error_type] || 0) + 1;
                });
                const mostCommonError = Object.entries(errorTypeCounts)
                  .sort(([,a], [,b]) => b - a)[0];
                const mostCommonLabel = mostCommonError ? 
                  (errorTypeLabels[mostCommonError[0]] || mostCommonError[0].replace(/_/g, ' ')) : 'N/A';
                
                return `
                  <tr>
                    <td class="controller-name-cell">${controllerName}</td>
                    <td class="error-count-cell">${errors.length}</td>
                    <td class="cards-count-cell">${cardsAffected}</td>
                    <td class="most-common-cell">${mostCommonLabel}</td>
                  </tr>
                `;
              }).join('')}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  `;

  // Generate individual controller pages
  const controllerPages = Object.entries(controllerGroups)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([controllerName, errors]) => `
      <div class="page-break">
        ${generateControllerPage(controllerName, errors, errorTypeLabels)}
      </div>
    `).join('');

  return summaryPage + controllerPages;
}

function generateControllerPage(controllerName, errors, errorTypeLabels) {
  const totalErrors = errors.length;
  const cardsAffected = new Set(errors.map(e => e.card_number)).size;
  
  // Calculate error type counts for this controller
  const errorTypeCounts = {};
  errors.forEach(error => {
    errorTypeCounts[error.error_type] = (errorTypeCounts[error.error_type] || 0) + 1;
  });

  // Sort errors by card, then channel
  const sortedErrors = errors.sort((a, b) => {
    if (a.card_number !== b.card_number) {
      return a.card_number - b.card_number;
    }
    return (a.channel_number || 0) - (b.channel_number || 0);
  });

  // Group errors by card for better organization
  const cardGroups = {};
  sortedErrors.forEach(error => {
    if (!cardGroups[error.card_number]) {
      cardGroups[error.card_number] = [];
    }
    cardGroups[error.card_number].push(error);
  });

  return `
    <div class="header">
      <div class="logo">
        ECI
        <div class="logo-subtitle">Emerson Impact Partner</div>
      </div>
      <div class="title">DeltaV Preventive Maintenance Report</div>
    </div>
    
    <div class="cabinet-title">
      Controller: ${controllerName}
    </div>

    <!-- Detailed Error List by Card -->
    <div class="detailed-errors-section">
      <h3>Detailed Error List</h3>
      ${Object.entries(cardGroups)
        .sort(([a], [b]) => parseInt(a) - parseInt(b))
        .map(([cardNumber, cardErrors]) => `
          <div class="card-error-section">
            <h4>Card ${cardNumber} (${cardErrors.length} error${cardErrors.length !== 1 ? 's' : ''})</h4>
            <table class="error-details-table">
              <thead>
                <tr>
                  <th>Channel</th>
                  <th>Error Type</th>
                  <th>Description</th>
                  <th>Date</th>
                </tr>
              </thead>
              <tbody>
                ${cardErrors.map(error => {
                  const errorTypeDisplay = errorTypeLabels[error.error_type] || 
                    error.error_type.replace(/_/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
                  const description = error.error_description || '';
                  const createdAt = error.created_at ? new Date(error.created_at).toLocaleDateString() : 'N/A';
                  
                  return `
                    <tr>
                      <td class="channel-cell">Channel ${error.channel_number}</td>
                      <td class="error-type-cell">${errorTypeDisplay}</td>
                      <td class="description-cell">${description}</td>
                      <td class="date-cell">${createdAt}</td>
                    </tr>
                  `;
                }).join('')}
              </tbody>
            </table>
          </div>
        `).join('')}
    </div>
  `;
}

function getSharedStyles() {
  return `
    .header { 
      display: flex; 
      justify-content: space-between; 
      align-items: center; 
      margin-bottom: 15px;
      padding-bottom: 8px;
      border-bottom: 3px solid #2563eb;
    }
    .logo { 
      font-size: 28px; 
      font-weight: bold; 
      color: #2563eb; 
    }
    .logo-subtitle {
      font-size: 14px;
      color: #666;
      font-weight: normal;
    }
    .title { 
      text-align: center; 
      font-size: 20px; 
      font-weight: bold;
      color: #333;
    }
    .cabinet-title {
      text-align: center;
      font-size: 28px;
      font-weight: bold;
      color: #2563eb;
      background: linear-gradient(135deg, #f8f9fa, #e9ecef);
      border: 3px solid #2563eb;
      border-radius: 12px;
      padding: 20px;
      margin: 30px 0;
      box-shadow: 0 4px 8px rgba(0,0,0,0.1);
    }
    .info-section { 
      margin-bottom: 25px;
      background: #f8f9fa;
      padding: 15px;
      border-radius: 8px;
      border-left: 4px solid #0066cc;
    }
    .info-row { 
      display: flex; 
      margin-bottom: 8px; 
    }
    .info-label { 
      width: 150px; 
      font-weight: bold;
      color: #0066cc;
    }
    .info-value { 
      flex: 1; 
      border-bottom: 1px dotted #ccc; 
      padding-bottom: 2px; 
      min-height: 18px;
    }
    table { 
      width: 100%; 
      border-collapse: collapse; 
      margin-bottom: 20px;
      box-shadow: 0 2px 4px rgba(0,0,0,0.1);
    }
    th, td { 
      border: 1px solid #0066cc; 
      padding: 8px; 
      text-align: left; 
      vertical-align: top;
    }
    th { 
      background: linear-gradient(135deg, #0066cc, #0052a3);
      color: white;
      font-weight: bold; 
      text-align: center;
    }
    .section-title { 
      font-size: 16px; 
      font-weight: bold; 
      margin: 25px 0 15px 0; 
      padding: 10px 15px;
      background: linear-gradient(135deg, #0066cc, #0052a3);
      color: white;
      border-radius: 8px;
      box-shadow: 0 2px 4px rgba(0,0,0,0.1);
    }
    .status-pass { color: #28a745; font-weight: bold; }
    .status-fail { color: #dc3545; font-weight: bold; }
            .checked-cell { background-color: #d4edda; border-left: 3px solid #28a745; font-weight: bold; }
        .error-cell { background-color: #f8d7da; border-left: 3px solid #dc3545; font-weight: bold; color: #721c24; }
        .no-error-cell { background-color: #d4edda; border-left: 3px solid #28a745; font-weight: bold; color: #155724; }
    .status-na { color: #6c757d; font-style: italic; }
    .inspection-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 15px;
      margin-bottom: 20px;
    }
    .inspection-item {
      display: flex;
      justify-content: space-between;
    }
    
    /* Risk Assessment Styles */
    .risk-summary {
      display: flex;
      align-items: center;
      margin-bottom: 30px;
      gap: 30px;
    }
    .risk-score-box {
      text-align: center;
      padding: 20px;
      border-radius: 12px;
      min-width: 150px;
      box-shadow: 0 4px 8px rgba(0,0,0,0.1);
    }
    .risk-score {
      font-size: 48px;
      font-weight: bold;
      line-height: 1;
    }
    .risk-level {
      font-size: 16px;
      font-weight: bold;
      margin-top: 5px;
    }
    .risk-stats {
      flex: 1;
    }
    .stat-item {
      display: flex;
      justify-content: space-between;
      margin: 10px 0;
      padding: 8px 0;
      border-bottom: 1px solid #eee;
    }
    .stat-label {
      font-weight: bold;
      color: #0066cc;
    }
    .stat-value {
      font-weight: bold;
    }
    
    .issues-section {
      margin: 25px 0;
      border-radius: 8px;
      overflow: hidden;
      box-shadow: 0 2px 4px rgba(0,0,0,0.1);
    }
    .issues-section.critical {
      border: 2px solid #dc3545;
    }
    .issues-section.warning {
      border: 2px solid #ffc107;
    }
    .issues-section.slight {
      border: 2px solid #17a2b8;
    }
    .issues-header {
      padding: 12px 15px;
      font-weight: bold;
      font-size: 14px;
    }
    .issues-section.critical .issues-header {
      background: #dc3545;
      color: white;
    }
    .issues-section.warning .issues-header {
      background: #ffc107;
      color: #333;
    }
    .issues-section.slight .issues-header {
      background: #17a2b8;
      color: white;
    }
    .issues-list {
      margin: 0;
      padding: 15px 20px;
      background: white;
    }
    .issues-list li {
      margin: 8px 0;
      line-height: 1.4;
    }
    
    .recommendations-section {
      margin: 25px 0;
      background: #f8f9fa;
      border: 2px solid #0066cc;
      border-radius: 8px;
      overflow: hidden;
    }
    .recommendations-header {
      background: linear-gradient(135deg, #0066cc, #0052a3);
      color: white;
      padding: 12px 15px;
      font-weight: bold;
      font-size: 14px;
    }
    .recommendations-list {
      margin: 0;
      padding: 15px 20px;
      background: white;
    }
    .recommendations-list li {
      margin: 8px 0;
      line-height: 1.4;
    }
    
    .voltage-specs {
      margin: 25px 0;
    }
    .specs-header {
      font-size: 16px;
      font-weight: bold;
      margin: 25px 0 15px 0;
      padding: 10px 15px;
      background: linear-gradient(135deg, #0066cc, #0052a3);
      color: white;
      border-radius: 8px;
      box-shadow: 0 2px 4px rgba(0,0,0,0.1);
    }
    
    .risk-breakdown-section {
      margin: 25px 0;
      background: #f8f9fa;
      border: 2px solid #6c757d;
      border-radius: 8px;
      overflow: hidden;
    }
    .breakdown-header {
      background: #6c757d;
      color: white;
      padding: 12px 15px;
      font-weight: bold;
      font-size: 14px;
    }
    .breakdown-list {
      margin: 0;
      padding: 15px 20px;
      background: white;
    }
    .breakdown-list li {
      margin: 6px 0;
      line-height: 1.3;
      font-size: 13px;
      color: #495057;
    }
    .total-score {
      background: #e9ecef;
      padding: 12px 20px;
      font-weight: bold;
      font-size: 16px;
      color: #0066cc;
      border-top: 1px solid #dee2e6;
    }
      align-items: center;
      padding: 12px;
      border: 1px solid #ddd;
      border-radius: 6px;
      background: #f8f9fa;
    }
    .inspection-item:nth-child(odd) {
      background: #e3f2fd;
    }
    .comments-section {
      margin-top: 25px;
      border: 2px solid #0066cc;
      border-radius: 8px;
      overflow: hidden;
    }
    .comments-header {
      background: linear-gradient(135deg, #0066cc, #0052a3);
      color: white;
      padding: 12px;
      font-weight: bold;
      font-size: 14px;
    }
    .comments-body {
      padding: 15px;
      min-height: 80px;
      background: white;
    }
    tr:nth-child(even) { background-color: #f8f9fa; }
    
    /* Page Break Rules */
    .cabinet-title { page-break-before: auto; page-break-after: avoid; page-break-inside: avoid; }
    .section-title { page-break-after: avoid; page-break-inside: avoid; }
    .maintenance-table { page-break-inside: auto; }
    table { page-break-inside: avoid; }
    .info-section { page-break-inside: avoid; }
    .inspection-grid { page-break-inside: avoid; }
    .comments-section { page-break-inside: avoid; }
    .risk-summary { page-break-inside: avoid; }
    .issues-section { page-break-inside: avoid; }
    .recommendations-section { page-break-inside: avoid; }
    .voltage-specs { page-break-inside: avoid; }
    .risk-breakdown-section { page-break-inside: avoid; }
    
    /* Diagnostics Page Break Rules */
    .header { page-break-after: avoid; page-break-inside: avoid; }
    .summary-section { page-break-inside: avoid; }
    .error-distribution-section { page-break-inside: avoid; }
    .controller-overview-section { page-break-inside: avoid; }
    .error-summary-section { page-break-inside: avoid; }
    .detailed-errors-section { page-break-inside: auto; }
    .card-error-section { page-break-inside: avoid; }
    .error-details-table { page-break-inside: auto; }
    .summary-table { page-break-inside: avoid; }
    .overview-table { page-break-inside: avoid; }
    
    @media print {
      .cabinet-title { page-break-before: auto; page-break-after: avoid; page-break-inside: avoid; }
      .section-title { page-break-after: avoid; page-break-inside: avoid; }
      .maintenance-table { page-break-inside: auto; }
      table { page-break-inside: avoid; }
      .info-section { page-break-inside: avoid; }
      .inspection-grid { page-break-inside: avoid; }
      .comments-section { page-break-inside: avoid; }
      .risk-summary { page-break-inside: avoid; }
      .issues-section { page-break-inside: avoid; }
      .recommendations-section { page-break-inside: avoid; }
      .voltage-specs { page-break-inside: avoid; }
      .risk-breakdown-section { page-break-inside: avoid; }
      
      /* Diagnostics Print Rules */
      .header { page-break-after: avoid; page-break-inside: avoid; }
      .summary-section { page-break-inside: avoid; }
      .error-distribution-section { page-break-inside: avoid; }
      .controller-overview-section { page-break-inside: avoid; }
      .error-summary-section { page-break-inside: avoid; }
      .detailed-errors-section { page-break-inside: auto; }
      .card-error-section { page-break-inside: avoid; }
      .error-details-table { page-break-inside: auto; }
      .summary-table { page-break-inside: avoid; }
      .overview-table { page-break-inside: avoid; }
    }
    
    @page { margin: 0.5in; }
    
    /* Maintenance Report Styles */
    .maintenance-summary {
      background: #f8f9fa;
      padding: 20px;
      border-radius: 8px;
      border-left: 4px solid #0066cc;
      margin-bottom: 30px;
    }
    .summary-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 15px;
      margin-top: 15px;
    }
    .summary-item {
      display: flex;
      justify-content: space-between;
      padding: 8px 0;
      border-bottom: 1px dotted #ccc;
    }
    .summary-item.performance-warning {
      color: #dc3545;
      font-weight: bold;
    }
    .summary-label {
      font-weight: bold;
      color: #0066cc;
    }
    .summary-value {
      font-weight: bold;
    }
    .maintenance-section {
      margin-bottom: 10px;
      page-break-inside: auto;
    }
    .maintenance-table {
      font-size: 10px;
    }
    .maintenance-table th {
      font-size: 9px;
      padding: 4px;
    }
    .maintenance-table td {
      padding: 4px;
      font-size: 9px;
    }
    .controller-type {
      padding: 2px 6px;
      border-radius: 4px;
      font-size: 10px;
      font-weight: bold;
    }
    .controller-type.controller {
      background: #007bff;
      color: white;
    }
    .controller-type.cioc {
      background: #fd7e14;
      color: white;
    }
    .controller-type.sis {
      background: #dc3545;
      color: white;
    }
    .maintenance-reports {
      background: #f8f9fa;
      padding: 15px;
      border-radius: 8px;
      border-left: 4px solid #0066cc;
    }
    .maintenance-reports.warning {
      border-left-color: #dc3545;
      background: #fff5f5;
    }
    .maintenance-reports li {
      margin-bottom: 8px;
    }
    
    /* Diagnostics Table Styles */
    .diagnostics-content {
      margin-top: 20px;
    }
    
    .diagnostics-summary {
      background: #f8f9fa;
      padding: 15px;
      border-radius: 8px;
      border-left: 4px solid #dc3545;
      margin-bottom: 20px;
    }
    
    .diagnostics-summary p {
      margin: 5px 0;
      font-weight: 600;
    }
    
    .diagnostics-table {
      width: 100%;
      border-collapse: collapse;
      margin-top: 15px;
      font-size: 12px;
      background: white;
      border-radius: 8px;
      overflow: hidden;
      box-shadow: 0 2px 4px rgba(0, 0, 0, 0.1);
    }
    
    .diagnostics-table th {
      background: linear-gradient(145deg, #f1f5f9, #e2e8f0);
      padding: 12px 8px;
      text-align: left;
      font-weight: 700;
      color: #334155;
      border-bottom: 2px solid #cbd5e1;
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.5px;
    }
    
    .diagnostics-table td {
      padding: 10px 8px;
      border-bottom: 1px solid #e2e8f0;
      vertical-align: top;
    }
    
    .diagnostics-table tbody tr:nth-child(even) {
      background-color: #f9fafb;
    }
    
    .controller-cell {
      font-weight: 700;
      color: #1e40af;
    }
    
    .card-cell {
      font-weight: 600;
      color: #7c3aed;
    }
    
    .channel-cell {
      font-weight: 600;
      color: #0891b2;
    }
    
    .error-type-cell {
      font-weight: 600;
      color: #dc2626;
    }
    
    .description-cell {
      color: #374151;
      max-width: 200px;
      word-wrap: break-word;
    }

    /* Clean Diagnostics Styles - Matching Cabinet Reports with ECI Blue */
    .no-errors-section {
      text-align: center;
      padding: 40px 20px;
      border: 3px solid #2563eb;
      border-radius: 8px;
      margin: 20px 0;
      background: #f8fafc;
    }
    
    .success-icon {
      font-size: 3rem;
      margin-bottom: 15px;
    }
    
    .no-errors-section h2 {
      color: #059669;
      margin-bottom: 10px;
      font-size: 1.8rem;
      font-weight: 900;
    }
    
    .diagnostics-summary-content {
      padding: 20px 0;
    }
    
    .summary-section {
      margin-bottom: 30px;
    }
    
    .summary-box {
      border: 3px solid #2563eb;
      border-radius: 8px;
      padding: 25px;
      margin-bottom: 20px;
      background: white;
      box-shadow: 0 4px 6px rgba(0,0,0,0.1);
    }
    
    .summary-box p {
      margin: 12px 0;
      font-size: 16px;
      font-weight: 600;
      color: #374151;
    }
    
    .error-distribution-section {
      margin-bottom: 30px;
    }
    
    .error-distribution-section h3 {
      color: #2563eb;
      font-size: 18px;
      font-weight: 900;
      margin-bottom: 15px;
      text-transform: uppercase;
      letter-spacing: 0.5px;
      border-bottom: 3px solid #2563eb;
      padding-bottom: 8px;
    }
    
    .error-distribution-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
      gap: 15px;
      margin-bottom: 20px;
    }
    
    .error-summary-card {
      border: 2px solid #2563eb;
      border-radius: 6px;
      padding: 18px;
      text-align: center;
      background: white;
      box-shadow: 0 2px 4px rgba(0,0,0,0.1);
    }
    
    .error-summary-card .error-count {
      font-size: 1.8rem;
      font-weight: 900;
      display: block;
      margin-bottom: 5px;
      color: #dc2626;
    }
    
    .error-summary-card .error-label {
      font-size: 0.9rem;
      font-weight: 700;
      display: block;
      margin-bottom: 3px;
      color: #374151;
    }
    
    .error-summary-card .error-percentage {
      font-size: 0.8rem;
      color: #6b7280;
      font-weight: 600;
      display: block;
    }
    
    .controller-overview-section h3 {
      color: #2563eb;
      font-size: 18px;
      font-weight: 900;
      margin-bottom: 15px;
      text-transform: uppercase;
      letter-spacing: 0.5px;
      border-bottom: 3px solid #2563eb;
      padding-bottom: 8px;
    }
    
    .overview-table {
      width: 100%;
      border-collapse: collapse;
      margin-top: 15px;
      font-size: 13px;
      background: white;
      border: 2px solid #2563eb;
      box-shadow: 0 4px 6px rgba(0,0,0,0.1);
    }
    
    .overview-table th {
      background: linear-gradient(135deg, #2563eb, #1d4ed8);
      color: white;
      padding: 12px 10px;
      text-align: left;
      font-weight: 900;
      font-size: 12px;
      text-transform: uppercase;
      letter-spacing: 0.5px;
    }
    
    .overview-table td {
      padding: 10px;
      border-bottom: 1px solid #e2e8f0;
      vertical-align: top;
      font-weight: 600;
    }
    
    .overview-table tbody tr:nth-child(even) {
      background-color: #f8fafc;
    }
    
    .controller-name-cell {
      font-weight: 900;
      color: #2563eb;
    }
    
    .error-count-cell, .cards-count-cell {
      font-weight: 800;
      color: #dc2626;
    }
    
    .most-common-cell {
      font-weight: 600;
      color: #6b7280;
    }
    
    /* Individual Controller Page Styles */
    .error-summary-section {
      margin-bottom: 30px;
    }
    
    .error-summary-section h3 {
      color: #2563eb;
      font-size: 18px;
      font-weight: 900;
      margin-bottom: 15px;
      text-transform: uppercase;
      letter-spacing: 0.5px;
      border-bottom: 3px solid #2563eb;
      padding-bottom: 8px;
    }
    
    .summary-table {
      width: 100%;
      border-collapse: collapse;
      margin-top: 15px;
      font-size: 13px;
      background: white;
      border: 2px solid #2563eb;
      box-shadow: 0 4px 6px rgba(0,0,0,0.1);
    }
    
    .summary-table th {
      background: linear-gradient(135deg, #2563eb, #1d4ed8);
      color: white;
      padding: 12px 10px;
      text-align: left;
      font-weight: 900;
      font-size: 12px;
      text-transform: uppercase;
      letter-spacing: 0.5px;
    }
    
    .summary-table td {
      padding: 10px;
      border-bottom: 1px solid #e2e8f0;
      vertical-align: top;
      font-weight: 600;
    }
    
    .summary-table tbody tr:nth-child(even) {
      background-color: #f8fafc;
    }
    
    .error-type-name {
      font-weight: 700;
      color: #374151;
    }
    
    .error-count {
      font-weight: 900;
      color: #dc2626;
    }
    
    .error-percentage {
      color: #6b7280;
      font-weight: 600;
    }
    
    .detailed-errors-section {
      margin-top: 30px;
    }
    
    .detailed-errors-section h3 {
      color: #2563eb;
      font-size: 18px;
      font-weight: 900;
      margin-bottom: 15px;
      text-transform: uppercase;
      letter-spacing: 0.5px;
      border-bottom: 3px solid #2563eb;
      padding-bottom: 8px;
    }
    
    .card-error-section {
      margin-bottom: 25px;
    }
    
    .card-error-section h4 {
      color: #2563eb;
      font-size: 16px;
      font-weight: 800;
      margin-bottom: 10px;
      padding: 10px 15px;
      background: #f1f5f9;
      border-left: 5px solid #2563eb;
      border-radius: 4px;
    }
    
    .error-details-table {
      width: 100%;
      border-collapse: collapse;
      margin-bottom: 20px;
      font-size: 12px;
      background: white;
      border: 2px solid #2563eb;
      box-shadow: 0 2px 4px rgba(0,0,0,0.1);
    }
    
    .error-details-table th {
      background: linear-gradient(135deg, #2563eb, #1d4ed8);
      color: white;
      padding: 10px 8px;
      text-align: left;
      font-weight: 900;
      border-bottom: 1px solid #1d4ed8;
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.5px;
    }
    
    .error-details-table td {
      padding: 8px;
      border-bottom: 1px solid #f1f5f9;
      vertical-align: top;
      font-weight: 600;
    }
    
    .error-details-table tbody tr:nth-child(even) {
      background-color: #f8fafc;
    }
    
    .error-details-table .channel-cell {
      font-weight: 800;
      color: #2563eb;
    }
    
    .error-details-table .error-type-cell {
      font-weight: 800;
      color: #dc2626;
    }
    
    .error-details-table .description-cell {
      color: #374151;
      max-width: 200px;
      word-wrap: break-word;
      font-weight: 500;
    }
    
    .error-details-table .date-cell {
      color: #6b7280;
      font-size: 11px;
      font-weight: 500;
    }
    
    /* PM Notes Section Styles */
    .pm-notes-section {
      margin-top: 20px;
    }
    
    .pm-notes-section .summary-box {
      border: 3px solid #2563eb;
      border-radius: 8px;
      padding: 25px;
      margin-bottom: 30px;
      background: white;
      box-shadow: 0 4px 6px rgba(0,0,0,0.1);
    }
    
    .pm-notes-section .summary-row {
      display: flex;
      justify-content: space-between;
      margin: 12px 0;
      font-size: 16px;
      padding: 8px 0;
      border-bottom: 1px dotted #d1d5db;
    }
    
    .pm-notes-section .summary-label {
      font-weight: 900;
      color: #2563eb;
    }
    
    .pm-notes-section .summary-value {
      font-weight: 700;
      color: #374151;
    }
    
    .notes-content {
      margin-top: 30px;
    }
    
    .notes-content h2 {
      color: #2563eb;
      font-size: 20px;
      font-weight: 900;
      margin-bottom: 20px;
      text-transform: uppercase;
      letter-spacing: 0.5px;
      border-bottom: 3px solid #2563eb;
      padding-bottom: 8px;
    }
    
    .notes-text {
      background: #f8fafc;
      border: 2px solid #e2e8f0;
      border-radius: 8px;
      padding: 25px;
      font-size: 14px;
      line-height: 1.6;
      color: #374151;
      min-height: 150px;
      white-space: pre-wrap;
      word-wrap: break-word;
    }
    
    .notes-text:empty:before {
      content: "No additional notes recorded for this PM session.";
      color: #9ca3af;
      font-style: italic;
    }
    
    /* PM Notes Section Styles */
    .pm-notes-section {
      margin-top: 15px;
    }
    
    .pm-section {
      margin: 15px 0;
      page-break-inside: avoid;
    }
    
    .pm-section-title {
      color: #2563eb;
      font-size: 16px;
      font-weight: 900;
      margin-bottom: 12px;
      text-transform: uppercase;
      letter-spacing: 0.5px;
      border-bottom: 3px solid #2563eb;
      padding-bottom: 6px;
    }
    
    .pm-subsection-title {
      color: #374151;
      font-size: 14px;
      font-weight: 800;
      margin: 15px 0 8px 0;
      border-left: 4px solid #2563eb;
      padding-left: 10px;
    }
    
    .common-tasks-section {
      margin-bottom: 15px;
    }
    
    .common-tasks-list {
      background: #f8fafc;
      border: 2px solid #e2e8f0;
      border-radius: 8px;
      padding: 20px 25px;
      margin: 15px 0;
      list-style: none;
      columns: 2;
      column-gap: 30px;
    }
    
    .common-tasks-list li {
      margin: 8px 0;
      padding: 6px 0;
      border-bottom: 1px dotted #cbd5e1;
      font-weight: 600;
      color: #374151;
      break-inside: avoid;
    }
    
    .common-tasks-list li:last-child {
      border-bottom: none;
    }
    
    .pm-tasks-bulleted-list {
      background: #f8fafc;
      border: 2px solid #e2e8f0;
      border-radius: 8px;
      padding: 15px 20px;
      margin: 10px 0;
      list-style: none;
    }
    
    .pm-tasks-bulleted-list li {
      margin: 4px 0;
      font-weight: 600;
      color: #374151;
      line-height: 1.4;
    }
    
    .notes-subsection {
      margin-top: 15px;
    }
    
    .notes-text {
      background: #f8fafc;
      border: 2px solid #e2e8f0;
      border-radius: 8px;
      padding: 15px;
      font-size: 14px;
      line-height: 1.5;
      color: #374151;
      min-height: 60px;
      white-space: pre-wrap;
      word-wrap: break-word;
      margin: 10px 0;
    }
    
    .notes-text:empty:before {
      content: "No additional information provided for this section.";
      color: #9ca3af;
      font-style: italic;
    }
    
    /* PM Notes Page Break Rules */
    .pm-notes-section { page-break-inside: auto; }
    .pm-section { page-break-inside: avoid; }
    .common-tasks-section { page-break-inside: avoid; }
    .notes-subsection { page-break-inside: avoid; }
    .notes-text { page-break-inside: auto; }
    
    @media print {
      .pm-notes-section { page-break-inside: auto; }
      .pm-section { page-break-inside: avoid; }
      .common-tasks-section { page-break-inside: avoid; }
      .notes-subsection { page-break-inside: avoid; }
      .notes-text { page-break-inside: auto; }
      
      .common-tasks-list {
        columns: 2;
        column-gap: 20px;
      }
    }
  `;
}

function generateSingleCabinetHtml(cabinet, sessionInfo, cabinetNumber) {
  const formatDate = (dateStr) => dateStr ? new Date(dateStr).toLocaleDateString() : 'Not specified';
  const formatStatus = (status) => status ? status.toUpperCase() : 'PASS';
  const formatValue = (value) => value !== null && value !== undefined ? value : '';
  
  const powerSupplies = cabinet.power_supplies || [];
  const distributionBlocks = cabinet.distribution_blocks || [];
  const diodes = cabinet.diodes || [];
  const inspection = cabinet.inspection || {};
  const networkEquipment = cabinet.network_equipment || [];
  const controllers = cabinet.controllers || [];
  
  return `
    <div class="header">
      <div class="logo">
        ECI
        <div class="logo-subtitle">Emerson Impact Partner</div>
      </div>
      <div class="title">DeltaV Preventive Maintenance Report</div>
    </div>
    
    <div class="cabinet-title">
      Cabinet ${cabinetNumber}: ${cabinet.cabinet_name}
    </div>
    
    <div class="info-section">
      <div class="info-row">
        <span class="info-label">Cabinet Location:</span>
        <span class="info-value">${cabinet.cabinet_name}</span>
      </div>
      <div class="info-row">
        <span class="info-label">Date:</span>
        <span class="info-value">${formatDate(cabinet.cabinet_date)}</span>
      </div>
      <div class="info-row">
        <span class="info-label">Session:</span>
        <span class="info-value">${sessionInfo.session_name || ''}</span>
      </div>
    </div>
    
    ${powerSupplies.length > 0 ? `
    <div class="section-title">Power Supply Measurements</div>
    <table>
      <thead>
        <tr>
          <th>Voltage Type</th>
          <th>Line to Neutral (V)</th>
          <th>Line to Ground (V)</th>
          <th>Neutral to Ground (mV)</th>
          <th>DC Reading (V)</th>
          <th>Status</th>
        </tr>
      </thead>
      <tbody>
        ${powerSupplies.map(ps => `
          <tr>
            <td><strong>${ps.voltage_type}</strong></td>
            <td>${formatValue(ps.line_neutral)}</td>
            <td>${formatValue(ps.line_ground)}</td>
            <td>${formatValue(ps.neutral_ground)}</td>
            <td>${formatValue(ps.dc_reading)}</td>
            <td class="status-${ps.status}">${formatStatus(ps.status)}</td>
          </tr>
        `).join('')}
      </tbody>
    </table>
    ` : ''}
    
    ${distributionBlocks.length > 0 ? `
    <div class="section-title">Distribution Blocks</div>
    <table>
      <thead>
        <tr>
          <th>Block #</th>
          <th>DC Reading (V)</th>
          <th>Status</th>
        </tr>
      </thead>
      <tbody>
        ${distributionBlocks.map((block, index) => `
          <tr>
            <td><strong>${index + 1}</strong></td>
            <td>${formatValue(block.dc_reading)}</td>
            <td class="status-${block.status}">${formatStatus(block.status)}</td>
          </tr>
        `).join('')}
      </tbody>
    </table>
    ` : ''}
    
    ${diodes.length > 0 ? `
    <div class="section-title">Diodes</div>
    <table>
      <thead>
        <tr>
          <th>Diode #</th>
          <th>DC Reading (V)</th>
          <th>Status</th>
        </tr>
      </thead>
      <tbody>
        ${diodes.map((diode, index) => `
          <tr>
            <td><strong>${index + 1}</strong></td>
            <td>${formatValue(diode.dc_reading)}</td>
            <td class="status-${diode.status}">${formatStatus(diode.status)}</td>
          </tr>
        `).join('')}
      </tbody>
    </table>
    ` : ''}
    
    <div class="section-title">Inspection Items</div>
    <div class="inspection-grid">
      <div class="inspection-item">
        <span><strong>Cabinet fans running (if installed)</strong></span>
        <span class="status-${inspection.cabinet_fans || 'pass'}">${formatStatus(inspection.cabinet_fans)}</span>
      </div>
      <div class="inspection-item">
        <span><strong>Controller Status LEDs</strong></span>
        <span class="status-${inspection.controller_leds || 'pass'}">${formatStatus(inspection.controller_leds)}</span>
      </div>
      <div class="inspection-item">
        <span><strong>I/O Status LEDs</strong></span>
        <span class="status-${inspection.io_status || 'pass'}">${formatStatus(inspection.io_status)}</span>
      </div>
      <div class="inspection-item">
        <span><strong>Network Equipment Status</strong></span>
        <span class="status-${inspection.network_status || 'pass'}">${formatStatus(inspection.network_status)}</span>
      </div>
      <div class="inspection-item">
        <span><strong>Environmental Temperatures</strong></span>
        <span class="status-${inspection.temperatures || 'pass'}">${formatStatus(inspection.temperatures)}</span>
      </div>
      <div class="inspection-item">
        <span><strong>Cleaned Enclosure</strong></span>
        <span class="status-${inspection.is_clean || 'pass'}">${formatStatus(inspection.is_clean)}</span>
      </div>
      <div class="inspection-item">
        <span><strong>Clean filter installed</strong></span>
        <span class="status-${inspection.clean_filter_installed || 'pass'}">${formatStatus(inspection.clean_filter_installed)}</span>
      </div>
      <div class="inspection-item">
        <span><strong>Ground Inspection</strong></span>
        <span class="status-${inspection.ground_inspection || 'pass'}">${formatStatus(inspection.ground_inspection)}</span>
      </div>
    </div>
    
    ${networkEquipment.length > 0 ? `
    <div class="section-title">Network Equipment</div>
    <table>
      <thead>
        <tr>
          <th>Equipment Type</th>
          <th>Model Number</th>
          <th>Status</th>
        </tr>
      </thead>
      <tbody>
        ${networkEquipment.map(equipment => `
          <tr>
            <td><strong>${equipment.equipment_type}</strong></td>
            <td>${equipment.model_number || 'Not specified'}</td>
            <td class="status-${equipment.status}">${formatStatus(equipment.status)}</td>
          </tr>
        `).join('')}
      </tbody>
    </table>
    ` : ''}
    
    ${controllers.length > 0 ? `
    <div class="section-title">Controllers</div>
    <table>
      <thead>
        <tr>
          <th>Controller Name</th>
          <th>Type</th>
          <th>Model</th>
          <th>Serial</th>
        </tr>
      </thead>
      <tbody>
        ${controllers.map(controller => `
          <tr>
            <td><strong>${controller.node_name || 'Unnamed Controller'}</strong></td>
            <td><strong>${getEnhancedControllerType(controller)}</strong></td>
            <td>${controller.model || 'Unknown'}</td>
            <td>${controller.serial || 'No Serial'}</td>
          </tr>
        `).join('')}
      </tbody>
    </table>
    ` : ''}
    
    ${inspection.comments && inspection.comments.trim() ? `
    <div class="comments-section">
      <div class="comments-header">Comments</div>
      <div class="comments-body">
        ${inspection.comments.replace(/\n/g, '<br>')}
      </div>
    </div>
    ` : ''}
  `;
}

function generatePDFHtml(data) {
  const { cabinet, sessionInfo } = data;
  
  const formatDate = (dateStr) => dateStr ? new Date(dateStr).toLocaleDateString() : 'Not specified';
  const formatStatus = (status) => status ? status.toUpperCase() : 'PASS';
  const formatValue = (value) => value !== null && value !== undefined ? value : '';
  
  const powerSupplies = cabinet.power_supplies || [];
  const distributionBlocks = cabinet.distribution_blocks || [];
  const diodes = cabinet.diodes || [];
  const inspection = cabinet.inspection || {};
  const networkEquipment = cabinet.network_equipment || [];
  const controllers = cabinet.controllers || [];
  
  return `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="UTF-8">
      <title>DeltaV Preventive Maintenance Report</title>
      <style>
        body { 
          font-family: Arial, sans-serif; 
          font-size: 12px; 
          line-height: 1.4;
          margin: 0;
          padding: 20px;
          color: #333;
        }
        .header { 
          display: flex; 
          justify-content: space-between; 
          align-items: center; 
          margin-bottom: 20px;
          padding-bottom: 10px;
          border-bottom: 3px solid #0066cc;
        }
        .logo { 
          font-size: 28px; 
          font-weight: bold; 
          color: #0066cc; 
        }
        .logo-subtitle {
          font-size: 14px;
          color: #666;
          font-weight: normal;
        }
        .title { 
          text-align: center; 
          font-size: 20px; 
          font-weight: bold;
          color: #333;
        }
        .info-section { 
          margin-bottom: 25px;
          background: #f8f9fa;
          padding: 15px;
          border-radius: 8px;
          border-left: 4px solid #0066cc;
        }
        .info-row { 
          display: flex; 
          margin-bottom: 8px; 
        }
        .info-label { 
          width: 150px; 
          font-weight: bold;
          color: #0066cc;
        }
        .info-value { 
          flex: 1; 
          border-bottom: 1px dotted #ccc; 
          padding-bottom: 2px; 
          min-height: 18px;
        }
        table { 
          width: 100%; 
          border-collapse: collapse; 
          margin-bottom: 20px;
          box-shadow: 0 2px 4px rgba(0,0,0,0.1);
        }
        th, td { 
          border: 1px solid #0066cc; 
          padding: 8px; 
          text-align: left; 
          vertical-align: top;
        }
        th { 
          background: linear-gradient(135deg, #0066cc, #0052a3);
          color: white;
          font-weight: bold; 
          text-align: center;
        }
        .section-title { 
          font-size: 16px; 
          font-weight: bold; 
          margin: 25px 0 15px 0; 
          padding: 10px 15px;
          background: linear-gradient(135deg, #0066cc, #0052a3);
          color: white;
          border-radius: 8px;
          box-shadow: 0 2px 4px rgba(0,0,0,0.1);
        }
        .status-pass { color: #28a745; font-weight: bold; }
        .status-fail { color: #dc3545; font-weight: bold; }
        .status-na { color: #6c757d; font-style: italic; }
        .inspection-grid {
          display: grid;
          grid-template-columns: 1fr 1fr;
          gap: 15px;
          margin-bottom: 20px;
        }
        .inspection-item {
          display: flex;
          justify-content: space-between;
          align-items: center;
          padding: 12px;
          border: 1px solid #ddd;
          border-radius: 6px;
          background: #f8f9fa;
        }
        .inspection-item:nth-child(odd) {
          background: #e3f2fd;
        }
        .comments-section {
          margin-top: 25px;
          border: 2px solid #0066cc;
          border-radius: 8px;
          overflow: hidden;
        }
        .comments-header {
          background: linear-gradient(135deg, #0066cc, #0052a3);
          color: white;
          padding: 12px;
          font-weight: bold;
          font-size: 14px;
        }
        .comments-body {
          padding: 15px;
          min-height: 80px;
          background: white;
        }
        .signature-section {
          margin-top: 40px;
          display: flex;
          justify-content: space-between;
          padding-top: 20px;
          border-top: 2px solid #0066cc;
        }
        .signature-box {
          text-align: center;
          width: 300px;
        }
        .signature-line {
          border-bottom: 1px solid #333;
          margin-bottom: 5px;
          height: 40px;
        }
        tr:nth-child(even) { background-color: #f8f9fa; }
        .page-break { page-break-before: always; }
        @page { margin: 0.5in; }
      </style>
    </head>
    <body>
      <div class="header">
        <div class="logo">
          ECI
          <div class="logo-subtitle">Emerson Impact Partner</div>
        </div>
        <div class="title">DeltaV Preventive Maintenance Report</div>
      </div>
      
      <div class="info-section">
        <div class="info-row">
          <span class="info-label">Cabinet Location:</span>
          <span class="info-value">${cabinet.cabinet_name}</span>
        </div>
        <div class="info-row">
          <span class="info-label">Date:</span>
          <span class="info-value">${formatDate(cabinet.cabinet_date)}</span>
        </div>
      </div>
      
      ${powerSupplies.length > 0 ? `
      <div class="section-title">Power Supply Measurements</div>
      <table>
        <thead>
          <tr>
            <th>Voltage Type</th>
            <th>Line to Neutral (V)</th>
            <th>Line to Ground (V)</th>
            <th>Neutral to Ground (mV)</th>
            <th>DC Reading (V)</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          ${powerSupplies.map(ps => `
            <tr>
              <td><strong>${ps.voltage_type}</strong></td>
              <td>${formatValue(ps.line_neutral)}</td>
              <td>${formatValue(ps.line_ground)}</td>
              <td>${formatValue(ps.neutral_ground)}</td>
              <td>${formatValue(ps.dc_reading)}</td>
              <td class="status-${ps.status}">${formatStatus(ps.status)}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
      ` : ''}
      
      ${distributionBlocks.length > 0 ? `
      <div class="section-title">Distribution Blocks</div>
      <table>
        <thead>
          <tr>
            <th>Block #</th>
            <th>DC Reading (V)</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          ${distributionBlocks.map((block, index) => `
            <tr>
              <td><strong>${index + 1}</strong></td>
              <td>${formatValue(block.dc_reading)}</td>
              <td class="status-${block.status}">${formatStatus(block.status)}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
      ` : ''}
      
      ${diodes.length > 0 ? `
      <div class="section-title">Diodes</div>
      <table>
        <thead>
          <tr>
            <th>Diode #</th>
            <th>DC Reading (V)</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          ${diodes.map((diode, index) => `
            <tr>
              <td><strong>${index + 1}</strong></td>
              <td>${formatValue(diode.dc_reading)}</td>
              <td class="status-${diode.status}">${formatStatus(diode.status)}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
      ` : ''}
      
      <div class="section-title">Inspection Items</div>
      <div class="inspection-grid">
        <div class="inspection-item">
          <span><strong>Cabinet fans running (if installed)</strong></span>
          <span class="status-${inspection.cabinet_fans || 'pass'}">${formatStatus(inspection.cabinet_fans)}</span>
        </div>
        <div class="inspection-item">
          <span><strong>Controller Status LEDs</strong></span>
          <span class="status-${inspection.controller_leds || 'pass'}">${formatStatus(inspection.controller_leds)}</span>
        </div>
        <div class="inspection-item">
          <span><strong>I/O Status LEDs</strong></span>
          <span class="status-${inspection.io_status || 'pass'}">${formatStatus(inspection.io_status)}</span>
        </div>
        <div class="inspection-item">
          <span><strong>Network Equipment Status</strong></span>
          <span class="status-${inspection.network_status || 'pass'}">${formatStatus(inspection.network_status)}</span>
        </div>
        <div class="inspection-item">
          <span><strong>Environmental Temperatures</strong></span>
          <span class="status-${inspection.temperatures || 'pass'}">${formatStatus(inspection.temperatures)}</span>
        </div>
        <div class="inspection-item">
          <span><strong>Cleaned Enclosure</strong></span>
          <span class="status-${inspection.is_clean || 'pass'}">${formatStatus(inspection.is_clean)}</span>
        </div>
        <div class="inspection-item">
          <span><strong>Clean filter installed</strong></span>
          <span class="status-${inspection.clean_filter_installed || 'pass'}">${formatStatus(inspection.clean_filter_installed)}</span>
        </div>
        <div class="inspection-item">
          <span><strong>Ground Inspection</strong></span>
          <span class="status-${inspection.ground_inspection || 'pass'}">${formatStatus(inspection.ground_inspection)}</span>
        </div>
      </div>
      
      ${networkEquipment.length > 0 ? `
      <div class="section-title">Network Equipment</div>
      <table>
        <thead>
          <tr>
            <th>Equipment Type</th>
            <th>Model Number</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          ${networkEquipment.map(equipment => `
            <tr>
              <td><strong>${equipment.equipment_type}</strong></td>
              <td>${equipment.model_number || 'Not specified'}</td>
              <td class="status-${equipment.status}">${formatStatus(equipment.status)}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
      ` : ''}
      
      ${controllers.length > 0 ? `
      <div class="section-title">Controllers</div>
      <table>
        <thead>
          <tr>
            <th>Controller Name</th>
            <th>Type</th>
            <th>Model</th>
            <th>Serial</th>
          </tr>
        </thead>
        <tbody>
          ${controllers.map(controller => `
            <tr>
              <td><strong>${controller.node_name || 'Unnamed Controller'}</strong></td>
              <td><strong>${getEnhancedControllerType(controller)}</strong></td>
              <td>${controller.model || 'Unknown'}</td>
              <td>${controller.serial || 'No Serial'}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
      ` : ''}
      
      ${inspection.comments && inspection.comments.trim() ? `
      <div class="comments-section">
        <div class="comments-header">Comments</div>
        <div class="comments-body">
          ${inspection.comments.replace(/\n/g, '<br>')}
        </div>
      </div>
      ` : ''}
      
      <div style="margin-top: 30px; padding-top: 20px; border-top: 2px solid #0066cc; text-align: center; color: #666;">
        <p><strong>Report generated on ${formatDate(new Date().toISOString())}</strong></p>
        <p style="font-size: 10px;">This report was automatically generated by the Cabinet PM System</p>
      </div>
    </body>
    </html>
  `;
}

// Helper function to get enhanced controller type with model mappings
function getEnhancedControllerType(controller) {
  const model = (controller.model || '').toLowerCase();
  const nodeType = (controller.node_type || '').toLowerCase();
  const nodeName = (controller.node_name || '').toLowerCase();
  
  // Specific model mappings
  if (model.includes('ve4021')) {
    return 'RIU';
  }
  if (model.includes('se4101')) {
    return 'EIOC';
  }
  
  // EIOC detection
  if (nodeType.includes('eioc') || nodeName.includes('eioc') || model.includes('eioc')) {
    return 'EIOC';
  }
  
  // CIOC detection and mapping
  if (nodeType.includes('deltav charm io card') || nodeType.includes('cioc')) {
    return 'CIOC';
  }
  
  // CIOC2 detection (if needed for specific models)
  if (nodeType.includes('deltav charm io card 2') || nodeType.includes('cioc2')) {
    return 'CIOC2';
  }
  
  // Use original node_type or fallback
  return controller.node_type || 'Controller';
}

// Session Node Tracker API Endpoints

// Get node tracker data for a session
// NOTE (DEAD-06): the node tracker has no caller in the React or legacy UI
// (removed in v2.2.0); routes kept for compatibility.
app.get('/api/sessions/:sessionId/node-tracker', requireAuth, async (req, res) => {
  try {
    await require404Session(req.params.sessionId);
    const rows = await R.all(db, `
      SELECT node_id, completed, notes FROM session_node_tracker
      WHERE session_id = ? AND COALESCE(deleted, 0) = 0
    `, [req.params.sessionId]);
    const result = {};
    for (const item of rows) result[item.node_id] = { completed: Boolean(item.completed), notes: item.notes || '' };
    res.json(result);
  } catch (error) {
    R.sendError(res, error, 'Get node tracker error');
  }
});

// Save node tracker data for a session
// API-13: real upserts in one transaction (no DELETE-all + INSERT); rows that are
// no longer sent (or are now empty) are soft-deleted.
app.post('/api/sessions/:sessionId/node-tracker', requireAuth, async (req, res) => {
  const sessionId = req.params.sessionId;
  const trackerData = req.body;
  try {
    if (!trackerData || typeof trackerData !== 'object' || Array.isArray(trackerData)) {
      return res.status(400).json({ error: 'Body must be an object keyed by node id' });
    }
    const saved = await R.withTransaction(db, async () => {
      await R.assertSessionWritable(db, sessionId, 'modify node tracker data');
      const now = R.nowIso();
      const keep = [];
      for (const [nodeKey, tracker] of Object.entries(trackerData)) {
        const nodeId = parseInt(nodeKey, 10);
        if (!Number.isInteger(nodeId)) throw R.badRequest(`Invalid node id: ${nodeKey}`);
        const notes = tracker && typeof tracker.notes === 'string' && tracker.notes.trim() ? tracker.notes : null;
        const completed = tracker && tracker.completed ? 1 : 0;
        if (!completed && !notes) continue;
        keep.push(nodeId);
        await R.run(db, `
          INSERT INTO session_node_tracker (session_id, node_id, completed, notes, uuid, synced, deleted, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?)
          ON CONFLICT(session_id, node_id) DO UPDATE SET
            completed = excluded.completed, notes = excluded.notes, ${R.reviveSet('session_node_tracker')}, synced = 0, updated_at = excluded.updated_at
          WHERE session_node_tracker.completed IS NOT excluded.completed
             OR session_node_tracker.notes IS NOT excluded.notes
             OR COALESCE(session_node_tracker.deleted, 0) != 0
        `, [sessionId, nodeId, completed, notes, R.newUuid(), now, now]);
      }
      await R.markDeleted(db, 'session_node_tracker',
        `session_id = ? ${keep.length ? `AND node_id NOT IN (${keep.map(() => '?').join(',')})` : ''}`,
        [sessionId, ...keep], `node-tracker:${sessionId}:${now}`);
      return keep.length;
    });
    res.json({ success: true, message: `Node tracker data saved for ${saved} nodes` });
  } catch (error) {
    R.sendError(res, error, 'Save node tracker error');
  }
});

// Get diagnostics for a session
app.get('/api/sessions/:sessionId/diagnostics', requireAuth, async (req, res) => {
  try {
    await require404Session(req.params.sessionId);
    const diagnostics = await R.all(db, `
      SELECT * FROM session_diagnostics
      WHERE session_id = ? AND COALESCE(deleted, 0) = 0
      ORDER BY controller_name, card_number, channel_number
    `, [req.params.sessionId]);
    // UI-13: also expose the text as `description` (what the React page reads)
    res.json(diagnostics.map((d) => ({ ...d, description: d.error_description })));
  } catch (error) {
    R.sendError(res, error, 'Get diagnostics error');
  }
});

// Clean up duplicate diagnostics for a session
app.post('/api/sessions/:sessionId/diagnostics/cleanup', requireAuth, async (req, res) => {
  const sessionId = req.params.sessionId;
  try {
    const result = await R.withTransaction(db, async () => {
      await R.assertSessionWritable(db, sessionId, 'modify diagnostics');
      const dup = await R.get(db, `
        SELECT COUNT(*) AS n FROM (
          SELECT 1 FROM session_diagnostics
          WHERE session_id = ? AND COALESCE(deleted, 0) = 0
          GROUP BY controller_name, card_number, channel_number
          HAVING COUNT(*) > 1)
      `, [sessionId]);
      // per controller/card/channel keep the most recently EDITED row, else the oldest
      // (the id the client already has); soft-delete the rest in one statement
      const recordsCleaned = await R.markDeleted(db, 'session_diagnostics', `id IN (
          SELECT id FROM (
            SELECT id, ROW_NUMBER() OVER (
              PARTITION BY controller_name, card_number, channel_number
              ORDER BY CASE WHEN updated_at IS NOT created_at THEN updated_at END DESC, id ASC) AS rn
            FROM session_diagnostics
            WHERE session_id = ? AND COALESCE(deleted, 0) = 0)
          WHERE rn > 1)`, [sessionId], `diagnostics-cleanup:${sessionId}:${R.nowIso()}`);
      return { duplicatesFound: dup.n, recordsCleaned };
    });
    res.json({ success: true, message: `Cleaned up ${result.recordsCleaned} duplicate diagnostics`, ...result });
  } catch (error) {
    R.sendError(res, error, 'Cleanup diagnostics error');
  }
});

// Save diagnostics for a session
// Diagnostic fields from a request body. UI-13: `description` is accepted as an
// alias of `error_description`. With partial=true only the sent fields are returned.
function readDiagnostic(body, partial) {
  body = body || {};
  const out = {};
  const intOrNull = (v, label, required) => {
    if (v === undefined || v === null || v === '') {
      if (required) throw R.badRequest(`${label} is required`);
      return null;
    }
    const n = Number(v);
    if (!Number.isInteger(n)) throw R.badRequest(`${label} must be an integer`);
    return n;
  };
  if (!partial || R.has(body, 'controller_name')) out.controller_name = R.requireString(body, 'controller_name', 'controller_name');
  if (!partial || R.has(body, 'card_number')) out.card_number = intOrNull(body.card_number, 'card_number', true);
  if (!partial || R.has(body, 'channel_number')) out.channel_number = intOrNull(body.channel_number, 'channel_number', false);
  if (!partial || R.has(body, 'error_type')) out.error_type = R.requireString(body, 'error_type', 'error_type');
  const descKey = R.has(body, 'error_description') ? 'error_description' : (R.has(body, 'description') ? 'description' : null);
  if (descKey) out.error_description = body[descKey] === null ? null : String(body[descKey]);
  else if (!partial) out.error_description = null;
  if (R.has(body, 'notes')) out.notes = body.notes === null ? null : String(body.notes);
  else if (!partial) out.notes = null;
  return out;
}

app.post('/api/sessions/:sessionId/diagnostics', requireAuth, async (req, res) => {
  const sessionId = req.params.sessionId;
  try {
    const d = readDiagnostic(req.body, false);
    await R.assertSessionWritable(db, sessionId, 'modify diagnostics');
    const now = R.nowIso();
    const result = await R.run(db, `
      INSERT INTO session_diagnostics (session_id, controller_name, card_number, channel_number,
        error_type, error_description, notes, uuid, synced, deleted, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
    `, [sessionId, d.controller_name, d.card_number, d.channel_number, d.error_type, d.error_description, d.notes, R.newUuid(), now, now]);
    res.json({ success: true, id: result.lastID, message: 'Diagnostic saved successfully' });
  } catch (error) {
    R.sendError(res, error, 'Save diagnostic error');
  }
});

// Update diagnostic
app.put('/api/sessions/:sessionId/diagnostics/:diagnosticId', requireAuth, async (req, res) => {
  const { sessionId, diagnosticId } = req.params;
  try {
    const d = readDiagnostic(req.body, true);
    await R.assertSessionWritable(db, sessionId, 'modify diagnostics');
    const existing = await R.get(db, `SELECT id FROM session_diagnostics WHERE id = ? AND session_id = ? AND COALESCE(deleted, 0) = 0`, [diagnosticId, sessionId]);
    if (!existing) return res.status(404).json({ error: 'Diagnostic not found' });
    const cols = Object.keys(d);
    if (!cols.length) return res.status(400).json({ error: 'No fields to update' });
    await R.run(db, `UPDATE session_diagnostics SET ${cols.map((c) => `${c} = ?`).join(', ')}, synced = 0, updated_at = ? WHERE id = ?`,
      [...cols.map((c) => d[c]), R.nowIso(), diagnosticId]);
    res.json({ success: true, message: 'Diagnostic updated successfully' });
  } catch (error) {
    R.sendError(res, error, 'Update diagnostic error');
  }
});

// Delete diagnostic (soft delete for sync)
app.delete('/api/sessions/:sessionId/diagnostics/:diagnosticId', requireAuth, async (req, res) => {
  const { sessionId, diagnosticId } = req.params;
  try {
    await R.assertSessionWritable(db, sessionId, 'modify diagnostics');
    const existing = await R.get(db, `SELECT id FROM session_diagnostics WHERE id = ? AND session_id = ? AND COALESCE(deleted, 0) = 0`, [diagnosticId, sessionId]);
    if (!existing) return res.status(404).json({ error: 'Diagnostic not found' });
    await softDeleteCascade(db, 'session_diagnostics', existing.id);
    res.json({ success: true, message: 'Diagnostic marked for deletion and will be synced to cloud' });
  } catch (error) {
    R.sendError(res, error, 'Delete diagnostic error');
  }
});

// PM Notes API Endpoints

// Get PM notes for a session
function parsePmNotesRow(row) {
  if (!row) return row;
  const tasks = parseJsonField(row.common_tasks, []);
  return { ...row, common_tasks: Array.isArray(tasks) ? tasks : [] };
}

app.get('/api/sessions/:sessionId/pm-notes', requireAuth, async (req, res) => {
  try {
    await require404Session(req.params.sessionId);
    const pmNotes = await R.get(db, `SELECT * FROM session_pm_notes WHERE session_id = ? AND COALESCE(deleted, 0) = 0`, [req.params.sessionId]);
    if (!pmNotes) return res.json({}); // no notes yet: 200 {} (the React page treats {} as empty)
    res.json(parsePmNotesRow(pmNotes));
  } catch (error) {
    R.sendError(res, error, 'Get PM notes error');
  }
});

// Save PM notes for a session
// API-13: race-free upsert on UNIQUE(session_id); only the sent fields change.
app.post('/api/sessions/:sessionId/pm-notes', requireAuth, async (req, res) => {
  const { sessionId } = req.params;
  try {
    const body = req.body || {};
    if (R.has(body, 'common_tasks') && body.common_tasks !== null && !Array.isArray(body.common_tasks)) {
      return res.status(400).json({ error: 'common_tasks must be an array' });
    }
    await R.assertSessionWritable(db, sessionId, 'modify PM notes');
    const values = {};
    if (R.has(body, 'common_tasks')) values.common_tasks = JSON.stringify(body.common_tasks || []);
    for (const f of ['additional_work_notes', 'troubleshooting_notes', 'recommendations_notes']) {
      if (R.has(body, f)) values[f] = body[f] === null ? null : String(body[f]);
    }
    const cols = Object.keys(values);
    const now = R.nowIso();
    await R.run(db, `
      INSERT INTO session_pm_notes (session_id, ${cols.map((c) => `${c}, `).join('')}uuid, synced, deleted, created_at, updated_at)
      VALUES (?, ${cols.map(() => '?, ').join('')}?, 0, 0, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        ${cols.map((c) => `${c} = excluded.${c}, `).join('')}${R.reviveSet('session_pm_notes')}, synced = 0, updated_at = excluded.updated_at
    `, [sessionId, ...cols.map((c) => values[c]), R.newUuid(), now, now]);
    const row = await R.get(db, `SELECT * FROM session_pm_notes WHERE session_id = ?`, [sessionId]);
    res.json(parsePmNotesRow(row));
  } catch (error) {
    R.sendError(res, error, 'Save PM notes error');
  }
});

// I&I Session API Endpoints

// Get all I&I documents for a session
app.get('/api/sessions/:sessionId/ii-documents', requireAuth, async (req, res) => {
  const { sessionId } = req.params;
  
  try {
    await require404Session(sessionId);
    const documents = await db.prepare('SELECT * FROM session_ii_documents WHERE session_id = ? AND COALESCE(deleted, 0) = 0 ORDER BY created_at').all([sessionId]);
    res.json(documents);
  } catch (error) {
    R.sendError(res, error, 'Get I&I documents error');
  }
});

// Create new I&I document
// I&I write helpers: live document + lock on its session.
async function getWritableIIDocument(documentId, what) {
  const doc = await R.get(db, `SELECT * FROM session_ii_documents WHERE id = ? AND COALESCE(deleted, 0) = 0`, [documentId]);
  if (!doc) throw R.notFound('Document not found');
  await R.assertSessionWritable(db, doc.session_id, what);
  return doc;
}
const II_DOC_FIELDS = ['document_name', 'deltav_system_id', 'location', 'performed_by', 'date_performed'];

app.post('/api/sessions/:sessionId/ii-documents', requireAuth, async (req, res) => {
  const { sessionId } = req.params;
  try {
    const body = req.body || {};
    const documentName = R.requireString(body, 'document_name', 'Document name');
    await R.assertSessionWritable(db, sessionId, 'add an I&I document');
    const documentId = uuidv4();
    const now = R.nowIso();
    await R.run(db, `
      INSERT INTO session_ii_documents (id, session_id, document_name, deltav_system_id, location, performed_by, date_performed,
                                        uuid, synced, deleted, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
    `, [documentId, sessionId, documentName, optText(body.deltav_system_id), optText(body.location), optText(body.performed_by),
      body.date_performed || null, R.newUuid(), now, now]);
    res.json(await R.get(db, 'SELECT * FROM session_ii_documents WHERE id = ?', [documentId]));
  } catch (error) {
    R.sendError(res, error, 'Create I&I document error');
  }
});

// Get I&I document details
app.get('/api/ii-documents/:documentId', requireAuth, async (req, res) => {
  const { documentId } = req.params;
  
  try {
    const document = await db.prepare('SELECT * FROM session_ii_documents WHERE id = ? AND COALESCE(deleted, 0) = 0').get([documentId]);
    if (!document) {
      return res.status(404).json({ error: 'Document not found' });
    }
    res.json(document);
  } catch (error) {
    console.error('Get I&I document error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Save I&I header information for a session
app.post('/api/sessions/:sessionId/ii-header', requireAuth, async (req, res) => {
  const { sessionId } = req.params;
  try {
    const body = req.body || {};
    await R.assertSessionWritable(db, sessionId, 'modify the I&I header');
    // API-11: only the sent fields change
    const { sets, params } = R.buildPartialSet(body, {
      deltav_system_id: optText, ii_location: optText, ii_performed_by: optText, ii_date_performed: true, ii_customer_name: optText,
    });
    if (sets.length) {
      await R.run(db, `UPDATE sessions SET ${sets.join(', ')}, synced = 0, updated_at = ? WHERE id = ?`, [...params, R.nowIso(), sessionId]);
    }
    res.json(await R.get(db, 'SELECT * FROM sessions WHERE id = ?', [sessionId]));
  } catch (error) {
    R.sendError(res, error, 'Save I&I header error');
  }
});

// Get I&I equipment checklist for a document
app.get('/api/ii-documents/:documentId/ii-equipment', requireAuth, async (req, res) => {
  const { documentId } = req.params;
  
  console.log(`🔍 DEBUG: Getting I&I equipment for document ID: ${documentId}`);
  
  try {
    const equipment = await db.prepare('SELECT * FROM session_ii_equipment WHERE document_id = ? AND COALESCE(deleted, 0) = 0').get([documentId]);
    console.log(`✅ DEBUG: Found equipment:`, equipment);
    res.json(equipment || {});
  } catch (error) {
    console.error('❌ DEBUG: Get I&I equipment error:', error);
    console.error('❌ DEBUG: This likely means the document_id column does not exist in session_ii_equipment table');
    res.status(500).json({ error: 'Database error' });
  }
});

// Save I&I equipment checklist for a document
app.post('/api/ii-documents/:documentId/ii-equipment', requireAuth, async (req, res) => {
  const { documentId } = req.params;
  try {
    const body = req.body || {};
    const doc = await getWritableIIDocument(documentId, 'modify I&I equipment');
    const values = {};
    for (const f of ['clamp_on_rms_ammeter', 'digit_dvm', 'fluke_1630_earth_ground', 'fluke_mt8200_micromapper']) {
      if (R.has(body, f)) values[f] = body[f] ? 1 : 0;
    }
    if (R.has(body, 'notes')) values.notes = body.notes === null ? null : String(body.notes);
    const cols = Object.keys(values);
    const now = R.nowIso();
    // API-13: upsert on UNIQUE(document_id), keeps id/uuid
    await R.run(db, `
      INSERT INTO session_ii_equipment (session_id, document_id, ${cols.map((c) => `${c}, `).join('')}uuid, synced, deleted, created_at, updated_at)
      VALUES (?, ?, ${cols.map(() => '?, ').join('')}?, 0, 0, ?, ?)
      ON CONFLICT(document_id) DO UPDATE SET
        ${cols.map((c) => `${c} = excluded.${c}, `).join('')}session_id = excluded.session_id, ${R.reviveSet('session_ii_equipment')}, synced = 0, updated_at = excluded.updated_at
    `, [doc.session_id, documentId, ...cols.map((c) => values[c]), R.newUuid(), now, now]);
    res.json(await R.get(db, `SELECT * FROM session_ii_equipment WHERE document_id = ?`, [documentId]));
  } catch (error) {
    R.sendError(res, error, 'Save I&I equipment error');
  }
});

// Get I&I checklist items for a document
app.get('/api/ii-documents/:documentId/ii-checklist', requireAuth, async (req, res) => {
  const { documentId } = req.params;
  
  console.log(`🔍 DEBUG: Getting I&I checklist for document ID: ${documentId}`);
  
  try {
    const items = await db.prepare('SELECT * FROM session_ii_checklist WHERE document_id = ? AND COALESCE(deleted, 0) = 0 ORDER BY section_name, item_name').all([documentId]);
    console.log(`✅ DEBUG: Found ${items.length} checklist items`);
    res.json(items);
  } catch (error) {
    console.error('❌ DEBUG: Get I&I checklist error:', error);
    console.error('❌ DEBUG: This likely means the document_id column does not exist in session_ii_checklist table');
    res.status(500).json({ error: 'Database error' });
  }
});

// Save I&I checklist item for a document
// Upsert one checklist item (document_id, section_name, item_name). The table has no
// UNIQUE index on those columns, so UPDATE-then-INSERT runs inside one transaction.
app.post('/api/ii-documents/:documentId/ii-checklist', requireAuth, async (req, res) => {
  const { documentId } = req.params;
  try {
    const body = req.body || {};
    const sectionName = R.requireString(body, 'section_name', 'section_name');
    const itemName = R.requireString(body, 'item_name', 'item_name');
    const fields = ['answer', 'comments', 'performed_by', 'date_completed', 'enclosure_location', 'breaker_location', 'recorded_value',
      'measurement_ohms', 'measurement_ac_ma', 'measurement_dc_ma', 'measurement_voltage', 'measurement_frequency'];
    const values = {};
    for (const f of fields) if (R.has(body, f)) values[f] = body[f] === null ? null : String(body[f]);
    const cols = Object.keys(values);
    const itemId = await R.withTransaction(db, async () => {
      const doc = await getWritableIIDocument(documentId, 'modify the I&I checklist');
      const now = R.nowIso();
      const existing = await R.get(db, `
        SELECT id FROM session_ii_checklist
        WHERE document_id = ? AND section_name = ? AND item_name = ? AND COALESCE(deleted, 0) = 0
        ORDER BY id LIMIT 1
      `, [documentId, sectionName, itemName]);
      if (existing) {
        if (cols.length) {
          await R.run(db, `UPDATE session_ii_checklist SET ${cols.map((c) => `${c} = ?`).join(', ')}, synced = 0, updated_at = ? WHERE id = ?`,
            [...cols.map((c) => values[c]), now, existing.id]);
        }
        return existing.id;
      }
      const r = await R.run(db, `
        INSERT INTO session_ii_checklist (session_id, document_id, section_name, item_name, ${cols.map((c) => `${c}, `).join('')}uuid, synced, deleted, created_at, updated_at)
        VALUES (?, ?, ?, ?, ${cols.map(() => '?, ').join('')}?, 0, 0, ?, ?)
      `, [doc.session_id, documentId, sectionName, itemName, ...cols.map((c) => values[c]), R.newUuid(), now, now]);
      return r.lastID;
    });
    res.json(await R.get(db, 'SELECT * FROM session_ii_checklist WHERE id = ?', [itemId]));
  } catch (error) {
    R.sendError(res, error, 'Save I&I checklist item error');
  }
});

// Get I&I equipment used for a document
app.get('/api/ii-documents/:documentId/ii-equipment-used', requireAuth, async (req, res) => {
  const { documentId } = req.params;
  
  try {
    const equipment = await db.prepare('SELECT * FROM session_ii_equipment_used WHERE document_id = ? AND COALESCE(deleted, 0) = 0 ORDER BY manufacturer, type').all([documentId]);
    res.json(equipment);
  } catch (error) {
    console.error('Get I&I equipment used error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Save I&I equipment used for a document
app.post('/api/ii-documents/:documentId/ii-equipment-used', requireAuth, async (req, res) => {
  const { documentId } = req.params;
  try {
    const body = req.body || {};
    const doc = await getWritableIIDocument(documentId, 'modify I&I equipment');
    const now = R.nowIso();
    await R.run(db, `
      INSERT INTO session_ii_equipment_used (session_id, document_id, manufacturer, type, serial_number, recalibration_date, used_in_section,
                                             uuid, synced, deleted, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
    `, [doc.session_id, documentId, optText(body.manufacturer), optText(body.type), optText(body.serial_number),
      body.recalibration_date || null, optText(body.used_in_section), R.newUuid(), now, now]);
    res.json(await R.all(db, `SELECT * FROM session_ii_equipment_used WHERE document_id = ? AND COALESCE(deleted, 0) = 0 ORDER BY manufacturer, type`, [documentId]));
  } catch (error) {
    R.sendError(res, error, 'Save I&I equipment used error');
  }
});

// Delete I&I equipment used item
app.delete('/api/ii-equipment-used/:itemId', requireAuth, async (req, res) => {
  const { itemId } = req.params;
  try {
    const item = await R.get(db, `SELECT id, document_id FROM session_ii_equipment_used WHERE id = ? AND COALESCE(deleted, 0) = 0`, [itemId]);
    if (!item) return res.status(404).json({ error: 'Equipment item not found' });
    await getWritableIIDocument(item.document_id, 'modify I&I equipment');
    await softDeleteCascade(db, 'session_ii_equipment_used', item.id);
    res.json({ success: true });
  } catch (error) {
    R.sendError(res, error, 'Delete I&I equipment used error');
  }
});

// Update I&I document
app.put('/api/ii-documents/:documentId', requireAuth, async (req, res) => {
  const { documentId } = req.params;
  try {
    const body = req.body || {};
    await getWritableIIDocument(documentId, 'modify an I&I document');
    if (R.has(body, 'document_name')) R.requireString(body, 'document_name', 'Document name');
    // API-11: only the sent fields change
    const fields = {};
    for (const f of II_DOC_FIELDS) fields[f] = f === 'date_performed' ? (v) => v || null : optText;
    const { sets, params } = R.buildPartialSet(body, fields);
    if (sets.length) {
      await R.run(db, `UPDATE session_ii_documents SET ${sets.join(', ')}, synced = 0, updated_at = ? WHERE id = ?`, [...params, R.nowIso(), documentId]);
    }
    res.json(await R.get(db, 'SELECT * FROM session_ii_documents WHERE id = ?', [documentId]));
  } catch (error) {
    R.sendError(res, error, 'Update I&I document error');
  }
});

// Delete I&I document
app.delete('/api/ii-documents/:documentId', requireAuth, async (req, res) => {
  const { documentId } = req.params;
  try {
    await getWritableIIDocument(documentId, 'delete an I&I document');
    // soft delete of the document and its equipment/checklist/equipment-used rows, atomically
    const result = await softDeleteCascade(db, 'session_ii_documents', documentId);
    if (!result.deleted.session_ii_documents) return res.status(404).json({ error: 'Document not found' });
    res.json({ success: true, deleted: result.deleted });
  } catch (error) {
    R.sendError(res, error, 'Delete I&I document error');
  }
});

// Export I&I document as PDF
app.post('/api/ii-documents/:documentId/export-pdf', requireAuth, async (req, res) => {
  const { documentId } = req.params;
  try {
    const document = await R.get(db, `SELECT * FROM session_ii_documents WHERE id = ? AND COALESCE(deleted, 0) = 0`, [documentId]);
    if (!document) return res.status(404).json({ error: 'Document not found' });
    const session = await R.get(db, `
      SELECT s.*, c.name as customer_name, c.location as customer_location
      FROM sessions s
      LEFT JOIN customers c ON s.customer_id = c.id
      WHERE s.id = ? AND COALESCE(s.deleted, 0) = 0
    `, [document.session_id]);
    if (!session) return res.status(404).json({ error: 'Session not found' });
    const checklistItems = await R.all(db, `SELECT * FROM session_ii_checklist WHERE document_id = ? AND COALESCE(deleted, 0) = 0 ORDER BY section_name, item_name`, [documentId]);
    const equipmentUsed = await R.all(db, `SELECT * FROM session_ii_equipment_used WHERE document_id = ? AND COALESCE(deleted, 0) = 0 ORDER BY manufacturer, type`, [documentId]);

    const pdfContent = generateIIPDF(R.escapeDeep(document), R.escapeDeep(session), R.escapeDeep(checklistItems), R.escapeDeep(equipmentUsed));
    const pdfBuffer = await pdfRenderer.render(pdfContent, { format: 'A4', printBackground: true, margin: PDF_MARGINS }, { timeout: 90000 });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="II-Document-${R.fileSafe(document.document_name, '_')}.pdf"`);
    res.send(pdfBuffer);
  } catch (error) {
    if (error instanceof R.HttpError) return R.sendError(res, error);
    console.error('Export I&I PDF error:', error);
    res.status(500).json({ error: 'PDF generation failed' });
  }
});

// Export all I&I documents in a session as combined PDF
app.post('/api/sessions/:sessionId/export-all-ii-pdfs', requireAuth, async (req, res) => {
  const { sessionId } = req.params;
  try {
    const session = await R.get(db, `
      SELECT s.*, c.name as customer_name, c.location as customer_location
      FROM sessions s
      LEFT JOIN customers c ON s.customer_id = c.id
      WHERE s.id = ? AND s.session_type = 'ii' AND COALESCE(s.deleted, 0) = 0
    `, [sessionId]);
    if (!session) return res.status(404).json({ error: 'I&I session not found' });

    const documents = await R.all(db, `SELECT * FROM session_ii_documents WHERE session_id = ? AND COALESCE(deleted, 0) = 0 ORDER BY document_name`, [sessionId]);
    if (documents.length === 0) return res.status(404).json({ error: 'No documents found in this I&I session' });

    // generateCombinedIIPDF escapes the checklist/equipment rows it loads itself
    const pdfContent = await generateCombinedIIPDF(R.escapeDeep(session), R.escapeDeep(documents));
    const pdfBuffer = await pdfRenderer.render(pdfContent, { format: 'A4', printBackground: true, margin: PDF_MARGINS }, { timeout: 120000 });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="ECI_II_Report_${R.fileSafe(session.session_name, '_')}.pdf"`);
    res.send(pdfBuffer);
  } catch (error) {
    if (error instanceof R.HttpError) return R.sendError(res, error);
    console.error('Export combined I&I PDF error:', error);
    res.status(500).json({ error: 'Combined PDF generation failed' });
  }
});

// Node Management API Endpoints

// Get all nodes for a customer
app.get('/api/customers/:customerId/nodes', requireAuth, async (req, res) => {
  const customerId = req.params.customerId;
  const sessionId = req.query.sessionId;
  try {
    await require404Customer(customerId);
    // Completed session: the nodes as they were at completion (snapshot)
    if (sessionId) {
      const session = await R.getLiveSession(db, sessionId);
      if (session && session.status === 'completed') {
        const snapshots = await R.all(db, `
          SELECT
            sns.original_node_id as id, sns.node_name, sns.node_type, sns.model, sns.description,
            sns.serial, sns.firmware, sns.version, sns.status, sns.redundant, sns.os_name,
            sns.os_service_pack, sns.bios_version, sns.oem_type_description,
            sns.assigned_cabinet_name
          FROM session_node_snapshots sns
          WHERE sns.session_id = ? AND COALESCE(sns.deleted, 0) = 0
          ORDER BY sns.node_type, sns.node_name
        `, [sessionId]);
        return res.json(snapshots);
      }
    }
    const nodes = await R.all(db, `
      SELECT n.*, c.cabinet_name as assigned_cabinet_name
      FROM nodes n
      LEFT JOIN cabinets c ON n.assigned_cabinet_id = c.id AND COALESCE(c.deleted, 0) = 0
      WHERE n.customer_id = ? AND COALESCE(n.deleted, 0) = 0
      ORDER BY n.node_type, n.node_name
    `, [customerId]);
    res.json(nodes);
  } catch (error) {
    R.sendError(res, error, 'Get nodes error');
  }
});

// Get controller usage information for a customer
app.get('/api/customers/:customerId/controller-usage', requireAuth, async (req, res) => {
  try {
    await require404Customer(req.params.customerId);
    const controllerUsage = await R.all(db, `
      SELECT n.id, n.node_name, n.node_type, n.model, n.serial,
             c.id AS assigned_cabinet_id, n.assigned_at, c.cabinet_name, s.session_name, s.id as session_id
      FROM nodes n
      LEFT JOIN cabinets c ON n.assigned_cabinet_id = c.id AND COALESCE(c.deleted, 0) = 0
      LEFT JOIN sessions s ON c.pm_session_id = s.id AND COALESCE(s.deleted, 0) = 0
      WHERE n.customer_id = ? AND COALESCE(n.deleted, 0) = 0
        AND n.node_type IN ('Controller', 'CIOC', 'SZ Controller', 'Charms Smart Logic Solver', 'DeltaV EIOC')
        AND n.node_name NOT LIKE '%-partner'
      ORDER BY c.id IS NULL, n.node_type, n.node_name
    `, [req.params.customerId]);
    res.json(controllerUsage);
  } catch (error) {
    R.sendError(res, error, 'Get controller usage error');
  }
});

// Get available controllers for a customer with usage status
// Controllers with their usage status. Assignments to deleted cabinets (or cabinets
// of deleted sessions) count as free.
app.get('/api/customers/:customerId/available-controllers', requireAuth, async (req, res) => {
  const customerId = req.params.customerId;
  const sessionId = req.query.sessionId || null;
  try {
    await require404Customer(customerId);
    const controllers = await R.all(db, `
      SELECT n.*,
        CASE WHEN c.id IS NOT NULL AND c.pm_session_id = ? THEN 'used_in_session'
             WHEN c.id IS NOT NULL THEN 'used_elsewhere'
             ELSE 'available' END AS usage_status,
        c.cabinet_name, s.session_name
      FROM nodes n
      LEFT JOIN cabinets c ON n.assigned_cabinet_id = c.id AND COALESCE(c.deleted, 0) = 0
        AND EXISTS (SELECT 1 FROM sessions s2 WHERE s2.id = c.pm_session_id AND COALESCE(s2.deleted, 0) = 0)
      LEFT JOIN sessions s ON c.pm_session_id = s.id
      WHERE n.customer_id = ? AND COALESCE(n.deleted, 0) = 0
        AND n.node_type IN ('Controller', 'CIOC', 'SZ Controller', 'Charms Smart Logic Solver', 'DeltaV EIOC', 'SIS')
        AND n.node_name NOT LIKE '%-partner'
      ORDER BY CASE WHEN c.id IS NOT NULL AND c.pm_session_id = ? THEN 1 WHEN c.id IS NOT NULL THEN 2 ELSE 0 END,
               n.node_type, n.node_name
    `, [sessionId, customerId, sessionId]);
    res.json(controllers);
  } catch (error) {
    R.sendError(res, error, 'Get available controllers error');
  }
});

// Bulk import nodes from CSV
// Redundancy flag from an import row. API-16 / UI-15: canonical `redundant`
// (stored as text, e.g. 'Yes'/'No'); `is_redundant` (boolean) is accepted too.
function importRedundant(node) {
  const v = node.redundant !== undefined && node.redundant !== null && node.redundant !== '' ? node.redundant : node.is_redundant;
  if (v === undefined || v === null || v === '') return null;
  if (typeof v === 'boolean' || typeof v === 'number') return v ? 'Yes' : 'No';
  const s = String(v).trim();
  if (/^(yes|y|true|1)$/i.test(s)) return 'Yes';
  if (/^(no|n|false|0)$/i.test(s)) return 'No';
  return s;
}

// Soft-deletes the session data of deleted nodes in sessions that are NOT completed
// (completed sessions keep their history) and frees their cabinet assignments.
// Must run inside R.withTransaction. `tag` is the soft-delete root (deleted_by).
async function cleanupDeletedNodes(nodeIdsSql, params, tag) {
  for (const table of ['session_node_maintenance', 'session_node_tracker']) {
    await R.markDeleted(db, table, `node_id IN (${nodeIdsSql})
        AND session_id IN (SELECT id FROM sessions WHERE COALESCE(status, '') != 'completed')`, params, tag);
  }
  await R.run(db, `UPDATE nodes SET assigned_cabinet_id = NULL, assigned_at = NULL WHERE id IN (${nodeIdsSql}) AND assigned_cabinet_id IS NOT NULL`, params);
}

// CSV node import. merge (default): insert new, update existing by node_name.
// replace: nodes missing from the file are soft-deleted (ids of kept nodes stay the same).
// API-13: one transaction, ON CONFLICT upserts, so concurrent imports cannot collide.
app.post('/api/customers/:customerId/nodes/import', requireAuth, async (req, res) => {
  const customerId = parseInt(req.params.customerId, 10);
  const { nodes, replace = false, merge = true } = req.body || {};
  if (!Array.isArray(nodes) || nodes.length === 0) return res.status(400).json({ error: 'No nodes provided' });
  const errors = [];
  nodes.forEach((n, i) => {
    if (!n || typeof n !== 'object') errors.push(`row ${i + 1}: not an object`);
    else if (!R.isNonEmptyString(n.node_name)) errors.push(`row ${i + 1}: node_name is required`);
    else if (!R.isNonEmptyString(n.node_type)) errors.push(`${n.node_name}: node_type is required`);
  });
  if (errors.length) return res.status(400).json({ success: false, error: 'Invalid node rows, nothing imported', errors });
  try {
    if (!(await getLiveCustomer(customerId))) return res.status(404).json({ error: 'Customer not found' });
    await ensureCsvHistoryTable();
    const counts = await R.withTransaction(db, async () => {
      const now = R.nowIso();
      const existing = new Map((await R.all(db, `SELECT node_name, COALESCE(deleted, 0) AS deleted FROM nodes WHERE customer_id = ?`, [customerId]))
        .map((r) => [r.node_name, r.deleted]));
      let imported = 0;
      let updated = 0;
      let skipped = 0;
      const seen = new Set();
      for (const node of nodes) {
        const name = node.node_name.trim();
        const wasLive = existing.has(name) && existing.get(name) === 0;
        if (!merge && !replace && wasLive) { skipped++; continue; }
        const vals = [node.node_type.trim(), optText(node.model), optText(node.description), optText(node.serial), optText(node.firmware),
          optText(node.version), optText(node.status), importRedundant(node), optText(node.os_name), optText(node.os_service_pack),
          optText(node.bios_version), optText(node.oem_type_description)];
        await R.run(db, `
          INSERT INTO nodes (customer_id, node_name, node_type, model, description, serial, firmware, version, status, redundant,
                             os_name, os_service_pack, bios_version, oem_type_description, uuid, synced, deleted, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
          ON CONFLICT(customer_id, node_name) DO UPDATE SET
            node_type = excluded.node_type, model = excluded.model, description = excluded.description, serial = excluded.serial,
            firmware = excluded.firmware, version = excluded.version, status = excluded.status, redundant = excluded.redundant,
            os_name = excluded.os_name, os_service_pack = excluded.os_service_pack, bios_version = excluded.bios_version,
            oem_type_description = excluded.oem_type_description, ${R.reviveSet('nodes')}, synced = 0, updated_at = excluded.updated_at
        `, [customerId, name, ...vals, R.newUuid(), now, now]);
        if (seen.has(name)) continue;
        seen.add(name);
        if (wasLive) updated++; else imported++;
      }
      let removed = 0;
      if (replace) {
        // nodes that are not in the file: soft-deleted after the upserts (kept nodes are never
        // marked deleted, not even for a moment, so their sync state stays a plain update)
        const tag = `nodes-import:${customerId}:${now}`;
        const names = [...seen];
        const notInFile = `customer_id = ? AND node_name NOT IN (SELECT value FROM json_each(?))`;
        const gone = `SELECT id FROM nodes WHERE ${notInFile} AND COALESCE(deleted, 0) = 0`;
        await cleanupDeletedNodes(gone, [customerId, JSON.stringify(names)], tag);
        removed = await R.markDeleted(db, 'nodes', notInFile, [customerId, JSON.stringify(names)], tag);
      }
      await recordCsvImport(customerId, req.body.filename, seen.size, { imported, updated, removed, replace: !!replace, userId: req.session && req.session.userId });
      return { imported, updated, skipped, removed };
    });
    res.json({ success: true, ...counts, total: nodes.length, replaced: !!replace, merged: !!merge, errors: null });
  } catch (error) {
    R.sendError(res, error, 'Import nodes error');
  }
});

// UI-25 / DEAD-13: CSV import history for the React "CSV History" page.
// One row per node import, in a LOCAL table (not synced: it is a log of what was
// imported on this tablet). Created here, idempotently, because only these routes use it.
let csvHistoryTablePromise = null;
function ensureCsvHistoryTable() {
  if (!csvHistoryTablePromise) {
    csvHistoryTablePromise = R.run(db, `
      CREATE TABLE IF NOT EXISTS csv_import_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL,
        filename TEXT,
        node_count INTEGER NOT NULL DEFAULT 0,
        imported_count INTEGER NOT NULL DEFAULT 0,
        updated_count INTEGER NOT NULL DEFAULT 0,
        removed_count INTEGER NOT NULL DEFAULT 0,
        replace_mode INTEGER NOT NULL DEFAULT 0,
        user_id INTEGER,
        imported_at TEXT NOT NULL
      )`).then(() => R.run(db, 'CREATE INDEX IF NOT EXISTS idx_csv_import_history_at ON csv_import_history(imported_at)'))
      .catch((err) => { csvHistoryTablePromise = null; throw err; });
  }
  return csvHistoryTablePromise;
}

// Called inside the import transaction (the CREATE is DDL, so it runs before it, in
// the import route).
async function recordCsvImport(customerId, filename, nodeCount, { imported, updated, removed, replace, userId }) {
  const name = typeof filename === 'string' && filename.trim() ? filename.trim().slice(0, 255) : null;
  await R.run(db, `
    INSERT INTO csv_import_history (customer_id, filename, node_count, imported_count, updated_count, removed_count, replace_mode, user_id, imported_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `, [customerId, name, nodeCount, imported, updated, removed, replace ? 1 : 0, userId || null, R.nowIso()]);
}

app.get('/api/csv-history', requireAuth, async (req, res) => {
  try {
    await ensureCsvHistoryTable();
    const rows = await R.all(db, `
      SELECT h.id, h.customer_id, c.name AS customer_name, h.filename, h.node_count, h.imported_count,
             h.updated_count, h.removed_count, h.replace_mode, h.imported_at
      FROM csv_import_history h
      JOIN customers c ON c.id = h.customer_id AND COALESCE(c.deleted, 0) = 0
      ORDER BY h.imported_at DESC, h.id DESC
      LIMIT 500
    `);
    res.json(rows);
  } catch (error) {
    R.sendError(res, error, 'Get CSV history error');
  }
});

// Delete all nodes for a customer
app.delete('/api/customers/:customerId/nodes', requireAuth, async (req, res) => {
  const customerId = parseInt(req.params.customerId, 10);
  try {
    if (!(await getLiveCustomer(customerId))) return res.status(404).json({ error: 'Customer not found' });
    // soft delete in one transaction; completed sessions keep their maintenance history
    const deleted = await R.withTransaction(db, async () => {
      const tag = `nodes-delete-all:${customerId}:${R.nowIso()}`;
      await cleanupDeletedNodes(`SELECT id FROM nodes WHERE customer_id = ? AND COALESCE(deleted, 0) = 0`, [customerId], tag);
      return R.markDeleted(db, 'nodes', 'customer_id = ?', [customerId], tag);
    });
    res.json({ success: true, deleted, message: `Successfully deleted ${deleted} nodes` });
  } catch (error) {
    R.sendError(res, error, 'Delete all nodes error');
  }
});

// Assign controller to cabinet
function getLiveNode(nodeId) {
  return R.get(db, `SELECT * FROM nodes WHERE id = ? AND COALESCE(deleted, 0) = 0`, [nodeId]);
}

app.post('/api/nodes/:nodeId/assign', requireAuth, async (req, res) => {
  const nodeId = req.params.nodeId;
  try {
    const { cabinet_id } = req.body || {};
    if (!R.isNonEmptyString(cabinet_id)) return res.status(400).json({ error: 'cabinet_id is required' });
    const node = await getLiveNode(nodeId);
    if (!node) return res.status(404).json({ error: 'Node not found' });
    const cab = await getLiveCabinet(cabinet_id);
    if (!cab) return res.status(404).json({ error: 'Cabinet not found' });
    if (String(cab.session_customer_id) !== String(node.customer_id)) {
      return res.status(400).json({ error: 'Node and cabinet belong to different customers' });
    }
    if (cab.session_status === 'completed') throw R.sessionLockedError('assign controllers');
    const now = R.nowIso();
    await R.run(db, `UPDATE nodes SET assigned_cabinet_id = ?, assigned_at = ?, synced = 0, updated_at = ? WHERE id = ?`, [cabinet_id, now, now, node.id]);
    res.json({ success: true });
  } catch (error) {
    R.sendError(res, error, 'Assign node error');
  }
});

// Unassign controllers from a specific cabinet
// NOTE (DEAD-06): no caller in the React or legacy UI; kept for compatibility.
app.post('/api/cabinets/:cabinetId/unassign-controllers', requireAuth, async (req, res) => {
  const cabinetId = req.params.cabinetId;
  try {
    const cab = await getLiveCabinet(cabinetId);
    if (!cab) return res.status(404).json({ error: 'Cabinet not found' });
    if (cab.session_status === 'completed') throw R.sessionLockedError('unassign controllers');
    const result = await R.run(db, `
      UPDATE nodes SET assigned_cabinet_id = NULL, assigned_at = NULL, synced = 0, updated_at = ?
      WHERE assigned_cabinet_id = ?
    `, [R.nowIso(), cabinetId]);
    res.json({ success: true, message: `Unassigned ${result.changes} controllers from cabinet` });
  } catch (error) {
    R.sendError(res, error, 'Unassign cabinet controllers error');
  }
});

// Unassign controller from cabinet
app.post('/api/nodes/:nodeId/unassign', requireAuth, async (req, res) => {
  const nodeId = req.params.nodeId;
  try {
    const node = await getLiveNode(nodeId);
    if (!node) return res.status(404).json({ error: 'Node not found' });
    if (node.assigned_cabinet_id) {
      const cab = await getLiveCabinet(node.assigned_cabinet_id);
      if (cab && cab.session_status === 'completed') throw R.sessionLockedError('unassign a controller');
    }
    await R.run(db, `UPDATE nodes SET assigned_cabinet_id = NULL, assigned_at = NULL, synced = 0, updated_at = ? WHERE id = ?`, [R.nowIso(), node.id]);
    res.json({ success: true });
  } catch (error) {
    R.sendError(res, error, 'Unassign node error');
  }
});

// Update node type
app.put('/api/nodes/:nodeId', requireAuth, async (req, res) => {
  const nodeId = req.params.nodeId;
  try {
    const nodeType = R.requireString(req.body || {}, 'node_type', 'Node type');
    const node = await getLiveNode(nodeId);
    if (!node) return res.status(404).json({ error: 'Node not found' });
    await R.run(db, `UPDATE nodes SET node_type = ?, synced = 0, updated_at = ? WHERE id = ?`, [nodeType, R.nowIso(), node.id]);
    res.json({ success: true });
  } catch (error) {
    R.sendError(res, error, 'Update node error');
  }
});

// Delete node
app.delete('/api/nodes/:nodeId', requireAuth, async (req, res) => {
  const nodeId = parseInt(req.params.nodeId, 10);
  try {
    // API-08: soft delete in one transaction; its maintenance/tracker rows in sessions
    // that are not completed go too, completed sessions keep their history.
    // Deliberately NOT softDeleteCascade(db, 'nodes', ...): Team A's CASCADE map also
    // deletes the maintenance rows of completed sessions (finished reports).
    await R.withTransaction(db, async () => {
      const node = await getLiveNode(nodeId);
      if (!node) throw R.notFound('Node not found');
      await R.markDeleted(db, 'nodes', 'id = ?', [nodeId], node.uuid || `nodes:${nodeId}`);
      await cleanupDeletedNodes('?', [nodeId], node.uuid || `nodes:${nodeId}`);
    });
    res.json({ success: true });
  } catch (error) {
    R.sendError(res, error, 'Delete node error');
  }
});

// Session Node Maintenance API Endpoints

// Get node maintenance data for a session
app.get('/api/sessions/:sessionId/node-maintenance', requireAuth, async (req, res) => {
  try {
    await require404Session(req.params.sessionId);
    const maintenanceData = await R.all(db, `
      SELECT node_id, dv_checked, os_checked, macafee_checked,
             free_time, redundancy_checked, cold_restart_checked, no_errors_checked,
             hdd_replaced, performance_type, performance_value, hf_updated, firmware_updated_checked, completed
      FROM session_node_maintenance
      WHERE session_id = ? AND COALESCE(deleted, 0) = 0
    `, [req.params.sessionId]);
    const result = {};
    for (const item of maintenanceData) {
      result[item.node_id] = {
        dv_checked: Boolean(item.dv_checked),
        os_checked: Boolean(item.os_checked),
        macafee_checked: Boolean(item.macafee_checked),
        free_time: item.free_time || '',
        redundancy_checked: Boolean(item.redundancy_checked),
        cold_restart_checked: Boolean(item.cold_restart_checked),
        no_errors_checked: Boolean(item.no_errors_checked),
        hdd_replaced: Boolean(item.hdd_replaced),
        performance_type: item.performance_type || 'free_time',
        performance_value: item.performance_value || null,
        hf_updated: Boolean(item.hf_updated),
        firmware_updated_checked: Boolean(item.firmware_updated_checked),
        completed: Boolean(item.completed),
      };
    }
    res.json(result);
  } catch (error) {
    R.sendError(res, error, 'Get node maintenance error');
  }
});

// Save node maintenance data for a session
// Save node maintenance. API-14: INSERT ... ON CONFLICT DO UPDATE keeps row id and
// uuid (the old REPLACE-based save re-created the rows); unchanged rows are not touched, so
// they are not re-marked for sync. Unknown node ids -> 400 (nothing saved);
// nodes of this customer that were deleted meanwhile are skipped.
const MAINT_BOOL_FIELDS = ['dv_checked', 'os_checked', 'macafee_checked', 'redundancy_checked', 'cold_restart_checked',
  'no_errors_checked', 'hdd_replaced', 'hf_updated', 'firmware_updated_checked', 'completed'];
app.post('/api/sessions/:sessionId/node-maintenance', requireAuth, async (req, res) => {
  const sessionId = req.params.sessionId;
  const maintenanceData = req.body;
  try {
    if (!maintenanceData || typeof maintenanceData !== 'object' || Array.isArray(maintenanceData)) {
      return res.status(400).json({ error: 'Body must be an object keyed by node id' });
    }
    const entries = Object.entries(maintenanceData).map(([k, v]) => [parseInt(k, 10), v || {}]);
    const badKeys = Object.keys(maintenanceData).filter((k) => !Number.isInteger(parseInt(k, 10)));
    if (badKeys.length) return res.status(400).json({ error: 'Invalid node ids', invalidNodeIds: badKeys });

    const result = await R.withTransaction(db, async () => {
      const session = await R.assertSessionWritable(db, sessionId, 'modify node maintenance data');
      const ids = entries.map(([id]) => id);
      const known = new Map();
      for (let i = 0; i < ids.length; i += 500) {
        const chunk = ids.slice(i, i + 500);
        if (!chunk.length) continue;
        const rows = await R.all(db, `SELECT id, COALESCE(deleted, 0) AS deleted FROM nodes WHERE customer_id = ? AND id IN (${chunk.map(() => '?').join(',')})`, [session.customer_id, ...chunk]);
        for (const r of rows) known.set(r.id, r.deleted);
      }
      const unknown = ids.filter((id) => !known.has(id));
      if (unknown.length) throw R.badRequest('Unknown node ids for this session\'s customer', { invalidNodeIds: unknown });

      const now = R.nowIso();
      const cols = [...MAINT_BOOL_FIELDS, 'free_time', 'performance_type', 'performance_value'];
      let saved = 0;
      const skipped = [];
      for (const [nodeId, m] of entries) {
        if (known.get(nodeId)) { skipped.push(nodeId); continue; }
        const vals = [
          ...MAINT_BOOL_FIELDS.map((f) => (m[f] ? 1 : 0)),
          m.free_time || null,
          m.performance_type || 'free_time',
          m.performance_value === undefined || m.performance_value === '' ? null : m.performance_value,
        ];
        await R.run(db, `
          INSERT INTO session_node_maintenance (session_id, node_id, ${cols.join(', ')}, uuid, synced, deleted, created_at, updated_at)
          VALUES (?, ?, ${cols.map(() => '?').join(', ')}, ?, 0, 0, ?, ?)
          ON CONFLICT(session_id, node_id) DO UPDATE SET
            ${cols.map((c) => `${c} = excluded.${c}`).join(', ')}, ${R.reviveSet('session_node_maintenance')}, synced = 0, updated_at = excluded.updated_at
          WHERE ${cols.map((c) => `session_node_maintenance.${c} IS NOT excluded.${c}`).join(' OR ')}
             OR COALESCE(session_node_maintenance.deleted, 0) != 0
        `, [sessionId, nodeId, ...vals, R.newUuid(), now, now]);
        saved++;
      }
      return { saved, skipped };
    });
    res.json({
      success: true,
      message: `Maintenance data saved for ${result.saved} nodes`,
      skippedDeletedNodes: result.skipped.length ? result.skipped : undefined,
    });
  } catch (error) {
    R.sendError(res, error, 'Save node maintenance error');
  }
});

// Clear all node maintenance data for a session
app.delete('/api/sessions/:sessionId/node-maintenance', requireAuth, async (req, res) => {
  const sessionId = req.params.sessionId;
  try {
    const changes = await R.withTransaction(db, async () => {
      await R.assertSessionWritable(db, sessionId, 'clear node maintenance data');
      // soft delete (sync tombstones), one statement
      return R.markDeleted(db, 'session_node_maintenance', 'session_id = ?', [sessionId], `maintenance-clear:${sessionId}:${R.nowIso()}`);
    });
    res.json({ success: true, message: `Cleared maintenance data for ${changes} nodes` });
  } catch (error) {
    R.sendError(res, error, 'Clear node maintenance error');
  }
});

// Error handling middleware (registered last, in startServer, after the sync routes and catch-all)
// SEC-15: clients get a generic message; details go to the log only.
function errorHandler(err, req, res, next) { // eslint-disable-line no-unused-vars
  const status = Number(err && (err.status || err.statusCode));
  if (status >= 400 && status < 500) {
    // e.g. body-parser: malformed JSON (400), payload too large (413) (API-24)
    if (!res.headersSent) {
      res.status(status).json({ error: err.type === 'entity.parse.failed' ? 'Malformed JSON body' : (err.expose && err.message) || 'Bad request' });
    }
    return;
  }
  logError(`Request failed: ${req.method} ${req.path}`, err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'Internal server error' });
}

// Open the browser on the tablet (SEC-17: no shell string interpolation)
function openBrowser(url) {
  const { spawn } = require('child_process');
  let child;
  if (process.platform === 'win32') {
    child = spawn('cmd', ['/c', 'start', '""', url], { detached: true, stdio: 'ignore', windowsVerbatimArguments: true });
  } else if (process.platform === 'darwin') {
    child = spawn('open', [url], { detached: true, stdio: 'ignore' });
  } else {
    child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
  }
  child.on('error', () => console.log('⚠️  Could not auto-open browser, please open manually'));
  child.unref();
}

function failStartup(message, error) {
  logError(message, error);
  console.log('🔴 Server startup failed. Check the error above (also written to logs/error.log).');
  const exit = () => { try { db && db.close(); } catch (e) { /* ignore */ } process.exit(1); };
  if (isPackaged && process.stdin.isTTY) {
    // Keep the console window open so the technician can read the error.
    console.log('📋 Press any key to exit...');
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on('data', exit);
  } else {
    exit();
  }
}

// Start server function
async function startServer() {
  console.log('🔧 Initializing database...');
  console.log('🔧 Opening SQLite DB at:', dbPath);

  if (!haveInstanceLock) {
    return failStartup('Cabinet PM is already running on this computer', new Error(`instance lock held: ${lockFile}`));
  }

  try {
    await dbReady;
    await initializeDatabase();
    console.log('✅ Database is ready');
  } catch (error) {
    return failStartup('Failed to initialize database', error);
  }

  // Every /api/sync/* request needs a logged-in user, whatever the sync module registers.
  app.use('/api/sync', requireAuth);

  // Add Enhanced Merge Replication endpoints BEFORE starting server
  console.log('🔧 Loading Enhanced Merge Replication endpoints...');
  try {
    const setupEnhancedMergeSyncEndpoints = require('./backend/services/enhanced-merge-sync-endpoints');
    setupEnhancedMergeSyncEndpoints(app, db, mongoConnectionString, { requireAuth, dataDir });
    console.log('✅ Enhanced Merge Replication endpoints added to app');
  } catch (error) {
    logError('Enhanced Merge Replication endpoints not available', error);
  }

  // Unknown API routes get a JSON 404 instead of the SPA page (API-23)
  app.all('/api/*', (req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  // Catch-all route for React Router (must be last)
  // Serves index.html for all routes that don't match API endpoints
  if (useReactBuild) {
    debugLog('✅ Adding catch-all route for React Router:', reactBuildPath);
    app.get('*', (req, res, next) => {
      debugLog('🎯 Catch-all route hit for:', req.path);
      res.sendFile(reactBuildPath, (err) => {
        if (err && !res.headersSent) next(err);
      });
    });
  } else {
    console.log('⚠️  React build not found, not adding catch-all route');
  }

  app.use(errorHandler);

  // Start listening only after everything is initialized
  httpServer = app.listen(PORT, HOST);
  httpServer.on('error', (error) => {
    const hint = error && error.code === 'EADDRINUSE'
      ? `Port ${PORT} is already in use. Is Cabinet PM already running? Close it or set PORT.`
      : 'Could not start the web server';
    failStartup(hint, error);
  });
  httpServer.on('listening', () => {
    const localUrl = `http://localhost:${PORT}`;
    console.log(`🚀 Cabinet PM Tablet App running on ${HOST || 'all interfaces'}, port ${PORT}`);
    console.log(`📱 Visit ${localUrl} to get started`);
    console.log('💾 Tablet version with SQLite database (sqlite3)');

    // Auto-open browser when running as executable
    if (isPackaged && AUTO_OPEN_BROWSER) {
      console.log('🌐 Auto-opening browser...');
      openBrowser(localUrl);
    }
  });
}

function shutdown(signal) {
  console.log(`\n${signal} received, shutting down...`);
  const done = () => process.exit(0);
  setTimeout(done, 3000).unref();
  const closeDb = () => (db ? db.close((e) => { if (e) console.error("db close:", e.message); done(); }) : done());
  if (httpServer) httpServer.close(closeDb); else closeDb();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

// Start the server
startServer();

module.exports = app;
