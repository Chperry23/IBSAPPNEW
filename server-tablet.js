/**
 * Tablet entry: uses backend (routes, db, init) with tablet paths and React build.
 * Set DB_PATH before requiring backend so config/database.js uses tablet DB path.
 */
const path = require('path');
const fs = require('fs');
const os = require('os');

const isPackaged = typeof process.pkg !== 'undefined';
const appBasePath = isPackaged ? path.dirname(process.execPath) : __dirname;

// ─────────────────────────────────────────────────────────────────────────────
// CRASH REPORT — written SYNCHRONOUSLY so it survives an instant crash.
// The file lives right next to the exe so it's impossible to miss.
// ─────────────────────────────────────────────────────────────────────────────
const crashReportPath = path.join(appBasePath, 'STARTUP-CRASH-REPORT.txt');
const now = new Date();

function stamp(step, detail) {
    const line = `[${new Date().toISOString()}] ${step}${detail ? ': ' + detail : ''}\n`;
    try { fs.appendFileSync(crashReportPath, line); } catch (_) {}
}

function writeCrashHeader() {
    const header = [
        '='.repeat(70),
        '  CABINET PM — STARTUP CRASH REPORT',
        `  Generated: ${now.toLocaleString()}`,
        '='.repeat(70),
        '',
        `  EXE location  : ${process.execPath}`,
        `  Working dir   : ${process.cwd()}`,
        `  App base path : ${appBasePath}`,
        `  Packaged      : ${isPackaged}`,
        `  Node version  : ${process.version}`,
        `  NAPI version  : ${process.versions.napi}`,
        `  Platform      : ${process.platform} ${process.arch}`,
        `  OS            : ${os.type()} ${os.release()}`,
        `  Free RAM      : ${Math.round(os.freemem() / 1024 / 1024)} MB`,
        '',
        'STARTUP LOG:',
        '-'.repeat(70),
        '',
    ].join('\n');
    try { fs.writeFileSync(crashReportPath, header); } catch (_) {}
}

writeCrashHeader();
stamp('STEP 0', 'Crash report initialised — if the app crashes you will see the last step below');

// ─────────────────────────────────────────────────────────────────────────────
// Timestamped log file (rolled per run)
// ─────────────────────────────────────────────────────────────────────────────
const logsDir = path.join(appBasePath, 'logs');
try { if (!fs.existsSync(logsDir)) fs.mkdirSync(logsDir, { recursive: true }); } catch (_) {}

const logFileName = `cabinet-pm-${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}_${String(now.getHours()).padStart(2,'0')}-${String(now.getMinutes()).padStart(2,'0')}-${String(now.getSeconds()).padStart(2,'0')}.log`;
const logFilePath  = path.join(logsDir, logFileName);
const latestLogPath = path.join(logsDir, 'latest.log');

// During startup every line is written synchronously so an instant crash still
// leaves a trail. Once the server is listening, lines are batched and written in
// the background; a sync and a PDF can log thousands of lines and synchronous
// writes stall the app. Errors and warnings still go to the crash report.
let bufferLogWrites = false;
let pendingLogLines = [];
let logFlushTimer = null;

function flushLogBuffer(sync = false) {
    if (logFlushTimer) { clearTimeout(logFlushTimer); logFlushTimer = null; }
    if (!pendingLogLines.length) return;
    const chunk = pendingLogLines.join('');
    pendingLogLines = [];
    if (sync) {
        try { fs.appendFileSync(logFilePath, chunk); } catch (_) {}
        return;
    }
    fs.appendFile(logFilePath, chunk, () => {});
}

function writeToLog(level, args) {
    try {
        const msg = args.map(a => {
            if (a instanceof Error) return `${a.message}\n${a.stack}`;
            if (a && typeof a === 'object') { try { return JSON.stringify(a, null, 2); } catch (_) { return String(a); } }
            return String(a);
        }).join(' ');
        const line = `[${new Date().toISOString()}] [${level}] ${msg}\n`;
        if (!bufferLogWrites) {
            fs.appendFileSync(logFilePath, line);
            fs.appendFileSync(crashReportPath, line);
            return;
        }
        pendingLogLines.push(line);
        if (level !== 'LOG') fs.appendFile(crashReportPath, line, () => {});
        if (pendingLogLines.length > 500) flushLogBuffer();
        else if (!logFlushTimer) logFlushTimer = setTimeout(() => flushLogBuffer(), 500);
    } catch (_) {}
}

