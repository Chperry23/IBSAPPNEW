const crypto = require('crypto');
const config = require('../config');
const { MODEL_MAP, STRING_ID_TABLES } = require('../../backend/services/sync-tables');
const { SyncStaging, SyncSession, SyncChange } = require('../models/sync-meta');
const { getServerVersion, allocateVersions } = require('./version-counter');
const { incomingLosesToCloud } = require('./lww');

function rowChecksum(row) {
  return crypto.createHash('sha256').update(JSON.stringify(row)).digest('hex').slice(0, 16);
}

function rowHint(tableName, row) {
  if (!row) return 'no row data';
  const bits = [];
  if (row.uuid) bits.push(`uuid=${row.uuid}`);
  if (row.username) bits.push(`username=${row.username}`);
  if (row.session_name) bits.push(`session=${row.session_name}`);
  if (row.name) bits.push(`name=${row.name}`);
  if (row.id != null) bits.push(`id=${row.id}`);
  if (row.customer_id != null) bits.push(`customer_id=${row.customer_id}`);
  if (row.session_id) bits.push(`session_id=${row.session_id}`);
  return bits.length ? bits.join(', ') : `${tableName} row`;
}

function stripMongoFields(row) {
  const copy = { ...row };
  delete copy.__v;
  return copy;
}

/** Write the row as stored. Mongoose replaceOne/create would drop or recast columns. */
async function storeExactDoc(Model, id, doc, session) {
  const stored = { ...doc, _id: id };
  const invalid = new Model(stored).validateSync();
  if (invalid) throw invalid;
  const opts = { upsert: true };
  if (session) opts.session = session;
  await Model.collection.replaceOne({ _id: id }, stored, opts);
}

function toMongoDoc(tableName, row) {
  const doc = stripMongoFields(row);
  const uuid = doc.uuid;
  delete doc.id;
  if (STRING_ID_TABLES.has(tableName)) {
    doc._id = doc._id || row.id;
  } else if (doc._id == null && row.id != null) {
    doc._id = typeof row.id === 'number' ? row.id : parseInt(row.id, 10);
  }
  if (doc.created_at && typeof doc.created_at === 'string') {
    doc.created_at = new Date(doc.created_at);
  }
  if (doc.updated_at && typeof doc.updated_at === 'string') {
    doc.updated_at = new Date(doc.updated_at);
  }
  if (doc.completed_at && typeof doc.completed_at === 'string') {
    doc.completed_at = new Date(doc.completed_at);
  }
  if (doc.timer_started_at && typeof doc.timer_started_at === 'string') {
    doc.timer_started_at = new Date(doc.timer_started_at);
  }
  doc.uuid = uuid;
  return doc;
}

