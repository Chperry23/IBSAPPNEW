/**
 * A new system-registry file replaces the customer's live equipment.
 * UTIL_OS3 and UTIL-OS3 are the same machine for this match, so the existing
 * row is renamed instead of a second row being added. A name that is not in
 * the file is retired afterward. Session snapshots are a different table and
 * are not touched here.
 */

function normalizeRegistryNameKey(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

function pickRegistryRow(rows, incomingName, claimedIds) {
  const free = (row) => !claimedIds.has(String(row.id));
  const exact = rows.find((row) => free(row) && String(row.name) === String(incomingName));
  if (exact) return exact;

  const key = normalizeRegistryNameKey(incomingName);
  if (!key) return null;
  const candidates = rows.filter(
    (row) => free(row) && normalizeRegistryNameKey(row.name) === key
  );
  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    const aAssigned = a.assigned_cabinet_id ? 1 : 0;
    const bAssigned = b.assigned_cabinet_id ? 1 : 0;
    if (aAssigned !== bAssigned) return bAssigned - aAssigned;
    return Number(a.id) - Number(b.id);
  });
  return candidates[0];
}

/**
 * Prefer a live row. A soft-deleted row with the same name is reused so a
 * re-import after "delete registry" does not hit the unique name constraint.
 */
function pickReplacementRow(liveRows, retiredRows, incomingName, claimedIds) {
  const live = pickRegistryRow(liveRows, incomingName, claimedIds);
  if (live) return { row: live, revived: false };
  const retired = pickRegistryRow(retiredRows || [], incomingName, claimedIds);
  if (retired) return { row: retired, revived: true };
  return null;
}

function idsToRetire(rows, keptIds) {
  return rows
    .filter((row) => !keptIds.has(String(row.id)))
    .map((row) => row.id);
}

function registryText(value) {
  return value == null ? '' : String(value);
}

/** Blank and missing are the same; anything else must match exactly. */
function registryValueUnchanged(stored, incoming) {
  return registryText(stored) === registryText(incoming);
}

/**
 * Pair incoming rows with stored rows that have exactly the same values.
 * Matched stored rows are left alone (same uuid, nothing to upload).
 * Duplicates are paired one for one.
 */
function matchRowsByValues(storedRows, incomingRows, fields) {
  const keyOf = (row) => JSON.stringify(fields.map((f) => registryText(row[f])));
  const pool = new Map();
  for (const row of storedRows) {
    const key = keyOf(row);
    if (!pool.has(key)) pool.set(key, []);
    pool.get(key).push(row);
  }
  const matched = [];
  const toInsert = [];
  for (const row of incomingRows) {
    const bucket = pool.get(keyOf(row));
    if (bucket && bucket.length) matched.push(bucket.shift());
    else toInsert.push(row);
  }
  const toRetire = [];
  for (const bucket of pool.values()) toRetire.push(...bucket);
  return { matched, toInsert, toRetire };
}

module.exports = {
  normalizeRegistryNameKey,
  pickRegistryRow,
  pickReplacementRow,
  idsToRetire,
  registryValueUnchanged,
  matchRowsByValues,
};
