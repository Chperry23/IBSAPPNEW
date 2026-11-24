# Changelog

All notable changes to Cabinet PM are documented here.

Format based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Versioning follows [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added
- 

## [2.0.30] - 2026-11-11

### Fixed
- Session, cabinet, and I&I reports print from the HTML already on the tablet. Chrome is not allowed to open an internet address while generating a PDF.

## [2.0.29] - 2026-11-11

### Fixed
- Clicking the desktop icon while Cabinet PM is already open closes that copy and opens a new window. The extra click no longer starts and then quits.
- A session report no longer waits on the internet. It was loading an unused chart script from a public site and could sit on “Generating session report” for up to 15 minutes, including on a small session.

## [2.0.28] - 2026-11-10

### Fixed
- Power-supply history keeps one chart per cabinet when the cabinet is renamed. Visits line up by the controllers assigned to the cabinet, including older visits that saved only the controller id. On SPU, Server Room Cab 1 through Cab 5 stay with M&X Reactor, O&N Reactor, R Reactor, Spu DeltaV Charm, and ISO Blend.

## [2.0.27] - 2026-11-10

### Changed
- The power-supply chart scales to the actual readings, so a change of a few tenths of a volt is visible. Pick DC, line-to-neutral, line-to-ground, or neutral-to-ground.

## [2.0.26] - 2026-11-10

### Added
- Customer profile has a Power supplies tab. It lists each cabinet’s power-supply readings across PM visits, with the visit date, and treats two cabinets as the same one when they share a controller even if the cabinet was renamed.

### Changed
- Site notes sit above the session tabs on the customer profile. The newest note stays visible, and the rest collapse until you open them.
- The session labor timer can be paused, stopped, typed in, or reset after it is stopped. A completed session can still have its logged time corrected.

## [2.0.25] - 2026-11-09

### Changed
- Assigning cabinets to locations: pushing cabinets no longer closes the window, so you can keep assigning. The cabinet list shows the ones with no location first, and the ones that already have a location below under their own heading, dimmed and tagged with the location name.

### Fixed
- Completed sessions keep the equipment names saved on that visit. A later system registry import does not rename those saved rows, and leftover ids are no longer shown as "Node 135" or "Node 2000509".
- Completing a session saves each machine's name on its maintenance row, so the visit still reads correctly after the customer's system registry is replaced.
- Opening a session no longer discards the Perf Index or Free Time value when two rows share a machine name. The value is copied to the row that is shown.
- A computer is no longer listed in the controller table because its saved type says Controller.

## [2.0.24] - 2026-11-09

### Added
- Cabinet PM sets its own process to High priority each time it starts, so sync keeps more of the CPU without a manual command.

### Fixed
- Importing a system registry after deleting that customer's registry brings the machines back. Deleted rows were still holding the names, so the new file was rejected and the page stayed empty.
- Controller Perf Index and Free Time on a session are saved as you type, and they are still there after you leave the page and come back.

## [2.0.23] - 2026-11-02

### Fixed
- Download is much faster. Each downloaded row is found by an index instead of reading the whole table, rows the tablet already has are skipped, and a failed download continues where it stopped.
- A downloaded row no longer replaces a different local row that happens to have the same number. This could make equipment rows disappear or swap.
- Uploading a system registry or FHX workbook only sends machines, I/O devices, and CHARMs that changed. Unchanged rows keep their ids, and removed ones are deleted in the cloud too.
- Download no longer waits on the cloud database for every row when that connection is blocked.


## [2.0.22] - 2026-10-16

### Fixed
- Completing a session, or setting it back to active, no longer clears the PM checklist, additional work, troubleshooting, or recommendations.
- Uploading a system registry replaces that customer's current equipment. A machine already on file is updated when the name matches, including when the only difference is a hyphen or underscore, so its id and cabinet assignment stay. A machine that is not in the new file is removed from the live registry. New machines are added. Completed session snapshots are left as they are.
- Switching to another program, such as a browser, no longer stops Cabinet PM. The app stops when the Cabinet PM window is closed.
- Removing one computer from a session no longer removes a different computer whose name only differs by a hyphen or underscore.
- After an update installs, Cabinet PM opens again on its own. The app still closes while setup replaces the program files.
- Removing a controller, switch, workstation, or CIOC from a cabinet also clears that assignment.


## [2.0.21] - 2026-10-13

### Added
- A completed cabinet on the session page can be marked uncomplete, which queues it for Upload.

### Fixed
- Generating a session, cabinet, or I&I report shows a loading window until the PDF is ready.


## [2.0.20] - 2026-10-09

### Fixed
- Cabinet equipment (power supplies, diodes, controllers, and the other lists) is saved as soon as it is added, and an older save cannot overwrite a newer one.
- Cabinet name, inspection checks, comments, node maintenance, and PM notes are saved when you leave the page, and a node import update is queued for Upload.
- Assigning a controller, switch, workstation, or CIOC to a cabinet uses the real equipment id and queues that assignment for Upload. Download still applies the newer row.

## [2.0.19] - 2026-10-09

### Fixed
- Double-clicking the Cabinet PM shortcut while it is already open brings that window back.
- Sign-in screen says Equipment and Controls Inc.

## [2.0.18] - 2026-10-09

### Fixed
- Closing the Cabinet PM window stops the app and releases port 3000 and the database file. Logout only signs out. Quit, on the login screen and in the header, stops the app the same way.

## [2.0.17] - 2026-10-09

### Fixed
- Saving cabinet readings or marking a cabinet complete now queues that cabinet for Upload. A Download no longer replaces local voltage readings with a blank cloud cabinet.
- Download keeps a tablet row only when that row is newer than the cloud. A newer cloud row replaces the tablet, including rows that were waiting to upload.

### Added
-


## [2.0.16] - 2026-10-08

### Added
- Dell dispatch can attach a TSR zip (or a log) when creating a request and on an existing request.

### Fixed
- Large PM session reports no longer fail after 3 minutes while Chrome is still printing the PDF.


## [2.0.15] - 2026-10-08

### Fixed
- Field tablets ship with DELL.env next to the app so Dell dispatch and warranty can sign in.


## [2.0.14] - 2026-10-02

### Fixed
- Sync keeps the newer whole-record edit. An older upload no longer replaces a newer cloud row, and Download does not overwrite a local change that has not been uploaded.
- Deleting a customer or node marks it deleted so the other tablets receive the delete.
- Normal sync no longer runs a second legacy Mongo pull after the server cursor pull.


## [2.0.13] - 2026-10-01

### Added
-


## [2.0.12] - 2026-09-28

### Added
-


## [2.0.11] - 2026-09-28

### Added
- After a successful in-app update, a 5-second countdown reloads the page so users see Cabinet PM has stopped; reopen from the desktop shortcut.
- ECI DeltaV icon on `CabinetPM.exe`, installer, and sign-in logo (`ECI_POWER_DELTAV-square.png` → `app-icon.ico`).

### Removed
- Sign-in test / “Dustin” line.


## [2.0.10] - 2026-09-28

### Added
- Test release to verify end-to-end in-app update from 2.0.9 (sign-in line confirms 2.0.10).


## [2.0.9] - 2026-09-28

### Added
- Sync page update flow: full-screen progress modal, success confirmation, and green “latest version” banner after check.
- Login screen confirms successful in-app update when the new version matches the pending install.

### Fixed
- Apply-update API returns feed version without redundant feed fetches; server waits longer before exit so the client can read the JSON response.


## [2.0.8] - 2026-09-25

### Added
-


## [2.0.7] - 2026-09-25

### Added
-


## [2.0.6] - 2026-09-25

### Added
-


## [2.0.5] - 2026-09-25

### Added
-


## [2.0.4] - 2026-09-25

### Added
-


## [2.0.3] - 2026-09-25

### Added
- Sign-in page shows “This is a test” so a tablet can confirm an in-app update


## [2.0.2] - 2026-09-25

### Added
- Dell Parts / HDD dispatch on customer profile (Needs request queue, submit wizard, open tracker) plus `/dispatches` and PM session Request shortcut
- Local `dell_dispatches` table (sync metadata) with SDSR sandbox submit that queues when CheckLogin is not ready
- Workstation Dell warranty cache on `sys_workstations` (ends / coverage / product / service level); customer profile loads from cache; **Refresh warranties** hits Dell again
- Dell dispatch auto-link: create/submit attaches to an existing TechDirect work order when one is already open, and drops denied local duplicates
- Dispatch status history and an on-site service snapshot (technician, parts tracking, Dell last-update time)
- Tablet update feed (`cabinet-pm.env` + `version.json`): online check on startup and Sync, then a one-click installer upgrade that does not replace the AppData database

### Fixed
- Dell inquiry status mapping for denied/duplicate work orders and pipe-separated DPS numbers
- System Registry (`/csv-tracking`) load: `/api/system-registry/imports` now uses one grouped count per table instead of seven queries per customer (sys_charms can be 80k+ rows)

### Known
- Appointment windows and “technician en route” text stay on dell.com — the Self-Dispatch inquiry API does not return that timeline


## [2.0.1] - 2026-06-25

### Added
- Cursor rules (`.cursor/rules/`), `AGENTS.md`, Obsidian vault starter, SemVer release scripts
- Sync: prune stale `change_log`, `synced=0`-only push changeset, batched sync-server commit

### Fixed
- Sync: registry import journal bloat causing 100k+ row push attempts
- Sync: MongoDB transaction abort on large commits


## [2.0.0] - 2026-06-18

### Added
- Phase 3 sync-server HTTP protocol (upload/commit/pull)
- UUID + soft-delete tombstones for synced tables
- Customer import bundle (FHX/registry)

[Unreleased]: https://github.com/Chperry23/IBSAPPNEW/compare/v2.0.23...develop
[2.0.0]: https://github.com/Chperry23/IBSAPPNEW/releases/tag/v2.0.0
[2.0.1]: https://github.com/Chperry23/IBSAPPNEW/compare/v2.0.0...v2.0.1
[2.0.2]: https://github.com/Chperry23/IBSAPPNEW/compare/v2.0.1...v2.0.2
[2.0.3]: https://github.com/Chperry23/IBSAPPNEW/compare/v2.0.2...v2.0.3
[2.0.4]: https://github.com/Chperry23/IBSAPPNEW/compare/v2.0.3...v2.0.4
[2.0.5]: https://github.com/Chperry23/IBSAPPNEW/compare/v2.0.4...v2.0.5
[2.0.6]: https://github.com/Chperry23/IBSAPPNEW/compare/v2.0.5...v2.0.6
[2.0.7]: https://github.com/Chperry23/IBSAPPNEW/compare/v2.0.6...v2.0.7
[2.0.8]: https://github.com/Chperry23/IBSAPPNEW/compare/v2.0.7...v2.0.8
[2.0.9]: https://github.com/Chperry23/IBSAPPNEW/compare/v2.0.8...v2.0.9
[2.0.10]: https://github.com/Chperry23/IBSAPPNEW/compare/v2.0.9...v2.0.10
[2.0.11]: https://github.com/Chperry23/IBSAPPNEW/compare/v2.0.10...v2.0.11
[2.0.12]: https://github.com/Chperry23/IBSAPPNEW/compare/v2.0.11...v2.0.12
[2.0.13]: https://github.com/Chperry23/IBSAPPNEW/compare/v2.0.12...v2.0.13
[2.0.14]: https://github.com/Chperry23/IBSAPPNEW/compare/v2.0.13...v2.0.14
[2.0.15]: https://github.com/Chperry23/IBSAPPNEW/compare/v2.0.14...v2.0.15
[2.0.16]: https://github.com/Chperry23/IBSAPPNEW/compare/v2.0.15...v2.0.16
[2.0.19]: https://github.com/Chperry23/IBSAPPNEW/compare/v2.0.18...v2.0.19
[2.0.18]: https://github.com/Chperry23/IBSAPPNEW/compare/v2.0.17...v2.0.18
[2.0.17]: https://github.com/Chperry23/IBSAPPNEW/compare/v2.0.16...v2.0.17
[2.0.21]: https://github.com/Chperry23/IBSAPPNEW/compare/v2.0.20...v2.0.21
[2.0.22]: https://github.com/Chperry23/IBSAPPNEW/compare/v2.0.21...v2.0.22
[2.0.23]: https://github.com/Chperry23/IBSAPPNEW/compare/v2.0.22...v2.0.23
