/**
 * Starts a throwaway Cabinet PM on port 3098 (not the live app) and checks
 * that Quit, and closing the app window, stop the process and unlock the DB.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');
const sqlite3 = require('sqlite3');

const ROOT = path.resolve(__dirname, '..');
const PORT = process.env.APP_EXIT_TEST_PORT || '3098';
const BASE = `http://127.0.0.1:${PORT}`;

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createEmptyDb(dbPath) {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(dbPath, (err) => {
      if (err) return reject(err);
      db.close(() => resolve());
    });
  });
}

function spawnServer(dir, dbPath, extraEnv) {
  const child = spawn(process.execPath, ['server-tablet.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT,
      CABINET_PM_EXIT_ON_CLOSE: '1',
      CABINET_PM_DATA_DIR: dir,
      DB_PATH: dbPath,
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let log = '';
  child.stdout.on('data', (b) => { log += b.toString(); });
  child.stderr.on('data', (b) => { log += b.toString(); });
  child.log = () => log;
  return child;
}

async function waitForLifetime(child) {
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    if (child.exitCode != null) {
      throw new Error(`server exited early ${child.exitCode}\n${child.log().slice(-2000)}`);
    }
    try {
      const r = await fetch(`${BASE}/api/app/lifetime`);
      if (r.ok) {
        const body = await r.json();
        if (body.exitOnClose) return;
      }
    } catch (_) {}
    await wait(500);
  }
  throw new Error(`server did not become ready\n${child.log().slice(-2000)}`);
}

function closeProfileWindows(profileDir) {
  const dir = profileDir.replace(/'/g, "''");
  const command = `
$dir = '${dir}'
Get-CimInstance Win32_Process |
  Where-Object { $_.CommandLine -and $_.CommandLine -like ('*' + $dir + '*') -and $_.Name -match 'chrome|msedge' } |
  ForEach-Object {
    $p = Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue
    if ($p) { $p.CloseMainWindow() | Out-Null }
  }
`;
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-Command', command], { timeout: 15000 }, () => resolve());
  });
}

async function assertDbUnlocked(dir, dbPath) {
  fs.unlinkSync(dbPath);
  for (const extra of [`${dbPath}-wal`, `${dbPath}-shm`]) {
    if (fs.existsSync(extra)) fs.unlinkSync(extra);
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

async function testQuit() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cabinet-pm-quit-'));
  const dbPath = path.join(dir, 'cabinet_pm_tablet.db');
  await createEmptyDb(dbPath);
  const child = spawnServer(dir, dbPath, { CABINET_PM_NO_BROWSER: '1' });
  try {
    await waitForLifetime(child);
    const quit = await fetch(`${BASE}/api/app/quit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    if (!quit.ok) throw new Error(`quit HTTP ${quit.status}`);
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline && child.exitCode == null) await wait(200);
    if (child.exitCode !== 0) {
      throw new Error(`quit did not stop the server (code ${child.exitCode})\n${child.log().slice(-2000)}`);
    }
    await assertDbUnlocked(dir, dbPath);
    console.log('quit releases port and database');
  } catch (err) {
    try { spawn('taskkill.exe', ['/F', '/T', '/PID', String(child.pid)], { windowsHide: true }); } catch (_) {}
    throw err;
  }
}

async function testWindowClose() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cabinet-pm-window-'));
  const dbPath = path.join(dir, 'cabinet_pm_tablet.db');
  await createEmptyDb(dbPath);
  const child = spawnServer(dir, dbPath, {});
  const profileDir = path.join(dir, 'app-browser');
  try {
    await waitForLifetime(child);
    await wait(4000);
    await closeProfileWindows(profileDir);
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline && child.exitCode == null) await wait(300);
    if (child.exitCode !== 0) {
      throw new Error(`closing the window did not stop the server (code ${child.exitCode})\n${child.log().slice(-2500)}`);
    }
    await assertDbUnlocked(dir, dbPath);
    console.log('closing the window releases port and database');
  } catch (err) {
    try { spawn('taskkill.exe', ['/F', '/T', '/PID', String(child.pid)], { windowsHide: true }); } catch (_) {}
    try {
      execFile('powershell.exe', ['-NoProfile', '-Command',
        `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${profileDir.replace(/'/g, "''")}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`
      ]);
    } catch (_) {}
    throw err;
  }
}

(async () => {
  const which = process.argv[2] || 'quit';
  if (which === 'quit') await testQuit();
  else if (which === 'window') await testWindowClose();
  else throw new Error(`unknown test ${which}`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
