/**
 * One-shot: verify dell_dispatches INSERT shape against live DB.
 * Usage: node scripts/test-dell-dispatch-insert.js
 */
const db = require('../backend/config/database');
const { syncFieldsForInsert } = require('../backend/utils/sync-write-helper');

(async () => {
  const sync = syncFieldsForInsert('dell_dispatches');
  const sql = `
      INSERT INTO dell_dispatches (
        customer_id, session_id, node_id, node_name, service_tag, product_line,
        part_number, part_description, part_qty, part_ppid, troubleshooting_note,
        primary_contact_name, primary_contact_phone, primary_contact_email,
        alternate_contact_name, alternate_contact_phone,
        ship_address_line1, ship_address_line2, ship_city, ship_state, ship_zip, ship_country, ship_timezone,
        reference_po, request_complete_care, request_return_to_depot, request_onsite_technician,
        branch_name, dell_customer_name, track, status,
        warranty_ends, warranty_in_coverage, created_by,
        uuid, synced, deleted, created_at, updated_at
      ) VALUES (
        ?,?,?,?,?,?,
        ?,?,?,?,?,
        ?,?,?,
        ?,?,
        ?,?,?,?,?,?,?,
        ?,?,?,?,
        ?,?,?,?,
        ?,?,?,
        ?,?,?,
        CURRENT_TIMESTAMP,CURRENT_TIMESTAMP
      )
    `;
  const params = [
    342, null, null, null, '7WQH7Y3', 'TEST',
    'TESTPART', 'desc', 1, null, 'note',
    'Cole', '724', 'cole.perry@eci.us',
    null, null,
    '8 Park Dr', '', 'Lawrence', 'PA', '15055', 'US', 'US/Eastern',
    null, 0, 0, 0,
    'Equipment & Controls', 'EMERSON PROCESS MANAGEMENT', 'Tier 1', 'draft',
    null, null, 'admin',
    sync.uuid, 0, 0,
  ];
  const q = (sql.match(/\?/g) || []).length;
  console.log({ questionMarks: q, params: params.length });
  try {
    const insert = await db.prepare(sql).run(params);
    console.log('INSERT OK id=', insert.lastInsertRowid);
    await db.prepare('DELETE FROM dell_dispatches WHERE id=?').run([insert.lastInsertRowid]);
    console.log('cleaned');
  } catch (e) {
    console.error('INSERT FAIL:', e.message);
  }
  process.exit(0);
})();
