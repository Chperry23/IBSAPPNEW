const ID_WORKSTATION = 1000000;
const ID_CONTROLLER = 2000000;

/** Normalize equipment names for duplicate matching (P1EIOC-1 === P1-EIOC-1). */
function normalizeNodeNameKey(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

function normalizeWorkstationNodeTypes(nodes) {
  for (const node of nodes) {
    if (node.node_category !== 'workstation' && Number(node.id) < ID_WORKSTATION) continue;
    if (Number(node.id) >= ID_CONTROLLER) continue;

    const type = String(node.node_type || '').trim();
    const model = String(node.model || '').toLowerCase();

    if (!type) {
      if (model.includes('non deltav') || model.includes('non-deltav') || model.includes('non dv')) {
        node.node_type = 'Non-DV Node';
      } else {
        node.node_type = 'Workstation';
      }
    } else if (
      type.toLowerCase().includes('non-dv') ||
      (model.includes('non deltav') || model.includes('non-deltav'))
    ) {
      node.node_type = 'Non-DV Node';
    }
  }
  return nodes;
}

function isRegistrySyntheticId(id) {
  const n = Number(id);
  return Number.isFinite(n) && n >= ID_WORKSTATION;
}

/** Drop legacy custom nodes when the same name already exists in the registry (any category). */
function dedupeRegistryOverCustomNodes(nodes) {
  const registryNames = new Set(
    nodes
      .filter((n) => isRegistrySyntheticId(n.id) || (n.node_category && n.node_category !== 'legacy'))
      .map((n) => normalizeNodeNameKey(n.node_name))
      .filter(Boolean)
  );

  return nodes.filter((n) => {
    const id = Number(n.id);
    // Keep registry / synthetic-id rows
    if (isRegistrySyntheticId(id)) return true;
    if (n.node_category && n.node_category !== 'legacy' && n.node_category !== 'custom') return true;
    const name = normalizeNodeNameKey(n.node_name);
    // Drop custom/legacy when a registry row already owns that name
    return !(name && registryNames.has(name));
  });
}

function namesAreExact(a, b) {
  const left = String(a || '').trim().toLowerCase();
  const right = String(b || '').trim().toLowerCase();
  return left !== '' && left === right;
}

function hasRealNodeName(name) {
  const text = String(name || '').trim();
  return Boolean(text) && !/^Node \d+$/i.test(text);
}

/**
 * Identity for a custom maintenance row.
 * The name saved on the visit wins. A legacy `nodes` row is used for model and
 * serial only when it is this customer and the same machine. Matching on id
 * alone pulls in other sites, because custom ids and the shared nodes table
 * overlap (Shell PE switches 3127–3227).
 */
function customNodeIdentity(maint, legacy, customerId) {
  const maintName = String(maint?.node_name || '').trim();
  const maintType = String(maint?.node_type || '').trim();
  const legacyName = String(legacy?.node_name || '').trim();
  const sameCustomer = legacy && Number(legacy.customer_id) === Number(customerId);
  const sameMachine = sameCustomer && (
    !hasRealNodeName(maintName) || normalizeNodeNameKey(maintName) === normalizeNodeNameKey(legacyName)
  );
  const trusted = sameMachine ? legacy : null;
  const nodeName = hasRealNodeName(maintName) ? maintName : (trusted ? legacyName : '');
  if (!hasRealNodeName(nodeName)) return null;
  return {
    id: maint.node_id,
    node_name: nodeName,
    node_type: maintType || (trusted && trusted.node_type) || 'Unknown',
    model: trusted ? trusted.model || null : null,
    serial: trusted ? trusted.serial || null : null,
    firmware: trusted ? trusted.firmware || null : null,
    version: trusted ? trusted.version || null : null,
    redundant: trusted ? trusted.redundant : null,
    customer_id: Number(customerId),
    assigned_cabinet_id: trusted ? trusted.assigned_cabinet_id || null : null,
    status: 'active',
    node_category: 'custom',
  };
}

function filterSessionExcludedNodes(nodes, excludedIds, excludedNameKeys = null) {
  if (!excludedIds?.size && !excludedNameKeys?.size) return nodes;
  return nodes.filter((n) => {
    if (excludedIds?.has(String(n.id))) return false;
    // A registry row is hidden only when that exact id was removed.
    // UTIL-OS3 must stay when UTIL_OS3 was the one removed.
    if (excludedNameKeys?.size && !isRegistrySyntheticId(n.id)) {
      const key = normalizeNodeNameKey(n.node_name);
      if (key && excludedNameKeys.has(key)) return false;
    }
    return true;
  });
}

function finalizeSessionNodeList(nodes, excludedIds, excludedNameKeys = null) {
  normalizeWorkstationNodeTypes(nodes);
  return filterSessionExcludedNodes(dedupeRegistryOverCustomNodes(nodes), excludedIds, excludedNameKeys);
}

function dedupeNodesForReport(nodes) {
  normalizeWorkstationNodeTypes(nodes);
  return dedupeRegistryOverCustomNodes(nodes);
}

/** Build report node list that honors session exclusions (deleted maintenance tombstones). */
function finalizeNodesForReport(nodes, excludedIds, excludedNameKeys = null) {
  return finalizeSessionNodeList(nodes, excludedIds, excludedNameKeys);
}

module.exports = {
  ID_WORKSTATION,
  ID_CONTROLLER,
  normalizeNodeNameKey,
  namesAreExact,
  hasRealNodeName,
  customNodeIdentity,
  normalizeWorkstationNodeTypes,
  dedupeRegistryOverCustomNodes,
  filterSessionExcludedNodes,
  finalizeSessionNodeList,
  dedupeNodesForReport,
  finalizeNodesForReport,
};
