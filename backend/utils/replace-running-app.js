/**
 * A second desktop click used to notice the first Cabinet PM and then exit.
 * That looks like the window opened and closed. The newer click closes the
 * older one and keeps running.
 */
const path = require('path');
const { execFile } = require('child_process');
const { stopAppBrowser } = require('./app-window');

function systemExe(name) {
  const root = process.env.SystemRoot || 'C:\\Windows';
  if (name === 'powershell.exe') {
    return path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  }
  return path.join(root, 'System32', name);
}

/** Newest start time wins. The higher pid wins a tie. */
function selectSurvivor(processes, selfPid) {
  const list = (processes || [])
    .filter((p) => p && Number(p.pid) > 0)
    .map((p) => ({ pid: Number(p.pid), started: Number(p.started) || 0 }));
  if (!list.some((p) => p.pid === selfPid)) {
    list.push({ pid: selfPid, started: Date.now() });
  }
  list.sort((a, b) => (b.started - a.started) || (b.pid - a.pid));
  return list[0].pid;
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function runPowershell(command, timeout) {
  return new Promise((resolve) => {
    execFile(
      systemExe('powershell.exe'),
      ['-NoProfile', '-Command', command],
      { timeout, windowsHide: true },
      (err, stdout) => {
        if (err) return resolve('');
        resolve(String(stdout || ''));
      }
    );
  });
}

function listCabinetPmProcesses() {
  const command = `
Get-Process -Name CabinetPM -ErrorAction SilentlyContinue | ForEach-Object {
  $ms = 0
  try { $ms = ([DateTimeOffset]$_.StartTime).ToUnixTimeMilliseconds() } catch {}
  '{0}|{1}' -f $_.Id, $ms
}
`;
  return runPowershell(command, 8000).then((stdout) => stdout.split(/\r?\n/).map((line) => {
    const [pid, started] = line.trim().split('|');
    return { pid: Number(pid), started: Number(started) || 0 };
  }).filter((p) => p.pid > 0));
}

function taskkill(pid) {
  return new Promise((resolve) => {
    execFile(
      systemExe('taskkill.exe'),
      ['/F', '/T', '/PID', String(pid)],
      { timeout: 8000, windowsHide: true },
      () => resolve()
    );
  });
}

function portOpen(port) {
  return new Promise((resolve) => {
    const net = require('net');
    const socket = net.connect({ port: Number(port), host: '127.0.0.1' }, () => {
      socket.end();
      resolve(true);
    });
    socket.on('error', () => resolve(false));
  });
}

async function isCabinetPm(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/app/lifetime`, {
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return false;
    const info = await res.json();
    return !!(info && info.app === 'cabinet-pm');
  } catch (_) {
    return false;
  }
}

async function askQuit(port) {
  try {
    await fetch(`http://127.0.0.1:${port}/api/app/quit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(2000),
    });
  } catch (_) {}
}

async function waitUntilClear(port, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const others = (await listCabinetPmProcesses()).filter((p) => p.pid !== process.pid);
    const open = await portOpen(port);
    if (!others.length && !open) return true;
    await wait(400);
  }
  const others = (await listCabinetPmProcesses()).filter((p) => p.pid !== process.pid);
  const open = await portOpen(port);
  return !others.length && !open;
}

/**
 * Close every other CabinetPM.exe and its window. If a newer click is
 * already starting, this process steps aside instead of killing that one.
 */
async function replaceOtherCabinetPm({ port, profileDir, log = () => {} }) {
  if (process.platform !== 'win32') return { replaced: false, yield: false };
  const processes = await listCabinetPmProcesses();
  const survivor = selectSurvivor(processes, process.pid);
  if (survivor !== process.pid) {
    return { replaced: false, yield: true, portFree: false };
  }
  const others = processes.filter((p) => p.pid !== process.pid);
  const ours = await isCabinetPm(port);
  if (!others.length && !ours) {
    return { replaced: false, yield: false, portFree: true };
  }
  log(`Closing the other Cabinet PM so this window can stay open`);
  if (ours) await askQuit(port);
  await wait(500);
  const still = (await listCabinetPmProcesses()).filter((p) => p.pid !== process.pid);
  const pids = new Set(still.map((p) => p.pid));
  others.forEach((p) => pids.add(p.pid));
  await Promise.all([...pids].filter((pid) => pid !== process.pid).map((pid) => taskkill(pid)));
  if (profileDir) {
    try { await stopAppBrowser({ profileDir }); } catch (_) {}
  }
  const portFree = await waitUntilClear(port, 8000);
  return { replaced: true, yield: false, portFree };
}

module.exports = {
  selectSurvivor,
  replaceOtherCabinetPm,
  systemExe,
};
