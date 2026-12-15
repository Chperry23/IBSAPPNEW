/**
 * Nodes hidden from a session (soft-deleted maintenance rows), shared by the
 * session routes and the session report.
 */
const { normalizeNodeNameKey } = require('./session-node-list');

const ID_WORKSTATION = 1000000;
const ID_CONTROLLER_BASE = 2000000;
const ID_SWITCH_BASE = 3000000;
const ID_CIOC_BASE = 4000000;

async function resolveNodeNameById(db, nodeId) {
  const id = Number(nodeId);
  if (!Number.isFinite(id)) return null;
  if (id >= ID_CIOC_BASE) {
    const r = await db.prepare('SELECT name FROM sys_charms_io_cards WHERE id = ?').get([id - ID_CIOC_BASE]);
    return r?.name || null;
  }
  if (id >= ID_SWITCH_BASE) {
    const r = await db.prepare('SELECT name FROM sys_smart_switches WHERE id = ?').get([id - ID_SWITCH_BASE]);
    return r?.name || null;
  }
  if (id >= ID_CONTROLLER_BASE) {
    const r = await db.prepare('SELECT name FROM sys_controllers WHERE id = ?').get([id - ID_CONTROLLER_BASE]);
    return r?.name || null;
  }
  if (id >= ID_WORKSTATION) {
    const r = await db.prepare('SELECT name FROM sys_workstations WHERE id = ?').get([id - ID_WORKSTATION]);
    return r?.name || null;
  }
  const legacy = await db.prepare('SELECT node_name FROM nodes WHERE id = ?').get([id]);
  return legacy?.node_name || null;
}

async function getSessionExcludedNodeIds(db, sessionId) {
  const rows = await db.prepare(
    `SELECT node_id FROM session_node_maintenance WHERE session_id = ? AND COALESCE(deleted, 0) = 1`
  ).all([sessionId]);
  return new Set(rows.map((r) => String(r.node_id)));
}

/**
 * Normalized name keys that should stay hidden from the session.
 * If any sibling with the same name is still active (deleted=0), do NOT exclude —
 * restore + duplicate-reconcile can leave a custom twin tombstoned while the
 * registry twin is active; excluding by name would hide the restored node.
 */
async function getSessionExcludedNameKeys(db, sessionId) {
  const rows = await db.prepare(
    `SELECT node_id, node_name, deleted FROM session_node_maintenance WHERE session_id = ?`
  ).all([sessionId]);
  const activeKeys = new Set();
  const deletedKeys = new Set();
  for (const row of rows) {
    let name = row.node_name;
    if (!name || !String(name).trim()) {
      if (Number(row.deleted) === 1) {
        name = await resolveNodeNameById(db, row.node_id);
      } else {
        continue;
      }
    }
    const key = normalizeNodeNameKey(name);
    if (!key) continue;
    if (Number(row.deleted) === 1) deletedKeys.add(key);
    else activeKeys.add(key);
  }
  const keys = new Set();
  for (const key of deletedKeys) {
    if (!activeKeys.has(key)) keys.add(key);
  }
  return keys;
}

async function getSessionExcludedControllerNames(db, sessionId) {
  const nameKeys = await getSessionExcludedNameKeys(db, sessionId);
  const rows = await db.prepare(
    `SELECT DISTINCT TRIM(node_name) as node_name
     FROM session_node_maintenance
     WHERE session_id = ? AND COALESCE(deleted, 0) = 1
       AND node_name IS NOT NULL AND TRIM(node_name) != ''`
  ).all([sessionId]);
  const names = new Set();
  for (const row of rows) {
    const raw = String(row.node_name).trim().toLowerCase();
    const key = normalizeNodeNameKey(row.node_name);
    // Skip names that still have an active sibling in the session
    if (key && !nameKeys.has(key)) continue;
    if (raw) names.add(raw);
  }

  const idOnly = await db.prepare(
    `SELECT node_id FROM session_node_maintenance
     WHERE session_id = ? AND COALESCE(deleted, 0) = 1
       AND (node_name IS NULL OR TRIM(node_name) = '')`
  ).all([sessionId]);
  for (const row of idOnly) {
    const name = await resolveNodeNameById(db, row.node_id);
    if (!name) continue;
    const key = normalizeNodeNameKey(name);
    if (key && !nameKeys.has(key)) continue;
    names.add(name.trim().toLowerCase());
  }
  names._keys = nameKeys;
  return names;
}

function isControllerNameExcluded(controllerName, excludedNames) {
  const raw = String(controllerName || '').trim().toLowerCase();
  if (!raw) return false;
  if (excludedNames.has(raw)) return true;
  const key = normalizeNodeNameKey(raw);
  return Boolean(key && excludedNames._keys?.has(key));
}

module.exports = {
  ID_WORKSTATION,
  ID_CONTROLLER_BASE,
  ID_SWITCH_BASE,
  ID_CIOC_BASE,
  resolveNodeNameById,
  getSessionExcludedNodeIds,
  getSessionExcludedNameKeys,
  getSessionExcludedControllerNames,
  isControllerNameExcluded,
};
