/**
 * Everything the session PDF needs, loaded from SQLite in one place.
 * Takes the database as an argument so the same loader serves the tablet
 * route and the offline render script (read-only database copy).
 */
const { generateRiskAssessment } = require('../../utils/risk-assessment');
const { getDefaultPerformanceType } = require('../../utils/controllerType');
const { finalizeNodesForReport, customNodeIdentity, normalizeNodeNameKey } = require('../../utils/session-node-list');
const { parsePeople, displayNameFromUsername } = require('../../utils/session-people');
const { compareWithPrevious, findPreviousSessionId } = require('./reportTrends');
const {
  ID_WORKSTATION,
  ID_CONTROLLER_BASE,
  ID_SWITCH_BASE,
  ID_CIOC_BASE,
  getSessionExcludedNodeIds,
  getSessionExcludedNameKeys,
  getSessionExcludedControllerNames,
  isControllerNameExcluded,
} = require('../../utils/session-exclusions');

/** JSON column to array; a damaged blob becomes an empty list instead of failing the report. */
function parseList(value) {
  if (Array.isArray(value)) return value;
  if (value == null || value === '') return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

function maintenanceDetailScore(row) {
  if (!row) return -1;
  let score = 0;
  for (const key of ['notes', 'free_time', 'performance_value']) {
    if (row[key] != null && String(row[key]).trim()) score += 2;
  }
  return score;
}

function parseObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (value == null || value === '') return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (_) {
    return {};
  }
}

async function safeAll(db, sql, params) {
  try {
    return await db.prepare(sql).all(params);
  } catch (_) {
    return [];
  }
}

async function safeGet(db, sql, params) {
  try {
    return await db.prepare(sql).get(params);
  } catch (_) {
    return null;
  }
}

/** One query for every legacy node id referenced by cabinet controller slots. */
async function loadLegacyNodes(db, rows) {
  const ids = new Set();
  for (const row of rows) {
    for (const ctrl of parseList(row.controllers)) {
      const id = Number(ctrl?.node_id);
      if (Number.isInteger(id) && id > 0) ids.add(id);
    }
  }
  if (!ids.size) return new Map();
  const list = [...ids];
  const byId = new Map();
  for (let i = 0; i < list.length; i += 500) {
    const chunk = list.slice(i, i + 500);
    const found = await safeAll(
      db,
      `SELECT id, node_name, model, serial, firmware, node_type FROM nodes WHERE id IN (${chunk.map(() => '?').join(',')})`,
      chunk
    );
    for (const node of found) byId.set(Number(node.id), node);
  }
  return byId;
}

function buildCabinet(row, legacyNodes) {
  const controllers = parseList(row.controllers).map((ctrl) => {
    const node = legacyNodes.get(Number(ctrl?.node_id));
    if (!node) return ctrl;
    const stored = String(ctrl?.node_name || ctrl?.name || '').trim();
    const legacyName = String(node.node_name || '').trim();
    // Cabinet JSON already has the name the tech saved. A shared nodes.id must
    // not replace it with a different machine.
    if (stored && legacyName && normalizeNodeNameKey(stored) !== normalizeNodeNameKey(legacyName)) {
      return ctrl;
    }
    return {
      ...ctrl,
      node_name: node.node_name || ctrl.node_name,
      model: node.model || ctrl.model,
      serial: node.serial || ctrl.serial,
      firmware: node.firmware || ctrl.firmware,
      node_type: node.node_type || ctrl.node_type,
    };
  });
  const inspection = parseObject(row.inspection_data);
  if (row.comments && String(row.comments).trim() && !inspection.comments) {
    inspection.comments = row.comments;
  }
  return {
    ...row,
    cabinet_type: row.cabinet_type || 'cabinet',
    power_supplies: parseList(row.power_supplies),
    distribution_blocks: parseList(row.distribution_blocks),
    diodes: parseList(row.diodes),
    media_converters: parseList(row.media_converters),
    power_injected_baseplates: parseList(row.power_injected_baseplates),
    network_equipment: parseList(row.network_equipment),
    controllers,
    workstations: parseList(row.workstations),
    inspection,
    comments: row.comments || '',
    rack_has_ups: Boolean(row.rack_has_ups),
    rack_has_hmi: Boolean(row.rack_has_hmi),
    rack_has_kvm: Boolean(row.rack_has_kvm),
    rack_has_monitor: Boolean(row.rack_has_monitor),
  };
}

