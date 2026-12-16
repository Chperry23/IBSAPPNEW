// TEMP stub, replaced by Team A
// ---------------------------------------------------------------------------
// Minimal stand-in for Team A's backend/services/sync-schema.js (branch
// claude/fix-A-sync) so that the route handlers on claude/fix-C-routes run and can
// be tested on their own. WHEN MERGING, TAKE TEAM A'S VERSION OF THIS FILE.
//
// It mirrors the parts of A's API the routes use, with the same signatures and
// semantics:
//   softDeleteCascade(db, table, id) -> Promise<{deleted: {table: count}}>   (own transaction)
//   softDeleteCascadeNoTx(db, table, id) -> Promise<{deleted, found}>        (inside withTransaction)
//   withTransaction(db, fn)  queued per db (no overlapping BEGINs)
//   CASCADE { parent: [{table, fk}] }, SYNCED_TABLES
// ensureSyncSchema/backupDatabase are no-ops here (Team A owns them).
// ---------------------------------------------------------------------------
'use strict';

const all = (db, sql, params = []) => new Promise((resolve, reject) => db.all(sql, params, (e, rows) => (e ? reject(e) : resolve(rows || []))));
const get = (db, sql, params = []) => new Promise((resolve, reject) => db.get(sql, params, (e, row) => (e ? reject(e) : resolve(row))));
const run = (db, sql, params = []) => new Promise((resolve, reject) => db.run(sql, params, function onRun(e) {
  if (e) reject(e); else resolve({ changes: this.changes, lastID: this.lastID });
}));

// Same ownership map as Team A's version.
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
const SYNCED_TABLES = ['users', 'customers', 'sessions', 'cabinet_names', 'cabinets', 'nodes', 'session_node_maintenance',
  'session_node_tracker', 'session_node_snapshots', 'session_diagnostics', 'session_pm_notes', 'session_ii_documents',
  'session_ii_equipment', 'session_ii_checklist', 'session_ii_equipment_used'];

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

async function softDeleteCascadeNoTx(db, table, id) {
  if (!SYNCED_TABLES.includes(table)) throw new Error(`softDeleteCascade: ${table} is not a synced table`);
  const root = await get(db, `SELECT id FROM ${table} WHERE id = ?`, [id]);
  const deleted = {};
  if (!root) return { deleted, found: false };
  const now = new Date().toISOString();
  let frontier = [{ table, ids: [root.id] }];
  while (frontier.length) {
    const next = [];
    for (const { table: t, ids } of frontier) {
      const ph = ids.map(() => '?').join(',');
      const r = await run(db, `UPDATE ${t} SET deleted = 1, synced = 0, updated_at = ? WHERE id IN (${ph}) AND COALESCE(deleted, 0) = 0`, [now, ...ids]);
      if (r.changes) deleted[t] = (deleted[t] || 0) + r.changes;
      for (const child of CASCADE[t] || []) {
        const rows = await all(db, `SELECT id FROM ${child.table} WHERE ${child.fk} IN (${ph}) AND COALESCE(deleted, 0) = 0`, ids);
        if (rows.length) next.push({ table: child.table, ids: rows.map((x) => x.id) });
      }
    }
    frontier = next;
  }
  return { deleted, found: true };
}

function softDeleteCascade(db, table, id) {
  return withTransaction(db, () => softDeleteCascadeNoTx(db, table, id)).then((r) => ({ deleted: r.deleted }));
}

async function ensureSyncSchema() { /* Team A */ }
async function backupDatabase() { return null; }

module.exports = {
  SYNCED_TABLES, CASCADE, ensureSyncSchema, softDeleteCascade, softDeleteCascadeNoTx, backupDatabase, withTransaction,
};
