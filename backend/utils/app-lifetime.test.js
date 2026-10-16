const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sqlite3 = require('sqlite3');
const {
  isLoopbackRequest,
  browserExitShouldStop,
  shouldQuitWhenHeartbeatStops,
  createHeartbeatWatch,
  closeDatabase,
} = require('./app-lifetime');
const { appWindowArgs, assertAppProfile } = require('./app-window');

assert.strictEqual(isLoopbackRequest({ socket: { remoteAddress: '127.0.0.1' } }), true);
assert.strictEqual(isLoopbackRequest({ socket: { remoteAddress: '::ffff:127.0.0.1' } }), true);
assert.strictEqual(isLoopbackRequest({ socket: { remoteAddress: '::1' } }), true);
assert.strictEqual(isLoopbackRequest({ socket: { remoteAddress: '192.168.1.20' } }), false);

assert.strictEqual(browserExitShouldStop({ livedMs: 400, sawHeartbeat: false }), false);
assert.strictEqual(browserExitShouldStop({ livedMs: 400, sawHeartbeat: true }), true);
assert.strictEqual(browserExitShouldStop({ livedMs: 5000, sawHeartbeat: false }), true);
assert.strictEqual(shouldQuitWhenHeartbeatStops(true), false);
assert.strictEqual(shouldQuitWhenHeartbeatStops(null), false);
assert.strictEqual(shouldQuitWhenHeartbeatStops(false), true);

const args = appWindowArgs('http://localhost:3000', 'C:\\CabinetPM\\app-browser');
assert.ok(args.some((a) => a.startsWith('--app=http://localhost:3000')));
assert.ok(args.some((a) => a.includes('app-browser')));
assert.throws(() => assertAppProfile('C:\\Program Files\\Google\\Chrome'), /Refusing/);

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function testWatchStaysQuietWhileBeating() {
  let quiet = 0;
  const watch = createHeartbeatWatch({
    onQuiet: () => { quiet += 1; },
    missMs: 80,
    confirmMs: 40,
    checkMs: 20,
  });
  watch.note();
  await wait(50);
  watch.note();
  await wait(50);
  watch.stop();
  assert.strictEqual(quiet, 0);
}

async function testWatchStopsAfterMiss() {
  let quiet = 0;
  const watch = createHeartbeatWatch({
    onQuiet: () => {
      quiet += 1;
      watch.stop();
    },
    missMs: 60,
    confirmMs: 40,
    checkMs: 20,
  });
  watch.note();
  await wait(180);
  watch.stop();
  assert.strictEqual(quiet, 1);
}

async function testBeatDuringConfirmCancelsExit() {
  let quiet = 0;
  const watch = createHeartbeatWatch({
    onQuiet: () => { quiet += 1; },
    missMs: 50,
    confirmMs: 80,
    checkMs: 15,
  });
  watch.note();
  await wait(70);
  watch.note();
  await wait(30);
  watch.stop();
  assert.strictEqual(quiet, 0);
}

function openDb(dbPath) {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(dbPath, (err) => (err ? reject(err) : resolve(db)));
  });
}

function runSql(db, sql) {
  return new Promise((resolve, reject) => {
    db.run(sql, (err) => (err ? reject(err) : resolve()));
  });
}

async function testCloseReleasesFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cabinet-pm-lifetime-'));
  const dbPath = path.join(dir, 'cabinet_pm_tablet.db');
  const db = await openDb(dbPath);
  await runSql(db, 'PRAGMA journal_mode=WAL');
  await runSql(db, 'CREATE TABLE t (id INTEGER)');
  await runSql(db, 'INSERT INTO t VALUES (1)');
  await closeDatabase(db);
  fs.unlinkSync(dbPath);
  for (const extra of [`${dbPath}-wal`, `${dbPath}-shm`]) {
    if (fs.existsSync(extra)) fs.unlinkSync(extra);
  }
  fs.rmdirSync(dir);
}

(async () => {
  await testWatchStaysQuietWhileBeating();
  await testWatchStopsAfterMiss();
  await testBeatDuringConfirmCancelsExit();
  await testCloseReleasesFile();
  console.log('app-lifetime tests passed');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
