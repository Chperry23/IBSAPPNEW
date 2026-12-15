/**
 * Hide duplicate maintenance rows on one session and point cabinet slots at the
 * live registry id. Reads and writes only the sqlite file you pass. Does not
 * sync, and does not change the synced flag (rows already queued stay queued).
 *
 *   node scripts/repair-shell-pe-duplicates.js --db "path" --session <id> --apply
 */
const fs = require('fs');
const path = require('path');
const sqlite3 = require('sqlite3');

const ID_WORKSTATION = 1000000;
const ID_CONTROLLER = 2000000;
const ID_SWITCH = 3000000;
const ID_CIOC = 4000000;

function arg(name) {
  const i = process.argv.indexOf(name);
  return i === -1 ? null : process.argv[i + 1] || null;
}

function keyOf(name) {
  return String(name || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function open(file) {
  const db = new sqlite3.Database(file);
  const all = (sql, params = []) => new Promise((res, rej) => db.all(sql, params, (e, r) => (e ? rej(e) : res(r))));
  const run = (sql, params = []) => new Promise((res, rej) => db.run(sql, params, function onRun(e) {
    if (e) rej(e);
    else res(this.changes);
  }));
  const exec = (sql) => new Promise((res, rej) => db.exec(sql, (e) => (e ? rej(e) : res())));
  return { db, all, run, exec };
}

function blank(value) {
  return value == null || String(value).trim() === '';
}

const COPY_FIELDS = ['notes', 'free_time', 'performance_value', 'dv_reason', 'os_reason', 'macafee_reason', 'hf_reason', 'firmware_reason'];

async function main() {
  const dbPath = arg('--db');
  const sessionId = arg('--session');
  const apply = process.argv.includes('--apply');
  if (!dbPath || !sessionId) {
    throw new Error('Pass --db <file> --session <id> and --apply to write');
  }
  const abs = path.resolve(dbPath);
  if (!fs.existsSync(abs)) throw new Error(`Database not found: ${abs}`);

  const { db, all, run, exec } = open(abs);
  const session = (await all('SELECT id, customer_id, session_name FROM sessions WHERE id = ?', [sessionId]))[0];
  if (!session) throw new Error(`Session not found: ${sessionId}`);
  const customerId = session.customer_id;

  const live = new Set();
  for (const row of await all('SELECT id FROM sys_workstations WHERE customer_id = ? AND COALESCE(deleted,0)=0', [customerId])) {
    live.add(ID_WORKSTATION + row.id);
  }
  for (const row of await all('SELECT id FROM sys_controllers WHERE customer_id = ? AND COALESCE(deleted,0)=0', [customerId])) {
    live.add(ID_CONTROLLER + row.id);
  }
  for (const row of await all('SELECT id FROM sys_smart_switches WHERE customer_id = ? AND COALESCE(deleted,0)=0', [customerId])) {
    live.add(ID_SWITCH + row.id);
  }
  for (const row of await all('SELECT id FROM sys_charms_io_cards WHERE customer_id = ? AND COALESCE(deleted,0)=0', [customerId])) {
    live.add(ID_CIOC + row.id);
  }

  const rows = await all(
    `SELECT * FROM session_node_maintenance WHERE session_id = ? AND COALESCE(deleted,0)=0 AND node_name IS NOT NULL AND TRIM(node_name) != ''`,
    [sessionId]
  );
  const groups = new Map();
  for (const row of rows) {
    const key = keyOf(row.node_name);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }

  const remap = new Map();
  const plans = [];
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const keepers = group.filter((row) => live.has(Number(row.node_id)));
    const keeper = keepers[0] || group.slice().sort((a, b) => Number(b.node_id) - Number(a.node_id))[0];
    const losers = group.filter((row) => row.id !== keeper.id);
    if (!losers.length) continue;
    plans.push({ keeper, losers });
    for (const loser of losers) {
      if (keyOf(loser.node_name) === keyOf(keeper.node_name)) remap.set(Number(loser.node_id), Number(keeper.node_id));
    }
  }

  console.log(`Session ${session.session_name} (${sessionId})`);
  console.log(`Duplicate names: ${plans.length}`);
  for (const plan of plans) {
    console.log(`  keep ${plan.keeper.node_id} ${plan.keeper.node_name}  hide ${plan.losers.map((r) => r.node_id).join(', ')}`);
  }

  const cabs = await all(
    `SELECT id, cabinet_name, controllers, workstations, network_equipment FROM cabinets WHERE pm_session_id = ?`,
    [sessionId]
  );
  let slots = 0;
  for (const cab of cabs) {
    for (const column of ['controllers', 'workstations', 'network_equipment']) {
      let parsed;
      try { parsed = JSON.parse(cab[column] || '[]'); } catch { parsed = []; }
      const list = Array.isArray(parsed) ? parsed : (parsed?.switches || []);
      for (const item of list) {
        const next = remap.get(Number(item?.node_id));
        if (next && next !== Number(item.node_id)) slots += 1;
      }
    }
  }
  console.log(`Cabinet slots to retarget: ${slots}`);

  if (!apply) {
    console.log('Dry run. Pass --apply to write this file.');
    db.close();
    return;
  }

  await exec('BEGIN');
  try {
    for (const plan of plans) {
      const sets = [];
      const params = [];
      for (const field of COPY_FIELDS) {
        if (!blank(plan.keeper[field])) continue;
        const from = plan.losers.find((row) => !blank(row[field]));
        if (!from) continue;
        sets.push(`${field} = ?`);
        params.push(from[field]);
      }
      if (sets.length) {
        await run(
          `UPDATE session_node_maintenance SET ${sets.join(', ')} WHERE id = ?`,
          [...params, plan.keeper.id]
        );
      }
      for (const loser of plan.losers) {
        await run(
          `UPDATE session_node_maintenance SET deleted = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
          [loser.id]
        );
      }
    }

    for (const cab of cabs) {
      const patch = {};
      let changed = false;
      for (const column of ['controllers', 'workstations', 'network_equipment']) {
        let parsed;
        try { parsed = JSON.parse(cab[column] || '[]'); } catch { parsed = []; }
        const wrapped = !Array.isArray(parsed);
        const list = wrapped ? (parsed?.switches || []) : parsed;
        for (const item of list) {
          const next = remap.get(Number(item?.node_id));
          if (!next || next === Number(item.node_id)) continue;
          item.node_id = next;
          changed = true;
        }
        if (wrapped) parsed.switches = list;
        patch[column] = JSON.stringify(parsed);
      }
      if (changed) {
        await run(
          `UPDATE cabinets SET controllers = ?, workstations = ?, network_equipment = ? WHERE id = ?`,
          [patch.controllers, patch.workstations, patch.network_equipment, cab.id]
        );
      }
    }
    await exec('COMMIT');
  } catch (error) {
    await exec('ROLLBACK');
    throw error;
  }

  const unsynced = await all(
    `SELECT COUNT(*) AS n FROM session_node_maintenance WHERE session_id = ? AND COALESCE(synced,0)=0`,
    [sessionId]
  );
  console.log(`Wrote repairs. This session still has ${unsynced[0].n} unsynced maintenance rows. Do not sync this database.`);
  db.close();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
