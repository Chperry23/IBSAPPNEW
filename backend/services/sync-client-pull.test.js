const assert = require('assert');
const os = require('os');
const path = require('path');
const fs = require('fs');
const http = require('http');
const zlib = require('zlib');

const dbFile = path.join(os.tmpdir(), `cpm-pull-test-${process.pid}-${Date.now()}.db`);
process.env.DB_PATH = dbFile;

const changes = [
  { server_version: 101, table_name: 'customers', operation: 'upsert', uuid: 'cust-u1', payload: { id: 50, uuid: 'cust-u1', name: 'Pulled Customer', updated_at: '2026-11-20 10:00:00', deleted: 0 } },
  { server_version: 102, table_name: 'sessions', operation: 'upsert', uuid: 'sess-u1', payload: { id: 'sess-1', uuid: 'sess-u1', customer_id: 50, user_id: 1, session_name: 'Pulled PM', status: 'scheduled', scheduled_date: '2020-01-01', updated_at: '2026-11-20 10:00:00', deleted: 0 } },
  { server_version: 103, table_name: 'customers', operation: 'upsert', uuid: 'cust-u2', payload: { id: 51, uuid: 'cust-u2', name: 'Second', updated_at: '2026-11-20 10:00:00', deleted: 0 } },
];

const server = http.createServer((req, res) => {
  const send = (obj) => {
    const gz = zlib.gzipSync(Buffer.from(JSON.stringify(obj)));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(gz);
  };
  if (req.url.startsWith('/sync/changes')) {
    const since = Number(new URL(req.url, 'http://x').searchParams.get('since')) || 0;
    return send({ changes: since < 103 ? changes : [], hasMore: false, current: 103, registry_manifest: [] });
  }
  if (req.url.startsWith('/sync/ack')) return send({ success: true });
  if (req.url.startsWith('/health')) return send({ status: 'ok', server_version: 103 });
  res.writeHead(404);
  res.end('{}');
});

server.listen(0, async () => {
  process.env.SYNC_API_URL = `http://127.0.0.1:${server.address().port}`;
  try {
    const quiet = console.log;
    console.log = () => {};
    const { initializeDatabase } = require('../config/init-db');
    const db = require('../config/database');
    await initializeDatabase();
    const SyncClient = require('./sync-client');
    const client = new SyncClient(db, null);
    console.log = quiet;
    const result = await client.pull();
    if (process.env.DEBUG_TEST) console.log('pull result', result);

    assert.ok(result.success !== false, `pull failed: ${result.error}`);
    const custs = await db.prepare(`SELECT name, synced FROM customers WHERE uuid IN ('cust-u1','cust-u2') ORDER BY name`).all([]);
    assert.deepStrictEqual(custs.map((c) => c.name), ['Pulled Customer', 'Second']);
    assert.ok(custs.every((c) => Number(c.synced) === 1));
    const sess = await db.prepare(`SELECT id, status FROM sessions WHERE uuid = 'sess-u1'`).get([]);
    assert.strictEqual(sess.id, 'sess-1', 'text-id row keeps the cloud id');
    assert.strictEqual(sess.status, 'active', 'downloaded scheduled session past its date opens');
    // The connection is not left inside an open transaction.
    await db.prepare('BEGIN').run();
    await db.prepare('COMMIT').run();
    console.log('sync-client pull tests passed');
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  } finally {
    server.close();
    setTimeout(() => { try { fs.unlinkSync(dbFile); } catch (_) {} process.exit(process.exitCode || 0); }, 200);
  }
});
