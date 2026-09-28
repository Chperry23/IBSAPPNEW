const fs = require('fs');
const path = require('path');

/** On the master box, prefer the local Updates folder (Windows service often cannot read UNC to itself). */
function defaultTabletUpdatesDir() {
  if (process.env.TABLET_UPDATES_DIR) {
    return process.env.TABLET_UPDATES_DIR;
  }
  const repoFeed = path.join(__dirname, '..', 'tablet-updates-feed');
  const candidates = [
    repoFeed,
    'C:\\IBS APP\\tablet-updates-feed',
    'C:\\CabinetPm\\Updates',
    'C:\\CabinetPM\\Updates',
    '\\\\172.16.10.124\\CabinetPm\\Updates',
  ];
  for (const dir of candidates) {
    const feedPath = dir.startsWith('\\\\')
      ? `${dir.replace(/\\+$/, '')}\\version.json`
      : path.join(dir, 'version.json');
    if (fs.existsSync(feedPath)) return dir.replace(/\\+$/, '');
  }
  for (const dir of candidates) {
    const feedPath = dir.startsWith('\\\\')
      ? `${dir.replace(/\\+$/, '')}\\version.json`
      : path.join(dir, 'version.json');
    if (fs.existsSync(feedPath)) return dir.replace(/\\+$/, '');
  }
  return '\\\\172.16.10.124\\CabinetPm\\Updates';
}

module.exports = {
  port: parseInt(process.env.SYNC_SERVER_PORT || '3090', 10),
  /** Folder with version.json + setup exe (same as UNC publish target on master). */
  tabletUpdatesDir: defaultTabletUpdatesDir(),
  mongoUri:
    process.env.MONGODB_URI ||
    'mongodb://127.0.0.1:27017/cabinet_pm_db?directConnection=true',
  chunkMaxBytes: parseInt(process.env.SYNC_CHUNK_MAX_BYTES || String(512 * 1024), 10),
  commitBatchSize: parseInt(process.env.SYNC_COMMIT_BATCH_SIZE || '250', 10),
  sessionTtlMs: parseInt(process.env.SYNC_SESSION_TTL_MS || String(24 * 60 * 60 * 1000), 10),
};
