/**
 * Bundle sync-server tablet HTTP feed files for the master (172.16.10.124).
 * Copy the output folder onto the master app, then restart the sync service.
 */
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const out = path.join(root, 'dist', 'sync-tablet-updates-patch');

const files = [
  ['sync-server/routes/tablet-updates.js', 'sync-server/routes/tablet-updates.js'],
  ['sync-server/config.js', 'sync-server/config.js'],
  ['sync-server/server.js', 'sync-server/server.js'],
];

const readme = `# Apply on master (172.16.10.124)

The sync API on port 3090 is running **without** the tablet HTTP update routes.
Tablets get HTTP 404 on \`/tablet-updates/version.json\` until this patch is applied.

## Steps (on the master server)

1. Stop the Cabinet PM sync service (or the node process on port 3090).
2. Copy these files into the master app root (same tree as your live sync-server), overwriting:
   - \`sync-server/routes/tablet-updates.js\`
   - \`sync-server/config.js\`
   - \`sync-server/server.js\`
3. Optional but recommended — set env before start:
   \`TABLET_UPDATES_DIR=C:\\CabinetPm\\Updates\`
4. Start the sync service again.
5. Verify in a browser on the master:
   \`http://localhost:3090/tablet-updates/version.json\`
   should return JSON with \`"version": "2.0.9"\` (or whatever you published).

Tablets use \`CABINET_PM_UPDATE_URL=http://172.16.10.124:3090/tablet-updates\` (Launch-CabinetPM.vbs sets this).

Bundled from Cole's PC: ${new Date().toISOString()}
`;

function rmrf(p) {
  if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
}

rmrf(out);
for (const [srcRel, destRel] of files) {
  const src = path.join(root, srcRel);
  const dest = path.join(out, destRel);
  if (!fs.existsSync(src)) {
    console.error('Missing', src);
    process.exit(1);
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}
fs.writeFileSync(path.join(out, 'README-APPLY-ON-MASTER.txt'), readme, 'utf8');
console.log('Patch staged:', out);
