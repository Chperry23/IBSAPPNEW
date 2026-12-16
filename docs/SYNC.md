# Tablet <-> master sync (protocol v2)

Each tablet runs `server-tablet.js` with its own SQLite database (`data/cabinet_pm_tablet.db`) and syncs with
one master MongoDB. Several tablets may sync at the same time. Code:

| File | What |
| --- | --- |
| `backend/services/sync-schema.js` | synced tables, FKs, natural keys, `CASCADE` map, `ensureSyncSchema`, `softDeleteCascade`, `backupDatabase`, triggers |
| `backend/services/enhanced-merge-replication.js` | the engine (pull, push, conflicts, cursors, mutex, status) |
| `backend/services/enhanced-merge-sync-endpoints.js` | HTTP routes, `setupEnhancedMergeSyncEndpoints(app, db, uri, { requireAuth, dataDir })` |
| `backend/models/mongodb-models.js` | non-strict master schemas (unknown columns are kept) |
| `backend/services/master-migration.js`, `scripts/migrate-master-to-uuid.js` | one-time master migration |
| `backend/services/sync-repair.js`, `scripts/repair-local-duplicates.js` | local duplicate repair |
| `tests/sync/` | regression harness with an in-memory fake master |

## Data model

- **Identity.** Every synced row has a `uuid`. On the master `_id = uuid`. Local integer ids and integer FK
  columns stay as they are; FKs travel as the parent's uuid and are remapped to local ids on pull. Tables
  whose local id is already a uuid string (sessions, cabinets, cabinet_names, session_ii_documents) use
  `uuid = id`.
- **Sync columns** (added by `ensureSyncSchema`, idempotent, run at startup): `uuid`, `synced`, `deleted`,
  `deleted_by`, `updated_at`, `created_at`, `rev` (master revision last seen), `local_ver` (local edit counter).
- **Triggers.** Any local INSERT/UPDATE fills a missing uuid, sets `synced=0`, `updated_at=now` (ISO-8601 UTC
  with ms) and bumps `local_ver`. Writes by the sync engine bump `local_ver` themselves, which the trigger
  recognises as a sync write and leaves alone, so pulled data is never re-pushed. A hard DELETE (old code
  paths) is captured in `sync_deletions` and pushed as a tombstone.
- **Deletes are soft** (`deleted=1`). `softDeleteCascade(db, table, id)` marks the row and its owned
  descendants (see `CASCADE`). The master keeps tombstones forever; nothing is hard-deleted on either side.
  There is no orphan cleanup any more: `/full-with-cleanup` and `/pull-with-cleanup` are aliases of
  `/full` and `/pull`.
- **Synced tables:** users, customers, sessions, cabinet_names, cabinets, nodes, session_node_maintenance,
  session_node_tracker, session_node_snapshots, session_diagnostics, session_pm_notes, session_ii_documents,
  session_ii_equipment, session_ii_checklist, session_ii_equipment_used (parents first).

## Protocol

A sync (`full` = pull then push; `push`; `pull`) runs under a process-wide lock per database. A second request while one runs gets HTTP 409 `{ success:false, error:'sync_in_progress' }`.

1. **Backup.** `VACUUM INTO data/backups/pre-sync-<timestamp>.db`; the last 10 per reason are kept
   (`pre-repair-*` for the repair tool, `startup-*` written by server-tablet.js before migrations).
2. **Checks.** The local sync schema must be complete (otherwise the sync refuses), and the master must
   carry the protocol marker `sync_meta {_id:'protocol', version:2}`. An empty master gets the marker
   automatically; a non-empty master without it answers `error: 'master_not_migrated'` until the master
   migration has run.
3. **Pull,** per table: documents with `server_updated_at >= cursor - 2 min` (the master assigns
   `server_updated_at` with `$currentDate`, so tablet clocks do not matter), paged, applied in one SQLite
   transaction. Unknown records are matched to local rows by uuid, then by natural key / legacy id (so a
   record created on two tablets is linked, not duplicated). Pull never sets a column to NULL because the
   master lacks it. The table's cursor is stored only after the whole table applied cleanly, so an
   interrupted pull is simply repeated.
4. **Push,** per table, in batches of 500 with `bulkWrite`: each record is written as compare-and-set on the
   master `rev` it was based on (`rev` +1 on every master write). A verification read decides per record:
   written, conflict, or failed. Local rows are marked synced with a compare-and-set on `local_ver`, so an
   edit saved while the push was in flight stays `synced=0` and goes out next time.