async function loadMaintenance(db, session, sessionId) {
  if (!session.customer_id) return [];
  const customerId = session.customer_id;
  const maintenanceRows = await safeAll(db, `
    SELECT node_id, node_name, node_type, is_custom_node,
           dv_checked, os_checked, macafee_checked, free_time, redundancy_checked, cold_restart_checked,
           has_io_errors, hdd_replaced, performance_type, performance_value, hf_updated,
           firmware_updated_checked, notes, completed
    FROM session_node_maintenance WHERE session_id = ? AND COALESCE(deleted, 0) != 1
  `, [sessionId]);

  const nodes = [];
  const ws = await safeAll(db, `SELECT id, name as node_name, type as node_type, model, dell_service_tag_number as serial FROM sys_workstations WHERE customer_id = ? AND (deleted IS NULL OR deleted = 0)`, [customerId]);
  ws.forEach((n) => { n.id = ID_WORKSTATION + n.id; });
  const ctrl = await safeAll(db, `SELECT id, name as node_name, 'Controller' as node_type, model, serial_number as serial, redundant, partner_serial_number FROM sys_controllers WHERE customer_id = ? AND (deleted IS NULL OR deleted = 0)`, [customerId]);
  ctrl.forEach((n) => { n.id = ID_CONTROLLER_BASE + n.id; });
  const sw = await safeAll(db, `SELECT id, name as node_name, 'Smart Network Devices' as node_type, model, serial_number as serial, software_revision as firmware FROM sys_smart_switches WHERE customer_id = ? AND (deleted IS NULL OR deleted = 0)`, [customerId]);
  sw.forEach((n) => { n.id = ID_SWITCH_BASE + n.id; });
  const cioc = await safeAll(db, `SELECT id, name as node_name, CASE WHEN LOWER(name) LIKE '%csls%' OR LOWER(name) LIKE '%charms logic solver%' OR LOWER(name) LIKE '%smart logic solver%' OR LOWER(model) LIKE '%csls%' OR LOWER(model) LIKE '%logic solver%' THEN 'CSLS' ELSE 'CIOC' END as node_type, model, serial_number as serial FROM sys_charms_io_cards WHERE customer_id = ? AND (deleted IS NULL OR deleted = 0)`, [customerId]);
  cioc.forEach((n) => { n.id = ID_CIOC_BASE + n.id; });
  nodes.push(...ws, ...ctrl, ...sw, ...cioc);

  const customRows = await safeAll(db, `
    SELECT m.node_id, m.node_name, m.node_type,
           n.customer_id AS legacy_customer_id, n.node_name AS legacy_name, n.node_type AS legacy_type,
           n.model, n.serial, n.firmware, n.version, n.redundant, n.assigned_cabinet_id
    FROM session_node_maintenance m
    LEFT JOIN nodes n ON n.id = m.node_id AND COALESCE(n.deleted, 0) = 0
    WHERE m.session_id = ? AND m.is_custom_node = 1 AND COALESCE(m.deleted, 0) != 1
  `, [sessionId]);
  const existingIds = new Set(nodes.map((n) => String(n.id)));
  const listedNames = new Set(nodes.map((n) => normalizeNodeNameKey(n.node_name)).filter(Boolean));
  for (const row of customRows) {
    const cn = customNodeIdentity({
      node_id: row.node_id,
      node_name: row.node_name,
      node_type: row.node_type,
    }, row.legacy_name ? {
      customer_id: row.legacy_customer_id,
      node_name: row.legacy_name,
      node_type: row.legacy_type,
      model: row.model,
      serial: row.serial,
      firmware: row.firmware,
      version: row.version,
      redundant: row.redundant,
      assigned_cabinet_id: row.assigned_cabinet_id,
    } : null, customerId);
    if (!cn || existingIds.has(String(cn.id))) continue;
    const key = normalizeNodeNameKey(cn.node_name);
    if (key && listedNames.has(key)) continue;
    nodes.push(cn);
    existingIds.add(String(cn.id));
    if (key) listedNames.add(key);
  }
  // Rows for machines no longer in the registry keep the name saved on the visit.
  // Skip a second copy when the live registry row with that name is already listed.
  for (const m of maintenanceRows) {
    if (existingIds.has(String(m.node_id))) continue;
    const storedName = String(m.node_name || '').trim();
    if (!storedName || /^Node \d+$/i.test(storedName)) continue;
    const key = normalizeNodeNameKey(storedName);
    if (key && listedNames.has(key)) continue;
    nodes.push({ id: m.node_id, node_name: storedName, node_type: m.node_type || 'Unknown', model: null, serial: null });
    existingIds.add(String(m.node_id));
    if (key) listedNames.add(key);
  }

  const excludedIds = await getSessionExcludedNodeIds(db, sessionId);
  const excludedNameKeys = await getSessionExcludedNameKeys(db, sessionId);
  const reportNodes = finalizeNodesForReport(nodes, excludedIds, excludedNameKeys);
  const maintByNode = {};
  const maintByName = new Map();
  maintenanceRows.forEach((m) => {
    maintByNode[m.node_id] = m;
    const key = normalizeNodeNameKey(m.node_name);
    if (!key) return;
    const prev = maintByName.get(key);
    if (!prev || maintenanceDetailScore(m) > maintenanceDetailScore(prev)) maintByName.set(key, m);
  });

  return reportNodes.map((n) => {
    let m = maintByNode[n.id];
    const named = maintByName.get(normalizeNodeNameKey(n.node_name));
    if (named && maintenanceDetailScore(named) > maintenanceDetailScore(m)) m = named;
    const storedType = m?.performance_type || null;
    const storedValue = m?.performance_value ?? null;
    // Infer the scale when missing, or when a 1-5 value was stored as free time (perf index scale).
    let performanceType = storedType || 'free_time';
    if (!storedType || (storedType === 'free_time' && storedValue >= 1 && storedValue <= 5)) {
      const inferred = getDefaultPerformanceType(n);
      if (inferred) performanceType = inferred;
    }
    return {
      ...n,
      serial: n.serial ?? null,
      is_custom_node: Boolean(m?.is_custom_node),
      dv_checked: Boolean(m?.dv_checked),
      os_checked: Boolean(m?.os_checked),
      macafee_checked: Boolean(m?.macafee_checked),
      free_time: m?.free_time || '',
      redundancy_checked: Boolean(m?.redundancy_checked),
      cold_restart_checked: Boolean(m?.cold_restart_checked),
      has_io_errors: m === undefined || m.has_io_errors == null ? true : Boolean(Number(m.has_io_errors)),
      hdd_replaced: Boolean(m?.hdd_replaced),
      performance_type: performanceType,
      performance_value: storedValue,
      hf_updated: Boolean(m?.hf_updated),
      firmware_updated_checked: Boolean(m?.firmware_updated_checked),
      notes: m?.notes || '',
      completed: Boolean(m?.completed),
      has_maintenance_row: m !== undefined,
    };
  });
}

