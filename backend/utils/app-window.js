/**
 * Opens Cabinet PM in its own browser window (separate profile) so closing
 * that window exits a process we can see. A normal browser tab does not.
 */
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { findChrome } = require('./chrome');

function systemExe(name) {
  const root = process.env.SystemRoot || 'C:\\Windows';
  if (name === 'powershell.exe') {
    return path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  }
  return path.join(root, 'System32', name);
}

function appWindowArgs(url, profileDir) {
  return [
    `--app=${url}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    '--disable-extensions',
    '--disable-session-crashed-bubble',
    '--hide-crash-restore-bubble',
  ];
}

function assertAppProfile(profileDir) {
  const norm = path.resolve(String(profileDir || ''));
  const tail = `${path.sep}app-browser`.toLowerCase();
  if (!norm.toLowerCase().endsWith(tail)) {
    throw new Error('Refusing to close a browser that is not the Cabinet PM window');
  }
  return norm;
}

function appWindowIsOpen() {
  if (process.platform !== 'win32') return Promise.resolve(false);
  const command = `
$wins = Get-Process chrome, msedge -ErrorAction SilentlyContinue |
  Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -eq 'Cabinet PM' }
if ($wins) { 'open' }
`;
  return new Promise((resolve) => {
    execFile(
      systemExe('powershell.exe'),
      ['-NoProfile', '-Command', command],
      { timeout: 15000, windowsHide: true },
      (err, stdout) => {
        if (err) return resolve(null);
        resolve(String(stdout || '').includes('open'));
      }
    );
  });
}

function focusAppWindow(profileDir) {
  if (process.platform !== 'win32') return Promise.resolve(false);
  assertAppProfile(profileDir);
  const command = `
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class CabinetPmFocus {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, IntPtr ProcessId);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
}
'@
$wins = Get-Process chrome, msedge -ErrorAction SilentlyContinue |
  Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -eq 'Cabinet PM' }
$focused = $false
foreach ($p in $wins) {
  $hwnd = $p.MainWindowHandle
  $cmd = 9
  if (-not [CabinetPmFocus]::IsIconic($hwnd)) { $cmd = 5 }
  $fore = [CabinetPmFocus]::GetForegroundWindow()
  $foreThread = [CabinetPmFocus]::GetWindowThreadProcessId($fore, [IntPtr]::Zero)
  $thisThread = [CabinetPmFocus]::GetCurrentThreadId()
  [CabinetPmFocus]::AttachThreadInput($foreThread, $thisThread, $true) | Out-Null
  [CabinetPmFocus]::ShowWindow($hwnd, $cmd) | Out-Null
  [CabinetPmFocus]::SetForegroundWindow($hwnd) | Out-Null
  [CabinetPmFocus]::AttachThreadInput($foreThread, $thisThread, $false) | Out-Null
  $focused = $true
}
if ($focused) { 'focused' }
`;
  return new Promise((resolve) => {
    execFile(
      systemExe('powershell.exe'),
      ['-NoProfile', '-Command', command],
      { timeout: 15000, windowsHide: true },
      (err, stdout) => {
        if (err) return resolve(false);
        resolve(String(stdout || '').includes('focused'));
      }
    );
  });
}

async function launchAppWindow({ url, profileDir }) {
  const browserPath = await findChrome();
  if (!browserPath) {
    throw new Error('Chrome or Edge was not found');
  }
  const dir = assertAppProfile(profileDir);
  fs.mkdirSync(dir, { recursive: true });
  const child = spawn(browserPath, appWindowArgs(url, dir), {
    detached: false,
    stdio: 'ignore',
    windowsHide: false,
  });
  return { child, profileDir: dir, browserPath };
}

function listProfilePids(profileDir) {
  const dir = assertAppProfile(profileDir).replace(/'/g, "''");
  const command = [
    "Get-CimInstance Win32_Process |",
    "Where-Object { $_.CommandLine -and ($_.Name -match 'chrome|msedge') -and",
    `$_.CommandLine -like '*${dir}*' } |`,
    'Select-Object -ExpandProperty ProcessId',
  ].join(' ');
  return new Promise((resolve) => {
    execFile(
      systemExe('powershell.exe'),
      ['-NoProfile', '-Command', command],
      { timeout: 8000, windowsHide: true },
      (err, stdout) => {
        if (err) return resolve([]);
        const pids = String(stdout || '')
          .split(/\s+/)
          .map((s) => Number(s))
          .filter((n) => Number.isInteger(n) && n > 0);
        resolve(pids);
      }
    );
  });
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

async function stopAppBrowser({ child, profileDir } = {}) {
  const pids = new Set();
  if (child && child.pid && child.exitCode == null && !child.killed) {
    pids.add(child.pid);
  }
  if (profileDir && process.platform === 'win32') {
    try {
      for (const pid of await listProfilePids(profileDir)) pids.add(pid);
    } catch (_) {}
  }
  if (process.platform === 'win32') {
    await Promise.all([...pids].map((pid) => taskkill(pid)));
    return;
  }
  for (const pid of pids) {
    try { process.kill(pid); } catch (_) {}
  }
}

module.exports = {
  appWindowArgs,
  assertAppProfile,
  appWindowIsOpen,
  focusAppWindow,
  launchAppWindow,
  listProfilePids,
  stopAppBrowser,
};
