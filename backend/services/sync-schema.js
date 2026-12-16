// Sync schema for the tablet SQLite database (Team A, see docs/SYNC.md).
//
// What lives here:
//   - the list of synced tables, their foreign keys, natural keys and the soft-delete CASCADE map
//   - ensureSyncSchema(db): sync columns, indexes and triggers, timestamp/uuid backfills (idempotent)
//   - softDeleteCascade(db, table, id): soft delete a row and all of its descendants in one transaction
//   - backupDatabase(db, dataDir, reason): VACUUM INTO data/backups/<reason>-<ts>.db, keep the last 10
//   - small promise helpers over the sqlite3 callback API (all/get/run), withTransaction, timestamps
//
// `db` is the node sqlite3 Database from server-tablet.js. Only the callback API is used here
// (db.all/db.get/db.run/db.exec); server-tablet.js replaces db.prepare() with a promise shim,
// which is the root cause of SYNC-06, so nothing in the sync code touches db.prepare.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

// ------------------------------------------------------------------------------------------
// Table catalogue
// ------------------------------------------------------------------------------------------
// pk:        'int' (INTEGER AUTOINCREMENT, local only) or 'text' (already a globally unique uuid string;
//            for these tables uuid == id)
// model:     export name in backend/models/mongodb-models.js
// fks:       local column -> parent table. Synced as the parent's uuid, remapped to local ids on pull.
// identity:  ways to recognise "the same record" when the uuids differ (natural keys). Column names refer
//            to the local columns; FK columns are compared in uuid space on the master. '$legacy_id'
//            means: local integer id == master doc legacy_id (the pre-uuid master _id).
// identityPrefersMaster: when a never-synced local row is merged into an existing master record by
//            identity, the master copy wins (users: a fresh tablet's default admin must not overwrite
//            the real admin password on every tablet).
const TABLES = {
  users: { pk: 'int', model: 'User', fks: {}, identity: [['username']], identityPrefersMaster: true },
  customers: { pk: 'int', model: 'Customer', fks: {}, identity: [['$legacy_id', 'name']] },
  sessions: { pk: 'text', model: 'Session', fks: { customer_id: 'customers', user_id: 'users' } },
  cabinet_names: { pk: 'text', model: 'CabinetLocation', fks: { session_id: 'sessions' }, identity: [['session_id', 'location_name']] },
  cabinets: { pk: 'text', model: 'Cabinet', fks: { pm_session_id: 'sessions', location_id: 'cabinet_names' } },
  nodes: { pk: 'int', model: 'Node', fks: { customer_id: 'customers', assigned_cabinet_id: 'cabinets' }, identity: [['customer_id', 'node_name']] },
  session_node_maintenance: { pk: 'int', model: 'SessionNodeMaintenance', fks: { session_id: 'sessions', node_id: 'nodes' }, identity: [['session_id', 'node_id']] },
  session_node_tracker: { pk: 'int', model: 'SessionNodeTracker', fks: { session_id: 'sessions', node_id: 'nodes' }, identity: [['session_id', 'node_id']] },
  session_node_snapshots: { pk: 'int', model: 'SessionNodeSnapshot', fks: { session_id: 'sessions', original_node_id: 'nodes' }, identity: [['session_id', 'original_node_id']] },
  session_diagnostics: { pk: 'int', model: 'SessionDiagnostic', fks: { session_id: 'sessions' } },
  session_pm_notes: { pk: 'int', model: 'SessionPMNotes', fks: { session_id: 'sessions' }, identity: [['session_id']] },
  session_ii_documents: { pk: 'text', model: 'SessionIIDocument', fks: { session_id: 'sessions' } },
  session_ii_equipment: { pk: 'int', model: 'SessionIIEquipment', fks: { document_id: 'session_ii_documents', session_id: 'sessions' }, identity: [['document_id']] },
  session_ii_checklist: { pk: 'int', model: 'SessionIIChecklist', fks: { document_id: 'session_ii_documents', session_id: 'sessions' }, identity: [['document_id', 'section_name', 'item_name']] },
  session_ii_equipment_used: { pk: 'int', model: 'SessionIIEquipmentUsed', fks: { document_id: 'session_ii_documents', session_id: 'sessions' }, identity: [['$legacy_id', 'document_id']] },
};

