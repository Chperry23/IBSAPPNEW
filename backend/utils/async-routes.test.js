const assert = require('assert');
require('./async-routes');
const express = require('express');
const http = require('http');

const app = express();
const router = express.Router();
router.get('/boom', async () => {
  throw new Error('async failure');
});
router.get('/sync-boom', () => {
  throw new Error('sync failure');
});
router.get('/ok', async (req, res) => {
  res.json({ ok: true });
});
app.use('/api', router);
app.set('title', 'cabinet');
assert.strictEqual(app.get('title'), 'cabinet', 'app.get(setting) still reads settings');
app.use((err, req, res, next) => {
  res.status(500).json({ error: err.message });
});

const server = app.listen(0, async () => {
  const port = server.address().port;
  const fetchJson = (path) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path, timeout: 3000 }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
    }).on('error', reject).on('timeout', () => reject(new Error(`timeout on ${path}`)));
  });
  try {
    const boom = await fetchJson('/api/boom');
    assert.strictEqual(boom.status, 500);
    assert.strictEqual(boom.body.error, 'async failure');
    const syncBoom = await fetchJson('/api/sync-boom');
    assert.strictEqual(syncBoom.status, 500);
    const ok = await fetchJson('/api/ok');
    assert.strictEqual(ok.status, 200);
    console.log('async-routes tests passed');
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  } finally {
    server.close();
  }
});
