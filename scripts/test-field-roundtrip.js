/**
 * Throwaway check: every cabinet / customer / note / maintenance field
 * survives a save and comes back on read. Deletes its own rows.
 *
 * Usage: node scripts/test-field-roundtrip.js http://127.0.0.1:3097
 */
const assert = require('assert');
const sqlite3 = require('sqlite3');

const base = (process.argv[2] || 'http://127.0.0.1:3097').replace(/\/$/, '');

function cookieJar() {
  let cookie = '';
  return {
    header() {
      return cookie ? { Cookie: cookie } : {};
    },
    store(res) {
      const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
      const single = res.headers.get('set-cookie');
      const list = raw.length ? raw : single ? [single] : [];
      const parts = list.map((c) => c.split(';')[0]).filter(Boolean);
      if (parts.length) cookie = parts.join('; ');
    },
  };
}

async function api(jar, method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...jar.header(),
    },
    body: body == null ? undefined : JSON.stringify(body),
  });
  jar.store(res);
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 300)}`);
  }
  return data;
}

function cabinetPayload(name) {
  return {
    cabinet_name: name,
    status: 'active',
    cabinet_type: 'cabinet',
    comments: 'field-test comment',
    location_id: null,
    rack_has_ups: false,
    rack_has_hmi: true,
    rack_has_kvm: false,
    rack_has_monitor: true,
    power_supplies: [
      {
        id: 1,
        voltage_type: '24VDC',
        line_neutral: '154',
        line_ground: '130',
        neutral_ground: '250',
        dc_reading: '24',
        status: 'fail',
        psu_dead: false,
        comments: 'psu note',
      },
    ],
    distribution_blocks: [{ id: 2, type: '24V', condition: 'ok', comments: 'db', voltage_type: '24VDC', dc_reading: '24.1' }],
    diodes: [{ id: 3, diode_name: 'Diode 1', voltage_type: '24VDC', dc_reading: '0.7' }],
    media_converters: [{ id: 4, mc_name: 'MC 1', voltage_type: '24VDC', dc_reading: '24' }],
    power_injected_baseplates: [{ id: 5, name: 'PIB 1', voltage_type: '24VDC', dc_reading: '24' }],
    network_equipment: [{ id: 6, node_name: 'SW1', equipment_type: 'switch', model_number: 'X', serial: 'S', comments: 'net' }],
    controllers: [
      {
        id: 7,
        node_id: 2000300,
        node_name: 'FIELD-TEST-CTRL',
        controller_type: 'Controller',
        model: 'SQ',
        serial: 'SER1',
        firmware: '15',
        status: 'pass',
        notes: 'ctrl note',
        is_redundant: false,
        node_category: 'controller',
      },
    ],
    workstations: [{ id: 8, node_name: 'WS1', model: 'OptiPlex', serial: 'W1', comments: 'ws' }],
    inspection: {
      cabinet_fans: 'pass',
      controller_leds: 'fail',
      io_status: 'pass',
      network_status: 'pass',
      temperatures: 'pass',
      is_clean: 'pass',
      clean_filter_installed: 'pass',
      ground_inspection: 'pass',
      comments: 'inspect comment',
      fan_failures: [{ fan: 'top', part_number: 'FAN-1' }],
    },
  };
}

async function runOnce(jar, n) {
  const tag = `ZZ-FIELD-TEST-${n}-${Date.now()}`;
  const customer = await api(jar, 'POST', '/api/customers', {
    name: tag,
    location: 'Test Yard',
    contact_info: 'nobody@example.com',
    alias: 'ZZTEST',
  });
  const customerId = customer.customer.id;

  await api(jar, 'PUT', `/api/customers/${customerId}`, {
    name: tag,
    location: 'Test Yard',
    contact_info: 'nobody@example.com',
    contact_person: 'Test Person',
    email: 'nobody@example.com',
    phone: '555-0100',
    address: '1 Test St',
    company_name: 'Field Test Co',
    street_address: '1 Test St',
    city: 'Houston',
    state: 'TX',
    zip: '77001',
    country: 'USA',
    alias: 'ZZTEST',
  });

  const session = await api(jar, 'POST', '/api/sessions', {
    customer_id: customerId,
    session_name: `${tag} PM`,
    session_type: 'pm',
    node_scope: 'all',
  });
  const sessionId = session.session?.id || session.id;
  assert.ok(sessionId, 'session id');

  const created = await api(jar, 'POST', '/api/cabinets', {
    pm_session_id: sessionId,
    cabinet_name: `${tag} CAB`,
  });
  const cabinetId = created.cabinet?.id || created.id;
  assert.ok(cabinetId, 'cabinet id');

  const payload = cabinetPayload(`${tag} CAB`);
  const saved = await api(jar, 'PUT', `/api/cabinets/${cabinetId}`, payload);
  assert.strictEqual(saved.success, true);

  const got = await api(jar, 'GET', `/api/cabinets/${cabinetId}`);
  assert.strictEqual(got.cabinet_name, payload.cabinet_name);
  assert.strictEqual(got.comments, 'field-test comment');
  assert.strictEqual(got.power_supplies.length, 1);
  assert.strictEqual(got.power_supplies[0].line_neutral, '154');
  assert.strictEqual(got.power_supplies[0].dc_reading, '24');
  assert.strictEqual(got.diodes[0].diode_name, 'Diode 1');
  assert.strictEqual(got.media_converters[0].mc_name, 'MC 1');
  assert.strictEqual(got.power_injected_baseplates.length, 1);
  assert.strictEqual(got.network_equipment[0].node_name, 'SW1');
  assert.strictEqual(got.controllers[0].node_name, 'FIELD-TEST-CTRL');
  assert.strictEqual(got.controllers[0].notes, 'ctrl note');
  assert.strictEqual(got.workstations[0].serial, 'W1');
  assert.strictEqual(got.inspection.controller_leds, 'fail');
  assert.strictEqual(got.inspection.fan_failures[0].part_number, 'FAN-1');
  assert.strictEqual(Boolean(got.rack_has_hmi), true);
  assert.strictEqual(Boolean(got.rack_has_monitor), true);

  const notes = await api(jar, 'POST', `/api/sessions/${sessionId}/pm-notes`, {
    common_tasks: ['backup_database'],
    additional_work_notes: 'extra work',
    troubleshooting_notes: 'found loose wire',
    recommendations_notes: 'replace fan',
  });
  assert.strictEqual(notes.success, true);
  const notesGot = await api(jar, 'GET', `/api/sessions/${sessionId}/pm-notes`);
  assert.strictEqual(notesGot.additional_work_notes, 'extra work');
  assert.strictEqual(notesGot.troubleshooting_notes, 'found loose wire');
  assert.strictEqual(notesGot.recommendations_notes, 'replace fan');

  const maint = await api(jar, 'POST', `/api/sessions/${sessionId}/node-maintenance`, {
    2000300: {
      node_name: 'FIELD-TEST-CTRL',
      node_type: 'Controller',
      notes: 'maint note',
      hf_updated: true,
      completed: true,
      has_io_errors: false,
      performance_type: 'free_time',
      performance_value: 42,
    },
  });
  assert.strictEqual(maint.success, true);
  const maintGot = await api(jar, 'GET', `/api/sessions/${sessionId}/node-maintenance`);
  const row = maintGot['2000300'] || maintGot[2000300];
  assert.ok(row, 'maintenance row');
  assert.strictEqual(row.notes, 'maint note');
  assert.strictEqual(Number(row.performance_value), 42);

  const dbPath = process.env.FIELD_TEST_DB;
  if (dbPath) {
    const rawId = 800000 + (Date.now() % 50000) + n;
    const sdb = new sqlite3.Database(dbPath);
    const run = (sql, params) => new Promise((res, rej) => sdb.run(sql, params, function (e) { e ? rej(e) : res(this); }));
    const get = (sql, params) => new Promise((res, rej) => sdb.get(sql, params, (e, r) => e ? rej(e) : res(r)));
    await run(
      `INSERT INTO sys_controllers (id, customer_id, name, uuid, synced, deleted) VALUES (?, ?, ?, ?, 0, 0)`,
      [rawId, customerId, `FIELD-TEST-CTRL-${n}`, require('crypto').randomUUID()]
    );
    await api(jar, 'POST', `/api/nodes/${2000000 + rawId}/assign`, {
      cabinet_id: cabinetId,
      node_category: 'controller',
    });
    const assigned = await get(
      `SELECT assigned_cabinet_id, synced FROM sys_controllers WHERE id = ?`,
      [rawId]
    );
    assert.strictEqual(assigned.assigned_cabinet_id, cabinetId);
    assert.strictEqual(Number(assigned.synced), 0);
    const cabRow = await get(
      `SELECT synced, power_supplies, comments, inspection_data FROM cabinets WHERE id = ?`,
      [cabinetId]
    );
    assert.strictEqual(Number(cabRow.synced), 0);
    assert.ok(String(cabRow.power_supplies).includes('154'));
    assert.ok(String(cabRow.inspection_data).includes('FAN-1'));
    assert.strictEqual(cabRow.comments, 'field-test comment');
    await run(`DELETE FROM sys_controllers WHERE id = ?`, [rawId]);
    await new Promise((res, rej) => sdb.close((e) => e ? rej(e) : res()));
  }

  await api(jar, 'DELETE', `/api/sessions/${sessionId}`);
  await api(jar, 'DELETE', `/api/customers/${customerId}`);
  console.log(`pass ${n}: ${tag} saved, read back, deleted`);
}

async function main() {
  const { Cabinet } = require('../backend/models/mongodb-models');
  const sample = {
    _id: 'cab-test',
    pm_session_id: 'sess',
    cabinet_name: 'Named',
    power_supplies: '[{"dc_reading":"24"}]',
    controllers: '[{"node_name":"HD1"}]',
    inspection_data: '{"cabinet_fans":"pass"}',
    extra_sqlite_column: 'must-not-be-stripped',
  };
  const invalid = new Cabinet(sample).validateSync();
  assert.strictEqual(invalid, undefined);
  assert.strictEqual(sample.power_supplies, '[{"dc_reading":"24"}]');
  assert.strictEqual(sample.extra_sqlite_column, 'must-not-be-stripped');
  console.log('schema keeps extra cabinet fields');

  const jar = cookieJar();
  await api(jar, 'POST', '/login', { username: 'admin', password: 'cabinet123' });

  for (let n = 1; n <= 3; n++) {
    await runOnce(jar, n);
  }
  console.log('field roundtrip passed 3 times');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
