// HTTP API of the sync engine. Contract: /mnt/.../CONTRACT.md "Sync HTTP API" and docs/SYNC.md.
//
// Mounted by server-tablet.js:
//   setupEnhancedMergeSyncEndpoints(app, db, mongoConnectionString, { requireAuth, dataDir })
// Every /api/sync/* route requires a logged-in session (SYNC-16).
//
// Canonical routes:  GET /api/sync/status, POST /api/sync/full | /push | /pull
// Kept for older UIs: the same routes under /api/sync/enhanced-merge/*, and *-with-cleanup as aliases of the
// safe /full and /pull (orphan cleanup no longer exists: deletes travel as tombstones, SYNC-01).
const os = require('os');
const path = require('path');
const EnhancedMergeReplication = require('./enhanced-merge-replication');
const S = require('./sync-schema');

function defaultRequireAuth(req, res, next) {
  if (req.session && req.session.userId) return next();
  return res.status(401).json({ success: false, error: 'Authentication required' });
}

function setupEnhancedMergeSyncEndpoints(app, localDb, mongoConnectionString, options = {}) {
  const requireAuth = options.requireAuth || defaultRequireAuth;
  const dataDir = options.dataDir || (localDb && localDb.filename ? path.dirname(localDb.filename) : path.join(process.cwd(), 'data'));
  const engine = new EnhancedMergeReplication(localDb, mongoConnectionString, { dataDir, models: options.models });

  app.use('/api/sync', requireAuth);

  const busy = (res) => res.status(409).json({ success: false, error: 'sync_in_progress', message: 'A sync is already running on this tablet.' });
  const fail = (res, e) => {
    console.error('Sync endpoint error:', e);
    res.status(500).json({ success: false, error: 'sync_failed', message: e.message });
  };
  const total = (o) => Object.values(o || {}).reduce((a, b) => a + b, 0);

  const syncHandler = (mode) => async (req, res) => {
    if (engine.running) return busy(res);
    try {
      const r = await engine.sync(mode);
      if (r.busy) return busy(res);
      res.json({
        success: r.success,
        message: r.message,
        error: r.error,
        pushed: r.pushed,
        pulled: r.pulled,
        deleted: r.deleted,
        restored: r.restored,
        conflicts: r.conflicts,
        failed: r.failed,
        backupFile: r.backupFile,
        durationMs: r.durationMs,
        // shape read by the legacy frontend/public sync page
        data: { pulled: total(r.pulled), pushed: total(r.pushed), conflicts: r.conflicts.length, conflictsResolved: r.conflicts, errors: r.failed },
      });
    } catch (e) { fail(res, e); }
  };

  for (const prefix of ['/api/sync', '/api/sync/enhanced-merge']) {
    app.post(`${prefix}/full`, syncHandler('full'));
    app.post(`${prefix}/push`, syncHandler('push'));
    app.post(`${prefix}/pull`, syncHandler('pull'));
    app.post(`${prefix}/full-with-cleanup`, syncHandler('full'));
    app.post(`${prefix}/pull-with-cleanup`, syncHandler('pull'));

    app.get(`${prefix}/status`, async (req, res) => {
      try { res.json(await engine.status()); } catch (e) { fail(res, e); }
    });

    // "Push missing data": queue everything for a conditional push (never a blind overwrite).
    app.post(`${prefix}/reset-sync-state`, async (req, res) => {
      if (engine.running) return busy(res);
      try {
        const r = await engine.resetSyncState();
        if (r.busy) return busy(res);
        res.json(r);
      } catch (e) { fail(res, e); }
    });

    // Removed: it hid local changes from the push (silent data loss, SEC-02).
    app.post(`${prefix}/mark-all-synced`, (req, res) => res.status(410).json({
      success: false, error: 'removed', message: 'mark-all-synced was removed because it silently dropped unsynced work. Use Sync instead.',
    }));
  }

  app.get('/api/sync/conflicts', async (req, res) => {
    try { res.json({ success: true, conflicts: await engine.recentConflicts(req.query.limit) }); } catch (e) { fail(res, e); }
  });

  app.get('/api/sync/device/info', async (req, res) => {
    try {
      await engine.ready;
      res.json({
        success: true, deviceId: engine.deviceId, hostname: os.hostname(), platform: os.platform(), arch: os.arch(),
        syncTables: S.SYNCED_TABLES, conflictPolicy: 'last edit wins (UTC edit time, then rev, then device id)',
      });
    } catch (e) { fail(res, e); }
  });

  // Uses the shared connection without ever disconnecting it (SYNC-12).
  app.get('/api/sync/connection/test', async (req, res) => {
    try { res.json(await engine.testConnection()); } catch (e) { fail(res, e); }
  });

  app.get('/api/sync/unsynced/counts', async (req, res) => {
    try {
      const s = await engine.status();
      res.json({ success: true, data: { ...s.unsynced, total: s.totalUnsynced } });
    } catch (e) { fail(res, e); }
  });

  app.get('/api/sync/last-sync/times', async (req, res) => {
    try { res.json({ success: true, data: await engine.lastSyncTimes() }); } catch (e) { fail(res, e); }
  });

  // The schema is prepared at startup; these stay for the legacy sync page and for support.
  app.post('/api/sync/migration/run', async (req, res) => {
    if (engine.running) return busy(res);
    try {
      const report = await S.ensureSyncSchema(localDb);
      res.json({ success: true, message: 'Sync schema is up to date', report });
    } catch (e) { fail(res, e); }
  });

  app.get('/api/sync/migration/status', async (req, res) => {
    try {
      const problems = await S.checkSyncSchema(localDb);
      res.json({ success: true, ready: problems.length === 0, problems });
    } catch (e) { fail(res, e); }
  });

  return engine;
}

module.exports = setupEnhancedMergeSyncEndpoints;
module.exports.setupEnhancedMergeSyncEndpoints = setupEnhancedMergeSyncEndpoints;
