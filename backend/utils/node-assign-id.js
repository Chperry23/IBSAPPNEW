/**
 * PM screens use offset node ids:
 * workstation +1_000_000, controller +2_000_000, controller partner +2_100_000,
 * switch +3_000_000, CIOC +4_000_000, CIOC partner +4_100_000.
 * sys_* tables store the raw integer id.
 *
 * Partner ids only occupy the 100_000 numbers above each base. A 1_000_000-wide
 * partner window would swallow real controller ids (and the switch range).
 */
const BANDS = [
  { category: 'cioc', base: 4000000, partner: 4100000 },
  { category: 'controller', base: 2000000, partner: 2100000 },
  { category: 'switch', base: 3000000, partner: null },
  { category: 'workstation', base: 1000000, partner: null },
];

function candidateRawIds(nodeId, nodeCategory) {
  const id = Number(nodeId);
  const ids = [];
  const add = (value) => {
    if (value == null || value === '') return;
    if (!ids.some((existing) => String(existing) === String(value))) ids.push(value);
  };
  if (!Number.isFinite(id)) {
    add(nodeId);
    return ids;
  }

  const bands = nodeCategory ? BANDS.filter((band) => band.category === nodeCategory) : BANDS;
  for (const band of bands) {
    if (band.partner != null && id >= band.partner && id < band.partner + 100000) {
      add(id - band.partner);
    }
    if (id >= band.base && id < band.base + 1000000) {
      add(id - band.base);
    }
  }
  add(id);
  return ids;
}

function resolveRegistryRowId(nodeId, nodeCategory) {
  const ids = candidateRawIds(nodeId, nodeCategory);
  const id = Number(nodeId);
  let category = nodeCategory || null;
  if (!category && Number.isFinite(id)) {
    const hit = BANDS.find((band) => id >= band.base && id < band.base + 1000000);
    category = hit ? hit.category : null;
  }
  return { rawId: ids[0], category };
}

module.exports = { resolveRegistryRowId, candidateRawIds, BANDS };