// Parents before children: push and pull run in this order.
const SYNCED_TABLES = Object.keys(TABLES);

// Ownership: deleting a parent soft-deletes these children (recursively). Plain references such as
// cabinets.location_id, nodes.assigned_cabinet_id and sessions.user_id are NOT ownership.
const CASCADE = {
  customers: [{ table: 'sessions', fk: 'customer_id' }, { table: 'nodes', fk: 'customer_id' }],
  sessions: [
    { table: 'cabinets', fk: 'pm_session_id' },
    { table: 'cabinet_names', fk: 'session_id' },
    { table: 'session_node_maintenance', fk: 'session_id' },
    { table: 'session_node_tracker', fk: 'session_id' },
    { table: 'session_node_snapshots', fk: 'session_id' },
    { table: 'session_diagnostics', fk: 'session_id' },
    { table: 'session_pm_notes', fk: 'session_id' },
    { table: 'session_ii_documents', fk: 'session_id' },
  ],
  session_ii_documents: [
    { table: 'session_ii_equipment', fk: 'document_id' },
    { table: 'session_ii_checklist', fk: 'document_id' },
    { table: 'session_ii_equipment_used', fk: 'document_id' },
  ],
  nodes: [{ table: 'session_node_maintenance', fk: 'node_id' }, { table: 'session_node_tracker', fk: 'node_id' }],
};

// Columns owned by the sync layer on every synced table.
const SYNC_COLUMNS = [
  ['uuid', 'TEXT'],
  ['synced', 'INTEGER DEFAULT 0'],
  ['deleted', 'INTEGER DEFAULT 0'],
  ['updated_at', 'TEXT'],
  ['created_at', 'TEXT'],
  ['rev', 'INTEGER DEFAULT 0'],        // master revision this row is based on (0 = never linked to the master)
  ['local_ver', 'INTEGER DEFAULT 0'],  // bumped by every local write; sync writes bump it too (trigger exemption + compare-and-set)
  ['device_id', 'TEXT'],               // device that last wrote the row
  ['deleted_by', 'TEXT'],              // uuid of the root of the soft-delete cascade that deleted this row
];
const TIMESTAMP_COLUMNS = ['created_at', 'updated_at', 'completed_at', 'assigned_at'];

const ISO_FMT = '%Y-%m-%dT%H:%M:%fZ';
const NOW_SQL = `strftime('${ISO_FMT}','now')`;
const ISO_GLOB = '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z';
const UUID_SQL = "(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || " +
  "substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))";
const PROTOCOL_VERSION = '2';

// ------------------------------------------------------------------------------------------
// sqlite3 callback API -> promises
// ------------------------------------------------------------------------------------------
const all = (db, sql, params = []) => new Promise((resolve, reject) => db.all(sql, params, (e, rows) => (e ? reject(e) : resolve(rows || []))));
const get = (db, sql, params = []) => new Promise((resolve, reject) => db.get(sql, params, (e, row) => (e ? reject(e) : resolve(row))));
const run = (db, sql, params = []) => new Promise((resolve, reject) => db.run(sql, params, function onRun(e) {
  if (e) reject(e); else resolve({ changes: this.changes, lastID: this.lastID });
}));
const exec = (db, sql) => new Promise((resolve, reject) => db.exec(sql, (e) => (e ? reject(e) : resolve())));

// All transactions / VACUUMs started through this module are queued per database, so two of them never
// overlap on the shared connection ("cannot start a transaction within a transaction").
// Caveat: the app uses ONE sqlite connection, so statements issued by route handlers while a
// transaction is open run inside it. Callers here keep transactions short and free of network I/O.
const queues = new WeakMap();
function enqueue(db, fn) {
  const prev = queues.get(db) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  queues.set(db, next.catch(() => {}));
  return next;
}
function withTransaction(db, fn) {
  return enqueue(db, async () => {
    await run(db, 'BEGIN IMMEDIATE');
    try {
      const result = await fn();
      await run(db, 'COMMIT');
      return result;
    } catch (e) {
      await run(db, 'ROLLBACK').catch(() => {});
      throw e;
    }
  });
}

