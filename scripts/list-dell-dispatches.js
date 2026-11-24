const sqlite3 = require('sqlite3');
const db = new sqlite3.Database('data/cabinet_pm_tablet.db');

function all(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
  });
}

(async () => {
  const rows = await all(`
    SELECT id, customer_id, service_tag, part_number, status, dps_number, work_order,
           dell_last_error, dell_status_raw, submitted_at, updated_at, created_at
    FROM dell_dispatches
    WHERE COALESCE(deleted,0)=0
    ORDER BY id DESC
    LIMIT 15
  `);
  console.log('dispatches', JSON.stringify(rows, null, 2));
  const atts = await all(`
    SELECT id, dispatch_id, filename, mime_type, file_path, description
    FROM dell_dispatch_attachments
    ORDER BY id DESC
    LIMIT 30
  `);
  console.log('attachments', JSON.stringify(atts, null, 2));
  db.close();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
