/*
 * Additional regression checks for the route fixes (Team C). Called from e2e.js
 * after the audit flow, with its helpers. Every check is tagged with the punch-list
 * ID it covers. Uses its own customers/sessions so it does not depend on the state
 * the audit flow leaves behind.
 */
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

module.exports = async function extraChecks(ctx) {
  const { req, check, q, exec, simulateSynced, sdb, NOPDF, pdfText, savePdf, SERVER_PID, parseCsvLikeFrontend } = ctx;
  const ok200 = (r) => r.status === 200;
  console.log('\n--- route fixes (Team C) ---');

  // ---------------- static checks ----------------
  const serverSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'server-tablet.js'), 'utf8');
  check('SEC-09', 'no --disable-web-security in server-tablet.js', !serverSrc.includes('--disable-web-security'));
  check('API-14', 'no INSERT OR REPLACE in server-tablet.js routes', !/INSERT OR REPLACE/i.test(serverSrc));
  check('API-26', 'puppeteer.launch is not called per request in server-tablet.js', !/puppeteer\.launch\(/.test(serverSrc));
  const R = require(path.join(__dirname, '..', '..', 'backend', 'services', 'route-helpers.js'));
  const escd = R.escapeDeep({ a: '<b>&"\'', n: 5, arr: [{ x: '<i>' }], nul: null, t: true });
  check('API-19', 'escapeDeep escapes nested strings and keeps other types',
    escd.a === '&lt;b&gt;&amp;&quot;&#39;' && escd.n === 5 && escd.arr[0].x === '&lt;i&gt;' && escd.nul === null && escd.t === true, escd);

  // ---------------- customers (UI-17, API-10/11/20) ----------------
  let r = await req('POST', '/api/customers', {
    name: 'Extra Plant', location: 'Site X', contact_info: 'gate 3',
    contact_person: 'Pat Doe', email: 'pat@example.com', phone: '555-0100', address: '1 Plant Rd',
  });
  const c = r.data && r.data.customer;
  check('UI-17', 'POST customer stores contact_person/email/phone/address',
    ok200(r) && c && c.contact_person === 'Pat Doe' && c.email === 'pat@example.com' && c.phone === '555-0100' && c.address === '1 Plant Rd', r.data);
  const cust = c && c.id;
  await req('PUT', `/api/customers/${cust}`, { phone: '555-0199' });
  let g = await req('GET', `/api/customers/${cust}`);
  check('API-11', 'partial PUT customer changes only the sent field', g.data && g.data.phone === '555-0199' && g.data.name === 'Extra Plant' && g.data.email === 'pat@example.com', g.data);
  r = await req('PUT', `/api/customers/${cust}`, { name: '  ' });
  check('API-10', 'PUT customer with blank name -> 400', r.status === 400, r);
  if (sdb) {
    const u = await q('SELECT uuid FROM customers WHERE id=?', [cust]);
    check('API-20', 'customer created through the API has a uuid', u[0] && !!u[0].uuid, u);
  }
  r = await req('POST', '/api/customers', { name: 'Other Plant' });
  const otherCust = r.data.customer.id;
  r = await req('POST', '/api/customers/bulk-import', { customers: [{ name: 'Extra Plant' }, { name: 'Bulk One' }, { name: '' }] });
  check('-', 'customer bulk import skips existing and blank names', ok200(r) && r.data.imported === 1, r.data);

  // ---------------- sessions (API-10/11/12) ----------------
  r = await req('POST', '/api/sessions', { customer_id: cust, session_name: 'x', session_type: 'bogus' });
  check('API-10', 'POST session with invalid session_type -> 400', r.status === 400, r);
  r = await req('POST', '/api/sessions', { customer_id: cust, session_name: 'Extra PM' });
  const s1 = r.data.session.id;
  check('API-20', 'new session has a uuid', !!r.data.session.uuid, r.data.session);
  r = await req('PUT', `/api/sessions/${s1}`, { status: 'bogus' });
  check('API-10', 'PUT session with invalid status -> 400', r.status === 400, r);
  r = await req('PUT', '/api/sessions/no-such-session', { session_name: 'x' });
  check('API-12', 'PUT nonexistent session -> 404', r.status === 404, r);
  r = await req('DELETE', '/api/sessions/no-such-session');
  check('API-12', 'DELETE nonexistent session -> 404', r.status === 404, r);

  // ---------------- nodes (API-13/16, UI-15) ----------------
  // always the suite's own synthetic fixture (the checks below use its node names), whatever CSV e2e.js imported
  const nodes = parseCsvLikeFrontend(fs.readFileSync(path.join(__dirname, 'fixtures', 'deltav-sample.csv'), 'utf8'));
  r = await req('POST', `/api/customers/${cust}/nodes/import`, { nodes, merge: true, filename: 'plant <x>.csv' });
  check('-', 'import fixture nodes', ok200(r) && r.data.imported === nodes.length, r.data);
  r = await req('POST', `/api/customers/${cust}/nodes/import`, { nodes: [{ node_name: 'CANON_RED', node_type: 'Controller', redundant: 'Yes' }] });
  let nl = (await req('GET', `/api/customers/${cust}/nodes`)).data;
  const canon = nl.find((n) => n.node_name === 'CANON_RED');
  check('API-16', 'node import accepts canonical `redundant`', canon && canon.redundant === 'Yes', canon);
  const ctrlA = nl.find((n) => n.node_name === 'CTRL01_T');
  const ctrlB = nl.find((n) => n.node_name === 'CTRL02_T');
  const ctrlC = nl.find((n) => n.node_name === 'CTRL03_T');
  check('API-16', 'is_redundant=true from the React CSV parser is stored as Yes', ctrlA && ctrlA.redundant === 'Yes', ctrlA);
  if (sdb) {
    const before = await q('SELECT id, uuid FROM nodes WHERE customer_id=? AND node_name=?', [cust, 'CTRL01_T']);
    await req('POST', `/api/customers/${cust}/nodes/import`, { nodes, merge: true });
    const after = await q('SELECT id, uuid FROM nodes WHERE customer_id=? AND node_name=?', [cust, 'CTRL01_T']);
    check('API-13', 'merge re-import keeps node id and uuid', before[0].uuid && after[0].id === before[0].id && after[0].uuid === before[0].uuid, { before, after });
  }
  r = await req('POST', `/api/customers/999999/nodes/import`, { nodes: [{ node_name: 'X', node_type: 'Controller' }] });
  check('API-10', 'node import for nonexistent customer -> 404', r.status === 404, r);
  r = await req('PUT', `/api/nodes/${ctrlC.id}`, {});
  check('API-10', 'PUT node without node_type -> 400', r.status === 400, r);
  r = await req('POST', `/api/customers/${otherCust}/nodes/import`, { nodes: [{ node_name: 'OTHER_CTRL', node_type: 'Controller' }] });
  const otherNode = (await req('GET', `/api/customers/${otherCust}/nodes`)).data[0];
  r = await req('GET', '/api/csv-history');
  const hist = Array.isArray(r.data) ? r.data.filter((h) => h.customer_id === cust) : [];
  const first = hist.find((h) => h.filename === 'plant <x>.csv');
  check('UI-25', 'GET /api/csv-history lists each import with filename, node count, customer, time',
    ok200(r) && first && first.node_count === nodes.length && first.imported_count === nodes.length && first.customer_name === 'Extra Plant' && !Number.isNaN(Date.parse(first.imported_at)), r.data);
  check('UI-25', 'csv-history has one row per import request (merge re-imports included)', hist.length >= 3, hist.length);

  // ---------------- 404 for unknown parents on GET (D needs real 404s) ----------------
  for (const u of ['/api/customers/999999/sessions', '/api/customers/999999/nodes', '/api/sessions/no-such-session/locations',
    '/api/sessions/no-such-session/diagnostics', '/api/sessions/no-such-session/pm-notes', '/api/sessions/no-such-session/node-maintenance',
    '/api/cabinets/no-such-cabinet', '/api/sessions/no-such-session', '/api/customers/999999']) {
    r = await req('GET', u);
    check('API-12', `GET ${u} -> 404`, r.status === 404, r.status);
  }

  // ---------------- locations + cabinets (UI-16, UI-02, API-11) ----------------
  r = await req('POST', `/api/sessions/${s1}/locations`, { location_name: 'Room A' });
  const locA = r.data.location && r.data.location.id;
  r = await req('POST', `/api/sessions/${s1}/locations`, { location_name: '' });
  check('API-10', 'create location with empty name -> 400', r.status === 400, r);
  r = await req('POST', '/api/cabinets', { pm_session_id: s1, cabinet_name: 'RACK-X', cabinet_type: 'rack', location_id: locA });
  const rackX = r.data.cabinet && r.data.cabinet.id;
  check('UI-16', 'rack created with location_id keeps the location', ok200(r) && r.data.cabinet.location_id === locA && r.data.cabinet.cabinet_type === 'rack', r.data);
  r = await req('POST', '/api/cabinets', { pm_session_id: s1, cabinet_name: 'CAB-X', cabinet_type: 'cabinet', cabinet_date: '2026-12-16', location: 'Room B' });
  const cabX = r.data.cabinet && r.data.cabinet.id;
  let sess = (await req('GET', `/api/sessions/${s1}`)).data;
  const cx = sess.cabinets.find((x) => x.id === cabX);
  check('UI-16', 'cabinet created with free-text location is linked to a location of that name',
    cx && cx.location_name === 'Room B' && sess.locations.some((l) => l.location_name === 'Room B'), cx);
  r = await req('POST', '/api/cabinets', { pm_session_id: s1, cabinet_name: 'CAB-Y', location_id: 'not-a-location' });
  check('UI-16', 'cabinet create with a location_id of another session -> 400', r.status === 400, r);
  r = await req('POST', '/api/cabinets', { pm_session_id: s1, cabinet_name: 'CAB-Y', power_supplies: 'nope' });
  check('API-10', 'cabinet create with non-array power_supplies -> 400', r.status === 400, r);
  if (sdb) {
    const u = await q('SELECT uuid FROM cabinets WHERE id=?', [cabX]);
    check('API-20', 'cabinet created through the API has a uuid', u[0] && !!u[0].uuid, u);
  }

  r = await req('PUT', `/api/cabinets/${cabX}`, { comments: 'Fan 2 noisy' });
  g = await req('GET', `/api/cabinets/${cabX}`);
  check('UI-02', 'cabinet comments are saved (top-level `comments` and inspection.comments)',
    ok200(r) && g.data.comments === 'Fan 2 noisy' && g.data.inspection.comments === 'Fan 2 noisy' && g.data.inspection.cabinet_fans === 'pass', g.data);
  r = await req('PUT', `/api/cabinets/${cabX}`, { ...g.data, inspection: { ...g.data.inspection, cabinet_fans: 'fail' }, comments: 'Fan 2 replaced' });
  g = await req('GET', `/api/cabinets/${cabX}`);
  check('UI-02', 'React-style full save keeps comments and inspection', ok200(r) && g.data.comments === 'Fan 2 replaced' && g.data.inspection.cabinet_fans === 'fail', { status: r.status, data: g.data });
  r = await req('PUT', `/api/cabinets/${cabX}`, { power_supplies: 'nope' });
  check('API-10', 'PUT cabinet with non-array power_supplies -> 400', r.status === 400, r);
  r = await req('PUT', '/api/cabinets/no-such-cabinet', { cabinet_name: 'x' });
  check('API-12', 'PUT nonexistent cabinet -> 404', r.status === 404, r);
  r = await req('PUT', `/api/cabinets/${cabX}`, { location_id: locA });
  g = await req('GET', `/api/cabinets/${cabX}`);
  check('API-11', 'PUT cabinet with only location_id moves it and keeps the rest', ok200(r) && g.data.location_id === locA && g.data.comments === 'Fan 2 replaced', g.data);
  r = await req('PUT', `/api/cabinets/${cabX}`, { inspection: { cabinet_fans: 'pass' } });
  g = await req('GET', `/api/cabinets/${cabX}`);
  check('UI-02', 'PUT inspection without comments keeps the stored comments', ok200(r) && g.data.comments === 'Fan 2 replaced', g.data);

  // controller assignment
  r = await req('POST', `/api/nodes/${ctrlA.id}/assign`, { cabinet_id: cabX });
  check('-', 'assign controller to cabinet', ok200(r), r);
  r = await req('POST', `/api/nodes/${otherNode.id}/assign`, { cabinet_id: cabX });
  check('API-10', "assign another customer's node to the cabinet -> 400", r.status === 400, r);
  r = await req('POST', `/api/nodes/99999999/assign`, { cabinet_id: cabX });
  check('API-10', 'assign nonexistent node -> 404', r.status === 404, r);
  r = await req('POST', `/api/cabinets/no-such-cabinet/unassign-controllers`);
  check('API-12', 'unassign-controllers on nonexistent cabinet -> 404', r.status === 404, r);
  r = await req('GET', `/api/customers/${cust}/available-controllers?sessionId=${s1}`);
  const avA = Array.isArray(r.data) && r.data.find((n) => n.id === ctrlA.id);
  check('-', 'available-controllers marks the assigned controller used_in_session', avA && avA.usage_status === 'used_in_session', avA);
  await req('PUT', `/api/cabinets/${cabX}`, { controllers: [{ node_id: ctrlA.id, node_name: ctrlA.node_name }] });

  // ---------------- diagnostics (UI-13, API-10/11/12) ----------------
  r = await req('POST', `/api/sessions/${s1}/diagnostics`, { controller_name: 'CTRL01_T', card_number: 3, channel_number: 4, error_type: 'open_loop', description: 'Wire cut at terminal 3' });
  const dId = r.data && r.data.id;
  let dl = (await req('GET', `/api/sessions/${s1}/diagnostics`)).data;
  let d = Array.isArray(dl) && dl.find((x) => x.id === dId);
  check('UI-13', 'diagnostic `description` is stored as error_description and returned under both names',
    d && d.error_description === 'Wire cut at terminal 3' && d.description === 'Wire cut at terminal 3', d);
  r = await req('PUT', `/api/sessions/${s1}/diagnostics/${dId}`, { notes: 'checked' });
  dl = (await req('GET', `/api/sessions/${s1}/diagnostics`)).data;
  d = dl.find((x) => x.id === dId);
  check('API-11', 'partial PUT diagnostic keeps the other fields', ok200(r) && d.notes === 'checked' && d.error_type === 'open_loop' && d.error_description === 'Wire cut at terminal 3' && d.card_number === 3, d);
  r = await req('POST', `/api/sessions/${s1}/diagnostics`, { controller_name: 'C', card_number: 'abc', error_type: 'x' });
  check('API-10', 'diagnostic with non-numeric card_number -> 400', r.status === 400, r);
  r = await req('POST', `/api/sessions/no-such-session/diagnostics`, { controller_name: 'C', card_number: 1, error_type: 'x' });
  check('API-10', 'diagnostic on nonexistent session -> 404', r.status === 404, r);
  r = await req('DELETE', `/api/sessions/${s1}/diagnostics/99999999`);
  check('API-12', 'DELETE nonexistent diagnostic -> 404', r.status === 404, r);
  r = await req('POST', `/api/sessions/${s1}/diagnostics`, { controller_name: 'CTRL02_T', card_number: 1, error_type: 'bad' });
  const dDel = r.data.id;
  r = await req('DELETE', `/api/sessions/${s1}/diagnostics/${dDel}`);
  dl = (await req('GET', `/api/sessions/${s1}/diagnostics`)).data;
  check('API-03', 'diagnostic delete is soft and hidden from the list', ok200(r) && !dl.find((x) => x.id === dDel), r);

  // ---------------- PM notes (API-13, API-11) ----------------
  const pn = await Promise.all([1, 2, 3, 4, 5].map((i) => req('POST', `/api/sessions/${s1}/pm-notes`, { common_tasks: ['fhx-backup'], additional_work_notes: `n${i}` })));
  check('API-13', 'concurrent pm-notes saves all succeed', pn.every(ok200), pn.map((x) => x.status));
  r = await req('POST', `/api/sessions/${s1}/pm-notes`, { troubleshooting_notes: 'T' });
  g = await req('GET', `/api/sessions/${s1}/pm-notes`);
  check('API-11', 'pm-notes save with one field keeps the others', ok200(r) && g.data.troubleshooting_notes === 'T' && /^n\d$/.test(g.data.additional_work_notes) && g.data.common_tasks.length === 1, g.data);
  r = await req('POST', `/api/sessions/${s1}/pm-notes`, { common_tasks: 'x' });
  check('API-10', 'pm-notes with non-array common_tasks -> 400', r.status === 400, r);
  if (sdb) {
    const rows = await q('SELECT COUNT(*) n FROM session_pm_notes WHERE session_id=?', [s1]);
    check('API-13', 'pm-notes stay one row per session', rows[0].n === 1, rows);
  }

  // ---------------- node maintenance (API-14, API-10) ----------------
  const m = {}; m[ctrlA.id] = { dv_checked: true, performance_type: 'free_time', performance_value: 40 }; m[ctrlB.id] = { os_checked: true };
  r = await req('POST', `/api/sessions/${s1}/node-maintenance`, m);
  check('-', 'save node maintenance', ok200(r), r);
  if (sdb) {
    await simulateSynced('session_node_maintenance', `session_id='${s1}'`);
    await req('POST', `/api/sessions/${s1}/node-maintenance`, m);
    let rows = await q('SELECT node_id, synced FROM session_node_maintenance WHERE session_id=? ORDER BY node_id', [s1]);
    check('API-14', 're-saving unchanged maintenance does not touch the rows (no needless re-sync)', rows.every((x) => x.synced === 1), rows);
    m[ctrlB.id] = { os_checked: false };
    await req('POST', `/api/sessions/${s1}/node-maintenance`, m);
    rows = await q('SELECT node_id, synced, os_checked FROM session_node_maintenance WHERE session_id=? ORDER BY node_id', [s1]);
    const rb = rows.find((x) => x.node_id === ctrlB.id);
    const ra = rows.find((x) => x.node_id === ctrlA.id);
    check('API-14', 'unchecking a box updates only that row', rb.os_checked === 0 && rb.synced === 0 && ra.synced === 1, rows);
  }
  r = await req('POST', `/api/sessions/${s1}/node-maintenance`, { [otherNode.id]: { dv_checked: true } });
  check('API-10', "node-maintenance with another customer's node -> 400", r.status === 400, r);
  r = await req('POST', `/api/sessions/${s1}/node-maintenance`, ['x']);
  check('API-10', 'node-maintenance with an array body -> 400', r.status === 400, r);

  // ---------------- PDFs (API-19, SEC-09, API-26, DEAD-13) ----------------
  const INJ = '<b>INJ</b><img src=x onerror=1><script>document.write("XSS_"+"RAN")</script>';
  r = await req('POST', '/api/cabinets', { pm_session_id: s1, cabinet_name: `CAB ${INJ}`, comments: `note ${INJ}` });
  const cabInj = r.data.cabinet && r.data.cabinet.id;
  if (!NOPDF) {
    r = await req('POST', `/api/cabinets/${cabInj}/pdf`, {}, { timeout: 120000 });
    let text = ok200(r) ? pdfText(r.data) : null;
    check('-', 'cabinet PDF with HTML in user text renders', ok200(r) && r.ct.includes('pdf'), { status: r.status, body: Buffer.isBuffer(r.data) ? r.data.length : r.data });
    if (text !== null) {
      check('API-19', 'cabinet PDF shows user HTML as text and does not run scripts', text.includes('<b>INJ</b>') && !text.includes('XSS_RAN'), text.slice(0, 600));
    }
    r = await req('GET', `/api/sessions/${s1}/pdf?customCustomerName=${encodeURIComponent('<i>Cust</i>')}`, undefined, { timeout: 180000 });
    check('DEAD-13', 'GET /api/sessions/:id/pdf returns the combined session PDF', ok200(r) && r.ct.includes('pdf'), { status: r.status, body: Buffer.isBuffer(r.data) ? r.data.length : r.data });
    if (ok200(r)) savePdf('session-extra.pdf', r.data);
    text = ok200(r) ? pdfText(r.data) : null;
    if (text !== null) {
      check('API-19', 'session PDF escapes cabinet names, comments and customCustomerName', text.includes('<b>INJ</b>') && text.includes('<i>Cust</i>') && !text.includes('XSS_RAN'), text.slice(0, 600));
    }
    r = await req('POST', `/api/sessions/${s1}/pdf`, { nodeFilterMode: 'exclude', selectedNodeIds: [ctrlB.id] }, { timeout: 180000 });
    check('UI-11', 'POST /api/sessions/:id/pdf (React call) returns the session PDF', ok200(r) && r.ct.includes('pdf'), r.status);
    r = await req('POST', `/api/sessions/${s1}/export-pdfs`, { nodeFilterMode: 'sideways', selectedNodeIds: [ctrlB.id] }, { timeout: 60000 });
    check('API-10', 'session PDF with invalid nodeFilterMode -> 400', r.status === 400, r.status);
    const par = await Promise.all([1, 2, 3].map(() => req('POST', `/api/cabinets/${cabX}/pdf`, {}, { timeout: 180000 })));
    check('API-26', 'three parallel cabinet PDFs all succeed', par.every(ok200), par.map((x) => x.status));
    if (SERVER_PID) {
      let browsers = -1;
      try {
        const out = execSync(`ps -o comm= --ppid ${parseInt(SERVER_PID, 10)}`).toString();
        browsers = out.split('\n').filter((l) => /chrom/i.test(l)).length;
      } catch (e) { browsers = 0; }
      check('PERF-08', 'one shared Chromium serves all PDF requests', browsers <= 1, { browsers });
    }
    r = await req('POST', `/api/cabinets/no-such-cabinet/pdf`, {}, { timeout: 60000 });
    check('API-12', 'cabinet PDF for nonexistent cabinet -> 404', r.status === 404, r.status);
  }

  // ---------------- complete + lock (API-09) ----------------
  r = await req('PUT', `/api/sessions/${s1}`, { session_name: 'Extra PM', status: 'completed' });
  let st = await req('GET', `/api/sessions/${s1}/status`);
  check('API-09', 'PUT status=completed completes the session (with snapshots)', ok200(r) && st.data.isCompleted, { r: r.data, st: st.data });
  r = await req('GET', `/api/customers/${cust}/nodes?sessionId=${s1}`);
  const snapA = Array.isArray(r.data) && r.data.find((n) => n.id === ctrlA.id);
  check('API-04', 'completed-session node snapshot includes the assigned cabinet name', snapA && snapA.assigned_cabinet_name === 'CAB-X', snapA);
  r = await req('PUT', `/api/sessions/${s1}/complete`);
  check('-', 'completing twice is harmless', ok200(r) && r.data.alreadyCompleted === true, r.data);

  const locked = [
    ['POST', '/api/cabinets', { pm_session_id: s1, cabinet_name: 'late' }, 'POST cabinet'],
    ['DELETE', `/api/cabinets/${cabX}`, undefined, 'DELETE cabinet'],
    ['POST', '/api/cabinets/bulk-import', { session_id: s1, cabinets: [{ cabinet_name: 'late' }] }, 'cabinet bulk import'],
    ['POST', `/api/sessions/${s1}/locations`, { location_name: 'late' }, 'POST location'],
    ['DELETE', `/api/locations/${locA}`, undefined, 'DELETE location'],
    ['POST', `/api/sessions/${s1}/diagnostics`, { controller_name: 'C', card_number: 1, error_type: 'x' }, 'POST diagnostic'],
    ['PUT', `/api/sessions/${s1}/diagnostics/${dId}`, { notes: 'late' }, 'PUT diagnostic'],
    ['DELETE', `/api/sessions/${s1}/diagnostics/${dId}`, undefined, 'DELETE diagnostic'],
    ['POST', `/api/sessions/${s1}/diagnostics/cleanup`, undefined, 'diagnostics cleanup'],
    ['POST', `/api/sessions/${s1}/node-tracker`, { [ctrlA.id]: { completed: true } }, 'node tracker'],
    ['POST', `/api/nodes/${ctrlC.id}/assign`, { cabinet_id: cabX }, 'assign controller to its cabinet'],
    ['POST', `/api/nodes/${ctrlA.id}/unassign`, undefined, 'unassign controller from its cabinet'],
    ['POST', `/api/sessions/${s1}/ii-header`, { ii_location: 'late' }, 'ii-header'],
    ['POST', `/api/sessions/${s1}/ii-documents`, { document_name: 'late' }, 'POST ii-document'],
  ];
  for (const [method, url, body, label] of locked) {
    r = await req(method, url, body);
    check('API-09', `completed session: ${label} -> 423`, r.status === 423 && r.data && r.data.code === 'SESSION_COMPLETED', { status: r.status, data: r.data });
  }
  r = await req('PUT', `/api/sessions/${s1}`, { session_name: 'Extra PM (final)' });
  st = await req('GET', `/api/sessions/${s1}/status`);
  check('API-09', 'a completed session can still be renamed and stays completed', ok200(r) && st.data.isCompleted, st.data);

  // duplicate (copies of a completed session with a rack and locations)
  r = await req('POST', `/api/sessions/${s1}/duplicate`, { session_name: 'Extra PM 2027' });
  const dup = r.data.session && r.data.session.id;
  sess = dup ? (await req('GET', `/api/sessions/${dup}`)).data : null;
  const dupRack = sess && sess.cabinets.find((x) => x.cabinet_name === 'RACK-X');
  check('API-15', 'duplicate keeps cabinet_type and maps the location to the copied location',
    dupRack && dupRack.cabinet_type === 'rack' && dupRack.location_name === 'Room A' && sess.locations.some((l) => l.id === dupRack.location_id), dupRack);
  r = await req('POST', `/api/sessions/no-such/duplicate`, { session_name: 'x' });
  check('API-12', 'duplicate nonexistent session -> 404', r.status === 404, r);

  // reopen
  r = await req('PUT', `/api/sessions/${s1}`, { status: 'active' });
  st = await req('GET', `/api/sessions/${s1}/status`);
  check('API-09', "PUT status='active' explicitly reopens a completed session", ok200(r) && st.data.status === 'active', st.data);

  // ---------------- soft deletes (API-03/06/07/08/22) ----------------
  r = await req('DELETE', `/api/locations/${locA}`);
  check('API-07', 'delete location', ok200(r), r);
  if (sdb) {
    const lr = await q('SELECT deleted FROM cabinet_names WHERE id=?', [locA]);
    check('API-07', 'location delete is a soft delete', lr[0] && lr[0].deleted === 1, lr);
    const cr = await q('SELECT location_id FROM cabinets WHERE id IN (?, ?)', [rackX, cabX]);
    check('API-07', 'cabinets of a deleted location become unassigned', cr.every((x) => x.location_id === null), cr);
  }
  r = await req('GET', `/api/sessions/${s1}/locations`);
  check('API-22', 'GET locations hides the deleted location', ok200(r) && !r.data.find((l) => l.id === locA), r.data);
  r = await req('DELETE', `/api/locations/${locA}`);
  check('API-12', 'deleting it again -> 404', r.status === 404, r);
  r = await req('POST', `/api/sessions/${s1}/locations`, { location_name: 'Room A' });
  check('API-13', 're-creating a deleted location name revives it (same id)', ok200(r) && r.data.location.id === locA, r.data);

  r = await req('DELETE', `/api/cabinets/${cabX}`);
  g = await req('GET', `/api/cabinets/${cabX}`);
  check('API-07', 'deleted cabinet -> GET 404', ok200(r) && g.status === 404, { del: r.status, get: g.status });
  if (sdb) {
    const nr = await q('SELECT assigned_cabinet_id FROM nodes WHERE id=?', [ctrlA.id]);
    check('API-07', 'cabinet delete frees its controllers', nr[0].assigned_cabinet_id === null, nr);
  }

  // I&I session: documents, soft deletes, lock
  r = await req('POST', '/api/sessions', { customer_id: cust, session_name: 'Extra I&I', session_type: 'ii' });
  const ii = r.data.session.id;
  r = await req('POST', `/api/sessions/${ii}/ii-documents`, { document_name: 'Doc 1' });
  const doc1 = r.data.id;
  r = await req('POST', `/api/sessions/${ii}/ii-documents`, { document_name: 'Doc 2' });
  const doc2 = r.data.id;
  r = await req('POST', `/api/ii-documents/${doc1}/ii-equipment`, { digit_dvm: true, notes: 'a' });
  const eq1 = r.data && r.data.id;
  r = await req('POST', `/api/ii-documents/${doc1}/ii-equipment`, { notes: 'b' });
  check('API-13', 'ii-equipment upsert keeps the row and the unsent fields', ok200(r) && r.data.id === eq1 && r.data.notes === 'b' && r.data.digit_dvm === 1, r.data);
  r = await req('POST', `/api/ii-documents/${doc1}/ii-checklist`, { section_name: 'S', item_name: 'I', answer: 'Pass', measurement_ohms: '0.4' });
  const chk = r.data && r.data.id;
  r = await req('POST', `/api/ii-documents/${doc1}/ii-checklist`, { section_name: 'S', item_name: 'I', answer: 'Fail' });
  check('API-11', 'ii-checklist upsert keeps unsent measurements', ok200(r) && r.data.id === chk && r.data.answer === 'Fail' && r.data.measurement_ohms === '0.4', r.data);
  r = await req('POST', `/api/ii-documents/${doc1}/ii-checklist`, { section_name: 'S' });
  check('API-10', 'ii-checklist without item_name -> 400', r.status === 400, r);
  r = await req('POST', `/api/ii-documents/${doc1}/ii-equipment-used`, { manufacturer: 'Fluke', type: '87V' });
  const eu = Array.isArray(r.data) && r.data[0] && r.data[0].id;
  r = await req('DELETE', `/api/ii-equipment-used/${eu}`);
  g = await req('GET', `/api/ii-documents/${doc1}/ii-equipment-used`);
  check('API-03', 'ii-equipment-used delete is soft and hidden', ok200(r) && Array.isArray(g.data) && g.data.length === 0, g.data);
  await req('POST', `/api/ii-documents/${doc2}/ii-equipment`, { digit_dvm: true });
  await req('POST', `/api/ii-documents/${doc2}/ii-checklist`, { section_name: 'S', item_name: 'I', answer: 'Pass' });
  r = await req('DELETE', `/api/ii-documents/${doc2}`);
  check('API-08', 'delete ii-document', ok200(r), r);
  if (sdb) {
    const kids = await q(`SELECT (SELECT COUNT(*) FROM session_ii_equipment WHERE document_id=? AND COALESCE(deleted,0)=0) +
                                 (SELECT COUNT(*) FROM session_ii_checklist WHERE document_id=? AND COALESCE(deleted,0)=0) AS n`, [doc2, doc2]);
    check('API-08', 'ii-document delete soft-deletes its equipment and checklist rows', kids[0].n === 0, kids);
  }
  r = await req('DELETE', `/api/ii-documents/${doc2}`);
  check('API-12', 'DELETE deleted/nonexistent ii-document -> 404', r.status === 404, r);
  r = await req('PUT', `/api/ii-documents/${doc1}`, { performed_by: 'Tech B' });
  check('API-11', 'partial PUT ii-document keeps document_name', ok200(r) && r.data.document_name === 'Doc 1' && r.data.performed_by === 'Tech B', r.data);
  r = await req('POST', `/api/sessions/${ii}/ii-header`, { deltav_system_id: 'SYS9', ii_location: 'L1' });
  r = await req('POST', `/api/sessions/${ii}/ii-header`, { ii_location: 'L2' });
  check('API-11', 'partial ii-header save keeps the other header fields', ok200(r) && r.data.deltav_system_id === 'SYS9' && r.data.ii_location === 'L2', r.data);
  if (!NOPDF) {
    await req('POST', `/api/ii-documents/${doc1}/ii-equipment-used`, { manufacturer: INJ, type: 'x' });
    r = await req('POST', `/api/sessions/${ii}/export-all-ii-pdfs`, {}, { timeout: 180000 });
    const text = ok200(r) ? pdfText(r.data) : null;
    check('-', 'I&I combined PDF after deletes', ok200(r), r.status);
    if (text !== null) check('API-19', 'I&I PDF escapes equipment text', text.includes('<b>INJ</b>') && !text.includes('XSS_RAN'), text.slice(0, 400));
  }
  r = await req('PUT', `/api/sessions/${ii}/complete`);
  for (const [method, url, body, label] of [
    ['POST', `/api/ii-documents/${doc1}/ii-equipment`, { notes: 'late' }, 'ii-equipment'],
    ['POST', `/api/ii-documents/${doc1}/ii-checklist`, { section_name: 'S', item_name: 'I', answer: 'Pass' }, 'ii-checklist'],
    ['POST', `/api/ii-documents/${doc1}/ii-equipment-used`, { manufacturer: 'late' }, 'ii-equipment-used'],
    ['PUT', `/api/ii-documents/${doc1}`, { document_name: 'late' }, 'PUT ii-document'],
    ['DELETE', `/api/ii-documents/${doc1}`, undefined, 'DELETE ii-document'],
  ]) {
    r = await req(method, url, body);
    check('API-09', `completed I&I session: ${label} -> 423`, r.status === 423, { status: r.status, data: r.data });
  }

  // node delete keeps completed history; delete-all nodes is soft
  r = await req('DELETE', `/api/nodes/99999999`);
  check('API-12', 'DELETE nonexistent node -> 404', r.status === 404, r);
  r = await req('DELETE', `/api/customers/${otherCust}/nodes`);
  check('API-08', 'delete all nodes of a customer', ok200(r) && r.data.deleted === 1, r.data);
  if (sdb) {
    const nr = await q('SELECT deleted FROM nodes WHERE customer_id=?', [otherCust]);
    check('API-08', 'delete-all nodes is a soft delete', nr.length === 1 && nr[0].deleted === 1, nr);
  }

  // session delete
  r = await req('DELETE', `/api/sessions/${s1}`);
  st = await req('GET', `/api/sessions/${s1}/status`);
  check('API-03', 'deleted session -> status 404', ok200(r) && st.status === 404, { del: r.data, st: st.status });
  if (sdb) {
    const kids = await q(`SELECT
      (SELECT COUNT(*) FROM cabinets WHERE pm_session_id=? AND COALESCE(deleted,0)=0) AS cabs,
      (SELECT COUNT(*) FROM cabinet_names WHERE session_id=? AND COALESCE(deleted,0)=0) AS locs,
      (SELECT COUNT(*) FROM session_pm_notes WHERE session_id=? AND COALESCE(deleted,0)=0) AS notes,
      (SELECT COUNT(*) FROM session_diagnostics WHERE session_id=? AND COALESCE(deleted,0)=0) AS diags,
      (SELECT COUNT(*) FROM session_node_snapshots WHERE session_id=? AND COALESCE(deleted,0)=0) AS snaps`, [s1, s1, s1, s1, s1]);
    const k = kids[0];
    check('API-08', 'session delete soft-deletes cabinets, locations, notes, diagnostics, snapshots', Object.values(k).every((n) => n === 0), k);
  }
  r = await req('GET', '/api/sessions/all');
  check('API-22', 'sessions/all hides the deleted session', ok200(r) && !r.data.find((s) => s.id === s1), r.status);
};