// ------------------------------------------------------------------------------------------
// Timestamps: everything is ISO-8601 UTC with milliseconds
// ------------------------------------------------------------------------------------------
// SQLite CURRENT_TIMESTAMP values ('YYYY-MM-DD HH:MM:SS') are UTC without a zone marker; JS would parse
// them as local time (SYNC-07b), so a missing zone is always treated as UTC here.
function toIso(v) {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
  if (typeof v === 'number') return new Date(v > 1e11 ? v : v * 1000).toISOString();
  const s = String(v).trim();
  const m = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?))?\s*(Z|[+-]\d{2}:?\d{2})?$/i.exec(s);
  let ms;
  if (m) ms = Date.parse(`${m[1]}T${m[2] || '00:00:00'}${m[3] ? m[3].toUpperCase() : 'Z'}`);
  else ms = Date.parse(s);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}
function tsMs(v) { const iso = toIso(v); return iso ? Date.parse(iso) : 0; }
const nowIso = () => new Date().toISOString();

// ------------------------------------------------------------------------------------------
// Introspection helpers
// ------------------------------------------------------------------------------------------
async function tableColumns(db, table) {
  return all(db, `PRAGMA table_info(${table})`);
}
async function existingTables(db) {
  const rows = await all(db, "SELECT name FROM sqlite_master WHERE type='table'");
  return new Set(rows.map((r) => r.name));
}
const quoteList = (n) => new Array(n).fill('?').join(',');
function chunk(arr, size = 400) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