async function loadIoSubsystem(db, customerId, errorCount) {
  if (!customerId) return null;
  const cardRow = await safeGet(db, 'SELECT COALESCE(SUM(channel_count), 0) as total_channels FROM sys_cards WHERE customer_id = ?', [customerId]);
  const charmRow = await safeGet(db, `
    SELECT COUNT(*) as charm_count FROM sys_charms
    WHERE customer_id = ?
      AND (deleted IS NULL OR deleted = 0)
      AND model IS NOT NULL AND TRIM(model) != ''
      AND LOWER(TRIM(model)) NOT IN (
        'not available','no charm','none','undefined',
        'sis_chmio_undefined_charm','undefined_charm','uninstalled'
      )
      AND LOWER(TRIM(model)) NOT LIKE '%undefined_charm%'
      AND LOWER(TRIM(model)) NOT LIKE '%no charm%'
  `, [customerId]);
  const cardChannels = Number(cardRow?.total_channels) || 0;
  const charmCount = Number(charmRow?.charm_count) || 0;
  const totalChannels = cardChannels + charmCount;
  if (totalChannels <= 0) return null;
  return { totalChannels, cardChannels, charmCount, totalErrors: errorCount };
}

/** People picked on the session; older sessions fall back to the login that created them. */
function preparedByNames(session) {
  const picked = parsePeople(session.prepared_by);
  if (picked.length) return picked;
  const fromLogin = displayNameFromUsername(session.created_by);
  return fromLogin ? [fromLogin] : [];
}

