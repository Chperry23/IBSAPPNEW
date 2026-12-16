// In-memory fake of the MongoDB master, used by tests/sync/sync-harness.js. Never opens a socket.
//
// - Patches mongoose.connect/disconnect (no network).
// - Replaces the model statics the sync code uses on every model exported by backend/models/mongodb-models.js:
//   find(q).sort().limit().select().lean(), findOne, countDocuments, estimatedDocumentCount, insertMany,
//   updateOne, findOneAndUpdate, deleteOne, deleteMany, bulkWrite (insertOne / updateOne / replaceOne / deleteOne).
// - Casting goes through the REAL mongoose schema: strict-mode stripping (only when the schema is strict) and
//   CastErrors behave like a real server.
// - Query operators: equality (null also matches a missing field), $eq $ne $gt $gte $lt $lte $in $nin $exists,
//   $or $and. Update operators: $set $setOnInsert $inc $unset $currentDate; a plain object is treated as $set
//   (mongoose behaviour for findOneAndUpdate/updateOne).
// - Unique indexes declared in the schemas are enforced, plus _id (E11000).
// - bulkWrite({ordered:false}) applies every op it can, collects write errors and throws a BulkWriteError at the
//   end, like the driver. A network failure aborts the batch where it happens (earlier ops stay applied).
// - Hooks: failAfterWrites (simulate a network drop after N writes), onUpsert(modelName, filter, update)
//   before each write, onFind(modelName, query) before each read, opDelayMs, unreachable (connect + every op fail).
const path = require('path');

