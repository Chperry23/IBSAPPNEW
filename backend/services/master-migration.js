// One-time, idempotent migration of the master MongoDB to the uuid identity used by sync protocol v2.
// CLI: scripts/migrate-master-to-uuid.js. Library entry: migrateMaster(models, { dryRun, log }).
//
// For every synced collection (parents first):
//   1. identity: documents with an integer _id get a uuid _id (their old `uuid` field when it is usable,
//      else a new one). The old integer is kept as legacy_id and the original document is copied to
//      sync_legacy_backup before it is replaced.
//   2. foreign keys: integer references are rewritten to the parent's uuid (unknown parents keep the integer).
//   3. duplicates: live documents with the same natural key (same customer name, same session+node
//      maintenance row, ...) are merged: the oldest document is kept, every field takes the newest
//      non-empty value of the group, the others become tombstones (deleted=1, merged_into=<kept uuid>) and
//      their children are re-pointed to the kept document. Nothing is removed.
//   4. every document gets rev, server_updated_at and ISO-8601 UTC updated_at/created_at.
// Finally the protocol marker sync_meta {_id:'protocol', version:2} lets upgraded tablets sync.
// Running it again finds nothing to do.
const crypto = require('crypto');
const S = require('./sync-schema');

// Natural keys used to find duplicates. Values are compared trimmed and case-insensitively.
const DUPLICATE_KEYS = {
  users: ['username'],
  customers: ['name'],
  nodes: ['customer_id', 'node_name'],
  session_node_maintenance: ['session_id', 'node_id'],
  session_node_tracker: ['session_id', 'node_id'],
  session_node_snapshots: ['session_id', 'original_node_id'],
  cabinet_names: ['session_id', 'location_name'],
  session_pm_notes: ['session_id'],
  session_ii_equipment: ['document_id'],
  session_ii_checklist: ['document_id', 'section_name', 'item_name'],
};
const SYSTEM_FIELDS = new Set(['_id', 'uuid', 'rev', 'server_updated_at', 'sync_token', 'legacy_id', 'merged_into', 'deleted', 'deleted_by', 'created_at', 'updated_at', 'device_id', 'synced']);

const isEmpty = (v) => v === null || v === undefined || v === '';
const isIntLike = (v) => typeof v === 'number' || (typeof v === 'string' && /^\d+$/.test(v));
const isUuidLike = (v) => typeof v === 'string' && v.length >= 8 && !/^\d+$/.test(v);
const keyPart = (v) => (isEmpty(v) ? '' : String(v instanceof Date ? v.toISOString() : v).trim().toLowerCase());
const sameValue = (a, b) => {
  if (a instanceof Date || b instanceof Date) return S.toIso(a) === S.toIso(b);
  return JSON.stringify(a) === JSON.stringify(b);
};

