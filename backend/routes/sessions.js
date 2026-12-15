const express = require('express');
const router = express.Router();
const { v4: uuidv4 } = require('uuid');
const db = require('../config/database');
const requireAuth = require('../middleware/auth');
const { pdfSupported, setOfflinePdfContent, withPdfPage } = require('../utils/chrome');
const { generateRiskAssessment } = require('../utils/risk-assessment');
const { getDefaultPerformanceType } = require('../utils/controllerType');
const {
  finalizeNodesForReport,
  namesAreExact,
  normalizeNodeNameKey,
  customNodeIdentity,
} = require('../utils/session-node-list');
const { syncFieldsForInsert, softDeleteSyncRow } = require('../utils/sync-write-helper');
const { stampBlankMaintenanceNames } = require('../utils/stamp-node-names');
const sessionExclusions = require('../utils/session-exclusions');
const { loadSessionReportData } = require('../services/pdf/sessionReportData');
const { renderSessionReport, pdfHeaderFooter } = require('../services/pdf/sessionReport');
const { readingsCsv, equipmentCsv, ioCsv } = require('../utils/session-csv');
const sessionPeople = require('../utils/session-people');
const { copySessionStructure } = require('../services/session-copy');
const {
  applySelectedNodeScope,
  listCustomerRegistryNodesForScope,
  setSessionNodeScope,
} = require('../utils/session-node-scope');
const {
  computeElapsedSeconds,
  parseSqliteDate,
} = require('../utils/session-timer');
const {
  normalizeScheduledDate,
  statusForScheduledDate,
  activateDueScheduledSessions,
  lockedSessionMessage,
} = require('../utils/session-schedule');

async function openDueScheduledSessions() {
  try {
    await activateDueScheduledSessions(db);
  } catch (err) {
    console.warn('Could not open scheduled sessions:', err.message);
  }
}

