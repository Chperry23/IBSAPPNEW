#!/usr/bin/env node
// One-time migration of the master MongoDB to sync protocol v2 (uuid identity, tombstones, merged duplicates).
// See docs/SYNC.md "Rollout". Idempotent: a second run reports nothing to do.
//
//   node scripts/migrate-master-to-uuid.js --uri mongodb://user:pass@host:27017/cabinet_pm_db --dry-run
//   node scripts/migrate-master-to-uuid.js --uri mongodb://user:pass@host:27017/cabinet_pm_db
//
// MONGODB_URI is used when --uri is not given. There is no built-in default host on purpose.
// Old integer-keyed documents are copied to the sync_legacy_backup collection before they are replaced.
const path = require('path');

function parseArgs(argv) {
  const args = { dryRun: false, uri: process.env.MONGODB_URI || null, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') args.dryRun = true;
    else if (a === '--json') args.json = true;
    else if (a === '--uri') args.uri = argv[++i];
    else if (a.startsWith('--uri=')) args.uri = a.slice(6);
    else if (a === '--help' || a === '-h') args.help = true;
    else throw new Error(`unknown argument ${a}`);
  }
  return args;
}

async function main() {
  let args;
  try { args = parseArgs(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exit(2); }
  if (args.help || !args.uri) {
    console.error('Usage: node scripts/migrate-master-to-uuid.js --uri <mongodb uri> [--dry-run] [--json]');
    if (!args.uri) console.error('No master URI given (--uri or MONGODB_URI).');
    process.exit(args.help ? 0 : 2);
  }
  const mongoose = require('mongoose');
  const models = require(path.join(__dirname, '..', 'backend', 'models', 'mongodb-models'));
  const { migrateMaster } = require(path.join(__dirname, '..', 'backend', 'services', 'master-migration'));
  const shown = args.uri.replace(/\/\/[^@/]*@/, '//***@');
  console.log(`${args.dryRun ? 'DRY RUN against' : 'Migrating'} ${shown}`);
  await mongoose.connect(args.uri, { serverSelectionTimeoutMS: 10000 });
  try {
    const report = await migrateMaster(models, { dryRun: args.dryRun });
    if (args.json) console.log(JSON.stringify(report, null, 2));
    console.log(`${args.dryRun ? 'Would write' : 'Wrote'} ${report.totalWrites} document change(s); ${report.merges.length} duplicate(s) merged; ${report.warnings.length} warning(s).`);
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((e) => { console.error('Migration failed:', e); process.exit(1); });
