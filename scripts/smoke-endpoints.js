/**
 * End-to-end check of the create / edit / delete endpoints the UI uses,
 * against a running tablet server. Everything happens under a throwaway
 * customer that is deleted at the end.
 *
 *   node scripts/smoke-endpoints.js [--base http://127.0.0.1:3000] [--user admin --pass cabinet123]
 *
 * Only talks to localhost; run it against a test database with sync off.
 */
const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? fallback : process.argv[i + 1];
};
const BASE = arg('--base', 'http://127.0.0.1:3000').replace(/\/$/, '');
if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(BASE)) {
  console.error('Refusing to run against a non-local server.');
  process.exit(2);
}

let cookie = '';
const results = [];

async function call(method, path, body, { raw = false } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const setCookie = res.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';')[0];
  if (raw) return { status: res.status, type: res.headers.get('content-type') || '', size: (await res.arrayBuffer()).byteLength };
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) { /* not JSON */ }
  return { status: res.status, json, text };
}

/** Run one step; `check` returns true or a failure message. */
async function step(name, fn, check = (r) => r.status < 400 && r.json?.success !== false) {
  try {
    const r = await fn();
    const verdict = check(r);
    const ok = verdict === true;
    results.push({ name, ok, detail: ok ? '' : (typeof verdict === 'string' ? verdict : `${r.status} ${r.json?.error || r.text?.slice(0, 120) || ''}`) });
    return r;
  } catch (err) {
    results.push({ name, ok: false, detail: err.message });
    return null;
  }
}

const registryXml = (names) => `<?xml version="1.0"?>
<Export>
${names.map((n) => `  <Controller><Name>${n}</Name><Model>DeltaV MQ Controller</Model><SerialNumber>SN-${n}</SerialNumber></Controller>`).join('\n')}
  <Workstation><Name>ZZ-PROPLUS</Name><Type>ProfessionalPLUS</Type></Workstation>
</Export>`;

