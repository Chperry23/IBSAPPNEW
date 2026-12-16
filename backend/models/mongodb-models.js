// MongoDB master models for Cabinet PM sync (see docs/SYNC.md).
//
// Every synced collection uses the same shape:
//   _id               the record's global uuid (string). Same value as `uuid`.
//   rev               master revision, +1 on every accepted write (compare-and-set target)
//   server_updated_at server-assigned change time ($currentDate); the pull cursor
//   deleted           tombstone flag; documents are never removed by sync
//   device_id         device that made the last accepted write
//   sync_token        identifies the write that produced this revision (push verification)
//   legacy_id         the old integer _id, kept by scripts/migrate-master-to-uuid.js
//   ...every data column of the SQLite table, foreign keys as parent uuids
//
// strict:false so no column is ever silently dropped (SYNC-03). Data columns are not typed on purpose:
// the tablet stores TEXT where an old schema said Number ("24.1 VDC", SYNC-10/S15).
const mongoose = require('mongoose');

const { Schema } = mongoose;

function syncSchema(collection, indexes = []) {
  const schema = new Schema({
    _id: { type: String },
    uuid: { type: String },
    rev: { type: Number },
    server_updated_at: { type: Date },
    deleted: { type: Number },
    device_id: { type: String },
    sync_token: { type: String },
    legacy_id: { type: Schema.Types.Mixed },
  }, {
    collection,
    strict: false,
    versionKey: false,
    minimize: false,
    bufferCommands: false, // fail fast when the master is unreachable instead of buffering for 10 s per call
    autoIndex: true,
  });
  // One declaration per index (DEAD-18).
  schema.index({ server_updated_at: 1, _id: 1 });
  schema.index({ legacy_id: 1 }, { sparse: true });
  for (const idx of indexes) schema.index(idx);
  return schema;
}

const definitions = {
  User: ['users', [{ username: 1 }]],
  Customer: ['customers', [{ name: 1 }]],
  Session: ['sessions', [{ customer_id: 1 }]],
  Cabinet: ['cabinets', [{ pm_session_id: 1 }]],
  Node: ['nodes', [{ customer_id: 1, node_name: 1 }]],
  SessionNodeMaintenance: ['session_node_maintenance', [{ session_id: 1, node_id: 1 }]],
  SessionNodeTracker: ['session_node_tracker', [{ session_id: 1, node_id: 1 }]],
  // Local table cabinet_names. The collection keeps its historical name so existing master data stays put.
  CabinetLocation: ['cabinet_locations', [{ session_id: 1, location_name: 1 }]],
  SessionPMNotes: ['session_pm_notes', [{ session_id: 1 }]],
  SessionIIDocument: ['session_ii_documents', [{ session_id: 1 }]],
  SessionIIEquipment: ['session_ii_equipment', [{ document_id: 1 }]],
  SessionIIChecklist: ['session_ii_checklist', [{ document_id: 1, section_name: 1, item_name: 1 }]],
  SessionIIEquipmentUsed: ['session_ii_equipment_used', [{ document_id: 1 }]],
  SessionDiagnostic: ['session_diagnostics', [{ session_id: 1 }]],
  SessionNodeSnapshot: ['session_node_snapshots', [{ session_id: 1, original_node_id: 1 }]],
};

const models = {};
for (const [name, [collection, indexes]] of Object.entries(definitions)) {
  models[name] = mongoose.models[name] || mongoose.model(name, syncSchema(collection, indexes));
}

// Protocol marker ({_id:'protocol', version:2}) written by the migration script or by the first sync
// against an empty master. Tablets refuse to sync with an un-migrated master.
models.SyncMeta = mongoose.models.SyncMeta || mongoose.model('SyncMeta', new Schema(
  { _id: { type: String } },
  { collection: 'sync_meta', strict: false, versionKey: false, bufferCommands: false },
));

// Copies of the integer-keyed documents replaced by scripts/migrate-master-to-uuid.js.
models.LegacyBackup = mongoose.models.LegacyBackup || mongoose.model('LegacyBackup', new Schema(
  { _id: { type: String } },
  { collection: 'sync_legacy_backup', strict: false, versionKey: false, bufferCommands: false },
));

module.exports = models;
