/**
 * Load KEY=value from cabinet-pm.env into process.env.
 * Never commit cabinet-pm.env. Existing process.env values win over files.
 * AppData file overrides the copy beside the exe (survives installer upgrades).
 */
const fs = require('fs');
const path = require('path');
const os = require('os');

function parseEnvFile(file) {
  if (!file || !fs.existsSync(file)) return null;
  const env = {};
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    env[line.slice(0, eq).trim()] = value;
  }
  return env;
}

function candidateFiles(appBasePath) {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return [
    path.join(appBasePath, 'cabinet-pm.env'),
    path.join(appData, 'CabinetPM', 'cabinet-pm.env'),
  ];
}

/** SMB update folders fail for most tablets; use sync-server HTTP feed instead. */
function normalizeUpdateFeedUrl(value) {
  const v = String(value || '').trim();
  if (!v) return v;
  const isUnc = v.startsWith('\\\\') || v.startsWith('//');
  if (!isUnc) return v.replace(/\/$/, '');
  const sync = String(process.env.SYNC_API_URL || 'http://172.16.10.124:3090').replace(/\/$/, '');
  return `${sync}/tablet-updates`;
}

/**
 * @param {string} appBasePath repo root in dev, exe directory when packaged
 * @returns {{ loaded: string[], keys: string[] }}
 */
function loadCabinetPmEnv(appBasePath) {
  const fromFiles = new Set();
  const loaded = [];
  for (const file of candidateFiles(appBasePath)) {
    const parsed = parseEnvFile(file);
    if (!parsed) continue;
    loaded.push(file);
    for (const [key, value] of Object.entries(parsed)) {
      if (process.env[key] && !fromFiles.has(key)) continue;
      let next = value;
      if (key === 'CABINET_PM_UPDATE_URL') {
        next = normalizeUpdateFeedUrl(value);
      }
      process.env[key] = next;
      fromFiles.add(key);
    }
  }
  if (process.env.CABINET_PM_UPDATE_URL) {
    process.env.CABINET_PM_UPDATE_URL = normalizeUpdateFeedUrl(process.env.CABINET_PM_UPDATE_URL);
  }
  return { loaded, keys: [...fromFiles] };
}

module.exports = {
  loadCabinetPmEnv,
  parseEnvFile,
  candidateFiles,
  normalizeUpdateFeedUrl,
};