async function flushSessionTimer(sessionId) {
  const session = await db.prepare('SELECT * FROM sessions WHERE id = ?').get([sessionId]);
  if (!session) return null;
  let active = Math.max(0, Number(session.active_seconds) || 0);
  if (Number(session.timer_running) === 1 && session.timer_started_at) {
    const start = parseSqliteDate(session.timer_started_at);
    if (start) {
      active += Math.max(0, Math.floor((Date.now() - start.getTime()) / 1000));
    }
  }
  try {
    await db
      .prepare(
        `UPDATE sessions
         SET active_seconds = ?, timer_running = 0, timer_started_at = NULL,
             synced = 0, updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      )
      .run([active, sessionId]);
  } catch (e) {
    if (!/no such column/i.test(String(e.message || e))) throw e;
  }
  return { ...session, active_seconds: active, timer_running: 0, timer_started_at: null };
}

const {
  ID_WORKSTATION,
  ID_CONTROLLER_BASE,
  ID_SWITCH_BASE,
  ID_CIOC_BASE,
} = sessionExclusions;

const getSessionExcludedNodeIds = (sessionId) => sessionExclusions.getSessionExcludedNodeIds(db, sessionId);
const getSessionExcludedNameKeys = (sessionId) => sessionExclusions.getSessionExcludedNameKeys(db, sessionId);
const getSessionExcludedControllerNames = (sessionId) =>
  sessionExclusions.getSessionExcludedControllerNames(db, sessionId);
const { isControllerNameExcluded } = sessionExclusions;
const resolveNodeNameById = (nodeId) => sessionExclusions.resolveNodeNameById(db, nodeId);

/** Soft-exclude a node and any same-named siblings (custom ↔ registry duplicates). */
async function excludeNodeAndNameSiblings(sessionId, nodeId, hint = {}) {
  const existing = await db.prepare(
    `SELECT * FROM session_node_maintenance WHERE session_id = ? AND node_id = ?`
  ).get([sessionId, nodeId]);

  let nodeName =
    hint.node_name ||
    existing?.node_name ||
    (await resolveNodeNameById(nodeId));

  const touch = async (nid, name, type, isCustom) => {
    const row = await db.prepare(
      `SELECT id FROM session_node_maintenance WHERE session_id = ? AND node_id = ?`
    ).get([sessionId, nid]);
    if (row) {
      await db.prepare(
        `UPDATE session_node_maintenance
         SET deleted = 1, synced = 0, updated_at = CURRENT_TIMESTAMP,
             node_name = COALESCE(NULLIF(TRIM(node_name), ''), ?),
             node_type = COALESCE(NULLIF(TRIM(node_type), ''), ?)
         WHERE session_id = ? AND node_id = ?`
      ).run([name || null, type || null, sessionId, nid]);
    } else {
      await db.prepare(
        `INSERT INTO session_node_maintenance
           (session_id, node_id, node_name, node_type, is_custom_node, deleted, uuid, synced)
         VALUES (?, ?, ?, ?, ?, 1, ?, 0)`
      ).run([sessionId, nid, name || null, type || null, isCustom ? 1 : 0, uuidv4()]);
    }
  };

  await touch(
    nodeId,
    nodeName,
    hint.node_type || existing?.node_type || null,
    Boolean(hint.is_custom_node ?? existing?.is_custom_node)
  );

  if (nodeName && String(nodeName).trim()) {
    const name = String(nodeName).trim();

    // Soft-delete any other maintenance rows with the same normalized name
    const activeRows = await db.prepare(
      `SELECT node_id, node_name FROM session_node_maintenance
       WHERE session_id = ? AND COALESCE(deleted, 0) != 1`
    ).all([sessionId]);
    for (const row of activeRows) {
      if (Number(row.node_id) === Number(nodeId)) continue;
      if (namesAreExact(row.node_name, name)) {
        await touch(
          row.node_id,
          row.node_name || name,
          hint.node_type || existing?.node_type || null,
          Number(row.node_id) < ID_WORKSTATION
        );
      }
    }

    // Tombstone same-named registry/custom siblings that have no maintenance row yet
    const siblingIds = new Set();
    const session = await db.prepare('SELECT customer_id FROM sessions WHERE id = ?').get([sessionId]);
    const customerId = session?.customer_id;
    if (customerId) {
      const ws = await db.prepare(
        `SELECT id, name FROM sys_workstations WHERE customer_id = ? AND COALESCE(deleted,0)!=1`
      ).all([customerId]);
      ws.filter((r) => namesAreExact(r.name, name))
        .forEach((r) => siblingIds.add(ID_WORKSTATION + r.id));
      const ctrl = await db.prepare(
        `SELECT id, name FROM sys_controllers WHERE customer_id = ? AND COALESCE(deleted,0)!=1`
      ).all([customerId]);
      ctrl.filter((r) => namesAreExact(r.name, name))
        .forEach((r) => siblingIds.add(ID_CONTROLLER_BASE + r.id));
      const sw = await db.prepare(
        `SELECT id, name FROM sys_smart_switches WHERE customer_id = ? AND COALESCE(deleted,0)!=1`
      ).all([customerId]);
      sw.filter((r) => namesAreExact(r.name, name))
        .forEach((r) => siblingIds.add(ID_SWITCH_BASE + r.id));
      const cioc = await db.prepare(
        `SELECT id, name FROM sys_charms_io_cards WHERE customer_id = ? AND COALESCE(deleted,0)!=1`
      ).all([customerId]);
      cioc.filter((r) => namesAreExact(r.name, name))
        .forEach((r) => siblingIds.add(ID_CIOC_BASE + r.id));
    }
    const customs = await db.prepare(
      `SELECT id, node_name FROM nodes WHERE COALESCE(deleted,0)!=1`
    ).all();
    customs
      .filter((r) => namesAreExact(r.node_name, name))
      .forEach((r) => siblingIds.add(r.id));

    for (const sid of siblingIds) {
      if (Number(sid) === Number(nodeId)) continue;
      await touch(sid, name, hint.node_type || existing?.node_type || null, Number(sid) < ID_WORKSTATION);
    }
  }

  return { nodeName, existing };
}

// Helper function to check if session is completed
async function isSessionCompleted(sessionId) {
  const session = await db.prepare('SELECT status FROM sessions WHERE id = ?').get([sessionId]);
  return session && session.status === 'completed';
}

const ID_CONTROLLER = 2000000;
const ID_SWITCH = 3000000;
const ID_CIOC = 4000000;

async function getRegistryControllerCount(customerId) {
  if (!customerId) return 0;
  try {
    const ctrlTotal = await db.prepare('SELECT COUNT(*) as count FROM sys_controllers WHERE customer_id = ?').get([customerId]);
    const ciocTotal = await db.prepare('SELECT COUNT(*) as count FROM sys_charms_io_cards WHERE customer_id = ?').get([customerId]);
    return (ctrlTotal?.count ?? 0) + (ciocTotal?.count ?? 0);
  } catch (_) {
    return 0;
  }
}

/** Controllers/CIOCs/CSLS in session maintenance — better PM scope than customer registry alone */
async function getSessionMaintenanceControllerCount(sessionId) {
  try {
    const row = await db.prepare(`
      SELECT COUNT(DISTINCT node_id) as count FROM session_node_maintenance
      WHERE session_id = ? AND COALESCE(deleted, 0) != 1
        AND (
          (node_id >= ? AND node_id < ?)
          OR (node_id >= ? AND node_id < ?)
          OR LOWER(COALESCE(node_type, '')) IN ('controller', 'cioc', 'csls')
        )
    `).get([sessionId, ID_CONTROLLER, ID_SWITCH, ID_CIOC, ID_CIOC + 1000000]);
    return row?.count ?? 0;
  } catch (_) {
    return 0;
  }
}

async function resolveControllerAssignmentTotal(sessionId, customerId, assignedCount) {
  const registryTotal = await getRegistryControllerCount(customerId);
  const maintenanceTotal = await getSessionMaintenanceControllerCount(sessionId);
  return Math.max(registryTotal, maintenanceTotal, assignedCount);
}

// NEW: Efficient endpoint to get ALL sessions with customer info in one call
router.get('/all', requireAuth, async (req, res) => {
  try {
    await openDueScheduledSessions();
    // Get all sessions with customer and user info in one efficient query (exclude deleted)
    const allSessions = await db.prepare(`
      SELECT s.*, 
             c.name as customer_name,
             c.alias as customer_alias,
             c.location as customer_location,
             s.customer_id,
             u.username,
             (SELECT COUNT(*) FROM cabinets cab WHERE cab.pm_session_id = s.id AND COALESCE(cab.deleted, 0) = 0) as cabinet_count,
             (SELECT COUNT(*) FROM cabinets cab WHERE cab.pm_session_id = s.id AND COALESCE(cab.deleted, 0) = 0 AND cab.status = 'completed') as completed_cabinet_count,
             (SELECT COUNT(*) FROM cabinet_locations loc WHERE loc.session_id = s.id AND COALESCE(loc.deleted, 0) = 0) as location_count,
             (SELECT COUNT(*) FROM customer_notes cn WHERE cn.customer_id = s.customer_id AND COALESCE(cn.deleted, 0) = 0) as site_notes_count
      FROM sessions s
      LEFT JOIN customers c ON s.customer_id = c.id
      LEFT JOIN users u ON s.user_id = u.id
      WHERE (s.deleted IS NULL OR s.deleted = 0)
      ORDER BY s.created_at DESC
    `).all();
    
    res.json(allSessions);
  } catch (error) {
    console.error('Get all sessions error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Names offered in the "Prepared by" picker
router.get('/people', requireAuth, async (req, res) => {
  try {
    res.json({ people: await sessionPeople.collectPeopleSuggestions(db) });
  } catch (error) {
    console.error('Get people error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Create new session (PM or I&I)
router.post('/', requireAuth, async (req, res) => {
  const {
    customer_id,
    session_name,
    session_type = 'pm',
    node_scope = 'all',
    node_ids,
    scheduled_date,
    start_from,
  } = req.body;
  const startFrom = start_from && start_from.session_id ? start_from : null;
  const scheduledDate = normalizeScheduledDate(scheduled_date);
  if (scheduled_date && !scheduledDate) {
    return res.status(400).json({ error: 'Scheduled date must be a valid date (YYYY-MM-DD).' });
  }
  const initialStatus = statusForScheduledDate(scheduledDate);
  const sessionId = uuidv4();
  const sessionUuid = uuidv4();
  const scopeMode = String(node_scope || 'all').toLowerCase() === 'selected' ? 'selected' : 'all';
  const selectedIds = Array.isArray(node_ids) ? node_ids : [];

  if (scopeMode === 'selected' && selectedIds.length === 0) {
    return res.status(400).json({
      error: 'Select at least one controller, workstation, or other node for a custom-scope session',
    });
  }

  try {
    await db
      .prepare(
        'INSERT INTO sessions (id, customer_id, user_id, session_name, session_type, status, scheduled_date, uuid, synced) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run([
        sessionId,
        parseInt(customer_id, 10),
        req.session.userId,
        session_name,
        session_type,
        initialStatus,
        scheduledDate,
        sessionUuid,
        0,
      ]);

    let copied = null;
    if (startFrom) {
      const source = await db.prepare('SELECT customer_id FROM sessions WHERE id = ? AND COALESCE(deleted, 0) = 0').get([startFrom.session_id]);
      if (source && Number(source.customer_id) === parseInt(customer_id, 10)) {
        copied = await copySessionStructure(startFrom.session_id, sessionId, {
          cabinets: Boolean(startFrom.cabinets),
          equipment: scopeMode === 'all' && Boolean(startFrom.equipment),
          preparedBy: Boolean(startFrom.prepared_by),
        });
      }
    }

    let scopeStats = null;
    if (scopeMode === 'selected') {
      scopeStats = await applySelectedNodeScope(
        sessionId,
        parseInt(customer_id, 10),
        selectedIds
      );
      await setSessionNodeScope(sessionId, 'selected');
    } else if (!copied) {
      await setSessionNodeScope(sessionId, 'all');
    }

    const session = {
      id: sessionId,
      customer_id: parseInt(customer_id, 10),
      user_id: req.session.userId,
      session_name,
      session_type,
      status: initialStatus,
      scheduled_date: scheduledDate,
      node_scope: copied && scopeMode === 'all' ? copied.nodeScope : scopeMode,
      uuid: sessionUuid,
      synced: 0,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    res.json({ success: true, session, nodeScopeStats: scopeStats, copied });
  } catch (error) {
    console.error('Create session error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Update PM session
router.put('/:sessionId', requireAuth, async (req, res) => {
  const sessionId = req.params.sessionId;
  const body = req.body || {};

  try {
    const existing = await db.prepare('SELECT session_name, status, scheduled_date FROM sessions WHERE id = ?').get([sessionId]);
    if (!existing) {
      return res.status(404).json({ error: 'Session not found' });
    }

    const sessionName = String(body.session_name ?? existing.session_name ?? '').trim() || existing.session_name;
    let scheduledDate = existing.scheduled_date || null;
    if (Object.prototype.hasOwnProperty.call(body, 'scheduled_date')) {
      scheduledDate = normalizeScheduledDate(body.scheduled_date);
      if (body.scheduled_date && !scheduledDate) {
        return res.status(400).json({ error: 'Scheduled date must be a valid date (YYYY-MM-DD).' });
      }
    }

    const allowed = new Set(['active', 'completed', 'scheduled']);
    let status = allowed.has(body.status) ? body.status : (existing.status || 'active');
    // A scheduled session only stays scheduled while its date is more than a week away.
    if (status === 'scheduled') {
      status = statusForScheduledDate(scheduledDate);
    }

    await db.prepare(
      'UPDATE sessions SET session_name = ?, status = ?, scheduled_date = ?, updated_at = CURRENT_TIMESTAMP, synced = 0 WHERE id = ?'
    ).run([sessionName, status, scheduledDate, sessionId]);

    res.json({ success: true, status, scheduled_date: scheduledDate });
  } catch (error) {
    console.error('Update session error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Delete PM session (soft delete for sync)
router.delete('/:sessionId', requireAuth, async (req, res) => {
  const sessionId = req.params.sessionId;
  
  try {
    // 1. First, get all cabinet IDs for this session
    const cabinetIds = await db.prepare('SELECT id FROM cabinets WHERE pm_session_id = ?').all([sessionId]);
    
    // 2. Clear node assignments for cabinets in this session (across all sys_* tables + legacy nodes)
    if (cabinetIds.length > 0) {
      const sysTablesWithAssignment = ['sys_controllers', 'sys_charms_io_cards', 'sys_smart_switches', 'sys_workstations', 'nodes'];
      const ids = cabinetIds.map((c) => c.id);
      for (let i = 0; i < ids.length; i += 500) {
        const chunk = ids.slice(i, i + 500);
        const placeholders = chunk.map(() => '?').join(',');
        for (const table of sysTablesWithAssignment) {
          try {
            await db.prepare(`UPDATE ${table} SET assigned_cabinet_id = NULL, assigned_at = NULL, updated_at = CURRENT_TIMESTAMP, synced = 0 WHERE assigned_cabinet_id IN (${placeholders})`).run(chunk);
          } catch (e) { /* column may not exist yet, skip */ }
        }
      }
    }
    
    // 3. Soft delete session node maintenance records
    await db.prepare('UPDATE session_node_maintenance SET deleted = 1, synced = 0, updated_at = CURRENT_TIMESTAMP WHERE session_id = ?').run([sessionId]);
    
    // 4. Soft delete session node tracker records
    await db.prepare('UPDATE session_node_tracker SET deleted = 1, synced = 0, updated_at = CURRENT_TIMESTAMP WHERE session_id = ?').run([sessionId]);
    
    // 5. Soft delete session diagnostics
    await db.prepare('UPDATE session_diagnostics SET deleted = 1, synced = 0, updated_at = CURRENT_TIMESTAMP WHERE session_id = ?').run([sessionId]);
    
    // 6. Soft delete cabinets
    await db.prepare('UPDATE cabinets SET deleted = 1, synced = 0, updated_at = CURRENT_TIMESTAMP WHERE pm_session_id = ?').run([sessionId]);
    
    // 7. Finally soft delete the session
    const result = await db.prepare('UPDATE sessions SET deleted = 1, synced = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run([sessionId]);
    
    if (result.changes === 0) {
      return res.status(404).json({ error: 'Session not found' });
    }
    
    res.json({ success: true, message: 'Session marked for deletion and will be synced to cloud' });
  } catch (error) {
    console.error('Delete session error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Open a scheduled session now instead of waiting for its date
router.post('/:sessionId/activate', requireAuth, async (req, res) => {
  const sessionId = req.params.sessionId;
  try {
    const session = await db.prepare('SELECT status FROM sessions WHERE id = ? AND COALESCE(deleted, 0) = 0').get([sessionId]);
    if (!session) return res.status(404).json({ error: 'Session not found' });
    if (session.status === 'completed') {
      return res.status(400).json({ error: 'This session is already completed.' });
    }
    if (session.status !== 'active') {
      await db.prepare(
        "UPDATE sessions SET status = 'active', synced = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
      ).run([sessionId]);
    }
    res.json({ success: true, status: 'active' });
  } catch (error) {
    console.error('Activate session error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Get session details
// Check if session is completed (for frontend)
router.get('/:sessionId/status', requireAuth, async (req, res) => {
  const sessionId = req.params.sessionId;
  
  try {
    const session = await db.prepare('SELECT status FROM sessions WHERE id = ?').get([sessionId]);
    
    if (!session) {
      return res.status(404).json({ error: 'Session not found' });
    }
    
    res.json({ 
      sessionId,
      status: session.status,
      isCompleted: session.status === 'completed',
      isScheduled: session.status === 'scheduled',
    });
  } catch (error) {
    console.error('Get session status error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

router.get('/:sessionId', requireAuth, async (req, res) => {
  const sessionId = req.params.sessionId;
  
  try {
    await openDueScheduledSessions();
    const session = await db.prepare(`
      SELECT s.*, c.name as customer_name, c.location
      FROM sessions s
      LEFT JOIN customers c ON s.customer_id = c.id
      WHERE s.id = ?
    `).get([sessionId]);
    
    if (!session) {
      return res.status(404).json({ error: 'Session not found' });
    }
    
    const sessionCabinets = await db.prepare(`
      SELECT c.*, cl.location_name
      FROM cabinets c
      LEFT JOIN cabinet_locations cl ON c.location_id = cl.id AND COALESCE(cl.deleted, 0) = 0
      WHERE c.pm_session_id = ?
        AND COALESCE(c.deleted, 0) = 0
      ORDER BY cl.sort_order, cl.location_name, c.created_at
    `).all([sessionId]);
    
    // Get all locations for this session (synced cabinet_locations table)
    const locations = await db.prepare(`
      SELECT * FROM cabinet_locations 
      WHERE session_id = ? AND COALESCE(deleted, 0) = 0
      ORDER BY sort_order, location_name
    `).all([sessionId]);
    
    // Parse JSON fields for cabinets
    const cabinets = sessionCabinets.map(cabinet => ({
      ...cabinet,
      cabinet_type: cabinet.cabinet_type || 'cabinet',
      power_supplies: JSON.parse(cabinet.power_supplies || '[]'),
      distribution_blocks: JSON.parse(cabinet.distribution_blocks || '[]'),
      diodes: JSON.parse(cabinet.diodes || '[]'),
      media_converters: JSON.parse(cabinet.media_converters || '[]'),
      power_injected_baseplates: JSON.parse(cabinet.power_injected_baseplates || '[]'),
      network_equipment: JSON.parse(cabinet.network_equipment || '[]'),
      controllers: JSON.parse(cabinet.controllers || '[]'),
      workstations: JSON.parse(cabinet.workstations || '[]'),
      inspection: (() => {
        const base = JSON.parse(cabinet.inspection_data || '{}');
        // Merge top-level comments column into inspection so PDF template finds it
        if (cabinet.comments && cabinet.comments.trim() && !base.comments) {
          base.comments = cabinet.comments;
        }
        return base;
      })()
    }));

    // Controller/CIOC assignment stats
    const customerId = session.customer_id;
    let controllerAssignmentStats = { assigned: 0, total: 0 };
    
    if (session.status === 'completed') {
      // For COMPLETED sessions: compute stats from the frozen cabinet JSON data
      // This ensures historical data isn't affected by future duplications or reassignments
      let assignedFromJson = 0;
      for (const cab of cabinets) {
        const ctrls = cab.controllers || [];
        assignedFromJson += ctrls.filter(c => c.node_id).length;
        // Also count CIOCs if stored in controllers array
      }
      controllerAssignmentStats.assigned = assignedFromJson;
      controllerAssignmentStats.total = await resolveControllerAssignmentTotal(
        sessionId,
        customerId,
        assignedFromJson
      );
    } else {
      // For ACTIVE sessions: union of live sys_* assigned_cabinet_id AND cabinet JSON blobs
      const assignedNodeIds = new Set();
      for (const cab of cabinets) {
        const ctrls = cab.controllers || [];
        for (const c of ctrls) {
          if (c.node_id) assignedNodeIds.add(String(c.node_id));
        }
      }
      controllerAssignmentStats.assigned = assignedNodeIds.size;
      controllerAssignmentStats.total = await resolveControllerAssignmentTotal(
        sessionId,
        customerId,
        assignedNodeIds.size
      );
      // Controllers / CIOCs on this PM's equipment list that are in no cabinet yet
      // (typically new ones from a fresh registry import).
      if (customerId && session.status !== 'scheduled') {
        try {
          const excluded = await getSessionExcludedNodeIds(sessionId);
          const registry = await listCustomerRegistryNodesForScope(customerId);
          // Cabinet JSON may hold raw sys_* ids (59) or picker ids (2000059); names are unique per customer.
          const placedIds = new Set();
          const placedNames = new Set();
          for (const cab of cabinets) {
            for (const c of cab.controllers || []) {
              const raw = Number(c.node_id);
              if (Number.isFinite(raw) && raw > 0) {
                const offset = c.node_category === 'cioc' ? ID_CIOC : ID_CONTROLLER;
                placedIds.add(String(raw < ID_WORKSTATION ? raw + offset : raw));
              }
              if (c.node_name) placedNames.add(String(c.node_name).trim().toLowerCase());
            }
          }
          controllerAssignmentStats.unassigned = registry
            .filter((n) => (n.node_category === 'controller' || n.node_category === 'cioc')
              && !/-partner$/i.test(String(n.node_name || ''))
              && !excluded.has(String(n.id))
              && !placedIds.has(String(n.id))
              && !placedNames.has(String(n.node_name || '').trim().toLowerCase()))
            .map((n) => ({ id: n.id, name: n.node_name, type: n.node_type }))
            .sort((a, b) => String(a.name).localeCompare(String(b.name)));
        } catch (e) {
          console.warn('Unassigned controller lookup failed:', e.message);
        }
      }
    }

    const result = {
      ...session,
      cabinets,
      locations,
      controllerAssignmentStats
    };
    
    res.json(result);
  } catch (error) {
    console.error('Get session details error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Full session PDF (cabinets + diagnostics + equipment maintenance + PM notes)
router.post('/:sessionId/export-pdfs', requireAuth, async (req, res) => {
  const sessionId = req.params.sessionId;
  const log = (msg, ...args) => console.log('[PM-PDF]', msg, ...args);
  const logErr = (msg, ...args) => console.error('[PM-PDF]', msg, ...args);
  log('Request received', { sessionId });

  if (!pdfSupported()) {
    logErr('No Chrome or Edge found');
    return res.status(503).json({
      error: 'PDF export is not available',
      details: 'Reports print with Microsoft Edge or Google Chrome. Neither was found on this tablet.'
    });
  }

  try {
    const started = Date.now();
    const data = await loadSessionReportData(db, sessionId);
    if (!data) {
      return res.status(404).json({ error: 'Session not found' });
    }
    if (data.session.session_type === 'ii') {
      return res.status(400).json({ error: 'Use I&I export for I&I sessions' });
    }
    if (process.env.DEBUG_PDF === '1') {
      log('Risk assessment', JSON.stringify({
        siteScore: data.risk.siteScore,
        riskLevel: data.risk.riskLevel,
        domainScores: data.risk.domainScores,
        critical: data.risk.criticalIssues,
        moderate: data.risk.warnings,
        advisory: data.risk.slightIssues,
      }));
    }
    const fullHtml = renderSessionReport(data);
    log('HTML built', {
      cabinets: data.cabinets.length,
      equipment: data.maintenance.length,
      ioErrors: data.diagnostics.length,
      lengthKB: Math.round(fullHtml.length / 1024),
      ms: Date.now() - started,
    });

    // page.pdf() uses Chrome's printToPDF command, capped by the browser's protocolTimeout.
    const pdfBuffer = await withPdfPage(async (page) => {
      await setOfflinePdfContent(page, fullHtml, 60 * 1000);
      return page.pdf({
        format: 'Letter',
        printBackground: true,
        timeout: 15 * 60 * 1000,
        ...pdfHeaderFooter({
          customerName: data.customer.displayName,
          sessionName: data.session.session_name,
          generatedAt: data.generatedAt,
          isDraft: data.session.status !== 'completed',
        }),
      });
    });
    log('PDF generated', { sizeKB: Math.round(pdfBuffer.length / 1024), ms: Date.now() - started });

    const safeName = (data.session.session_name || 'Session').replace(/[^a-zA-Z0-9]/g, '_').substring(0, 50);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="PM-Session-Report-${safeName}.pdf"`);
    res.send(pdfBuffer);
  } catch (error) {
    logErr('FAILED', error.message);
    logErr('Stack:', error.stack);
    res.status(500).json({ error: 'PDF generation failed', details: error.message });
  }
});

