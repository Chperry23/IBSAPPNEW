/**
 * Dell parts / HDD dispatch API — customer queue, CRUD, warranty, SDSR submit.
 */
const express = require('express');
const router = express.Router();
const fs = require('fs');
const path = require('path');
const db = require('../config/database');
const requireAuth = require('../middleware/auth');
const { syncFieldsForInsert, afterSyncableWrite, softDeleteSyncRow } = require('../utils/sync-write-helper');
const { lookupWarranty, lookupWarrantyBatched } = require('../services/dell-warranty');
const sdsr = require('../services/dell-sdsr');
const { loadDellEnv, getDellDispatchDefaults } = require('../utils/dell-env');
const {
  serializeDellRaw,
  appendDispatchHistory,
  historyFromInquiry,
  inquiryServiceSummary,
  parseHistory,
} = require('../utils/dell-dispatch-history');

const ID_WORKSTATION = 1000000;
/** Still shown in “open” queues / dashboard counts */
const DISPATCH_OPEN_STATUSES = ['draft', 'queued', 'submitted', 'issued', 'shipped', 'received'];
/** Local close-out — do not overwrite when refreshing from Dell */
const LOCAL_TERMINAL_STATUSES = new Set(['completed', 'installed']);

/** Prevent concurrent duplicate POST .../submit for the same dispatch row */
const submitInFlight = new Set();

