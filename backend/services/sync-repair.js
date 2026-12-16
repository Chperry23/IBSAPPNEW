// Local duplicate repair for a tablet database. CLI: scripts/repair-local-duplicates.js.
//
// Finds live rows that describe the same thing (same customer name, same node name for a customer, same
// session+node maintenance/tracker row, same PM notes session, ...) and MERGES them:
//   - the kept row is the one already in the right place, else the oldest one;
//   - every column takes the newest non-empty value of the group;
//   - the other rows are soft-deleted (deleted=1, deleted_by='merged:<kept uuid>'), never removed;
//   - rows that pointed at a merged-away parent are re-pointed to the kept parent.
// Every merge is written to the sync_repairs table and returned in the report. The triggers mark the
// changed rows unsynced, so the next sync carries the repair to the master and the other tablets.
const fs = require('fs');
const os = require('os');
const path = require('path');
const S = require('./sync-schema');

const DUPLICATE_KEYS = {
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
const NOT_MERGED = new Set(['id', 'uuid', 'synced', 'rev', 'local_ver', 'device_id', 'created_at', 'updated_at', 'deleted', 'deleted_by']);
const isEmpty = (v) => v === null || v === undefined || v === '';
const keyPart = (v) => (isEmpty(v) ? '' : String(v).trim().toLowerCase());

async function repairDuplicatesInDb(db, log) {
  const report = { tables: {}, merges: [] };
  const present = await S.existingTables(db);
  const redirect = {}; // table -> Map(old id -> kept id)
  const now = S.nowIso();

  await S.withTransaction(db, async () => {
    for (const table of S.SYNCED_TABLES) {
      if (!present.has(table)) continue;
      const spec = S.TABLES[table];
      redirect[table] = new Map();
      const rep = { groups: 0, merged: 0, repointed: 0 };
      const cols = new Set((await S.tableColumns(db, table)).map((c) => c.name));
      const rows = await S.all(db, `SELECT * FROM ${table} WHERE COALESCE(deleted, 0) = 0 ORDER BY id`);
      // FK values as they will be after re-pointing to merged parents
      const target = (row, col) => {
        const parent = spec.fks[col];
        const m = parent && redirect[parent];
        return m && m.has(row[col]) ? m.get(row[col]) : row[col];
      };
      const keyCols = (DUPLICATE_KEYS[table] || []).filter((c) => cols.has(c));
      const losers = new Set();
      if (keyCols.length && keyCols.length === (DUPLICATE_KEYS[table] || []).length) {
        const groups = new Map();
        for (const row of rows) {
          const k = keyCols.map((c) => keyPart(target(row, c))).join('\u0001');
          if (keyCols.some((c) => isEmpty(target(row, c)))) continue;
          if (!groups.has(k)) groups.set(k, []);
          groups.get(k).push(row);
        }
        for (const group of groups.values()) {
          if (group.length < 2) continue;
          rep.groups++;
          const inPlace = (row) => Object.keys(spec.fks).every((c) => !cols.has(c) || target(row, c) === row[c]);
          group.sort((a, b) => (Number(inPlace(b)) - Number(inPlace(a))) || (S.tsMs(a.created_at) - S.tsMs(b.created_at)) || (a.id < b.id ? -1 : 1));
          const keep = group[0];
          const byAge = [...group].sort((a, b) => S.tsMs(a.updated_at) - S.tsMs(b.updated_at));
          const merged = {};
          for (const row of byAge) for (const [c, v] of Object.entries(row)) if (!NOT_MERGED.has(c) && !isEmpty(v)) merged[c] = v;
          for (const c of keyCols) merged[c] = keep[c];
          const changes = Object.keys(merged).filter((c) => String(merged[c]) !== String(keep[c]) && !spec.fks[c]);
          if (changes.length) {
            await S.run(db, `UPDATE ${table} SET ${changes.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, [...changes.map((c) => merged[c]), keep.id]);
          }
          for (const loser of group.slice(1)) {
            losers.add(loser.id);
            redirect[table].set(loser.id, keep.id);
            await S.run(db, `UPDATE ${table} SET deleted = 1, deleted_by = ? WHERE id = ?`, [`merged:${keep.uuid}`, loser.id]);
            const detail = { key: keyCols.map((c) => `${c}=${target(loser, c)}`).join(', '), changedColumns: changes, mergedRow: loser };
            await S.run(db, 'INSERT INTO sync_repairs (created_at, table_name, kept_id, merged_id, detail) VALUES (?, ?, ?, ?, ?)',
              [now, table, String(keep.id), String(loser.id), JSON.stringify(detail)]);
            report.merges.push({ table, kept: keep.id, merged: loser.id, key: detail.key, changedColumns: changes });
            log(`merged ${table} ${loser.id} into ${keep.id} (${detail.key})${changes.length ? `; took newer ${changes.join(', ')}` : ''}`);
            rep.merged++;
          }
        }
      }
      // Re-point every live row whose parent was merged away. Tombstones keep their old parent (re-pointing
      // them could collide with the kept row on a UNIQUE key); OR IGNORE leaves a row alone on such a clash.
      for (const col of Object.keys(spec.fks).filter((c) => cols.has(c))) {
        const m = redirect[spec.fks[col]];
        if (!m || !m.size) continue;
        for (const [from, to] of m) {
          const res = await S.run(db, `UPDATE OR IGNORE ${table} SET ${col} = ? WHERE ${col} = ? AND COALESCE(deleted, 0) = 0`, [to, from]);
          rep.repointed += res.changes;
        }
      }
      if (rep.groups || rep.repointed) report.tables[table] = rep;
    }
  });
  return report;
}

// dryRun: the repair runs on a temporary copy of the database and the report says what would change.
async function repairLocalDuplicates(db, { dryRun = true, dataDir, log = console.log, openDatabase } = {}) {
  if (dryRun) {
    if (!openDatabase) throw new Error('dry run needs openDatabase(file) to open the temporary copy');
    const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cabinet-repair-')), 'copy.db');
    await S.run(db, 'VACUUM INTO ?', [tmp]);
    const copy = await openDatabase(tmp);
    try {
      await S.ensureSyncSchema(copy);
      const report = await repairDuplicatesInDb(copy, (m) => log(`[dry-run] ${m}`));
      report.dryRun = true;
      return report;
    } finally {
      await new Promise((r) => copy.close(() => r()));
      fs.rmSync(path.dirname(tmp), { recursive: true, force: true });
    }
  }
  const backupFile = await S.backupDatabase(db, dataDir, 'pre-repair');
  log(`backup written to ${backupFile}`);
  await S.ensureSyncSchema(db);
  const report = await repairDuplicatesInDb(db, log);
  report.dryRun = false;
  report.backupFile = backupFile;
  return report;
}

module.exports = { repairLocalDuplicates, repairDuplicatesInDb, DUPLICATE_KEYS };
