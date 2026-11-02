/**
 * Replace one customer's rows in a registry table with the rows from a new import.
 * A stored row with exactly the same values is kept as is (same uuid, nothing to upload).
 * New rows are inserted and stored rows that are not in the import are soft-deleted,
 * so the cloud and other tablets get the removal.
 */
const { randomUUID } = require('crypto');
const { matchRowsByValues } = require('./registry-replace');

async function replaceCustomerRows(db, customerId, table, fields, incomingRows) {
  const stored = await db.prepare(
    `SELECT rowid AS row_key, ${fields.join(', ')} FROM ${table}
     WHERE customer_id = ? AND COALESCE(deleted, 0) != 1`
  ).all([customerId]);
  const { matched, toInsert, toRetire } = matchRowsByValues(stored, incomingRows, fields);

  const retireKeys = toRetire.map((r) => r.row_key).filter((k) => k != null);
  for (let i = 0; i < retireKeys.length; i += 500) {
    const slice = retireKeys.slice(i, i + 500);
    await db.prepare(
      `UPDATE ${table} SET deleted = 1, synced = 0, updated_at = CURRENT_TIMESTAMP
       WHERE rowid IN (${slice.map(() => '?').join(',')})`
    ).run(slice);
  }

  const cols = ['customer_id', ...fields, 'uuid', 'synced', 'deleted'];
  const insertSql =
    `INSERT INTO ${table} (${cols.join(', ')}, updated_at) ` +
    `VALUES (${cols.map(() => '?').join(', ')}, CURRENT_TIMESTAMP)`;
  let inserted = 0;
  let failed = 0;
  for (const row of toInsert) {
    try {
      await db.prepare(insertSql).run([
        customerId,
        ...fields.map((f) => (row[f] === undefined ? null : row[f])),
        randomUUID(),
        0,
        0,
      ]);
      inserted += 1;
    } catch (err) {
      failed += 1;
      console.error(`Error inserting ${table} row:`, err.message);
    }
  }

  return { unchanged: matched.length, inserted, removed: retireKeys.length, failed };
}

module.exports = { replaceCustomerRows };
