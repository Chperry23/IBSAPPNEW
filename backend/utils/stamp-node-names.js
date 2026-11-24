/**
 * Save the equipment name on session maintenance rows that only have a blank or "Node 47" label.
 * A saved name keeps a finished visit readable after the customer's system registry is replaced.
 *
 * Screen ids (2000047) say which table the machine is in. A raw id (47) is used only
 * when this customer has that number in exactly one registry table.
 */
const PLACEHOLDER_NAME_SQL = `(
  node_name IS NULL OR TRIM(node_name) = ''
  OR (
    node_name LIKE 'Node %'
    AND TRIM(SUBSTR(node_name, 6)) != ''
    AND TRIM(SUBSTR(node_name, 6)) NOT GLOB '*[^0-9]*'
  )
)`;

const SPECS = [
  { table: 'sys_controllers', base: 2000000, nodeType: 'Controller' },
  { table: 'sys_charms_io_cards', base: 4000000, nodeType: 'CIOC' },
  { table: 'sys_smart_switches', base: 3000000, nodeType: 'Smart Network Devices' },
  { table: 'sys_workstations', base: 1000000, nodeType: null },
];

async function stampBlankMaintenanceNames(db, customerId, sessionId = null) {
  const sessionFilter = sessionId
    ? 'session_id = ?'
    : 'session_id IN (SELECT id FROM sessions WHERE customer_id = ?)';
  const scopeValue = sessionId || customerId;

  for (const spec of SPECS) {
    const typeValue = spec.nodeType
      ? `'${spec.nodeType}'`
      : `COALESCE((SELECT r.type FROM ${spec.table} r WHERE r.customer_id = ? AND COALESCE(r.deleted, 0) = 0 AND r.id + ${spec.base} = session_node_maintenance.node_id), 'Workstation')`;

    await db.prepare(
      `UPDATE session_node_maintenance
       SET node_name = (
             SELECT r.name FROM ${spec.table} r
             WHERE r.customer_id = ? AND COALESCE(r.deleted, 0) = 0
               AND r.id + ${spec.base} = session_node_maintenance.node_id
           ),
           node_type = CASE
             WHEN node_type IS NULL OR TRIM(node_type) = '' THEN ${typeValue}
             ELSE node_type
           END,
           synced = 0,
           updated_at = CURRENT_TIMESTAMP
       WHERE COALESCE(deleted, 0) = 0
         AND ${PLACEHOLDER_NAME_SQL}
         AND ${sessionFilter}
         AND node_id IN (
           SELECT id + ${spec.base} FROM ${spec.table}
           WHERE customer_id = ? AND COALESCE(deleted, 0) = 0
         )`
    ).run(
      spec.nodeType
        ? [customerId, scopeValue, customerId]
        : [customerId, customerId, scopeValue, customerId]
    );

    const others = SPECS
      .filter((other) => other.table !== spec.table)
      .map((other) => `SELECT id FROM ${other.table} WHERE customer_id = ? AND COALESCE(deleted, 0) = 0`)
      .join(' UNION ALL ');

    await db.prepare(
      `UPDATE session_node_maintenance
       SET node_name = (
             SELECT r.name FROM ${spec.table} r
             WHERE r.customer_id = ? AND COALESCE(r.deleted, 0) = 0
               AND r.id = session_node_maintenance.node_id
           ),
           node_type = CASE
             WHEN node_type IS NULL OR TRIM(node_type) = '' THEN ${spec.nodeType ? `'${spec.nodeType}'` : "'Workstation'"}
             ELSE node_type
           END,
           synced = 0,
           updated_at = CURRENT_TIMESTAMP
       WHERE COALESCE(deleted, 0) = 0
         AND node_id > 0 AND node_id < 1000000
         AND ${PLACEHOLDER_NAME_SQL}
         AND ${sessionFilter}
         AND node_id IN (
           SELECT id FROM ${spec.table} WHERE customer_id = ? AND COALESCE(deleted, 0) = 0
         )
         AND node_id NOT IN (${others})`
    ).run([customerId, scopeValue, customerId, customerId, customerId, customerId]);
  }
}

module.exports = { stampBlankMaintenanceNames, PLACEHOLDER_NAME_SQL };
