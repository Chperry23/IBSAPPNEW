// Kept for backward compatibility with older scripts. The real, idempotent schema preparation lives in
// ./sync-schema.js (ensureSyncSchema) and runs at every start; this wrapper only delegates to it.
const S = require('./sync-schema');

class SyncMigrationUtility {
  constructor(localDb) {
    this.localDb = localDb;
    this.syncTables = S.SYNCED_TABLES;
  }

  async runFullMigration() {
    const report = await S.ensureSyncSchema(this.localDb);
    return { success: true, steps: [report], errors: [] };
  }

  async checkMigrationStatus() {
    const problems = await S.checkSyncSchema(this.localDb);
    return { success: true, ready: problems.length === 0, problems };
  }
}

module.exports = SyncMigrationUtility;
