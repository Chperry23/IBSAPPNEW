#!/usr/bin/env node
/*
 * Cabinet PM (server-tablet.js) backend end-to-end / regression pass.
 *
 * Origin: ibs-audit/backend-tests/e2e.js (audit baseline: 104 checks, 62 fail on a
 * fresh DB). Extended by the route fix (Team C) with a check per fix. Differences
 * from the audit version, all deliberate:
 *   - completed-session lock answers 423 Locked (was expected as 403)
 *   - duplicate names answer 409 Conflict (was expected as 400)
 *   - deletes are soft, so "orphan" checks look for LIVE rows under deleted parents
 *   - node CSV comes from tests/api/fixtures/deltav-sample.csv (synthetic data)
 * Run it through tests/api/run.sh (npm run test:api), never against a real install.
 *
 * Every check asserts the CORRECT (desired) behaviour. A FAIL therefore means
 * "bug present"; once the fix phase lands, the suite should go green.
 * Each check carries the punch-list ID (API-xx) it proves, where applicable.
 *
 * Usage (Node >= 18, needs global fetch):
 *   BASE=http://localhost:3999 DB=/path/to/data/cabinet_pm_tablet.db node e2e.js [--patch-schema] [--no-pdf] [--json out.json]
 *
 *   --patch-schema  add the columns that server-tablet.js forgets to create on a
 *                   fresh DB (cabinet_type, workstations, cabinet_location, synced, session_id...)
 *                   so the deeper flows can be exercised. Run once WITHOUT it to prove API-01.
 *   --no-pdf        skip puppeteer PDF routes.
 *   DB              optional; when set, the script inspects SQLite directly for
 *                   orphans / sync flags (needs the sqlite3 module resolvable,
 *                   e.g. run with NODE_PATH=<app>/node_modules).
 *
 * The server must be started against a FRESH database. See run.sh next to this file.
 */
const fs = require('fs');
const path = require('path');

const BASE = process.env.BASE || 'http://localhost:3999';
const DBPATH = process.env.DB || '';
const args = process.argv.slice(2);
const PATCH = args.includes('--patch-schema');
const NOPDF = args.includes('--no-pdf');
const jsonOutIdx = args.indexOf('--json');
const JSON_OUT = jsonOutIdx >= 0 ? args[jsonOutIdx + 1] : null;
const CSV = process.env.CSV || path.join(__dirname, 'fixtures', 'deltav-sample.csv');
const OUTDIR = process.env.OUTDIR || '';           // where PDFs are written for inspection (optional)
const SERVER_PID = process.env.SERVER_PID || '';    // lets the suite count the server's Chromium processes
const { execSync } = require('child_process');
function pdfText(buf) {
  // text of a PDF via poppler's pdftotext (null when it is not installed)
  try {
    const f = path.join(require('os').tmpdir(), `e2e-${process.pid}-${Date.now()}.pdf`);
    fs.writeFileSync(f, buf);
    const out = execSync(`pdftotext -layout "${f}" -`, { stdio: ['ignore', 'pipe', 'ignore'] }).toString();
    fs.unlinkSync(f);
    return out;
  } catch (e) { return null; }
}
function savePdf(name, buf) { if (OUTDIR) fs.writeFileSync(path.join(OUTDIR, name), buf); }

let cookie = '';
const results = [];
const log = [];

async function req(method, url, body, { timeout = 15000, raw = false, auth = true, rawBody } = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeout);
  const headers = { 'Content-Type': 'application/json' };
  if (auth && cookie) headers.Cookie = cookie;
  const started = Date.now();
  try {
    const r = await fetch(BASE + url, {
      method, headers, signal: ctrl.signal,
      body: rawBody !== undefined ? rawBody : (body === undefined ? undefined : JSON.stringify(body)),
    });
    const sc = r.headers.get('set-cookie');
    if (sc && auth) cookie = sc.split(';')[0];
    const ct = r.headers.get('content-type') || '';
    let data;
    if (raw || ct.includes('application/pdf')) data = Buffer.from(await r.arrayBuffer());
    else { const txt = await r.text(); try { data = JSON.parse(txt); } catch { data = txt; } }
    const out = { status: r.status, ct, data, ms: Date.now() - started };
    log.push({ method, url, status: r.status, ms: out.ms, body: typeof data === 'string' ? data.slice(0, 200) : (Buffer.isBuffer(data) ? `<${data.length} bytes>` : JSON.stringify(data).slice(0, 300)) });
    return out;
  } catch (e) {
    const out = { status: e.name === 'AbortError' ? 'TIMEOUT' : 'NETERR', data: String(e), ms: Date.now() - started };
    log.push({ method, url, status: out.status, ms: out.ms });
    return out;
  } finally { clearTimeout(t); }
}

