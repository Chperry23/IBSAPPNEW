require('./utils/async-routes');
const express = require('express');
const session = require('express-session');
const bodyParser = require('body-parser');
const path = require('path');
const fs = require('fs');

const db = require('./config/database');
const { initializeDatabase } = require('./config/init-db');
const requireAuth = require('./middleware/auth');
const authRoutes = require('./routes/auth');
const customerRoutes = require('./routes/customers');
const sessionRoutes = require('./routes/sessions');
const cabinetRoutes = require('./routes/cabinets');
const nodeRoutes = require('./routes/nodes');
const nodeMaintenanceRoutes = require('./routes/nodeMaintenance');
const diagnosticsRoutes = require('./routes/diagnostics');
const pmNotesRoutes = require('./routes/pmNotes');
const iiDocumentsRoutes = require('./routes/iiDocuments');
const systemRegistryRoutes = require('./routes/systemRegistry');
const systemRegistrySyncRoutes = require('./routes/systemRegistrySync');
const customerImportBundleRoutes = require('./routes/customerImportBundle');
const locationRoutes = require('./routes/locations');
const sharepointRoutes = require('./routes/sharepoint');
const customErrorTypesRoutes = require('./routes/customErrorTypes');
const searchRoutes = require('./routes/search');
const dellDispatchesRoutes = require('./routes/dellDispatches');
const { isLoopbackRequest } = require('./utils/app-lifetime');
const { getSessionStatus, lockedSessionMessage } = require('./utils/session-schedule');

const PORT = process.env.PORT || 3000;

/**
 * Login cookies are signed with a random key made once per tablet and kept
 * next to its database, instead of one key built into every copy of the app.
 */
function sessionSecret(appRoot) {
  if (process.env.CABINET_PM_SESSION_SECRET) return process.env.CABINET_PM_SESSION_SECRET;
  const dir = process.env.DB_PATH ? path.dirname(process.env.DB_PATH) : path.join(appRoot, 'data');
  const file = path.join(dir, 'session-secret');
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing.length >= 32) return existing;
  } catch (_) { /* first start */ }
  const secret = require('crypto').randomBytes(32).toString('hex');
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, secret, { mode: 0o600 });
  } catch (err) {
    console.warn('Could not save the session key; logins reset when the app restarts:', err.message);
  }
  return secret;
}

const SCHEDULED_LOCKED_SECTIONS = new Set([
  'node-maintenance',
  'diagnostics',
  'pm-notes',
  'locations',
  'custom-node',
  'session-node',
  'complete',
]);

/** Work on a scheduled PM waits until it opens (7 days out) or someone taps Make active. */
async function blockScheduledSessionWrites(req, res, next) {
  if (req.method === 'GET' || !SCHEDULED_LOCKED_SECTIONS.has(req.params.section)) return next();
  try {
    const status = await getSessionStatus(db, req.params.sessionId);
    if (status === 'scheduled') {
      return res.status(403).json({ success: false, error: lockedSessionMessage('scheduled') });
    }
  } catch (_) {}
  return next();
}

/**
 * Create Express app (shared by backend and tablet entry).
 * @param {Object} options
 * @param {string} [options.staticPath] - Directory for express.static (default: appRoot/frontend/public)
 * @param {string} [options.catchAllPath] - Path to index.html for SPA catch-all (e.g. React build). If set, /dashboard and /sync are omitted (React handles them).
 * @param {string} [options.appRoot] - App root for resolving paths (default: backend parent dir)
 */
