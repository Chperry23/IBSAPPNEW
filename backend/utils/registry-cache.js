/**
 * Registry rows for one customer, loaded once per request.
 * Resolving a session's equipment used to run several single-row queries for
 * every node id; with the cache each table is read once.
 */
const REGISTRY_SQL = {
  cioc: {
    alias: 'cio',
    sql: `SELECT cio.*, cio.name as node_name, c.cabinet_name as assigned_cabinet_name
          FROM sys_charms_io_cards cio
          LEFT JOIN cabinets c ON cio.assigned_cabinet_id = c.id
          WHERE cio.customer_id = ?`,
  },
  controller: {
    alias: 'ctrl',
    sql: `SELECT ctrl.*, ctrl.name as node_name, c.cabinet_name as assigned_cabinet_name
          FROM sys_controllers ctrl
          LEFT JOIN cabinets c ON ctrl.assigned_cabinet_id = c.id
          WHERE ctrl.customer_id = ?`,
  },
  switch: {
    alias: 'sw',
    sql: `SELECT sw.*, sw.name as node_name, c.cabinet_name as assigned_cabinet_name
          FROM sys_smart_switches sw
          LEFT JOIN cabinets c ON sw.assigned_cabinet_id = c.id
          WHERE sw.customer_id = ?`,
  },
  workstation: {
    alias: 'w',
    sql: `SELECT w.*, w.name as node_name, c.cabinet_name as assigned_cabinet_name
          FROM sys_workstations w
          LEFT JOIN cabinets c ON w.assigned_cabinet_id = c.id
          WHERE w.customer_id = ?`,
  },
  legacy: {
    alias: 'nodes',
    sql: 'SELECT *, node_name FROM nodes WHERE customer_id = ?',
  },
};

function isLive(row) {
  return row && (row.deleted == null || Number(row.deleted) === 0);
}

/** Whole tables, loaded lazily the first time each kind is asked for. */
function createRegistryCache(db, customerId) {
  const tables = new Map();
  const load = (kind) => {
    if (!tables.has(kind)) {
      const spec = REGISTRY_SQL[kind];
      tables.set(kind, db.prepare(spec.sql).all([customerId]).then((rows) => {
        const map = new Map();
        for (const row of rows) map.set(Number(row.id), row);
        return map;
      }));
    }
    return tables.get(kind);
  };
  return {
    customerId,
    async row(kind, id, { live = false } = {}) {
      const map = await load(kind);
      const row = map.get(Number(id));
      if (!row || (live && !isLive(row))) return undefined;
      return row;
    },
  };
}

/** Same interface, one query per lookup. For single resolves outside a loop. */
function createDirectRegistry(db, customerId) {
  return {
    customerId,
    async row(kind, id, { live = false } = {}) {
      const spec = REGISTRY_SQL[kind];
      const liveSql = live ? ` AND (${spec.alias}.deleted IS NULL OR ${spec.alias}.deleted = 0)` : '';
      const row = await db.prepare(`${spec.sql} AND ${spec.alias}.id = ?${liveSql}`).get([customerId, id]);
      return row || undefined;
    },
  };
}

module.exports = { createRegistryCache, createDirectRegistry, REGISTRY_SQL };
