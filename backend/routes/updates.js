/**
 * In-app update check — reads a version feed (HTTPS or UNC) and compares to local build.
 * Never touches the tablet database; upgrades replace program files via the installer only.
 *
 * Env:
 *   CABINET_PM_UPDATE_URL — base URL or folder containing version.json
 *     e.g. https://updates.example.com/cabinet-pm
 *          \\\\office-share\\CabinetPM\\updates
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const requireAuth = require('../middleware/auth');

const router = express.Router();

function appRoot() {
  const isPackaged = typeof process.pkg !== 'undefined';
  return isPackaged ? path.dirname(process.execPath) : path.resolve(__dirname, '../..');
}

function localVersion() {
  const infoPath = path.join(appRoot(), 'build-info.json');
  try {
    if (fs.existsSync(infoPath)) {
      return JSON.parse(fs.readFileSync(infoPath, 'utf8'));
    }
  } catch (_) {
    /* fall through */
  }
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(appRoot(), 'package.json'), 'utf8'));
    return { version: pkg.version, buildId: 'dev', buildDate: null };
  } catch (_) {
    return { version: '0.0.0', buildId: 'unknown', buildDate: null };
  }
}

function updateBase() {
  return String(process.env.CABINET_PM_UPDATE_URL || '').trim().replace(/\/$/, '');
}

function syncUpdatesHttpBase() {
  const sync = String(process.env.SYNC_API_URL || '').trim().replace(/\/$/, '');
  if (!sync) return '';
  return `${sync}/tablet-updates`;
}

/** Try configured folder/URL first, then HTTP feed on the sync server (no SMB needed). */
function updateFeedCandidates() {
  const seen = new Set();
  const out = [];
  const add = (base) => {
    const b = String(base || '').trim().replace(/\/$/, '');
    if (!b || seen.has(b)) return;
    seen.add(b);
    out.push(b);
  };
  add(syncUpdatesHttpBase());
  add(updateBase());
  return out;
}