// ------------------------------------------------------------------------------------------
// Device id (stable across restarts: SYNC-06 / S03)
// ------------------------------------------------------------------------------------------
async function ensureMetaTables(db) {
  await run(db, 'CREATE TABLE IF NOT EXISTS sync_metadata (key TEXT PRIMARY KEY, value TEXT)');
  await run(db, `CREATE TABLE IF NOT EXISTS sync_conflicts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT, run_id TEXT, table_name TEXT, uuid TEXT, resolution TEXT, detail TEXT,
    local_version TEXT, master_version TEXT)`);
  await run(db, `CREATE TABLE IF NOT EXISTS sync_deletions (
    table_name TEXT NOT NULL, uuid TEXT NOT NULL, rev INTEGER DEFAULT 0, deleted_at TEXT, row_json TEXT,
    PRIMARY KEY (table_name, uuid))`);
  await run(db, `CREATE TABLE IF NOT EXISTS sync_repairs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT, table_name TEXT, kept_id TEXT, merged_id TEXT, detail TEXT)`);
}
async function getMeta(db, key) {
  const row = await get(db, 'SELECT value FROM sync_metadata WHERE key = ?', [key]);
  return row ? row.value : null;
}
async function setMeta(db, key, value) {
  await run(db, 'INSERT INTO sync_metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [key, value]);
}
async function getDeviceId(db) {
  await ensureMetaTables(db);
  let id = await getMeta(db, 'device_id');
  if (!id) {
    const candidate = `${os.hostname()}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    await run(db, 'INSERT OR IGNORE INTO sync_metadata (key, value) VALUES (?, ?)', [`device_id`, candidate]);
    id = await getMeta(db, 'device_id');
  }
  return id;
}

// ------------------------------------------------------------------------------------------
// Triggers (SYNC-02)
// ------------------------------------------------------------------------------------------
// Local writes (route handlers) never touch local_ver; the sync engine always changes it. So:
//   AFTER INSERT  WHEN local_ver is 0/NULL or uuid missing   -> user insert: fill uuid, synced=0, updated_at=now
//   AFTER UPDATE  WHEN NEW.local_ver IS OLD.local_ver         -> user update: synced=0, updated_at=now, local_ver+1
//   AFTER DELETE  (hard delete by an old route)               -> remember a tombstone in sync_deletions
// The exemption is per statement and per row, so a route write that happens while a sync is running
// is still flagged (unlike a global "sync is applying" flag on a shared connection).
function triggerSql(table, spec, cols) {
  const names = new Set(cols.map((c) => c.name));
  const uuidExpr = spec.pk === 'text' ? 'NEW.id' : `COALESCE(NULLIF(NEW.uuid, ''), ${'OLD_UUID'}, ${UUID_SQL})`;
  const deviceExpr = "(SELECT value FROM sync_metadata WHERE key = 'device_id')";
  const normalise = (c) => `${c} = CASE WHEN NEW.${c} IS NOT NULL AND strftime('${ISO_FMT}', NEW.${c}) IS NOT NULL THEN strftime('${ISO_FMT}', NEW.${c}) ELSE NEW.${c} END`;
  const extraTs = ['completed_at', 'assigned_at'].filter((c) => names.has(c)).map(normalise);

  const insertSet = [
    `uuid = ${uuidExpr.replace('OLD_UUID, ', '')}`,
    'synced = 0',
    'local_ver = COALESCE(NEW.local_ver, 0) + 1',
    `updated_at = ${NOW_SQL}`,
    `created_at = COALESCE(strftime('${ISO_FMT}', NEW.created_at), ${NOW_SQL})`,
    `device_id = COALESCE(${deviceExpr}, NEW.device_id)`,
    ...extraTs,
  ];
  const updateSet = [
    `uuid = ${uuidExpr.replace('OLD_UUID', 'OLD.uuid')}`,
    'synced = 0',
    'local_ver = COALESCE(OLD.local_ver, 0) + 1',
    `updated_at = ${NOW_SQL}`,
    `device_id = COALESCE(${deviceExpr}, NEW.device_id)`,
    ...extraTs,
  ];
  const jsonArgs = cols.map((c) => `'${c.name}', OLD.${c.name}`).join(', ');
  return [
    `DROP TRIGGER IF EXISTS sync_${table}_ai`,
    `DROP TRIGGER IF EXISTS sync_${table}_au`,
    `DROP TRIGGER IF EXISTS sync_${table}_ad`,
    `CREATE TRIGGER sync_${table}_ai AFTER INSERT ON ${table}
       WHEN COALESCE(NEW.local_ver, 0) = 0 OR NEW.uuid IS NULL OR NEW.uuid = ''
       BEGIN UPDATE ${table} SET ${insertSet.join(', ')} WHERE rowid = NEW.rowid; END`,
    `CREATE TRIGGER sync_${table}_au AFTER UPDATE ON ${table}
       WHEN NEW.local_ver IS OLD.local_ver
       BEGIN UPDATE ${table} SET ${updateSet.join(', ')} WHERE rowid = NEW.rowid; END`,
    `CREATE TRIGGER sync_${table}_ad AFTER DELETE ON ${table}
       WHEN OLD.uuid IS NOT NULL
       BEGIN INSERT OR REPLACE INTO sync_deletions (table_name, uuid, rev, deleted_at, row_json)
             VALUES ('${table}', OLD.uuid, COALESCE(OLD.rev, 0), ${NOW_SQL}, json_object(${jsonArgs})); END`,
  ];
}

// ------------------------------------------------------------------------------------------
// ensureSyncSchema (SYNC-13): idempotent, safe to call on every start
// ------------------------------------------------------------------------------------------
const ensuring = new WeakMap();
function ensureSyncSchema(db) {
  if (ensuring.has(db)) return ensuring.get(db);
  const p = enqueue(db, () => doEnsureSyncSchema(db)).finally(() => ensuring.delete(db));
  ensuring.set(db, p);
  return p;
}

async function doEnsureSyncSchema(db) {
  try { db.configure('busyTimeout', 5000); } catch (e) { /* not a sqlite3 Database (tests) */ }
  await ensureMetaTables(db);
  await getDeviceId(db);
  const present = await existingTables(db);
  const report = { tables: {}, missingTables: [] };
  const firstUpgrade = (await getMeta(db, 'protocol_version')) !== PROTOCOL_VERSION;

  await run(db, 'BEGIN IMMEDIATE');
  try {
    for (const table of SYNCED_TABLES) {
      if (!present.has(table)) { report.missingTables.push(table); continue; }
      const spec = TABLES[table];
      let cols = await tableColumns(db, table);
      const have = new Set(cols.map((c) => c.name));
      const added = [];
      for (const [name, type] of SYNC_COLUMNS) {
        if (!have.has(name)) { await run(db, `ALTER TABLE ${table} ADD COLUMN ${name} ${type}`); added.push(name); }
      }
      if (added.length) cols = await tableColumns(db, table);
      const pkCol = cols.find((c) => c.pk === 1);
      spec.pkActual = pkCol && /INT/i.test(pkCol.type) ? 'int' : 'text';
      if (spec.pkActual !== spec.pk) throw new Error(`sync-schema: ${table}.id is ${pkCol && pkCol.type}, expected ${spec.pk}`);

      // Data fixes. Each statement bumps local_ver, so the triggers treat them as sync writes.
      const bump = 'local_ver = COALESCE(local_ver, 0) + 1';
      const names = new Set(cols.map((c) => c.name));
      for (const c of TIMESTAMP_COLUMNS.filter((x) => names.has(x))) {
        await run(db, `UPDATE ${table} SET ${c} = strftime('${ISO_FMT}', ${c}), ${bump}
                       WHERE typeof(${c}) = 'text' AND ${c} NOT GLOB '${ISO_GLOB}' AND strftime('${ISO_FMT}', ${c}) IS NOT NULL`);
        await run(db, `UPDATE ${table} SET ${c} = strftime('${ISO_FMT}', ${c} / 1000.0, 'unixepoch'), ${bump}
                       WHERE typeof(${c}) IN ('integer', 'real') AND ${c} > 100000000000`);
      }
      await run(db, `UPDATE ${table} SET updated_at = COALESCE(created_at, ${NOW_SQL}), ${bump} WHERE updated_at IS NULL OR updated_at = ''`);
      await run(db, `UPDATE ${table} SET created_at = updated_at, ${bump} WHERE created_at IS NULL OR created_at = ''`);
      await run(db, `UPDATE ${table} SET synced = COALESCE(synced, 0), deleted = COALESCE(deleted, 0), rev = COALESCE(rev, 0), ${bump}
                     WHERE synced IS NULL OR deleted IS NULL OR rev IS NULL`);
      if (spec.pk === 'text') {
        await run(db, `UPDATE ${table} SET uuid = id, ${bump} WHERE uuid IS NOT id`);
      } else {
        // A uuid copied onto a second row is not an identity: give the copies new uuids, unlinked.
        await run(db, `UPDATE ${table} SET uuid = NULL, rev = 0, synced = 0, ${bump}
                       WHERE uuid IS NOT NULL AND rowid NOT IN (SELECT MIN(rowid) FROM ${table} WHERE uuid IS NOT NULL GROUP BY uuid)`);
        await run(db, `UPDATE ${table} SET uuid = ${UUID_SQL}, ${bump} WHERE uuid IS NULL OR uuid = ''`);
      }
      if (firstUpgrade) {
        // Rows synced by the old protocol are not linked to a master revision yet. Queue them so the first
        // sync links them (identical data: silent link; different data: last edit wins and is logged).
        // This also recovers edits the old version never pushed (SYNC-02).
        await run(db, `UPDATE ${table} SET synced = 0, ${bump} WHERE COALESCE(rev, 0) = 0 AND synced = 1`);
      }

      await run(db, `CREATE UNIQUE INDEX IF NOT EXISTS sync_${table}_uuid ON ${table}(uuid)`);
      await run(db, `CREATE INDEX IF NOT EXISTS sync_${table}_unsynced ON ${table}(synced) WHERE synced = 0`);
      await run(db, `CREATE INDEX IF NOT EXISTS sync_${table}_deleted_by ON ${table}(deleted_by) WHERE deleted_by IS NOT NULL`);
      for (const fk of Object.keys(spec.fks)) {
        if (names.has(fk)) await run(db, `CREATE INDEX IF NOT EXISTS sync_${table}_${fk} ON ${table}(${fk})`);
      }
      for (const stmt of triggerSql(table, spec, cols)) await run(db, stmt);
      report.tables[table] = { addedColumns: added };
    }
    await setMeta(db, 'protocol_version', PROTOCOL_VERSION);
    await run(db, 'COMMIT');
  } catch (e) {
    await run(db, 'ROLLBACK').catch(() => {});
    throw e;
  }
  return report;
}

// Returns the list of problems that make syncing unsafe (missing table/columns/triggers).
async function checkSyncSchema(db) {
  const problems = [];
  const present = await existingTables(db);
  if (!present.has('sync_metadata')) problems.push('sync_metadata table missing');
  const triggers = new Set((await all(db, "SELECT name FROM sqlite_master WHERE type='trigger'")).map((r) => r.name));
  for (const table of SYNCED_TABLES) {
    if (!present.has(table)) continue; // a table the app does not have yet is simply not synced
    const names = new Set((await tableColumns(db, table)).map((c) => c.name));
    for (const [c] of SYNC_COLUMNS) if (!names.has(c)) problems.push(`${table}.${c} missing`);
    for (const suffix of ['ai', 'au', 'ad']) if (!triggers.has(`sync_${table}_${suffix}`)) problems.push(`trigger sync_${table}_${suffix} missing`);
  }
  return problems;
}

// ------------------------------------------------------------------------------------------
// Soft delete cascade (SYNC-08/09/18)
// ------------------------------------------------------------------------------------------
async function softDeleteCascadeNoTx(db, table, id, tag) {
  if (!TABLES[table]) throw new Error(`softDeleteCascade: ${table} is not a synced table`);
  const root = await get(db, `SELECT id, uuid FROM ${table} WHERE id = ?`, [id]);
  const deleted = {};
  if (!root) return { deleted, found: false };
  const deletedBy = tag || root.uuid || `${table}:${id}`;
  const present = await existingTables(db);
  let frontier = [{ table, ids: [root.id] }];
  const seen = new Set();
  while (frontier.length) {
    const next = [];
    for (const { table: t, ids } of frontier) {
      for (const part of chunk(ids)) {
        const key = `${t}:${part.join(',')}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const r = await run(db, `UPDATE ${t} SET deleted = 1, deleted_by = COALESCE(deleted_by, ?)
                                 WHERE id IN (${quoteList(part.length)}) AND COALESCE(deleted, 0) = 0`, [deletedBy, ...part]);
        if (r.changes) deleted[t] = (deleted[t] || 0) + r.changes;
        for (const child of CASCADE[t] || []) {
          if (!present.has(child.table)) continue;
          const rows = await all(db, `SELECT id FROM ${child.table} WHERE ${child.fk} IN (${quoteList(part.length)}) AND COALESCE(deleted, 0) = 0`, part);
          if (rows.length) next.push({ table: child.table, ids: rows.map((x) => x.id) });
        }
      }
    }
    frontier = next;
  }
  return { deleted, found: true, deletedBy };
}

