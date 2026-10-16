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

function idsToRetire(rows, keptIds) {
  return rows
    .filter((row) => !keptIds.has(String(row.id)))
    .map((row) => row.id);
}

module.exports = {
  normalizeRegistryNameKey,
  pickRegistryRow,
  idsToRetire,
};