function localFeedPath(base) {
  const normalized = String(base).replace(/\//g, '\\').replace(/\\+$/, '');
  if (normalized.startsWith('\\\\') || /^[A-Za-z]:\\/.test(normalized)) {
    return `${normalized}\\version.json`;
  }
  return path.join(normalized, 'version.json');
}

/** 3.0.0-beta.1 sorts below 3.0.0, so a beta tablet still gets the real release. */
function compareSemver(a, b) {
  const parse = (v) => {
    const [core, pre = ''] = String(v || '0').replace(/^v/i, '').split('-', 2);
    return { nums: core.split('.').map((n) => parseInt(n, 10) || 0), pre };
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    const d = (pa.nums[i] || 0) - (pb.nums[i] || 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return pa.pre.localeCompare(pb.pre, undefined, { numeric: true }) > 0 ? 1 : -1;
}

async function fetchVersionFeed(base) {
  if (!base) {
    return { ok: false, error: 'CABINET_PM_UPDATE_URL is not configured' };
  }

  // UNC / local folder
  if (base.startsWith('\\\\') || /^[A-Za-z]:\\/.test(base)) {
    const feedPath = localFeedPath(base);
    if (!fs.existsSync(feedPath)) {
      try {
        fs.accessSync(base, fs.constants.R_OK);
      } catch (_) {
        return {
          ok: false,
          error:
            `Cannot access update share at ${base}. Use HTTP instead: ${syncUpdatesHttpBase() || 'set SYNC_API_URL'}`,
        };
      }
      return { ok: false, error: `version.json not found at ${feedPath}` };
    }
    const feed = JSON.parse(fs.readFileSync(feedPath, 'utf8'));
    return { ok: true, feed, source: feedPath, baseUsed: base };
  }

  const url = `${base}/version.json`;
  const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) {
    return { ok: false, error: `Feed HTTP ${res.status} from ${url}` };
  }
  const feed = await res.json();
  return { ok: true, feed, source: url, baseUsed: base };
}

function resolveInstallerSource(installerUrl, feedBase) {
  const rel = String(installerUrl || '').trim();
  if (!rel) return null;

  if (rel.startsWith('\\\\') || /^[A-Za-z]:\\/.test(rel)) {
    return { kind: 'file', path: rel };
  }
  if (/^https?:\/\//i.test(rel)) {
    return { kind: 'http', url: rel };
  }

  const bases = [];
  const add = (b) => {
    const n = String(b || '').trim().replace(/\/$/, '');
    if (n && !bases.includes(n)) bases.push(n);
  };
  add(feedBase);
  add(syncUpdatesHttpBase());
  add(updateBase());

  for (const base of bases) {
    if (base.startsWith('\\\\') || /^[A-Za-z]:\\/.test(base)) {
      const filePath = base.startsWith('\\\\')
        ? `${base.replace(/\\+$/, '')}\\${rel.replace(/^\//, '')}`
        : path.join(base, rel);
      return { kind: 'file', path: filePath };
    }
    if (/^https?:\/\//i.test(base)) {
      return { kind: 'http', url: `${base}/${rel.replace(/^\//, '')}` };
    }
  }
  return null;
}

async function fetchVersionFeedAny() {
  const candidates = updateFeedCandidates();
  if (!candidates.length) {
    return { ok: false, error: 'CABINET_PM_UPDATE_URL is not configured' };
  }
  let lastError = 'Update feed unreachable';
  for (const base of candidates) {
    try {
      const result = await fetchVersionFeed(base);
      if (result.ok) return result;
      lastError = result.error;
    } catch (e) {
      lastError = e.message;
    }
  }
  return { ok: false, error: lastError };
}

/** Public build label for login screen (no secrets). */
router.get('/api/app/version', (req, res) => {
  res.json(localVersion());
});

/** GET /api/updates/check — compare local build to feed (offline → soft skip). */
router.get('/api/updates/check', requireAuth, async (req, res) => {
  const local = localVersion();
  const candidates = updateFeedCandidates();
  if (!candidates.length) {
    return res.json({
      ok: true,
      configured: false,
      updateAvailable: false,
      local,
      message: 'Update feed not configured (set CABINET_PM_UPDATE_URL).',
    });
  }

  try {
    const result = await fetchVersionFeedAny();
    if (!result.ok) {
      return res.json({
        ok: true,
        configured: true,
        reachable: false,
        updateAvailable: false,
        local,
        feedCandidates: candidates,
        message: result.error,
      });
    }

    const remote = result.feed;
    const newer =
      compareSemver(remote.version, local.version) > 0 ||
      (remote.buildId && local.buildId && remote.buildId !== local.buildId &&
        compareSemver(remote.version, local.version) >= 0 &&
        String(remote.buildId) > String(local.buildId));

    res.json({
      ok: true,
      configured: true,
      reachable: true,
      updateAvailable: Boolean(newer),
      local,
      remote: {
        version: remote.version,
        buildId: remote.buildId || null,
        buildDate: remote.buildDate || null,
        notes: remote.notes || null,
        installerUrl: remote.installerUrl || remote.installer || null,
      },
      source: result.source,
      message: newer
        ? `Update available: ${remote.version}`
        : 'You are on the latest version.',
    });
  } catch (e) {
    // Offline / unreachable — quiet skip for field techs
    res.json({
      ok: true,
      configured: true,
      reachable: false,
      updateAvailable: false,
      local,
      message: `Update check skipped (offline or unreachable): ${e.message}`,
    });
  }
});

/**
 * The installer has to replace CabinetPM.exe, so this process must exit.
 * This helper is detached and starts the installed app after setup exits.
 */
function scheduleRelaunchAfterInstaller(installerPid) {
  if (process.platform !== 'win32') return;
  const pid = Number(installerPid);
  if (!Number.isInteger(pid) || pid <= 0) return;
  const root = process.env.SystemRoot || 'C:\\Windows';
  const ps = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const tmpDir = path.join(require('os').tmpdir(), 'CabinetPM-updates');
  fs.mkdirSync(tmpDir, { recursive: true });
  const scriptPath = path.join(tmpDir, `relaunch-${pid}.ps1`);
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
Wait-Process -Id ${pid} -Timeout 900
$deadline = (Get-Date).AddMinutes(15)
do {
  $busy = Get-Process | Where-Object { $_.ProcessName -like 'CabinetPM-Setup*' }
  if (-not $busy) { break }
  Start-Sleep -Seconds 2
} while ((Get-Date) -lt $deadline)
Start-Sleep -Seconds 3
$vbs = Join-Path $env:LOCALAPPDATA 'Programs\\CabinetPM\\Launch-CabinetPM.vbs'
$exe = Join-Path $env:LOCALAPPDATA 'Programs\\CabinetPM\\CabinetPM.exe'
if (Test-Path -LiteralPath $vbs) {
  Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\\wscript.exe') -ArgumentList $vbs
} elseif (Test-Path -LiteralPath $exe) {
  Start-Process -FilePath $exe
}
`;
  fs.writeFileSync(scriptPath, script, 'utf8');
  const helper = spawn(ps, [
    '-NoProfile',
    '-WindowStyle', 'Hidden',
    '-ExecutionPolicy', 'Bypass',
    '-File', scriptPath,
  ], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  helper.unref();
}

/**
 * POST /api/updates/apply — download installer to temp and launch quiet upgrade.
 * Body: { installerUrl?: string }
 * Does not modify AppData DB.
 */
router.post('/api/updates/apply', requireAuth, async (req, res) => {
  let installerUrl = String(req.body?.installerUrl || '').trim();

  try {
    const feed = await fetchVersionFeedAny();
    if (!feed.ok) {
      return res.status(400).json({ ok: false, error: feed.error });
    }
    const feedBase = feed.baseUsed || updateBase();
    if (!installerUrl) {
      installerUrl = String(feed.feed.installerUrl || feed.feed.installer || '').trim();
    }
    if (!installerUrl) {
      return res.status(400).json({ ok: false, error: 'No installerUrl in update feed' });
    }

    const source = resolveInstallerSource(installerUrl, feedBase);
    if (!source) {
      return res.status(400).json({
        ok: false,
        error: `Unsupported installerUrl scheme (${installerUrl}). Feed base: ${feedBase || 'none'}`,
      });
    }

    const tmpDir = path.join(require('os').tmpdir(), 'CabinetPM-updates');
    fs.mkdirSync(tmpDir, { recursive: true });
    const fileName =
      path.basename((source.kind === 'http' ? source.url : source.path).split('?')[0]) ||
      'CabinetPM-Setup.exe';
    const dest = path.join(tmpDir, fileName);

    if (source.kind === 'file') {
      fs.copyFileSync(source.path, dest);
    } else {
      const r = await fetch(source.url, { signal: AbortSignal.timeout(300000) });
      if (!r.ok) {
        return res.status(502).json({ ok: false, error: `Download failed HTTP ${r.status} from ${source.url}` });
      }
      fs.writeFileSync(dest, Buffer.from(await r.arrayBuffer()));
    }

    // Inno Setup quiet upgrade flags — DB stays in AppData.
    // /NORESTART means do not reboot Windows. Cabinet PM still has to close so
    // the new exe can be copied, then a detached helper opens it again.
    const child = spawn(dest, ['/VERYSILENT', '/NORESTART', '/SUPPRESSMSGBOXES'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    scheduleRelaunchAfterInstaller(child.pid);

    const payload = {
      ok: true,
      version: feed.feed?.version || null,
      message:
        'Update downloaded. Cabinet PM will close to install it, then open again when setup finishes.',
      installer: dest,
    };
    res.json(payload);
    // Let the tablet receive JSON before exit (Inno needs this process to release files).
    setTimeout(() => {
      const requestAppExit = req.app?.locals?.requestAppExit;
      if (typeof requestAppExit === 'function') {
        requestAppExit('update');
        return;
      }
      process.exit(0);
    }, 6000);
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

module.exports = router;
module.exports.compareSemver = compareSemver;
module.exports.fetchVersionFeed = fetchVersionFeed;