function createApp(options = {}) {
  const isPackaged = typeof process.pkg !== 'undefined';
  const appRoot = options.appRoot != null
    ? options.appRoot
    : (isPackaged ? path.dirname(process.execPath) : path.resolve(__dirname, '..'));
  const staticPath = options.staticPath || path.join(appRoot, 'frontend', 'public');
  const catchAllPath = options.catchAllPath || null;

  const app = express();

  app.use(bodyParser.json({ limit: '50mb' }));
  app.use(bodyParser.urlencoded({ extended: true, limit: '50mb' }));

  app.use(session({
    secret: options.sessionSecret || sessionSecret(appRoot),
    resave: false,
    saveUninitialized: false,
    cookie: { secure: false, httpOnly: true, sameSite: 'lax', maxAge: 24 * 60 * 60 * 1000 },
  }));

  // Build version endpoint — serves build-info.json (no auth required)
  app.get('/api/version', (req, res) => {
    const infoPath = path.join(appRoot, 'build-info.json');
    try {
      if (fs.existsSync(infoPath)) {
        const info = JSON.parse(fs.readFileSync(infoPath, 'utf8'));
        return res.json(info);
      }
    } catch (e) { /* fall through */ }
    // Fallback when no build-info.json exists (dev mode)
    const pkg = JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8'));
    res.json({ version: pkg.version, buildId: 'dev', buildDate: null, git: null });
  });

  // Tablet window lifetime. Logout does not stop the process; Quit and
  // closing the app window do. Dev servers leave allowAppExit unset.
  app.locals.allowAppExit = options.allowAppExit === true;

  app.get('/api/app/lifetime', (req, res) => {
    res.json({ app: 'cabinet-pm', exitOnClose: !!app.locals.allowAppExit });
  });

  app.post('/api/app/show', (req, res) => {
    if (!isLoopbackRequest(req)) return res.status(403).json({ ok: false });
    if (typeof app.locals.showAppWindow !== 'function') {
      return res.status(404).json({ ok: false });
    }
    Promise.resolve(app.locals.showAppWindow())
      .then((shown) => res.json({ ok: !!shown }))
      .catch((err) => res.status(500).json({ ok: false, error: err.message }));
  });

  app.post('/api/app/heartbeat', (req, res) => {
    if (!isLoopbackRequest(req)) return res.status(403).json({ ok: false });
    if (typeof app.locals.noteHeartbeat === 'function') app.locals.noteHeartbeat();
    res.json({ ok: true });
  });

  app.post('/api/app/quit', (req, res) => {
    if (!isLoopbackRequest(req)) return res.status(403).json({ ok: false });
    if (!app.locals.allowAppExit || typeof app.locals.requestAppExit !== 'function') {
      return res.status(404).json({ ok: false, error: 'Quit is available in the tablet app' });
    }
    res.json({ ok: true });
    res.on('finish', () => {
      setTimeout(() => {
        try { app.locals.requestAppExit('quit'); } catch (_) {}
      }, 200);
    });
  });

  app.use(express.static(staticPath));
  if (staticPath !== path.join(appRoot, 'frontend', 'public')) {
    app.use('/assets', express.static(path.join(staticPath, 'assets')));
  } else {
    app.use('/assets', express.static(path.join(staticPath, 'assets')));
  }

  app.use('/', authRoutes);
  app.use('/api/sessions/:sessionId/:section', blockScheduledSessionWrites);
  app.use('/api/customers', customerImportBundleRoutes);
  app.use('/api/customers', customerRoutes);
  app.use('/api/sessions', sessionRoutes);
  app.use('/api/cabinets', cabinetRoutes);
  app.use('/', nodeRoutes);
  app.use('/api/sessions', nodeMaintenanceRoutes);
  app.use('/api/customers', nodeMaintenanceRoutes);
  app.use('/api/sessions', diagnosticsRoutes);
  app.use('/api/sessions', pmNotesRoutes);
  app.use('/api/analytics', require('./routes/analytics'));
  app.use('/', iiDocumentsRoutes);
  app.use('/', systemRegistryRoutes);
  app.use('/api/customers', systemRegistrySyncRoutes);
  app.use('/api', locationRoutes);
  app.use('/api/custom-error-types', customErrorTypesRoutes);
  app.use('/api', searchRoutes);
  app.use('/', dellDispatchesRoutes);
  app.use('/', require('./routes/updates'));
  app.use('/', sharepointRoutes);

  if (!catchAllPath) {
    // React SPA — all non-API page routes serve index.html and let the
    // client-side router handle navigation.
    app.get('/dashboard', requireAuth, (req, res) => {
      res.sendFile(path.join(staticPath, 'index.html'));
    });
    app.get('/sync', requireAuth, (req, res) => {
      res.sendFile(path.join(staticPath, 'index.html'));
    });
  }

  app.get('/api/dashboard/stats', requireAuth, async (req, res) => {
    try {
      const stats = await db.prepare(`
        SELECT 
          (SELECT COUNT(*) FROM customers) as total_customers,
          (SELECT COUNT(*) FROM sessions WHERE COALESCE(status, 'active') != 'scheduled' AND (deleted IS NULL OR deleted = 0)) as total_sessions,
          (SELECT COUNT(*) FROM sessions WHERE status = 'completed' AND (deleted IS NULL OR deleted = 0)) as completed_sessions,
          (SELECT COUNT(*) FROM sessions WHERE status = 'scheduled' AND (deleted IS NULL OR deleted = 0)) as scheduled_sessions,
          (SELECT COUNT(*) FROM cabinets WHERE (deleted IS NULL OR deleted = 0)) as total_cabinets
      `).get();
      res.json(stats);
    } catch (error) {
      console.error('Get dashboard stats error:', error);
      res.status(500).json({ error: 'Database error' });
    }
  });

  app.use((err, req, res, next) => {
    console.error(`❌ Request failed: ${req.method} ${req.originalUrl}\n`, err && err.stack ? err.stack : err);
    if (res.headersSent) return next(err);
    res.status(500).json({ error: 'Something went wrong. The app is still running; try again.' });
  });

  if (catchAllPath) {
    app.get('*', (req, res) => {
      res.sendFile(catchAllPath, (err) => {
        if (err) res.status(500).send('Error loading page');
      });
    });
  }

  return { app, db };
}

// Run when this file is executed directly (e.g. node backend/server.js)
if (require.main === module) {
  process.on('uncaughtException', (error) => {
    console.error('❌ UNCAUGHT EXCEPTION:', error);
    try {
      fs.writeFileSync('error.log', `${new Date().toISOString()} - UNCAUGHT EXCEPTION: ${error.message}\n${error.stack}\n`, { flag: 'a' });
    } catch (e) {}
  });
  process.on('unhandledRejection', (reason, promise) => {
    console.error('❌ UNHANDLED REJECTION at:', promise, 'reason:', reason);
    try {
      fs.writeFileSync('error.log', `${new Date().toISOString()} - UNHANDLED REJECTION: ${reason}\n`, { flag: 'a' });
    } catch (e) {}
  });

  console.log('🚀 Starting Cabinet PM Server...');
  const isPackaged = typeof process.pkg !== 'undefined';
  const appRoot = isPackaged ? path.dirname(process.execPath) : path.resolve(__dirname, '..');
  const { app } = createApp({ appRoot });

  initializeDatabase()
    .then(() => {
      const server = app.listen(PORT, () => {
        console.log(`✅ Server running on port ${PORT}`);
        console.log('🔑 Default login: admin / cabinet123');
        if (isPackaged) {
          const { exec } = require('child_process');
          exec(`start http://localhost:${PORT}`, () => {});
        }
      });
      server.requestTimeout = 20 * 60 * 1000;
      server.headersTimeout = 21 * 60 * 1000;
    })
    .catch((err) => {
      console.error('❌ Failed to initialize database:', err);
      process.exit(1);
    });
}

module.exports = { createApp, db, initializeDatabase };
