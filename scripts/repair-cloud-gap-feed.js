/**
 * Re-publish cloud rows this tablet does not have, as new sync_changes.
 * Download only reads changes newer than the tablet cursor, so older rows
 * never arrive again. This does not delete anything.
 *
 *   node scripts/repair-cloud-gap-feed.js
 */
const path = require('path');
const crypto = require('crypto');
const sqlite3 = require('sqlite3');
const mongoose = require('mongoose');
const { MODEL_MAP } = require('../backend/services/sync-tables');
const { normalizeMongoUri } = require('../backend/utils/mongo-uri');
const { SyncChange, SyncMeta } = require('../sync-server/models/sync-meta');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'cabinet_pm_tablet.db');
const TABLES = [
  'customer_metric_history',
  'nodes',
  'session_diagnostics',
  'session_node_maintenance',
  'session_pm_notes',
  'sys_charms',
  'sys_smart_switches',
  'sys_workstations',
];

function all(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
  });
}

function toPayload(doc, updatedAt) {
  const payload = { ...doc };
  delete payload._id;
  delete payload.__v;
  if (doc._id != null) payload.id = doc._id;
  payload.deleted = doc.deleted === 1 ? 1 : 0;
  payload.synced = 1;
  if (updatedAt) payload.updated_at = updatedAt;
  return payload;
}

async function main() {
  const db = new sqlite3.Database(DB_PATH, sqlite3.OPEN_READONLY);
  await mongoose.connect(normalizeMongoUri(process.env.MONGODB_URI), {
    serverSelectionTimeoutMS: 20000,
  });

  const queued = [];
  const summary = [];
  const now = new Date();

  for (const table of TABLES) {
    const cols = new Set((await all(db, `PRAGMA table_info(${table})`)).map((c) => c.name));
    const select = ['uuid', 'id', 'deleted'].filter((c) => cols.has(c));
    const localRows = await all(db, `SELECT ${select.join(', ')} FROM ${table}`);
    const byUuid = new Map();
    const byId = new Map();
    for (const row of localRows) {
      const deleted = row.deleted === 1 || row.deleted === '1';
      if (row.uuid) byUuid.set(String(row.uuid), deleted);
      if (row.id != null) byId.set(String(row.id), deleted);
    }

    const cloudDocs = await MODEL_MAP[table].find({ deleted: { $ne: 1 } }).lean();
    let inserts = 0;
    let restores = 0;
    let skippedNoId = 0;

    for (const doc of cloudDocs) {
      if (doc._id == null || doc._id === '') {
        skippedNoId += 1;
        continue;
      }
      const uuid = doc.uuid ? String(doc.uuid) : '';
      let state = null;
      if (uuid && byUuid.has(uuid)) state = byUuid.get(uuid) ? 'deleted' : 'active';
      else if (!uuid && byId.has(String(doc._id))) state = byId.get(String(doc._id)) ? 'deleted' : 'active';
      else state = 'missing';

      if (state === 'active') continue;

      let rowUuid = uuid;
      if (!rowUuid) {
        rowUuid = crypto.randomUUID();
        await MODEL_MAP[table].collection.updateOne({ _id: doc._id }, { $set: { uuid: rowUuid } });
        doc.uuid = rowUuid;
      }

      queued.push({
        table_name: table,
        uuid: rowUuid,
        operation: 'upsert',
        payload: toPayload(doc, state === 'deleted' ? now : null),
        device_id: 'cloud-gap-repair',
        created_at: now,
      });
      if (state === 'deleted') restores += 1;
      else inserts += 1;
    }

    summary.push({ table, inserts, restores, skippedNoId });
    console.log(table, { inserts, restores, skippedNoId });
  }

  if (queued.length === 0) {
    console.log('Nothing to republish');
    await mongoose.disconnect();
    db.close();
    return;
  }
  if (queued.length > 20000) {
    throw new Error(`Refusing to republish ${queued.length} rows`);
  }

  const meta = await SyncMeta.findOneAndUpdate(
    { _id: 'server_version' },
    { $inc: { 'value.current': queued.length }, $set: { updated_at: now } },
    { new: true }
  );
  const end = meta?.value?.current;
  if (!end) throw new Error('Could not allocate server versions');
  const start = end - queued.length + 1;
  queued.forEach((change, i) => {
    change.server_version = start + i;
  });

  for (let i = 0; i < queued.length; i += 400) {
    await SyncChange.insertMany(queued.slice(i, i + 400), { ordered: true });
    console.log(`wrote ${Math.min(i + 400, queued.length)} / ${queued.length}`);
  }

  console.log(JSON.stringify({ start, end, count: queued.length, summary }, null, 2));
  await mongoose.disconnect();
  db.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
