/**
 * Bump per-customer registry_version when sys_* data changes (import or manual add).
 */
const { v4: uuidv4 } = require('uuid');
const { REGISTRY_TABLES } = require('../services/sync-tables');
const { recordChangeForRow } = require('./change-journal');

async function bumpRegistryVersion(db, customerId) {
  if (customerId == null) return;
  await db
    .prepare(
      `UPDATE customers SET registry_version = COALESCE(registry_version, 0) + 1,
       synced = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?`
    )
    .run([customerId]);

  const customer = await db.prepare('SELECT * FROM customers WHERE id = ?').get([customerId]);
  if (customer?.uuid) {
    await recordChangeForRow(db, 'customers', customer, 'upsert');
  }
}

/**
 * After a registry import/update: make sure every row for the customer can upload.
 * Rows the import changed are already synced = 0. A row without a uuid was never
 * uploaded, so it gets one and is queued. Unchanged rows stay as they are, so an
 * import does not resend the whole registry to every tablet.
 * @returns {{ tables: number, rows: number }} rows waiting to upload for this customer
 */
async function markCustomerRegistryForSync(db, customerId) {
  if (customerId == null) return { tables: 0, rows: 0 };

  let rowCount = 0;
  for (const table of REGISTRY_TABLES) {
    const missing = await db
      .prepare(
        `SELECT rowid AS row_key FROM ${table}
         WHERE customer_id = ? AND (uuid IS NULL OR TRIM(uuid) = '')`
      )
      .all([customerId]);
    for (const row of missing) {
      await db
        .prepare(
          `UPDATE ${table} SET uuid = ?, synced = 0, updated_at = CURRENT_TIMESTAMP WHERE rowid = ?`
        )
        .run([uuidv4(), row.row_key]);
    }

    const pending = await db
      .prepare(
        `SELECT COUNT(*) AS c FROM ${table}
         WHERE customer_id = ? AND synced = 0 AND uuid IS NOT NULL AND TRIM(uuid) != ''`
      )
      .get([customerId]);
    rowCount += pending?.c || 0;
  }

  return { tables: REGISTRY_TABLES.length, rows: rowCount };
}

module.exports = { bumpRegistryVersion, markCustomerRegistryForSync };
