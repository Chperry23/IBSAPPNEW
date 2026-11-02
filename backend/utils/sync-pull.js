/**
 * Helpers for applying a page of cloud changes on the tablet.
 * Each change payload is the whole row, so only the last change for a row matters.
 */

const IGNORED_COMPARE_COLUMNS = new Set(['id', '_id', 'synced', 'device_id']);

/** Keep only the last change for each table + uuid, in server order. */
function latestChangesOnly(changes) {
  const list = Array.isArray(changes) ? changes : [];
  const lastIndex = new Map();
  list.forEach((change, index) => {
    if (!change?.uuid || !change?.table_name) return;
    lastIndex.set(`${change.table_name}|${change.uuid}`, index);
  });
  const kept = list.filter((change, index) => {
    if (!change?.uuid || !change?.table_name) return true;
    return lastIndex.get(`${change.table_name}|${change.uuid}`) === index;
  });
  return { kept, skipped: list.length - kept.length };
}

function sameValue(a, b) {
  if (a == null || b == null) return a == null && b == null;
  if (typeof a === 'object' || typeof b === 'object') {
    return JSON.stringify(a) === JSON.stringify(b);
  }
  return String(a) === String(b);
}

/**
 * True when every column the cloud sent already has the same value locally.
 * Columns the tablet does not have are ignored, the same way a write would drop them.
 */
function payloadMatchesLocal(localRow, payload) {
  if (!localRow || !payload) return false;
  let compared = 0;
  for (const [key, value] of Object.entries(payload)) {
    if (IGNORED_COMPARE_COLUMNS.has(key)) continue;
    if (!Object.prototype.hasOwnProperty.call(localRow, key)) continue;
    if (!sameValue(localRow[key], value)) return false;
    compared += 1;
  }
  return compared > 0;
}

module.exports = {
  latestChangesOnly,
  payloadMatchesLocal,
};
