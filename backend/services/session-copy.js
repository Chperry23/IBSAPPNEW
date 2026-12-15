/**
 * Copy the structure of one PM session into another: locations, cabinets with
 * readings cleared, equipment assignments, and optionally the equipment list.
 * Used by "New PM" (start from last PM) and "Duplicate".
 */
const { v4: uuidv4 } = require('uuid');
const db = require('../config/database');
const {
  copySessionExclusionTombstones,
  setSessionNodeScope,
} = require('../utils/session-node-scope');

// Cabinet JSON stores picker ids with a category offset; sys_* tables use raw ids.
const NODE_OFFSETS = {
  workstation: 1000000,
  controller: 2000000,
  switch: 3000000,
  cioc: 4000000,
};
const PRIORITY_TABLE = {
  controller: 'sys_controllers',
  cioc: 'sys_charms_io_cards',
  switch: 'sys_smart_switches',
  workstation: 'sys_workstations',
};
const ALL_SYS_TABLES = ['sys_controllers', 'sys_charms_io_cards', 'sys_smart_switches', 'sys_workstations'];

function parseJson(text, fallback) {
  if (text == null || text === '') return fallback;
  try {
    const value = JSON.parse(text);
    return value == null ? fallback : value;
  } catch (_) {
    return fallback;
  }
}

/** Keep labels and structure, clear the measured values. */
function clearReadings(list, fields) {
  if (!Array.isArray(list)) return [];
  return list.map((item) => {
    const next = { ...item, status: 'pass' };
    for (const f of fields) next[f] = '';
    return next;
  });
}

function resetInspection(text) {
  const source = parseJson(text, {});
  if (!source || typeof source !== 'object' || Array.isArray(source)) return {};
  const out = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === 'pass' || value === 'fail') out[key] = 'pass';
    else if (key.includes('notes') || key.includes('comment')) out[key] = '';
    else out[key] = value;
  }
  return out;
}

function rawIdForCategory(nodeId, category) {
  const offset = NODE_OFFSETS[category];
  const n = Number(nodeId);
  if (offset && n > offset) return n - offset;
  return n;
}

async function reassignNode(nodeId, cabinetId, category) {
  const rawId = rawIdForCategory(nodeId, category);
  const tables = PRIORITY_TABLE[category]
    ? [PRIORITY_TABLE[category], ...ALL_SYS_TABLES.filter((t) => t !== PRIORITY_TABLE[category])]
    : ALL_SYS_TABLES;
  for (const table of tables) {
    try {
      const r = await db.prepare(
        `UPDATE ${table} SET assigned_cabinet_id = ?, assigned_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP, synced = 0 WHERE id = ?`
      ).run([cabinetId, rawId]);
      if (r.changes > 0) return true;
    } catch (_) { /* table may be missing on old databases */ }
  }
  try {
    const r = await db.prepare(
      `UPDATE nodes SET assigned_cabinet_id = ?, assigned_at = CURRENT_TIMESTAMP,
         updated_at = CURRENT_TIMESTAMP, synced = 0 WHERE id = ?`
    ).run([cabinetId, nodeId]);
    return r.changes > 0;
  } catch (_) {
    return false;
  }
}

async function copyLocations(sourceId, destId) {
  const rows = await db.prepare(
    `SELECT * FROM cabinet_locations WHERE session_id = ? AND COALESCE(deleted, 0) = 0
     ORDER BY sort_order, location_name`
  ).all([sourceId]);
  const map = {};
  for (const loc of rows) {
    const id = uuidv4();
    map[loc.id] = id;
    await db.prepare(`
      INSERT INTO cabinet_locations
        (id, session_id, location_name, description, is_collapsed, sort_order, uuid, synced, deleted, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `).run([id, destId, loc.location_name, loc.description || '', loc.is_collapsed || 0, loc.sort_order || 0, uuidv4()]);
  }
  return { map, count: rows.length };
}

