const express = require('express');
const router = express.Router();
const db = require('../config/database');
const requireAuth = require('../middleware/auth');
const { v4: uuidv4 } = require('uuid');
const { syncFieldsForInsert, afterSyncableWrite, softDeleteSyncRow } = require('../utils/sync-write-helper');
const { cleanControllerName, applyNodeNames, groupPowerSupplyVisits } = require('../utils/power-supply-history');
const { listStartOptions } = require('../services/session-copy');

async function softDeleteMatching(table, whereSql, params) {
  const rows = await db.prepare(
    `SELECT id FROM ${table} WHERE ${whereSql} AND COALESCE(deleted, 0) = 0`
  ).all(params);
  let count = 0;
  for (const row of rows) {
    if (await softDeleteSyncRow(db, table, row.id)) count += 1;
  }
  return count;
}

// Get all customers
router.get('/', requireAuth, async (req, res) => {
  try {
    const customers = await db.prepare(
      'SELECT * FROM customers WHERE COALESCE(deleted, 0) = 0 ORDER BY name'
    ).all([]);
    res.json(customers);
  } catch (error) {
    console.error('Get customers error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// NEW: Efficient endpoint to get all customers with session counts
router.get('/with-counts', requireAuth, async (req, res) => {
  try {
    // Get all customers with session counts in one efficient query (exclude deleted sessions)
    const customersWithCounts = await db.prepare(`
      SELECT c.*, 
             COUNT(s.id) as session_count,
             COUNT(CASE WHEN COALESCE(s.status, 'active') = 'active' THEN 1 END) as active_sessions,
             COUNT(CASE WHEN s.status = 'scheduled' THEN 1 END) as scheduled_sessions
      FROM customers c
      LEFT JOIN sessions s ON c.id = s.customer_id AND (s.deleted IS NULL OR s.deleted = 0)
      WHERE COALESCE(c.deleted, 0) = 0
      GROUP BY c.id, c.name, c.location, c.contact_info, c.created_at, c.updated_at
      ORDER BY c.name
    `).all([]);
    
    res.json(customersWithCounts);
  } catch (error) {
    console.error('Get customers with counts error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Get custom equipment models for a customer by type (e.g. Switch)
router.get('/:customerId/custom-models/:type', requireAuth, async (req, res) => {
  const customerId = parseInt(req.params.customerId);
  const equipmentType = (req.params.type || '').trim();
  if (!equipmentType) {
    return res.status(400).json({ error: 'Equipment type is required' });
  }
  try {
    const rows = await db.prepare(
      'SELECT model_name FROM customer_custom_equipment_models WHERE customer_id = ? AND equipment_type = ? ORDER BY model_name'
    ).all([customerId, equipmentType]);
    res.json(rows.map(r => r.model_name));
  } catch (error) {
    console.error('Get custom models error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Add custom equipment model for a customer (saved so others can use the selection)
router.post('/:customerId/custom-models', requireAuth, async (req, res) => {
  const customerId = parseInt(req.params.customerId);
  const { equipment_type, model_name } = req.body;
  const name = (model_name || '').trim();
  const type = (equipment_type || '').trim();
  if (!name || !type) {
    return res.status(400).json({ error: 'equipment_type and model_name are required' });
  }
  try {
    await db.prepare(
      'INSERT OR IGNORE INTO customer_custom_equipment_models (customer_id, equipment_type, model_name) VALUES (?, ?, ?)'
    ).run([customerId, type, name]);
    const rows = await db.prepare(
      'SELECT model_name FROM customer_custom_equipment_models WHERE customer_id = ? AND equipment_type = ? ORDER BY model_name'
    ).all([customerId, type]);
    res.json({ success: true, models: rows.map(r => r.model_name) });
  } catch (error) {
    console.error('Add custom model error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Get individual customer
router.get('/:customerId', requireAuth, async (req, res) => {
  const customerId = parseInt(req.params.customerId);
  
  try {
    const customer = await db.prepare('SELECT * FROM customers WHERE id = ?').get([customerId]);
    
    if (!customer) {
      return res.status(404).json({ error: 'Customer not found' });
    }
    
    res.json(customer);
  } catch (error) {
    console.error('Get customer error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Create customer
router.post('/', requireAuth, async (req, res) => {
  const { name, location, contact_info, alias } = req.body;
  
  try {
    const { uuid } = syncFieldsForInsert('customers');
    const result = await db.prepare(
      'INSERT INTO customers (name, location, contact_info, alias, uuid, synced) VALUES (?, ?, ?, ?, ?, 0)'
    ).run([name, location, contact_info || null, alias || null, uuid]);
    
    const customerId = result.lastInsertRowid;
    await afterSyncableWrite(db, 'customers', customerId);
    
    const customer = {
      id: customerId,
      name,
      location,
      contact_info,
      alias: alias || null,
      uuid,
      synced: 0,
      created_at: new Date().toISOString()
    };
    
    res.json({ success: true, customer });
  } catch (error) {
    console.error('Create customer error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Update customer
router.put('/:customerId', requireAuth, async (req, res) => {
  const customerId = parseInt(req.params.customerId);
  const { 
    name, location, contact_info, contact_person, email, phone, address,
    system_username, system_password, company_name, street_address, city, state, zip, country, dongle_id, alias
  } = req.body;
  
  try {
    const result = await db.prepare(`
      UPDATE customers SET 
        name = ?, location = ?, contact_info = ?, 
        contact_person = ?, email = ?, phone = ?, address = ?,
        system_username = ?, system_password = ?,
        company_name = ?, street_address = ?, city = ?, state = ?, zip = ?, country = ?, dongle_id = ?, alias = ?,
        synced = 0, updated_at = CURRENT_TIMESTAMP 
      WHERE id = ?
    `).run([
      name, location, contact_info, 
      contact_person, email, phone, address,
      system_username, system_password,
      company_name, street_address, city, state, zip, country, dongle_id, alias ?? null,
      customerId
    ]);
    
    if (result.changes === 0) {
      return res.status(404).json({ error: 'Customer not found' });
    }
    
    res.json({ success: true });
  } catch (error) {
    console.error('Update customer error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Delete customer
router.delete('/:customerId', requireAuth, async (req, res) => {
  const customerId = parseInt(req.params.customerId);
  
  try {
    const sessions = await db.prepare(
      'SELECT id FROM sessions WHERE customer_id = ? AND COALESCE(deleted, 0) = 0'
    ).all([customerId]);
    const sessionIds = sessions.map((row) => row.id);
    if (sessionIds.length) {
      const placeholders = sessionIds.map(() => '?').join(',');
      const bySession = [
        ['cabinets', 'pm_session_id'],
        ['cabinet_locations', 'session_id'],
        ['session_node_maintenance', 'session_id'],
        ['session_pm_notes', 'session_id'],
        ['session_diagnostics', 'session_id'],
        ['session_ii_documents', 'session_id'],
        ['session_ii_equipment', 'session_id'],
        ['session_ii_checklist', 'session_id'],
        ['session_ii_equipment_used', 'session_id'],
      ];
      for (const [table, column] of bySession) {
        await softDeleteMatching(table, `${column} IN (${placeholders})`, sessionIds);
      }
    }
    await softDeleteMatching('sessions', 'customer_id = ?', [customerId]);
    await softDeleteMatching('nodes', 'customer_id = ?', [customerId]);
    await softDeleteMatching('customer_metric_history', 'customer_id = ?', [customerId]);
    await softDeleteMatching('customer_notes', 'customer_id = ?', [customerId]);
    const removed = await softDeleteSyncRow(db, 'customers', customerId);
    if (!removed) {
      return res.status(404).json({ error: 'Customer not found' });
    }
    
    res.json({ success: true });
  } catch (error) {
    console.error('Delete customer error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Get customer metric history (for trend over time)
router.get('/:customerId/metric-history', requireAuth, async (req, res) => {
  const customerId = parseInt(req.params.customerId);
  
  try {
    const history = await db.prepare(`
      SELECT id, customer_id, session_id, session_name, recorded_at, error_count, risk_score, risk_level,
             total_components, failed_components, cabinet_count, created_at
      FROM customer_metric_history
      WHERE customer_id = ?
      ORDER BY recorded_at DESC
    `).all([customerId]);
    
    res.json(history);
  } catch (error) {
    console.error('Get customer metric history error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Get PM sessions for a customer
// Previous PMs a new PM can start from, plus registry counts for the New PM dialog
router.get('/:customerId/pm-start-options', requireAuth, async (req, res) => {
  try {
    res.json(await listStartOptions(req.params.customerId));
  } catch (error) {
    console.error('PM start options error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

router.get('/:customerId/sessions', requireAuth, async (req, res) => {
  const customerId = parseInt(req.params.customerId);
  
  try {
    // Get sessions with user info and cabinet count (exclude deleted)
    const customerSessions = await db.prepare(`
      SELECT s.*, u.username,
             (SELECT COUNT(*) FROM cabinets c WHERE c.pm_session_id = s.id AND COALESCE(c.deleted, 0) = 0) as cabinet_count
      FROM sessions s
      LEFT JOIN users u ON s.user_id = u.id
      WHERE s.customer_id = ? AND (s.deleted IS NULL OR s.deleted = 0)
      ORDER BY s.created_at DESC
    `).all([customerId]);
    
    res.json(customerSessions);
  } catch (error) {
    console.error('Get customer sessions error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// ── Site Notes ──────────────────────────────────────────────────────────────

// Get all notes for a customer (exclude soft-deleted)
router.get('/:customerId/notes', requireAuth, async (req, res) => {
  const customerId = parseInt(req.params.customerId);
  try {
    const notes = await db.prepare(
      `SELECT * FROM customer_notes WHERE customer_id = ? AND COALESCE(deleted, 0) = 0 ORDER BY created_at DESC`
    ).all([customerId]);
    res.json(notes);
  } catch (error) {
    console.error('Get customer notes error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Add a note
router.post('/:customerId/notes', requireAuth, async (req, res) => {
  const customerId = parseInt(req.params.customerId);
  const { note, created_by } = req.body;
  if (!note || !note.trim()) {
    return res.status(400).json({ error: 'Note text is required' });
  }
  try {
    const uuid = uuidv4();
    const result = await db.prepare(
      `INSERT INTO customer_notes (customer_id, note, created_by, uuid, synced, deleted) VALUES (?, ?, ?, ?, 0, 0)`
    ).run([customerId, note.trim(), created_by || req.user?.username || null, uuid]);
    const created = await db.prepare(
      `SELECT * FROM customer_notes WHERE id = ?`
    ).get([result.lastInsertRowid]);
    res.status(201).json(created);
  } catch (error) {
    console.error('Add customer note error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Update a note
router.put('/:customerId/notes/:noteId', requireAuth, async (req, res) => {
  const { noteId } = req.params;
  const { note } = req.body;
  if (!note || !note.trim()) {
    return res.status(400).json({ error: 'Note text is required' });
  }
  try {
    await db.prepare(
      `UPDATE customer_notes SET note = ?, synced = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?`
    ).run([note.trim(), noteId]);
    const updated = await db.prepare(
      `SELECT * FROM customer_notes WHERE id = ?`
    ).get([noteId]);
    res.json(updated);
  } catch (error) {
    console.error('Update customer note error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Delete a note — soft delete so sync can propagate the deletion
router.delete('/:customerId/notes/:noteId', requireAuth, async (req, res) => {
  const { noteId } = req.params;
  try {
    await db.prepare(
      `UPDATE customer_notes SET deleted = 1, synced = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?`
    ).run([noteId]);
    res.json({ success: true });
  } catch (error) {
    console.error('Delete customer note error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

function parseJsonArray(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw == null || raw === '') return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

function readingNumber(value) {
  if (value == null || String(value).trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Controller name plus the stored node id. Older cabinets often saved only the id. */
function controllerRefs(cabinet) {
  return parseJsonArray(cabinet.controllers).map((item) => {
    if (typeof item === 'string') return { name: cleanControllerName(item), id: 0 };
    return {
      name: cleanControllerName(item?.node_name || item?.name || ''),
      id: Number(item?.node_id) || 0,
    };
  });
}

function powerSuppliesOf(cabinet) {
  return parseJsonArray(cabinet.power_supplies).map((ps, index) => ({
    index: index + 1,
    voltage_type: ps?.voltage_type || '',
    line_neutral: readingNumber(ps?.line_neutral),
    line_ground: readingNumber(ps?.line_ground),
    neutral_ground: readingNumber(ps?.neutral_ground),
    dc_reading: readingNumber(ps?.dc_reading),
    status: ps?.status || '',
    psu_dead: ps?.psu_dead === true || ps?.psu_dead === 1,
    comments: ps?.comments || '',
  })).filter((ps) =>
    ps.line_neutral != null || ps.line_ground != null || ps.neutral_ground != null || ps.dc_reading != null || ps.status || ps.psu_dead
  );
}

/**
 * Power-supply readings for one customer, grouped into the same physical cabinet across PMs.
 * A shared controller name links cabinets even when the cabinet name changed.
 */
router.get('/:customerId/power-supply-history', requireAuth, async (req, res) => {
  const customerId = parseInt(req.params.customerId, 10);
  try {
    const rows = await db.prepare(`
      SELECT s.id AS session_id, s.session_name, s.status, s.created_at, s.completed_at,
             c.id AS cabinet_id, c.cabinet_name, c.controllers, c.power_supplies
      FROM sessions s
      JOIN cabinets c ON c.pm_session_id = s.id AND COALESCE(c.deleted, 0) = 0
      WHERE s.customer_id = ? AND COALESCE(s.deleted, 0) = 0
      ORDER BY COALESCE(s.completed_at, s.created_at) ASC
    `).all([customerId]);

    const visits = [];
    for (const row of rows) {
      const supplies = powerSuppliesOf(row);
      if (!supplies.length) continue;
      visits.push({
        session_id: row.session_id,
        session_name: row.session_name,
        status: row.status,
        date: row.completed_at || row.created_at,
        cabinet_id: row.cabinet_id,
        cabinet_name: row.cabinet_name || 'Cabinet',
        refs: controllerRefs(row),
        supplies,
      });
    }

    const missingIds = [...new Set(visits.flatMap((visit) => visit.refs
      .filter((ref) => !ref.name && ref.id > 0)
      .map((ref) => ref.id)))];
    let nodeRows = [];
    if (missingIds.length) {
      const placeholders = missingIds.map(() => '?').join(',');
      nodeRows = await db.prepare(
        `SELECT id, customer_id, node_name FROM nodes WHERE id IN (${placeholders})`
      ).all(missingIds);
    }
    applyNodeNames(visits, nodeRows, customerId);
    const cabinets = groupPowerSupplyVisits(visits);

    res.json({ cabinets });
  } catch (error) {
    console.error('Power supply history error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

/**
 * Controller free time / performance index per controller across this
 * customer's PMs, for spotting a controller that is slowly losing headroom.
 */
router.get('/:customerId/controller-history', requireAuth, async (req, res) => {
  const customerId = parseInt(req.params.customerId, 10);
  try {
    const rows = await db.prepare(`
      SELECT s.id AS session_id, s.session_name, s.status, s.created_at, s.completed_at,
             m.node_name, m.node_type, m.performance_type, m.performance_value, m.free_time
      FROM session_node_maintenance m
      JOIN sessions s ON s.id = m.session_id
      WHERE s.customer_id = ? AND COALESCE(s.deleted, 0) = 0 AND COALESCE(m.deleted, 0) = 0
        AND m.node_name IS NOT NULL AND TRIM(m.node_name) != ''
      ORDER BY COALESCE(s.completed_at, s.created_at) ASC
    `).all([customerId]);

    const byName = new Map();
    for (const row of rows) {
      const raw = row.performance_value != null && String(row.performance_value).trim() !== ''
        ? row.performance_value
        : row.free_time;
      const value = Number(raw);
      if (!Number.isFinite(value)) continue;
      const name = String(row.node_name).trim();
      if (/^node \d+$/i.test(name) || name.toLowerCase().endsWith('-partner')) continue;
      const type = row.performance_type === 'perf_index' || (value <= 5 && row.performance_type !== 'free_time')
        ? 'perf_index'
        : 'free_time';
      const key = `${name.toLowerCase()}|${type}`;
      const entry = byName.get(key) || { name, node_type: row.node_type || 'Controller', type, points: [] };
      entry.points.push({
        session_id: row.session_id,
        session_name: row.session_name,
        date: row.completed_at || row.created_at,
        value,
      });
      byName.set(key, entry);
    }

    const controllers = [...byName.values()].map((entry) => {
      const first = entry.points[0]?.value;
      const last = entry.points[entry.points.length - 1]?.value;
      const minimum = entry.type === 'perf_index' ? 2 : 20;
      return {
        ...entry,
        latest: last,
        change: entry.points.length > 1 ? Math.round((last - first) * 10) / 10 : null,
        below_minimum: last != null && last < minimum,
        minimum,
      };
    }).sort((a, b) => a.name.localeCompare(b.name));

    res.json({ controllers });
  } catch (error) {
    console.error('Controller history error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

module.exports = router;

