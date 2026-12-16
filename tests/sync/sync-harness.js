#!/usr/bin/env node
/*
 * Cabinet PM sync regression harness (audit SYNC-xx).
 *
 * Boots several REAL copies of server-tablet.js (each "tablet" gets its own dir + its own SQLite file),
 * in one Node process, against ONE in-memory fake MongoDB master (harness/fake-master.js, which uses the
 * real mongoose schemas for casting/strict-stripping). It then drives the tablets only through their
 * HTTP API (login, create/edit/delete, /api/sync/...) exactly like the React UI would, and checks the
 * outcome on every tablet and on the master.
 *
 * Every scenario asserts the CORRECT behaviour. "FAIL" = bug reproduced. After the sync fixes, all should PASS.
 *
 * Usage (from the dir that has node_modules with the app deps: sqlite3 express express-session bcryptjs
 *        body-parser cors archiver puppeteer(PUPPETEER_SKIP_DOWNLOAD=1) mongoose uuid):
 *   IBS_REPO=/home/user/IBSAPPNEW node harness/sync-harness.js            # all scenarios
 *   IBS_REPO=... node harness/sync-harness.js S01 S07                       # subset
 * Server logs go to harness/run.log. Nothing contacts a real Mongo host.
 */
const fs = require('fs');
const path = require('path');

const REPO = process.env.IBS_REPO || path.resolve(__dirname, '..', '..');
const ROOT = process.env.HARNESS_ROOT || path.resolve(__dirname, '..');   // must contain node_modules (see run.js)
const RUN = path.join(ROOT, 'run');                     // per-run tablets + backend copy
const LOG = path.join(ROOT, 'run.log');
const RESULTS = path.join(ROOT, 'last-results.json');
const requireDep = (m) => require(require.resolve(m, { paths: [ROOT] }));

// ---------- quiet the servers' console spam ----------
const logStream = fs.createWriteStream(LOG, { flags: 'w' });
const out = (...a) => process.stdout.write(a.join(' ') + '\n');
for (const k of ['log', 'error', 'warn', 'info', 'debug']) console[k] = (...a) => logStream.write(a.map(String).join(' ') + '\n');
process.on('unhandledRejection', (e) => logStream.write('UNHANDLED REJECTION: ' + (e && e.stack || e) + '\n'));

// ---------- fresh copy of the repo backend (so module resolution finds ROOT/node_modules) ----------
fs.rmSync(RUN, { recursive: true, force: true });
fs.mkdirSync(path.join(RUN, 'tablets'), { recursive: true });
fs.cpSync(path.join(REPO, 'backend'), path.join(RUN, 'backend'), { recursive: true });
const master = require('./fake-master').install(path.join(RUN, 'backend', 'models', 'mongodb-models.js'));

process.env.MONGODB_URI = 'mongodb://fake-master.invalid:27017/cabinet_pm_db';   // never dialled: mongoose.connect is faked
const sqlite3 = requireDep('sqlite3');
let nextPort = 4100;                                   // Team A port range: 4100-4199