/**
 * @returns {Promise<object|null>} null when the session does not exist
 */
async function loadSessionReportData(db, sessionId, { now = new Date(), withPrevious = true } = {}) {
  const session = await safeGet(db, `
    SELECT s.*, c.name as customer_name, c.alias as customer_alias, c.location as customer_location,
           u.username as created_by
    FROM sessions s
    LEFT JOIN customers c ON s.customer_id = c.id
    LEFT JOIN users u ON s.user_id = u.id
    WHERE s.id = ?
  `, [sessionId]);
  if (!session) return null;

  const cabinetRows = await safeAll(db, `
    SELECT c.* FROM cabinets c
    WHERE c.pm_session_id = ? AND COALESCE(c.deleted, 0) = 0
    ORDER BY c.created_at
  `, [sessionId]);
  const legacyNodes = await loadLegacyNodes(db, cabinetRows);
  const cabinets = cabinetRows.map((row) => buildCabinet(row, legacyNodes));

  const locations = await safeAll(db, `
    SELECT id, location_name, description, sort_order FROM cabinet_locations
    WHERE session_id = ? AND COALESCE(deleted, 0) = 0
    ORDER BY sort_order, location_name
  `, [sessionId]);

  const maintenance = await loadMaintenance(db, session, sessionId);

  const excludedNames = await getSessionExcludedControllerNames(db, sessionId);
  const diagnosticsRaw = await safeAll(db, `
    SELECT * FROM session_diagnostics WHERE session_id = ? AND (deleted IS NULL OR deleted = 0)
    ORDER BY controller_name, card_number, channel_number
  `, [sessionId]);
  const diagnostics = diagnosticsRaw.filter(
    (d) => d.error_type !== 'io_card_slot' && !isControllerNameExcluded(d.controller_name, excludedNames)
  );

  const pmNotes = await safeGet(db, `
    SELECT * FROM session_pm_notes WHERE session_id = ? AND (deleted IS NULL OR deleted = 0) LIMIT 1
  `, [sessionId]);

  const customErrorTypeRows = await safeAll(db, `SELECT id, label FROM custom_io_error_types WHERE (deleted IS NULL OR deleted = 0) ORDER BY id`, []);
  const customErrorLabels = {};
  customErrorTypeRows.forEach((r) => { customErrorLabels[`custom_${r.id}`] = r.label; });

  const ioSubsystem = await loadIoSubsystem(db, session.customer_id, diagnostics.length);
  const risk = generateRiskAssessment(cabinets, maintenance);
  const photos = await loadCabinetPhotos(db, cabinets.map((c) => c.id));
  const openDispatches = await safeAll(db, `
    SELECT node_name, service_tag, part_number, part_description, status, dps_number, created_at
    FROM dell_dispatches
    WHERE customer_id = ? AND COALESCE(deleted, 0) = 0
      AND status IN ('draft', 'queued', 'submitted', 'issued', 'shipped', 'received')
    ORDER BY created_at DESC LIMIT 25
  `, [session.customer_id]);

  const data = {
    generatedAt: now,
    session,
    customer: {
      name: session.customer_name || '',
      alias: session.customer_alias || '',
      location: session.customer_location || '',
      // Customers are often named by DeltaV system ID; the alias is the readable site name.
      displayName: String(session.customer_alias || '').trim() || session.customer_name || '',
    },
    cabinets,
    locations,
    maintenance,
    diagnostics,
    pmNotes: pmNotes || null,
    customErrorLabels,
    ioSubsystem,
    risk,
    preparedBy: preparedByNames(session),
    photos,
    openDispatches,
    signoff: session.customer_signature || session.customer_signoff_name
      ? {
        name: session.customer_signoff_name || '',
        title: session.customer_signoff_title || '',
        signature: session.customer_signature || '',
        signedAt: session.customer_signed_at || '',
      }
      : null,
    comparison: null,
  };

  if (withPrevious) {
    const previousId = await findPreviousSessionId(db, session);
    if (previousId) {
      const previous = await loadSessionReportData(db, previousId, { now, withPrevious: false });
      data.comparison = compareWithPrevious(data, previous);
    }
  }
  return data;
}