5. **Result** (all POST routes): `{ success, message, pushed, pulled, deleted, conflicts:[{table, uuid,
   resolution, detail}], failed:[{table, uuid, error}], backupFile }`. `success` is false if anything
   failed or the master was unreachable; nothing that did not reach the master is marked synced.

`GET /api/sync/status` answers from local data within ~3 s even when the master is unreachable
(`connected`, `configured`, `deviceId`, `lastPull`, `lastPush`, `unsynced`, `totalUnsynced`, `running`).
`GET /api/sync/connection/test` uses the shared connection and never disconnects it. Every `/api/sync/*`
route requires a logged-in session. Legacy routes under `/api/sync/enhanced-merge/*` map to the same
handlers; `reset-sync-state` re-queues everything for a *conditional* push; `mark-all-synced` is gone (410).

## Conflict policy

- The later **edit time** wins (`updated_at`, UTC, set by the trigger at edit time, not push time). Ties:
  higher `rev`, then device id.
- **Edit vs delete:** the later action wins. A later edit restores the record (and the parents/children
  that the delete cascaded); a later delete deletes it.
- `users` matched by username prefer the master copy (a fresh tablet's default admin never overwrites the
  real admin password).
- Every conflict is written to the local `sync_conflicts` table with the losing version as JSON, and is
  returned in the response and by `GET /api/sync/conflicts`.

## Repair tools

**Master migration** (`scripts/migrate-master-to-uuid.js`). Converts integer `_id`s to uuids (reusing the
uuid tablets already know), keeps the old id as `legacy_id`, rewrites integer FKs to parent uuids, merges
live duplicates by natural key (oldest document kept, newest non-empty value per field; the others become
tombstones with `merged_into`, children re-pointed), sets `rev`/`server_updated_at`/ISO timestamps, and
writes the protocol marker. Replaced documents are copied to `sync_legacy_backup` first. Idempotent: a
second run reports 0 writes.

    node scripts/migrate-master-to-uuid.js --uri mongodb://USER:PASS@HOST:27017/cabinet_pm_db --dry-run
    node scripts/migrate-master-to-uuid.js --uri mongodb://USER:PASS@HOST:27017/cabinet_pm_db [--json]

There is no built-in host: `--uri` or `MONGODB_URI` must be given.

**Local duplicate repair** (`scripts/repair-local-duplicates.js`). Stop the tablet app first. Merges live
duplicate rows (same customer name, node per customer, maintenance/tracker row per session+node, PM notes per
session, ...): the kept row gets the newest non-empty value per column, the others are soft-deleted with
`deleted_by='merged:<kept uuid>'`, children are re-pointed, every merge is logged in `sync_repairs`, and a
`pre-repair-*` backup is written first. `--dry-run` runs on a temporary copy. The next sync carries the merge
to the master and the other tablets.

    node scripts/repair-local-duplicates.js --db data/cabinet_pm_tablet.db --dry-run
    node scripts/repair-local-duplicates.js --db data/cabinet_pm_tablet.db

## Rollout order

1. On **every tablet, with the OLD version**, push pending work with the plain **Push** button. Never press
   "Full Sync" on the old version: its orphan cleanup deletes offline work (SYNC-01).
2. Upgrade **all** tablets. Upgraded tablets refuse to sync (`master_not_migrated`) until step 3; their
   local data is safe meanwhile. From now on no old-version tablet may sync: it would write integer-keyed
   documents again (if one does, re-run step 3, which merges them).
3. Back up the master (`mongodump`), then run the master migration with `--dry-run`, read the report
   (merges, warnings), then run it for real.
4. Sync each tablet. Optional: run the local duplicate repair on tablets that had duplicates.

## Tests

    node tests/sync/run.js            # all scenarios (S01-S26)
    node tests/sync/run.js S19 S24    # a subset

The runner installs the app dependencies once into `$TMPDIR/cabinet-pm-sync-harness` (override with
`HARNESS_WORK`), boots several real copies of `server-tablet.js` on 127.0.0.1:4100-4199 against an in-memory
fake master (`tests/sync/fake-master.js`, using the real mongoose schemas) and never contacts a real host.
Server output goes to `<work>/run.log`, results to `<work>/last-results.json`.