async function upsertByUuid(tableName, row, session) {
  const Model = MODEL_MAP[tableName];
  if (!Model) throw new Error(`Unknown table: ${tableName}`);

  const uuid = row.uuid;
  if (!uuid) throw new Error(`${tableName}: row missing uuid`);

  const existingId = await Model.findOne({ uuid }).select('_id').session(session || null).lean();
  const doc = toMongoDoc(tableName, row);

  if (existingId) {
    doc._id = existingId._id;
    await storeExactDoc(Model, existingId._id, doc, session);
    return { operation: row.deleted ? 'delete' : 'upsert', _id: existingId._id };
  }

  if (tableName === 'users' && row.username) {
    const byUsername = await Model.findOne({ username: row.username })
      .select('_id uuid')
      .session(session || null)
      .lean();
    if (byUsername) {
      doc._id = byUsername._id;
      await storeExactDoc(Model, byUsername._id, doc, session);
      return { operation: 'upsert', _id: byUsername._id };
    }
  }

  if (STRING_ID_TABLES.has(tableName) && row.id != null) {
    const byId = await Model.findById(String(row.id)).select('_id uuid').session(session || null).lean();
    if (byId) {
      doc._id = byId._id;
      await storeExactDoc(Model, byId._id, doc, session);
      return { operation: row.deleted ? 'delete' : 'upsert', _id: byId._id };
    }
  }

  const REGISTRY_NAME_TABLES = new Set([
    'sys_controllers',
    'sys_workstations',
    'sys_charms_io_cards',
    'sys_smart_switches',
  ]);
  if (REGISTRY_NAME_TABLES.has(tableName) && row.customer_id != null && row.name) {
    const byName = await Model.findOne({ customer_id: row.customer_id, name: row.name })
      .select('_id uuid')
      .session(session || null)
      .lean();
    if (byName) {
      doc._id = byName._id;
      await storeExactDoc(Model, byName._id, doc, session);
      return { operation: 'upsert', _id: byName._id };
    }
  }

  if (tableName === 'sys_ams_systems' && row.customer_id != null) {
    const byCustomer = await Model.findOne({ customer_id: row.customer_id })
      .select('_id uuid')
      .session(session || null)
      .lean();
    if (byCustomer) {
      doc._id = byCustomer._id;
      await storeExactDoc(Model, byCustomer._id, doc, session);
      return { operation: 'upsert', _id: byCustomer._id };
    }
  }

  if (row.deleted === 1 || row.deleted === true) {
    return { operation: 'delete', _id: null };
  }

  if (tableName === 'session_node_maintenance' && row.session_id != null && row.node_id != null) {
    const byBiz = await Model.findOne({ session_id: row.session_id, node_id: row.node_id })
      .select('_id uuid')
      .session(session || null)
      .lean();
    if (byBiz) {
      doc._id = byBiz._id;
      await storeExactDoc(Model, byBiz._id, doc, session);
      return { operation: 'upsert', _id: byBiz._id };
    }
  }

  if (tableName === 'session_diagnostics' && row.session_id != null) {
    const byBiz = await Model.findOne({
      session_id: row.session_id,
      controller_name: row.controller_name,
      card_number: row.card_number,
      channel_number: row.channel_number ?? null,
      error_type: row.error_type,
    })
      .select('_id uuid')
      .session(session || null)
      .lean();
    if (byBiz) {
      doc._id = byBiz._id;
      await storeExactDoc(Model, byBiz._id, doc, session);
      return { operation: 'upsert', _id: byBiz._id };
    }
  }

  if (doc._id != null) {
    const idTaken = await Model.findById(doc._id).select('_id uuid').session(session || null).lean();
    if (idTaken) {
      if (idTaken.uuid === uuid) {
        await storeExactDoc(Model, idTaken._id, doc, session);
        return { operation: 'upsert', _id: idTaken._id };
      }
      delete doc._id;
    }
  }

  if (doc._id == null) {
    const max = await Model.findOne().sort({ _id: -1 }).select('_id').session(session || null).lean();
    const next = typeof max?._id === 'number' ? max._id + 1 : 1;
    if (STRING_ID_TABLES.has(tableName)) {
      const candidate = String(row.id || uuid);
      const taken = await Model.findById(candidate).select('_id').session(session || null).lean();
      doc._id = taken ? String(next) : candidate;
    } else {
      doc._id = next;
    }
  }

  await storeExactDoc(Model, doc._id, doc, session);
  return { operation: 'upsert', _id: doc._id };
}

async function cloudUpdatedAt(tableName, uuid) {
  const Model = MODEL_MAP[tableName];
  if (!Model || !uuid) return null;
  const existing = await Model.findOne({ uuid }).select('updated_at').lean();
  return existing ? existing.updated_at : null;
}

async function applyStagedRow(tableName, row) {
  const isDelete = row.deleted === 1 || row.deleted === true;
  if (!isDelete) {
    const cloudAt = await cloudUpdatedAt(tableName, row.uuid);
    if (incomingLosesToCloud(row, cloudAt)) {
      return { operation: 'conflict', _id: null };
    }
  }
  if (isDelete) {
    const Model = MODEL_MAP[tableName];
    if (!Model) throw new Error(`Unknown table: ${tableName}`);
    await Model.updateOne(
      { uuid: row.uuid },
      { $set: { deleted: 1, updated_at: new Date(), synced: 1 } }
    );
    return;
  }
  await upsertByUuid(tableName, row, null);
}

async function loadStagedRows(token) {
  const chunks = await SyncStaging.find({ token }).sort({ chunk_index: 1 }).lean();
  const merged = {};
  for (const chunk of chunks) {
    const tables = chunk.tables || {};
    for (const [tableName, rows] of Object.entries(tables)) {
      if (!merged[tableName]) merged[tableName] = [];
      merged[tableName].push(...rows);
    }
  }
  return merged;
}

