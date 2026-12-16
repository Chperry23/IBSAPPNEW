/**
 * Guard for the old one-off migration scripts (migrate-cabinet-columns.js,
 * migrate-dist-db.js, run-sync-migration.js). DEAD-10 / SEC-07.
 *
 * These scripts are LEGACY: server-tablet.js now migrates the database itself at
 * startup (after taking a backup in data/backups/). Only use them if support asks
 * you to. The guard:
 *   - requires the database path as the first argument (no guessing of paths),
 *   - refuses to run while the app holds data/cabinet_pm.lock,
 *   - copies the database (and -wal/-shm files) to <db>.backup-<timestamp> first.
 */
const fs = require('fs');
const path = require('path');

module.exports = function legacyScriptGuard(scriptFile) {
  const name = path.basename(scriptFile);
  console.log(`⚠️  ${name} is a legacy script. The app migrates its database automatically at startup.`);
  const dbPath = process.argv[2];
  if (!dbPath || !fs.existsSync(dbPath)) {
    console.error(`Usage: node ${name} <path-to-cabinet_pm_tablet.db>`);
    process.exit(1);
  }
  const lock = path.join(path.dirname(dbPath), 'cabinet_pm.lock');
  if (fs.existsSync(lock)) {
    console.error(`❌ ${lock} exists: stop Cabinet PM before running this script.`);
    process.exit(1);
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  for (const suffix of ['', '-wal', '-shm']) {
    if (fs.existsSync(dbPath + suffix)) fs.copyFileSync(dbPath + suffix, `${dbPath}.backup-${stamp}${suffix}`);
  }
  console.log(`💾 Backup written: ${dbPath}.backup-${stamp}`);
  return dbPath;
};