async function migrateMaster(models, { dryRun = true, log = console.log, now = new Date(), sampleLimit = 20 } = {}) {
  const report = { dryRun, collections: {}, merges: [], warnings: [] };
  const idMap = {};     // table -> Map(String(old _id) -> uuid)
  const redirect = {};  // table -> Map(uuid of merged-away doc -> uuid of kept doc)

  for (const table of S.SYNCED_TABLES) {
    const spec = S.TABLES[table];
    const Model = models[spec.model];
    const rep = { total: 0, idConverted: 0, fkRewritten: 0, duplicatesMerged: 0, normalised: 0, writes: 0 };
    report.collections[table] = rep;
    idMap[table] = new Map();
    redirect[table] = new Map();

    const original = await Model.find({}).lean();
    rep.total = original.length;

    // ---- 1. identity
    const work = original.map((d) => {
      const doc = { ...d };
      const oldId = d._id;
      let newId = String(oldId);
      if (spec.pk === 'int' && isIntLike(oldId)) {
        // Reuse the uuid the tablets already know. If a uuid-keyed document with that id exists too (pushed
        // by an upgraded tablet), both end up in one duplicate group below and are merged.
        newId = isUuidLike(d.uuid) ? d.uuid : crypto.randomUUID();
        if (doc.legacy_id === undefined) doc.legacy_id = Number(oldId);
        rep.idConverted++;
      }
      idMap[table].set(String(oldId), newId);
      if (d.uuid && String(d.uuid) !== newId) idMap[table].set(String(d.uuid), newId);
      doc._id = newId;
      doc.uuid = newId;
      return { orig: d, doc, oldId, changed: String(oldId) !== newId || d.uuid !== newId };
    });

    // ---- 2. foreign keys
    for (const w of work) {
      for (const [col, parent] of Object.entries(spec.fks)) {
        const v = w.doc[col];
        if (isEmpty(v)) continue;
        let next = v;
        if (S.TABLES[parent].pk === 'int' && isIntLike(v)) {
          const mapped = idMap[parent].get(String(v));
          if (mapped) next = mapped;
          else report.warnings.push(`${table} ${w.doc._id}: ${col}=${v} has no ${parent} document; left as is`);
        } else if (idMap[parent].has(String(v))) next = idMap[parent].get(String(v));
        // follow merge chains (a kept document can itself be merged away by a later natural-key group)
        for (let hops = 0; hops < 50 && redirect[parent].has(String(next)); hops++) next = redirect[parent].get(String(next));
        if (!sameValue(next, v)) { w.doc[col] = next; w.changed = true; rep.fkRewritten++; }
      }
    }

    // ---- 3. duplicates (same _id after conversion, or same natural key)
    const groups = new Map();
    const keyCols = DUPLICATE_KEYS[table];
    for (const w of work) {
      if (Number(w.doc.deleted) === 1) continue;
      const keys = [`id:${w.doc._id}`];
      if (keyCols && keyCols.every((c) => !isEmpty(w.doc[c]))) keys.push(`nk:${keyCols.map((c) => keyPart(w.doc[c])).join('\u0001')}`);
      for (const k of keys) { if (!groups.has(k)) groups.set(k, []); groups.get(k).push(w); }
    }
    const mergedAway = new Set();
    for (const [, group] of groups) {
      const members = group.filter((w) => !mergedAway.has(w));
      if (members.length < 2) continue;
      // Keep the oldest record (its id is most likely referenced already); fields: newest non-empty value.
      members.sort((a, b) => (S.tsMs(a.doc.created_at) - S.tsMs(b.doc.created_at)) || String(a.doc.legacy_id ?? a.doc._id).localeCompare(String(b.doc.legacy_id ?? b.doc._id), undefined, { numeric: true }));
      const keep = members[0];
      const byAge = [...members].sort((a, b) => S.tsMs(a.doc.updated_at) - S.tsMs(b.doc.updated_at));
      const merged = { ...keep.doc };
      for (const w of byAge) {
        for (const [k, v] of Object.entries(w.doc)) {
          if (SYSTEM_FIELDS.has(k) || isEmpty(v)) continue;
          merged[k] = v;
        }
      }
      // The natural key keeps the kept document's spelling, so tablets that hold it can still link to it.
      for (const c of keyCols || []) merged[c] = keep.doc[c];
      merged.updated_at = byAge[byAge.length - 1].doc.updated_at;
      if (Object.keys(merged).some((k) => !sameValue(merged[k], keep.doc[k]))) keep.changed = true;
      keep.doc = merged;
      for (const w of members.slice(1)) {
        mergedAway.add(w);
        const sameId = w.doc._id === keep.doc._id;
        if (!sameId) redirect[table].set(String(w.doc._id), keep.doc._id);
        w.doc = sameId ? w.doc : { ...w.doc, deleted: 1, merged_into: keep.doc._id, deleted_by: `merged:${keep.doc._id}`, updated_at: now.toISOString() };
        w.changed = true;
        w.mergedInto = keep.doc._id;
        rep.duplicatesMerged++;
        if (report.merges.length < 500) {
          report.merges.push({ collection: table, kept: keep.doc._id, merged: sameId ? `${w.oldId} (same uuid)` : w.doc._id, legacy_ids: [keep.doc.legacy_id, w.doc.legacy_id].filter((x) => x !== undefined) });
        }
      }
    }

    // Tombstones point at the final survivor even when their kept document was merged again later.
    for (const w of work) {
      if (!w.mergedInto) continue;
      let target = w.mergedInto;
      for (let hops = 0; hops < 50 && redirect[table].has(String(target)); hops++) target = redirect[table].get(String(target));
      if (target !== w.mergedInto && w.doc._id !== target) {
        w.mergedInto = target;
        w.doc.merged_into = target;
        w.doc.deleted_by = `merged:${target}`;
      }
    }

    // ---- 4. sync fields
    for (const w of work) {
      const d = w.doc;
      for (const c of ['updated_at', 'created_at']) {
        const iso = S.toIso(d[c]) || S.toIso(d.updated_at) || now.toISOString();
        if (d[c] !== iso) { d[c] = iso; w.changed = true; }
      }
      if (d.deleted === undefined || d.deleted === null) { d.deleted = 0; w.changed = true; }
      if (!(d.rev > 0) || !d.server_updated_at) w.changed = true;
      if (w.changed) {
        d.rev = (Number(d.rev) || 0) + 1;
        d.server_updated_at = now;
        rep.normalised++;
      }
    }

    // ---- write
    // Documents whose _id changes are re-created under the uuid and the old integer-keyed document is
    // removed only after a copy is in sync_legacy_backup. Two old documents that map to the same uuid
    // were merged above; only the kept one is written under that uuid.
    const writtenIds = new Set();
    const ops = [];
    const backups = [];
    const removals = [];
    for (const w of work) {
      if (!w.changed) continue;
      const idChanged = String(w.oldId) !== String(w.doc._id);
      if (idChanged) {
        backups.push({ _id: `${table}:${w.oldId}`, collection: table, legacy_id: w.oldId, backed_up_at: now, doc: w.orig });
        removals.push(w.oldId);
      }
      if (w.mergedInto && w.doc._id === w.mergedInto) continue; // same uuid as the kept doc: only the backup remains
      if (writtenIds.has(w.doc._id)) continue;
      writtenIds.add(w.doc._id);
      const set = { ...w.doc };
      delete set._id;
      ops.push({ updateOne: { filter: { _id: w.doc._id }, update: { $set: set }, upsert: true } });
    }
    rep.writes = ops.length + removals.length;
    if (!dryRun && (ops.length || removals.length)) {
      for (const part of S.chunk(backups, 500)) {
        await models.LegacyBackup.bulkWrite(part.map((b) => ({ updateOne: { filter: { _id: b._id }, update: { $setOnInsert: b }, upsert: true } })), { ordered: false });
      }
      for (const part of S.chunk(ops, 500)) await Model.bulkWrite(part, { ordered: false });
      const keep = new Set([...writtenIds]);
      for (const part of S.chunk(removals.filter((id) => !keep.has(String(id))), 500)) {
        await Model.bulkWrite(part.map((id) => ({ deleteOne: { filter: { _id: id } } })), { ordered: false });
      }
    }
    log(`${dryRun ? '[dry-run] ' : ''}${table}: ${rep.total} docs, ${rep.idConverted} ids converted, ${rep.fkRewritten} references rewritten, ${rep.duplicatesMerged} duplicates merged, ${rep.normalised} docs updated`);
  }

  for (const m of report.merges.slice(0, sampleLimit)) log(`  merged ${m.collection}: ${m.merged} -> kept ${m.kept}`);
  if (report.merges.length > sampleLimit) log(`  ... and ${report.merges.length - sampleLimit} more merges`);
  for (const w of report.warnings.slice(0, sampleLimit)) log(`  warning: ${w}`);
  if (!dryRun) {
    await models.SyncMeta.updateOne({ _id: 'protocol' }, { $set: { version: 2, migrated_at: now } }, { upsert: true });
    log('Protocol marker written: tablets with the new version can sync now.');
  } else {
    log('Dry run: nothing was written.');
  }
  report.totalWrites = Object.values(report.collections).reduce((a, c) => a + c.writes, 0);
  return report;
}

module.exports = { migrateMaster, DUPLICATE_KEYS };