function attachmentsDir() {
  const isPackaged = typeof process.pkg !== 'undefined';
  const root = isPackaged ? path.dirname(process.execPath) : path.resolve(__dirname, '../..');
  const dir = path.join(root, 'data', 'dell-dispatch');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function isDellServiceTag(tag) {
  const t = String(tag || '').trim().toUpperCase();
  return /^[A-Z0-9]{5,10}$/.test(t) && t.length >= 5;
}

async function resolveWorkstation(nodeId) {
  if (nodeId == null) return null;
  const id = Number(nodeId);
  if (id >= ID_WORKSTATION && id < 2000000) {
    return db.prepare(
      `SELECT id, name, type, model, computer_model, dell_service_tag_number
       FROM sys_workstations WHERE id = ? AND COALESCE(deleted,0)=0`
    ).get([id - ID_WORKSTATION]);
  }
  // Custom node with serial that might be a Dell tag
  const node = await db.prepare(
    `SELECT id, node_name as name, node_type as type, model, serial as dell_service_tag_number
     FROM nodes WHERE id = ? AND COALESCE(deleted,0)=0`
  ).get([id]);
  return node || null;
}

async function getCustomer(customerId) {
  return db.prepare(
    `SELECT * FROM customers WHERE id = ? AND COALESCE(deleted,0)=0`
  ).get([customerId]);
}

/** GET /api/dell-dispatches — all open/recent (dashboard) */
router.get('/api/dell-dispatches', requireAuth, async (req, res) => {
  try {
    const status = (req.query.status || 'open').toLowerCase();
    let sql = `
      SELECT d.*, c.name as customer_name, c.alias as customer_alias
      FROM dell_dispatches d
      LEFT JOIN customers c ON c.id = d.customer_id
      WHERE COALESCE(d.deleted,0)=0
    `;
    const params = [];
    if (status === 'open') {
      sql += ` AND d.status IN (${DISPATCH_OPEN_STATUSES.map(() => '?').join(',')})`;
      params.push(...DISPATCH_OPEN_STATUSES);
    } else if (status !== 'all') {
      sql += ` AND d.status = ?`;
      params.push(status);
    }
    sql += ` ORDER BY COALESCE(d.updated_at, d.created_at) DESC LIMIT 200`;
    const rows = await db.prepare(sql).all(params);
    const withAtts = await attachAttachments(rows);
    res.json(withAtts);
  } catch (error) {
    console.error('List dell dispatches error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

async function attachAttachments(rows) {
  if (!Array.isArray(rows) || !rows.length) return rows || [];
  const ids = rows.map((r) => r.id).filter(Boolean);
  if (!ids.length) return rows.map((r) => ({ ...r, attachments: [] }));
  const placeholders = ids.map(() => '?').join(',');
  const atts = await db.prepare(`
    SELECT id, dispatch_id, filename, mime_type, description, created_at
    FROM dell_dispatch_attachments
    WHERE dispatch_id IN (${placeholders})
    ORDER BY id ASC
  `).all(ids);
  const byDispatch = new Map();
  for (const a of atts) {
    if (!byDispatch.has(a.dispatch_id)) byDispatch.set(a.dispatch_id, []);
    byDispatch.get(a.dispatch_id).push({
      id: a.id,
      filename: a.filename,
      mime_type: a.mime_type,
      description: a.description,
      created_at: a.created_at,
      url: `/api/dell-dispatches/attachments/${a.id}`,
      is_image: /^image\//i.test(String(a.mime_type || '')),
    });
  }
  return rows.map((r) => ({ ...r, attachments: byDispatch.get(r.id) || [] }));
}
/** GET /api/dell-dispatches/status-summary — open count for dashboard */
router.get('/api/dell-dispatches/status-summary', requireAuth, async (req, res) => {
  try {
    const row = await db.prepare(`
      SELECT COUNT(*) as open_count
      FROM dell_dispatches
      WHERE COALESCE(deleted,0)=0
        AND status IN (${DISPATCH_OPEN_STATUSES.map(() => '?').join(',')})
    `).get(DISPATCH_OPEN_STATUSES);
    res.json({ open_count: row?.open_count || 0 });
  } catch (error) {
    console.error('Dell dispatch summary error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

/** GET /api/dell-dispatches/connection — OAuth + REST company-info probe */
router.get('/api/dell-dispatches/connection', requireAuth, async (req, res) => {
  try {
    const env = loadDellEnv();
    const sandbox = sdsr.isSandboxEnv(env);
    const configured = Boolean(
      env.DELL_DISPATCH_CLIENT_ID &&
        (sandbox ? env.DELL_DISPATCH_USER_ID : env.DELL_DISPATCH_TECH_EMAIL)
    );

    let oauthOk = false;
    let oauthError = null;
    try {
      await sdsr.getDispatchToken();
      oauthOk = true;
    } catch (e) {
      oauthError = e.message;
    }

    const login = oauthOk
      ? await sdsr.checkLogin()
      : { ok: false, ready: false, error: oauthError || 'OAuth token failed' };

    let hint = null;
    if (!configured) {
      hint = sandbox
        ? 'DELL.env is missing DELL_DISPATCH_CLIENT_ID or DELL_DISPATCH_USER_ID.'
        : 'DELL.env is missing DELL_DISPATCH_CLIENT_ID or DELL_DISPATCH_TECH_EMAIL (prod TDUser is your TechDirect email).';
    } else if (!oauthOk) {
      hint = 'Fix DELL_DISPATCH_CLIENT_ID / DELL_DISPATCH_CLIENT_SECRET / DELL_DISPATCH_TOKEN_URL.';
    } else if (!login.ok) {
      hint = sandbox
        ? 'OAuth works, but REST company-info failed. Confirm DELL_DISPATCH_USER_ID matches TechDirect Sandbox View details (TDUser).'
        : 'OAuth works, but REST company-info failed. Production TDUser must be your TechDirect email (DELL_DISPATCH_TECH_EMAIL), not the sandbox User ID.';
    } else if (sandbox) {
      hint =
        'REST Self-Dispatch is ready in Sandbox. Empty parts lists on real tags can be normal until production.';
    } else {
      hint = 'REST Self-Dispatch is ready on production. Empty parts for an in-warranty tag usually means a real Dell/config problem — not sandbox behavior.';
    }

    res.json({
      configured,
      sandbox,
      mode: 'rest',
      restBase: sdsr.restBase(env),
      oauthOk,
      oauthError,
      hint,
      ...login,
    });
  } catch (error) {
    res.json({ configured: false, ok: false, ready: false, oauthOk: false, mode: 'rest', error: error.message });
  }
});

/** GET /api/customers/:customerId/dell-parts/needed */
router.get('/api/customers/:customerId/dell-parts/needed', requireAuth, async (req, res) => {
  const customerId = req.params.customerId;
  try {
    const rows = await db.prepare(`
      SELECT m.node_id, m.notes, m.updated_at as flagged_at,
             s.id as session_id, s.session_name, s.created_at as session_date
      FROM session_node_maintenance m
      JOIN sessions s ON m.session_id = s.id
      WHERE s.customer_id = ?
        AND m.hdd_replaced = 1
        AND COALESCE(m.deleted,0)=0
        AND COALESCE(s.deleted,0)=0
      ORDER BY s.created_at DESC
    `).all([customerId]);

    const byNode = new Map();
    for (const row of rows) {
      const key = String(row.node_id);
      if (!byNode.has(key)) byNode.set(key, row);
    }

    const needed = [];
    for (const row of byNode.values()) {
      const ws = await resolveWorkstation(row.node_id);
      const tag = String(ws?.dell_service_tag_number || '').trim().toUpperCase();
      const dellCapable = isDellServiceTag(tag);

      let existing = null;
      if (dellCapable) {
        existing = await db.prepare(`
          SELECT id, status, dps_number, work_order, part_number, updated_at
          FROM dell_dispatches
          WHERE customer_id = ? AND UPPER(TRIM(service_tag)) = ?
            AND COALESCE(deleted,0)=0
            AND status IN (${DISPATCH_OPEN_STATUSES.map(() => '?').join(',')})
          ORDER BY updated_at DESC LIMIT 1
        `).get([customerId, tag, ...DISPATCH_OPEN_STATUSES]);
      }

      needed.push({
        node_id: row.node_id,
        node_name: ws?.name || `Node ${row.node_id}`,
        node_type: ws?.type || 'Workstation',
        model: ws?.computer_model || ws?.model || null,
        service_tag: dellCapable ? tag : null,
        dell_capable: dellCapable,
        session_id: row.session_id,
        session_name: row.session_name,
        session_date: row.session_date,
        notes: row.notes || '',
        existing_dispatch: existing || null,
        needs_request: dellCapable && !existing,
      });
    }

    res.json(needed);
  } catch (error) {
    console.error('Dell parts needed error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

/** GET /api/customers/:customerId/dell-dispatches */
router.get('/api/customers/:customerId/dell-dispatches', requireAuth, async (req, res) => {
  try {
    const rows = await db.prepare(`
      SELECT * FROM dell_dispatches
      WHERE customer_id = ? AND COALESCE(deleted,0)=0
      ORDER BY COALESCE(updated_at, created_at) DESC
    `).all([req.params.customerId]);
    res.json(await attachAttachments(rows));
  } catch (error) {
    console.error('Customer dell dispatches error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

/** GET /api/dell-dispatches/warranty/:serviceTag */
router.get('/api/dell-dispatches/warranty/:serviceTag', requireAuth, async (req, res) => {
  try {
    const results = await lookupWarranty(req.params.serviceTag);
    res.json(results[0] || { serviceTag: req.params.serviceTag, invalid: true, inCoverage: false });
  } catch (error) {
    console.error('Warranty lookup error:', error);
    res.status(502).json({ error: error.message || 'Warranty lookup failed' });
  }
});

/**
 * Map a workstation DB row to the API shape. Recomputes inCoverage from cached end date.
 */
function mapWorkstationWarrantyRow(w) {
  const tag = String(w.dell_service_tag_number || '').trim().toUpperCase();
  const hasTag = isDellServiceTag(tag);
  const checkedAt = w.warranty_checked_at || null;
  let warranty = null;
  if (hasTag && checkedAt) {
    const ends = w.warranty_ends || null;
    const inCoverage =
      ends != null && String(ends).trim() !== ''
        ? new Date(ends).getTime() >= Date.now()
        : w.warranty_in_coverage == null
          ? null
          : Boolean(w.warranty_in_coverage);
    warranty = {
      product: w.warranty_product || null,
      model: null,
      shipDate: w.warranty_ship_date || null,
      warrantyEnds: ends,
      inCoverage,
      serviceLevel: w.warranty_service_level || null,
      invalid: Boolean(w.warranty_invalid),
      cached: true,
    };
  }
  return {
    id: w.id,
    node_id: ID_WORKSTATION + Number(w.id),
    name: w.name,
    type: w.type,
    model: w.computer_model || w.model || null,
    os_name: w.os_name || null,
    service_tag: hasTag ? tag : (w.dell_service_tag_number || null),
    dell_capable: hasTag,
    warranty,
    warranty_checked_at: checkedAt,
  };
}

/**
 * GET /api/customers/:customerId/dell-warranty/workstations
 * Local cache only — does not call Dell.
 */
router.get('/api/customers/:customerId/dell-warranty/workstations', requireAuth, async (req, res) => {
  const customerId = req.params.customerId;
  try {
    const workstations = await db.prepare(`
      SELECT id, name, type, model, computer_model, dell_service_tag_number, os_name,
             warranty_ends, warranty_in_coverage, warranty_product, warranty_service_level,
             warranty_ship_date, warranty_invalid, warranty_checked_at
      FROM sys_workstations
      WHERE customer_id = ? AND COALESCE(deleted, 0) = 0
      ORDER BY name
    `).all([customerId]);

    const rows = workstations.map(mapWorkstationWarrantyRow);
    const tagCount = rows.filter((r) => r.dell_capable).length;
    const checkedTimes = rows.map((r) => r.warranty_checked_at).filter(Boolean);
    const latestCheck = checkedTimes.length
      ? checkedTimes.sort().reverse()[0]
      : null;
    const uncheckedWithTag = rows.filter((r) => r.dell_capable && !r.warranty).length;

    res.json({
      workstations: rows,
      tag_count: tagCount,
      unchecked_count: uncheckedWithTag,
      from_cache: true,
      warranty_error: null,
      checked_at: latestCheck,
    });
  } catch (error) {
    console.error('Workstation warranty list error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

/**
 * POST /api/customers/:customerId/dell-warranty/workstations/refresh
 * Calls Dell TechDirect, writes results onto sys_workstations, returns updated list.
 */
router.post('/api/customers/:customerId/dell-warranty/workstations/refresh', requireAuth, async (req, res) => {
  const customerId = req.params.customerId;
  try {
    const workstations = await db.prepare(`
      SELECT id, name, type, model, computer_model, dell_service_tag_number, os_name, uuid
      FROM sys_workstations
      WHERE customer_id = ? AND COALESCE(deleted, 0) = 0
      ORDER BY name
    `).all([customerId]);

    const tagged = workstations
      .map((w) => ({
        ...w,
        tag: String(w.dell_service_tag_number || '').trim().toUpperCase(),
      }))
      .filter((w) => isDellServiceTag(w.tag));

    let warrantyError = null;
    let warrantyByTag = new Map();
    const checkedAt = new Date().toISOString();

    if (tagged.length) {
      try {
        const results = await lookupWarrantyBatched(tagged.map((w) => w.tag));
        for (const row of results) {
          if (row.serviceTag) warrantyByTag.set(String(row.serviceTag).toUpperCase(), row);
        }
      } catch (e) {
        warrantyError = e.message || 'Warranty lookup failed';
        console.error('Customer workstation warranty refresh error:', e);
        return res.status(502).json({ error: warrantyError });
      }

      for (const w of tagged) {
        const warr = warrantyByTag.get(w.tag);
        const ends = warr?.warrantyEnds || null;
        const inCoverage = warr
          ? warr.inCoverage
            ? 1
            : 0
          : null;
        await db.prepare(`
          UPDATE sys_workstations SET
            warranty_ends = ?,
            warranty_in_coverage = ?,
            warranty_product = ?,
            warranty_service_level = ?,
            warranty_ship_date = ?,
            warranty_invalid = ?,
            warranty_checked_at = ?,
            synced = 0,
            updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run([
          ends,
          inCoverage,
          warr?.product || null,
          warr?.serviceLevel || null,
          warr?.shipDate || null,
          warr?.invalid ? 1 : 0,
          checkedAt,
          w.id,
        ]);
        await afterSyncableWrite(db, 'sys_workstations', w.id);
      }
    }

    const refreshed = await db.prepare(`
      SELECT id, name, type, model, computer_model, dell_service_tag_number, os_name,
             warranty_ends, warranty_in_coverage, warranty_product, warranty_service_level,
             warranty_ship_date, warranty_invalid, warranty_checked_at
      FROM sys_workstations
      WHERE customer_id = ? AND COALESCE(deleted, 0) = 0
      ORDER BY name
    `).all([customerId]);

    const rows = refreshed.map(mapWorkstationWarrantyRow);
    res.json({
      workstations: rows,
      tag_count: tagged.length,
      unchecked_count: 0,
      from_cache: false,
      warranty_error: null,
      checked_at: tagged.length ? checkedAt : null,
      message: tagged.length
        ? `Updated warranty for ${tagged.length} Dell tag${tagged.length === 1 ? '' : 's'}`
        : 'No Dell service tags to check',
    });
  } catch (error) {
    console.error('Workstation warranty refresh error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

/** GET /api/dell-dispatches/parts/:serviceTag */
router.get('/api/dell-dispatches/parts/:serviceTag', requireAuth, async (req, res) => {
  try {
    const result = await sdsr.getPartsByServiceTag(req.params.serviceTag);
    res.json(result);
  } catch (error) {
    console.error('Get parts error:', error);
    res.status(502).json({ ok: false, error: error.message, parts: [] });
  }
});

/** GET /api/customers/:customerId/dell-dispatches/prefill?nodeId= */
router.get('/api/customers/:customerId/dell-dispatches/prefill', requireAuth, async (req, res) => {
  try {
    const customer = await getCustomer(req.params.customerId);
    if (!customer) return res.status(404).json({ error: 'Customer not found' });

    const nodeId = req.query.nodeId ? Number(req.query.nodeId) : null;
    const ws = nodeId != null ? await resolveWorkstation(nodeId) : null;
    const tag = String(ws?.dell_service_tag_number || '').trim().toUpperCase();

    let sessionNotes = '';
    let sessionId = null;
    if (nodeId != null) {
      const maint = await db.prepare(`
        SELECT m.notes, m.session_id
        FROM session_node_maintenance m
        JOIN sessions s ON s.id = m.session_id
        WHERE s.customer_id = ? AND m.node_id = ? AND m.hdd_replaced = 1
          AND COALESCE(m.deleted,0)=0 AND COALESCE(s.deleted,0)=0
        ORDER BY s.created_at DESC LIMIT 1
      `).get([req.params.customerId, nodeId]);
      sessionNotes = maint?.notes || '';
      sessionId = maint?.session_id || null;
    }

    const env = loadDellEnv();
    const defaults = getDellDispatchDefaults();
    let warranty = null;
    if (isDellServiceTag(tag)) {
      try {
        const list = await lookupWarranty(tag);
        warranty = list[0] || null;
      } catch (e) {
        warranty = { error: e.message };
      }
    }

    // Production branch/customer come from company-info; sandbox uses View-details Group/Customer.
    let branchName = env.DELL_DISPATCH_GROUP_NAME || '';
    let dellCustomerName = env.DELL_DISPATCH_CUSTOMER_NAME || '';
    let track = 'Tier 1';
    try {
      const login = await sdsr.checkLogin();
      const rel = login.relationships?.[0];
      if (rel?.branchName) branchName = rel.branchName;
      if (rel?.customerName) dellCustomerName = rel.customerName;
      if (rel?.track) track = rel.track;
    } catch (_) {
      /* keep env defaults */
    }

    res.json({
      customer_id: customer.id,
      customer_name: customer.name,
      session_id: sessionId,
      node_id: nodeId,
      node_name: ws?.name || null,
      service_tag: isDellServiceTag(tag) ? tag : null,
      product_line: warranty?.product || ws?.computer_model || ws?.model || null,
      troubleshooting_note: String(sessionNotes || '').slice(0, 1000),
      // Always ECI dispatch contact / ship-to (self-replace parts to Lawrence)
      primary_contact_name: defaults.primary_contact_name,
      primary_contact_phone: defaults.primary_contact_phone,
      primary_contact_email: defaults.primary_contact_email,
      // Site contact as alternate when available
      alternate_contact_name: customer.contact_person || '',
      alternate_contact_phone: customer.phone || '',
      ship_address_line1: defaults.ship_address_line1,
      ship_address_line2: defaults.ship_address_line2,
      ship_city: defaults.ship_city,
      ship_state: defaults.ship_state,
      ship_zip: defaults.ship_zip,
      ship_country: defaults.ship_country,
      ship_timezone: defaults.ship_timezone,
      request_onsite_technician: defaults.request_onsite_technician,
      request_complete_care: defaults.request_complete_care,
      request_return_to_depot: defaults.request_return_to_depot,
      tech_email: env.DELL_DISPATCH_TECH_EMAIL || '',
      branch_name: branchName,
      dell_customer_name: dellCustomerName,
      track,
      warranty,
    });
  } catch (error) {
    console.error('Prefill error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

function mapBodyToRow(body, customerId) {
  return {
    customer_id: customerId,
    session_id: body.session_id || null,
    node_id: body.node_id != null ? Number(body.node_id) : null,
    node_name: body.node_name || null,
    service_tag: String(body.service_tag || '').trim().toUpperCase(),
    product_line: body.product_line || null,
    part_number: body.part_number || null,
    part_description: body.part_description || null,
    part_qty: Number(body.part_qty) || 1,
    part_ppid: body.part_ppid || null,
    troubleshooting_note: String(body.troubleshooting_note || '').slice(0, 1000),
    primary_contact_name: body.primary_contact_name || null,
    primary_contact_phone: body.primary_contact_phone || null,
    primary_contact_email: body.primary_contact_email || null,
    alternate_contact_name: body.alternate_contact_name || null,
    alternate_contact_phone: body.alternate_contact_phone || null,
    ship_address_line1: body.ship_address_line1 || null,
    ship_address_line2: body.ship_address_line2 || null,
    ship_city: body.ship_city || null,
    ship_state: body.ship_state || null,
    ship_zip: body.ship_zip || null,
    ship_country: body.ship_country || 'US',
    ship_timezone: body.ship_timezone || 'US/Eastern',
    reference_po: body.reference_po || null,
    request_complete_care: body.request_complete_care ? 1 : 0,
    request_return_to_depot: body.request_return_to_depot ? 1 : 0,
    request_onsite_technician: body.request_onsite_technician ? 1 : 0,
    branch_name: body.branch_name || null,
    dell_customer_name: body.dell_customer_name || null,
    track: body.track || 'Tier 1',
    warranty_ends: body.warranty_ends || null,
    warranty_in_coverage: body.warranty_in_coverage == null ? null : (body.warranty_in_coverage ? 1 : 0),
    created_by: body.created_by || null,
  };
}

function mapInquiryToLocalRow(inquiryRaw, customerId, customer, extras = {}) {
  const defaults = getDellDispatchDefaults();
  const part = Array.isArray(inquiryRaw?.parts) ? inquiryRaw.parts[0] : null;
  const prop = (name) => sdsr.propertyValue(inquiryRaw, name);
  const mapped = sdsr.mapDellStatusFromRow(inquiryRaw);
  const tag = String(prop('Unit.Serial') || extras.service_tag || '').trim().toUpperCase();

  return {
    customer_id: customerId,
    session_id: extras.session_id || null,
    node_id: extras.node_id != null ? Number(extras.node_id) : null,
    node_name: extras.node_name || null,
    service_tag: tag,
    product_line: extras.product_line || null,
    part_number: part?.part_number || part?.override_part_number || extras.part_number || null,
    part_description: part?.part_description || extras.part_description || null,
    part_qty: part?.quantity ?? extras.part_qty ?? 1,
    part_ppid: part?.ppid || extras.part_ppid || null,
    troubleshooting_note: String(
      inquiryRaw?.troubleshooting_notes || prop('Description') || extras.troubleshooting_note || ''
    ).slice(0, 1000),
    primary_contact_name: extras.primary_contact_name || defaults.primary_contact_name,
    primary_contact_phone: extras.primary_contact_phone || defaults.primary_contact_phone,
    primary_contact_email: extras.primary_contact_email || defaults.primary_contact_email,
    alternate_contact_name: extras.alternate_contact_name || customer?.contact_person || null,
    alternate_contact_phone: extras.alternate_contact_phone || customer?.phone || null,
    ship_address_line1: extras.ship_address_line1 || defaults.ship_address_line1,
    ship_address_line2: extras.ship_address_line2 || defaults.ship_address_line2,
    ship_city: extras.ship_city || defaults.ship_city,
    ship_state: extras.ship_state || defaults.ship_state,
    ship_zip: extras.ship_zip || defaults.ship_zip,
    ship_country: extras.ship_country || defaults.ship_country,
    ship_timezone: extras.ship_timezone || defaults.ship_timezone,
    reference_po: extras.reference_po || null,
    request_complete_care:
      extras.request_complete_care != null
        ? extras.request_complete_care
          ? 1
          : 0
        : defaults.request_complete_care
          ? 1
          : 0,
    request_return_to_depot:
      extras.request_return_to_depot != null
        ? extras.request_return_to_depot
          ? 1
          : 0
        : defaults.request_return_to_depot
          ? 1
          : 0,
    request_onsite_technician:
      extras.request_onsite_technician != null
        ? extras.request_onsite_technician
          ? 1
          : 0
        : defaults.request_onsite_technician
          ? 1
          : 0,
    branch_name: prop('Group.Description') || extras.branch_name || null,
    dell_customer_name: prop('Customer.FullName') || extras.dell_customer_name || null,
    track: extras.track || 'Tier 1',
    status: mapped,
    work_order: inquiryRaw?.code || extras.work_order || null,
    dps_number: inquiryRaw?.dps_number || inquiryRaw?.dell_dispatch_number || extras.dps_number || null,
    dell_status_raw: serializeDellRaw(inquiryRaw),
    dell_last_error: mapped === 'denied' ? inquiryRaw?.order_denied_reason || null : null,
    warranty_ends: extras.warranty_ends || null,
    warranty_in_coverage:
      extras.warranty_in_coverage == null ? null : extras.warranty_in_coverage ? 1 : 0,
  };
}

async function copyAttachmentsFromDispatch(fromDispatchId, toDispatchId) {
  const atts = await db
    .prepare('SELECT * FROM dell_dispatch_attachments WHERE dispatch_id = ?')
    .all([fromDispatchId]);
  if (!atts.length) return 0;
  const destDir = path.join(attachmentsDir(), String(toDispatchId));
  if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
  let copied = 0;
  for (const att of atts.slice(0, 8)) {
    if (!att.file_path || !fs.existsSync(att.file_path)) continue;
    const safeName = path.basename(att.filename || att.file_path).replace(/[^\w.\-]+/g, '_');
    const destPath = path.join(destDir, `${Date.now()}_${safeName}`);
    fs.copyFileSync(att.file_path, destPath);
    await db.prepare(`
      INSERT INTO dell_dispatch_attachments (dispatch_id, filename, mime_type, file_path, description)
      VALUES (?, ?, ?, ?, ?)
    `).run([toDispatchId, att.filename, att.mime_type, destPath, att.description || att.filename]);
    copied += 1;
  }
  return copied;
}

async function saveAttachments(dispatchId, files) {
  if (!Array.isArray(files) || !files.length) return [];
  const dir = path.join(attachmentsDir(), String(dispatchId));
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const saved = [];
  for (const file of files.slice(0, 8)) {
    if (!file?.filename || !file?.base64) continue;
    const safeName = path.basename(file.filename).replace(/[^\w.\-]+/g, '_');
    const mime = file.mime_type || file.mimeType
      || (/\.zip$/i.test(safeName) ? 'application/zip' : 'application/octet-stream');
    const filePath = path.join(dir, `${Date.now()}_${safeName}`);
    fs.writeFileSync(filePath, Buffer.from(file.base64, 'base64'));
    const result = await db.prepare(`
      INSERT INTO dell_dispatch_attachments (dispatch_id, filename, mime_type, file_path, description)
      VALUES (?, ?, ?, ?, ?)
    `).run([
      dispatchId,
      safeName,
      mime,
      filePath,
      file.description || safeName,
    ]);
    saved.push({
      id: result.lastInsertRowid,
      filename: safeName,
      mime_type: mime,
      description: file.description || safeName,
      base64: file.base64,
    });
  }
  return saved;
}

async function gatherHintCodes(customerId, serviceTag, excludeId = null) {
  const hintCodes = [];
  const params = [customerId];
  let sql = `
    SELECT work_order, dps_number, dell_last_error, dell_status_raw
    FROM dell_dispatches
    WHERE customer_id = ? AND COALESCE(deleted,0)=0
  `;
  if (serviceTag) {
    sql += ` AND UPPER(service_tag) = ?`;
    params.push(String(serviceTag).toUpperCase());
  }
  if (excludeId) {
    sql += ` AND id != ?`;
    params.push(excludeId);
  }
  const localRows = await db.prepare(sql).all(params);
  for (const l of localRows) {
    if (l.work_order) hintCodes.push(l.work_order);
    if (l.dps_number) hintCodes.push(l.dps_number);
    for (const text of [l.dell_last_error, l.dell_status_raw]) {
      const rel = sdsr.extractRelatedWorkOrder(text);
      if (rel) hintCodes.push(rel);
      const dps = sdsr.extractDpsNumber(text);
      if (dps) hintCodes.push(dps);
    }
  }
  return hintCodes;
}

function submitResultFromInquiry(inquiry, { source = 'dell_link', note = null } = {}) {
  const raw = inquiry.raw;
  const mapped = inquiry.mappedStatus || sdsr.mapDellStatusFromRow(raw);
  const wo = inquiry.dispatchCode || raw?.code || null;
  const dps = raw?.dps_number || raw?.dell_dispatch_number || inquiry.dpsNumber || null;
  return {
    status: mapped,
    dell_last_error: mapped === 'denied' ? raw?.order_denied_reason || note : null,
    dps_number: dps,
    work_order: wo,
    dell_status_raw: serializeDellRaw(raw),
    historyEntry: historyFromInquiry(raw, mapped, source),
    linked: mapped !== 'denied',
    message:
      note ||
      (mapped !== 'denied'
        ? `Linked to Dell work order ${wo}${dps ? ` (DPS ${dps})` : ''} — status “${inquiry.status || mapped}”.`
        : null),
  };
}

async function resolveDeniedToActiveInquiry(inquiryRow, row) {
  const deniedText = inquiryRow?.order_denied_reason || '';
  const relatedWo = sdsr.extractRelatedWorkOrder(deniedText);
  const dpsHint = sdsr.extractDpsNumber(deniedText);
  const hintCodes = await gatherHintCodes(row.customer_id, row.service_tag, row.id);
  const found = await sdsr.findDispatchByCriteria({
    code: relatedWo || undefined,
    dpsNumber: dpsHint || undefined,
    serviceTag: row.service_tag,
    hintCodes,
  });
  if (found.ok && found.raw && found.mappedStatus !== 'denied') {
    return submitResultFromInquiry(found, {
      source: 'dell_link',
      note: `Linked to existing Dell dispatch ${found.dispatchCode} — duplicate submit was not needed.`,
    });
  }
  return null;
}

async function findExistingDellLink(row) {
  const tag = String(row.service_tag || '').toUpperCase();
  if (!tag) return null;

  const hintCodes = await gatherHintCodes(row.customer_id, tag, row.id);
  const found = await sdsr.findDispatchByCriteria({
    serviceTag: tag,
    hintCodes,
  });
  if (found.ok && found.raw && found.mappedStatus !== 'denied') {
    return submitResultFromInquiry(found, {
      source: 'dell_link',
      note: `Linked to existing Dell work order ${found.dispatchCode} — no new request was created.`,
    });
  }
  return null;
}

async function softDeleteDuplicateLocals(customerId, serviceTag, keepId, partNumber) {
  const dupes = await db.prepare(`
    SELECT id FROM dell_dispatches
    WHERE customer_id = ? AND UPPER(service_tag) = ? AND id != ?
      AND COALESCE(deleted,0)=0
      AND (status = 'denied' OR work_order IS NULL OR part_number = ?)
  `).all([customerId, String(serviceTag).toUpperCase(), keepId, partNumber || '']);
  const deleted = [];
  for (const d of dupes) {
    const ok = await softDeleteSyncRow(db, 'dell_dispatches', d.id);
    if (ok) deleted.push(d.id);
  }
  return deleted;
}

async function trySubmitToDell(row, attachmentPayloads) {
  const login = await sdsr.checkLogin();
  if (!login.ok || !login.ready) {
    return {
      status: 'queued',
      dell_last_error: login.error || 'Dell SDSR REST company-info failed — saved locally for later submit',
      dps_number: null,
      work_order: null,
    };
  }

  const existing = await findExistingDellLink(row);
  if (existing?.linked) {
    if (row.id) {
      existing.deleted_duplicates = await softDeleteDuplicateLocals(
        row.customer_id,
        row.service_tag,
        row.id,
        row.part_number
      );
    }
    return existing;
  }

  // Prefer company-info relationships for branch/customer (esp. production).
  // Ignore leftover sandbox "API <hex>" values from older prefills.
  const rel = login.relationships?.[0];
  const looksLikeSandboxApiName = (v) => /^API\s+[0-9A-F]{20,}$/i.test(String(v || '').trim());
  const branchName =
    (!looksLikeSandboxApiName(row.branch_name) && row.branch_name) || rel?.branchName || row.branch_name;
  const dellCustomerName =
    (!looksLikeSandboxApiName(row.dell_customer_name) && row.dell_customer_name) ||
    rel?.customerName ||
    row.dell_customer_name;
  const created = await sdsr.createDispatch({
    serviceTag: row.service_tag,
    techEmail: row.primary_contact_email || loadDellEnv().DELL_DISPATCH_TECH_EMAIL,
    branchName,
    dellCustomerName,
    track: row.track || rel?.track || 'Tier 1',
    primaryContactName: row.primary_contact_name,
    primaryContactPhone: row.primary_contact_phone,
    primaryContactEmail: row.primary_contact_email,
    alternateContactName: row.alternate_contact_name,
    alternateContactPhone: row.alternate_contact_phone,
    countryIsoCode: row.ship_country || 'US',
    city: row.ship_city,
    state: row.ship_state,
    zip: row.ship_zip,
    addressLine1: row.ship_address_line1,
    addressLine2: row.ship_address_line2,
    timezone: row.ship_timezone,
    referencePo: row.reference_po,
    requestCompleteCare: Boolean(row.request_complete_care),
    requestReturnToDepot: Boolean(row.request_return_to_depot),
    requestOnsiteTechnician: Boolean(row.request_onsite_technician),
    troubleshootingNote: row.troubleshooting_note,
    parts: row.part_number
      ? [{ partNumber: row.part_number, ppid: row.part_ppid, quantity: row.part_qty || 1 }]
      : [],
    attachments: (attachmentPayloads || []).map((a) => ({
      filename: a.filename,
      mimeType: a.mime_type || a.mimeType,
      description: a.description,
      base64: a.base64,
    })),
  });

  if (!created.ok) {
    return {
      status: 'queued',
      dell_last_error: created.error || 'REST CreateDispatch failed',
      dps_number: null,
      work_order: null,
      dell_status_raw: serializeDellRaw(created.raw),
    };
  }

  const wo = created.workOrder || created.dpsNumber || created.dispatchCode || null;
  let mappedStatus = 'submitted';
  let dellRaw = serializeDellRaw(created.raw);
  let inquiryRow = null;

  if (wo) {
    const inquiry = await sdsr.getDispatchStatus(wo);
    if (inquiry.ok && inquiry.raw) {
      inquiryRow = inquiry.raw;
      dellRaw = serializeDellRaw(inquiry.raw);
      mappedStatus = inquiry.mappedStatus || sdsr.mapDellStatusFromRow(inquiry.raw) || 'submitted';
    }
  }

  if (mappedStatus === 'denied' && inquiryRow) {
    const resolved = await resolveDeniedToActiveInquiry(inquiryRow, row);
    if (resolved?.linked) {
      if (row.id) {
        resolved.deleted_duplicates = await softDeleteDuplicateLocals(
          row.customer_id,
          row.service_tag,
          row.id,
          row.part_number
        );
      }
      return resolved;
    }
  }

  const deniedNote =
    inquiryRow?.order_denied_reason ||
    (mappedStatus === 'denied' ? created.notes?.join('; ') || null : null);

  const dpsFromInquiry =
    inquiryRow?.dps_number || inquiryRow?.dell_dispatch_number || created.dpsNumber || null;

  return {
    status: mappedStatus,
    dell_last_error: deniedNote,
    dps_number: dpsFromInquiry,
    work_order: inquiryRow?.code || wo,
    dell_status_raw: dellRaw,
    linked: false,
    historyEntry: inquiryRow
      ? historyFromInquiry(inquiryRow, mappedStatus, 'dell_submit')
      : {
          source: 'dell_submit',
          local_status: mappedStatus,
          work_order: wo,
          note: deniedNote || created.notes?.join('; ') || (wo ? 'Submitted to Dell' : null),
        },
  };
}

/** POST /api/customers/:customerId/dell-dispatches — create + optional submit */
router.post('/api/customers/:customerId/dell-dispatches', requireAuth, async (req, res) => {
  const customerId = Number(req.params.customerId);
  try {
    const customer = await getCustomer(customerId);
    if (!customer) return res.status(404).json({ error: 'Customer not found' });

    const body = req.body || {};
    const row = mapBodyToRow(body, customerId);
    if (!isDellServiceTag(row.service_tag)) {
      return res.status(400).json({ error: 'Valid Dell service tag required' });
    }

    const draftOnly = Boolean(body.draft_only);
    const sync = syncFieldsForInsert('dell_dispatches');
    const insertParams = [
      row.customer_id, row.session_id, row.node_id, row.node_name, row.service_tag, row.product_line,
      row.part_number, row.part_description, row.part_qty, row.part_ppid, row.troubleshooting_note,
      row.primary_contact_name, row.primary_contact_phone, row.primary_contact_email,
      row.alternate_contact_name, row.alternate_contact_phone,
      row.ship_address_line1, row.ship_address_line2, row.ship_city, row.ship_state, row.ship_zip, row.ship_country, row.ship_timezone,
      row.reference_po, row.request_complete_care, row.request_return_to_depot, row.request_onsite_technician,
      row.branch_name, row.dell_customer_name, row.track, draftOnly ? 'draft' : 'queued',
      row.warranty_ends, row.warranty_in_coverage, row.created_by || req.session?.username || null,
      sync.uuid,
      0,
      0,
    ];
    const insert = await db.prepare(`
      INSERT INTO dell_dispatches (
        customer_id, session_id, node_id, node_name, service_tag, product_line,
        part_number, part_description, part_qty, part_ppid, troubleshooting_note,
        primary_contact_name, primary_contact_phone, primary_contact_email,
        alternate_contact_name, alternate_contact_phone,
        ship_address_line1, ship_address_line2, ship_city, ship_state, ship_zip, ship_country, ship_timezone,
        reference_po, request_complete_care, request_return_to_depot, request_onsite_technician,
        branch_name, dell_customer_name, track, status,
        warranty_ends, warranty_in_coverage, created_by,
        uuid, synced, deleted, created_at, updated_at
      ) VALUES (
        ?,?,?,?,?,?,
        ?,?,?,?,?,
        ?,?,?,
        ?,?,
        ?,?,?,?,?,?,?,
        ?,?,?,?,
        ?,?,?,?,
        ?,?,?,
        ?,?,?,
        CURRENT_TIMESTAMP,CURRENT_TIMESTAMP
      )
    `).run(insertParams);

    const dispatchId = insert.lastInsertRowid;
    const savedFiles = await saveAttachments(dispatchId, body.attachments || []);

    let submitResult = { status: draftOnly ? 'draft' : 'queued', dell_last_error: null, dps_number: null, work_order: null };
    if (!draftOnly) {
      submitResult = await trySubmitToDell({ ...row, id: dispatchId }, savedFiles);
    }

    await db.prepare(`
      UPDATE dell_dispatches SET
        status = ?, dps_number = ?, work_order = ?, dell_last_error = ?,
        dell_status_raw = ?,
        submitted_at = CASE WHEN ? IN ('submitted','issued','shipped','received','denied') THEN COALESCE(submitted_at, CURRENT_TIMESTAMP) ELSE submitted_at END,
        last_status_at = CURRENT_TIMESTAMP,
        synced = 0, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run([
      submitResult.status,
      submitResult.dps_number,
      submitResult.work_order,
      submitResult.dell_last_error,
      submitResult.dell_status_raw || null,
      submitResult.status,
      dispatchId,
    ]);

    if (!draftOnly && submitResult.historyEntry) {
      await appendDispatchHistory(dispatchId, submitResult.historyEntry);
    } else if (draftOnly) {
      await appendDispatchHistory(dispatchId, {
        source: 'local',
        local_status: 'draft',
        note: 'Draft saved on tablet',
      });
    }

    await afterSyncableWrite(db, 'dell_dispatches', dispatchId);
    const saved = await db.prepare('SELECT * FROM dell_dispatches WHERE id = ?').get([dispatchId]);
    const wo = submitResult.work_order || submitResult.dps_number;
    const removed = submitResult.deleted_duplicates?.length || 0;
    res.json({
      success: true,
      dispatch: saved,
      linked: Boolean(submitResult.linked),
      dell_ready: Boolean(wo) && submitResult.status !== 'denied',
      ok: Boolean(wo) && submitResult.status !== 'denied',
      work_order: wo || null,
      deleted_duplicates: submitResult.deleted_duplicates || [],
      message:
        submitResult.message ||
        (wo && submitResult.status !== 'denied'
          ? `Dell work order ${wo} — status “${submitResult.status}”.${removed ? ` Removed ${removed} duplicate local request(s).` : ''}`
          : submitResult.status === 'draft'
            ? 'Draft saved on this tablet (not sent to Dell yet).'
            : submitResult.dell_last_error
              ? `Saved locally — ${submitResult.dell_last_error}`
              : 'Saved locally and queued for Dell.'),
    });
  } catch (error) {
    console.error('Create dell dispatch error:', error);
    res.status(500).json({
      success: false,
      ok: false,
      error: error.message || 'Database error',
      message: `Could not save dispatch — ${error.message || 'database error'}`,
    });
  }
});

/** POST /api/dell-dispatches/:id/submit — retry SDSR submit for queued/draft */
router.post('/api/dell-dispatches/:id/submit', requireAuth, async (req, res) => {
  const dispatchId = Number(req.params.id);
  if (submitInFlight.has(dispatchId)) {
    return res.status(429).json({
      success: false,
      ok: false,
      error: 'Submit already in progress',
      message: 'A submit to Dell is already running for this dispatch. Please wait for it to finish.',
    });
  }

  submitInFlight.add(dispatchId);
  try {
    const row = await db.prepare('SELECT * FROM dell_dispatches WHERE id = ? AND COALESCE(deleted,0)=0').get([dispatchId]);
    if (!row) return res.status(404).json({ error: 'Not found', message: 'Dispatch not found.' });

    if (row.work_order || row.dps_number) {
      const wo = row.work_order || row.dps_number;
      return res.status(409).json({
        success: false,
        ok: false,
        error: 'Already submitted',
        dispatch: row,
        work_order: wo,
        message: `This dispatch already has Dell work order ${wo}. Use “Update from Dell” to refresh status.`,
      });
    }

    const atts = await db.prepare('SELECT * FROM dell_dispatch_attachments WHERE dispatch_id = ?').all([row.id]);
    const payloads = atts.map((a) => {
      let base64 = '';
      try {
        if (a.file_path && fs.existsSync(a.file_path)) {
          base64 = fs.readFileSync(a.file_path).toString('base64');
        }
      } catch (_) {}
      return { filename: a.filename, mime_type: a.mime_type, description: a.description, base64 };
    });

    const submitResult = await trySubmitToDell(row, payloads);
    await db.prepare(`
      UPDATE dell_dispatches SET
        status = ?, dps_number = COALESCE(?, dps_number), work_order = COALESCE(?, work_order),
        dell_last_error = ?, dell_status_raw = ?,
        submitted_at = CASE WHEN ? IN ('submitted','issued','shipped','received','denied') THEN COALESCE(submitted_at, CURRENT_TIMESTAMP) ELSE submitted_at END,
        last_status_at = CURRENT_TIMESTAMP, synced = 0, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run([
      submitResult.status,
      submitResult.dps_number,
      submitResult.work_order,
      submitResult.dell_last_error,
      submitResult.dell_status_raw || null,
      submitResult.status,
      row.id,
    ]);
    if (submitResult.historyEntry) {
      await appendDispatchHistory(row.id, submitResult.historyEntry);
    }
    await afterSyncableWrite(db, 'dell_dispatches', row.id);
    const saved = await db.prepare('SELECT * FROM dell_dispatches WHERE id = ?').get([row.id]);
    const wo = submitResult.work_order || submitResult.dps_number || saved?.work_order || saved?.dps_number;
    if (wo && submitResult.status === 'denied') {
      return res.json({
        success: true,
        ok: false,
        dispatch: saved,
        work_order: wo,
        message: `Dell work order ${wo} was denied — ${submitResult.dell_last_error || 'see status timeline for details'}.`,
      });
    }
    if (wo && submitResult.status !== 'queued') {
      const removed = submitResult.deleted_duplicates?.length || 0;
      return res.json({
        success: true,
        ok: submitResult.status !== 'denied',
        linked: Boolean(submitResult.linked),
        dispatch: saved,
        work_order: wo,
        deleted_duplicates: submitResult.deleted_duplicates || [],
        message:
          submitResult.message ||
          `Dell work order ${wo} — status “${saved.status}”.${removed ? ` Removed ${removed} duplicate local request(s).` : ''}`,
      });
    }
    const errText = submitResult.dell_last_error || 'Dell did not return a work order';
    return res.status(502).json({
      success: false,
      ok: false,
      dispatch: saved,
      error: errText,
      message: `Could not submit to Dell — ${errText}. The request is still saved locally; you can try again.`,
    });
  } catch (error) {
    console.error('Submit dell dispatch error:', error);
    res.status(500).json({
      success: false,
      ok: false,
      error: error.message || 'Submit failed',
      message: `Submit failed — ${error.message || 'unexpected error'}. Try again in a moment.`,
    });
  } finally {
    submitInFlight.delete(dispatchId);
  }
});

/** POST /api/dell-dispatches/:id/attachments — add photos, logs, or a TSR zip to an existing dispatch */
router.post('/api/dell-dispatches/:id/attachments', requireAuth, async (req, res) => {
  try {
    const dispatchId = req.params.id;
    const existing = await db
      .prepare(`SELECT id FROM dell_dispatches WHERE id = ? AND COALESCE(deleted, 0) = 0`)
      .get([dispatchId]);
    if (!existing) return res.status(404).json({ error: 'Dispatch not found' });

    const files = Array.isArray(req.body?.attachments) ? req.body.attachments : [];
    if (!files.length) return res.status(400).json({ error: 'Choose a file to upload' });

    const tooBig = files.find((f) => f?.base64 && f.base64.length > 28 * 1024 * 1024);
    if (tooBig) {
      return res.status(400).json({ error: `${tooBig.filename || 'File'} is over 20 MB` });
    }

    const countRow = await db
      .prepare(`SELECT COUNT(*) AS c FROM dell_dispatch_attachments WHERE dispatch_id = ?`)
      .get([dispatchId]);
    const room = Math.max(0, 8 - (countRow?.c || 0));
    if (!room) return res.status(400).json({ error: 'This dispatch already has 8 files' });

    const saved = await saveAttachments(dispatchId, files.slice(0, room));
    res.json({
      success: true,
      attachments: saved.map(({ base64, ...rest }) => rest),
    });
  } catch (error) {
    console.error('Add dispatch attachment error:', error);
    res.status(500).json({ error: error.message || 'Could not save the file' });
  }
});

/** GET /api/dell-dispatches/attachments/:attachmentId — preview/download evidence file */
router.get('/api/dell-dispatches/attachments/:attachmentId', requireAuth, async (req, res) => {
  try {
    const att = await db.prepare(`
      SELECT a.*, d.customer_id
      FROM dell_dispatch_attachments a
      JOIN dell_dispatches d ON d.id = a.dispatch_id
      WHERE a.id = ? AND COALESCE(d.deleted,0)=0
    `).get([req.params.attachmentId]);
    if (!att?.file_path || !fs.existsSync(att.file_path)) {
      return res.status(404).json({ error: 'Attachment not found' });
    }
    if (att.mime_type) res.type(att.mime_type);
    res.setHeader(
      'Content-Disposition',
      `${req.query.download ? 'attachment' : 'inline'}; filename="${String(att.filename || 'file').replace(/"/g, '')}"`
    );
    fs.createReadStream(att.file_path).pipe(res);
  } catch (error) {
    console.error('Attachment serve error:', error);
    res.status(500).json({ error: error.message || 'Failed to read attachment' });
  }
});

/** POST /api/dell-dispatches/:id/refresh-status */
router.post('/api/dell-dispatches/:id/refresh-status', requireAuth, async (req, res) => {
  try {
    const row = await db.prepare('SELECT * FROM dell_dispatches WHERE id = ? AND COALESCE(deleted,0)=0').get([req.params.id]);
    if (!row) return res.status(404).json({ error: 'Not found' });
    const code = row.dps_number || row.work_order;
    if (!code) return res.status(400).json({ error: 'No DPS / work order to check yet' });

    const status = await sdsr.getDispatchStatus(code);
    if (!status.ok) {
      await db.prepare(`
        UPDATE dell_dispatches SET dell_last_error = ?, last_status_at = CURRENT_TIMESTAMP, synced = 0, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run([status.error, row.id]);
      await afterSyncableWrite(db, 'dell_dispatches', row.id);
      return res.status(502).json({
        error: status.error,
        message: `Could not refresh from Dell — ${status.error}`,
      });
    }

    const mapped = status.mappedStatus || sdsr.mapDellStatusFromRow(status.raw) || row.status;
    const rawText = serializeDellRaw(status.raw);
    const deniedNote = status.orderDeniedReason || null;
    const keepLocalClose =
      LOCAL_TERMINAL_STATUSES.has(row.status) && mapped !== 'denied';
    const nextStatus = keepLocalClose ? row.status : mapped;
    await db.prepare(`
      UPDATE dell_dispatches SET
        status = ?, dps_number = COALESCE(?, dps_number), work_order = COALESCE(?, work_order),
        dell_status_raw = ?, dell_last_error = ?,
        last_status_at = CURRENT_TIMESTAMP, synced = 0, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run([
      nextStatus,
      status.dpsNumber,
      status.dispatchCode,
      rawText,
      mapped === 'denied' ? deniedNote : null,
      row.id,
    ]);
    await appendDispatchHistory(row.id, historyFromInquiry(status.raw, mapped, 'dell_refresh'));
    await afterSyncableWrite(db, 'dell_dispatches', row.id);
    const saved = await db.prepare('SELECT * FROM dell_dispatches WHERE id = ?').get([row.id]);
    const [withAtts] = await attachAttachments([saved]);
    const statusLabel = status.status || status.result || mapped;
    const detailBits = [status.statusDetail, deniedNote].filter(Boolean);
    const serviceSummary = inquiryServiceSummary(status.raw);
    res.json({
      success: true,
      dispatch: withAtts || saved,
      dell: {
        status: status.status,
        statusDetail: status.statusDetail,
        result: status.result,
        mappedStatus: mapped,
        dpsNumber: status.dpsNumber,
        dispatchCode: status.dispatchCode,
        orderDeniedReason: deniedNote,
        raw: status.raw || null,
      },
      message: serviceSummary
        ? `Dell: ${statusLabel} — ${serviceSummary}`
        : detailBits.length
          ? `Dell: ${statusLabel} — ${detailBits.join(' · ')}`
          : `Dell status: ${statusLabel} (tracker: ${mapped})`,
    });
  } catch (error) {
    console.error('Refresh status error:', error);
    res.status(500).json({ error: error.message || 'Refresh failed' });
  }
});

/** POST /api/dell-dispatches/:id/resubmit */
router.post('/api/dell-dispatches/:id/resubmit', requireAuth, async (req, res) => {
  try {
    const row = await db.prepare('SELECT * FROM dell_dispatches WHERE id = ? AND COALESCE(deleted,0)=0').get([req.params.id]);
    if (!row) return res.status(404).json({ error: 'Not found' });
    const code = row.dps_number || row.work_order;
    if (!code) return res.status(400).json({ error: 'No DPS / work order to resubmit' });

    const result = await sdsr.resubmitDispatch(code);
    if (!result.ok) {
      return res.status(502).json({ error: result.error });
    }
    const mapped = sdsr.mapDellStatus(result.status) || 'submitted';
    await db.prepare(`
      UPDATE dell_dispatches SET status = ?, dell_status_raw = ?, dell_last_error = NULL,
        last_status_at = CURRENT_TIMESTAMP, synced = 0, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run([mapped, result.status, row.id]);
    await afterSyncableWrite(db, 'dell_dispatches', row.id);
    const saved = await db.prepare('SELECT * FROM dell_dispatches WHERE id = ?').get([row.id]);
    res.json({ success: true, dispatch: saved });
  } catch (error) {
    console.error('Resubmit error:', error);
    res.status(500).json({ error: error.message || 'Resubmit failed' });
  }
});

/** PATCH /api/dell-dispatches/:id — local status (received / complete / etc.) */
router.patch('/api/dell-dispatches/:id', requireAuth, async (req, res) => {
  try {
    const row = await db.prepare('SELECT * FROM dell_dispatches WHERE id = ? AND COALESCE(deleted,0)=0').get([req.params.id]);
    if (!row) return res.status(404).json({ error: 'Not found' });
    const status = String(req.body?.status || '').trim().toLowerCase();
    const allowed = new Set(['received', 'installed', 'completed', 'draft', 'denied']);
    if (!status || !allowed.has(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }
    if (LOCAL_TERMINAL_STATUSES.has(row.status) && status !== row.status) {
      return res.status(400).json({ error: 'Dispatch is already marked complete locally' });
    }
    if (['completed', 'installed'].includes(status) && row.status === 'denied') {
      return res.status(400).json({ error: 'Denied dispatches cannot be marked complete' });
    }
    const note =
      status === 'completed'
        ? 'Marked complete on this tablet (Dell portal status may still be in progress).'
        : `Marked “${status}” on this tablet`;
    await db.prepare(`
      UPDATE dell_dispatches SET status = ?, synced = 0, updated_at = CURRENT_TIMESTAMP, last_status_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run([status, row.id]);
    await appendDispatchHistory(row.id, {
      source: 'local',
      local_status: status,
      work_order: row.work_order || row.dps_number || null,
      note,
    });
    await afterSyncableWrite(db, 'dell_dispatches', row.id);
    const saved = await db.prepare('SELECT * FROM dell_dispatches WHERE id = ?').get([row.id]);
    res.json({ success: true, dispatch: saved });
  } catch (error) {
    console.error('Patch dell dispatch error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

/** DELETE /api/dell-dispatches/:id — soft delete */
router.delete('/api/dell-dispatches/:id', requireAuth, async (req, res) => {
  try {
    const ok = await softDeleteSyncRow(db, 'dell_dispatches', req.params.id);
    if (!ok) return res.status(404).json({ error: 'Not found' });
    res.json({ success: true, message: 'Dispatch request deleted.' });
  } catch (error) {
    console.error('Delete dell dispatch error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

module.exports = router;
