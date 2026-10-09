/**
 * Local checks for edit-time last-write-wins and dirty-row pull.
 *   node scripts/test-sync-lww.js
 */
const assert = require('assert');
const sqlite3 = require('sqlite3');
const { incomingLosesToCloud, localIsNewer } = require('../sync-server/services/lww');
const SyncClient = require('../backend/services/sync-client');

function wrap(db) {
  db.prepare = function prepare(sql) {
    return {
      get(params) {
        const args = Array.isArray(params) ? params : params == null ? [] : [params];
        return new Promise((resolve, reject) => {
          db.get(sql, args, (err, row) => (err ? reject(err) : resolve(row)));
        });
      },
      run(params) {
        const args = Array.isArray(params) ? params : params == null ? [] : [params];
        return new Promise((resolve, reject) => {
          db.run(sql, args, function onRun(err) {
            if (err) reject(err);
            else resolve({ changes: this.changes });
          });
        });
      },
    };
  };
  return db;
}

function openMemory() {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(':memory:', (err) => (err ? reject(err) : resolve(wrap(db))));
  });
}

async function main() {
  assert.strictEqual(
    incomingLosesToCloud({ updated_at: '2026-10-01T12:00:00.000Z', deleted: 0 }, '2026-10-02T12:00:00.000Z'),
    true,
    'older upload loses to newer cloud row'
  );
  assert.strictEqual(
    incomingLosesToCloud({ updated_at: '2026-10-03T12:00:00.000Z' }, '2026-10-02T12:00:00.000Z'),
    false,
    'newer upload replaces cloud'
  );
  assert.strictEqual(
    incomingLosesToCloud({ updated_at: '2026-10-02T12:00:00.000Z' }, '2026-10-02T12:00:00.000Z'),
    false,
    'equal timestamp still commits'
  );
  assert.strictEqual(
    incomingLosesToCloud({ updated_at: '2026-01-01T00:00:00.000Z', deleted: 1 }, '2026-10-02T12:00:00.000Z'),
    false,
    'delete is not blocked by a newer cloud edit'
  );
  assert.strictEqual(localIsNewer('2026-10-03', '2026-10-02'), true);
  assert.strictEqual(localIsNewer('2026-10-01', '2026-10-02'), false);
  assert.strictEqual(localIsNewer('2026-10-02', '2026-10-02'), false);

  const db = await openMemory();
  await db.prepare(
    `CREATE TABLE customers (
      id INTEGER PRIMARY KEY,
      name TEXT,
      uuid TEXT,
      synced INTEGER,
      deleted INTEGER DEFAULT 0,
      updated_at TEXT
    )`
  ).run([]);
  await db.prepare(
    `INSERT INTO customers (id, name, uuid, synced, deleted, updated_at) VALUES (1, 'Local', 'u-1', 0, 0, '2026-10-02')`
  ).run([]);

  const client = new SyncClient(db, null);
  const conflict = await client.applyChange({
    table_name: 'customers',
    operation: 'upsert',
    uuid: 'u-1',
    payload: { name: 'Cloud', uuid: 'u-1', updated_at: '2026-10-01' },
  });
  assert.strictEqual(conflict.action, 'conflict');
  const kept = await db.prepare('SELECT name, synced FROM customers WHERE uuid = ?').get(['u-1']);
  assert.strictEqual(kept.name, 'Local');
  assert.strictEqual(Number(kept.synced), 0);

  const cloudWins = await client.applyChange({
    table_name: 'customers',
    operation: 'upsert',
    uuid: 'u-1',
    payload: { name: 'Newer cloud', uuid: 'u-1', updated_at: '2026-10-04' },
  });
  assert.strictEqual(cloudWins.action, 'updated');
  const overwritten = await db.prepare('SELECT name, synced FROM customers WHERE uuid = ?').get(['u-1']);
  assert.strictEqual(overwritten.name, 'Newer cloud');
  assert.strictEqual(Number(overwritten.synced), 1);

  await db.prepare(
    `UPDATE customers SET name = 'Local again', synced = 1, updated_at = '2026-10-05' WHERE uuid = ?`
  ).run(['u-1']);
  const keptNewer = await client.applyChange({
    table_name: 'customers',
    operation: 'upsert',
    uuid: 'u-1',
    payload: { name: 'Cloud', uuid: 'u-1', updated_at: '2026-10-03' },
  });
  assert.strictEqual(keptNewer.action, 'conflict');
  const pulled = await db.prepare('SELECT name, synced FROM customers WHERE uuid = ?').get(['u-1']);
  assert.strictEqual(pulled.name, 'Local again');
  assert.strictEqual(Number(pulled.synced), 0);

  console.log('sync lww checks passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
