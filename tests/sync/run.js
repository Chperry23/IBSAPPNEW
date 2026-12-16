#!/usr/bin/env node
// Runs the sync regression harness against this repo. Never contacts a real host: the master is the
// in-memory fake in ./fake-master.js and tablets listen on 127.0.0.1:4100-4199.
//
//   node tests/sync/run.js            # all scenarios
//   node tests/sync/run.js S01 S10    # a subset
//
// The app's npm dependencies are installed once into a scratch dir (HARNESS_WORK, default
// <tmp>/cabinet-pm-sync-harness) so the repo's node_modules is not needed. Results: <work>/last-results.json,
// server logs: <work>/run.log.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const REPO = path.resolve(__dirname, '..', '..');
const WORK = process.env.HARNESS_WORK || path.join(os.tmpdir(), 'cabinet-pm-sync-harness');
fs.mkdirSync(WORK, { recursive: true });

const pkg = fs.readFileSync(path.join(REPO, 'package.json'));
const hash = crypto.createHash('sha1').update(pkg).digest('hex');
const stamp = path.join(WORK, '.deps-hash');
const haveDeps = fs.existsSync(path.join(WORK, 'node_modules', 'sqlite3')) && fs.existsSync(path.join(WORK, 'node_modules', 'mongoose'));
if (!haveDeps || !fs.existsSync(stamp) || fs.readFileSync(stamp, 'utf8') !== hash) {
  console.log(`Installing app dependencies into ${WORK} ...`);
  fs.copyFileSync(path.join(REPO, 'package.json'), path.join(WORK, 'package.json'));
  if (fs.existsSync(path.join(REPO, 'package-lock.json'))) fs.copyFileSync(path.join(REPO, 'package-lock.json'), path.join(WORK, 'package-lock.json'));
  const r = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], {
    cwd: WORK, stdio: 'inherit', env: { ...process.env, PUPPETEER_SKIP_DOWNLOAD: '1', PUPPETEER_SKIP_CHROMIUM_DOWNLOAD: '1' },
  });
  if (r.status !== 0) process.exit(r.status || 1);
  fs.writeFileSync(stamp, hash);
}

const r = spawnSync(process.execPath, [path.join(__dirname, 'sync-harness.js'), ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: { ...process.env, IBS_REPO: REPO, HARNESS_ROOT: WORK, MONGODB_URI: 'mongodb://fake-master.invalid:27017/cabinet_pm_db' },
});
process.exit(r.status === null ? 1 : r.status);