async function copyCabinets(sourceId, destId, locationMap) {
  const rows = await db.prepare(
    'SELECT * FROM cabinets WHERE pm_session_id = ? AND COALESCE(deleted, 0) = 0 ORDER BY created_at'
  ).all([sourceId]);
  let assignments = 0;
  for (const cab of rows) {
    const id = uuidv4();
    const dcFields = ['dc_reading'];
    await db.prepare(`
      INSERT INTO cabinets (
        id, pm_session_id, cabinet_name, cabinet_type, status,
        power_supplies, distribution_blocks, diodes, media_converters, power_injected_baseplates,
        network_equipment, inspection_data, controllers, workstations, location_id,
        rack_has_ups, rack_has_hmi, rack_has_kvm, rack_has_monitor,
        uuid, synced, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `).run([
      id,
      destId,
      cab.cabinet_name,
      cab.cabinet_type || 'cabinet',
      JSON.stringify(clearReadings(parseJson(cab.power_supplies, []), ['dc_reading', 'line_neutral', 'line_ground', 'neutral_ground'])),
      JSON.stringify(clearReadings(parseJson(cab.distribution_blocks, []), dcFields)),
      JSON.stringify(clearReadings(parseJson(cab.diodes, []), dcFields)),
      JSON.stringify(clearReadings(parseJson(cab.media_converters, []), dcFields)),
      JSON.stringify(clearReadings(parseJson(cab.power_injected_baseplates, []), dcFields)),
      cab.network_equipment,
      JSON.stringify(resetInspection(cab.inspection_data)),
      cab.controllers,
      cab.workstations || '[]',
      cab.location_id ? (locationMap[cab.location_id] || null) : null,
      cab.rack_has_ups || 0,
      cab.rack_has_hmi || 0,
      cab.rack_has_kvm || 0,
      cab.rack_has_monitor || 0,
      id,
    ]);

    const assigned = [
      ...parseJson(cab.controllers, []).map((n) => [n, n.node_category || 'controller']),
      ...parseJson(cab.workstations, []).map((n) => [n, n.node_category || 'workstation']),
    ];
    const net = parseJson(cab.network_equipment, []);
    const switches = Array.isArray(net) ? net : (net.switches || []);
    for (const sw of switches) assigned.push([sw, sw.node_category || 'switch']);
    for (const [node, category] of assigned) {
      if (node && node.node_id && await reassignNode(node.node_id, id, category)) assignments += 1;
    }
  }
  return { count: rows.length, assignments };
}

/**
 * @param {string} sourceId session to copy from
 * @param {string} destId new session (already inserted)
 * @param {{ cabinets?: boolean, equipment?: boolean, preparedBy?: boolean }} options
 */
async function copySessionStructure(sourceId, destId, { cabinets = true, equipment = true, preparedBy = false } = {}) {
  const source = await db.prepare('SELECT * FROM sessions WHERE id = ?').get([sourceId]);
  if (!source) throw Object.assign(new Error('Source session not found'), { status: 404 });

  const result = { locations: 0, cabinets: 0, assignments: 0, excludedNodes: 0, nodeScope: 'all' };
  if (cabinets) {
    const locations = await copyLocations(sourceId, destId);
    const cabs = await copyCabinets(sourceId, destId, locations.map);
    result.locations = locations.count;
    result.cabinets = cabs.count;
    result.assignments = cabs.assignments;
  }
  if (equipment) {
    const { copied } = await copySessionExclusionTombstones(sourceId, destId);
    result.excludedNodes = copied;
    result.nodeScope = source.node_scope === 'selected' || copied > 0 ? 'selected' : 'all';
  }
  await setSessionNodeScope(destId, result.nodeScope);
  if (preparedBy && source.prepared_by) {
    await db.prepare('UPDATE sessions SET prepared_by = ?, synced = 0 WHERE id = ?').run([source.prepared_by, destId]);
  }
  return result;
}