process.on('exit', () => flushLogBuffer(true));

const origLog   = console.log.bind(console);
const origError = console.error.bind(console);
const origWarn  = console.warn.bind(console);

console.log   = (...a) => { origLog(...a);   writeToLog('LOG',   a); };
console.error = (...a) => { origError(...a); writeToLog('ERROR', a); };
console.warn  = (...a) => { origWarn(...a);  writeToLog('WARN',  a); };

// ─────────────────────────────────────────────────────────────────────────────
// Unhandled error hooks — write to crash report before exiting
// ─────────────────────────────────────────────────────────────────────────────
function fatal(label, err) {
    flushLogBuffer(true);
    bufferLogWrites = false;
    const msg = err instanceof Error ? `${err.message}\n${err.stack}` : String(err);
    console.error(`\n${'!'.repeat(70)}`);
    console.error(`FATAL — ${label}`);
    console.error(msg);
    console.error('!'.repeat(70));
    stamp(`FATAL — ${label}`, msg);
    stamp('CRASH REPORT COMPLETE', `See also: ${logFilePath}`);
    try { fs.copyFileSync(logFilePath, latestLogPath); } catch (_) {}

    // Also try writing to Desktop so it's dead easy to find
    try {
        const desktop = path.join(os.homedir(), 'Desktop', 'CabinetPM-CRASH.txt');
        fs.copyFileSync(crashReportPath, desktop);
    } catch (_) {}

    if (isPackaged && process.platform === 'win32') {
        try {
            const { spawn } = require('child_process');
            const text = 'Cabinet PM could not start. Details are in STARTUP-CRASH-REPORT.txt next to the program.';
            spawn('powershell.exe', [
                '-NoProfile',
                '-WindowStyle', 'Hidden',
                '-Command',
                `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.MessageBox]::Show('${text}','Cabinet PM')`,
            ], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
        } catch (_) {}
    }
    process.exit(1);
}

// Before the server is listening, an error means the app cannot start.
// After that, one failed request or background task must not close the app
// and lose the technician's place; log it and keep running.
let serverReady = false;
const recentRuntimeErrors = [];
function runtimeError(label, err) {
    if (!serverReady) return fatal(label, err);
    const msg = err instanceof Error ? `${err.message}\n${err.stack}` : String(err);
    console.error(`${label} (app kept running): ${msg}`);
    stamp(`RUNTIME ERROR — ${label}`, msg.split('\n')[0]);
    const now = Date.now();
    recentRuntimeErrors.push(now);
    while (recentRuntimeErrors.length && now - recentRuntimeErrors[0] > 60000) recentRuntimeErrors.shift();
    if (recentRuntimeErrors.length > 25) {
        fatal(`${label} (more than 25 errors in one minute)`, err);
    }
}

process.on('uncaughtException',  (err)    => runtimeError('Uncaught exception',     err));
process.on('unhandledRejection', (reason) => runtimeError('Unhandled promise rejection', reason));

const { raiseProcessPriority } = require('./backend/utils/app-priority');
const raised = raiseProcessPriority();
if (raised.ok) {
  stamp('STEP 0b', 'Process priority set to High');
  console.log('  Process priority: High');
} else {
  stamp('STEP 0b', `Process priority unchanged — ${raised.reason}`);
  console.warn(`  Process priority unchanged: ${raised.reason}`);
}

// ─────────────────────────────────────────────────────────────────────────────
// STEP 1 — Environment diagnostics
// ─────────────────────────────────────────────────────────────────────────────
stamp('STEP 1', 'Running environment diagnostics');

const { loadCabinetPmEnv } = require('./backend/utils/cabinet-pm-env');
const cabinetEnv = loadCabinetPmEnv(appBasePath);
if (cabinetEnv.loaded.length) {
  stamp(
    'STEP 1',
    `cabinet-pm.env loaded (${cabinetEnv.loaded.length} file(s)); update URL ${process.env.CABINET_PM_UPDATE_URL ? 'set' : 'not set'}`
  );
}

function preferHttpUpdateFeed() {
  if (process.env.SYNC_USE_LEGACY === '1') return;
  const sync = String(process.env.SYNC_API_URL || 'http://172.16.10.124:3090').replace(/\/$/, '');
  const update = String(process.env.CABINET_PM_UPDATE_URL || '').trim();
  const httpFeed = `${sync}/tablet-updates`;
  if (!update || update.startsWith('\\\\') || update.startsWith('//')) {
    process.env.CABINET_PM_UPDATE_URL = httpFeed;
  }
  if (!process.env.SYNC_API_URL) {
    process.env.SYNC_API_URL = sync;
  }
}

if (process.env.SYNC_USE_LEGACY !== '1' && !process.env.SYNC_API_URL) {
  process.env.SYNC_API_URL = 'http://172.16.10.124:3090';
}
preferHttpUpdateFeed();

// Packaged: DB under %APPDATA%\CabinetPM (survives installer upgrades).
// Dev: ./data. Legacy <exeDir>/data is migrated once if AppData is empty.
const { prepareTabletDatabase } = require('./backend/utils/tablet-paths');
const tabletDb = prepareTabletDatabase();
const dataDir = tabletDb.userDataDir;
const dbPath = tabletDb.dbPath;
const reactBuildPath = path.join(appBasePath, 'frontend-react', 'dist');

console.log('='.repeat(60));
console.log('  ECI Cabinet PM — Starting Up');
console.log('='.repeat(60));
console.log(`  Packaged      : ${isPackaged}`);
console.log(`  Node version  : ${process.version}  (NAPI ${process.versions.napi})`);
console.log(`  Exe location  : ${process.execPath}`);
console.log(`  Base path     : ${appBasePath}`);
console.log(`  User data     : ${dataDir}`);
console.log(`  DB path       : ${dbPath}`);
if (tabletDb.migration?.migrated) {
  console.log(`  DB migrated   : from ${tabletDb.migration.from}`);
}
console.log(`  React build   : ${reactBuildPath}`);
console.log(`  Crash report  : ${crashReportPath}`);
console.log(`  Log file      : ${logFilePath}`);
console.log('');
stamp('STEP 1', `DB path ${dbPath}${tabletDb.migration?.migrated ? ' (migrated from legacy data/)' : ''}`);

// ─────────────────────────────────────────────────────────────────────────────
// STEP 2 — Check required folders / files
// ─────────────────────────────────────────────────────────────────────────────
stamp('STEP 2', 'Checking required files and folders');
console.log('Checking required files...');

const checks = [
    { label: 'data/ directory',           path: dataDir,                             required: false },
    { label: 'frontend-react/dist/',      path: reactBuildPath,                      required: true  },
    { label: 'frontend index.html',       path: path.join(reactBuildPath, 'index.html'), required: true },
    { label: 'backend/ directory',        path: path.join(appBasePath, 'backend'),   required: true  },
    { label: 'backend/server.js',         path: path.join(appBasePath, 'backend', 'server.js'), required: true },
    { label: 'node_modules/sqlite3/',     path: path.join(appBasePath, 'node_modules', 'sqlite3'), required: true },
];

let anyMissing = false;
for (const c of checks) {
    const exists = fs.existsSync(c.path);
    const status = exists ? '✅ FOUND  ' : (c.required ? '❌ MISSING' : '-- absent ');
    console.log(`  ${status} — ${c.label}`);
    console.log(`            ${c.path}`);
    if (!exists && c.required) {
        anyMissing = true;
        stamp(`MISSING REQUIRED FILE`, `${c.label} — ${c.path}`);
    }
}

// Scan for the actual sqlite3 native binding (don't assume the folder name)
const sqlite3BindingDir = path.join(appBasePath, 'node_modules', 'sqlite3', 'lib', 'binding');
console.log('');
console.log('Scanning sqlite3 native bindings...');
if (fs.existsSync(sqlite3BindingDir)) {
    const bindingFolders = fs.readdirSync(sqlite3BindingDir);
    if (bindingFolders.length === 0) {
        console.error('  ❌ sqlite3/lib/binding/ is EMPTY — native module missing!');
        stamp('sqlite3 binding', 'EMPTY — no .node file found');
        anyMissing = true;
    } else {
        bindingFolders.forEach(folder => {
            const nodeFile = path.join(sqlite3BindingDir, folder, 'node_sqlite3.node');
            const exists = fs.existsSync(nodeFile);
            console.log(`  ${exists ? '✅' : '❌'} ${folder}/node_sqlite3.node`);
            stamp('sqlite3 binding found', `${folder} — ${exists ? 'OK' : 'MISSING .node FILE'}`);
        });
    }
} else {
    console.error('  ❌ sqlite3/lib/binding/ directory does NOT exist');
    stamp('sqlite3 binding dir', 'MISSING');
    anyMissing = true;
}
console.log('');

if (anyMissing) {
    fatal('Missing required files — see list above', new Error(
        'One or more required files are missing.\n' +
        'Make sure you extracted the FULL ZIP file and all folders are present.\n' +
        `Check: ${crashReportPath}`
    ));
}

// ─────────────────────────────────────────────────────────────────────────────
// STEP 3 — Create data directory if needed
// ─────────────────────────────────────────────────────────────────────────────
stamp('STEP 3', 'Creating data directory');
try {
    if (!fs.existsSync(dataDir)) {
        fs.mkdirSync(dataDir, { recursive: true });
        console.log('Created data directory:', dataDir);
    }
} catch (err) {
    fatal('Cannot create data directory', err);
}

process.env.DB_PATH = dbPath;

// ─────────────────────────────────────────────────────────────────────────────
// STEP 4 — Load backend modules
// ─────────────────────────────────────────────────────────────────────────────
stamp('STEP 4', 'Loading backend/server.js');
console.log('Loading backend modules...');

let createApp, db, initializeDatabase;
try {
    const server = require('./backend/server');
    createApp        = server.createApp;
    db               = server.db;
    initializeDatabase = server.initializeDatabase;
    console.log('  ✅ backend/server.js loaded');
    stamp('STEP 4', 'backend/server.js loaded OK');
} catch (err) {
    fatal('Failed to load backend/server.js', err);
}

// ─────────────────────────────────────────────────────────────────────────────
// STEP 5 — Load sync module (optional)
// ─────────────────────────────────────────────────────────────────────────────
stamp('STEP 5', 'Loading sync module');
let setupEnhancedMergeSyncEndpoints;
try {
    setupEnhancedMergeSyncEndpoints = require('./backend/services/enhanced-merge-sync-endpoints');
    console.log('  ✅ Sync module loaded');
    stamp('STEP 5', 'Sync module loaded OK');
} catch (err) {
    console.warn('  ⚠️  Sync module not available:', err.message);
    stamp('STEP 5', `Sync module skipped — ${err.message}`);
    setupEnhancedMergeSyncEndpoints = null;
}

// ─────────────────────────────────────────────────────────────────────────────
// STEP 6 — Create Express app
// ─────────────────────────────────────────────────────────────────────────────
stamp('STEP 6', 'Creating Express app');
let app;
try {
    ({ app } = createApp({
        appRoot:      appBasePath,
        staticPath:   reactBuildPath,
        catchAllPath: null,
        allowAppExit: true,
    }));
    console.log('  ✅ Express app created');
    stamp('STEP 6', 'Express app created OK');
} catch (err) {
    fatal('Failed to create Express app', err);
}

// ─────────────────────────────────────────────────────────────────────────────
// STEP 7 — Initialise SQLite database
// ─────────────────────────────────────────────────────────────────────────────
stamp('STEP 7', 'Initialising SQLite database');
console.log('Initialising database...');

const PORT = process.env.PORT || 3000;

const appProfileDir = path.join(dataDir, 'app-browser');
let bindAttempts = 0;

async function takeOverFromOtherInstance() {
    if (!isPackaged || process.platform !== 'win32') return { yield: false, portFree: true };
    const { replaceOtherCabinetPm } = require('./backend/utils/replace-running-app');
    const result = await replaceOtherCabinetPm({
        port: PORT,
        profileDir: appProfileDir,
        log: (line) => console.log(line),
    });
    if (result.yield) {
        console.log('A newer Cabinet PM is opening. This one is stepping aside.');
        stamp('ALREADY RUNNING', 'Newer instance is opening');
        process.exit(0);
    }
    if (result.replaced) {
        stamp('REPLACE', result.portFree
            ? 'Closed the other Cabinet PM'
            : 'The other Cabinet PM did not release the port');
    }
    return result;
}

async function alreadyRunning(port) {
    const text = `Cabinet PM could not take the port ${port}. Close the other program using that port, then open Cabinet PM again.`;
    console.log(text);
    stamp('ALREADY RUNNING', text);
    if (isPackaged && process.platform === 'win32') {
        try {
            const { spawn } = require('child_process');
            const { systemExe } = require('./backend/utils/replace-running-app');
            const safe = text.replace(/'/g, "''");
            spawn(systemExe('powershell.exe'), [
                '-NoProfile',
                '-WindowStyle', 'Hidden',
                '-Command',
                `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.MessageBox]::Show('${safe}','Cabinet PM')`,
            ], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
        } catch (_) {}
    }
    process.exit(0);
}

function armAppLifetime(server) {
    const {
        createHeartbeatWatch,
        shutdownServer,
        shouldQuitWhenHeartbeatStops,
    } = require('./backend/utils/app-lifetime');
    const { launchAppWindow, stopAppBrowser, focusAppWindow, appWindowIsOpen } = require('./backend/utils/app-window');

    let shuttingDown = false;
    let browserHandle = null;
    const profileDir = appProfileDir;
    const appUrl = `http://localhost:${PORT}`;
    const watch = createHeartbeatWatch({
        onQuiet: () => {
            appWindowIsOpen().then((open) => {
                if (!shouldQuitWhenHeartbeatStops(open)) {
                    watch.note();
                    return;
                }
                requestAppExit('window closed');
            }).catch(() => {
                watch.note();
            });
        },
    });
    app.locals.noteHeartbeat = () => watch.note();

    function attachBrowser(launched) {
        browserHandle = launched;
        const started = Date.now();
        launched.child.on('exit', () => {
            const livedMs = Date.now() - started;
            if (livedMs < 2000) {
                if (!watch.sawHeartbeat()) {
                    const orphan = setTimeout(() => {
                        if (!watch.sawHeartbeat()) requestAppExit('browser never opened');
                    }, 3 * 60 * 1000);
                    if (typeof orphan.unref === 'function') orphan.unref();
                }
                return;
            }
            if (browserHandle && browserHandle.child !== launched.child) return;
            appWindowIsOpen().then((open) => {
                if (!shouldQuitWhenHeartbeatStops(open)) return;
                requestAppExit('window closed');
            }).catch(() => {});
        });
        launched.child.on('error', (err) => {
            console.warn('  App window error:', err.message);
        });
    }

    app.locals.showAppWindow = async function showAppWindow() {
        if (await focusAppWindow(profileDir)) return true;
        const launched = await launchAppWindow({ url: appUrl, profileDir });
        attachBrowser(launched);
        console.log('  Opened Cabinet PM window again');
        return true;
    };

    let exitAfterSyncTimer = null;
    function requestAppExit(reason) {
        if (shuttingDown) return;
        const syncRunning = typeof app.locals.isSyncRunning === 'function' && app.locals.isSyncRunning();
        if (reason === 'window closed' && syncRunning) {
            if (exitAfterSyncTimer) return;
            console.log('  Window closed during a sync. Finishing the sync, then stopping.');
            exitAfterSyncTimer = setInterval(() => {
                if (app.locals.isSyncRunning()) return;
                clearInterval(exitAfterSyncTimer);
                exitAfterSyncTimer = null;
                appWindowIsOpen().then((open) => {
                    if (!shouldQuitWhenHeartbeatStops(open)) return;
                    requestAppExit('window closed after sync');
                }).catch(() => {});
            }, 2000);
            return;
        }
        shuttingDown = true;
        watch.stop();
        (async () => {
            try {
                if (browserHandle) await stopAppBrowser(browserHandle);
            } catch (err) {
                console.warn('Could not close the Cabinet PM window:', err.message);
            }
            try {
                await shutdownServer({ server, db, reason });
            } catch (err) {
                console.error('Shutdown error:', err.message);
            }
            process.exit(0);
        })();
    }
    app.locals.requestAppExit = requestAppExit;

    const openWindow = process.env.CABINET_PM_NO_BROWSER !== '1'
        && (isPackaged || process.env.CABINET_PM_EXIT_ON_CLOSE === '1');
    if (!openWindow) {
        return;
    }

    launchAppWindow({ url: appUrl, profileDir })
        .then((launched) => {
            attachBrowser(launched);
            console.log(`  Opened Cabinet PM window (${launched.browserPath})`);
        })
        .catch((err) => {
            console.warn('  Could not open an app window, using the default browser:', err.message);
            const { exec } = require('child_process');
            exec(`start http://localhost:${PORT}`, () => {});
        });
}

takeOverFromOtherInstance()
    .then(() => initializeDatabase())
    .then(() => {
        stamp('STEP 7', 'Database initialised OK');
        console.log('  ✅ Database ready');
        const { activateDueScheduledSessions } = require('./backend/utils/session-schedule');
        activateDueScheduledSessions(db)
            .then((opened) => {
                if (opened) console.log(`  Opened ${opened} scheduled PM session(s) that are now within a week`);
            })
            .catch((err) => console.warn('  Could not open scheduled sessions:', err.message));

        // ─────────────────────────────────────────────────────────────────────
        // STEP 8 — Register sync endpoints
        // ─────────────────────────────────────────────────────────────────────
        stamp('STEP 8', 'Registering sync endpoints');
        // Tablets default to HTTP sync API on master :3090; set SYNC_USE_LEGACY=1 for direct Mongo only
        if (process.env.SYNC_USE_LEGACY !== '1' && !process.env.SYNC_API_URL) {
            process.env.SYNC_API_URL = 'http://172.16.10.124:3090';
        }
        preferHttpUpdateFeed();
        const { getDefaultMongoUri } = require('./backend/utils/mongo-uri');
        const mongoUri = getDefaultMongoUri();
        if (setupEnhancedMergeSyncEndpoints) {
            try {
                setupEnhancedMergeSyncEndpoints(app, db, mongoUri);
                console.log('  ✅ Sync endpoints registered');
                stamp('STEP 8', 'Sync endpoints registered OK');
            } catch (err) {
                console.warn('  ⚠️  Sync endpoints skipped:', err.message);
                stamp('STEP 8', `Sync endpoints skipped — ${err.message}`);
            }
        }

        // Catch-all → serve React (never swallow API/auth endpoints)
        app.get('*', (req, res) => {
            const p = req.path || '';
            if (p.startsWith('/api') || p === '/login' || p === '/logout' || p === '/register') {
                return res.status(404).json({ error: 'Not found' });
            }
            res.sendFile(path.join(reactBuildPath, 'index.html'), (err) => {
                if (err) res.status(500).send('Error loading page');
            });
        });

        // ─────────────────────────────────────────────────────────────────────
        // STEP 9 — Start HTTP server
        // ─────────────────────────────────────────────────────────────────────
        function bindServer() {
            bindAttempts += 1;
            stamp('STEP 9', `Starting HTTP server on port ${PORT}`);
            // The app window runs on this machine; other devices on the plant network
            // should not reach the tablet's database. CABINET_PM_LISTEN_HOST=0.0.0.0 opens it up.
            const listenHost = process.env.CABINET_PM_LISTEN_HOST || '127.0.0.1';
            const server = app.listen(PORT, listenHost, () => {
                serverReady = true;
                stamp('STARTUP COMPLETE', `Listening on http://localhost:${PORT}`);

                // On success, overwrite crash report with a clean success message
                try {
                    fs.writeFileSync(crashReportPath,
                        `Cabinet PM started successfully at ${new Date().toLocaleString()}\n` +
                        `URL: http://localhost:${PORT}\n` +
                        `Log: ${logFilePath}\n`
                    );
                } catch (_) {}
                try { fs.copyFileSync(logFilePath, latestLogPath); } catch (_) {}

                console.log('');
                console.log('='.repeat(60));
                console.log(`  ✅ Cabinet PM running on http://localhost:${PORT}`);
                console.log('='.repeat(60));
                console.log('');
                bufferLogWrites = true;

                if (app.locals.allowAppExit) {
                    armAppLifetime(server);
                }
            });
            // Default requestTimeout is 5 minutes. A large PM report can print longer than that.
            server.requestTimeout = 20 * 60 * 1000;
            server.headersTimeout = 21 * 60 * 1000;
            server.on('error', (err) => {
                if (err.code === 'EADDRINUSE' && bindAttempts < 2) {
                    takeOverFromOtherInstance()
                        .then((result) => {
                            if (result && result.portFree) {
                                stamp('REPLACE', 'Port was busy. Closed the other copy and opening again.');
                                bindServer();
                                return;
                            }
                            alreadyRunning(PORT);
                        })
                        .catch((retryErr) => fatal('HTTP server error', retryErr));
                    return;
                }
                if (err.code === 'EADDRINUSE') {
                    alreadyRunning(PORT);
                } else {
                    fatal('HTTP server error', err);
                }
            });
        }
        bindServer();
    })
    .catch((err) => {
        fatal('Database initialisation failed', err);
    });
