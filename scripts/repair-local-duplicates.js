#!/usr/bin/env node
// Merges duplicate records in a tablet's SQLite database (same customer name, same session+node
// maintenance row, ...). Nothing is deleted: duplicates are merged into one row and the others are
// soft-deleted; every merge is logged to the sync_repairs table. A backup is written first.
// Stop the tablet app before running it.
//
//   node scripts/repair-local-duplicates.js --db data/cabinet_pm_tablet.db --dry-run
//   node scripts/repair-local-duplicates.js --db data/cabinet_pm_tablet.db
const path = require('path');

function parseArgs(argv) {
  const args = { dryRun: false, db: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') args.dryRun = true;
    else if (a === '--json') args.json = true;
    else if (a === '--db') args.db = argv[++i];
    else if (a.startsWith('--db=')) args.db = a.slice(5);
    else if (a === '--help' || a === '-h') args.help = true;
    else throw new Error(`unknown argument ${a}`);
  }
  return args;
}

function open(sqlite3, file) {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(file, (e) => (e ? reject(e) : resolve(db)));
  });
}

async function main() {
  let args;
  try { args = parseArgs(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exit(2); }
  if (args.help || !args.db) {
    console.error('Usage: node scripts/repair-local-duplicates.js --db <path to cabinet_pm_tablet.db> [--dry-run] [--json]');
    process.exit(args.help ? 0 : 2);
  }
  const sqlite3 = require('sqlite3');
  const { repairLocalDuplicates } = require(path.join(__dirname, '..', 'backend', 'services', 'sync-repair'));
  const file = path.resolve(args.db);
  const db = await open(sqlite3, file);
  db.configure('busyTimeout', 10000);
  try {
    const report = await repairLocalDuplicates(db, {
      dryRun: args.dryRun, dataDir: path.dirname(file), openDatabase: (f) => open(sqlite3, f),
    });
    if (args.json) console.log(JSON.stringify(report, null, 2));
    console.log(`${args.dryRun ? 'Would merge' : 'Merged'} ${report.merges.length} duplicate record(s).`);
    for (const [t, r] of Object.entries(report.tables)) console.log(`  ${t}: ${r.merged} merged in ${r.groups} group(s), ${r.repointed} reference(s) re-pointed`);
  } finally {
    await new Promise((r) => db.close(() => r()));
  }
}

main().catch((e) => { console.error('Repair failed:', e); process.exit(1); });