/** Previous PMs a new one can start from, newest first, with counts for the dialog. */
async function listStartOptions(customerId) {
  const sessions = await db.prepare(`
    SELECT s.id, s.session_name, s.status, s.created_at, s.completed_at, s.scheduled_date, s.prepared_by, s.node_scope,
      (SELECT COUNT(*) FROM cabinets c WHERE c.pm_session_id = s.id AND COALESCE(c.deleted, 0) = 0) AS cabinet_count,
      (SELECT COUNT(*) FROM cabinets c WHERE c.pm_session_id = s.id AND COALESCE(c.deleted, 0) = 0 AND c.cabinet_type = 'rack') AS rack_count,
      (SELECT COUNT(*) FROM cabinet_locations l WHERE l.session_id = s.id AND COALESCE(l.deleted, 0) = 0) AS location_count,
      (SELECT COUNT(*) FROM session_node_maintenance m WHERE m.session_id = s.id AND COALESCE(m.deleted, 0) = 1) AS excluded_count
    FROM sessions s
    WHERE s.customer_id = ? AND COALESCE(s.deleted, 0) = 0 AND COALESCE(s.session_type, 'pm') = 'pm'
    ORDER BY CASE WHEN s.status = 'completed' THEN 0 ELSE 1 END,
      COALESCE(s.completed_at, s.created_at) DESC
    LIMIT 25
  `).all([customerId]);

  const count = async (table) => {
    try {
      const row = await db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE customer_id = ? AND COALESCE(deleted, 0) = 0`).get([customerId]);
      return row?.n || 0;
    } catch (_) {
      return 0;
    }
  };
  // Same "last updated" the System Registry page shows.
  const lastImport = async () => {
    let latest = null;
    for (const table of ['sys_controllers', 'sys_charms_io_cards', 'sys_workstations', 'sys_smart_switches', 'sys_io_devices']) {
      try {
        const row = await db.prepare(`SELECT MAX(updated_at) AS at FROM ${table} WHERE customer_id = ?`).get([customerId]);
        if (row?.at && (!latest || String(row.at) > String(latest))) latest = row.at;
      } catch (_) { /* ignore */ }
    }
    return latest;
  };
  let importedAt = null;
  try {
    importedAt = (await db.prepare('SELECT registry_imported_at AS at FROM customers WHERE id = ?').get([customerId]))?.at || null;
  } catch (_) { /* column added by migration */ }
  const registry = {
    controllers: await count('sys_controllers'),
    ciocs: await count('sys_charms_io_cards'),
    workstations: await count('sys_workstations'),
    switches: await count('sys_smart_switches'),
    importedAt,
    lastUpdated: importedAt || await lastImport(),
  };
  registry.total = registry.controllers + registry.ciocs + registry.workstations + registry.switches;
  await addRegistryDiff(customerId, sessions);
  return { sessions, registry };
}

const nameKey = (name) => String(name || '').trim().toLowerCase();

/**
 * For each previous PM: controllers / CIOCs in today's registry that were in
 * none of its cabinets (`registry_new`), and ones its cabinets used that the
 * registry no longer has (`registry_gone`).
 */
async function addRegistryDiff(customerId, sessions) {
  if (!sessions.length) return;
  let registryNames = [];
  try {
    const rows = await db.prepare(`
      SELECT name FROM sys_controllers WHERE customer_id = ? AND COALESCE(deleted, 0) = 0
      UNION ALL
      SELECT name FROM sys_charms_io_cards WHERE customer_id = ? AND COALESCE(deleted, 0) = 0
    `).all([customerId, customerId]);
    registryNames = rows.map((r) => r.name).filter(Boolean);
  } catch (_) {
    return;
  }
  const registryKeys = new Set(registryNames.map(nameKey));
  const ids = sessions.map((s) => s.id);
  const ph = ids.map(() => '?').join(',');
  const cabinets = await db.prepare(
    `SELECT pm_session_id, controllers FROM cabinets WHERE pm_session_id IN (${ph}) AND COALESCE(deleted, 0) = 0`
  ).all(ids);
  const excluded = await db.prepare(
    `SELECT session_id, node_name FROM session_node_maintenance WHERE session_id IN (${ph}) AND COALESCE(deleted, 0) = 1`
  ).all(ids);

  for (const s of sessions) {
    const placed = new Map();
    for (const cab of cabinets) {
      if (cab.pm_session_id !== s.id) continue;
      for (const c of parseJson(cab.controllers, [])) {
        if (c && c.node_name) placed.set(nameKey(c.node_name), c.node_name);
      }
    }
    const skipped = new Set(excluded.filter((e) => e.session_id === s.id).map((e) => nameKey(e.node_name)));
    s.registry_new = registryNames
      .filter((n) => !placed.has(nameKey(n)) && !skipped.has(nameKey(n)) && !/-partner$/i.test(n))
      .sort((a, b) => a.localeCompare(b));
    s.registry_gone = [...placed.entries()]
      .filter(([key]) => !registryKeys.has(key))
      .map(([, name]) => name)
      .sort((a, b) => a.localeCompare(b));
  }
}

module.exports = { copySessionStructure, listStartOptions, clearReadings, resetInspection };
