const assert = require('assert');
const {
  normalizeScheduledDate,
  daysUntil,
  opensOn,
  stillWaiting,
  statusForScheduledDate,
  lockedSessionMessage,
} = require('./session-schedule');

assert.strictEqual(normalizeScheduledDate('2026-12-15'), '2026-12-15');
assert.strictEqual(normalizeScheduledDate('2026-12-15T05:00:00.000Z'), '2026-12-15');
assert.strictEqual(normalizeScheduledDate('2026-02-30'), null);
assert.strictEqual(normalizeScheduledDate(''), null);
assert.strictEqual(normalizeScheduledDate(null), null);
assert.strictEqual(normalizeScheduledDate('next week'), null);

const today = '2026-11-24';
assert.strictEqual(daysUntil('2026-12-01', today), 7);
assert.strictEqual(daysUntil('2026-12-02', today), 8);
assert.strictEqual(daysUntil('2026-11-20', today), -4);
assert.strictEqual(daysUntil('2027-01-01', '2026-12-31'), 1);

assert.strictEqual(stillWaiting('2026-12-02', today), true);
assert.strictEqual(stillWaiting('2026-12-01', today), false);
assert.strictEqual(stillWaiting('2026-11-01', today), false);
assert.strictEqual(stillWaiting(null, today), false);

assert.strictEqual(statusForScheduledDate('2026-12-20', today), 'scheduled');
assert.strictEqual(statusForScheduledDate('2026-11-25', today), 'active');
assert.strictEqual(statusForScheduledDate(null, today), 'active');

assert.strictEqual(opensOn('2026-12-08'), '2026-12-01');
assert.strictEqual(opensOn('2027-01-03'), '2026-12-27');

assert.ok(lockedSessionMessage('scheduled').includes('Make active'));
assert.ok(lockedSessionMessage('completed').includes('completed'));
assert.strictEqual(lockedSessionMessage('active'), null);

async function testActivateDueScheduledSessions() {
  const sqlite3 = require('sqlite3');
  const { activateDueScheduledSessions } = require('./session-schedule');
  const raw = new sqlite3.Database(':memory:');
  const run = (sql, params = []) => new Promise((resolve, reject) => {
    raw.run(sql, params, function onRun(err) { return err ? reject(err) : resolve({ changes: this.changes }); });
  });
  const all = (sql, params = []) => new Promise((resolve, reject) => {
    raw.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });
  const db = { prepare: (sql) => ({ run: (p) => run(sql, p), all: (p) => all(sql, p) }) };

  await run(`CREATE TABLE sessions (id TEXT, status TEXT, scheduled_date TEXT, deleted INTEGER DEFAULT 0,
    synced INTEGER DEFAULT 1, updated_at TEXT)`);
  await run(`INSERT INTO sessions (id, status, scheduled_date) VALUES
    ('far', 'scheduled', '2026-12-20'),
    ('week', 'scheduled', '2026-12-01'),
    ('past', 'scheduled', '2026-11-01'),
    ('nodate', 'scheduled', NULL),
    ('done', 'completed', '2026-11-01')`);
  await run(`INSERT INTO sessions (id, status, scheduled_date, deleted) VALUES ('gone', 'scheduled', '2026-11-01', 1)`);

  const opened = await activateDueScheduledSessions(db, '2026-11-24');
  assert.strictEqual(opened, 3);
  const rows = await all('SELECT id, status, synced FROM sessions ORDER BY id');
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.strictEqual(byId.far.status, 'scheduled');
  assert.strictEqual(byId.week.status, 'active');
  assert.strictEqual(byId.week.synced, 0);
  assert.strictEqual(byId.past.status, 'active');
  assert.strictEqual(byId.nodate.status, 'active');
  assert.strictEqual(byId.done.status, 'completed');
  assert.strictEqual(byId.gone.status, 'scheduled');
  raw.close();
}

testActivateDueScheduledSessions()
  .then(() => console.log('session-schedule tests passed'))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