/** Photos taken on the tablet for these cabinets (stored locally, not synced). */
async function loadCabinetPhotos(db, cabinetIds) {
  const byCabinet = new Map();
  if (!cabinetIds.length) return byCabinet;
  for (let i = 0; i < cabinetIds.length; i += 500) {
    const chunk = cabinetIds.slice(i, i + 500);
    const rows = await safeAll(db, `
      SELECT id, cabinet_id, caption, mime_type, data, created_at FROM cabinet_photos
      WHERE cabinet_id IN (${chunk.map(() => '?').join(',')}) AND COALESCE(deleted, 0) = 0
      ORDER BY created_at
    `, chunk);
    for (const row of rows) {
      const list = byCabinet.get(row.cabinet_id) || [];
      list.push(row);
      byCabinet.set(row.cabinet_id, list);
    }
  }
  return byCabinet;
}

/** One cabinet plus its session, for the single-cabinet PDF. */
async function loadCabinetReportData(db, cabinetId) {
  const row = await safeGet(db, 'SELECT * FROM cabinets WHERE id = ?', [cabinetId]);
  if (!row) return null;
  const legacyNodes = await loadLegacyNodes(db, [row]);
  const cabinet = buildCabinet(row, legacyNodes);
  const session = await safeGet(db, `
    SELECT s.id, s.session_name, s.status, s.created_at, s.completed_at,
           c.name as customer_name, c.alias as customer_alias
    FROM sessions s LEFT JOIN customers c ON s.customer_id = c.id
    WHERE s.id = ?
  `, [row.pm_session_id]) || {};
  const location = row.location_id
    ? await safeGet(db, 'SELECT location_name FROM cabinet_locations WHERE id = ?', [row.location_id])
    : null;
  const photos = await loadCabinetPhotos(db, [cabinet.id]);
  return {
    cabinet,
    session,
    customer: {
      name: session.customer_name || '',
      displayName: String(session.customer_alias || '').trim() || session.customer_name || '',
    },
    locationName: location?.location_name || '',
    photos: photos.get(cabinet.id) || [],
    generatedAt: new Date(),
  };
}

module.exports = {
  loadSessionReportData,
  loadCabinetReportData,
  loadLegacyNodes,
  parseList,
  parseObject,
};