// ---------- tablet helper ----------
class Tablet {
  constructor(name, dir, port) { this.name = name; this.dir = dir; this.port = port; this.cookie = ''; }
  async req(method, url, body) {
    const r = await fetch(`http://127.0.0.1:${this.port}${url}`, {
      method, headers: { 'content-type': 'application/json', cookie: this.cookie },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const sc = r.headers.get('set-cookie'); if (sc) this.cookie = sc.split(';')[0];
    const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = { raw: t }; }
    j._status = r.status; return j;
  }
  get(u) { return this.req('GET', u); } post(u, b = {}) { return this.req('POST', u, b); }
  put(u, b = {}) { return this.req('PUT', u, b); } del(u) { return this.req('DELETE', u); }
  sql(q, p = []) {
    if (!this.db) { this.db = new sqlite3.Database(path.join(this.dir, 'data', 'cabinet_pm_tablet.db')); this.db.configure('busyTimeout', 5000); }
    return new Promise((res, rej) => this.db.all(q, p, (e, rows) => (e ? rej(e) : res(rows))));
  }
  // sync actions as exposed to the UI
  fullSync() { return this.post('/api/sync/enhanced-merge/full-with-cleanup'); }   // React "Full Sync" button
  plainFull() { return this.post('/api/sync/enhanced-merge/full'); }               // legacy html "Full" button
  push() { return this.post('/api/sync/enhanced-merge/push'); }
}

async function startTablet(name, { migrate = true, appColumns = true, reuseDir = null } = {}) {
  const dir = reuseDir || path.join(RUN, 'tablets', name);
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  if (!fs.existsSync(path.join(dir, 'backend'))) fs.symlinkSync(path.join(RUN, 'backend'), path.join(dir, 'backend'));
  const file = path.join(dir, reuseDir ? `server-tablet-${name}.js` : 'server-tablet.js');
  fs.copyFileSync(path.join(REPO, 'server-tablet.js'), file);
  const port = nextPort++;
  if (port > 4199) throw new Error('harness ran out of ports (4100-4199)');
  process.env.PORT = String(port);
  require(file);
  const t = new Tablet(name, dir, port);
  for (let i = 0; i < 200; i++) {
    // any HTTP answer means the server listens (sync routes answer 401 before login)
    try { const r = await t.get('/api/sync/status'); if (r._status < 500) break; } catch {}
    await sleep(50);
  }
  await sleep(150);
  if (!reuseDir && appColumns) {
    // Columns the tablet routes write to but server-tablet.js initializeDatabase() never creates
    // (production DBs got them from ad-hoc migrations). Needed so POST /api/cabinets etc. work at all.
    for (const [tb, col, ty] of [['cabinets', 'cabinet_type', "TEXT DEFAULT 'cabinet'"], ['cabinets', 'cabinet_location', 'TEXT'],
      ['cabinets', 'workstations', "TEXT DEFAULT '[]'"], ['session_ii_equipment', 'session_id', 'TEXT'],
      ['session_ii_checklist', 'session_id', 'TEXT'], ['session_ii_equipment_used', 'session_id', 'TEXT']]) {
      await t.sql(`ALTER TABLE ${tb} ADD COLUMN ${col} ${ty}`).catch(() => {});
    }
  }
  const l = await t.post('/login', { username: 'admin', password: 'cabinet123' });
  if (!l.success) throw new Error(`${name} login failed ${JSON.stringify(l)}`);
  if (!reuseDir && migrate) {   // sync routes require login now (SYNC-16)
    const m = await t.post('/api/sync/migration/run');
    if (!m.success) throw new Error('migration failed ' + JSON.stringify(m));
  }
  return t;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function check(id, title, ok, detail) { results.push({ id, title, ok, detail }); out(`${ok ? 'PASS' : 'FAIL'}  ${id}  ${title}\n      ${detail}`); }

async function mkCustomer(t, name) { const r = await t.post('/api/customers', { name, location: 'Plant', contact_info: 'x' }); return r.customer.id; }
async function mkSession(t, custId, name, type = 'pm') { const r = await t.post('/api/sessions', { customer_id: custId, session_name: name, session_type: type }); if (!r.session) throw new Error('session create ' + JSON.stringify(r)); return r.session.id; }
async function mkCabinet(t, sid, name, type = 'cabinet') { const r = await t.post('/api/cabinets', { pm_session_id: sid, cabinet_name: name, cabinet_type: type, cabinet_date: '2026-12-01' }); if (!r.cabinet) throw new Error('cabinet create ' + JSON.stringify(r)); return r.cabinet.id; }
const masterSession = (id) => master.dump('Session').find((d) => d._id === id);

// =====================================================================================
const scenarios = {
  // ---- SYNC-01: React "Full Sync" = pull -> orphan cleanup -> push. Orphan cleanup runs BEFORE push.
  async S01() {
    master.reset();
    const A = await startTablet('S01_A');
    await A.fullSync();                                    // initial sync, tablet online
    const c = await mkCustomer(A, 'Acme Refinery');        // tech works offline
    const s = await mkSession(A, c, 'PM Dec 2026');
    const cab = await mkCabinet(A, s, 'CAB-01');
    await A.post(`/api/sessions/${s}/pm-notes`, { additional_work_notes: 'replaced PSU', common_tasks: [] });
    const r = await A.fullSync();                          // back online, presses "Full Sync"
    const local = await A.sql('SELECT id FROM sessions WHERE id=?', [s]);
    const lcab = await A.sql('SELECT id FROM cabinets WHERE id=?', [cab]);
    const lnotes = await A.sql('SELECT id FROM session_pm_notes WHERE session_id=?', [s]);
    const lcust = await A.sql('SELECT id FROM customers WHERE id=?', [c]);
    const ok = local.length === 1 && !!masterSession(s);
    check('S01', 'Offline-created work survives the React "Full Sync" (full-with-cleanup)', ok,
      `after sync: local session=${local.length} cabinet=${lcab.length} notes=${lnotes.length} customer=${lcust.length}; ` +
      `master session=${!!masterSession(s)} cabinets=${master.dump('Cabinet').length}; orphansRemoved=${r.data && r.data.orphansRemoved} pushed=${r.data && r.data.pushed} success=${r.success}`);
  },

  // ---- SYNC-02: last_sync never read back (prepare().get() returns a Promise) -> every pull is a full pull that excludes tombstones
  async S02() {
    master.reset();
    const A = await startTablet('S02_A');
    const c = await mkCustomer(A, 'Acme');
    await mkSession(A, c, 'PM');
    await A.plainFull();               // pushes
    await A.plainFull();               // pulls the pushed rows -> should record last_sync
    await sleep(100);
    const before = master.log.length;
    await A.plainFull();               // 3rd sync: should be incremental (nothing changed)
    const reFetched = master.stores.Session.size;
    const times = await A.get('/api/sync/last-sync/times');
    const stored = await A.sql("SELECT key,value FROM sync_metadata WHERE key LIKE 'last_sync_%'");
    check('S02', 'last_sync timestamp is persisted AND read back', times.data && times.data.sessions !== 'Never',
      `API last-sync/times.sessions=${JSON.stringify(times.data && times.data.sessions)} while sync_metadata holds ${stored.length} last_sync rows (e.g. ${stored[0] && stored[0].key}=${stored[0] && stored[0].value}); run.log shows "Last sync: never" on every pull, i.e. every pull is the initial full query {deleted:{$ne:1}}`);
  },

  // ---- SYNC-03: device_id regenerated on every start
  async S03() {
    master.reset();
    const A = await startTablet('S03_A');
    const d1 = (await A.get('/api/sync/device/info')).deviceId;
    await sleep(100);
    const A2 = await startTablet('restart', { reuseDir: A.dir });     // same SQLite file, new process start
    const d2 = (await A2.get('/api/sync/device/info')).deviceId;
    const rows = await A.sql("SELECT value FROM sync_metadata WHERE key='device_id'");
    check('S03', 'device_id is stable across app restarts', d1 === d2, `first start=${d1}  restart=${d2}  stored=${rows.map((r) => r.value)}`);
  },

  // ---- SYNC-04: edits to already-synced rows never set synced=0 -> never pushed, and the next pull reverts them
  async S04() {
    master.reset();
    const A = await startTablet('S04_A');
    const c = await mkCustomer(A, 'Acme');
    const s = await mkSession(A, c, 'Original name');
    const cab = await mkCabinet(A, s, 'CAB-01');
    await A.plainFull();
    await A.put(`/api/sessions/${s}`, { session_name: 'Renamed by tech', status: 'active' });
    await A.put(`/api/customers/${c}`, { name: 'Acme (new contact)', location: 'Plant', contact_info: 'y' });
    await A.put(`/api/cabinets/${cab}`, { cabinet_name: 'CAB-01', cabinet_type: 'cabinet', cabinet_date: '2026-12-01', inspection: { comments: 'fan noisy - replaced' } });
    const before = await A.sql('SELECT synced FROM cabinets WHERE id=?', [cab]);
    await A.plainFull();
    const ls = (await A.sql('SELECT session_name FROM sessions WHERE id=?', [s]))[0];
    const lc = (await A.sql('SELECT name FROM customers WHERE id=?', [c]))[0];
    const lcab = (await A.sql('SELECT inspection_data FROM cabinets WHERE id=?', [cab]))[0];
    const ms = masterSession(s);
    const ok = ls.session_name === 'Renamed by tech' && ms.session_name === 'Renamed by tech' && /replaced/.test(lcab.inspection_data || '');
    check('S04', 'Local edits of already-synced records are pushed and not reverted', ok,
      `cabinet synced flag right after edit=${before[0].synced}; after sync: local session_name="${ls.session_name}", master="${ms.session_name}"; ` +
      `local customer="${lc.name}"; local cabinet inspection=${lcab.inspection_data}`);
  },

  // ---- SYNC-05: columns missing from mongoose schemas are silently stripped, then pull nulls them locally
  async S05() {
    master.reset();
    const A = await startTablet('S05_A');
    const B = await startTablet('S05_B');
    const c = await mkCustomer(A, 'Acme');
    const s = await mkSession(A, c, 'PM');
    const rack = await mkCabinet(A, s, 'RACK-7', 'rack');
    await A.put(`/api/cabinets/${rack}`, { cabinet_name: 'RACK-7', cabinet_type: 'rack', cabinet_date: '2026-12-01', status: 'active', workstations: [{ name: 'WS1' }], inspection: {} });
    await A.sql('UPDATE cabinets SET synced=0 WHERE id=?', [rack]);
    await A.plainFull();                 // push
    await A.plainFull();                 // pull overwrites local from master
    await B.plainFull();
    const la = (await A.sql('SELECT cabinet_type,cabinet_date,status,workstations FROM cabinets WHERE id=?', [rack]))[0];
    const lb = (await B.sql('SELECT cabinet_type,cabinet_date,status,workstations FROM cabinets WHERE id=?', [rack]))[0];
    const mc = master.dump('Cabinet').find((d) => d._id === rack);
    check('S05', 'All cabinet columns round-trip through master (cabinet_type/cabinet_date/status/workstations)', la.cabinet_type === 'rack' && lb && lb.cabinet_type === 'rack',
      `master doc keys missing: ${['cabinet_type', 'cabinet_date', 'status', 'workstations', 'location_id'].filter((k) => !(k in mc)).join(',')}; ` +
      `tablet A after 2nd sync=${JSON.stringify(la)}; tablet B=${JSON.stringify(lb)}`);
  },

  // ---- SYNC-06: INTEGER AUTOINCREMENT ids collide across tablets
  async S06() {
    master.reset();
    const A = await startTablet('S06_A');
    const B = await startTablet('S06_B');
    const ca = await mkCustomer(A, 'Acme Refinery');
    const sa = await mkSession(A, ca, 'Acme PM');
    const cb = await mkCustomer(B, 'Beta Chemical');
    await A.post('/register', { username: 'alice', password: 'pw-alice-1', email: 'a@x' });
    await B.post('/register', { username: 'bob', password: 'pw-bob-1', email: 'b@x' });
    await A.plainFull(); await B.plainFull(); await A.plainFull();
    const mcust = master.dump('Customer');
    const acust = await A.sql('SELECT id,name FROM customers');
    const asess = (await A.sql('SELECT s.session_name, c.name cust FROM sessions s JOIN customers c ON c.id=s.customer_id WHERE s.id=?', [sa]))[0];
    const musers = master.dump('User').map((u) => `${u._id}:${u.username}`);
    const ausers = (await A.sql('SELECT id,username FROM users')).map((u) => `${u.id}:${u.username}`);
    const bcust = await B.sql('SELECT id,name FROM customers');
    const busers = (await B.sql('SELECT id,username FROM users')).map((u) => `${u.id}:${u.username}`);
    const bobLogin = await new Tablet('B2', B.dir, B.port).post('/login', { username: 'bob', password: 'pw-bob-1' });
    check('S06', 'Records created on two tablets get distinct identities (no silent overwrite)', mcust.length === 2 && acust.some((x) => x.name === 'Acme Refinery'),
      `local ids: A customer=${ca}, B customer=${cb}; master customers=${JSON.stringify(mcust.map((d) => [d._id, d.name]))}; ` +
      `tablet A customers now=${JSON.stringify(acust)}; A's session "${asess && asess.session_name}" now belongs to "${asess && asess.cust}"; master users=${musers}; tablet A users=${ausers}; tablet B customers now=${JSON.stringify(bcust)}; tablet B users now=${busers}; bob can log in on B: ${!!bobLogin.success}`);
  },

  // ---- SYNC-07: latest_wins compares local edit time with master *push* time (updated_at: new Date())
  async S07() {
    master.reset();
    const A = await startTablet('S07_A');
    const B = await startTablet('S07_B');
    const c = await mkCustomer(A, 'Acme');
    const s = await mkSession(A, c, 'PM');
    await A.post(`/api/sessions/${s}/pm-notes`, { additional_work_notes: 'v0', common_tasks: [] });
    await A.plainFull(); await B.plainFull();
    await A.post(`/api/sessions/${s}/pm-notes`, { additional_work_notes: 'A edit at 09:00', common_tasks: [] });
    await sleep(1200);
    await B.post(`/api/sessions/${s}/pm-notes`, { additional_work_notes: 'B edit at 12:00 (newest)', common_tasks: [] });
    await sleep(1200);
    await A.plainFull();     // A syncs at 17:00
    const r = await B.plainFull();     // B syncs at 18:00
    await A.plainFull();
    const mn = master.dump('SessionPMNotes').find((d) => d.session_id === s);
    const bn = (await B.sql('SELECT additional_work_notes n FROM session_pm_notes WHERE session_id=?', [s]))[0];
    const an = (await A.sql('SELECT additional_work_notes n FROM session_pm_notes WHERE session_id=?', [s]))[0];
    check('S07', 'Concurrent edit: the most recent EDIT wins (latest_wins)', mn.additional_work_notes.startsWith('B edit'),
      `master="${mn.additional_work_notes}", A="${an.n}", B="${bn.n}"; B conflicts=${JSON.stringify(r.data && r.data.conflictsResolved)}`);
  },

  // ---- SYNC-08: deletes: master hard-deletes, tombstones never reach other tablets; edit on other tablet resurrects
  async S08() {
    master.reset();
    const A = await startTablet('S08_A');
    const B = await startTablet('S08_B');
    const c = await mkCustomer(A, 'Acme');
    const s1 = await mkSession(A, c, 'to delete, untouched on B');
    const s2 = await mkSession(A, c, 'to delete, edited on B');
    await A.plainFull(); await B.plainFull();
    await sleep(1100);   // avoid same-second CURRENT_TIMESTAMP tie (see S16 for the timestamp bug itself)
    await A.del(`/api/sessions/${s1}`); await A.del(`/api/sessions/${s2}`);
    await A.plainFull();
    const mAfterDel = [!!masterSession(s1), !!masterSession(s2)];
    await B.put(`/api/sessions/${s2}/complete`, {});     // B completes s2 offline (sets synced=0)
    await B.plainFull();
    await A.plainFull();
    const b1 = (await B.sql('SELECT deleted FROM sessions WHERE id=?', [s1]))[0];
    const a2 = (await A.sql('SELECT deleted,status FROM sessions WHERE id=?', [s2]))[0];
    const tomb = master.dump('Session').filter((d) => d.deleted === 1).length;
    // Policy (docs/SYNC.md): the later action wins. B completed s2 AFTER A deleted it, so s2 is restored
    // everywhere (and the conflict is logged); s1, untouched on B, stays deleted on B.
    const ms2 = masterSession(s2);
    const ok08 = !!(b1 && b1.deleted === 1) && !!(a2 && a2.deleted === 0 && a2.status === 'completed') && !!(ms2 && ms2.deleted === 0) && tomb >= 1;
    check('S08', 'Deletion propagates to other tablets via tombstones; an edit made after the delete restores the record', ok08,
      `master after A deleted: s1=${mAfterDel[0]} s2=${mAfterDel[1]} (tombstones on master: ${tomb}); ` +
      `B still has untouched s1 live: ${!!(b1 && b1.deleted !== 1)}; A's s2 after B's later edit synced: ${JSON.stringify(a2)}; master s2 deleted=${ms2 && ms2.deleted}`);
  },

  // ---- SYNC-09: local hard deletes (cabinet/customer/node/...) are resurrected by the next pull
  async S09() {
    master.reset();
    const A = await startTablet('S09_A');
    const c = await mkCustomer(A, 'Acme');
    const s = await mkSession(A, c, 'PM');
    const cab = await mkCabinet(A, s, 'CAB-wrong');
    await A.plainFull();
    await A.del(`/api/cabinets/${cab}`);
    const gone = (await A.sql('SELECT id FROM cabinets WHERE id=?', [cab])).length === 0;
    await A.plainFull();
    const back = (await A.sql('SELECT id,deleted FROM cabinets WHERE id=?', [cab]));
    const liveOnMaster = master.dump('Cabinet').some((d) => d._id === cab && d.deleted !== 1);
    // Master keeps a tombstone (deleted=1) instead of removing the document, so the delete reaches other tablets.
    check('S09', 'A deleted cabinet stays deleted after sync', back.every((r) => r.deleted === 1) && !liveOnMaster,
      `deleted locally=${gone}; after sync local row=${JSON.stringify(back)}; live on master=${liveOnMaster}`);
  },

  // ---- SYNC-10: node maintenance / tracker rows get a NEW id on every save -> master accumulates duplicates
  async S10() {
    master.reset();
    const A = await startTablet('S10_A');
    const B = await startTablet('S10_B');
    const c = await mkCustomer(A, 'Acme');
    const s = await mkSession(A, c, 'PM');
    await A.post(`/api/sessions/${s}/node-maintenance`, { 101: { dv_checked: true } });
    await A.post(`/api/sessions/${s}/node-tracker`, { 101: { completed: false, notes: 'started' } });
    await A.plainFull();
    await A.post(`/api/sessions/${s}/node-maintenance`, { 101: { dv_checked: true, os_checked: true } });
    await A.post(`/api/sessions/${s}/node-tracker`, { 101: { completed: true, notes: 'done' } });
    await A.plainFull();
    await A.plainFull();
    await B.plainFull();
    const msnm = master.dump('SessionNodeMaintenance').filter((d) => d.session_id === s);
    const msnt = master.dump('SessionNodeTracker').filter((d) => d.session_id === s);
    const asnm = await A.sql('SELECT id,os_checked FROM session_node_maintenance WHERE session_id=?', [s]);
    const bsnm = await B.sql('SELECT id,os_checked FROM session_node_maintenance WHERE session_id=?', [s]);
    const bsnt = await B.sql('SELECT id,completed,notes FROM session_node_tracker WHERE session_id=?', [s]);
    const asnt = await A.sql('SELECT id,completed,notes FROM session_node_tracker WHERE session_id=?', [s]);
    check('S10', 'One maintenance/tracker row per (session,node) on master and other tablets get the latest values',
      msnm.length === 1 && msnt.length === 1 && bsnm[0] && bsnm[0].os_checked === 1,
      `master snm docs=${JSON.stringify(msnm.map((d) => [d._id, d.os_checked]))}; master tracker docs=${msnt.length}; A local snm=${JSON.stringify(asnm)}; B local snm=${JSON.stringify(bsnm)}; A tracker=${JSON.stringify(asnt)}; B tracker=${JSON.stringify(bsnt)}`);
  },

  // ---- SYNC-11: a push that loses the connection half-way still reports success
  async S11() {
    master.reset();
    const A = await startTablet('S11_A');
    const c = await mkCustomer(A, 'Acme');
    for (let i = 0; i < 4; i++) await mkSession(A, c, 'S' + i);
    master.failAfterWrites = 2;
    const r = await A.push();
    master.failAfterWrites = null;
    const unsynced = (await A.sql('SELECT COUNT(*) n FROM sessions WHERE synced=0'))[0].n;
    check('S11', 'Interrupted push is reported as a failure to the user', r.success === false,
      `push response success=${r.success} message="${r.message}"; master sessions=${master.dump('Session').length}/4; local still unsynced=${unsynced}`);
  },

  // ---- SYNC-12: edit made while its record is being pushed is marked synced without being pushed
  async S12() {
    master.reset();
    const A = await startTablet('S12_A');
    const c = await mkCustomer(A, 'Acme');
    const s = await mkSession(A, c, 'PM');
    await A.post(`/api/sessions/${s}/pm-notes`, { additional_work_notes: 'v1', common_tasks: [] });
    await A.plainFull();
    await A.post(`/api/sessions/${s}/pm-notes`, { additional_work_notes: 'v2', common_tasks: [] });
    let fired = false;
    master.onUpsert = async (model) => {
      if (model === 'SessionPMNotes' && !fired) { fired = true; await A.post(`/api/sessions/${s}/pm-notes`, { additional_work_notes: 'v3 (typed during sync)', common_tasks: [] }); }
    };
    await A.push();
    master.onUpsert = null;
    const mid = (await A.sql('SELECT additional_work_notes n, synced FROM session_pm_notes WHERE session_id=?', [s]))[0];
    await A.plainFull();
    const after = (await A.sql('SELECT additional_work_notes n FROM session_pm_notes WHERE session_id=?', [s]))[0];
    const mn = master.dump('SessionPMNotes').find((d) => d.session_id === s);
    check('S12', 'Edit saved during an in-flight push is not lost', after.n.startsWith('v3') && mn.additional_work_notes.startsWith('v3'),
      `right after push: local="${mid.n}" synced=${mid.synced}, master="${mn.additional_work_notes}"; after next sync local="${after.n}"`);
  },

  // ---- SYNC-13: no lock - two syncs on the same tablet run interleaved
  async S13() {
    master.reset();
    const A = await startTablet('S13_A');
    const c = await mkCustomer(A, 'Acme');
    for (let i = 0; i < 10; i++) await mkSession(A, c, 'S' + i);
    master.opDelayMs = 3;
    const [r1, r2] = await Promise.all([A.plainFull(), A.plainFull()]);
    master.opDelayMs = 0;
    const p1 = r1.data && r1.data.pushResults && r1.data.pushResults.results && r1.data.pushResults.results.sessions;
    const p2 = r2.data && r2.data.pushResults && r2.data.pushResults.results && r2.data.pushResults.results.sessions;
    check('S13', 'Concurrent sync requests on one tablet are serialized/rejected', !(r1.success && r2.success),
      `both accepted: r1.success=${r1.success} sessions pushed=${JSON.stringify(p1)}; r2.success=${r2.success} sessions pushed=${JSON.stringify(p2)}; master upserts=${master.log.filter((l) => l[0] === 'upsert' && l[1] === 'Session').length} for 10 sessions`);
  },

  // ---- SYNC-14: tablet whose DB was never migrated (React UI never runs migration): cabinets never pushed, then wiped
  async S14() {
    master.reset();
    const A = await startTablet('S14_A', { migrate: false });
    const cols = (await A.sql('PRAGMA table_info(cabinets)')).map((x) => x.name);
    const c = await mkCustomer(A, 'Acme');
    const s = await mkSession(A, c, 'PM');
    const cab = await mkCabinet(A, s, 'CAB-01');
    await A.plainFull();
    const pushedCab = master.dump('Cabinet').length;
    await A.fullSync();
    const lc = await A.sql('SELECT id FROM cabinets WHERE id=?', [cab]);
    const lcu = await A.sql('SELECT id FROM customers');
    check('S14', 'Un-migrated tablet: cabinets are pushed and not deleted by sync', lc.length === 1 && pushedCab === 1,
      `cabinets has synced col=${cols.includes('synced')}; cabinets on master after /full=${pushedCab}; master customers=${master.dump('Customer').length}; ` +
      `local cabinet after "Full Sync"=${lc.length}; local customers=${lcu.length}`);
  },

  // ---- SYNC-15: mongoose CastError on TEXT measurement -> row never syncs, push still "success"
  async S15() {
    master.reset();
    const A = await startTablet('S15_A');
    const c = await mkCustomer(A, 'Acme');
    const s = await mkSession(A, c, 'I&I', 'ii');
    const d = await A.post(`/api/sessions/${s}/ii-documents`, { document_name: 'Doc1', deltav_system_id: 'X', location: 'L' });
    const docId = d.document && d.document.id || d.id || (await A.sql('SELECT id FROM session_ii_documents'))[0].id;
    await A.post(`/api/ii-documents/${docId}/ii-checklist`, { section_name: 'Power', item_name: 'Bulk 24V', answer: 'Pass', measurement_voltage: '24.1 VDC' });
    const r = await A.push();
    const ck = master.dump('SessionIIChecklist');
    const local = (await A.sql('SELECT synced FROM session_ii_checklist'))[0];
    check('S15', 'I&I checklist row with a text measurement reaches master', ck.length === 1,
      `push success=${r.success}; master checklist docs=${ck.length}; local synced=${local && local.synced} (see run.log for CastError)`);
  },

  // ---- SYNC-16: SQLite CURRENT_TIMESTAMP ('YYYY-MM-DD HH:MM:SS', UTC, no 'Z') is parsed by JS as LOCAL time in resolveConflict
  async S16() {
    master.reset();
    const prevTZ = process.env.TZ;
    process.env.TZ = 'Europe/Berlin';     // any UTC+ zone; in UTC- zones (US) the error flips: local wins for hours
    try {
      const A = await startTablet('S16_A');
      const c = await mkCustomer(A, 'Acme');
      const s = await mkSession(A, c, 'PM');
      await A.plainFull();
      await sleep(2500);
      await A.put(`/api/sessions/${s}/complete`, {});           // sets status=completed, updated_at=CURRENT_TIMESTAMP, synced=0
      const before = (await A.sql('SELECT status,updated_at FROM sessions WHERE id=?', [s]))[0];
      const r = await A.plainFull();
      const after = (await A.sql('SELECT status FROM sessions WHERE id=?', [s]))[0];
      check('S16', 'Completing a session (newer local edit) survives sync regardless of tablet time zone (TZ=Europe/Berlin)', after.status === 'completed' && masterSession(s).status === 'completed',
        `local before sync=${JSON.stringify(before)}; after sync local status=${after.status}, master status=${masterSession(s).status}; conflicts=${JSON.stringify(r.data && r.data.conflictsResolved)}`);
    } finally { process.env.TZ = prevTZ === undefined ? 'UTC' : prevTZ; }
  },

  // ---- SYNC-17: legacy "Push missing data" (reset-sync-state + push) blindly overwrites newer master data
  async S17() {
    master.reset();
    const A = await startTablet('S17_A');
    const B = await startTablet('S17_B');
    const c = await mkCustomer(A, 'Acme');
    const s = await mkSession(A, c, 'PM');
    await A.post(`/api/sessions/${s}/pm-notes`, { additional_work_notes: 'v0', common_tasks: [] });
    await A.plainFull(); await B.plainFull();
    await sleep(1100);
    await B.post(`/api/sessions/${s}/pm-notes`, { additional_work_notes: 'B: final notes', common_tasks: [] });
    await B.plainFull();
    const reset = await A.post('/api/sync/enhanced-merge/reset-sync-state');
    await A.push();
    const mn = master.dump('SessionPMNotes').find((d) => d.session_id === s);
    check('S17', 'reset-sync-state + push does not overwrite newer master data with stale tablet copies', mn.additional_work_notes === 'B: final notes',
      `reset response=${JSON.stringify({ success: reset.success, totalReset: reset.totalReset, error: reset.error })}; master notes now="${mn.additional_work_notes}"`);
  },

  // ---- SYNC-18: sync/admin endpoints have no auth
  async S18() {
    master.reset();
    const A = await startTablet('S18_A');
    const anon = new Tablet('anon', A.dir, A.port);
    const r1 = await anon.post('/api/sync/enhanced-merge/strategy', { strategy: 'master_wins' });
    const r2 = await anon.post('/api/sync/enhanced-merge/cleanup-orphans');
    const r3 = await anon.get('/api/customers');
    check('S18', 'Destructive sync endpoints require login', r1._status === 401 && r2._status === 401,
      `unauthenticated: POST strategy -> ${r1._status} ${JSON.stringify(r1.message)}; POST cleanup-orphans -> ${r2._status} (orphansRemoved=${r2.data && r2.data.orphansRemoved}); for comparison GET /api/customers -> ${r3._status}`);
  },
};

(async () => {
  const want = process.argv.slice(2);
  for (const [id, fn] of Object.entries(scenarios)) {
    if (want.length && !want.includes(id)) continue;
    try { await fn(); } catch (e) { check(id, 'scenario crashed', false, e.stack.split('\n').slice(0, 3).join(' | ')); }
  }
  const failed = results.filter((r) => !r.ok).length;
  out(`\n${results.length - failed} passed, ${failed} failed (FAIL = sync bug reproduced). Server log: ${LOG}`);
  fs.writeFileSync(RESULTS, JSON.stringify(results, null, 2));
  logStream.end(() => process.exit(failed ? 1 : 0));
})();
