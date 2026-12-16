// Tablet <-> master sync engine (Team A). Protocol and conflict policy: docs/SYNC.md.
//
// In short:
//   - identity: every record has a uuid; master documents are keyed by it (_id = uuid). Foreign keys
//     travel as parent uuids and are remapped to local integer ids on pull.
//   - pull: per table, documents whose server_updated_at (assigned by the master with $currentDate)
//     is >= cursor - overlap; applied in one SQLite transaction; the cursor moves only when the whole
//     table applied cleanly.
//   - push: unsynced rows are written with bulkWrite as compare-and-set on the master `rev`; a
//     verification read decides, per record, success / conflict. Local rows are marked synced with a
//     compare-and-set on local_ver, so an edit made during the push stays unsynced.
//   - conflicts: the later edit (updated_at, UTC) wins, ties by rev then device id. Edit vs delete is
//     the same rule (a later edit restores, a later delete deletes). Every conflict is written to
//     sync_conflicts with both versions and returned to the caller.
//   - nothing is ever hard-deleted on either side; deletes are tombstones (deleted=1).
const mongoose = require('mongoose');
const defaultModels = require('../models/mongodb-models');
const S = require('./sync-schema');

const OVERLAP_MS = 2 * 60 * 1000; // re-read window behind the cursor (writes that became visible late)
const PAGE_SIZE = 1000;
const BATCH_SIZE = 500;
const MAX_PUSH_ROUNDS = 3;
const CONNECT_TIMEOUT_MS = 4000;

const NOT_DATA = new Set(['_id', 'id', 'uuid', 'synced', 'local_ver', 'rev', 'server_updated_at', 'sync_token', 'legacy_id', 'merged_into']);
const NOT_COMPARED = new Set([...NOT_DATA, 'created_at', 'updated_at', 'device_id', 'deleted_by']);
const TIMESTAMP_COLS = new Set(['created_at', 'updated_at', 'completed_at', 'assigned_at']);

class SyncError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

function isNetworkError(e) {
  if (!e) return false;
  if (/^Mongo(Network|ServerSelection|NotConnected|TopologyClosed|NetworkTimeout|PoolClosed)/.test(e.name || '')) return true;
  return /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH|connection .*closed|buffering timed out|Client must be connected|not connected/i.test(e.message || '');
}

const inc = (obj, key, n = 1) => { obj[key] = (obj[key] || 0) + n; };
const isUuidString = (v) => typeof v === 'string' && v.length > 0 && !/^\d+$/.test(v);

function norm(v) {
  if (v === null || v === undefined || v === '') return '';
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'boolean') return v ? '1' : '0';
  if (typeof v === 'object') return JSON.stringify(v);
  const s = String(v);
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(s)) return S.toIso(s) || s;
  return s;
}

function toLocalValue(col, v) {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (TIMESTAMP_COLS.has(col)) return S.toIso(v);
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'object') return JSON.stringify(v);
  return v;
}

class EnhancedMergeReplication {
  constructor(localDb, mongoConnectionString, options = {}) {
    this.db = localDb;
    this.mongoConnectionString = mongoConnectionString;
    this.models = options.models || defaultModels;
    this.dataDir = options.dataDir || null;
    this.connected = false;
    this.connecting = null;
    this.lastConnectAttempt = 0;
    this.running = false;
    this.deviceId = null;
    this.syncTables = S.SYNCED_TABLES;
    this.colCache = new Map();
    this.schemaError = null;
    this.ready = S.ensureSyncSchema(localDb)
      .then(() => S.getDeviceId(localDb))
      .then((id) => { this.deviceId = id; })
      .catch((e) => { this.schemaError = e; console.error('Sync schema setup failed:', e); });
    if (mongoose.connection && mongoose.connection.on && !mongoose.connection.__cabinetSyncListeners) {
      mongoose.connection.__cabinetSyncListeners = true;
      mongoose.connection.on('disconnected', () => { for (const fn of EnhancedMergeReplication.listeners) fn(false); });
      mongoose.connection.on('connected', () => { for (const fn of EnhancedMergeReplication.listeners) fn(true); });
    }
    EnhancedMergeReplication.listeners.add((up) => { this.connected = up; });
  }

  // ------------------------------------------------------------------ connection
  async connect() {
    if (this.connected && mongoose.connection.readyState === 1) return;
    if (!this.mongoConnectionString) throw new SyncError('not_configured', 'No master database configured (MONGODB_URI).');
    if (!this.connecting) {
      this.lastConnectAttempt = Date.now();
      this.connecting = (async () => {
        try {
          if (mongoose.connection.readyState !== 1) {
            await mongoose.connect(this.mongoConnectionString, {
              serverSelectionTimeoutMS: CONNECT_TIMEOUT_MS, connectTimeoutMS: CONNECT_TIMEOUT_MS, socketTimeoutMS: 60000,
            });
          }
          this.connected = true;
        } catch (e) {
          this.connected = false;
          throw new SyncError('master_unreachable', `Master database unreachable: ${e.message}`);
        } finally {
          this.connecting = null;
        }
      })();
    }
    return this.connecting;
  }

  // Never awaited by status: kicks off a reconnect at most every 30 s.
  connectInBackground() {
    if (this.connected || this.connecting || this.running || !this.mongoConnectionString) return;
    if (Date.now() - this.lastConnectAttempt < 30000) return;
    this.connect().catch(() => {});
  }

