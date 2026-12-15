const assert = require('assert');
const os = require('os');
const path = require('path');
const fs = require('fs');

const dbFile = path.join(os.tmpdir(), `cpm-copy-test-${process.pid}-${Date.now()}.db`);
process.env.DB_PATH = dbFile;

(async () => {
  const quiet = console.log;
  console.log = () => {};
  const { initializeDatabase } = require('../config/init-db');
  const db = require('../config/database');
  await initializeDatabase();
  console.log = quiet;

  const { copySessionStructure, listStartOptions } = require('./session-copy');
  const { listCustomerRegistryNodesForScope } = require('../utils/session-node-scope');
  const run = (sql, params = []) => db.prepare(sql).run(params);
  const get = (sql, params = []) => db.prepare(sql).get(params);
  const all = (sql, params = []) => db.prepare(sql).all(params);

  await run(`INSERT INTO customers (id, name, uuid) VALUES (7, 'Plant', 'c7')`);
  await run(`INSERT INTO sys_controllers (id, customer_id, name, uuid) VALUES (1, 7, 'CTRL-1', 'k1'), (2, 7, 'CTRL-2', 'k2')`);
  await run(`INSERT INTO sessions (id, customer_id, user_id, session_name, status, prepared_by, uuid, completed_at)
             VALUES ('old', 7, 1, 'Plant PM-1/1/2026', 'completed', '["Hunter Perry"]', 'u-old', '2026-01-02')`);
  await run(`INSERT INTO cabinet_locations (id, session_id, location_name, uuid) VALUES ('loc-old', 'old', 'North', 'l1')`);
  await run(`INSERT INTO cabinets (id, pm_session_id, cabinet_name, status, location_id, power_supplies, diodes, inspection_data, controllers, uuid)
             VALUES ('cab-old', 'old', 'CAB-1', 'completed', 'loc-old', ?, ?, ?, ?, 'cab-old')`, [
    JSON.stringify([{ voltage_type: '24VDC', dc_reading: '24.1', line_neutral: '120', status: 'fail', comments: 'keep me' }]),
    JSON.stringify([{ diode_name: 'D1', dc_reading: '23.9', status: 'fail' }]),
    JSON.stringify({ cabinet_fans: 'fail', comments: 'old note', fan_count: 2 }),
    JSON.stringify([{ node_id: 2000001, node_name: 'CTRL-1', node_category: 'controller' }]),
  ]);
  await run(`UPDATE sys_controllers SET assigned_cabinet_id = 'cab-old' WHERE id = 1`);
  // CTRL-2 was taken off the old PM's equipment list.
  await run(`INSERT INTO session_node_maintenance (session_id, node_id, node_name, node_type, deleted, uuid)
             VALUES ('old', 2000002, 'CTRL-2', 'Controller', 1, 'm1')`);

  // Everything: cabinets, equipment list, prepared by.
  await run(`INSERT INTO sessions (id, customer_id, user_id, session_name, uuid) VALUES ('new', 7, 1, 'Plant PM-2/1/2026', 'u-new')`);
  const copied = await copySessionStructure('old', 'new', { cabinets: true, equipment: true, preparedBy: true });
  assert.strictEqual(copied.cabinets, 1);
  assert.strictEqual(copied.locations, 1);
  assert.strictEqual(copied.assignments, 1);
  assert.strictEqual(copied.nodeScope, 'selected');

  const cab = await get(`SELECT * FROM cabinets WHERE pm_session_id = 'new'`);
  assert.strictEqual(cab.status, 'active');
  const ps = JSON.parse(cab.power_supplies)[0];
  assert.strictEqual(ps.dc_reading, '');
  assert.strictEqual(ps.line_neutral, '');
  assert.strictEqual(ps.status, 'pass');
  assert.strictEqual(ps.comments, 'keep me', 'labels and comments on equipment stay');
  assert.strictEqual(JSON.parse(cab.diodes)[0].diode_name, 'D1');
  assert.strictEqual(JSON.parse(cab.diodes)[0].dc_reading, '');
  const insp = JSON.parse(cab.inspection_data);
  assert.deepStrictEqual(insp, { cabinet_fans: 'pass', comments: '', fan_count: 2 });
  const newLoc = await get(`SELECT * FROM cabinet_locations WHERE session_id = 'new'`);
  assert.strictEqual(cab.location_id, newLoc.id, 'cabinet points at the copied location');
  assert.ok(cab.uuid && cab.synced === 0, 'copied cabinet uploads');
  assert.strictEqual((await get(`SELECT assigned_cabinet_id FROM sys_controllers WHERE id = 1`)).assigned_cabinet_id, cab.id);
  assert.strictEqual((await get(`SELECT prepared_by FROM sessions WHERE id = 'new'`)).prepared_by, '["Hunter Perry"]');
  const excluded = await all(`SELECT node_id FROM session_node_maintenance WHERE session_id = 'new' AND deleted = 1`);
  assert.deepStrictEqual(excluded.map((r) => r.node_id), [2000002]);

  // A controller added by a new registry import is not excluded, so it shows up unassigned.
  await run(`INSERT INTO sys_controllers (id, customer_id, name, uuid) VALUES (3, 7, 'CTRL-3', 'k3')`);
  const registry = await listCustomerRegistryNodesForScope(7);
  const excludedIds = new Set(excluded.map((r) => r.node_id));
  const visible = registry.filter((n) => !excludedIds.has(n.id)).map((n) => n.node_name);
  assert.deepStrictEqual(visible.sort(), ['CTRL-1', 'CTRL-3']);
  assert.strictEqual((await get(`SELECT assigned_cabinet_id FROM sys_controllers WHERE id = 3`)).assigned_cabinet_id, null);

  // Nothing copied: blank PM with the full registry.
  await run(`INSERT INTO sessions (id, customer_id, user_id, session_name, uuid) VALUES ('blank', 7, 1, 'Plant PM-3/1/2026', 'u-blank')`);
  const none = await copySessionStructure('old', 'blank', { cabinets: false, equipment: false });
  assert.strictEqual(none.cabinets, 0);
  assert.strictEqual(none.nodeScope, 'all');
  assert.strictEqual((await get(`SELECT COUNT(*) AS n FROM cabinets WHERE pm_session_id = 'blank'`)).n, 0);
  assert.strictEqual((await get(`SELECT COUNT(*) AS n FROM session_node_maintenance WHERE session_id = 'blank'`)).n, 0);
  assert.strictEqual((await get(`SELECT prepared_by FROM sessions WHERE id = 'blank'`)).prepared_by, null);

  // Start options: completed PM first, with counts.
  const options = await listStartOptions(7);
  assert.strictEqual(options.sessions[0].id, 'old');
  assert.strictEqual(options.sessions[0].cabinet_count, 1);
  assert.strictEqual(options.sessions[0].location_count, 1);
  assert.strictEqual(options.registry.controllers, 3);
  // CTRL-1 was in a cabinet, CTRL-2 was taken off that PM, CTRL-3 is new.
  assert.deepStrictEqual(options.sessions[0].registry_new, ['CTRL-3']);
  assert.deepStrictEqual(options.sessions[0].registry_gone, []);
  await run(`UPDATE sys_controllers SET deleted = 1 WHERE id = 1`);
  const afterRetire = await listStartOptions(7);
  assert.deepStrictEqual(afterRetire.sessions[0].registry_gone, ['CTRL-1'], 'retired controller from a cabinet is reported');

  await assert.rejects(copySessionStructure('missing', 'blank'), /Source session not found/);

  await new Promise((resolve) => db.close ? db.close(resolve) : resolve());
  try { fs.unlinkSync(dbFile); } catch (_) { /* Windows may hold the file briefly */ }
  console.log('session-copy tests passed');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
