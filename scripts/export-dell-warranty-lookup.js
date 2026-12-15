/**
 * Read-only warranty lookup for customers that have a system registry.
 * Writes a CSV. Does not update the database and does not sync.
 *
 *   node scripts/export-dell-warranty-lookup.js --db data/real-copy/cabinet_pm_tablet.db --out exports/dell-warranty-lookup.csv
 */
const fs = require('fs');
const path = require('path');
const sqlite3 = require('sqlite3');
const { lookupWarranty } = require('../backend/services/dell-warranty');

function arg(name) {
  const i = process.argv.indexOf(name);
  return i === -1 ? null : process.argv[i + 1] || null;
}

function isDellServiceTag(tag) {
  const t = String(tag || '').trim().toUpperCase();
  return /^[A-Z0-9]{5,10}$/.test(t);
}

function csvCell(value) {
  const text = value == null ? '' : String(value);
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

function dateOnly(value) {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value).slice(0, 10);
  return d.toISOString().slice(0, 10);
}

function statusOf(row) {
  if (!row) return 'Not found';
  if (row.invalid) return 'Invalid';
  if (row.inCoverage) return 'In warranty';
  if (row.warrantyEnds) return 'Expired';
  return 'No warranty on file';
}

async function lookupChunk(tags) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      return await lookupWarranty(tags);
    } catch (error) {
      lastError = error;
      const wait = attempt * 2000;
      console.error(`  chunk failed (${error.message}). retry in ${wait}ms`);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
  throw lastError;
}

async function main() {
  const dbPath = path.resolve(arg('--db') || path.join('data', 'real-copy', 'cabinet_pm_tablet.db'));
  const outPath = path.resolve(arg('--out') || path.join('exports', 'dell-warranty-lookup.csv'));
  if (!fs.existsSync(dbPath)) throw new Error(`Database not found: ${dbPath}`);

  const db = new sqlite3.Database(dbPath, sqlite3.OPEN_READONLY);
  const all = (sql, p = []) => new Promise((res, rej) => db.all(sql, p, (e, r) => (e ? rej(e) : res(r))));
  const rows = await all(`
    SELECT
      COALESCE(NULLIF(TRIM(c.alias), ''), NULLIF(TRIM(c.company_name), ''), c.name) AS customer_name,
      c.name AS customer_si_key,
      w.name AS computer_name,
      UPPER(TRIM(w.dell_service_tag_number)) AS service_tag
    FROM sys_workstations w
    JOIN customers c ON c.id = w.customer_id
    WHERE COALESCE(w.deleted, 0) = 0
      AND COALESCE(c.deleted, 0) = 0
      AND TRIM(COALESCE(w.dell_service_tag_number, '')) != ''
      AND (
        COALESCE(c.registry_version, 0) > 0
        OR EXISTS (SELECT 1 FROM sys_controllers sc WHERE sc.customer_id = c.id AND COALESCE(sc.deleted, 0) = 0)
        OR EXISTS (SELECT 1 FROM sys_workstations sw WHERE sw.customer_id = c.id AND COALESCE(sw.deleted, 0) = 0)
      )
    ORDER BY customer_name, w.name
  `);
  db.close();

  const tagged = rows.filter((r) => isDellServiceTag(r.service_tag));
  const skipped = rows.length - tagged.length;
  const unique = [...new Set(tagged.map((r) => r.service_tag))];
  console.log(`Computers with a tag: ${rows.length}. Dell-shaped tags: ${tagged.length} (${unique.length} unique). Skipped ${skipped} blanks like "NOT AVAILABLE".`);

  const byTag = new Map();
  for (let i = 0; i < unique.length; i += 100) {
    const chunk = unique.slice(i, i + 100);
    console.log(`Looking up ${i + 1}-${i + chunk.length} of ${unique.length}`);
    const found = await lookupChunk(chunk);
    for (const row of found) {
      if (row.serviceTag) byTag.set(String(row.serviceTag).toUpperCase(), row);
    }
    if (i + 100 < unique.length) await new Promise((r) => setTimeout(r, 500));
  }

  const header = ['customer_name', 'customer_si_key', 'computer_name', 'service_tag', 'warranty_status', 'warranty_expiry'];
  const lines = [header.join(',')];
  for (const row of tagged) {
    const warr = byTag.get(row.service_tag);
    lines.push([
      row.customer_name,
      row.customer_si_key,
      row.computer_name,
      row.service_tag,
      statusOf(warr),
      dateOnly(warr?.warrantyEnds),
    ].map(csvCell).join(','));
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, lines.join('\r\n') + '\r\n', 'utf8');

  let inW = 0, exp = 0, inv = 0, missing = 0, none = 0;
  for (const row of tagged) {
    const s = statusOf(byTag.get(row.service_tag));
    if (s === 'In warranty') inW++;
    else if (s === 'Expired') exp++;
    else if (s === 'Invalid') inv++;
    else if (s === 'Not found') missing++;
    else none++;
  }
  console.log(`Wrote ${outPath}`);
  console.log({ inWarranty: inW, expired: exp, invalid: inv, notFound: missing, noWarranty: none });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
