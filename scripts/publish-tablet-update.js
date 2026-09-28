/**
 * Publish version.json + the setup exe to an update folder (UNC, local, or a GitHub asset folder).
 *
 *   node scripts/publish-tablet-update.js --out \\server\share\CabinetPM\updates
 *   node scripts/publish-tablet-update.js --out ./dist/release-feed --notes "Bug fixes"
 *   node scripts/publish-tablet-update.js --out ./dist/release-feed --installer-url https://github.com/.../CabinetPM-Setup-2.0.2.exe
 *
 * Tablets point CABINET_PM_UPDATE_URL at --out (the folder, not version.json).
 */
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');

function isUnc(p) {
  return /^\\\\[^\\]+\\[^\\]+/i.test(String(p || '').trim());
}

/** Keep UNC paths intact; path.resolve can break some \\server\share inputs. */
function resolveDestDir(out) {
  const trimmed = String(out || '').trim();
  if (isUnc(trimmed)) {
    return trimmed.replace(/[/\\]+$/, '');
  }
  return path.resolve(trimmed);
}

function joinDest(base, ...parts) {
  if (isUnc(base)) {
    const b = base.replace(/[/\\]+$/, '');
    return parts.reduce((acc, p) => `${acc}\\${String(p).replace(/^[/\\]+/, '')}`, b);
  }
  return path.join(base, ...parts);
}

function printUncAccessHelp(dir, err) {
  console.error('');
  console.error('Cannot access update folder:', dir);
  if (err) console.error('  ', err.message);
  console.error('');
  console.error('Connect the share the same way as 2.0.2 publish, then run publish again:');
  console.error('  scripts\\publish-office-update.bat --notes "..."');
  console.error('Or manually:');
  console.error('  %SystemRoot%\\System32\\net.exe use \\\\172.16.10.124\\CabinetPm /user:172.16.10.124\\emerson *');
  console.error('  node scripts/publish-tablet-update.js --out \\\\172.16.10.124\\CabinetPm\\Updates');
}

function ensureDestDir(dir) {
  if (fs.existsSync(dir)) return;
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    if (isUnc(dir)) {
      printUncAccessHelp(dir, e);
      process.exit(1);
    }
    throw e;
  }
}

function copyToDest(src, dest) {
  try {
    fs.copyFileSync(src, dest);
  } catch (e) {
    if (isUnc(path.dirname(dest))) {
      printUncAccessHelp(path.dirname(dest), e);
      process.exit(1);
    }
    throw e;
  }
}

function arg(name) {
  const i = process.argv.indexOf(name);
  if (i === -1) return null;
  return process.argv[i + 1] || null;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function newestSetupExe() {
  const dir = path.join(root, 'dist', 'installer');
  if (!fs.existsSync(dir)) return null;
  const files = fs
    .readdirSync(dir)
    .filter((n) => /^CabinetPM-Setup-.*\.exe$/i.test(n))
    .map((n) => {
      const full = path.join(dir, n);
      return { full, name: n, mtime: fs.statSync(full).mtimeMs };
    })
    .sort((a, b) => b.mtime - a.mtime);
  return files[0] || null;
}

const out = arg('--out');
if (!out) {
  console.error('Usage: node scripts/publish-tablet-update.js --out <folder> [--notes "..."] [--installer-url <https-or-filename>]');
  process.exit(1);
}

const pkg = readJson(path.join(root, 'package.json'));
let buildInfo = { version: pkg.version, buildId: pkg.version, buildDate: new Date().toISOString() };
const infoPath = path.join(root, 'build-info.json');
if (fs.existsSync(infoPath)) {
  buildInfo = { ...buildInfo, ...readJson(infoPath) };
}

const setup = newestSetupExe();
const explicitInstaller = arg('--installer');
const installerPath = explicitInstaller || setup?.full || null;
if (!installerPath || !fs.existsSync(installerPath)) {
  console.error('No installer found. Build one first (npm run build:installer) or pass --installer <path>.');
  process.exit(1);
}

const fileName = path.basename(installerPath);
const destDir = resolveDestDir(out);
ensureDestDir(destDir);
const destExe = joinDest(destDir, fileName);
if (path.resolve(installerPath) !== path.resolve(destExe)) {
  copyToDest(installerPath, destExe);
}

const httpFeedBase = (
  arg('--http-feed-base') ||
  process.env.TABLET_UPDATE_HTTP_BASE ||
  'http://172.16.10.124:3090/tablet-updates'
).replace(/\/$/, '');
const installerUrlArg = arg('--installer-url');
const installerUrl = installerUrlArg || `${httpFeedBase}/${fileName}`;
const feed = {
  version: buildInfo.version || pkg.version,
  buildId: buildInfo.buildId || pkg.version,
  buildDate: buildInfo.buildDate || new Date().toISOString(),
  notes: arg('--notes') || `Cabinet PM ${buildInfo.version || pkg.version}`,
  installerUrl,
  minSchemaSafe: true,
};

try {
  fs.writeFileSync(joinDest(destDir, 'version.json'), JSON.stringify(feed, null, 2) + '\n', 'utf8');
} catch (e) {
  if (isUnc(destDir)) {
    printUncAccessHelp(destDir, e);
    process.exit(1);
  }
  throw e;
}
function syncMasterHttpFeed(versionJsonPath, installerPath) {
  const masterFeed = '\\\\172.16.10.124\\C$\\IBS APP\\tablet-updates-feed';
  try {
    fs.mkdirSync(masterFeed, { recursive: true });
    fs.copyFileSync(versionJsonPath, joinDest(masterFeed, 'version.json'));
    fs.copyFileSync(installerPath, joinDest(masterFeed, path.basename(installerPath)));
    console.log('  master HTTP feed synced to', masterFeed);
    return true;
  } catch (e) {
    console.warn('  master HTTP feed sync skipped:', e.message);
    return false;
  }
}

const isOfficeUpdates = /\\\\172\.16\.10\.124\\CabinetPm\\Updates/i.test(destDir);
if (isOfficeUpdates) {
  syncMasterHttpFeed(joinDest(destDir, 'version.json'), destExe);
}

console.log('Published update feed:');
console.log('  folder   ', destDir);
console.log('  version  ', feed.version, feed.buildId);
console.log('  installer', fileName);
console.log('  feed URL ', installerUrl);
console.log('Point tablets at this folder with CABINET_PM_UPDATE_URL (see docs/tablet-updates.md).');
