# Cabinet PM tablet updates

Field tablets keep their SQLite database in `%APPDATA%\CabinetPM\`. The installer replaces program files only. Schema changes apply on the next launch through `backend/config/init-db.js`.

## Configure a tablet

Copy `cabinet-pm.env.example` to **one** of:

- Beside `CabinetPM.exe` (the install folder)
- `%APPDATA%\CabinetPM\cabinet-pm.env` (preferred — survives upgrades; wins if both exist)

Set `CABINET_PM_UPDATE_URL` to the **folder** that contains `version.json` (do not include the filename).

### Office share

```
CABINET_PM_UPDATE_URL=\\office-server\share\CabinetPM\updates
```

`version.json` can use a filename for `installerUrl` (for example `CabinetPM-Setup-2.0.2.exe`) sitting in that same folder.

### GitHub Releases

Host `version.json` somewhere the tablet can GET it, and set `installerUrl` to the **full HTTPS** asset URL:

```json
{
  "version": "2.0.2",
  "buildId": "2.0.2-abc",
  "notes": "What changed",
  "installerUrl": "https://github.com/Chperry23/IBSAPPNEW/releases/download/v2.0.2/CabinetPM-Setup-2.0.2.exe"
}
```

```
CABINET_PM_UPDATE_URL=https://raw.githubusercontent.com/ORG/REPO/main/updates
```

(or any HTTPS folder that serves `version.json`).

## What the tablet does

When the tablet is online it checks the feed on startup (banner) and again on the Sync page (including after a successful cloud sync). If a newer version is listed, **Install update** downloads the setup exe and runs Inno Setup quietly (`/VERYSILENT`). Cabinet PM closes so the installer can replace files. Reopen the app when the installer finishes. The AppData database is not replaced.

Offline or a missing feed is a quiet skip — work continues.

## Publish a build

1. `npm run version:patch` (or minor/major) when you want a new semver.
2. `npm run build:frontend && npm run build:exe && npm run build:installer`
   - Needs [Inno Setup 6](https://jrsoftware.org/isinfo.php) (`ISCC.exe`). Set `INNO_SETUP_PATH` if it is not in the default Program Files folder.
3. Publish the feed:

```
node scripts/publish-tablet-update.js --out \\office-server\share\CabinetPM\updates --notes "Short release notes"
```

**Office master (`172.16.10.124`):** From the repo root (same as 2.0.2 / 2.0.3):

```bat
scripts\publish-office-update.bat --notes "Short release notes"
```

That runs `net use \\172.16.10.124\CabinetPm /user:172.16.10.124\emerson` (password prompt), then copies `version.json` + the newest `CabinetPM-Setup-*.exe` into `\\172.16.10.124\CabinetPm\Updates`.

Manual equivalent:

```bat
%SystemRoot%\System32\net.exe use \\172.16.10.124\CabinetPm /user:172.16.10.124\emerson *
node scripts/publish-tablet-update.js --out \\172.16.10.124\CabinetPm\Updates --notes "Short release notes"
```

If login fails after a bad attempt: `%SystemRoot%\System32\net.exe use \\172.16.10.124\CabinetPm /delete /y` then try again.

Optional password file (gitignored): copy `scripts/publish-office-secrets.bat.example` to `scripts/publish-office-secrets.bat` so `publish-office-update.bat` does not prompt.

### HTTP 404 on `http://172.16.10.124:3090/tablet-updates/version.json`

The **files on the share are fine**; the sync service on the master must expose the HTTP feed. If `/health` works but `/tablet-updates/version.json` is 404, the master is still on an old sync-server without that route.

From this PC (after share login):

```bat
scripts\copy-sync-tablet-updates-patch-to-share.bat
```

On **172.16.10.124**, apply `\\172.16.10.124\CabinetPm\Updates\sync-tablet-updates-patch\README-APPLY-ON-MASTER.txt` (copy the three `sync-server` files, set `TABLET_UPDATES_DIR=C:\CabinetPm\Updates` if needed, restart the sync service). Then open `http://localhost:3090/tablet-updates/version.json` on the master — it should show your published version.

For GitHub, upload `dist/installer/CabinetPM-Setup-<version>.exe` to the release, then publish `version.json` with `--installer-url` set to that asset URL (the exe is still copied next to `version.json` for a local/UNC copy).

Do not put the live tablet database in the update folder.
