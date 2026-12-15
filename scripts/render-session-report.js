/**
 * Render a session report from a database without starting the tablet app.
 * The database is opened read-only; nothing is written to it.
 *
 *   node scripts/render-session-report.js --session <id> [--db <path>] [--out <file>] [--html]
 *   node scripts/render-session-report.js --find "Site Logs"      (list matching sessions)
 *
 * Default database: %APPDATA%\CabinetPM\cabinet_pm_tablet.db
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const sqlite3 = require('sqlite3');
const { loadSessionReportData } = require('../backend/services/pdf/sessionReportData');
const { renderSessionReport, pdfHeaderFooter } = require('../backend/services/pdf/sessionReport');
const { setOfflinePdfContent, withPdfPage, closePdfBrowser } = require('../backend/utils/chrome');

function arg(name) {
  const i = process.argv.indexOf(name);
  return i === -1 ? null : process.argv[i + 1] || null;
}

function openReadOnly(file) {
  const raw = new sqlite3.Database(file, sqlite3.OPEN_READONLY);
  const wrap = (sql) => ({
    get: (params = []) => new Promise((resolve, reject) => raw.get(sql, params, (e, row) => (e ? reject(e) : resolve(row)))),
    all: (params = []) => new Promise((resolve, reject) => raw.all(sql, params, (e, rows) => (e ? reject(e) : resolve(rows)))),
    run: () => Promise.reject(new Error('read-only report database')),
  });
  return { prepare: wrap, close: () => raw.close() };
}

async function main() {
  const dbPath = arg('--db') || path.join(process.env.APPDATA || os.homedir(), 'CabinetPM', 'cabinet_pm_tablet.db');
  if (!fs.existsSync(dbPath)) throw new Error(`Database not found: ${dbPath}`);
  const db = openReadOnly(dbPath);

  const find = arg('--find');
  if (find) {
    const rows = await db.prepare(`
      SELECT s.id, s.session_name, s.status, c.name AS customer,
        (SELECT COUNT(*) FROM cabinets cab WHERE cab.pm_session_id = s.id AND COALESCE(cab.deleted,0)=0) AS cabinets
      FROM sessions s LEFT JOIN customers c ON c.id = s.customer_id
      WHERE COALESCE(s.deleted,0)=0 AND (s.session_name LIKE ? OR c.name LIKE ?)
      ORDER BY s.created_at DESC LIMIT 25
    `).all([`%${find}%`, `%${find}%`]);
    rows.forEach((r) => console.log(`${r.id}  ${r.status.padEnd(9)} ${String(r.cabinets).padStart(3)} cab  ${r.customer} / ${r.session_name}`));
    db.close();
    return;
  }

  const sessionId = arg('--session');
  if (!sessionId) throw new Error('Pass --session <id> or --find <text>');
  const data = await loadSessionReportData(db, sessionId);
  db.close();
  if (!data) throw new Error(`Session not found: ${sessionId}`);

  const html = renderSessionReport(data);
  const out = path.resolve(arg('--out') || path.join('exports', `report-${sessionId.slice(0, 8)}.pdf`));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  if (process.argv.includes('--html')) {
    fs.writeFileSync(out.replace(/\.pdf$/i, '.html'), html);
  }

  // Same printer and options as the tablet app's Report PDF button.
  const pdf = await withPdfPage(async (page) => {
    await setOfflinePdfContent(page, html, 60000);
    return page.pdf({
      format: 'Letter',
      printBackground: true,
      ...pdfHeaderFooter({
        customerName: data.customer.displayName,
        sessionName: data.session.session_name,
        generatedAt: data.generatedAt,
        isDraft: data.session.status !== 'completed',
      }),
    });
  });
  await closePdfBrowser();
  fs.writeFileSync(out, pdf);
  console.log(`Wrote ${out} (${Math.round(pdf.length / 1024)} KB, ${data.cabinets.length} cabinets, ${data.maintenance.length} equipment rows, ${data.diagnostics.length} I/O errors)`);
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