// Soft-deletes the row and all its descendants (CASCADE) in one transaction. The triggers set synced=0
// and updated_at, so the deletes are pushed as master tombstones.
function softDeleteCascade(db, table, id) {
  return withTransaction(db, () => softDeleteCascadeNoTx(db, table, id)).then((r) => ({ deleted: r.deleted }));
}

// ------------------------------------------------------------------------------------------
// Backups (SYNC-19)
// ------------------------------------------------------------------------------------------
const KEEP_BACKUPS = 10;
async function backupDatabase(db, dataDir, reason = 'backup') {
  const dir = path.join(dataDir || path.dirname(db.filename || '.'), 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const safeReason = String(reason).replace(/[^a-zA-Z0-9_-]/g, '-');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let file = path.join(dir, `${safeReason}-${stamp}.db`);
  for (let i = 1; fs.existsSync(file); i++) file = path.join(dir, `${safeReason}-${stamp}-${i}.db`);
  await enqueue(db, () => run(db, 'VACUUM INTO ?', [file]));
  const mine = fs.readdirSync(dir)
    .filter((f) => f.startsWith(`${safeReason}-`) && f.endsWith('.db') && /^\d{4}-/.test(f.slice(safeReason.length + 1)))
    .sort();
  for (const old of mine.slice(0, Math.max(0, mine.length - KEEP_BACKUPS))) {
    try { fs.unlinkSync(path.join(dir, old)); } catch (e) { /* ignore */ }
  }
  return file;
}

module.exports = {
  SYNCED_TABLES,
  CASCADE,
  TABLES,
  SYNC_COLUMNS,
  PROTOCOL_VERSION,
  ensureSyncSchema,
  checkSyncSchema,
  softDeleteCascade,
  softDeleteCascadeNoTx,
  backupDatabase,
  withTransaction,
  getDeviceId,
  getMeta,
  setMeta,
  all,
  get,
  run,
  exec,
  chunk,
  quoteList,
  toIso,
  tsMs,
  nowIso,
  tableColumns,
  existingTables,
  NOW_SQL,
};