// CSV for Excel: ?type=readings | equipment | errors
router.get('/:sessionId/export.csv', requireAuth, async (req, res) => {
  const type = String(req.query.type || 'readings').toLowerCase();
  if (!['readings', 'equipment', 'errors'].includes(type)) {
    return res.status(400).json({ error: 'type must be readings, equipment, or errors' });
  }
  try {
    const data = await loadSessionReportData(db, req.params.sessionId, { withPrevious: false });
    if (!data) return res.status(404).json({ error: 'Session not found' });
    const labels = data.customErrorLabels || {};
    const labelFor = (t) => labels[t] || String(t || '').replace(/_/g, ' ');
    const csv = type === 'equipment' ? equipmentCsv(data) : type === 'errors' ? ioCsv(data, labelFor) : readingsCsv(data);
    const safeName = (data.session.session_name || 'Session').replace(/[^a-zA-Z0-9]+/g, '_').substring(0, 50);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}-${type}.csv"`);
    res.send(csv);
  } catch (error) {
    console.error('Session CSV export error:', error);
    res.status(500).json({ error: 'Export failed' });
  }
});

// Labor timer + crew count for PM analytics
router.post('/:sessionId/timer', requireAuth, async (req, res) => {
  const sessionId = req.params.sessionId;
  const action = String(req.body?.action || '').toLowerCase();
  const crewRaw = req.body?.crew_count;

  try {
    const session = await db.prepare('SELECT * FROM sessions WHERE id = ?').get([sessionId]);
    if (!session) return res.status(404).json({ error: 'Session not found' });
    const completed = session.status === 'completed';
    if (completed && action === 'start') {
      return res.status(400).json({ error: 'Cannot start the timer on a completed session. You can still correct the logged time.' });
    }
    if (session.status === 'scheduled' && action === 'start') {
      return res.status(400).json({ error: lockedSessionMessage('scheduled') });
    }

    let crew = Math.max(1, Math.min(50, parseInt(crewRaw != null ? crewRaw : session.crew_count, 10) || 1));

    if (action === 'set_crew') {
      await db
        .prepare(
          `UPDATE sessions SET crew_count = ?, synced = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?`
        )
        .run([crew, sessionId]);
    } else if (action === 'start') {
      let active = Math.max(0, Number(session.active_seconds) || 0);
      if (Number(session.timer_running) === 1) {
        // already running — just update crew if provided
        if (crewRaw != null) {
          await db
            .prepare(
              `UPDATE sessions SET crew_count = ?, synced = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?`
            )
            .run([crew, sessionId]);
        }
      } else {
        await db
          .prepare(
            `UPDATE sessions
             SET active_seconds = ?, timer_running = 1, timer_started_at = CURRENT_TIMESTAMP,
                 crew_count = ?, synced = 0, updated_at = CURRENT_TIMESTAMP
             WHERE id = ?`
          )
          .run([active, crew, sessionId]);
      }
    } else if (action === 'pause' || action === 'stop') {
      await flushSessionTimer(sessionId);
      if (crewRaw != null) {
        await db
          .prepare(
            `UPDATE sessions SET crew_count = ?, synced = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?`
          )
          .run([crew, sessionId]);
      }
    } else if (action === 'set_time') {
      if (Number(session.timer_running) === 1) await flushSessionTimer(sessionId);
      const secs = Math.max(0, Math.min(60 * 60 * 24 * 60, parseInt(req.body?.active_seconds, 10) || 0));
      await db
        .prepare(
          `UPDATE sessions
           SET active_seconds = ?, timer_running = 0, timer_started_at = NULL,
               synced = 0, updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`
        )
        .run([secs, sessionId]);
    } else if (action === 'reset') {
      await db
        .prepare(
          `UPDATE sessions
           SET active_seconds = 0, timer_running = 0, timer_started_at = NULL,
               synced = 0, updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`
        )
        .run([sessionId]);
    } else {
      return res.status(400).json({ error: 'action must be start, pause, stop, set_time, set_crew, or reset' });
    }

    const updated = await db.prepare('SELECT * FROM sessions WHERE id = ?').get([sessionId]);
    const elapsed_seconds = computeElapsedSeconds(updated);
    res.json({
      success: true,
      session: updated,
      elapsed_seconds,
      timer_running: Number(updated.timer_running) === 1,
      crew_count: Math.max(1, Number(updated.crew_count) || 1),
    });
  } catch (error) {
    console.error('Session timer error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

const SIGNATURE_PATTERN = /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/;

/** Store the customer's name/title/signature. Returns an error message or null. */
async function saveCustomerSignoff(sessionId, body = {}) {
  const name = String(body.customer_signoff_name || '').trim().slice(0, 120);
  const title = String(body.customer_signoff_title || '').trim().slice(0, 120);
  const signature = String(body.customer_signature || '');
  if (!name && !signature) return null;
  if (signature && (!SIGNATURE_PATTERN.test(signature) || signature.length > 400000)) {
    return 'The signature image could not be read. Clear it and sign again.';
  }
  await db.prepare(`
    UPDATE sessions SET customer_signoff_name = ?, customer_signoff_title = ?, customer_signature = ?,
      customer_signed_at = CURRENT_TIMESTAMP, synced = 0, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run([name || null, title || null, signature || null, sessionId]);
  return null;
}

// Set who prepared the PM (also allowed on scheduled and completed sessions)
router.put('/:sessionId/prepared-by', requireAuth, async (req, res) => {
  try {
    const exists = await db.prepare('SELECT id FROM sessions WHERE id = ?').get([req.params.sessionId]);
    if (!exists) return res.status(404).json({ success: false, error: 'Session not found' });
    const people = sessionPeople.canonicalPeople(req.body?.people);
    await db.prepare(`
      UPDATE sessions SET prepared_by = ?, synced = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?
    `).run([sessionPeople.serializePeople(people), req.params.sessionId]);
    res.json({ success: true, people });
  } catch (error) {
    console.error('Save prepared-by error:', error);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

// Add or replace the customer sign-off (also allowed after the session is completed)
router.put('/:sessionId/signoff', requireAuth, async (req, res) => {
  try {
    const exists = await db.prepare('SELECT id FROM sessions WHERE id = ?').get([req.params.sessionId]);
    if (!exists) return res.status(404).json({ success: false, error: 'Session not found' });
    const error = await saveCustomerSignoff(req.params.sessionId, req.body || {});
    if (error) return res.status(400).json({ success: false, error });
    res.json({ success: true });
  } catch (error) {
    console.error('Save sign-off error:', error);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

// Complete PM session (optional body: { saveHistory: true } to record metrics for customer trend)
router.put('/:sessionId/complete', requireAuth, async (req, res) => {
  const sessionId = req.params.sessionId;
  const saveHistory = !!(req.body && req.body.saveHistory);
  
  try {
    // First, get the session to find the customer ID and name
    const session = await db.prepare('SELECT id, customer_id, session_name FROM sessions WHERE id = ?').get([sessionId]);
    
    if (!session) {
      return res.status(404).json({ error: 'Session not found' });
    }
    const signoffError = await saveCustomerSignoff(sessionId, req.body || {});
    if (signoffError) {
      return res.status(400).json({ error: signoffError });
    }
    
    // Create snapshots of all nodes for this customer at completion time
    // Pull from BOTH legacy nodes table AND sys_* tables for comprehensive snapshot
    const legacyNodes = await db.prepare(`
      SELECT n.*, c.cabinet_name as assigned_cabinet_name
      FROM nodes n
      LEFT JOIN cabinets c ON n.assigned_cabinet_id = c.id
      WHERE n.customer_id = ?
      ORDER BY n.node_type, n.node_name
    `).all([session.customer_id]);
    
    // Same id ranges as GET /nodes so snapshot original_node_id matches maintenance node_id (avoids note collision across Controller vs Computer)
    const ID_WORKSTATION = 1000000;
    const ID_CONTROLLER = 2000000;
    const ID_SWITCH = 3000000;
    const ID_CIOC = 4000000;

    // Also get nodes from sys_* tables (the real source of truth)
    const sysControllers = await db.prepare(`
      SELECT ctrl.id, ctrl.name as node_name, 'Controller' as node_type, ctrl.model,
             ctrl.serial_number as serial, ctrl.software_revision as firmware, ctrl.hardware_revision as version,
             'active' as status, ctrl.redundant, ctrl.assigned_cabinet_id,
             c.cabinet_name as assigned_cabinet_name
      FROM sys_controllers ctrl
      LEFT JOIN cabinets c ON ctrl.assigned_cabinet_id = c.id
      WHERE ctrl.customer_id = ?
    `).all([session.customer_id]);
    sysControllers.forEach((n) => { n.id = ID_CONTROLLER + n.id; });

    const sysCiocs = await db.prepare(`
      SELECT cioc.id, cioc.name as node_name,
        CASE WHEN LOWER(cioc.name) LIKE '%csls%' OR LOWER(cioc.name) LIKE '%charms logic solver%' OR LOWER(cioc.name) LIKE '%smart logic solver%' OR LOWER(cioc.model) LIKE '%csls%' OR LOWER(cioc.model) LIKE '%logic solver%' THEN 'CSLS' ELSE 'CIOC' END as node_type,
        cioc.model,
             cioc.serial_number as serial, cioc.software_revision as firmware, cioc.hardware_revision as version,
             'active' as status, cioc.redundant, cioc.assigned_cabinet_id,
             c.cabinet_name as assigned_cabinet_name
      FROM sys_charms_io_cards cioc
      LEFT JOIN cabinets c ON cioc.assigned_cabinet_id = c.id
      WHERE cioc.customer_id = ?
    `).all([session.customer_id]);
    sysCiocs.forEach((n) => { n.id = ID_CIOC + n.id; });

    const sysWorkstations = await db.prepare(`
      SELECT ws.id, ws.name as node_name, ws.type as node_type, ws.model,
             ws.dell_service_tag_number as serial, ws.software_revision as firmware, ws.dv_hotfixes as version,
             'active' as status, ws.redundant, ws.assigned_cabinet_id, ws.os_name, ws.bios_version,
             c.cabinet_name as assigned_cabinet_name
      FROM sys_workstations ws
      LEFT JOIN cabinets c ON ws.assigned_cabinet_id = c.id
      WHERE ws.customer_id = ?
    `).all([session.customer_id]);
    sysWorkstations.forEach((n) => { n.id = ID_WORKSTATION + n.id; });

    const sysSwitches = await db.prepare(`
      SELECT sw.id, sw.name as node_name, 'Smart Switch' as node_type, sw.model,
             sw.serial_number as serial, sw.software_revision as firmware, sw.hardware_revision as version,
             'active' as status, sw.assigned_cabinet_id,
             c.cabinet_name as assigned_cabinet_name
      FROM sys_smart_switches sw
      LEFT JOIN cabinets c ON sw.assigned_cabinet_id = c.id
      WHERE sw.customer_id = ?
    `).all([session.customer_id]);
    sysSwitches.forEach((n) => { n.id = ID_SWITCH + n.id; });

    // Combine all nodes, preferring sys_* tables, deduplicating by name
    const seenNames = new Set();
    const allNodes = [...sysControllers, ...sysCiocs, ...sysWorkstations, ...sysSwitches, ...legacyNodes];

    for (const node of allNodes) {
      const key = `${node.node_name}-${node.node_type}`;
      if (seenNames.has(key)) continue;
      seenNames.add(key);
      
      try {
        await db.prepare(`
          INSERT OR REPLACE INTO session_node_snapshots (
            session_id, original_node_id, node_name, node_type, model, description, 
            serial, firmware, version, status, redundant, os_name, os_service_pack,
            bios_version, oem_type_description, assigned_cabinet_name
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run([
          sessionId,
          node.id || node.original_node_id,
          node.node_name,
          node.node_type || 'Unknown',
          node.model,
          node.description || null,
          node.serial,
          node.firmware,
          node.version,
          node.status || 'active',
          node.redundant,
          node.os_name || null,
          node.os_service_pack || null,
          node.bios_version || null,
          node.oem_type_description || null,
          node.assigned_cabinet_name || null
        ]);
      } catch (snapshotError) {
        console.error('Error creating node snapshot:', snapshotError);
      }
    }
    
    // Save each machine's name on its maintenance row so this visit stays readable
    // after the customer's system registry is replaced.
    try {
      await stampBlankMaintenanceNames(db, session.customer_id, sessionId);
    } catch (stampError) {
      console.error('Error saving equipment names on completion:', stampError);
    }

    // Stop labor timer and mark the session completed
    await flushSessionTimer(sessionId);
    const result = await db.prepare('UPDATE sessions SET status = ?, completed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP, synced = 0 WHERE id = ?').run(['completed', sessionId]);
    
    if (result.changes === 0) {
      return res.status(404).json({ error: 'Session not found' });
    }
    
    // Mark all cabinets in this session as completed
    await db.prepare('UPDATE cabinets SET status = ?, synced = 0, updated_at = CURRENT_TIMESTAMP WHERE pm_session_id = ?').run(['completed', sessionId]);
    
    // Optionally save metrics to customer history for trend over time
    if (saveHistory && session.customer_id) {
      try {
        const sessionCabinets = await db.prepare('SELECT * FROM cabinets WHERE pm_session_id = ? AND COALESCE(deleted, 0) = 0 ORDER BY created_at').all([sessionId]);
        const cabinets = sessionCabinets.map((row) => {
          const inspection = (() => {
            try {
              return typeof row.inspection_data === 'string' ? JSON.parse(row.inspection_data || '{}') : (row.inspection_data || {});
            } catch (_) { return {}; }
          })();
          let controllers = JSON.parse(row.controllers || '[]');
          return {
            cabinet_name: row.cabinet_name || row.cabinet_location,
            cabinet_location: row.cabinet_location,
            power_supplies: JSON.parse(row.power_supplies || '[]'),
            distribution_blocks: JSON.parse(row.distribution_blocks || '[]'),
            diodes: JSON.parse(row.diodes || '[]'),
            media_converters: JSON.parse(row.media_converters || '[]'),
            power_injected_baseplates: JSON.parse(row.power_injected_baseplates || '[]'),
            network_equipment: JSON.parse(row.network_equipment || '[]'),
            controllers,
            workstations: JSON.parse(row.workstations || '[]'),
            inspection,
          };
        });
        const maintenanceRows = await db.prepare(`
          SELECT node_id, dv_checked, os_checked, macafee_checked, free_time, redundancy_checked, cold_restart_checked, has_io_errors, hdd_replaced, performance_type, performance_value, hf_updated, firmware_updated_checked, notes, completed
          FROM session_node_maintenance WHERE session_id = ? AND COALESCE(deleted, 0) != 1
        `).all([sessionId]);
        const nodes = [];
        const histWs = await db.prepare('SELECT id, name as node_name, type as node_type, model FROM sys_workstations WHERE customer_id = ? AND COALESCE(deleted,0)!=1').all([session.customer_id]);
        histWs.forEach((n) => { n.id = ID_WORKSTATION + n.id; });
        const histCtrl = await db.prepare("SELECT id, name as node_name, 'Controller' as node_type, model FROM sys_controllers WHERE customer_id = ? AND COALESCE(deleted,0)!=1").all([session.customer_id]);
        histCtrl.forEach((n) => { n.id = ID_CONTROLLER + n.id; });
        const histSw = await db.prepare("SELECT id, name as node_name, 'Smart Network Devices' as node_type, model FROM sys_smart_switches WHERE customer_id = ? AND COALESCE(deleted,0)!=1").all([session.customer_id]);
        histSw.forEach((n) => { n.id = ID_SWITCH + n.id; });
        const histCioc = await db.prepare("SELECT id, name as node_name, CASE WHEN LOWER(name) LIKE '%csls%' OR LOWER(name) LIKE '%charms logic solver%' OR LOWER(name) LIKE '%smart logic solver%' OR LOWER(model) LIKE '%csls%' OR LOWER(model) LIKE '%logic solver%' THEN 'CSLS' ELSE 'CIOC' END as node_type, model FROM sys_charms_io_cards WHERE customer_id = ? AND COALESCE(deleted,0)!=1").all([session.customer_id]);
        histCioc.forEach((n) => { n.id = ID_CIOC + n.id; });
        nodes.push(...histWs, ...histCtrl, ...histSw, ...histCioc);
        // Include custom nodes from legacy nodes table
        const histCustomRows = await db.prepare(`
          SELECT m.node_id, m.node_name, m.node_type,
                 n.customer_id AS legacy_customer_id, n.node_name AS legacy_name, n.node_type AS legacy_type,
                 n.model, n.serial
          FROM session_node_maintenance m
          LEFT JOIN nodes n ON n.id = m.node_id AND COALESCE(n.deleted, 0) = 0
          WHERE m.session_id = ? AND m.is_custom_node = 1 AND COALESCE(m.deleted, 0) != 1
        `).all([sessionId]);
        const histExistingIds = new Set(nodes.map(n => String(n.id)));
        for (const row of histCustomRows) {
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
          } : null, session.customer_id);
          if (cn && !histExistingIds.has(String(cn.id))) {
            nodes.push(cn);
            histExistingIds.add(String(cn.id));
          }
        }
        const excludedIds = await getSessionExcludedNodeIds(sessionId);
        const excludedNameKeys = await getSessionExcludedNameKeys(sessionId);
        const reportNodes = finalizeNodesForReport(nodes, excludedIds, excludedNameKeys);
        const maintByNode = {};
        maintenanceRows.forEach((m) => { maintByNode[m.node_id] = m; });
        const nodeMaintenanceData = reportNodes.map((n) => {
          const storedType = maintByNode[n.id]?.performance_type || null;
          const storedValue = maintByNode[n.id]?.performance_value ?? null;
          let performance_type = storedType || 'free_time';
          if (!storedType || (storedType === 'free_time' && storedValue >= 1 && storedValue <= 5)) {
            const inferred = getDefaultPerformanceType(n);
            if (inferred) performance_type = inferred;
          }
          return {
            ...n,
            dv_checked: Boolean(maintByNode[n.id]?.dv_checked),
            os_checked: Boolean(maintByNode[n.id]?.os_checked),
            macafee_checked: Boolean(maintByNode[n.id]?.macafee_checked),
            free_time: maintByNode[n.id]?.free_time || '',
            redundancy_checked: Boolean(maintByNode[n.id]?.redundancy_checked),
            cold_restart_checked: Boolean(maintByNode[n.id]?.cold_restart_checked),
            has_io_errors:
            maintByNode[n.id] === undefined
              ? true
              : maintByNode[n.id].has_io_errors == null
                ? true
                : Boolean(Number(maintByNode[n.id].has_io_errors)),
            hdd_replaced: Boolean(maintByNode[n.id]?.hdd_replaced),
            performance_type,
            performance_value: storedValue,
            hf_updated: Boolean(maintByNode[n.id]?.hf_updated),
            firmware_updated_checked: Boolean(maintByNode[n.id]?.firmware_updated_checked),
            notes: maintByNode[n.id]?.notes || '',
            completed: Boolean(maintByNode[n.id]?.completed),
          };
        });
        const riskResult = generateRiskAssessment(cabinets, nodeMaintenanceData);
        const excludedNamesHist = await getSessionExcludedControllerNames(sessionId);
        const diagRows = await db.prepare(
          'SELECT controller_name FROM session_diagnostics WHERE session_id = ? AND (deleted IS NULL OR deleted = 0)'
        ).all([sessionId]);
        const diagCount = {
          c: diagRows.filter(
            (d) => !isControllerNameExcluded(d.controller_name, excludedNamesHist)
          ).length,
        };
        const metricUuid = syncFieldsForInsert('customer_metric_history').uuid;
        await db.prepare(`
          INSERT INTO customer_metric_history (customer_id, session_id, session_name, recorded_at, error_count, risk_score, risk_level, total_components, failed_components, cabinet_count, domain_scores, coverage_completed, coverage_total, uuid, synced)
          VALUES (?, ?, ?, CURRENT_TIMESTAMP, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
        `).run([
          session.customer_id,
          sessionId,
          session.session_name || '',
          diagCount?.c ?? 0,
          riskResult.siteScore ?? 100,
          riskResult.riskLevel || '',
          riskResult.totalComponents ?? 0,
          riskResult.failedComponents ?? 0,
          cabinets.length,
          riskResult.domainScores ? JSON.stringify(riskResult.domainScores) : null,
          riskResult.coverageCompleted ?? 0,
          riskResult.coverageTotal ?? 0,
          metricUuid,
        ]);
      } catch (histErr) {
        console.error('Error saving customer metric history:', histErr);
      }
    }
    
    res.json({ success: true, message: 'Session marked as completed', savedToHistory: saveHistory });
  } catch (error) {
    console.error('Complete session error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});


/** "Plant PM-3/5/2026" -> "Plant PM-<today>"; falls back to appending today's date. */
function defaultDuplicateName(sourceName) {
  const d = new Date();
  const tail = `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()}`;
  const src = String(sourceName || '').trim();
  const li = src.match(/^(.+?)\s+I&I-\d{1,2}\/\d{1,2}\/\d{4}$/i);
  const lp = src.match(/^(.+?)\s+PM-\d{1,2}\/\d{1,2}\/\d{4}$/i);
  if (li) return `${li[1].trim()} I&I-${tail}`;
  if (lp) return `${lp[1].trim()} PM-${tail}`;
  if (/^I&I-\d{1,2}\/\d{1,2}\/\d{4}$/i.test(src)) return `I&I-${tail}`;
  if (/^PM-\d{1,2}\/\d{1,2}\/\d{4}$/i.test(src)) return `PM-${tail}`;
  const replaced = src.replace(/\d{1,2}\/\d{1,2}\/\d{2,4}/, tail);
  return replaced !== src ? replaced : `${src}-${tail}`;
}

async function sessionWithAssignmentStats(sessionId) {
  const session = await db.prepare(`
    SELECT s.*, c.name as customer_name, c.location
    FROM sessions s LEFT JOIN customers c ON s.customer_id = c.id
    WHERE s.id = ?
  `).get([sessionId]);
  const cabinetIds = (await db.prepare('SELECT id FROM cabinets WHERE pm_session_id = ?').all([sessionId])).map((c) => c.id);
  const stats = { assigned: 0, total: 0 };
  if (session.customer_id && cabinetIds.length) {
    const ph = cabinetIds.map(() => '?').join(',');
    try {
      const a = await db.prepare(`SELECT COUNT(*) as n FROM sys_controllers WHERE customer_id = ? AND assigned_cabinet_id IN (${ph})`).get([session.customer_id, ...cabinetIds]);
      const b = await db.prepare(`SELECT COUNT(*) as n FROM sys_charms_io_cards WHERE customer_id = ? AND assigned_cabinet_id IN (${ph})`).get([session.customer_id, ...cabinetIds]);
      stats.assigned = (a?.n || 0) + (b?.n || 0);
    } catch (_) { /* ignore */ }
  }
  stats.total = await resolveControllerAssignmentTotal(sessionId, session.customer_id, stats.assigned);
  return { ...session, controllerAssignmentStats: stats };
}

// Duplicate session: same structure as "New PM" starting from this session
router.post('/:sessionId/duplicate', requireAuth, async (req, res) => {
  const sourceSessionId = req.params.sessionId;
  const body = req.body || {};
  const scopeMode = String(body.node_scope || 'all').toLowerCase() === 'selected' ? 'selected' : 'all';
  const selectedIds = Array.isArray(body.node_ids) ? body.node_ids : [];
  if (scopeMode === 'selected' && selectedIds.length === 0) {
    return res.status(400).json({ error: 'Select at least one node to include in the duplicated session' });
  }
  const scheduledDate = normalizeScheduledDate(body.scheduled_date);
  if (body.scheduled_date && !scheduledDate) {
    return res.status(400).json({ error: 'Scheduled date must be a valid date (YYYY-MM-DD).' });
  }

  try {
    const source = await db.prepare('SELECT * FROM sessions WHERE id = ?').get([sourceSessionId]);
    if (!source) return res.status(404).json({ error: 'Source session not found' });

    const newSessionId = uuidv4();
    const sessionName = String(body.session_name || '').trim() || defaultDuplicateName(source.session_name);
    await db.prepare(
      'INSERT INTO sessions (id, customer_id, user_id, session_name, session_type, status, scheduled_date, uuid, synced) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)'
    ).run([
      newSessionId, source.customer_id, req.session.userId, sessionName,
      source.session_type || 'pm', statusForScheduledDate(scheduledDate), scheduledDate, uuidv4(),
    ]);

    const copied = await copySessionStructure(sourceSessionId, newSessionId, {
      cabinets: body.cabinets !== false,
      equipment: scopeMode === 'all' && body.equipment !== false,
      preparedBy: Boolean(body.prepared_by),
    });
    let nodeScopeStats = { copied: copied.excludedNodes, inheritedScope: copied.nodeScope };
    if (scopeMode === 'selected') {
      nodeScopeStats = await applySelectedNodeScope(newSessionId, source.customer_id, selectedIds);
      await setSessionNodeScope(newSessionId, 'selected');
    }

    res.json({
      success: true,
      session: await sessionWithAssignmentStats(newSessionId),
      copied,
      nodeScopeStats,
      message: 'Session duplicated successfully',
    });
  } catch (error) {
    console.error('Duplicate session error:', error);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Database error' });
  }
});

// Add custom node for session
router.post('/:sessionId/custom-node', requireAuth, async (req, res) => {
  const { sessionId } = req.params;
  const { node_name, node_type, model, serial, customer_id } = req.body;
  
  try {
    console.log('Adding custom node:', { sessionId, node_name, node_type, customer_id });
    
    // Check if node with this name already exists for this customer
    const existingNode = await db.prepare(`
      SELECT * FROM nodes WHERE customer_id = ? AND node_name = ?
    `).get([customer_id, node_name]);
    
    let nodeId;
    
    if (existingNode) {
      // Node already exists, just link it to this session
      nodeId = existingNode.id;
      console.log('Node already exists, using existing node ID:', nodeId);
    } else {
      const { uuid: nodeUuid } = syncFieldsForInsert('nodes');
      const result = await db.prepare(`
        INSERT INTO nodes (customer_id, node_name, node_type, model, serial, description, uuid, synced)
        VALUES (?, ?, ?, ?, ?, ?, ?, 0)
      `).run([customer_id, node_name, node_type, model || '', serial || '', 'Custom node added during PM', nodeUuid]);
      
      nodeId = result.lastInsertRowid;
      console.log('Created new node with ID:', nodeId);
    }
    
    // Check if maintenance entry already exists
    const existingMaintenance = await db.prepare(`
      SELECT * FROM session_node_maintenance WHERE session_id = ? AND node_id = ?
    `).get([sessionId, nodeId]);
    
    if (!existingMaintenance) {
      // Create a maintenance entry for this node and session
      await db.prepare(`
        INSERT INTO session_node_maintenance (session_id, node_id, is_custom_node, uuid, synced)
        VALUES (?, ?, 1, ?, 0)
      `).run([sessionId, nodeId, uuidv4()]);
      console.log('Created maintenance entry for node:', nodeId);
    } else {
      console.log('Maintenance entry already exists');
    }
    
    // Return the node
    const newNode = await db.prepare(`
      SELECT * FROM nodes WHERE id = ?
    `).get([nodeId]);
    
    console.log('Returning node:', newNode);
    res.json(newNode);
  } catch (error) {
    console.error('Error adding custom node:', error);
    res.status(500).json({ error: 'Failed to add custom node: ' + error.message });
  }
});

// List equipment removed from this PM session (for restore UI)
router.get('/:sessionId/removed-nodes', requireAuth, async (req, res) => {
  const { sessionId } = req.params;
  try {
    const rows = await db.prepare(`
      SELECT node_id, node_name, node_type, is_custom_node, updated_at
      FROM session_node_maintenance
      WHERE session_id = ? AND COALESCE(deleted, 0) = 1
      ORDER BY COALESCE(node_name, ''), node_id
    `).all([sessionId]);

    const byName = new Map();
    for (const row of rows) {
      let name = row.node_name;
      if (!name || !String(name).trim()) {
        name = (await resolveNodeNameById(row.node_id)) || `Node ${row.node_id}`;
      }
      const key = normalizeNodeNameKey(name) || String(name).trim().toLowerCase();
      const candidate = {
        node_id: row.node_id,
        node_name: name,
        node_type: row.node_type || null,
        is_custom_node: Boolean(row.is_custom_node),
        updated_at: row.updated_at,
      };
      const prev = byName.get(key);
      if (!prev) {
        byName.set(key, candidate);
        continue;
      }
      // Prefer registry (non-custom / higher synthetic id) so restore brings back the real node
      const prevScore = (prev.is_custom_node ? 0 : 2) + (Number(prev.node_id) >= ID_WORKSTATION ? 1 : 0);
      const nextScore = (candidate.is_custom_node ? 0 : 2) + (Number(candidate.node_id) >= ID_WORKSTATION ? 1 : 0);
      if (nextScore > prevScore) byName.set(key, candidate);
    }
    res.json([...byName.values()]);
  } catch (error) {
    console.error('List removed session nodes error:', error);
    res.status(500).json({ error: 'Failed to list removed nodes' });
  }
});

// Restore equipment previously removed from this PM session
router.post('/:sessionId/session-node/:nodeId/restore', requireAuth, async (req, res) => {
  const { sessionId, nodeId } = req.params;
  const nid = parseInt(nodeId, 10);
  if (Number.isNaN(nid)) {
    return res.status(400).json({ error: 'Invalid node id' });
  }

  try {
    if (await isSessionCompleted(sessionId)) {
      return res.status(403).json({ error: 'Cannot modify nodes — PM session is completed' });
    }

    const existing = await db.prepare(`
      SELECT * FROM session_node_maintenance WHERE session_id = ? AND node_id = ?
    `).get([sessionId, nid]);

    if (!existing || Number(existing.deleted) !== 1) {
      return res.status(404).json({ error: 'Removed node not found for this session' });
    }

    let nodeName = existing.node_name || (await resolveNodeNameById(nid));

    // Restore this node and any same-named tombstones (custom ↔ registry twins)
    if (nodeName && String(nodeName).trim()) {
      const tombstones = await db.prepare(`
        SELECT node_id, node_name FROM session_node_maintenance
        WHERE session_id = ? AND COALESCE(deleted, 0) = 1
      `).all([sessionId]);
      for (const row of tombstones) {
        const matchId = Number(row.node_id) === nid;
        const matchName = namesAreExact(row.node_name, nodeName);
        if (!matchId && !matchName) continue;
        await db.prepare(`
          UPDATE session_node_maintenance
          SET deleted = 0, synced = 0, updated_at = CURRENT_TIMESTAMP
          WHERE session_id = ? AND node_id = ?
        `).run([sessionId, row.node_id]);
      }
    } else {
      await db.prepare(`
        UPDATE session_node_maintenance
        SET deleted = 0, synced = 0, updated_at = CURRENT_TIMESTAMP
        WHERE session_id = ? AND node_id = ?
      `).run([sessionId, nid]);
    }

    // If it was a soft-deleted custom nodes row, revive it
    if (existing.is_custom_node || nid < ID_WORKSTATION) {
      await db.prepare(`
        UPDATE nodes SET deleted = 0, synced = 0, updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND COALESCE(deleted, 0) = 1
      `).run([nid]);
    }

    res.json({
      success: true,
      message: 'Equipment restored to session',
      node_id: nid,
      node_name: nodeName || null,
    });
  } catch (error) {
    console.error('Restore session node error:', error);
    res.status(500).json({ error: 'Failed to restore node to session' });
  }
});

// Remove a node from this PM session (registry or custom). Soft-deletes maintenance row
// and same-named siblings so custom/registry duplicates do not bounce back.
router.delete('/:sessionId/session-node/:nodeId', requireAuth, async (req, res) => {
  const { sessionId, nodeId } = req.params;
  const nid = parseInt(nodeId, 10);
  const hint = {
    node_name: req.body?.node_name || req.query?.node_name || null,
    node_type: req.body?.node_type || req.query?.node_type || null,
    is_custom_node: req.body?.is_custom_node,
  };

  // Legacy synthetic ids (e.g. io-DVNET002) are not numeric — exclude by name only
  if (Number.isNaN(nid)) {
    const name = hint.node_name || String(nodeId).replace(/^io-/i, '');
    if (!name) {
      return res.status(400).json({ error: 'Invalid node id' });
    }
    try {
      if (await isSessionCompleted(sessionId)) {
        return res.status(403).json({ error: 'Cannot modify nodes — PM session is completed' });
      }
      // Create a name tombstone so report/diagnostics stay filtered even if a synthetic returns
      const existing = await db.prepare(
        `SELECT * FROM session_node_maintenance WHERE session_id = ? AND LOWER(TRIM(COALESCE(node_name,''))) = LOWER(?)`
      ).get([sessionId, name]);
      if (existing) {
        await excludeNodeAndNameSiblings(sessionId, existing.node_id, {
          node_name: name,
          node_type: hint.node_type || existing.node_type,
        });
      } else {
        await db.prepare(`
          INSERT INTO session_node_maintenance
            (session_id, node_id, node_name, node_type, is_custom_node, deleted, uuid, synced)
          VALUES (?, ?, ?, ?, 0, 1, ?, 0)
        `).run([sessionId, -Math.abs(Date.now() % 1e9), name, hint.node_type || 'Controller', uuidv4()]);
      }
      return res.json({ success: true, message: 'Node removed from session' });
    } catch (error) {
      console.error('Remove session node error:', error);
      return res.status(500).json({ error: 'Failed to remove node from session' });
    }
  }

  try {
    if (await isSessionCompleted(sessionId)) {
      return res.status(403).json({ error: 'Cannot modify nodes — PM session is completed' });
    }

    const { existing } = await excludeNodeAndNameSiblings(sessionId, nid, hint);

    if (existing?.is_custom_node || nid < ID_WORKSTATION) {
      const others = await db.prepare(`
        SELECT COUNT(*) as count FROM session_node_maintenance
        WHERE node_id = ? AND session_id != ? AND COALESCE(deleted, 0) != 1
      `).get([nid, sessionId]);
      if ((others?.count ?? 0) === 0) {
        await softDeleteSyncRow(db, 'nodes', nid);
      }
    }

    res.json({ success: true, message: 'Node removed from session' });
  } catch (error) {
    console.error('Remove session node error:', error);
    res.status(500).json({ error: 'Failed to remove node from session' });
  }
});

// Delete custom node from session (same exclusion rules as session-node)
router.delete('/:sessionId/custom-node/:nodeId', requireAuth, async (req, res) => {
  const { sessionId, nodeId } = req.params;
  const nid = parseInt(nodeId, 10);
  if (Number.isNaN(nid)) {
    return res.status(400).json({ error: 'Invalid node id' });
  }

  try {
    const maintenance = await db.prepare(`
      SELECT is_custom_node, node_name, node_type FROM session_node_maintenance
      WHERE session_id = ? AND node_id = ? AND COALESCE(deleted, 0) != 1
    `).get([sessionId, nid]);

    if (!maintenance) {
      return res.status(404).json({ error: 'Node not found in this session' });
    }
    if (!maintenance.is_custom_node) {
      return res.status(400).json({ error: 'Use session-node removal for registry equipment' });
    }

    if (await isSessionCompleted(sessionId)) {
      return res.status(403).json({ error: 'Cannot modify nodes — PM session is completed' });
    }

    await excludeNodeAndNameSiblings(sessionId, nid, {
      node_name: maintenance.node_name,
      node_type: maintenance.node_type,
      is_custom_node: true,
    });

    const others = await db.prepare(`
      SELECT COUNT(*) as count FROM session_node_maintenance
      WHERE node_id = ? AND session_id != ? AND COALESCE(deleted, 0) != 1
    `).get([nid, sessionId]);
    if ((others?.count ?? 0) === 0) {
      await softDeleteSyncRow(db, 'nodes', nid);
    }

    res.json({ success: true, message: 'Custom node removed' });
  } catch (error) {
    console.error('Error deleting custom node:', error);
    res.status(500).json({ error: 'Failed to delete custom node' });
  }
});

module.exports = router;
