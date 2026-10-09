/**
 * Whole-record last-write-wins by edit time.
 * A newer cloud updated_at blocks an older upload. Deletes always apply.
 * Missing timestamps do not block (retry and legacy rows still commit).
 */

function parseTime(value) {
  if (value == null || value === '') return null;
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isFinite(t) ? t : null;
  }
  const t = new Date(value).getTime();
  return Number.isFinite(t) ? t : null;
}

function incomingLosesToCloud(incomingRow, cloudUpdatedAt) {
  if (!incomingRow) return false;
  if (incomingRow.deleted === 1 || incomingRow.deleted === true) return false;
  const cloud = parseTime(cloudUpdatedAt);
  const incoming = parseTime(incomingRow.updated_at);
  if (cloud == null || incoming == null) return false;
  return cloud > incoming;
}

/** True only when the tablet row is strictly newer than the cloud row. */
function localIsNewer(localUpdatedAt, cloudUpdatedAt) {
  const local = parseTime(localUpdatedAt);
  const cloud = parseTime(cloudUpdatedAt);
  if (local == null || cloud == null) return false;
  return local > cloud;
}

module.exports = { parseTime, incomingLosesToCloud, localIsNewer };
