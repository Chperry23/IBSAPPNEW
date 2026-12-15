const assert = require('assert');
const os = require('os');
const path = require('path');
const fs = require('fs');

const dbFile = path.join(os.tmpdir(), `cpm-registry-cache-${process.pid}-${Date.now()}.db`);
process.env.DB_PATH = dbFile;
const { initializeDatabase } = require('../config/init-db');
const db = require('../config/database');
const { createRegistryCache, createDirectRegistry } = require('./registry-cache');

async function run(sql, params = []) {
  return db.prepare(sql).run(params);
}

(async () => {
  const originalLog = console.log;
  console.log = () => {};
  await initializeDatabase();
  console.log = originalLog;
  const { resolveRegistryNodeById } = require('../routes/nodes');

  await run(`INSERT INTO customers (id, name) VALUES (7, 'Cust 7'), (8, 'Cust 8')`);
  await run(`INSERT INTO sys_controllers (id, customer_id, name, model, serial_number, deleted) VALUES
    (11, 7, 'CTRL-A', 'MX', 'S1', 0), (12, 7, 'CTRL-OLD', 'SX', 'S2', 1), (13, 8, 'OTHER-CUST', 'MX', 'S3', 0)`);
  await run(`INSERT INTO sys_charms_io_cards (id, customer_id, name, model, deleted) VALUES
    (21, 7, 'CIOC-1', 'CIOC', 0), (22, 7, 'CSLS-1', 'CSLS', 0)`);
  await run(`INSERT INTO sys_workstations (id, customer_id, name, type, deleted) VALUES (31, 7, 'OWS-1', 'Local Operator', 0)`);
  await run(`INSERT INTO sys_smart_switches (id, customer_id, name, model) VALUES (41, 7, 'SW-1', 'RM100')`);
  await run(`INSERT INTO nodes (id, customer_id, node_name, node_type) VALUES (900, 7, 'LEGACY-1', 'Controller')`);

  const ids = [2000011, 2000012, 2000013, 2100011, 4000021, 4000022, 4100021, 1000031, 3000041, 900, 11, 21, 999999, 5];
  const cache = createRegistryCache(db, 7);
  for (const id of ids) {
    const direct = await resolveRegistryNodeById(id, 7, {}, createDirectRegistry(db, 7));
    const cached = await resolveRegistryNodeById(id, 7, {}, cache);
    assert.deepStrictEqual(cached, direct, `cached and direct lookups differ for ${id}`);
  }

  const ctrl = await resolveRegistryNodeById(2000011, 7, {}, cache);
  assert.strictEqual(ctrl.node_name, 'CTRL-A');
  assert.strictEqual(await resolveRegistryNodeById(2000012, 7, {}, cache), null, 'deleted controller is not live');
  assert.strictEqual(await resolveRegistryNodeById(2000013, 7, {}, cache), null, 'other customer row is not used');
  const partner = await resolveRegistryNodeById(2100011, 7, {}, cache);
  assert.strictEqual(partner.node_name, 'CTRL-A-partner');
  const csls = await resolveRegistryNodeById(4000022, 7, {}, cache);
  assert.strictEqual(csls.node_type, 'CSLS');
  const raw = await resolveRegistryNodeById(31, 7, { node_category: 'workstation' }, cache);
  assert.strictEqual(raw.node_name, 'OWS-1', 'raw id resolves through this customer only');

  console.log('registry-cache tests passed');
  db.close?.();
  setTimeout(() => { try { fs.unlinkSync(dbFile); } catch (_) {} process.exit(0); }, 200);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