(async () => {
  const stamp = Date.now().toString().slice(-6);
  await step('login', () => call('POST', '/login', { username: arg('--user', 'admin'), password: arg('--pass', 'cabinet123') }));

  // ── Customer ───────────────────────────────────────────────────────────
  const cust = await step('create customer', () => call('POST', '/api/customers', { name: `ZZ-SMOKE-${stamp}`, alias: 'Smoke Test Plant', location: 'Test bench' }));
  const customerId = cust?.json?.customer?.id || cust?.json?.id || cust?.json?.customerId;
  if (!customerId) {
    console.error('Could not create a test customer; stopping.', cust?.json);
    return report();
  }
  await step('update customer', () => call('PUT', `/api/customers/${customerId}`, { name: `ZZ-SMOKE-${stamp}`, alias: 'Smoke Test Plant (edited)', location: 'Bench 2' }));
  await step('customer shows edit', () => call('GET', `/api/customers/${customerId}`), (r) => (r.json?.alias === 'Smoke Test Plant (edited)' ? true : `alias is ${r.json?.alias}`));
  const note = await step('add site note', () => call('POST', `/api/customers/${customerId}/notes`, { note: 'Smoke note' }));
  const noteId = note?.json?.note?.id || note?.json?.id;
  await step('edit site note', () => call('PUT', `/api/customers/${customerId}/notes/${noteId}`, { note: 'Smoke note edited' }));
  await step('delete site note', () => call('DELETE', `/api/customers/${customerId}/notes/${noteId}`));

  // ── Registry before the first PM ───────────────────────────────────────
  await step('import registry (2 controllers)', () => call('POST', `/api/customers/${customerId}/system-registry/import`, { xmlData: registryXml(['ZZ-CTRL-1', 'ZZ-CTRL-2']) }));
  await step('start options see registry', () => call('GET', `/api/customers/${customerId}/pm-start-options`),
    (r) => (r.json?.registry?.controllers === 2 ? true : `controllers=${r.json?.registry?.controllers}`));

  // ── Session lifecycle ──────────────────────────────────────────────────
  const s1 = await step('create PM', () => call('POST', '/api/sessions', { customer_id: customerId, session_type: 'pm', session_name: `Smoke PM-${stamp}`, node_scope: 'all' }));
  const sessionId = s1?.json?.session?.id;
  await step('get PM', () => call('GET', `/api/sessions/${sessionId}`), (r) => (r.json?.id === sessionId ? true : 'not found'));
  await step('rename PM', () => call('PUT', `/api/sessions/${sessionId}`, { session_name: `Smoke PM renamed-${stamp}`, status: 'active' }));
  await step('rename persisted', () => call('GET', `/api/sessions/${sessionId}`), (r) => (r.json?.session_name === `Smoke PM renamed-${stamp}` ? true : `name is ${r.json?.session_name}`));
  await step('prepared by', () => call('PUT', `/api/sessions/${sessionId}/prepared-by`, { people: ['Hunter Perry'] }));
  await step('timer start', () => call('POST', `/api/sessions/${sessionId}/timer`, { action: 'start', crew_count: 2 }));
  await step('timer pause', () => call('POST', `/api/sessions/${sessionId}/timer`, { action: 'pause' }));

  const loc = await step('add location', () => call('POST', `/api/sessions/${sessionId}/locations`, { location_name: 'Smoke Area' }));
  const locationId = loc?.json?.location?.id || loc?.json?.id;
  await step('rename location', () => call('PUT', `/api/locations/${locationId}`, { location_name: 'Smoke Area 2' }));

  const cab = await step('add cabinet', () => call('POST', '/api/cabinets', { pm_session_id: sessionId, cabinet_name: 'ZZ CAB 1', location_id: locationId }));
  const cabinetId = cab?.json?.cabinet?.id || cab?.json?.id || cab?.json?.cabinetId;
  await step('get cabinet', () => call('GET', `/api/cabinets/${cabinetId}`));
  await step('edit cabinet', () => call('PUT', `/api/cabinets/${cabinetId}`, {
    cabinet_name: 'ZZ CAB 1',
    power_supplies: [{ voltage_type: '24VDC', dc_reading: '24.1', status: 'pass' }],
    controllers: [{ node_id: 2000000 + 1, node_name: 'ZZ-CTRL-1', node_category: 'controller' }],
    inspection: { cabinet_fans: 'pass', comments: 'smoke' },
  }));
  await step('cabinet edit persisted', () => call('GET', `/api/cabinets/${cabinetId}`),
    (r) => (JSON.stringify(r.json || {}).includes('24.1') ? true : 'reading not saved'));
  const cab2 = await step('duplicate cabinet', () => call('POST', `/api/cabinets/${cabinetId}/duplicate`, { cabinet_name: 'ZZ CAB 2' }));
  const cabinet2Id = cab2?.json?.cabinet?.id || cab2?.json?.cabinets?.[0]?.id || cab2?.json?.id;
  await step('move cabinet to location', () => call('POST', `/api/cabinets/${cabinet2Id || cabinetId}/assign-location`, { location_id: null }));
  await step('complete cabinet', () => call('PUT', `/api/cabinets/${cabinetId}/complete`));
  await step('uncomplete cabinet', () => call('PUT', `/api/cabinets/${cabinetId}/uncomplete`));
  if (cabinet2Id) await step('delete cabinet', () => call('DELETE', `/api/cabinets/${cabinet2Id}`));

  await step('equipment check', () => call('POST', `/api/sessions/${sessionId}/node-maintenance`, { 2000001: { dv_checked: true, node_name: 'ZZ-CTRL-1', node_type: 'Controller' } }));
  const diag = await step('add I/O error', () => call('POST', `/api/sessions/${sessionId}/diagnostics`, { controller_name: 'ZZ-CTRL-1', card_number: 1, channel_number: 2, error_type: 'open_loop' }));
  const diagId = diag?.json?.diagnostic?.id || diag?.json?.id;
  await step('edit I/O error', () => call('PUT', `/api/sessions/${sessionId}/diagnostics/${diagId}`, { controller_name: 'ZZ-CTRL-1', card_number: 1, channel_number: 3, error_type: 'open_loop' }));
  await step('delete I/O error', () => call('DELETE', `/api/sessions/${sessionId}/diagnostics/${diagId}`));
  await step('PM notes', () => call('POST', `/api/sessions/${sessionId}/pm-notes`, { common_tasks: ['backup_database'], troubleshooting_notes: 'smoke' }));

  await step('CSV export', () => call('GET', `/api/sessions/${sessionId}/export.csv?type=readings`, undefined, { raw: true }), (r) => (r.status === 200 ? true : `status ${r.status}`));
  await step('report PDF', () => call('POST', `/api/sessions/${sessionId}/export-pdfs`, {}, { raw: true }), (r) => (r.status === 200 && r.type.includes('pdf') ? true : `status ${r.status} ${r.type}`));
  await step('cabinet PDF', () => call('POST', `/api/cabinets/${cabinetId}/pdf`, undefined, { raw: true }), (r) => (r.status === 200 && r.type.includes('pdf') ? true : `status ${r.status} ${r.type}`));
  await step('complete PM', () => call('PUT', `/api/sessions/${sessionId}/complete`, { saveHistory: false, customer_signoff_name: 'Smoke Customer' }));
  await step('edit completed PM name', () => call('PUT', `/api/sessions/${sessionId}`, { session_name: `Smoke PM done-${stamp}` }));

  // ── Next PM after a new registry with one extra controller ─────────────
  await step('re-import registry (+1 controller)', () => call('POST', `/api/customers/${customerId}/system-registry/import`, { xmlData: registryXml(['ZZ-CTRL-1', 'ZZ-CTRL-2', 'ZZ-CTRL-3']) }));
  const s2 = await step('new PM from last PM', () => call('POST', '/api/sessions', {
    customer_id: customerId, session_type: 'pm', session_name: `Smoke PM2-${stamp}`, node_scope: 'all',
    start_from: { session_id: sessionId, cabinets: true, equipment: true, prepared_by: true },
  }), (r) => (r.json?.copied?.cabinets === 1 ? true : `copied ${JSON.stringify(r.json?.copied)}`));
  const session2Id = s2?.json?.session?.id;
  await step('new controller shows unassigned', () => call('GET', `/api/sessions/${session2Id}`),
    (r) => {
      const names = (r.json?.controllerAssignmentStats?.unassigned || []).map((u) => u.name).sort();
      return JSON.stringify(names) === JSON.stringify(['ZZ-CTRL-2', 'ZZ-CTRL-3']) ? true : `unassigned ${JSON.stringify(names)}`;
    });
  const s3 = await step('duplicate to future date', () => call('POST', `/api/sessions/${session2Id}/duplicate`, { session_name: `Smoke PM3-${stamp}`, scheduled_date: '2099-01-15' }),
    (r) => (r.json?.session?.status === 'scheduled' ? true : `status ${r.json?.session?.status}`));
  const session3Id = s3?.json?.session?.id;
  await step('make scheduled PM active', () => call('POST', `/api/sessions/${session3Id}/activate`));

  // ── Deletes ────────────────────────────────────────────────────────────
  for (const [label, id] of [['delete duplicate PM', session3Id], ['delete second PM', session2Id], ['delete completed PM', sessionId]]) {
    await step(label, () => call('DELETE', `/api/sessions/${id}`));
    await step(`${label}: gone from list`, () => call('GET', '/api/sessions/all'),
      (r) => (Array.isArray(r.json) && !r.json.some((s) => s.id === id) ? true : 'still listed'));
  }
  await step('delete location', () => call('DELETE', `/api/locations/${locationId}`), (r) => (r.status < 500 ? true : `status ${r.status}`));
  await step('delete customer', () => call('DELETE', `/api/customers/${customerId}`));
  await step('customer gone', () => call('GET', '/api/customers'),
    (r) => (Array.isArray(r.json) && !r.json.some((c) => c.id === customerId) ? true : 'still listed'));

  report();
})();

function report() {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? `  — ${r.detail}` : ''}`);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exitCode = failed.length ? 1 : 0;
}
