/**
 * Build app-icon.ico from ECI_POWER_DELTAV-square.png (exe + installer icon).
 *   node scripts/refresh-app-icon.js
 */
const fs = require('fs');
const path = require('path');
const os = require('os');

const root = path.resolve(__dirname, '..');
const png = path.join(root, 'ECI_POWER_DELTAV-square.png');
const ico = path.join(root, 'app-icon.ico');
const publicPng = path.join(root, 'frontend-react', 'public', 'eci-logo.png');

if (!fs.existsSync(png)) {
  console.error('Missing', png);
  process.exit(1);
}

async function squarePngBuffer(inputPath) {
  const sharp = require('sharp');
  const meta = await sharp(inputPath).metadata();
  const size = Math.max(meta.width || 0, meta.height || 0);
  return sharp(inputPath)
    .resize(size, size, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png()
    .toBuffer();
}

async function main() {
  const squareBuf = await squarePngBuffer(png);
  fs.writeFileSync(publicPng, squareBuf);

  const mod = require('png-to-ico');
  const pngToIco = mod.default || mod;
  const tmp = path.join(os.tmpdir(), 'cabinet-pm-icon-square.png');
  fs.writeFileSync(tmp, squareBuf);
  const buf = await pngToIco(tmp);
  fs.writeFileSync(ico, buf);
  try {
    fs.unlinkSync(tmp);
  } catch (_) {
    /* ignore */
  }
  console.log('Wrote', ico);
  console.log('Copied', publicPng);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