async function commitSession(token) {
  const syncSession = await SyncSession.findById(token);
  if (!syncSession) throw new Error('Unknown sync session');
  if (syncSession.status === 'committed') {
    return {
      alreadyCommitted: true,
      cursor: syncSession.cursor_after,
      rowsApplied: syncSession.rows_applied,
      conflicts: syncSession.conflicts || [],
    };
  }

  const staged = await loadStagedRows(token);
  const flat = [];
  for (const [tableName, rows] of Object.entries(staged)) {
    for (const row of rows) {
      flat.push({ tableName, row });
    }
  }

  const stagedSummary = Object.entries(staged)
    .filter(([, rows]) => rows?.length)
    .map(([table, rows]) => `${table}:${rows.length}`)
    .join(', ');
  console.log(`📥 Commit ${token}: ${flat.length} row(s) staged — ${stagedSummary || 'empty'}`);

  const cursorBefore = await getServerVersion();
  let rowsApplied = 0;
  let cursorAfter = cursorBefore;

  if (flat.length === 0) {
    await SyncSession.updateOne(
      { _id: token },
      {
        $set: {
          status: 'committed',
          rows_applied: 0,
          cursor_before: cursorBefore,
          cursor_after: cursorBefore,
          completed_at: new Date(),
        },
      }
    );
    await SyncStaging.deleteMany({ token });
    return {
      alreadyCommitted: false,
      cursor: cursorBefore,
      rowsApplied: 0,
      checksums: {},
      cursorBefore,
      conflicts: [],
    };
  }

  const conflicts = [];
  const applicable = [];
  for (const item of flat) {
    const cloudAt = await cloudUpdatedAt(item.tableName, item.row.uuid);
    if (incomingLosesToCloud(item.row, cloudAt)) {
      conflicts.push({ table: item.tableName, uuid: item.row.uuid });
    } else {
      applicable.push(item);
    }
  }
  if (conflicts.length) {
    console.log(`   ${conflicts.length} row(s) kept on cloud (newer updated_at)`);
  }

  const batchSize = config.commitBatchSize || 250;

  if (applicable.length === 0) {
    await SyncSession.updateOne(
      { _id: token },
      {
        $set: {
          status: 'committed',
          rows_applied: 0,
          conflicts,
          cursor_before: cursorBefore,
          cursor_after: cursorBefore,
          completed_at: new Date(),
        },
      }
    );
    await SyncStaging.deleteMany({ token });
    return {
      alreadyCommitted: false,
      cursor: cursorBefore,
      rowsApplied: 0,
      checksums: {},
      cursorBefore,
    conflicts,
  };
  }

  const { start } = await allocateVersions(applicable.length);
  let version = start;

  for (let i = 0; i < applicable.length; i += batchSize) {
    const batch = applicable.slice(i, i + batchSize);
    const changeDocs = [];

    for (const { tableName, row } of batch) {
      const isDelete = row.deleted === 1 || row.deleted === true;
      let applied;
      try {
        applied = await applyStagedRow(tableName, row);
      } catch (err) {
        throw new Error(`${tableName} (${rowHint(tableName, row)}): ${err.message}`);
      }
      if (applied?.operation === 'conflict') {
        conflicts.push({ table: tableName, uuid: row.uuid });
        continue;
      }

      changeDocs.push({
        server_version: version,
        table_name: tableName,
        uuid: row.uuid,
        operation: isDelete ? 'delete' : 'upsert',
        payload: stripMongoFields(row),
        device_id: syncSession.device_id,
        sync_session_id: token,
        created_at: new Date(),
      });
      version += 1;
      rowsApplied += 1;
    }

    if (changeDocs.length > 0) {
      await SyncChange.insertMany(changeDocs);
    }

    const batchNum = Math.floor(i / batchSize) + 1;
    const totalBatches = Math.ceil(applicable.length / batchSize);
    console.log(`   ✓ commit batch ${batchNum}/${totalBatches} (${batch.length} row(s))`);
  }

  cursorAfter = version - 1;

  await SyncSession.updateOne(
    { _id: token },
    {
      $set: {
        status: 'committed',
        rows_applied: rowsApplied,
        conflicts,
        cursor_before: cursorBefore,
        cursor_after: cursorAfter,
        completed_at: new Date(),
      },
    }
  );

  await SyncStaging.deleteMany({ token });

  const checksums = {};
  for (const [tableName, rows] of Object.entries(staged)) {
    checksums[tableName] = rowChecksum(rows);
  }

  return {
    alreadyCommitted: false,
    cursor: cursorAfter,
    rowsApplied,
    checksums,
    cursorBefore,
    conflicts,
  };
}

module.exports = { commitSession, loadStagedRows, rowChecksum };