function install(modelsPath) {
  const mongoose = require(require.resolve('mongoose', { paths: [path.dirname(modelsPath)] }));
  const models = require(modelsPath);

  const state = {
    stores: {}, writes: 0, failAfterWrites: null, onUpsert: null, onFind: null, opDelayMs: 0,
    connected: false, unreachable: false, log: [], clock: 0,
  };

  const netError = (msg) => { const e = new Error(msg); e.name = 'MongoNetworkError'; return e; };
  mongoose.connect = async () => {
    if (state.unreachable) {
      await new Promise((r) => setTimeout(r, 50));
      const e = new Error('Server selection timed out after 50 ms (fake master unreachable)');
      e.name = 'MongoServerSelectionError';
      throw e;
    }
    state.connected = true;
    return mongoose;
  };
  mongoose.disconnect = async () => { state.connected = false; };

  const clone = (v) => {
    if (v instanceof Date) return new Date(v.getTime());
    if (Array.isArray(v)) return v.map(clone);
    if (v && typeof v === 'object') { const o = {}; for (const k of Object.keys(v)) o[k] = clone(v[k]); return o; }
    return v;
  };
  const cmpVal = (v) => (v instanceof Date ? v.getTime() : v);
  const eq = (a, b) => {
    if ((a === undefined || a === null) && (b === undefined || b === null)) return true;
    if (a === undefined || a === null || b === undefined || b === null) return false;
    if (typeof cmpVal(a) !== typeof cmpVal(b)) return false; // Mongo does not equate 1 and "1"
    return cmpVal(a) === cmpVal(b);
  };
  const order = (a, b) => {
    // BSON order for the types we use: null/missing < numbers < strings < dates
    const rank = (v) => (v === undefined || v === null ? 0 : typeof v === 'number' ? 1 : typeof v === 'string' ? 2 : v instanceof Date ? 3 : 4);
    const ra = rank(a); const rb = rank(b);
    if (ra !== rb) return ra - rb;
    const x = cmpVal(a); const y = cmpVal(b);
    return x < y ? -1 : x > y ? 1 : 0;
  };
  const comparable = (a, b) => a !== undefined && a !== null && b !== undefined && b !== null && (a instanceof Date) === (b instanceof Date) && typeof cmpVal(a) === typeof cmpVal(b);

  function matches(doc, q) {
    for (const [k, cond] of Object.entries(q || {})) {
      if (k === '$or') { if (!cond.some((sub) => matches(doc, sub))) return false; continue; }
      if (k === '$and') { if (!cond.every((sub) => matches(doc, sub))) return false; continue; }
      const v = doc[k];
      const isOps = cond && typeof cond === 'object' && !(cond instanceof Date) && !Array.isArray(cond) && Object.keys(cond).some((x) => x.startsWith('$'));
      if (!isOps) { if (!eq(v, cond)) return false; continue; }
      for (const [op, arg] of Object.entries(cond)) {
        if (op === '$eq' && !eq(v, arg)) return false;
        if (op === '$ne' && eq(v, arg)) return false;
        if (op === '$gt' && !(comparable(v, arg) && order(v, arg) > 0)) return false;
        if (op === '$gte' && !(comparable(v, arg) && order(v, arg) >= 0)) return false;
        if (op === '$lt' && !(comparable(v, arg) && order(v, arg) < 0)) return false;
        if (op === '$lte' && !(comparable(v, arg) && order(v, arg) <= 0)) return false;
        if (op === '$in' && !arg.some((a) => eq(v, a))) return false;
        if (op === '$nin' && arg.some((a) => eq(v, a))) return false;
        if (op === '$exists' && (v !== undefined) !== !!arg) return false;
      }
    }
    return true;
  }

  const delay = () => (state.opDelayMs ? new Promise((r) => setTimeout(r, state.opDelayMs)) : Promise.resolve());
  const guard = () => { if (state.unreachable) throw netError('connection refused (fake master unreachable)'); };
  // server clock: strictly increasing so $currentDate orders writes like a real primary would within a test
  const serverNow = () => { state.clock = Math.max(Date.now(), state.clock + 1); return new Date(state.clock); };

  for (const [name, Model] of Object.entries(models)) {
    if (!Model || !Model.schema || !Model.modelName) continue;
    state.stores[name] = new Map();
    const store = state.stores[name];
    const schema = Model.schema;
    const strict = schema.get('strict') !== false;
    const uniqueFields = schema.indexes().filter(([, o]) => o && o.unique).map(([f]) => Object.keys(f)).filter((f) => f.length === 1).map((f) => f[0]);

    function cast(input) {
      const doc = new Model(input);
      const err = doc.validateSync();
      if (err) {
        const castErrs = Object.values(err.errors).filter((e) => e.name === 'CastError');
        if (castErrs.length) {
          const e = new Error(`Cast to ${castErrs[0].kind} failed for value "${castErrs[0].value}" at path "${castErrs[0].path}" for model "${name}"`);
          e.name = 'CastError';
          throw e;
        }
      }
      const full = doc.toObject({ depopulate: true });
      const out = {};
      for (const k of Object.keys(input)) {
        if (k === '_id' || schema.path(k) || !strict) out[k] = full[k] === undefined ? clone(input[k]) : full[k];
      }
      return { out, full };
    }

    function checkUnique(candidate, selfKey) {
      for (const f of uniqueFields) {
        if (candidate[f] == null) continue;
        for (const [key, d] of store) {
          if (key !== selfKey && d[f] != null && eq(d[f], candidate[f])) {
            const e = new Error(`E11000 duplicate key error collection: ${name} index: ${f}_1 dup key: { ${f}: "${candidate[f]}" }`);
            e.code = 11000;
            throw e;
          }
        }
      }
    }

    async function beforeWrite(filter, update) {
      guard();
      await delay();
      if (state.failAfterWrites != null && state.writes >= state.failAfterWrites) {
        throw netError('connection 3 to fake-master:27017 closed (simulated network drop)');
      }
      if (state.onUpsert) await state.onUpsert(name, filter, update);
    }

    function applyUpdate(existing, filter, update, upsert) {
      const ops = Object.keys(update || {}).some((k) => k.startsWith('$')) ? update : { $set: update };
      const inserting = !existing;
      const base = inserting ? {} : clone(existing);
      if (inserting) {
        for (const [k, v] of Object.entries(filter || {})) if (!k.startsWith('$') && (v === null || typeof v !== 'object' || v instanceof Date)) base[k] = clone(v);
      }
      const now = serverNow();
      let next = { ...base };
      const raw = {};
      if (ops.$set) Object.assign(raw, ops.$set);
      if (inserting && ops.$setOnInsert) Object.assign(raw, ops.$setOnInsert);
      for (const [k, v] of Object.entries(ops.$inc || {})) raw[k] = (Number(base[k]) || 0) + v;
      for (const [k] of Object.entries(ops.$currentDate || {})) raw[k] = now;
      if ('_id' in raw && existing && !eq(raw._id, existing._id)) { const e = new Error('Performing an update on the path \'_id\' would modify the immutable field \'_id\''); e.code = 66; throw e; }
      const id = existing ? existing._id : (raw._id !== undefined ? raw._id : base._id);
      if (id === undefined) throw new Error('fake master: upsert without _id is not supported');
      const { out, full } = cast({ ...raw, _id: id });
      if (inserting && upsert) next = { ...full, ...base, ...out }; else next = { ...next, ...out };
      for (const k of Object.keys(ops.$unset || {})) delete next[k];
      return next;
    }

    function store1(next, kind) {
      const key = String(next._id);
      checkUnique(next, key);
      store.set(key, next);
      state.writes++;
      state.log.push(['upsert', name, key, kind]);
    }

    async function updateOne(filter, update, opts = {}) {
      await beforeWrite(filter, update);
      const existing = [...store.values()].find((d) => matches(d, filter));
      if (!existing && !opts.upsert) return { matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };
      if (!existing && store.has(String(filter._id))) {
        const e = new Error(`E11000 duplicate key error collection: ${name} index: _id_ dup key: { _id: "${filter._id}" }`);
        e.code = 11000;
        throw e;
      }
      const next = applyUpdate(existing, filter, update, !!opts.upsert);
      store1(next, existing ? 'update' : 'insert');
      return existing ? { matchedCount: 1, modifiedCount: 1, upsertedCount: 0 } : { matchedCount: 0, modifiedCount: 0, upsertedCount: 1, upsertedId: next._id };
    }

    async function insertOne(doc) {
      await beforeWrite({ _id: doc._id }, doc);
      if (doc._id === undefined) throw new Error('fake master: insert without _id is not supported');
      if (store.has(String(doc._id))) {
        const e = new Error(`E11000 duplicate key error collection: ${name} index: _id_ dup key: { _id: "${doc._id}" }`);
        e.code = 11000;
        throw e;
      }
      const { out, full } = cast(doc);
      store1({ ...full, ...out }, 'insert');
    }

    class Query {
      constructor(q, one) { this.q = q; this.one = one; this.sortSpec = null; this.lim = 0; }
      sort(s) { this.sortSpec = s; return this; }
      limit(n) { this.lim = n; return this; }
      select() { return this; }
      lean() { return this; }
      async exec() {
        guard();
        await delay();
        if (state.onFind) await state.onFind(name, this.q);
        let docs = [...store.values()].filter((d) => matches(d, this.q));
        if (this.sortSpec) {
          const keys = Object.entries(this.sortSpec);
          docs.sort((a, b) => { for (const [k, dir] of keys) { const c = order(a[k], b[k]); if (c) return c * (dir < 0 ? -1 : 1); } return 0; });
        }
        if (this.lim) docs = docs.slice(0, this.lim);
        if (this.one) return docs[0] ? clone(docs[0]) : null;
        return docs.map(clone);
      }
      then(a, b) { return this.exec().then(a, b); }
      catch(b) { return this.exec().catch(b); }
    }

    Model.find = (q = {}) => new Query(q, false);
    Model.findOne = (q = {}) => new Query(q, true);
    Model.countDocuments = async (q = {}) => { guard(); return [...store.values()].filter((d) => matches(d, q)).length; };
    Model.estimatedDocumentCount = async () => { guard(); return store.size; };
    Model.updateOne = updateOne;
    Model.insertMany = async (docs) => { for (const d of docs) await insertOne(d); return docs; };
    Model.deleteOne = async (q) => {
      await beforeWrite(q, null);
      for (const [k, d] of store) if (matches(d, q)) { store.delete(k); state.log.push(['deleteOne', name, k]); return { deletedCount: 1 }; }
      return { deletedCount: 0 };
    };
    Model.deleteMany = async (q) => {
      await beforeWrite(q, null);
      let n = 0;
      for (const [k, d] of [...store]) if (matches(d, q)) { store.delete(k); n++; state.log.push(['deleteOne', name, k]); }
      return { deletedCount: n };
    };
    Model.findOneAndUpdate = async (filter, update, opts = {}) => {
      await updateOne(filter, update, opts);
      const d = [...store.values()].find((x) => matches(x, { _id: filter._id }) || matches(x, filter));
      return d ? clone(d) : null;
    };
    Model.bulkWrite = async (ops, opts = {}) => {
      const ordered = opts.ordered !== false;
      const writeErrors = [];
      const result = { insertedCount: 0, matchedCount: 0, modifiedCount: 0, upsertedCount: 0, deletedCount: 0 };
      for (let i = 0; i < ops.length; i++) {
        const op = ops[i];
        try {
          if (op.insertOne) { await insertOne(op.insertOne.document); result.insertedCount++; }
          else if (op.updateOne) {
            const r = await updateOne(op.updateOne.filter, op.updateOne.update, { upsert: op.updateOne.upsert });
            result.matchedCount += r.matchedCount; result.modifiedCount += r.modifiedCount; result.upsertedCount += r.upsertedCount;
          } else if (op.replaceOne) {
            const r = await updateOne(op.replaceOne.filter, { $set: op.replaceOne.replacement }, { upsert: op.replaceOne.upsert });
            result.matchedCount += r.matchedCount;
          } else if (op.deleteOne) { const r = await Model.deleteOne(op.deleteOne.filter); result.deletedCount += r.deletedCount; }
          else throw new Error('fake master: unsupported bulk op ' + Object.keys(op)[0]);
        } catch (e) {
          if (e.name === 'MongoNetworkError') throw e;
          writeErrors.push({ index: i, code: e.code, errmsg: e.message });
          if (ordered) break;
        }
      }
      if (writeErrors.length) {
        const e = new Error(`BulkWriteError: ${writeErrors.length} write error(s): ${writeErrors[0].errmsg}`);
        e.name = 'MongoBulkWriteError';
        e.code = writeErrors[0].code;
        e.writeErrors = writeErrors;
        e.result = result;
        throw e;
      }
      return result;
    };
  }

  state.reset = () => {
    for (const s of Object.values(state.stores)) s.clear();
    Object.assign(state, { writes: 0, failAfterWrites: null, onUpsert: null, onFind: null, opDelayMs: 0, unreachable: false, log: [] });
  };
  state.dump = (modelName) => [...state.stores[modelName].values()].map(clone);
  state.live = (modelName) => state.dump(modelName).filter((d) => Number(d.deleted) !== 1);
  state.put = (modelName, doc) => { state.stores[modelName].set(String(doc._id), clone(doc)); };
  return state;
}

module.exports = { install };
