/**
 * Columns added in 3.0. Tablets on 2.0.x fail a whole download when a row
 * carries a column their database does not have, so uploads leave these out
 * while they are empty. Rows that use the new features still send them.
 */
const V3_COLUMNS = {
  sessions: [
    'scheduled_date',
    'prepared_by',
    'customer_signoff_name',
    'customer_signoff_title',
    'customer_signature',
    'customer_signed_at',
  ],
  customers: ['registry_imported_at'],
};

function withoutEmptyNewColumns(tableName, row) {
  const cols = V3_COLUMNS[tableName];
  if (!cols || !row) return row;
  let out = row;
  for (const col of cols) {
    if (!Object.prototype.hasOwnProperty.call(row, col)) continue;
    const value = row[col];
    if (value == null || value === '') {
      if (out === row) out = { ...row };
      delete out[col];
    }
  }
  return out;
}

module.exports = { V3_COLUMNS, withoutEmptyNewColumns };
