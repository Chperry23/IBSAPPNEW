/**
 * Tablet sync client — HTTP protocol to sync-server on master.
 * Falls back to legacy direct-Mongo replication when SYNC_API_URL is unset.
 */
const zlib = require('zlib');
const { promisify } = require('util');
const { SYNC_TABLES, REGISTRY_TABLES, PUSH_SKIP_TABLES, STRING_ID_TABLES } = require('./sync-tables');
const { localIsNewer } = require('../../sync-server/services/lww');
const {
  markChangesSynced,
  pruneStaleChangeLog,
  getSyncCursor,
  setSyncCursor,
  recordChangeForRow,
} = require('../utils/change-journal');
const { backfillTableUuids, backfillStringIdTableUuids, backfillMissingSessionUuids } = require('../utils/ensure-row-uuid');
const { markCustomerRegistryForSync } = require('../utils/registry-version');
const { latestChangesOnly, payloadMatchesLocal } = require('../utils/sync-pull');
const { withoutEmptyNewColumns } = require('../utils/sync-compat');
const { repairEmptyRegistryNames } = require('../utils/registry-name');
const {
  migrateCabinetNamesIntoLocations,
  reconstructPhantomCabinetLocations,
} = require('../utils/migrate-cabinet-locations');

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

function getSyncApiUrl() {
  return (
    process.env.SYNC_API_URL ||
    process.env.SYNC_SERVER_URL ||
    null
  );
}

const REGISTRY_PAGE_SIZE = 20000;

function runSql(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function onRun(err) {
      if (err) reject(err);
      else resolve(this);
    });
  });
}

function rowSample(table, row) {
  if (!row) return null;
  const pick = ['id', 'uuid', 'username', 'session_name', 'name', 'customer_id', 'pm_session_id', 'session_id'];
  const out = {};
  for (const k of pick) {
    if (row[k] != null && String(row[k]).trim() !== '') out[k] = row[k];
  }
  return Object.keys(out).length ? out : { uuid: row.uuid };
}

function summarizeChangeset(tables) {
  const byTable = {};
  let totalRows = 0;
  let totalBytes = 0;
  for (const [table, rows] of Object.entries(tables)) {
    if (!rows?.length) continue;
    const bytes = Buffer.byteLength(JSON.stringify(rows), 'utf8');
    totalRows += rows.length;
    totalBytes += bytes;
    byTable[table] = { rows: rows.length, kb: Math.round(bytes / 1024), sample: rowSample(table, rows[0]) };
  }
  return { byTable, totalRows, totalBytes };
}

function logPushPlan(tables, chunks) {
  const { byTable, totalRows, totalBytes } = summarizeChangeset(tables);
  const mb = Math.round((totalBytes / 1024 / 1024) * 10) / 10;
  console.log(`📤 Push plan: ${totalRows.toLocaleString()} rows, ~${mb} MB, ${chunks.length} chunk(s)`);
  for (const [table, info] of Object.entries(byTable).sort((a, b) => b[1].rows - a[1].rows)) {
    console.log(
      `   • ${table}: ${info.rows.toLocaleString()} row(s), ~${info.kb} KB — e.g. ${JSON.stringify(info.sample)}`
    );
  }
}

function logChunkUpload(chunkIndex, totalChunks, chunk) {
  const parts = Object.entries(chunk)
    .filter(([, rows]) => rows?.length)
    .map(([table, rows]) => `${table}:${rows.length}`)
    .join(', ');
  const bytes = Buffer.byteLength(JSON.stringify({ tables: chunk }), 'utf8');
  console.log(`   📦 chunk ${chunkIndex + 1}/${totalChunks} (~${Math.round(bytes / 1024)} KB): ${parts || 'empty'}`);
}

/**
 * Split rows into upload chunks of at most maxBytes of JSON.
 * Sizes are added up per row; re-serializing the whole chunk for every row was quadratic.
 */
function chunkObject(obj, maxBytes) {
  const tables = { ...obj };
  const chunks = [];
  let current = {};
  let currentBytes = 2; // {}

  for (const [table, rows] of Object.entries(tables)) {
    if (!rows?.length) continue;
    const keyBytes = Buffer.byteLength(JSON.stringify(table), 'utf8') + 4; // "t":[],
    for (const row of rows) {
      const rowBytes = Buffer.byteLength(JSON.stringify(row), 'utf8') + 1; // trailing comma
      const startsTable = !current[table];
      const addBytes = rowBytes + (startsTable ? keyBytes : 0);
      if (currentBytes + addBytes > maxBytes && Object.keys(current).length > 0) {
        chunks.push(current);
        current = {};
        currentBytes = 2;
      }
      if (!current[table]) {
        current[table] = [];
        currentBytes += keyBytes;
      }
      current[table].push(row);
      currentBytes += rowBytes;
    }
  }
  if (Object.keys(current).length > 0) chunks.push(current);
  if (chunks.length === 0 && Object.keys(tables).length > 0) chunks.push(tables);
  return chunks;
}

class SyncClient {
  constructor(localDb, legacyReplication = null) {
    this.localDb = localDb;
    this.legacy = legacyReplication;
    this.baseUrl = getSyncApiUrl()?.replace(/\/$/, '');
  }

  isEnabled() {
    return !!this.baseUrl;
  }

