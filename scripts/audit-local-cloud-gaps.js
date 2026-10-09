/**
 * Compare active local rows to cloud rows for tables whose Sync page counts differ.
 * Read-only. Prints a gap breakdown; does not upload or download.
 *
 *   node scripts/audit-local-cloud-gaps.js
 */
const path = require('path');
const sqlite3 = require('sqlite3');
const mongoose = require('mongoose');
const { MODEL_MAP } = require('../backend/services/sync-tables');
const { normalizeMongoUri } = require('../backend/utils/mongo-uri');
const { SyncChange } = require('../sync-server/models/sync-meta');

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
function get(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row)));
  });
}

function labelOf(doc) {
  return doc.name || doc.node_name || doc.metric_name || doc.metric || doc.title || doc.session_id || '';
}

async function auditTable(db, table, customersById) {
  const Model = MODEL_MAP[table];
  const deletedValues = await Model.aggregate([
    { $group: { _id: '$deleted', n: { $sum: 1 } } },
    { $sort: { n: -1 } },
  ]);

  const cloudDocs = await Model.find({ deleted: { $ne: 1 } })
    .select('uuid customer_id session_id updated_at name node_name metric_name')
    .lean();

  const cols = new Set(
    (await all(db, `PRAGMA table_info(${table})`)).map((c) => c.name)
  );
  const selectCols = ['uuid', 'id', 'deleted', 'customer_id', 'session_id'].filter((c) => cols.has(c));
  const localRows = await all(db, `SELECT ${selectCols.join(', ')} FROM ${table}`);

  const localByUuid = new Map();
  let localActive = 0;
  let localActiveNoUuid = 0;
  let localDupExtra = 0;
  for (const row of localRows) {
    const deleted = row.deleted === 1 || row.deleted === '1';
    if (!deleted) localActive += 1;
    const uuid = row.uuid ? String(row.uuid) : '';
    if (!uuid) {
      if (!deleted) localActiveNoUuid += 1;
      continue;
    }
    const prev = localByUuid.get(uuid);
    if (!prev) localByUuid.set(uuid, { deleted, n: 1 });
    else {
      prev.n += 1;
      localDupExtra += 1;
      if (!deleted) prev.deleted = false;
    }
  }

  const cloudByUuid = new Map();
  let cloudNoUuid = 0;
  let cloudDupExtra = 0;
  for (const doc of cloudDocs) {
    const uuid = doc.uuid ? String(doc.uuid) : '';
    if (!uuid) {
      cloudNoUuid += 1;
      continue;
    }
    const prev = cloudByUuid.get(uuid);
    if (!prev) cloudByUuid.set(uuid, { n: 1, doc });
    else {
      prev.n += 1;
      cloudDupExtra += 1;
    }
  }

  const onlyCloud = [];
  const cloudActiveLocalDeleted = [];
  for (const [uuid, info] of cloudByUuid) {
    const local = localByUuid.get(uuid);
    if (!local) onlyCloud.push(info.doc);
    else if (local.deleted) cloudActiveLocalDeleted.push(info.doc);
  }
  const onlyLocal = [];
  for (const [uuid, info] of localByUuid) {
    if (info.deleted) continue;
    if (!cloudByUuid.has(uuid)) onlyLocal.push(uuid);
  }

  const localById = new Map();
  for (const row of localRows) {
    if (row.id == null) continue;
    const deleted = row.deleted === 1 || row.deleted === '1';
    const prev = localById.get(String(row.id));
    if (!prev) localById.set(String(row.id), { deleted, row });
    else if (!deleted) prev.deleted = false;
  }
  const idOnlyCloud = [];
  let idCloudActiveLocalDeleted = 0;
  for (const doc of cloudDocs) {
    const local = localById.get(String(doc._id));
    if (!local) idOnlyCloud.push(doc);
    else if (local.deleted) idCloudActiveLocalDeleted += 1;
  }
  let idOnlyLocal = 0;
  const cloudIds = new Set(cloudDocs.map((doc) => String(doc._id)));
  for (const [id, info] of localById) {
    if (!info.deleted && !cloudIds.has(id)) idOnlyLocal += 1;
  }

  const gapDocs = idOnlyCloud.length ? idOnlyCloud : onlyCloud;

  let inChangeLog = null;
  const gapUuids = gapDocs.map((d) => (d.uuid ? String(d.uuid) : '')).filter(Boolean);
  if (gapUuids.length > 0 && gapUuids.length <= 8000) {
    const found = new Set();
    for (let i = 0; i < gapUuids.length; i += 1000) {
      const batch = gapUuids.slice(i, i + 1000);
      const rows = await SyncChange.aggregate([
        { $match: { table_name: table, uuid: { $in: batch } } },
        { $group: { _id: '$uuid' } },
      ]);
      for (const row of rows) found.add(String(row._id));
    }
    inChangeLog = found.size;
  }

  const byCustomer = new Map();
  for (const doc of gapDocs) {
    const key = doc.customer_id == null ? '(no customer)' : `${typeof doc.customer_id}:${doc.customer_id}`;
    byCustomer.set(key, (byCustomer.get(key) || 0) + 1);
  }
  const customerBreakdown = [...byCustomer.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .map(([key, n]) => {
      const id = key.includes(':') ? key.slice(key.indexOf(':') + 1) : key;
      const cust = customersById.get(String(id));
      return { customer_id: key, name: cust ? cust.name : null, missing: n };
    });

  const samples = gapDocs.slice(0, 12).map((doc) => ({
    id: doc._id,
    uuid: doc.uuid || null,
    customer_id: doc.customer_id,
    session_id: doc.session_id || null,
    updated_at: doc.updated_at || null,
    label: labelOf(doc),
  }));

  return {
    table,
    localActive,
    cloudActive: cloudDocs.length,
    gap: cloudDocs.length - localActive,
    cloudDeletedValues: deletedValues.map((r) => ({ deleted: r._id, n: r.n })),
    cloudNoUuid,
    cloudDupExtra,
    localActiveNoUuid,
    localDupExtra,
    onlyCloudByUuid: onlyCloud.length,
    cloudActiveLocalDeletedByUuid: cloudActiveLocalDeleted.length,
    onlyLocalByUuid: onlyLocal.length,
    idOnlyCloud: idOnlyCloud.length,
    idCloudActiveLocalDeleted,
    idOnlyLocal,
    missingWithChangeLogRow: inChangeLog,
    missingWithNoChangeLogRow: inChangeLog == null ? null : gapUuids.length - inChangeLog,
    gapDocsWithoutUuid: gapDocs.filter((d) => !d.uuid).length,
    customerBreakdown,
    samples: onlyCloud.length <= 40 ? samples : samples,
  };
}

async function main() {
  const db = new sqlite3.Database(DB_PATH, sqlite3.OPEN_READONLY);
  const cursor = await get(db, `SELECT value FROM sync_metadata WHERE key = 'server_version_cursor'`);
  console.log('DB', DB_PATH);
  console.log('Local server_version_cursor', cursor ? cursor.value : null);

  await mongoose.connect(normalizeMongoUri(process.env.MONGODB_URI), {
    serverSelectionTimeoutMS: 20000,
  });
  const version = await mongoose.connection.db.collection('sync_meta').findOne({ _id: 'server_version' });
  const changeStats = await SyncChange.aggregate([
    { $group: { _id: null, min: { $min: '$server_version' }, max: { $max: '$server_version' }, n: { $sum: 1 } } },
  ]);
  console.log('Cloud server_version', version ? version.value : null);
  console.log('sync_changes', changeStats[0] || null);

  const localCustomers = await all(db, `SELECT id, uuid, name, registry_version FROM customers`);
  const customersById = new Map(localCustomers.map((c) => [String(c.id), c]));
  const Customer = MODEL_MAP.customers;
  const cloudCustomers = await Customer.find({}).select('uuid registry_version name deleted').lean();
  const cloudByUuid = new Map(cloudCustomers.filter((c) => c.uuid).map((c) => [String(c.uuid), c]));
  let regRemoteNewer = 0;
  let regLocalNewer = 0;
  let regEqual = 0;
  let regMissingCloud = 0;
  const regSamples = [];
  for (const local of localCustomers) {
    if (local.deleted === 1) continue;
    const cloud = local.uuid ? cloudByUuid.get(String(local.uuid)) : null;
    if (!cloud || cloud.deleted === 1) {
      regMissingCloud += 1;
      continue;
    }
    const lv = Number(local.registry_version) || 0;
    const rv = Number(cloud.registry_version) || 0;
    if (rv > lv) {
      regRemoteNewer += 1;
      if (regSamples.length < 8) regSamples.push({ name: local.name, local: lv, cloud: rv });
    } else if (lv > rv) regLocalNewer += 1;
    else regEqual += 1;
  }
  console.log('Registry versions', { regEqual, regRemoteNewer, regLocalNewer, regMissingCloud, regSamples });

  for (const table of TABLES) {
    const started = Date.now();
    const report = await auditTable(db, table, customersById);
    report.ms = Date.now() - started;
    console.log('\nTABLE', JSON.stringify(report, null, 2));
  }

  await mongoose.disconnect();
  db.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
