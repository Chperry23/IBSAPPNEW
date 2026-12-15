/**
 * Compare a PM with the customer's previous completed PM: readings, controller
 * performance, and I/O errors that came back. Cabinets are matched by the
 * controllers assigned to them (names survive cabinet renames), then by name.
 */

function normalize(value) {
  return String(value == null ? '' : value).trim().toLowerCase();
}

function controllerKeys(cabinet) {
  const keys = new Set();
  for (const ctrl of cabinet.controllers || []) {
    const name = normalize(ctrl?.node_name);
    if (!name || /^node \d+$/.test(name) || name.endsWith('-partner')) continue;
    keys.add(name);
  }
  return keys;
}

/** current cabinet id -> previous cabinet */
function matchCabinets(currentCabinets, previousCabinets) {
  const matches = new Map();
  const used = new Set();
  const prevKeys = previousCabinets.map((cab) => ({ cab, keys: controllerKeys(cab), name: normalize(cab.cabinet_name) }));
  for (const cab of currentCabinets) {
    const keys = controllerKeys(cab);
    let hit = null;
    if (keys.size) {
      hit = prevKeys.find((p) => !used.has(p.cab.id) && [...keys].some((k) => p.keys.has(k)));
    }
    if (!hit) {
      const name = normalize(cab.cabinet_name);
      hit = name ? prevKeys.find((p) => !used.has(p.cab.id) && p.name === name) : null;
    }
    if (hit) {
      used.add(hit.cab.id);
      matches.set(cab.id, hit.cab);
    }
  }
  return matches;
}

function ioKey(d) {
  const card = d.card_display || d.card_number;
  return [normalize(d.controller_name), normalize(card), normalize(d.channel_number), normalize(d.error_type)].join('|');
}

function perfNumber(node) {
  const n = Number(node?.performance_value);
  return Number.isFinite(n) && node?.performance_type ? n : null;
}

/**
 * @param {object} current  loadSessionReportData() result
 * @param {object} previous loadSessionReportData() result for the previous PM, or null
 */
function compareWithPrevious(current, previous) {
  if (!previous) return null;
  const cabinetMatch = matchCabinets(current.cabinets, previous.cabinets);

  const prevPerf = new Map();
  for (const node of previous.maintenance || []) {
    const value = perfNumber(node);
    if (value != null) prevPerf.set(normalize(node.node_name), { value, type: node.performance_type });
  }
  const perfDrops = [];
  for (const node of current.maintenance || []) {
    const now = perfNumber(node);
    const before = prevPerf.get(normalize(node.node_name));
    if (now == null || !before || before.type !== node.performance_type) continue;
    const dropThreshold = node.performance_type === 'perf_index' ? 1 : 10;
    if (before.value - now >= dropThreshold) {
      perfDrops.push({ name: node.node_name, type: node.performance_type, before: before.value, now });
    }
  }

  const prevIo = new Set((previous.diagnostics || []).map(ioKey));
  const repeatKeys = new Set();
  for (const d of current.diagnostics || []) {
    const key = ioKey(d);
    if (prevIo.has(key)) repeatKeys.add(key);
  }

  return {
    session: {
      id: previous.session.id,
      name: previous.session.session_name,
      date: previous.session.completed_at || previous.session.created_at,
    },
    siteScore: previous.risk?.siteScore,
    failedComponents: previous.risk?.failedComponents || 0,
    ioErrors: (previous.diagnostics || []).length,
    cabinetMatch,
    prevPerf,
    perfDrops,
    repeatKeys,
    repeatCount: (current.diagnostics || []).filter((d) => repeatKeys.has(ioKey(d))).length,
  };
}

/** Previous completed PM for the same customer, before this one. */
async function findPreviousSessionId(db, session) {
  if (!session?.customer_id) return null;
  const pivot = session.status === 'completed'
    ? (session.completed_at || session.created_at)
    : new Date().toISOString().replace('T', ' ').slice(0, 19);
  try {
    const row = await db.prepare(`
      SELECT id FROM sessions
      WHERE customer_id = ? AND id != ? AND status = 'completed'
        AND COALESCE(deleted, 0) = 0 AND COALESCE(session_type, 'pm') != 'ii'
        AND COALESCE(completed_at, created_at) < ?
      ORDER BY COALESCE(completed_at, created_at) DESC
      LIMIT 1
    `).get([session.customer_id, session.id, pivot]);
    return row ? row.id : null;
  } catch (_) {
    return null;
  }
}

module.exports = { compareWithPrevious, findPreviousSessionId, matchCabinets, ioKey, normalize };