  async tableColumns(tableName) {
    if (this.legacy?.getTableColumnNames) return this.legacy.getTableColumnNames(tableName);
    if (!this._columnCache) this._columnCache = new Map();
    if (!this._columnCache.has(tableName)) {
      const cols = await this.localDb.prepare(`PRAGMA table_info(${tableName})`).all([]);
      this._columnCache.set(tableName, cols.map((c) => c.name));
    }
    return this._columnCache.get(tableName);
  }

  async getDeviceId() {
    if (this.legacy) return this.legacy.getOrCreateDeviceId();
    const row = await this.localDb
      .prepare(`SELECT value FROM sync_metadata WHERE key = 'device_id'`)
      .get([]);
    return row?.value || 'unknown_device';
  }

  async fetchJson(path, options = {}) {
    const url = `${this.baseUrl}${path}`;
    const res = await fetch(url, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...(options.headers || {}),
      },
    });
    const buf = Buffer.from(await res.arrayBuffer());
    let text;
    // Node fetch may auto-decompress while leaving Content-Encoding: gzip — detect by magic bytes
    if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
      text = (await gunzip(buf)).toString('utf8');
    } else {
      text = buf.toString('utf8');
    }
    let body;
    try {
      body = JSON.parse(text);
    } catch (e) {
      throw new Error(`Invalid JSON from ${path}: ${text.slice(0, 120)}`);
    }
    if (!res.ok) {
      throw new Error(`${path}: ${body.error || `HTTP ${res.status}`}`);
    }
    return body;
  }

  /**
   * PUT one upload chunk. Chunks are gzipped (JSON shrinks 5-10x) and sent as
   * octet-stream so the server's upload route unzips them. An older server
   * that cannot read gzip gets the same chunk as plain JSON instead.
   */
  async uploadChunk(token, index, body) {
    const url = `${this.baseUrl}/sync/upload/${token}/${index}`;
    const send = async (gzipped) => {
      const res = await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': gzipped ? 'application/octet-stream' : 'application/json' },
        body: gzipped ? await gzip(Buffer.from(body, 'utf8')) : body,
      });
      const buf = Buffer.from(await res.arrayBuffer());
      let json;
      try {
        json = JSON.parse(buf.toString('utf8'));
      } catch (_) {
        json = { success: false, error: `HTTP ${res.status}` };
      }
      return { ...json, __ok: res.ok, __status: res.status };
    };
    if (!this.uploadGzipUnsupported) {
      const result = await send(true);
      const unreadable = !result.__ok && /JSON|Unexpected token|unexpected end/i.test(String(result.error || ''));
      if (!unreadable) return result;
      console.log('📤 Server did not accept a gzipped chunk; sending uncompressed for this sync');
      this.uploadGzipUnsupported = true;
    }
    return send(false);
  }

  async testConnection() {
    if (!this.isEnabled()) {
      return { success: false, mode: 'legacy', error: 'SYNC_API_URL not configured' };
    }
    try {
      const health = await this.fetchJson('/health');
      return {
        success: health.status === 'ok',
        mode: 'sync-api',
        server_version: health.server_version,
        url: this.baseUrl,
      };
    } catch (err) {
      return { success: false, mode: 'sync-api', error: err.message, url: this.baseUrl };
    }
  }

  async buildFullChangeset() {
    // synced=0 scan is authoritative; journal can have 100k+ stale rows from registry imports.
    const tables = {};
    const journalIds = [];

    for (const tableName of SYNC_TABLES) {
      if (PUSH_SKIP_TABLES.includes(tableName)) continue;
      const rows = await this.localDb
        .prepare(
          `SELECT * FROM ${tableName} WHERE synced = 0 AND uuid IS NOT NULL AND TRIM(uuid) != ''`
        )
        .all([]);
      if (rows.length) tables[tableName] = rows.map((row) => withoutEmptyNewColumns(tableName, row));
    }

    if (Object.keys(tables).length > 0) {
      const pushedUuids = new Set();
      for (const t of Object.values(tables)) {
        for (const r of t) pushedUuids.add(r.uuid);
      }
      const pending = await this.localDb
        .prepare(`SELECT id, row_uuid FROM change_log WHERE synced_at IS NULL`)
        .all([]);
      for (const entry of pending) {
        if (pushedUuids.has(entry.row_uuid)) journalIds.push(entry.id);
      }
    }

    return { tables, journalIds };
  }

  /**
   * Registry rows without a uuid were never uploaded: give them one and queue them.
   * Rows that already have a uuid are left alone, so unchanged machines are not resent.
   */
  async repairRegistryBeforePush() {
    const customerIds = new Set();

    for (const table of REGISTRY_TABLES) {
      const rows = await this.localDb
        .prepare(
          `SELECT DISTINCT customer_id as id FROM ${table}
           WHERE customer_id IS NOT NULL AND (uuid IS NULL OR TRIM(uuid) = '')`
        )
        .all([]);
      rows.forEach((r) => customerIds.add(r.id));
    }

    for (const id of customerIds) {
      await markCustomerRegistryForSync(this.localDb, id);
    }
    return customerIds.size;
  }

  async push(onProgress) {
    if (!this.isEnabled()) {
      if (!this.legacy) throw new Error('No sync API URL and no legacy replication');
      return this.legacy.pushToMaster();
    }

    const deviceId = await this.getDeviceId();
    if (onProgress) onProgress({ phase: 'prepare', detail: 'Preparing local changes…' });
    const locMigrate = await migrateCabinetNamesIntoLocations(this.localDb);
    if (locMigrate.copied > 0 || locMigrate.backfilledUuid > 0) {
      console.log(
        `📍 Before upload: migrated ${locMigrate.copied} location(s), uuid backfill ${locMigrate.backfilledUuid}`
      );
    }
    const phantom = await reconstructPhantomCabinetLocations(this.localDb);
    if (phantom.inserted > 0) {
      console.log(`📍 Before upload: reconstructed ${phantom.inserted} missing location row(s)`);
    }
    await backfillTableUuids(this.localDb, 'session_node_maintenance');
    await backfillTableUuids(this.localDb, 'session_diagnostics');
    for (const tableName of ['cabinets', 'cabinet_locations', 'session_ii_documents']) {
      const n = await backfillStringIdTableUuids(this.localDb, tableName);
      if (n > 0) console.log(`🔧 Backfilled uuid on ${n} ${tableName} row(s) (id → uuid)`);
    }
    const sessionUuids = await backfillMissingSessionUuids(this.localDb);
    if (sessionUuids > 0) {
      console.log(`🔧 Assigned uuid to ${sessionUuids} session(s) missing sync uuid before upload`);
    }
    for (const tableName of ['customers', 'nodes', 'customer_metric_history']) {
      const n = await backfillTableUuids(this.localDb, tableName);
      if (n > 0) console.log(`🔧 Backfilled uuid on ${n} ${tableName} row(s) before upload`);
    }
    const repaired = await this.repairRegistryBeforePush();
    if (repaired > 0) {
      console.log(`🔧 Repaired registry sync flags for ${repaired} customer(s) before upload`);
    }
    const namesFixed = await repairEmptyRegistryNames(this.localDb, { recordChangeForRow });
    if (namesFixed > 0) {
      console.log(`🔧 Assigned names to ${namesFixed} registry row(s) with blank name before upload`);
    }
    const pruned = await pruneStaleChangeLog(this.localDb);
    if (pruned > 0) {
      console.log(`🔧 Pruned ${pruned.toLocaleString()} stale change_log entry(ies) (row already synced=1)`);
    }
    const cursor = await getSyncCursor(this.localDb);
    console.log('📤 Building push changeset from local DB...');
    const buildStart = Date.now();
    let { tables, journalIds } = await this.buildFullChangeset();
    for (const skip of PUSH_SKIP_TABLES) {
      if (tables[skip]?.length) {
        console.log(`📤 Skipping ${skip}: ${tables[skip].length} row(s) (master-owned, not uploaded)`);
        delete tables[skip];
      }
    }
    const rowCount = Object.values(tables).reduce((n, r) => n + r.length, 0);
    console.log(`📤 Changeset built in ${Date.now() - buildStart}ms (${rowCount.toLocaleString()} rows, ${journalIds.length} journal entries)`);

    if (rowCount === 0) {
      console.log('📤 Nothing to upload — all rows synced');
      return { success: true, totalPushed: 0, message: 'Nothing to upload', mode: 'sync-api' };
    }

    const begin = await this.fetchJson('/sync/begin', {
      method: 'POST',
      body: JSON.stringify({ device_id: deviceId, cursor, direction: 'upload' }),
    });

    const token = begin.token;
    const maxBytes = begin.chunk_max_bytes || 512 * 1024;
    const chunks = chunkObject(tables, maxBytes);
    logPushPlan(tables, chunks);
    console.log(`📤 Upload session ${token} (cursor ${cursor}, server v${begin.server_version ?? '?'})`);

    for (let i = 0; i < chunks.length; i++) {
      logChunkUpload(i, chunks.length, chunks[i]);
      const body = JSON.stringify({ tables: chunks[i] });
      const json = await this.uploadChunk(token, i, body);
      const res = { ok: json.__ok, status: json.__status };
      if (!res.ok || !json.success) {
        const chunkDetail = Object.entries(chunks[i] || {})
          .filter(([, rows]) => rows?.length)
          .map(([t, rows]) => `${t}:${rows.length}`)
          .join(', ');
        throw new Error(
          `Chunk ${i + 1}/${chunks.length} upload failed (${chunkDetail}): ${json.error || `HTTP ${res.status}`}`
        );
      }
      if (onProgress) onProgress({ phase: 'upload', chunk: i + 1, total: chunks.length });
    }

    console.log(`📤 Committing ${rowCount.toLocaleString()} staged row(s)...`);
    const commit = await this.fetchJson(`/sync/commit/${token}`, { method: 'POST' });
    const conflicts = commit.conflicts || [];
    const conflictKeys = new Set(conflicts.map((c) => `${c.table}|${c.uuid}`));
    console.log(
      `✅ Push committed: ${commit.rows_applied ?? rowCount} row(s) applied, cursor → ${commit.cursor ?? '?'}` +
        (conflicts.length ? `, ${conflicts.length} kept local (cloud was newer)` : '')
    );
    if (onProgress) onProgress({ phase: 'commit', done: true });

    const markStarted = Date.now();
    let marked = 0;
    console.log(`📝 Marking ${rowCount.toLocaleString()} local row(s) as synced...`);
    for (const [tableName, rows] of Object.entries(tables)) {
      const uuids = rows
        .filter((row) => !conflictKeys.has(`${tableName}|${row.uuid}`))
        .map((row) => row.uuid)
        .filter(Boolean);
      const chunkSize = 400;
      for (let i = 0; i < uuids.length; i += chunkSize) {
        const slice = uuids.slice(i, i + chunkSize);
        const placeholders = slice.map(() => '?').join(',');
        await this.localDb
          .prepare(`UPDATE ${tableName} SET synced = 1 WHERE uuid IN (${placeholders})`)
          .run(slice);
        marked += slice.length;
        if (onProgress) onProgress({ phase: 'commit', marked, total: rowCount });
      }
    }
    if (journalIds.length) await markChangesSynced(this.localDb, journalIds);
    console.log(`📝 Local rows marked synced (${marked.toLocaleString()}) in ${Date.now() - markStarted}ms`);
    // Do NOT markAllPendingJournalSynced — that cleared journal for rows never uploaded.

    const conflictNote = conflicts.length
      ? ` ${conflicts.length} older edit(s) were not uploaded because the cloud copy is newer.`
      : '';
    return {
      success: true,
      totalPushed: commit.rows_applied ?? rowCount,
      totalConflicts: conflicts.length,
      conflicts,
      cursor: commit.cursor,
      mode: 'sync-api',
      message: `Uploaded ${commit.rows_applied ?? rowCount} records via sync API.${conflictNote}`,
    };
  }

  async applyChange(change) {
    const { table_name, operation, payload, uuid } = change;
    if (!payload && !uuid) return { action: 'skipped' };
    if (!SYNC_TABLES.includes(table_name)) return { action: 'skipped' };

    let row = payload || {};
    let existing = null;
    if (uuid) {
      existing = await this.localDb
        .prepare(`SELECT rowid AS _rowid, * FROM ${table_name} WHERE uuid = ?`)
        .get([uuid]);
      if (
        existing &&
        operation !== 'delete' &&
        Number(existing.synced) === 1 &&
        payloadMatchesLocal(existing, row)
      ) {
        return { action: 'unchanged' };
      }
      if (existing && localIsNewer(existing.updated_at, row.updated_at)) {
        await this.localDb
          .prepare(`UPDATE ${table_name} SET synced = 0 WHERE uuid = ?`)
          .run([uuid]);
        console.log(
          `📥 Kept local ${table_name} ${uuid} — it is newer than the cloud copy`
        );
        return { action: 'conflict', reason: 'local_newer' };
      }
    }

    if (table_name === 'cabinets' && operation !== 'delete' && uuid) {
      const { incomingWouldWipeReadings } = require('../utils/cabinet-readings');
      const localCab = await this.localDb
        .prepare(
          `SELECT power_supplies, distribution_blocks, diodes FROM cabinets WHERE uuid = ?`
        )
        .get([uuid]);
      if (localCab && incomingWouldWipeReadings(localCab, row)) {
        await this.localDb
          .prepare(`UPDATE cabinets SET synced = 0 WHERE uuid = ?`)
          .run([uuid]);
        console.log(
          `📥 Kept local cabinet readings (${uuid}). The cloud copy has no voltage readings, so this download did not replace them.`
        );
        return { action: 'conflict', reason: 'kept_local_readings' };
      }
    }

    if (operation === 'delete') {
      await this.localDb
        .prepare(
          `UPDATE ${table_name} SET deleted = 1, synced = 1, updated_at = CURRENT_TIMESTAMP WHERE uuid = ?`
        )
        .run([uuid]);
      return { action: 'deleted' };
    }

    if (uuid && !STRING_ID_TABLES.has(table_name)) {
      row = { ...row, id: await this.localIdForIncoming(table_name, uuid, existing, row.id) };
    }

    if (this.legacy?.mergeRecordFromMaster) {
      const mongoRecord = { ...row, _id: row.id ?? row._id, uuid };
      const result = await this.legacy.mergeRecordFromMaster(table_name, mongoRecord, { bootstrap: false });
      return result;
    }

    // A newer tablet may send columns this database does not have yet.
    const known = new Set(await this.tableColumns(table_name));
    const cols = Object.keys(row).filter((k) => k !== 'id' && (!known.size || known.has(k)));
    if (existing) {
      const sets = cols.map((c) => `${c} = ?`).join(', ');
      await this.localDb
        .prepare(
          `UPDATE ${table_name} SET ${sets}, synced = 1, updated_at = CURRENT_TIMESTAMP WHERE uuid = ?`
        )
        .run([...cols.map((c) => row[c]), uuid]);
      return { action: 'updated' };
    }

    // Text-id tables (sessions, cabinets, ...) use the cloud id as their key; keep it on insert.
    const keepId = STRING_ID_TABLES.has(table_name) && row.id != null && String(row.id).trim() !== '';
    const insertCols = ['uuid', ...(keepId ? ['id'] : []), ...cols.filter((c) => c !== 'uuid')];
    const placeholders = insertCols.map(() => '?').join(', ');
    await this.localDb
      .prepare(
        `INSERT INTO ${table_name} (${insertCols.join(', ')}, synced, updated_at)
         VALUES (${placeholders}, 1, CURRENT_TIMESTAMP)`
      )
      .run(insertCols.map((c) => row[c]));
    return { action: 'inserted' };
  }

  /**
   * Numeric ids are local to each tablet, so the id in a cloud payload can belong to a
   * different row here. Writing by that id replaced the unrelated row. Use the row that
   * has this uuid; for a new row keep the cloud id only when it is free.
   */
  async localIdForIncoming(tableName, uuid, existing, incomingId) {
    if (existing) {
      if (existing.id != null) return existing.id;
      await this.localDb
        .prepare(`UPDATE ${tableName} SET id = ? WHERE rowid = ?`)
        .run([existing._rowid, existing._rowid]);
      return existing._rowid;
    }
    if (incomingId != null && String(incomingId).trim() !== '') {
      const owner = await this.localDb
        .prepare(`SELECT uuid FROM ${tableName} WHERE id = ?`)
        .get([incomingId]);
      if (!owner) return incomingId;
    }
    return this.nextFreeId(tableName);
  }

  /** null lets SQLite assign the id; older TEXT-id tables need an explicit one. */
  async nextFreeId(tableName) {
    if (!this._integerPkTables) this._integerPkTables = new Map();
    if (!this._integerPkTables.has(tableName)) {
      const cols = await this.localDb.prepare(`PRAGMA table_info(${tableName})`).all([]);
      const idCol = cols.find((c) => c.name === 'id');
      this._integerPkTables.set(
        tableName,
        !!idCol && Number(idCol.pk) === 1 && String(idCol.type).toUpperCase() === 'INTEGER'
      );
    }
    if (this._integerPkTables.get(tableName)) return null;
    const row = await this.localDb
      .prepare(`SELECT MAX(CAST(id AS INTEGER)) AS m, MAX(rowid) AS r FROM ${tableName}`)
      .get([]);
    return Math.max(Number(row?.m) || 0, Number(row?.r) || 0) + 1;
  }

  async applyRegistryManifestVersions(manifest) {
    let updated = 0;
    for (const entry of manifest || []) {
      const result = await this.localDb
        .prepare(
          `UPDATE customers SET registry_version = ?, synced = 1
           WHERE id = ? OR uuid = ?`
        )
        .run([entry.registry_version ?? 0, entry.customer_id, entry.customer_uuid]);
      if (result?.changes > 0) updated += 1;
    }
    return { updated };
  }

  async buildBootstrapCustomerIdMap() {
    const customers = await this.localDb
      .prepare(`SELECT id, uuid FROM customers WHERE COALESCE(deleted, 0) != 1`)
      .all([]);
    const map = new Map();
    for (const row of customers) {
      map.set(String(row.id), row.id);
      map.set(Number(row.id), row.id);
      if (row.uuid) map.set(`uuid:${row.uuid}`, row.id);
    }
    if (this.legacy?.isConnected) {
      try {
        const Customer = this.legacy.modelMap?.customers;
        if (Customer) {
          for (const row of customers) {
            if (!row.uuid) continue;
            const masterCust = await Customer.findOne({ uuid: row.uuid }).select('_id').lean();
            if (masterCust?._id != null) {
              map.set(String(masterCust._id), row.id);
              map.set(Number(masterCust._id), row.id);
            }
          }
        }
      } catch (err) {
        console.warn(`   ⚠️  Customer id map (mongo): ${err.message}`);
      }
    }
    return map;
  }

  resolveBootstrapCustomerId(customerMap, masterCustomerId) {
    if (masterCustomerId == null) return masterCustomerId;
    return (
      customerMap.get(String(masterCustomerId)) ??
      customerMap.get(Number(masterCustomerId)) ??
      masterCustomerId
    );
  }

  async bulkInsertRegistryRows(tableName, mongoRows, customerMap) {
    if (!mongoRows.length) return 0;
    const columnNames = await this.legacy.getTableColumnNames(tableName);
    const BATCH_SIZE = 250;
    const placeholders = `(${columnNames.map(() => '?').join(', ')})`;

    await runSql(this.localDb, 'BEGIN IMMEDIATE');
    try {
      for (let offset = 0; offset < mongoRows.length; offset += BATCH_SIZE) {
        const batch = mongoRows.slice(offset, offset + BATCH_SIZE);
        const valueSets = [];
        const params = [];
        for (const mongoRow of batch) {
          const row = this.legacy.convertMongoToSQLite(mongoRow);
          row.synced = 1;
          row.deleted = row.deleted ?? 0;
          if (row.customer_id != null) {
            row.customer_id = this.resolveBootstrapCustomerId(customerMap, row.customer_id);
          }
          valueSets.push(placeholders);
          for (const col of columnNames) {
            params.push(Object.prototype.hasOwnProperty.call(row, col) ? row[col] : null);
          }
        }
        const sql = `INSERT OR REPLACE INTO ${tableName} (${columnNames.join(', ')}) VALUES ${valueSets.join(', ')}`;
        await runSql(this.localDb, sql, params);
      }
      await runSql(this.localDb, 'COMMIT');
    } catch (err) {
      await runSql(this.localDb, 'ROLLBACK');
      throw err;
    }
    return mongoRows.length;
  }

  async bulkBootstrapRegistry(onProgress) {
    const startMs = Date.now();
    let totalRows = 0;
    const now = new Date().toISOString();
    const customerMap = await this.buildBootstrapCustomerIdMap();

    for (let ti = 0; ti < REGISTRY_TABLES.length; ti++) {
      const tableName = REGISTRY_TABLES[ti];
      const tableStart = Date.now();
      let skip = 0;
      const allRows = [];
      let total = 0;

      while (true) {
        const page = await this.fetchJson(
          `/sync/registry-table/${tableName}?skip=${skip}&limit=${REGISTRY_PAGE_SIZE}&gzip=1`
        );
        total = page.total ?? 0;
        const rows = page.rows || [];
        allRows.push(...rows);
        if (onProgress) {
          onProgress({
            phase: 'registry',
            table: tableName,
            tableIndex: ti + 1,
            tableTotal: REGISTRY_TABLES.length,
            fetched: allRows.length,
            total,
          });
        }
        if (!page.hasMore || rows.length === 0) break;
        skip += rows.length;
      }

      if (allRows.length === 0) {
        if (this.legacy?.setLastSyncTime) await this.legacy.setLastSyncTime(tableName, now);
        continue;
      }

      await this.bulkInsertRegistryRows(tableName, allRows, customerMap);

      if (this.legacy?.setLastSyncTime) await this.legacy.setLastSyncTime(tableName, now);
      totalRows += allRows.length;
      console.log(
        `   📦 Registry bulk ${tableName}: ${allRows.length} rows in ${Date.now() - tableStart}ms`
      );
    }

    console.log(`   📦 Registry bulk total: ${totalRows} rows in ${Date.now() - startMs}ms`);
    return totalRows;
  }

  async pullRegistrySnapshots(manifest) {
    if (!manifest?.length) return { updated: 0 };
    let updated = 0;

    for (const entry of manifest) {
      const local = await this.localDb
        .prepare(`SELECT id, registry_version FROM customers WHERE uuid = ? OR id = ?`)
        .get([entry.customer_uuid, entry.customer_id]);
      if (!local) continue;
      const localVer = local.registry_version ?? 0;
      const remoteVer = entry.registry_version ?? 0;
      if (remoteVer <= localVer) continue;

      const snapRes = await this.fetchJson(`/sync/registry/${entry.customer_id}?gzip=1`);
      const snapshot = snapRes.snapshot || snapRes;
      const counts = { written: 0, unchanged: 0, keptLocal: 0, removed: 0 };

      for (const table of REGISTRY_TABLES) {
        const rows = snapshot.tables?.[table] || [];
        const columns = new Set(await this.tableColumns(table));
        const localRows = await this.localDb
          .prepare(`SELECT rowid AS row_key, * FROM ${table} WHERE customer_id = ?`)
          .all([local.id]);
        const localByUuid = new Map();
        for (const row of localRows) {
          if (row.uuid && !localByUuid.has(row.uuid)) localByUuid.set(row.uuid, row);
        }
        const seen = new Set();

        for (const mongoRow of rows) {
          const sqliteRow = this.legacy
            ? this.legacy.convertMongoToSQLite(mongoRow)
            : { ...mongoRow, id: mongoRow._id };
          sqliteRow.customer_id = local.id;
          sqliteRow.deleted = 0;
          sqliteRow.synced = 1;
          if (sqliteRow.uuid) seen.add(sqliteRow.uuid);
          const existing = sqliteRow.uuid ? localByUuid.get(sqliteRow.uuid) : null;
          const cols = Object.keys(sqliteRow).filter((k) => k !== 'id' && columns.has(k));

          if (existing) {
            if (Number(existing.synced) === 0 && localIsNewer(existing.updated_at, sqliteRow.updated_at)) {
              counts.keptLocal += 1;
              continue;
            }
            if (Number(existing.deleted || 0) !== 1 && payloadMatchesLocal(existing, sqliteRow)) {
              counts.unchanged += 1;
              continue;
            }
            const sets = cols.map((c) => `${c} = ?`).join(', ');
            await this.localDb
              .prepare(`UPDATE ${table} SET ${sets} WHERE uuid = ?`)
              .run([...cols.map((c) => sqliteRow[c]), sqliteRow.uuid]);
          } else {
            const ph = cols.map(() => '?').join(', ');
            await this.localDb
              .prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${ph})`)
              .run(cols.map((c) => sqliteRow[c]));
          }
          counts.written += 1;
        }

        // Not in the cloud registry anymore. Rows still waiting to upload are left alone.
        const gone = localRows
          .filter((row) => Number(row.deleted || 0) !== 1 && Number(row.synced) !== 0)
          .filter((row) => !row.uuid || !seen.has(row.uuid))
          .map((row) => row.row_key);
        for (let i = 0; i < gone.length; i += 500) {
          const slice = gone.slice(i, i + 500);
          await this.localDb
            .prepare(
              `UPDATE ${table} SET deleted = 1, synced = 1 WHERE rowid IN (${slice.map(() => '?').join(',')})`
            )
            .run(slice);
        }
        counts.removed += gone.length;
      }
      console.log(
        `📥 Registry refresh customer ${local.id}: ${counts.written} saved, ${counts.unchanged} unchanged, ` +
          `${counts.removed} removed, ${counts.keptLocal} newer here`
      );
      await this.localDb
        .prepare(`UPDATE customers SET registry_version = ?, synced = 1 WHERE id = ?`)
        .run([remoteVer, local.id]);
      updated += 1;
    }
    return { updated };
  }

  async pull(onProgress) {
    if (!this.isEnabled()) {
      if (!this.legacy) throw new Error('No sync API URL and no legacy replication');
      return this.legacy.pullFromMaster();
    }

    const deviceId = await this.getDeviceId();
    if (onProgress) onProgress({ phase: 'pull', pulled: 0, detail: 'Checking cloud for changes…' });

    // Fresh install: sync_changes only has incremental uploads, not a full snapshot.
    // Pull entire cloud DB first when there are no customers/sessions/cabinets yet.
    if (this.legacy && (await this.legacy.localEmptyForBootstrap())) {
      console.log('📥 Fresh install — full cloud bootstrap (sync API mode)...');
      // Remove orphan rows from a mistaken incremental-only pull (no customers/sessions yet)
      await this.localDb.prepare('DELETE FROM session_node_maintenance').run([]);
      await this.localDb.prepare('DELETE FROM customer_metric_history').run([]);
      await this.localDb.prepare('DELETE FROM change_log').run([]);
      const connected = await this.legacy.connectToMongoDB();
      if (!connected) {
        return {
          success: false,
          error: 'Cannot reach MongoDB for initial download — check network/VPN.',
          mode: 'sync-api+bootstrap',
        };
      }
      const bootstrapStart = Date.now();
      const bootstrap = await this.legacy.pullFromMaster({
        bootstrap: true,
        skipTables: [...REGISTRY_TABLES],
      });
      if (!bootstrap.success) {
        return { ...bootstrap, mode: 'sync-api+bootstrap' };
      }
      const pmMs = Date.now() - bootstrapStart;

      const registryStart = Date.now();
      const registryRows = await this.bulkBootstrapRegistry(onProgress);
      const registryMs = Date.now() - registryStart;

      await this.localDb.prepare('DELETE FROM change_log').run([]);

      const health = await this.fetchJson('/health');
      const manifestResult = await this.fetchJson('/sync/changes?since=0&limit=1');
      const registryVersions = await this.applyRegistryManifestVersions(
        manifestResult.registry_manifest
      );
      const newCursor = health.server_version ?? manifestResult.current ?? 0;
      await setSyncCursor(this.localDb, newCursor);
      await this.fetchJson('/sync/ack', {
        method: 'POST',
        body: JSON.stringify({ device_id: deviceId, cursor: newCursor }),
      });

      const totalPulled = (bootstrap.totalPulled ?? 0) + registryRows;
      const totalMs = Date.now() - bootstrapStart;
      return {
        success: true,
        totalPulled,
        cursor: newCursor,
        mode: 'sync-api+bootstrap',
        registryUpdated: registryVersions.updated,
        pmMs,
        registryMs,
        totalMs,
        message: `First-time download: ${totalPulled} records (PM ${pmMs}ms + registry ${registryMs}ms)`,
      };
    }

    const since = await getSyncCursor(this.localDb);
    let totalPulled = 0;
    let totalConflicts = 0;
    let totalUnchanged = 0;
    let totalDuplicates = 0;
    let cursor = since;
    let hasMore = true;
    let lastResult = null;
    const pullStarted = Date.now();
    if (this.legacy?.beginPullRun) this.legacy.beginPullRun();

    while (hasMore) {
      if (onProgress) {
        onProgress({
          phase: 'fetch',
          pulled: totalPulled,
          detail: 'Asking the cloud for the next batch…',
        });
      }
      console.log(`📥 Asking cloud for changes after cursor ${cursor}…`);
      const fetchStarted = Date.now();
      const result = await this.fetchJson(`/sync/changes?since=${cursor}&gzip=1`);
      const fetchMs = Date.now() - fetchStarted;
      lastResult = result;
      const allChanges = result.changes || [];
      hasMore = !!result.hasMore;
      const { kept: changes, skipped } = latestChangesOnly(allChanges);
      totalDuplicates += skipped;
      console.log(
        `📥 Cloud sent ${allChanges.length} change(s) in ${fetchMs}ms (hasMore=${hasMore}).` +
          (skipped ? ` ${skipped} were older copies of the same row.` : '') +
          ' Saving them locally…'
      );

      const applyStarted = Date.now();
      let pageUnchanged = 0;
      // One transaction per page: thousands of single-row commits are the slow part
      // of a download. Rows already applied are kept if a later row fails.
      const inTransaction = changes.length > 1
        && await runSql(this.localDb, 'BEGIN IMMEDIATE').then(() => true, () => false);
      try {
        for (let i = 0; i < changes.length; i++) {
          const change = changes[i];
          const applied = await this.applyChange(change);
          if (applied?.action === 'conflict') totalConflicts += 1;
          else if (applied?.action === 'unchanged') {
            totalUnchanged += 1;
            pageUnchanged += 1;
          } else totalPulled += 1;
          if (onProgress && (i === 0 || (i + 1) % 25 === 0 || i === changes.length - 1)) {
            onProgress({
              phase: 'pull',
              pulled: totalPulled,
              batchSaved: i + 1,
              batchTotal: changes.length,
              cursor,
            });
          }
        }
      } finally {
        if (inTransaction) await runSql(this.localDb, 'COMMIT').catch(() => {});
      }
      for (const change of allChanges) {
        cursor = Math.max(cursor, Number(change.server_version) || 0);
      }
      // Resume here if a later page fails.
      if (allChanges.length) await setSyncCursor(this.localDb, cursor);
      const applyMs = Date.now() - applyStarted;
      const rate = applyMs > 0 ? Math.round((changes.length * 1000) / applyMs) : changes.length;
      console.log(
        `📥 Saved page in ${applyMs}ms (${rate} rows/s, ${pageUnchanged} already up to date), cursor → ${cursor}`
      );

      if (allChanges.length === 0) hasMore = false;
    }

    const registryStarted = Date.now();
    const registry = await this.pullRegistrySnapshots(lastResult?.registry_manifest);
    if (registry.updated) {
      console.log(
        `📥 Registry refresh for ${registry.updated} customer(s) in ${Date.now() - registryStarted}ms`
      );
    }
    // Never move past the last change actually received. A commit reserves its
    // version numbers before all of its rows are written, so the cloud's
    // current number can be ahead of rows this tablet has not seen yet.
    const newCursor = cursor;
    await setSyncCursor(this.localDb, newCursor);
    console.log(
      `📥 Download finished in ${Math.round((Date.now() - pullStarted) / 1000)}s: ` +
        `${totalPulled} saved, ${totalUnchanged} already up to date, ` +
        `${totalDuplicates} older copies skipped, ${totalConflicts} kept local`
    );

    await this.fetchJson('/sync/ack', {
      method: 'POST',
      body: JSON.stringify({ device_id: deviceId, cursor: newCursor }),
    });

    try {
      const { activateDueScheduledSessions } = require('../utils/session-schedule');
      const opened = await activateDueScheduledSessions(this.localDb);
      if (opened) console.log(`📥 Opened ${opened} downloaded scheduled PM session(s) that are now within a week`);
    } catch (err) {
      console.warn('Could not open scheduled sessions after download:', err.message);
    }

    // Legacy timestamp pull only when explicitly requested. Normal tablets use the server cursor.
    let legacyReconciled = 0;
    if (this.legacy && process.env.SYNC_USE_LEGACY === '1') {
      try {
        const connected = await this.legacy.connectToMongoDB();
        if (connected) {
          console.log('📥 Sync API pull done — reconciling with Mongo for tables outside sync_changes...');
          const legacyPull = await this.legacy.pullFromMaster();
          if (legacyPull?.success) {
            legacyReconciled = legacyPull.totalPulled ?? 0;
            totalPulled += legacyReconciled;
          }
        }
      } catch (e) {
        console.warn('⚠️  Mongo reconciliation pull skipped:', e.message);
      }
    }

    const upToDateNote = totalUnchanged > 0 ? `, ${totalUnchanged} already up to date` : '';
    return {
      success: true,
      totalPulled,
      totalConflicts,
      totalUnchanged,
      cursor: newCursor,
      mode: 'sync-api',
      registryUpdated: registry.updated,
      legacyReconciled,
      message: legacyReconciled > 0
        ? `Pulled ${totalPulled} records (sync API + ${legacyReconciled} from Mongo, cursor ${newCursor})`
        : `Pulled ${totalPulled} changes${upToDateNote} (cursor ${newCursor})`,
    };
  }

  async fullSync(onProgress) {
    // Prefer upload-first when local work is pending so a pull cannot mark
    // local-wins conflicts as "synced" without ever uploading them.
    let pending = 0;
    if (this.legacy?.countTotalUnsynced) {
      try {
        pending = await this.legacy.countTotalUnsynced();
      } catch (_) {
        pending = 0;
      }
    } else {
      try {
        for (const tableName of SYNC_TABLES) {
          const rows = await this.localDb
            .prepare(`SELECT COUNT(*) AS c FROM ${tableName} WHERE synced = 0 OR synced IS NULL`)
            .get([]);
          pending += rows?.c || 0;
        }
      } catch (_) {
        pending = 0;
      }
    }

    let pushResult;
    let pullResult;
    if (pending > 0) {
      console.log(`🔄 Full sync: ${pending} pending — Upload first, then Download`);
      pushResult = await this.push(onProgress);
      pullResult = await this.pull(onProgress);
    } else {
      console.log('🔄 Full sync: nothing pending — Download first, then Upload');
      pullResult = await this.pull(onProgress);
      pushResult = await this.push(onProgress);
    }

    return {
      success: !!(pullResult.success && pushResult.success),
      totalPulled: pullResult.totalPulled ?? 0,
      totalPushed: pushResult.totalPushed ?? 0,
      totalConflicts: (pullResult.totalConflicts || 0) + (pushResult.totalConflicts || 0),
      order: pending > 0 ? 'push-then-pull' : 'pull-then-push',
      message: pushResult.success && pullResult.success
        ? `Sync complete (↑${pushResult.totalPushed ?? 0} ↓${pullResult.totalPulled ?? 0}` +
          `${(pullResult.totalConflicts || 0) + (pushResult.totalConflicts || 0) > 0 ? `, ${(pullResult.totalConflicts || 0) + (pushResult.totalConflicts || 0)} kept local` : ''})`
        : `Sync incomplete: ${[pushResult.error, pullResult.error].filter(Boolean).join('; ') || 'see details'}`,
      pull: pullResult,
      push: pushResult,
      error: pushResult.success && pullResult.success
        ? undefined
        : [pushResult.error, pullResult.error].filter(Boolean).join('; ') || 'Sync incomplete',
    };
  }
}

module.exports = SyncClient;
module.exports.chunkObject = chunkObject;