function check(id, name, ok, detail) {
  results.push({ id, name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  [${id}] ${name}${!ok && detail !== undefined ? '\n        -> ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 400) : ''}`);
}

// ---------- optional direct DB access ----------
let sdb = null;
function q(sql, params = []) {
  if (!sdb) return Promise.resolve(null);
  return new Promise((res, rej) => sdb.all(sql, params, (e, rows) => e ? rej(e) : res(rows)));
}
function exec(sql) {
  return new Promise((res) => sdb.run(sql, (e) => res(e ? e.message : 'ok')));
}
// Marks rows as if a sync had just pushed them. With Team A's sync triggers a plain
// UPDATE would be flagged as a local edit again (synced=0); a write that bumps
// local_ver itself is how the sync engine is exempted, so do the same when it exists.
async function simulateSynced(table, where, extraSet = '') {
  const cols = (await q(`PRAGMA table_info(${table})`)).map((c) => c.name);
  const bump = cols.includes('local_ver') ? ', local_ver = COALESCE(local_ver, 0) + 1' : '';
  return exec(`UPDATE ${table} SET synced = 1${extraSet}${bump} WHERE ${where}`);
}

function parseCsvLikeFrontend(text) {
  // mirrors frontend-react/src/pages/Nodes.jsx handleImport
  const lines = text.split('\n').filter((l) => l.trim());
  const headers = lines[0].split(',').map((h) => h.trim());
  const nodes = [];
  for (let i = 1; i < lines.length; i++) {
    const v = lines[i].split(',');
    if (v.length < headers.length) continue;
    const n = {
      node_name: v[0]?.trim(), node_type: v[1]?.trim(), model: v[2]?.trim() || '', description: v[3]?.trim() || '',
      serial: v[4]?.trim() || '', firmware: v[5]?.trim() || '', version: v[6]?.trim() || '', status: v[7]?.trim() || '',
      is_redundant: v[8]?.trim().toLowerCase() === 'yes', os_name: v[9]?.trim() || '', os_service_pack: v[10]?.trim() || '',
      bios_version: v[11]?.trim() || '', oem_type_description: v[12]?.trim() || '',
    };
    if (n.node_name) nodes.push(n);
  }
  return nodes;
}

(async () => {
  if (DBPATH) {
    try { const sqlite3 = require('sqlite3'); sdb = new sqlite3.Database(DBPATH); }
    catch (e) { console.log('NOTE: sqlite3 not resolvable, DB checks skipped:', e.message); }
  }

  // ================= AUTH =================
  let r = await req('GET', '/api/customers', undefined, { auth: false });
  check('-', 'unauthenticated API call is rejected with 401', r.status === 401, r.status);

  r = await req('POST', '/login', { username: 'admin', password: 'wrong' });
  check('-', 'bad password -> 401', r.status === 401, r.status);
  r = await req('POST', '/login', { username: 'admin', password: 'cabinet123' });
  check('-', 'login admin/cabinet123 (seeded default user)', r.status === 200 && r.data.success, r);

  r = await req('POST', '/register', { username: 'x' + Date.now() }, { auth: false, timeout: 5000 });
  check('API-05', 'POST /register without password returns 400 (not hang/500)', r.status === 400, r.status);

  r = await req('POST', '/register', { password: 'abcdefg' }, { auth: false, timeout: 5000 });
  check('API-05', 'POST /register without username returns 400', r.status === 400, r);

  r = await req('POST', '/register', { username: 'admin', password: 'whatever1' }, { auth: false });
  // server core (Team B) closes self-registration once a user exists: 403 is a correct answer too
  check('API-17', 'POST /register with existing username -> 400 "Username already exists" or 403 registration closed (not 500)',
    r.status === 400 || (r.status === 403 && /closed/i.test(String(r.data && r.data.error))), r);

  r = await req('POST', '/api/customers', undefined, { rawBody: '{bad json' });
  check('API-24', 'malformed JSON body returns 400 (not 500)', r.status === 400, r);

  r = await req('GET', '/api/does-not-exist');
  check('API-23', 'unknown /api GET returns 404 JSON (not SPA index.html 200)', r.status === 404, { status: r.status, ct: r.ct });

  // ================= SCHEMA (fresh DB) =================
  if (sdb) {
    const cols = (await q('PRAGMA table_info(cabinets)')).map((c) => c.name);
    check('API-01', 'fresh DB: cabinets has cabinet_type/cabinet_location/workstations/synced columns',
      ['cabinet_type', 'cabinet_location', 'workstations', 'synced'].every((c) => cols.includes(c)), cols.join(','));
    const iicols = (await q('PRAGMA table_info(session_ii_equipment)')).map((c) => c.name);
    check('API-02', 'fresh DB: session_ii_equipment has session_id column (route inserts it)', iicols.includes('session_id'), iicols.join(','));
    const trk = (await q('PRAGMA table_info(session_node_tracker)')).map((c) => c.name);
    check('API-03', 'fresh DB: session_node_tracker has synced column (DELETE session updates it)', trk.includes('synced'), trk.join(','));
    const cust = (await q('PRAGMA table_info(customers)')).map((c) => c.name);
    check('API-21', 'fresh DB: customers/nodes have synced+deleted columns', cust.includes('synced') && cust.includes('deleted'), cust.join(','));
  }

  // ================= CUSTOMERS =================
  r = await req('POST', '/api/customers', {});
  check('API-10', 'POST /api/customers with no name -> 400 validation error', r.status === 400, r);

  r = await req('POST', '/api/customers', { name: 'Audit Plant', location: 'Site A', contact_info: 'x' });
  check('-', 'create customer', r.status === 200 && r.data.customer && r.data.customer.id, r);
  const custId = r.data.customer && r.data.customer.id;

  r = await req('PUT', '/api/customers/999999', { name: 'nope' });
  check('-', 'PUT nonexistent customer -> 404', r.status === 404, r.status);

  r = await req('PUT', `/api/customers/${custId}`, { location: 'only location' });
  check('API-11', 'partial PUT /api/customers (no name) does not 500 / wipe name', r.status === 200 || r.status === 400, r);

  // ================= SESSIONS =================
  r = await req('POST', '/api/sessions', { customer_id: 999999, session_name: 'orphan' });
  check('API-10', 'POST /api/sessions for nonexistent customer -> 4xx (no orphan session)', r.status >= 400 && r.status < 500, r);
  const orphanSessionId = r.data && r.data.session && r.data.session.id;

  r = await req('POST', '/api/sessions', { customer_id: custId });
  check('API-10', 'POST /api/sessions without session_name -> 400', r.status === 400, r);

  r = await req('POST', '/api/sessions', { customer_id: custId, session_name: 'PM 2026', session_type: 'pm' });
  check('-', 'create PM session', r.status === 200 && r.data.session, r);
  const sid = r.data.session.id;

  r = await req('PUT', `/api/sessions/${sid}`, { session_name: 'PM 2026 renamed' });
  let st = await req('GET', `/api/sessions/${sid}/status`);
  check('API-11', 'PUT /api/sessions with only session_name keeps status (not NULL)', st.data && st.data.status === 'active', st.data);
  if (sdb) {
    const s = await q('SELECT synced FROM sessions WHERE id=?', [sid]);
    check('API-20', 'PUT /api/sessions sets synced=0 (sync team)', s[0] && s[0].synced === 0, s);
  }

  // ================= LOCATIONS =================
  r = await req('POST', `/api/sessions/${sid}/locations`, { location_name: 'Building 1' });
  check('-', 'create location', r.status === 200, r);
  const locId = r.data.location && r.data.location.id;
  r = await req('POST', `/api/sessions/${sid}/locations`, { location_name: 'Building 1' });
  check('API-17', 'duplicate location name -> 409 (UNIQUE error code mismatch gave 500)', r.status === 409, r);
  r = await req('POST', `/api/sessions/nonexistent-session/locations`, { location_name: 'Ghost' });
  check('API-10', 'create location on nonexistent session -> 404', r.status === 404, r);

  // ================= SESSION DELETE ATOMICITY (fresh schema) =================
  {
    const x = await req('POST', '/api/sessions', { customer_id: custId, session_name: 'to-delete' });
    const delSid = x.data.session.id;
    await req('POST', `/api/sessions/${delSid}/node-maintenance`, { 5: { dv_checked: true } });
    const d = await req('DELETE', `/api/sessions/${delSid}`);
    check('API-03', 'DELETE /api/sessions/:id succeeds on a fresh DB', d.status === 200, d);
    if (sdb) {
      const s = await q('SELECT deleted FROM sessions WHERE id=?', [delSid]);
      const m = await q('SELECT deleted FROM session_node_maintenance WHERE session_id=?', [delSid]);
      check('API-03', 'session delete is all-or-nothing (no half-deleted children when a later step fails)',
        (s[0].deleted === 1) === m.every((y) => y.deleted === 1), { session: s, maint: m });
    }
  }

  // ================= CABINETS (fresh schema) =================
  r = await req('POST', '/api/cabinets', { pm_session_id: sid, cabinet_name: 'CAB-01', cabinet_date: '2026-12-16' });
  check('API-01', 'POST /api/cabinets works on a fresh DB', r.status === 200, r);

  if (PATCH && sdb) {
    console.log('\n--- applying schema patch (simulating a DB created by an older build / the fix) ---');
    for (const s of [
      'ALTER TABLE cabinets ADD COLUMN cabinet_type TEXT DEFAULT "cabinet"',
      'ALTER TABLE cabinets ADD COLUMN cabinet_location TEXT',
      'ALTER TABLE cabinets ADD COLUMN workstations TEXT DEFAULT "[]"',
      'ALTER TABLE cabinets ADD COLUMN synced INTEGER DEFAULT 0',
      'ALTER TABLE cabinets ADD COLUMN uuid TEXT',
      'ALTER TABLE session_node_tracker ADD COLUMN synced INTEGER DEFAULT 0',
      'ALTER TABLE session_ii_equipment ADD COLUMN session_id TEXT',
      'ALTER TABLE session_ii_checklist ADD COLUMN session_id TEXT',
      'ALTER TABLE session_ii_equipment_used ADD COLUMN session_id TEXT',
    ]) console.log('   ', s.slice(0, 70), '->', await exec(s));
    console.log('');
    if (r.status !== 200) {
      r = await req('POST', '/api/cabinets', { pm_session_id: sid, cabinet_name: 'CAB-01', cabinet_date: '2026-12-16' });
      check('-', 'POST /api/cabinets after schema patch', r.status === 200, r);
    }
  }
  const cab1 = r.data && r.data.cabinet && r.data.cabinet.id;

  r = await req('POST', '/api/cabinets', { pm_session_id: sid, cabinet_name: 'RACK-01', cabinet_type: 'rack' });
  const rack1 = r.data && r.data.cabinet && r.data.cabinet.id;
  r = await req('POST', '/api/cabinets', { pm_session_id: 'no-such-session', cabinet_name: 'ghost' });
  check('API-10', 'POST /api/cabinets for nonexistent session -> 404 (no orphan cabinet)', r.status === 404, r);
  r = await req('POST', '/api/cabinets', { pm_session_id: sid });
  check('API-10', 'POST /api/cabinets without cabinet_name -> 400', r.status === 400, r);

  r = await req('POST', '/api/cabinets/bulk-import', { session_id: sid, cabinets: [{ cabinet_name: 'CAB-02' }, { cabinet_name: 'CAB-03' }, { cabinet_name: 'CAB-01' }] });
  check('-', 'bulk import cabinets (skips existing names)', r.status === 200 && r.data.imported === 2, r);

  // ================= NODES =================
  const nodes = parseCsvLikeFrontend(fs.readFileSync(CSV, 'utf8'));
  r = await req('POST', `/api/customers/${custId}/nodes/import`, { nodes, merge: true });
  check('-', `import ${nodes.length} DeltaV CSV nodes (merge)`, r.status === 200 && r.data.success, r.data);
  check('-', 'node import reports no per-row errors', r.data && !r.data.errors, r.data && r.data.errors);
  r = await req('POST', `/api/customers/${custId}/nodes/import`, { nodes, merge: true });
  check('-', 're-import merges (updated == total, imported == 0)', r.data && r.data.updated === nodes.length && r.data.imported === 0, r.data);

  r = await req('GET', `/api/customers/${custId}/nodes`);
  const allNodes = Array.isArray(r.data) ? r.data : [];
  const redundantSrc = nodes.filter((n) => n.is_redundant).length;
  const redundantDb = allNodes.filter((n) => n.redundant && /yes|true|1/i.test(String(n.redundant))).length;
  check('API-16', `redundant flag from CSV persisted (frontend sends is_redundant; ${redundantSrc} rows say Yes)`, redundantSrc === 0 || redundantDb === redundantSrc, { redundantSrc, redundantDb });

  r = await req('POST', `/api/customers/${custId}/nodes/import`, { nodes: [{ node_name: 'NO_TYPE' }] });
  check('API-10', 'node import row with missing node_type is a 400 (not 200 success:true)', r.status === 400 || (r.data && r.data.success === false), r.data);

  // concurrent merge import of the same new node: classic check-then-insert race
  const raceNodes = [{ node_name: 'RACE_NODE', node_type: 'Controller' }];
  const rr = await Promise.all([1, 2, 3, 4].map(() => req('POST', `/api/customers/${custId}/nodes/import`, { nodes: raceNodes, merge: true })));
  const raceErr = rr.filter((x) => x.data && x.data.errors).length;
  check('API-13', 'concurrent merge imports of same node do not produce UNIQUE errors', raceErr === 0, rr.map((x) => x.data && x.data.errors));

  r = await req('GET', `/api/customers/${custId}/available-controllers?sessionId=${sid}`);
  const ctrls = Array.isArray(r.data) ? r.data : [];
  check('-', 'available-controllers lists controllers', ctrls.length > 0, r.status);
  const c1 = ctrls[0], c2 = ctrls[1];
  r = await req('GET', `/api/customers/${custId}/controller-usage`);
  check('-', 'controller-usage', r.status === 200, r.status);

  r = await req('POST', `/api/nodes/${c1.id}/assign`, { cabinet_id: 'no-such-cabinet' });
  check('API-10', 'assign node to nonexistent cabinet -> 404', r.status === 404, r);

  // frontend flow: PUT cabinet with controllers, then POST /nodes/:id/assign for each
  const cabPayload = {
    cabinet_name: 'CAB-01', cabinet_type: 'cabinet', cabinet_date: '2026-12-16', location_id: locId,
    power_supplies: [{ voltage_type: '24VDC', dc_reading: '24.1', status: 'pass' }],
    diodes: [{ dc_reading: '0.6', status: 'pass' }], distribution_blocks: [{ type: 'x' }],
    network_equipment: [{ equipment_type: 'Entron', status: 'pass' }],
    controllers: [{ node_id: c1.id, node_name: c1.node_name }, { node_id: c2.id, node_name: c2.node_name }],
    inspection: { cabinet_fans: 'pass', comments: '<b>bold</b>' },
  };
  r = await req('PUT', `/api/cabinets/${cab1}`, cabPayload);
  check('-', 'PUT cabinet (full payload)', r.status === 200, r);
  for (const c of [c1, c2]) await req('POST', `/api/nodes/${c.id}/assign`, { cabinet_id: cab1 });
  if (sdb && cab1) {
    const s = await q('SELECT synced FROM cabinets WHERE id=?', [cab1]).catch((e) => [{ err: e.message }]);
    check('API-20', 'PUT cabinet sets synced=0 (sync team)', s[0] && s[0].synced === 0, s);
  }
  r = await req('PUT', `/api/cabinets/${cab1}`, { inspection: { cabinet_fans: 'fail' } });
  check('API-11', 'partial PUT /api/cabinets (inspection only) -> 400 or merge, not 500/data wipe', r.status === 200 || r.status === 400, r);
  r = await req('GET', `/api/cabinets/${cab1}`);
  check('-', 'GET cabinet returns saved controllers', r.data && r.data.controllers && r.data.controllers.length === 2, r.data && r.data.controllers);
  check('API-11', 'partial PUT did not wipe power_supplies', r.data && r.data.power_supplies && r.data.power_supplies.length === 1, r.data && r.data.power_supplies);
  // restore full payload so later steps have data
  await req('PUT', `/api/cabinets/${cab1}`, cabPayload);

  r = await req('POST', `/api/cabinets/${cab1}/assign-location`, { location_id: locId });
  check('-', 'assign cabinet to location', r.status === 200, r);

  // ================= NODE MAINTENANCE / TRACKER =================
  const maint = {}; maint[c1.id] = { dv_checked: true, performance_type: 'free_time', performance_value: 20, completed: true };
  maint[c2.id] = { os_checked: true };
  r = await req('POST', `/api/sessions/${sid}/node-maintenance`, maint);
  check('-', 'save node maintenance', r.status === 200, r);
  let before = sdb ? await q('SELECT id, uuid, node_id FROM session_node_maintenance WHERE session_id=? ORDER BY node_id', [sid]) : null;
  if (sdb) await simulateSynced('session_node_maintenance', `session_id='${sid}'`, ", uuid = 'keep-me-' || id");
  r = await req('POST', `/api/sessions/${sid}/node-maintenance`, maint);
  if (sdb) {
    const after = await q('SELECT id, uuid, synced FROM session_node_maintenance WHERE session_id=? ORDER BY node_id', [sid]);
    check('API-14', 'node-maintenance re-save keeps row id and sync uuid (INSERT OR REPLACE destroys them)',
      after.every((a, i) => a.uuid === `keep-me-${a.id}` && a.id === before[i].id), { before, after });
    const nUuid = await q('SELECT COUNT(*) n FROM session_node_maintenance WHERE session_id=? AND uuid IS NULL', [sid]);
    check('API-20', 'node-maintenance rows created via API get a uuid', nUuid[0].n === 0, nUuid);
  }
  r = await req('POST', `/api/sessions/${sid}/node-maintenance`, { 99999999: { dv_checked: true } });
  check('API-10', 'node-maintenance for nonexistent node is rejected', r.status >= 400, r);
  r = await req('GET', `/api/sessions/${sid}/node-maintenance`);
  check('-', 'GET node-maintenance', r.status === 200 && r.data[c1.id] && r.data[c1.id].dv_checked === true, r.data);

  const trk = {}; trk[c1.id] = { completed: true, notes: 'ok' };
  r = await req('POST', `/api/sessions/${sid}/node-tracker`, trk);
  check('-', 'save node tracker', r.status === 200, r);
  const tr = await Promise.all([1, 2, 3, 4, 5, 6].map(() => req('POST', `/api/sessions/${sid}/node-tracker`, trk)));
  check('API-13', 'concurrent node-tracker saves all succeed (DELETE+INSERT not transactional)', tr.every((x) => x.status === 200), tr.map((x) => x.status));
  r = await req('GET', `/api/sessions/${sid}/node-tracker`);
  check('-', 'GET node tracker', r.status === 200 && r.data[c1.id], r.data);

  // ================= DIAGNOSTICS =================
  r = await req('POST', `/api/sessions/${sid}/diagnostics`, { controller_name: c1.node_name, card_number: 1, channel_number: 2, error_type: 'open_loop' });
  check('-', 'create diagnostic', r.status === 200, r);
  const diagId = r.data.id;
  await req('POST', `/api/sessions/${sid}/diagnostics`, { controller_name: c1.node_name, card_number: 1, channel_number: 2, error_type: 'open_loop' });
  r = await req('POST', `/api/sessions/${sid}/diagnostics`, {});
  check('API-10', 'diagnostic with no fields -> 400', r.status === 400, r);
  r = await req('POST', `/api/sessions/${sid}/diagnostics/cleanup`);
  check('-', 'diagnostics cleanup removes duplicate', r.status === 200 && r.data.recordsCleaned === 1, r.data);
  r = await req('PUT', `/api/sessions/${sid}/diagnostics/${diagId}`, { controller_name: c1.node_name, card_number: 1, channel_number: 3, error_type: 'short' });
  check('-', 'update diagnostic', r.status === 200, r);

  // ================= PM NOTES =================
  r = await req('GET', `/api/sessions/${sid}/pm-notes`);
  check('-', 'GET pm-notes before create -> 200 {} (React treats {} as no notes)', r.status === 200 && r.data && Object.keys(r.data).length === 0, r);
  r = await req('POST', `/api/sessions/${sid}/pm-notes`, { common_tasks: ['Cleaned filters'], additional_work_notes: 'Line1\nLine2 <script>x</script>' });
  check('-', 'create pm-notes', r.status === 200 && r.data.id, r);
  r = await req('POST', `/api/sessions/${sid}/pm-notes`, { common_tasks: ['Cleaned filters', 'Checked fans'], troubleshooting_notes: 'none' });
  check('-', 'update pm-notes', r.status === 200 && r.data.common_tasks.length === 2, r.data);
  r = await req('POST', `/api/sessions/no-such-session/pm-notes`, { common_tasks: [] });
  check('API-10', 'pm-notes on nonexistent session -> 404', r.status === 404, r);

  // ================= PDF (PM) =================
  if (!NOPDF) {
    r = await req('POST', `/api/cabinets/${cab1}/pdf`, {}, { timeout: 120000 });
    check('-', 'single cabinet PDF', r.status === 200 && r.ct.includes('pdf') && r.data.length > 1000, { status: r.status, ct: r.ct, ms: r.ms, body: Buffer.isBuffer(r.data) ? r.data.length : r.data });
    if (r.status === 200) savePdf('cabinet.pdf', r.data);
    r = await req('POST', `/api/sessions/${sid}/export-pdfs`, {}, { timeout: 180000 });
    check('-', 'session combined PM PDF', r.status === 200 && r.ct.includes('pdf'), { status: r.status, ms: r.ms, body: Buffer.isBuffer(r.data) ? r.data.length : r.data });
    if (r.status === 200) savePdf('session.pdf', r.data);
    r = await req('POST', `/api/sessions/${sid}/export-pdfs`, { nodeFilterMode: 'include', selectedNodeIds: [c1.id] }, { timeout: 180000 });
    check('-', 'session PDF with node include-filter', r.status === 200, r.status);
    r = await req('POST', `/api/sessions/${sid}/export-pdfs`, { nodeFilterMode: 'include', selectedNodeIds: 'notarray' }, { timeout: 60000 });
    check('API-10', 'session PDF with malformed selectedNodeIds -> 400', r.status === 400, r.status);
    r = await req('POST', `/api/sessions/no-such/export-pdfs`, {}, { timeout: 60000 });
    check('-', 'session PDF for nonexistent session -> 404', r.status === 404, r.status);
  }

  // ================= I&I =================
  r = await req('POST', '/api/sessions', { customer_id: custId, session_name: 'I&I 2026', session_type: 'ii' });
  const iiSid = r.data.session.id;
  r = await req('POST', `/api/sessions/${iiSid}/ii-documents`, {});
  check('API-10', 'ii-document without document_name -> 400', r.status === 400, r);
  r = await req('POST', `/api/sessions/no-such/ii-documents`, { document_name: 'ghost' });
  check('API-10', 'ii-document on nonexistent session -> 404', r.status === 404, r);
  r = await req('POST', `/api/sessions/${iiSid}/ii-documents`, { document_name: 'Doc A', deltav_system_id: 'SYS1', location: 'Bldg 1' });
  check('-', 'create ii-document', r.status === 200 && r.data.id, r);
  const docId = r.data.id;
  r = await req('POST', `/api/sessions/${iiSid}/ii-header`, { deltav_system_id: 'SYS1', ii_location: 'B1', ii_performed_by: 'Tech', ii_date_performed: '2026-12-16', ii_customer_name: 'Audit Plant' });
  check('-', 'save ii-header', r.status === 200 && r.data.ii_location === 'B1', r);
  if (sdb) {
    const s = await q('SELECT synced FROM sessions WHERE id=?', [iiSid]);
    // force it to synced=1 then save header again
    await simulateSynced('sessions', `id='${iiSid}'`);
    await req('POST', `/api/sessions/${iiSid}/ii-header`, { ii_location: 'B2' });
    const s2 = await q('SELECT synced FROM sessions WHERE id=?', [iiSid]);
    check('API-20', 'ii-header save sets sessions.synced=0 (sync team)', s2[0].synced === 0, s2);
  }
  r = await req('POST', `/api/ii-documents/${docId}/ii-equipment`, { clamp_on_rms_ammeter: true, digit_dvm: false, notes: 'n' });
  check('API-02', 'save ii-equipment', r.status === 200 && r.data && r.data.document_id === docId, r);
  r = await req('GET', `/api/ii-documents/${docId}/ii-equipment`);
  check('-', 'GET ii-equipment', r.status === 200, r);
  r = await req('POST', `/api/ii-documents/${docId}/ii-checklist`, { section_name: 'Power', item_name: 'Ground resistance', answer: 'Pass', measurement_ohms: '0.4' });
  check('API-02', 'save ii-checklist item', r.status === 200 && r.data && r.data.id, r);
  r = await req('POST', `/api/ii-documents/${docId}/ii-checklist`, { section_name: 'Power', item_name: 'Ground resistance', answer: 'Fail' });
  check('API-02', 'upsert ii-checklist item', r.status === 200 && r.data && r.data.answer === 'Fail', r);
  r = await req('POST', `/api/ii-documents/${docId}/ii-equipment-used`, { manufacturer: 'Fluke', type: '1630', serial_number: 'S1', recalibration_date: '2027-01-01' });
  check('API-02', 'add ii-equipment-used', r.status === 200 && Array.isArray(r.data) && r.data.length === 1, r);
  const euId = Array.isArray(r.data) && r.data[0] && r.data[0].id;
  r = await req('DELETE', `/api/ii-equipment-used/99999999`);
  check('API-12', 'DELETE nonexistent ii-equipment-used -> 404', r.status === 404, r);
  r = await req('PUT', `/api/ii-documents/no-such-doc`, { document_name: 'x' });
  check('API-12', 'PUT nonexistent ii-document -> 404', r.status === 404, r);
  r = await req('PUT', `/api/ii-documents/${docId}`, { document_name: 'Doc A v2', performed_by: 'Tech' });
  check('-', 'update ii-document', r.status === 200 && r.data.document_name === 'Doc A v2', r);
  if (!NOPDF) {
    r = await req('POST', `/api/ii-documents/${docId}/export-pdf`, {}, { timeout: 120000 });
    check('-', 'I&I single document PDF', r.status === 200 && r.ct.includes('pdf'), { status: r.status, ms: r.ms, body: Buffer.isBuffer(r.data) ? r.data.length : r.data });
    r = await req('POST', `/api/sessions/${iiSid}/export-all-ii-pdfs`, {}, { timeout: 180000 });
    check('-', 'I&I combined PDF', r.status === 200 && r.ct.includes('pdf'), { status: r.status, ms: r.ms, body: Buffer.isBuffer(r.data) ? r.data.length : r.data });
  }

  // ================= COMPLETE =================
  r = await req('PUT', `/api/sessions/${sid}/complete`);
  check('-', 'complete PM session', r.status === 200, r);
  r = await req('GET', `/api/customers/${custId}/nodes?sessionId=${sid}`);
  check('API-04', 'GET nodes?sessionId=<completed> returns snapshot (not 500)', r.status === 200 && Array.isArray(r.data) && r.data.length > 0, r);

  r = await req('PUT', `/api/cabinets/${cab1}`, cabPayload);
  check('API-09', 'completed session: PUT cabinet -> 423', r.status === 423, r.status);
  r = await req('POST', `/api/sessions/${sid}/node-maintenance`, maint);
  check('API-09', 'completed session: node-maintenance -> 423', r.status === 423, r.status);
  r = await req('POST', `/api/sessions/${sid}/pm-notes`, { common_tasks: ['tampered'] });
  check('API-09', 'completed session: POST pm-notes -> 423', r.status === 423, r.status);
  r = await req('DELETE', `/api/sessions/${sid}/node-maintenance`);
  check('API-09', 'completed session: DELETE node-maintenance -> 423', r.status === 423, r);
  r = await req('POST', `/api/cabinets/${cab1}/assign-location`, { location_id: locId });
  check('API-09', 'completed session: assign-location -> 423', r.status === 423, r.status);
  r = await req('PUT', `/api/locations/${locId}`, { location_name: 'renamed after completion' });
  check('API-09', 'completed session: PUT location -> 423', r.status === 423, r.status);
  r = await req('POST', `/api/cabinets/${rack1}/unassign-controllers`);
  check('API-09', 'completed session: unassign-controllers -> 423', r.status === 423, r.status);
  r = await req('POST', `/api/sessions/${sid}/pm-notes`, { common_tasks: ['Cleaned filters', 'Checked fans'], troubleshooting_notes: 'none' }); // harmless if it succeeded

  // ================= DUPLICATE =================
  if (sdb) await exec(`UPDATE cabinets SET deleted=1 WHERE id='${rack1}'`); // simulate a soft-deleted (synced-in) cabinet
  r = await req('GET', `/api/sessions/${sid}`);
  check('API-22', 'GET /api/sessions/:id hides soft-deleted cabinets', r.data && r.data.cabinets && !r.data.cabinets.find((c) => c.id === rack1), r.data && r.data.cabinets && r.data.cabinets.map((c) => [c.cabinet_name, c.deleted]));
  r = await req('POST', `/api/sessions/${sid}/duplicate`, { session_name: 'PM 2027 (copy)' });
  check('-', 'duplicate session', r.status === 200 && r.data.session, r);
  const dupId = r.data.session && r.data.session.id;
  if (sdb && dupId) {
    const d = (await q('SELECT uuid, session_type, synced FROM sessions WHERE id=?', [dupId]))[0];
    check('API-15', 'duplicated session gets a uuid (sync identity)', d && d.uuid, d);
    const dc = await q('SELECT cabinet_name, location_id, deleted FROM cabinets WHERE pm_session_id=?', [dupId]);
    check('API-15', 'duplicate does not copy soft-deleted cabinets', dc.every((c) => !c.deleted) && !dc.find((c) => c.cabinet_name === 'RACK-01'), dc);
    const badLoc = await q(`SELECT c.cabinet_name FROM cabinets c LEFT JOIN cabinet_names l ON c.location_id=l.id
                            WHERE c.pm_session_id=? AND c.location_id IS NOT NULL AND (l.session_id IS NULL OR l.session_id != ?)`, [dupId, dupId]);
    check('API-15', 'duplicated cabinets reference locations of the NEW session', badLoc.length === 0, badLoc);
    const newLocs = await q('SELECT COUNT(*) n FROM cabinet_names WHERE session_id=?', [dupId]);
    check('API-15', 'duplicate copies the location list', newLocs[0].n > 0, newLocs);
    const n1 = await q('SELECT assigned_cabinet_id FROM nodes WHERE id=?', [c1.id]);
    check('API-15', 'duplicate does not silently steal controller assignment from the completed source session', n1[0].assigned_cabinet_id === cab1, n1);
  }
  r = await req('POST', `/api/sessions/${sid}/duplicate`, {});
  check('API-10', 'duplicate without session_name -> 400', r.status === 400, r);
  // duplicate an I&I session
  r = await req('POST', `/api/sessions/${iiSid}/duplicate`, { session_name: 'II copy' });
  if (sdb && r.data && r.data.session) {
    check('API-15', 'duplicating an I&I session keeps session_type=ii', r.data.session.session_type === 'ii', r.data.session.session_type);
  }

  // ================= DELETE FLOWS =================
  // cabinet delete in active (duplicated) session
  const dupCabs = sdb && dupId ? await q('SELECT id FROM cabinets WHERE pm_session_id=?', [dupId]) : [];
  if (dupCabs.length) {
    r = await req('DELETE', `/api/cabinets/${dupCabs[0].id}`);
    check('-', 'delete cabinet', r.status === 200, r);
    const row = await q('SELECT deleted FROM cabinets WHERE id=?', [dupCabs[0].id]);
    check('API-07', 'cabinet delete is a soft delete (tombstone for sync)', row.length === 1 && row[0].deleted === 1, row);
  }

  r = await req('DELETE', `/api/sessions/${dupId}`);
  check('API-03', 'delete (soft) session', r.status === 200, r);
  if (sdb) {
    const s = await q('SELECT deleted FROM sessions WHERE id=?', [dupId]);
    const m = await q('SELECT deleted FROM session_node_maintenance WHERE session_id=?', [dupId]);
    check('API-03', 'session delete is all-or-nothing (session and its children both deleted or neither)',
      (s[0].deleted === 1) === m.every((x) => x.deleted === 1), { session: s, maint: m });
    const locLeft = await q('SELECT COUNT(*) n FROM cabinet_names WHERE session_id=? AND COALESCE(deleted,0)=0', [dupId]);
    check('API-08', 'session delete also soft-deletes its locations/pm-notes/ii docs', locLeft[0].n === 0, locLeft);
  }

  // delete a node: what happens to its maintenance rows and cabinet controller JSON?
  r = await req('DELETE', `/api/nodes/${c2.id}`);
  check('-', 'delete node', r.status === 200, r);
  if (sdb) {
    const orph = await q(`SELECT COUNT(*) n FROM session_node_maintenance m JOIN sessions s ON s.id = m.session_id
                          WHERE m.node_id=? AND COALESCE(m.deleted,0)=0 AND COALESCE(s.status,'') != 'completed'`, [c2.id]);
    check('API-08', 'deleting a node leaves no live maintenance rows in non-completed sessions', orph[0].n === 0, orph);
    const hist = await q(`SELECT COUNT(*) n FROM session_node_maintenance WHERE node_id=? AND session_id=? AND COALESCE(deleted,0)=0`, [c2.id, sid]);
    check('API-08', 'deleting a node keeps the maintenance history of the completed session', hist[0].n === 1, hist);
    const nrow = await q('SELECT deleted FROM nodes WHERE id=?', [c2.id]);
    check('API-08', 'node delete is a soft delete (tombstone for sync)', nrow.length === 1 && nrow[0].deleted === 1, nrow);
    const nl = await req('GET', `/api/customers/${custId}/nodes`);
    check('API-22', 'GET nodes hides the deleted node', Array.isArray(nl.data) && !nl.data.find((n) => n.id === c2.id), nl.status);
  }

  // node import replace: blows away nodes referenced by completed session
  const nodeIdBefore = sdb ? (await q('SELECT id, uuid FROM nodes WHERE customer_id=? AND node_name=?', [custId, nodes[0].node_name]))[0] : null;
  r = await req('POST', `/api/customers/${custId}/nodes/import`, { nodes: nodes.slice(0, 5), replace: true });
  check('-', 'node import replace=true', r.status === 200, r.data);
  if (sdb) {
    const orph = await q('SELECT COUNT(*) n FROM session_node_maintenance m LEFT JOIN nodes n ON m.node_id=n.id WHERE n.id IS NULL');
    check('API-08', 'replace import leaves no maintenance rows pointing at deleted nodes', orph[0].n === 0, orph);
    const liveOrph = await q(`SELECT COUNT(*) n FROM session_node_maintenance m JOIN nodes n ON m.node_id=n.id JOIN sessions s ON s.id=m.session_id
                              WHERE COALESCE(m.deleted,0)=0 AND n.deleted=1 AND COALESCE(s.status,'') != 'completed'`);
    check('API-08', 'replace import: no live maintenance rows of active sessions on removed nodes', liveOrph[0].n === 0, liveOrph);
    const kept = await q('SELECT id, uuid FROM nodes WHERE customer_id=? AND node_name=?', [custId, nodes[0].node_name]);
    check('API-13', 'replace import keeps the id of nodes that are still in the file', kept.length === 1 && kept[0].id === nodeIdBefore.id && kept[0].uuid === nodeIdBefore.uuid, { kept, nodeIdBefore });
    const live = await q('SELECT COUNT(*) n FROM nodes WHERE customer_id=? AND COALESCE(deleted,0)=0', [custId]);
    check('API-08', 'replace import leaves exactly the imported nodes live', live[0].n === 5, live);
  }

  // finally delete the customer and look for orphans
  r = await req('DELETE', `/api/customers/${custId}`);
  check('-', 'delete customer', r.status === 200, r);
  if (sdb) {
    const tables = [
      ['session_node_maintenance', 'session_id'], ['session_node_tracker', 'session_id'], ['session_diagnostics', 'session_id'],
      ['session_pm_notes', 'session_id'], ['session_ii_documents', 'session_id'], ['cabinet_names', 'session_id'],
      ['session_node_snapshots', 'session_id'],
    ];
    // soft deletes: a LIVE child under a deleted (or missing) parent is an orphan
    const orphans = {};
    tables.push(['cabinets', 'pm_session_id']);
    for (const [t, col] of tables) {
      const x = await q(`SELECT COUNT(*) n FROM ${t} WHERE COALESCE(deleted,0)=0 AND ${col} NOT IN (SELECT id FROM sessions WHERE COALESCE(deleted,0)=0)`);
      if (x[0].n) orphans[t] = x[0].n;
    }
    for (const t of ['session_ii_equipment', 'session_ii_checklist', 'session_ii_equipment_used']) {
      const x = await q(`SELECT COUNT(*) n FROM ${t} WHERE COALESCE(deleted,0)=0 AND document_id NOT IN (SELECT id FROM session_ii_documents WHERE COALESCE(deleted,0)=0)`);
      if (x[0].n) orphans[t] = x[0].n;
    }
    for (const t of ['sessions', 'nodes']) {
      const x = await q(`SELECT COUNT(*) n FROM ${t} WHERE COALESCE(deleted,0)=0 AND customer_id NOT IN (SELECT id FROM customers WHERE COALESCE(deleted,0)=0)`);
      if (x[0].n) orphans[t] = x[0].n;
    }
    check('API-06', 'customer delete leaves no live child rows under deleted parents', Object.keys(orphans).length === 0, orphans);
    const crow = await q('SELECT deleted FROM customers WHERE id=?', [custId]);
    check('API-06', 'customer delete is a soft delete (tombstone)', crow.length === 1 && crow[0].deleted === 1, crow);
    const cl = await req('GET', '/api/customers');
    check('API-22', 'GET /api/customers hides the deleted customer', Array.isArray(cl.data) && !cl.data.find((c) => c.id === custId), cl.status);
    const cg = await req('GET', `/api/customers/${custId}`);
    check('API-22', 'GET deleted customer -> 404', cg.status === 404, cg.status);
    const sx = await req('GET', `/api/sessions/${sid}`);
    check('API-22', 'GET session of a deleted customer -> 404', sx.status === 404, sx.status);
    const tomb = await q('SELECT COUNT(*) n FROM sessions WHERE customer_id=?', [custId]);
    check('API-06', 'customer delete leaves sync tombstones (soft delete) for its sessions', tomb[0].n > 0, tomb);
  }
  if (orphanSessionId && sdb) await exec(`DELETE FROM sessions WHERE id='${orphanSessionId}'`);

  await require('./e2e-extra')({ req, check, q, exec, simulateSynced, sdb, NOPDF, CSV, pdfText, savePdf, SERVER_PID, parseCsvLikeFrontend });

  // server still alive?
  r = await req('GET', '/api/auth/check');
  check('-', 'server still responsive at end of run', r.status === 200, r.status);

  const fails = results.filter((x) => !x.ok);
  console.log(`\n${results.length} checks, ${results.length - fails.length} pass, ${fails.length} fail`);
  if (JSON_OUT) fs.writeFileSync(JSON_OUT, JSON.stringify({ results, log }, null, 2));
  if (sdb) sdb.close();
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error('HARNESS ERROR', e); process.exit(2); });