  // Connection test without touching the shared connection's lifecycle (SYNC-12).
  async testConnection() {
    const started = Date.now();
    try {
      await Promise.race([
        (async () => { await this.connect(); await this.models.SyncMeta.findOne({ _id: 'protocol' }).lean(); })(),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timed out')), CONNECT_TIMEOUT_MS + 500)),
      ]);
      return { success: true, connected: true, latencyMs: Date.now() - started, message: 'Master database reachable' };
    } catch (e) {
      if (isNetworkError(e) || e.code === 'master_unreachable' || /timed out/.test(e.message)) this.connected = false;
      return { success: false, connected: false, latencyMs: Date.now() - started, message: e.message };
    }
  }

  // ------------------------------------------------------------------ helpers
  modelFor(table) { return this.models[S.TABLES[table].model]; }

  async cols(table) {
    if (!this.colCache.has(table)) {
      const cols = await S.tableColumns(this.db, table);
      this.colCache.set(table, { list: cols.map((c) => c.name), set: new Set(cols.map((c) => c.name)), info: cols });
    }
    return this.colCache.get(table);
  }

  async presentTables() {
    const present = await S.existingTables(this.db);
    return S.SYNCED_TABLES.filter((t) => present.has(t));
  }

  conflict(r, table, uuid, resolution, detail, localVersion, masterVersion) {
    const strip = (o) => {
      if (!o) return null;
      const c = {};
      for (const [k, v] of Object.entries(o)) if (!k.startsWith('__')) c[k] = v instanceof Date ? v.toISOString() : v;
      return c;
    };
    r.conflicts.push({ table, uuid, resolution, detail });
    r._conflictRows.push([S.nowIso(), r.runId, table, uuid, resolution, detail,
      JSON.stringify(strip(localVersion)), JSON.stringify(strip(masterVersion))]);
  }

