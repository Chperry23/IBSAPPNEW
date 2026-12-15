/**
 * Fleet-wide risk from the most recent completed PM of each customer:
 * power supplies near or past their limits, controllers below the recommended
 * free time / performance index, and workstations whose Dell warranty ends soon.
 */
const { VOLTAGE_RANGES } = require('./risk-assessment');

const NEAR_LIMIT_V = 0.3;

function parseList(value) {
  if (Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

function dcRange(voltageType) {
  const v = String(voltageType || '').toUpperCase().replace(/\s+/g, '');
  if (v.startsWith('12')) return VOLTAGE_RANGES['12VDC'];
  if (v.startsWith('24')) return VOLTAGE_RANGES['24VDC'];
  return null;
}

/** 'out' when past a limit, 'near' within NEAR_LIMIT_V of one, else null. */
function psuDcState(ps) {
  const value = parseFloat(ps?.dc_reading);
  const range = dcRange(ps?.voltage_type || '24VDC');
  if (!Number.isFinite(value) || !range) return null;
  if (value < range.min || value > range.max) return 'out';
  if (value - range.min <= NEAR_LIMIT_V || range.max - value <= NEAR_LIMIT_V) return 'near';
  return null;
}

async function latestCompletedSessions(db) {
  return db.prepare(`
    SELECT s.id, s.customer_id, s.session_name, COALESCE(s.completed_at, s.created_at) AS done_at,
           c.name AS customer_name, c.alias AS customer_alias
    FROM sessions s
    JOIN customers c ON c.id = s.customer_id AND COALESCE(c.deleted, 0) = 0
    WHERE s.status = 'completed' AND COALESCE(s.deleted, 0) = 0 AND COALESCE(s.session_type, 'pm') != 'ii'
      AND COALESCE(s.completed_at, s.created_at) = (
        SELECT MAX(COALESCE(s2.completed_at, s2.created_at)) FROM sessions s2
        WHERE s2.customer_id = s.customer_id AND s2.status = 'completed'
          AND COALESCE(s2.deleted, 0) = 0 AND COALESCE(s2.session_type, 'pm') != 'ii'
      )
  `).all([]);
}

async function buildFleetRisk(db, { now = new Date(), warrantyDays = 120, limit = 25 } = {}) {
  const sessions = await latestCompletedSessions(db);
  const customerLabel = (s) => String(s.customer_alias || '').trim() || s.customer_name;
  const psus = [];
  const controllers = [];

  for (const s of sessions) {
    const cabinets = await db.prepare(`
      SELECT cabinet_name, power_supplies FROM cabinets WHERE pm_session_id = ? AND COALESCE(deleted, 0) = 0
    `).all([s.id]);
    for (const cab of cabinets) {
      parseList(cab.power_supplies).forEach((ps, i) => {
        const state = ps?.psu_dead ? 'out' : psuDcState(ps);
        if (!state) return;
        psus.push({
          customer_id: s.customer_id,
          customer: customerLabel(s),
          session_id: s.id,
          pm_date: s.done_at,
          cabinet: cab.cabinet_name,
          psu: i + 1,
          voltage_type: ps.voltage_type || '24VDC',
          dc_reading: ps.dc_reading ?? null,
          state: ps?.psu_dead ? 'dead' : state,
        });
      });
    }
    const maint = await db.prepare(`
      SELECT node_name, performance_type, performance_value FROM session_node_maintenance
      WHERE session_id = ? AND COALESCE(deleted, 0) = 0 AND performance_value IS NOT NULL
    `).all([s.id]);
    for (const m of maint) {
      const value = Number(m.performance_value);
      if (!Number.isFinite(value) || !m.node_name) continue;
      // A 1-5 value saved as free time is a performance index (same rule as the PM report).
      const type = m.performance_type === 'free_time' && value >= 1 && value <= 5 ? 'perf_index' : m.performance_type;
      const low = (type === 'perf_index' && value <= 2) || (type === 'free_time' && value <= 28);
      if (!low) continue;
      controllers.push({
        customer_id: s.customer_id,
        customer: customerLabel(s),
        session_id: s.id,
        pm_date: s.done_at,
        name: m.node_name,
        type,
        value,
      });
    }
  }

  const horizon = new Date(now.getTime() + warrantyDays * 86400000).toISOString().slice(0, 10);
  let warranties = [];
  try {
    warranties = await db.prepare(`
      SELECT w.name, w.dell_service_tag_number AS service_tag, w.warranty_ends, w.customer_id,
             c.name AS customer_name, c.alias AS customer_alias
      FROM sys_workstations w
      JOIN customers c ON c.id = w.customer_id AND COALESCE(c.deleted, 0) = 0
      WHERE COALESCE(w.deleted, 0) = 0 AND w.warranty_ends IS NOT NULL AND TRIM(w.warranty_ends) != ''
        AND substr(w.warranty_ends, 1, 10) <= ?
      ORDER BY substr(w.warranty_ends, 1, 10) ASC
      LIMIT ?
    `).all([horizon, limit]);
  } catch (_) {
    warranties = [];
  }
  const today = now.toISOString().slice(0, 10);

  const severity = { dead: 0, out: 1, near: 2 };
  psus.sort((a, b) => severity[a.state] - severity[b.state]);
  controllers.sort((a, b) => a.value - b.value);

  return {
    customersReviewed: sessions.length,
    psus: psus.slice(0, limit),
    psuCount: psus.length,
    controllers: controllers.slice(0, limit),
    controllerCount: controllers.length,
    warranties: warranties.map((w) => ({
      customer_id: w.customer_id,
      customer: String(w.customer_alias || '').trim() || w.customer_name,
      name: w.name,
      service_tag: w.service_tag,
      warranty_ends: String(w.warranty_ends).slice(0, 10),
      expired: String(w.warranty_ends).slice(0, 10) < today,
    })),
  };
}

module.exports = { buildFleetRisk, psuDcState };