  async flushConflicts(r) {
    const rows = r._conflictRows.splice(0);
    for (const row of rows) {
      await S.run(this.db, `INSERT INTO sync_conflicts (created_at, run_id, table_name, uuid, resolution, detail, local_version, master_version)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, row).catch((e) => console.error('could not log sync conflict', e));
    }
  }

  // Later edit wins; ties: higher rev, then device id. >0 means local wins.
  compare(localUpdatedAt, localBaseRev, doc) {
    const lt = S.tsMs(localUpdatedAt);
    const mt = S.tsMs(doc.updated_at);
    if (lt !== mt) return lt > mt ? 1 : -1;
    const lr = (localBaseRev || 0) + 1;
    const mr = doc.rev || 0;
    if (lr !== mr) return lr > mr ? 1 : -1;
    const ld = String(this.deviceId || '');
    const md = String(doc.device_id || '');
    if (ld === md) return -1;
    return ld > md ? 1 : -1;
  }

  // Local row (local id space) vs master doc mapped to local space.
  sameLocal(row, mapped) {
    for (const [k, v] of Object.entries(mapped)) {
      if (NOT_COMPARED.has(k)) continue;
      if (norm(row[k]) !== norm(v)) return false;
    }
    return true;
  }

  // Master-space doc built from a local row vs the master doc.
  sameMaster(pushDoc, doc) {
    for (const [k, v] of Object.entries(pushDoc)) {
      if (NOT_COMPARED.has(k)) continue;
      if (!(k in doc) && (v === null || v === undefined || v === '')) continue;
      if (norm(doc[k]) !== norm(v)) return false;
    }
    return true;
  }

  // ---- FK mapping
  // local id -> uuid for every integer-parent FK column used by `rows`
  async fkUuidMaps(table, rows) {
    const maps = {};
    const spec = S.TABLES[table];
    const { set } = await this.cols(table);
    for (const [col, parent] of Object.entries(spec.fks)) {
      if (!set.has(col) || S.TABLES[parent].pk !== 'int') continue;
      const ids = [...new Set(rows.map((r) => r[col]).filter((v) => v !== null && v !== undefined && v !== ''))];
      const m = new Map();
      for (const part of S.chunk(ids)) {
        const found = await S.all(this.db, `SELECT id, uuid FROM ${parent} WHERE id IN (${S.quoteList(part.length)})`, part);
        for (const f of found) m.set(Number(f.id), f.uuid);
      }
      maps[col] = m;
    }
    return maps;
  }

  toMaster(table, row, fkMaps, cols) {
    const spec = S.TABLES[table];
    const doc = {};
    for (const c of cols.list) {
      if (c === 'id' || c === 'synced' || c === 'local_ver' || c === 'rev' || c === 'uuid') continue;
      let v = row[c];
      if (fkMaps[c] && v !== null && v !== undefined && v !== '') {
        // Unknown parent (dangling reference): keep the raw local value so nothing is lost.
        const u = fkMaps[c].get(Number(v));
        v = u !== undefined && u !== null ? u : (/^\d+$/.test(String(v)) ? Number(v) : v);
      }
      if (TIMESTAMP_COLS.has(c)) v = S.toIso(v);
      doc[c] = v;
    }
    doc.uuid = row.uuid;
    doc.device_id = this.deviceId;
    if (spec.pk === 'int' && doc.deleted === null) doc.deleted = 0;
    return doc;
  }

  // master doc -> { localColumn: value } for the columns this tablet has (merge: absent keys untouched)
  toLocal(table, doc, fkLocalMaps, cols) {
    const spec = S.TABLES[table];
    const out = {};
    for (const [k, raw] of Object.entries(doc)) {
      if (NOT_DATA.has(k) || !cols.set.has(k)) continue;
      let v = raw;
      const parent = spec.fks[k];
      if (parent && S.TABLES[parent].pk === 'int' && isUuidString(v)) {
        const id = fkLocalMaps[k] && fkLocalMaps[k].get(v);
        if (id === undefined) throw new SyncError('missing_parent', `${k} references ${parent} ${v}, which is not on this tablet or the master`);
        v = id;
      }
      out[k] = toLocalValue(k, v);
    }
    return out;
  }

  // uuid -> local id maps for the integer-parent FKs of `docs`; fetches missing parents from the master first.
  async prepareFkLocalMaps(table, docs, r, depth = 0) {
    const spec = S.TABLES[table];
    const { set } = await this.cols(table);
    const maps = {};
    for (const [col, parent] of Object.entries(spec.fks)) {
      if (!set.has(col) || S.TABLES[parent].pk !== 'int') continue;
      const uuids = [...new Set(docs.map((d) => d[col]).filter(isUuidString))];
      let m = await this.localIdsByUuid(parent, uuids);
      const missing = uuids.filter((u) => !m.has(u));
      if (missing.length && depth < 4) {
        const parents = await this.fetchByIds(this.modelFor(parent), missing);
        if (parents.size) {
          await this.applyDocs(parent, [...parents.values()], r, { depth: depth + 1, insertTombstones: true });
          m = await this.localIdsByUuid(parent, uuids);
        }
      }
      maps[col] = m;
    }
    return maps;
  }

  async localIdsByUuid(table, uuids) {
    const m = new Map();
    for (const part of S.chunk(uuids)) {
      const rows = await S.all(this.db, `SELECT id, uuid FROM ${table} WHERE uuid IN (${S.quoteList(part.length)})`, part);
      for (const row of rows) m.set(row.uuid, row.id);
    }
    return m;
  }

  async fetchByIds(Model, ids) {
    const out = new Map();
    for (const part of S.chunk([...new Set(ids)], BATCH_SIZE)) {
      const docs = await Model.find({ _id: { $in: part } }).lean();
      for (const d of docs) out.set(String(d._id), d);
    }
    return out;
  }

  // Values of an identity key set for a master doc, in local space (null if not computable).
  identityKeyForDoc(table, keyset, doc, fkLocalMaps) {
    const spec = S.TABLES[table];
    const key = [];
    for (const col of keyset) {
      if (col === '$legacy_id') {
        if (doc.legacy_id === undefined || doc.legacy_id === null) return null;
        key.push(norm(doc.legacy_id));
        continue;
      }
      let v = doc[col];
      if (v === undefined) return null;
      const parent = spec.fks[col];
      if (parent && S.TABLES[parent].pk === 'int' && isUuidString(v)) {
        v = fkLocalMaps[col] && fkLocalMaps[col].get(v);
        if (v === undefined) return null;
      }
      key.push(norm(v));
    }
    return key.join('\u0001');
  }

  identityKeyForRow(keyset, row) {
    return keyset.map((c) => norm(c === '$legacy_id' ? row.id : row[c])).join('\u0001');
  }

  // For each doc: the local row with the same uuid, or failing that the local row with the same identity.
  async findLocalMatches(table, docs, fkLocalMaps) {
    const spec = S.TABLES[table];
    const result = new Map();
    const ids = docs.map((d) => String(d._id));
    for (const part of S.chunk(ids)) {
      const rows = await S.all(this.db, `SELECT * FROM ${table} WHERE uuid IN (${S.quoteList(part.length)})`, part);
      for (const row of rows) result.set(row.uuid, row);
    }
    if (!spec.identity) return result;
    const taken = new Set([...result.values()].map((r) => r.id));
    for (const keyset of spec.identity) {
      const todo = docs.filter((d) => !result.has(String(d._id)));
      if (!todo.length) break;
      const wanted = new Map();
      for (const d of todo) {
        const k = this.identityKeyForDoc(table, keyset, d, fkLocalMaps);
        if (k !== null) wanted.set(String(d._id), k);
      }
      if (!wanted.size) continue;
      // Load candidates by the first key column, match the rest in JS.
      const firstCol = keyset[0] === '$legacy_id' ? 'id' : keyset[0];
      const firstVals = [...new Set([...wanted.values()].map((k) => k.split('\u0001')[0]))];
      const candidates = new Map();
      for (const part of S.chunk(firstVals)) {
        const rows = await S.all(this.db, `SELECT * FROM ${table} WHERE CAST(${firstCol} AS TEXT) IN (${S.quoteList(part.length)})`, part);
        for (const row of rows) {
          const k = this.identityKeyForRow(keyset, row);
          if (!candidates.has(k)) candidates.set(k, []);
          candidates.get(k).push(row);
        }
      }
      for (const [docId, k] of wanted) {
        const list = (candidates.get(k) || []).filter((row) => !taken.has(row.id));
        if (!list.length) continue;
        list.sort((a, b) => (Number(a.deleted) || 0) - (Number(b.deleted) || 0));
        const row = list[0];
        taken.add(row.id);
        result.set(docId, { ...row, __byIdentity: keyset.join('+') });
      }
    }
    return result;
  }

  // ------------------------------------------------------------------ pull
  async writeLocal(table, local, mapped, rev, synced) {
    const cols = Object.keys(mapped).filter((c) => c !== 'id');
    const sets = cols.map((c) => `${c} = ?`);
    const params = cols.map((c) => mapped[c]);
    const res = await S.run(this.db,
      `UPDATE ${table} SET ${sets.length ? `${sets.join(', ')}, ` : ''}rev = ?, synced = ?, local_ver = COALESCE(local_ver, 0) + 1
       WHERE id = ? AND local_ver IS ?`, [...params, rev, synced, local.id, local.local_ver]);
    return res.changes > 0;
  }

  async insertLocal(table, doc, mapped) {
    const spec = S.TABLES[table];
    const row = { ...mapped, uuid: String(doc._id), rev: doc.rev || 0, synced: 1, local_ver: 1 };
    if (spec.pk === 'text') row.id = String(doc._id);
    const cols = Object.keys(row);
    await S.run(this.db, `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${S.quoteList(cols.length)})`, cols.map((c) => row[c]));
  }

  // Applies master docs to the local table in one transaction. Returns { ok } (false: retry later).
  async applyDocs(table, docs, r, opts = {}) {
    if (!docs.length) return { ok: true };
    const cols = await this.cols(table);
    const fkLocalMaps = await this.prepareFkLocalMaps(table, docs, r, opts.depth || 0);
    const locals = await this.findLocalMatches(table, docs, fkLocalMaps);
    const pendingDeletes = new Map();
    for (const part of S.chunk(docs.map((d) => String(d._id)))) {
      const rows = await S.all(this.db, `SELECT * FROM sync_deletions WHERE table_name = ? AND uuid IN (${S.quoteList(part.length)})`, [table, ...part]);
      for (const row of rows) pendingDeletes.set(row.uuid, row);
    }
    let ok = true;
    await S.withTransaction(this.db, async () => {
      for (const doc of docs) {
        try {
          const id = String(doc._id);
          let res = !locals.get(id) && pendingDeletes.has(id)
            ? await this.applyAgainstPendingDelete(table, doc, pendingDeletes.get(id), r, opts)
            : await this.applyOne(table, doc, locals.get(id), fkLocalMaps, cols, r, opts);
          if (res === 'reinsert') res = await this.applyOne(table, doc, undefined, fkLocalMaps, cols, r, opts);
          if (res === 'retry') ok = false;
        } catch (e) {
          ok = false;
          r.failed.push({ table, uuid: String(doc._id), error: e.message });
        }
      }
    });
    return { ok };
  }

  // The row was hard-deleted locally (old route) and the tombstone is not pushed yet.
  async applyAgainstPendingDelete(table, doc, del, r, opts) {
    const uuid = String(doc._id);
    const docRev = doc.rev || 0;
    if (Number(doc.deleted) === 1 || docRev <= (del.rev || 0)) return 'skip'; // our delete is newer information
    let cmp = this.compare(del.deleted_at, del.rev || 0, doc);
    if (opts.forceMaster) cmp = -1;
    if (cmp > 0) {
      await S.run(this.db, 'UPDATE sync_deletions SET rev = ? WHERE table_name = ? AND uuid = ?', [docRev, table, uuid]);
      this.conflict(r, table, uuid, 'deleted_by_later_delete',
        `local delete ${S.toIso(del.deleted_at)} is newer than the master edit ${S.toIso(doc.updated_at)}`, { ...del, deleted: 1 }, doc);
      return 'ok';
    }
    await S.run(this.db, 'DELETE FROM sync_deletions WHERE table_name = ? AND uuid = ?', [table, uuid]);
    this.conflict(r, table, uuid, 'restored_by_later_edit',
      `the master edit ${S.toIso(doc.updated_at)} is newer than the local delete ${S.toIso(del.deleted_at)}; record restored`, { ...del, deleted: 1 }, doc);
    return 'reinsert';
  }

  async applyOne(table, doc, local, fkLocalMaps, cols, r, opts) {
    const spec = S.TABLES[table];
    const uuid = String(doc._id);
    const docDeleted = Number(doc.deleted) === 1;
    const mapped = this.toLocal(table, doc, fkLocalMaps, cols);

    if (!local) {
      if (docDeleted && !opts.insertTombstones) return 'skip';
      await this.insertLocal(table, doc, mapped);
      inc(docDeleted ? r.deleted : r.pulled, table);
      return 'ok';
    }

    if (local.uuid !== uuid) {
      // Same record by natural key / legacy id, different uuid.
      const localRev = local.rev || 0;
      if (localRev > 0 && Number(local.deleted) !== 1) {
        if (docDeleted) return 'skip';
        this.conflict(r, table, uuid, 'duplicate_on_master',
          `master has two live records with the same ${local.__byIdentity} (${local.uuid} is used here); merge them with scripts/migrate-master-to-uuid.js`, local, doc);
        return 'skip';
      }
      if (localRev > 0 && Number(local.synced) !== 1) return 'retry'; // our delete is not pushed yet
      const res = await S.run(this.db, `UPDATE ${table} SET uuid = ?, rev = 0, local_ver = COALESCE(local_ver, 0) + 1 WHERE id = ? AND local_ver IS ?`,
        [uuid, local.id, local.local_ver]);
      if (!res.changes) return 'retry';
      // The row now carries this identity, so a pending hard-delete tombstone for it is obsolete.
      await S.run(this.db, 'DELETE FROM sync_deletions WHERE table_name = ? AND uuid = ?', [table, uuid]);
      local = { ...local, uuid, rev: 0, local_ver: (local.local_ver || 0) + 1, __adopted: true };
      if (localRev > 0) local.synced = 1; // a synced tombstone replaced by the master's live record
    }

    const localRev = local.rev || 0;
    const docRev = doc.rev || 0;
    if (localRev > 0 && localRev >= docRev) return 'skip'; // already based on this revision

    const localDeleted = Number(local.deleted) === 1;
    const unsynced = Number(local.synced) !== 1;
    if (!unsynced || opts.forceMaster || this.sameLocal(local, mapped)) {
      if (!await this.writeLocal(table, local, mapped, docRev, 1)) return 'retry';
      if (!this.sameLocal(local, mapped)) inc(docDeleted && !localDeleted ? r.deleted : r.pulled, table);
      return 'ok';
    }

    // Local has unpushed changes that differ from the master: last edit wins.
    let cmp = this.compare(local.updated_at, localRev, doc);
    if (spec.identityPrefersMaster && local.__adopted) cmp = -1;
    if (cmp > 0) {
      await S.run(this.db, `UPDATE ${table} SET rev = ?, local_ver = COALESCE(local_ver, 0) + 1 WHERE id = ?`, [docRev, local.id]);
      const restoring = docDeleted && !localDeleted;
      if (restoring && doc.deleted_by) r._restoreTags.add(doc.deleted_by);
      this.conflict(r, table, uuid, restoring ? 'restored_by_later_edit' : 'local_wins',
        `local edit ${S.toIso(local.updated_at)} is newer than master ${S.toIso(doc.updated_at)}; local version will be pushed`, local, doc);
      return 'ok';
    }
    if (!await this.writeLocal(table, local, mapped, docRev, 1)) return 'retry';
    inc(docDeleted && !localDeleted ? r.deleted : r.pulled, table);
    this.conflict(r, table, uuid, docDeleted && !localDeleted ? 'deleted_by_later_delete' : 'master_wins',
      `master version ${S.toIso(doc.updated_at)} is newer than local edit ${S.toIso(local.updated_at)}; local version kept in sync_conflicts`, local, doc);
    return 'ok';
  }

  async pullTable(table, r) {
    const Model = this.modelFor(table);
    const cursor = await S.getMeta(this.db, `cursor:${table}`);
    const base = cursor ? { server_updated_at: { $gte: new Date(Date.parse(cursor) - OVERLAP_MS) } } : {};
    const docs = [];
    let last = null;
    for (;;) {
      const q = last
        ? { $and: [base, { $or: [{ server_updated_at: { $gt: last.sua } }, { server_updated_at: last.sua, _id: { $gt: last.id } }] }] }
        : base;
      const page = await Model.find(q).sort({ server_updated_at: 1, _id: 1 }).limit(PAGE_SIZE).lean();
      docs.push(...page);
      if (page.length < PAGE_SIZE) break;
      const tail = page[page.length - 1];
      last = { sua: tail.server_updated_at, id: tail._id };
    }
    const { ok } = await this.applyDocs(table, docs, r);
    if (!ok) return false;
    let max = cursor ? Date.parse(cursor) : 0;
    for (const d of docs) if (d.server_updated_at) max = Math.max(max, new Date(d.server_updated_at).getTime());
    if (max > 0) await S.setMeta(this.db, `cursor:${table}`, new Date(max).toISOString());
    await S.setMeta(this.db, `last_pull:${table}`, S.nowIso());
    return true;
  }

  // After a pull: restore cascades whose root was restored by a later edit, and make sure no live row
  // hangs under a deleted parent (later action wins).
  async reconcileTree(r) {
    const present = new Set(await this.presentTables());
    await S.withTransaction(this.db, async () => {
      const restoreTag = async (tag) => {
        for (const t of present) {
          const res = await S.run(this.db, `UPDATE ${t} SET deleted = 0, deleted_by = NULL WHERE deleted_by = ? AND deleted = 1`, [tag]);
          if (res.changes) inc(r.restored, t, res.changes);
        }
      };
      for (const tag of r._restoreTags) await restoreTag(tag);
      r._restoreTags.clear();
      for (let pass = 0; pass < 6; pass++) {
        let changed = 0;
        for (const [parent, children] of Object.entries(S.CASCADE)) {
          if (!present.has(parent)) continue;
          for (const { table: child, fk } of children) {
            if (!present.has(child)) continue;
            const rows = await S.all(this.db, `SELECT c.*, p.id AS __pid, p.uuid AS __puuid, p.updated_at AS __pupd, p.deleted_by AS __pdb
              FROM ${child} c JOIN ${parent} p ON c.${fk} = p.id
              WHERE COALESCE(c.deleted, 0) = 0 AND p.deleted = 1`);
            for (const row of rows) {
              changed++;
              const childUnsynced = Number(row.synced) !== 1;
              if (childUnsynced && S.tsMs(row.updated_at) > S.tsMs(row.__pupd)) {
                if (row.__pdb) await restoreTag(row.__pdb);
                await S.run(this.db, `UPDATE ${parent} SET deleted = 0, deleted_by = NULL WHERE id = ? AND deleted = 1`, [row.__pid]);
                inc(r.restored, parent);
                this.conflict(r, parent, row.__puuid, 'restored_by_later_edit',
                  `${child} ${row.uuid} was edited after ${parent} ${row.__puuid} was deleted; the ${parent} record is restored`, row, null);
              } else {
                const res = await S.softDeleteCascadeNoTx(this.db, child, row.id, row.__pdb || row.__puuid);
                for (const [t, n] of Object.entries(res.deleted)) inc(r.deleted, t, n);
                if (childUnsynced) {
                  this.conflict(r, child, row.uuid, 'deleted_by_later_delete',
                    `parent ${parent} ${row.__puuid} was deleted after this record was last edited; local version kept in sync_conflicts`, row, null);
                }
              }
            }
          }
        }
        if (!changed) break;
      }
    });
  }

  // ------------------------------------------------------------------ push
  // A route that hard-deleted a row and inserted a replacement (DELETE + INSERT, INSERT OR REPLACE) gives
  // the replacement a new uuid. Re-attach the replacement to the deleted row's identity.
  async reconcileDeletions(table) {
    const spec = S.TABLES[table];
    if (!spec.identity) return;
    const dels = await S.all(this.db, 'SELECT * FROM sync_deletions WHERE table_name = ?', [table]);
    if (!dels.length) return;
    const keysets = spec.identity.filter((k) => !k.includes('$legacy_id'));
    if (!keysets.length) return;
    await S.withTransaction(this.db, async () => {
      for (const d of dels) {
        let old;
        try { old = JSON.parse(d.row_json || '{}'); } catch (e) { continue; }
        for (const keyset of keysets) {
          const where = keyset.map((c) => `${c} IS ?`).join(' AND ');
          const params = keyset.map((c) => old[c]);
          if (params.some((v) => v === undefined)) continue;
          const row = await S.get(this.db, `SELECT id, local_ver FROM ${table}
            WHERE ${where} AND COALESCE(rev, 0) = 0 AND COALESCE(deleted, 0) = 0 AND uuid IS NOT ? ORDER BY id DESC LIMIT 1`, [...params, d.uuid]);
          if (!row) continue;
          const res = await S.run(this.db, `UPDATE ${table} SET uuid = ?, rev = ?, local_ver = COALESCE(local_ver, 0) + 1 WHERE id = ? AND local_ver IS ?`,
            [d.uuid, d.rev || 0, row.id, row.local_ver]);
          if (res.changes) await S.run(this.db, 'DELETE FROM sync_deletions WHERE table_name = ? AND uuid = ?', [table, d.uuid]);
          break;
        }
      }
    });
  }

  // Never-linked local rows that match an existing master record by natural key take its uuid.
  async adoptByIdentity(table, items, r) {
    const spec = S.TABLES[table];
    if (!spec.identity || !items.length) return;
    const Model = this.modelFor(table);
    const used = new Set();
    for (const keyset of spec.identity) {
      const todo = items.filter((it) => !it.adopted);
      if (!todo.length) break;
      const queries = [];
      const keyOf = (src, it) => keyset.map((c) => norm(c === '$legacy_id' ? (it ? it.row.id : src.legacy_id) : src[c])).join('\u0001');
      for (const it of todo) {
        const q = {};
        for (const c of keyset) {
          if (c === '$legacy_id') q.legacy_id = Number(it.row.id);
          else q[c] = it.doc[c] === undefined ? null : it.doc[c];
        }
        queries.push(q);
      }
      const byKey = new Map();
      for (const part of S.chunk(queries, 200)) {
        const docs = await Model.find({ $or: part }).lean();
        for (const d of docs) {
          const k = keyOf(d, null);
          if (!byKey.has(k)) byKey.set(k, []);
          byKey.get(k).push(d);
        }
      }
      for (const it of todo) {
        const cands = (byKey.get(keyOf(it.doc, it)) || [])
          .filter((d) => String(d._id) !== it.uuid && !used.has(String(d._id)))
          .sort((a, b) => ((Number(a.deleted) || 0) - (Number(b.deleted) || 0)) || ((b.rev || 0) - (a.rev || 0)));
        if (!cands.length) continue;
        const cand = cands[0];
        const target = String(cand._id);
        const clash = await S.get(this.db, `SELECT id, deleted, local_ver FROM ${table} WHERE uuid = ?`, [target]);
        if (clash) {
          if (Number(clash.deleted) !== 1) continue; // two live local rows: leave it to the duplicate repair tool
          // An old local tombstone holds that uuid: detach it (it stays local-only, the live row takes over).
          await S.run(this.db, `UPDATE ${table} SET uuid = ?, rev = 0, synced = 1, local_ver = COALESCE(local_ver, 0) + 1 WHERE id = ?`,
            [require('crypto').randomUUID(), clash.id]);
        }
        const res = await S.run(this.db, `UPDATE ${table} SET uuid = ?, local_ver = COALESCE(local_ver, 0) + 1 WHERE id = ? AND local_ver IS ?`,
          [target, it.row.id, it.row.local_ver]);
        if (!res.changes) continue;
        used.add(target);
        it.row = { ...it.row, uuid: target, local_ver: (it.row.local_ver || 0) + 1 };
        it.uuid = target;
        it.doc.uuid = target;
        it.adopted = true;
      }
    }
  }

  buildOp(it) {
    const set = { ...it.doc, sync_token: it.token };
    delete set._id;
    if (it.baseRev === 0 && it.kind === 'row') {
      return { updateOne: { filter: { _id: it.uuid }, update: { $setOnInsert: { ...set, rev: 1 }, $currentDate: { server_updated_at: true } }, upsert: true } };
    }
    return { updateOne: { filter: { _id: it.uuid, rev: it.baseRev }, update: { $set: { ...set, rev: it.baseRev + 1 }, $currentDate: { server_updated_at: true } } } };
  }

  async markPushed(table, it, doc, r) {
    if (it.kind === 'delete') {
      await S.run(this.db, 'DELETE FROM sync_deletions WHERE table_name = ? AND uuid = ? AND deleted_at IS ?', [table, it.uuid, it.del.deleted_at]);
      if (doc) inc(r.deleted, table);
      return;
    }
    await S.run(this.db, `UPDATE ${table} SET rev = ?, synced = CASE WHEN local_ver IS ? THEN 1 ELSE 0 END, local_ver = COALESCE(local_ver, 0) + 1
                          WHERE id = ?`, [doc ? doc.rev || 0 : it.baseRev, it.row.local_ver, it.row.id]);
    inc(Number(it.row.deleted) === 1 ? r.deleted : r.pushed, table);
  }

  async pushTable(table, r) {
    const Model = this.modelFor(table);
    const spec = S.TABLES[table];
    const cols = await this.cols(table);
    await this.reconcileDeletions(table);
    const rows = await S.all(this.db, `SELECT * FROM ${table} WHERE synced = 0 OR synced IS NULL ORDER BY rowid`);
    let dels = await S.all(this.db, 'SELECT * FROM sync_deletions WHERE table_name = ?', [table]);
    if (dels.length) {
      // A tombstone whose uuid is carried by a live local row again is obsolete.
      const live = await this.localIdsByUuid(table, dels.map((d) => d.uuid));
      for (const d of dels.filter((x) => live.has(x.uuid))) {
        await S.run(this.db, 'DELETE FROM sync_deletions WHERE table_name = ? AND uuid = ?', [table, d.uuid]);
      }
      dels = dels.filter((d) => !live.has(d.uuid));
    }
    if (!rows.length && !dels.length) return true;

    const fkMaps = await this.fkUuidMaps(table, rows);
    let items = rows.map((row) => ({ kind: 'row', row, uuid: row.uuid, baseRev: row.rev || 0, doc: this.toMaster(table, row, fkMaps, cols) }));
    await this.adoptByIdentity(table, items.filter((it) => it.baseRev === 0), r);
    items = items.concat(dels.map((d) => ({
      kind: 'delete', del: d, uuid: d.uuid, baseRev: d.rev || 0,
      doc: { uuid: d.uuid, deleted: 1, updated_at: S.toIso(d.deleted_at), device_id: this.deviceId },
    })));

    let ok = true;
    let pending = items;
    for (let round = 0; round < MAX_PUSH_ROUNDS && pending.length; round++) {
      for (const it of pending) {
        it.token = `${this.deviceId}|${it.kind === 'row' ? it.row.local_ver : 'del'}|${it.doc.updated_at}|${it.baseRev}`;
      }
      // A delete of a record whose master revision we never knew is resolved after the read below.
      const ops = pending.filter((it) => !(it.kind === 'delete' && it.baseRev === 0 && round === 0)).map((it) => this.buildOp(it));
      for (const part of S.chunk(ops, BATCH_SIZE)) {
        try {
          await Model.bulkWrite(part, { ordered: false });
        } catch (e) {
          if (isNetworkError(e)) throw e;
          // Per-document write errors (e.g. duplicate key) are sorted out by the verification read.
        }
      }
      const docs = await this.fetchByIds(Model, pending.map((it) => it.uuid));
      const next = [];
      const done = [];
      const masterWins = [];
      for (const it of pending) {
        const doc = docs.get(it.uuid);
        if (doc && doc.sync_token === it.token) { done.push([it, doc]); continue; }
        if (!doc) {
          if (it.kind === 'delete') { done.push([it, null]); continue; }
          if (it.baseRev > 0) { it.baseRev = 0; next.push(it); continue; } // master lost it: re-create
          ok = false;
          r.failed.push({ table, uuid: it.uuid, error: 'the master did not accept the new record' });
          continue;
        }
        if (it.kind === 'row' && this.sameMaster(it.doc, doc)) { done.push([it, doc]); continue; }
        const localUpdated = it.kind === 'row' ? it.row.updated_at : it.del.deleted_at;
        let cmp = this.compare(localUpdated, it.baseRev, doc);
        if (spec.identityPrefersMaster && it.adopted) cmp = -1;
        const masterDeleted = Number(doc.deleted) === 1;
        const localDeleted = it.kind === 'delete' || Number(it.row.deleted) === 1;
        const localVersion = it.kind === 'row' ? it.row : { ...it.del, deleted: 1 };
        if (cmp > 0) {
          if (it.kind === 'delete' && masterDeleted) { done.push([it, doc]); continue; }
          if (masterDeleted && !localDeleted && doc.deleted_by) r._restoreTags.add(doc.deleted_by);
          const resolution = masterDeleted && !localDeleted ? 'restored_by_later_edit' : localDeleted && !masterDeleted ? 'deleted_by_later_delete' : 'local_wins';
          this.conflict(r, table, it.uuid, resolution,
            `local ${localDeleted ? 'delete' : 'edit'} ${S.toIso(localUpdated)} is newer than master ${S.toIso(doc.updated_at)}`, localVersion, doc);
          it.baseRev = doc.rev || 0;
          next.push(it);
        } else {
          const resolution = masterDeleted && !localDeleted ? 'deleted_by_later_delete' : localDeleted && !masterDeleted ? 'restored_by_later_edit' : 'master_wins';
          if (!(it.kind === 'delete' && masterDeleted)) {
            this.conflict(r, table, it.uuid, resolution,
              `master version ${S.toIso(doc.updated_at)} is newer than local ${localDeleted ? 'delete' : 'edit'} ${S.toIso(localUpdated)}; local version kept in sync_conflicts`, localVersion, doc);
          }
          masterWins.push([it, doc]);
        }
      }
      await S.withTransaction(this.db, async () => {
        for (const [it, doc] of done) await this.markPushed(table, it, doc, r);
        for (const [it] of masterWins) {
          if (it.kind === 'delete') await S.run(this.db, 'DELETE FROM sync_deletions WHERE table_name = ? AND uuid = ?', [table, it.uuid]);
        }
      });
      if (masterWins.length) {
        const res = await this.applyDocs(table, masterWins.map(([, doc]) => doc), r, { forceMaster: true, insertTombstones: false });
        if (!res.ok) ok = false;
      }
      pending = next;
    }
    for (const it of pending) {
      ok = false;
      r.failed.push({ table, uuid: it.uuid, error: 'record kept changing on the master; will retry on the next sync' });
    }
    if (ok) await S.setMeta(this.db, `last_push:${table}`, S.nowIso());
    return ok;
  }

  // ------------------------------------------------------------------ master protocol
  async checkMasterProtocol() {
    const marker = await this.models.SyncMeta.findOne({ _id: 'protocol' }).lean();
    if (marker && Number(marker.version) >= 2) return;
    for (const t of S.SYNCED_TABLES) {
      const n = await this.modelFor(t).estimatedDocumentCount();
      if (n > 0) {
        throw new SyncError('master_not_migrated',
          'The master database still uses the old record ids. Run scripts/migrate-master-to-uuid.js (see docs/SYNC.md) before syncing.');
      }
    }
    await this.models.SyncMeta.updateOne({ _id: 'protocol' }, { $setOnInsert: { version: 2, created_at: new Date() } }, { upsert: true });
  }

  // ------------------------------------------------------------------ entry points
  newResult(mode) {
    return {
      success: true, mode, message: '', pushed: {}, pulled: {}, deleted: {}, restored: {}, conflicts: [], failed: [], backupFile: null,
      runId: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, _conflictRows: [], _restoreTags: new Set(),
    };
  }

  // mode: 'full' | 'push' | 'pull'. Caller must hold the lock (see sync()).
  async runSync(mode) {
    const r = this.newResult(mode);
    const started = Date.now();
    try {
      await this.ready;
      if (this.schemaError) throw new SyncError('schema_not_ready', `Sync schema could not be prepared: ${this.schemaError.message}`);
      const problems = await S.checkSyncSchema(this.db);
      if (problems.length) throw new SyncError('schema_not_ready', `Sync schema incomplete: ${problems.slice(0, 5).join('; ')}`);
      this.colCache.clear();
      r.backupFile = await S.backupDatabase(this.db, this.dataDir, 'pre-sync');
      await this.connect();
      await this.checkMasterProtocol();
      const tables = await this.presentTables();
      for (const t of tables) await this.reconcileDeletions(t);
      if (mode !== 'push') {
        let pullOk = true;
        for (const t of tables) {
          try {
            if (!await this.pullTable(t, r)) pullOk = false;
          } catch (e) {
            if (isNetworkError(e)) throw e;
            pullOk = false;
            r.failed.push({ table: t, uuid: null, error: e.message });
          }
        }
        await this.reconcileTree(r);
        if (pullOk) await S.setMeta(this.db, 'last_pull', S.nowIso());
      }
      if (mode !== 'pull') {
        let pushOk = true;
        for (const t of tables) {
          try {
            if (!await this.pushTable(t, r)) pushOk = false;
          } catch (e) {
            if (isNetworkError(e)) throw e;
            pushOk = false;
            r.failed.push({ table: t, uuid: null, error: e.message });
          }
        }
        if (r._restoreTags.size) await this.reconcileTree(r);
        if (pushOk) await S.setMeta(this.db, 'last_push', S.nowIso());
      }
    } catch (e) {
      r.success = false;
      if (isNetworkError(e)) {
        this.connected = false;
        r.error = 'master_unreachable';
        r.message = `Connection to the master was lost: ${e.message}. Nothing was marked as synced that did not reach the master; run sync again.`;
      } else {
        r.error = e.code || 'sync_failed';
        r.message = e.message;
        if (!e.code) console.error('Sync failed:', e);
      }
      r.failed.push({ table: null, uuid: null, error: r.message });
    }
    await this.flushConflicts(r);
    if (r.failed.length) r.success = false;
    const total = (o) => Object.values(o).reduce((a, b) => a + b, 0);
    if (!r.message) {
      r.message = r.success
        ? `Sync complete: pulled ${total(r.pulled)}, pushed ${total(r.pushed)}, deleted ${total(r.deleted)}, conflicts ${r.conflicts.length}`
        : `Sync finished with ${r.failed.length} failure(s); see "failed"`;
    }
    r.durationMs = Date.now() - started;
    delete r._conflictRows;
    delete r._restoreTags;
    return r;
  }

  // Process-wide (per database) lock: concurrent calls get { busy: true }.
  async sync(mode) {
    if (this.running) return { busy: true };
    this.running = true;
    try { return await this.runSync(mode); } finally { this.running = false; }
  }

  // Legacy "push missing data": queue every row for a conditional push. Unlike the old version it does not
  // touch updated_at, so stale copies lose against newer master data instead of overwriting it (SYNC-15).
  async resetSyncState() {
    if (this.running) return { busy: true };
    this.running = true;
    try {
      await this.ready;
      let total = 0;
      for (const t of await this.presentTables()) {
        const res = await S.run(this.db, `UPDATE ${t} SET synced = 0, local_ver = COALESCE(local_ver, 0) + 1 WHERE synced = 1`);
        total += res.changes;
      }
      return { success: true, totalReset: total, message: `${total} records queued; they are pushed with conflict checks on the next sync` };
    } finally { this.running = false; }
  }

  async status() {
    await this.ready;
    const unsynced = {};
    let totalUnsynced = 0;
    for (const t of await this.presentTables()) {
      try {
        const row = await S.get(this.db, `SELECT COUNT(*) AS n FROM ${t} WHERE synced = 0 OR synced IS NULL`);
        const del = await S.get(this.db, 'SELECT COUNT(*) AS n FROM sync_deletions WHERE table_name = ?', [t]);
        unsynced[t] = row.n + del.n;
        totalUnsynced += unsynced[t];
      } catch (e) {
        unsynced[t] = null;
      }
    }
    this.connectInBackground();
    return {
      success: true,
      connected: !!this.connected,
      configured: !!this.mongoConnectionString,
      deviceId: this.deviceId,
      lastPull: await S.getMeta(this.db, 'last_pull'),
      lastPush: await S.getMeta(this.db, 'last_push'),
      unsynced,
      totalUnsynced,
      running: !!this.running,
    };
  }

  async lastSyncTimes() {
    const times = {};
    for (const t of S.SYNCED_TABLES) times[t] = (await S.getMeta(this.db, `last_pull:${t}`)) || 'Never';
    return times;
  }

  async recentConflicts(limit = 50) {
    return S.all(this.db, 'SELECT * FROM sync_conflicts ORDER BY id DESC LIMIT ?', [Math.min(Math.max(Number(limit) || 50, 1), 500)]);
  }
}

EnhancedMergeReplication.listeners = new Set();
EnhancedMergeReplication.SyncError = SyncError;
EnhancedMergeReplication.isNetworkError = isNetworkError;

module.exports = EnhancedMergeReplication;
