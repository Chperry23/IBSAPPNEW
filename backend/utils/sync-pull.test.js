const assert = require('assert');
const { latestChangesOnly, payloadMatchesLocal } = require('./sync-pull');
const { chunkObject } = require('../services/sync-client');
const { matchRowsByValues, registryValueUnchanged } = require('./registry-replace');

// Only the last change for a row is applied; order and uuid-less changes are kept.
const page = [
  { server_version: 1, table_name: 'cabinets', uuid: 'a', operation: 'upsert', payload: { v: 1 } },
  { server_version: 2, table_name: 'cabinets', uuid: 'b', operation: 'upsert', payload: { v: 1 } },
  { server_version: 3, table_name: 'cabinets', uuid: 'a', operation: 'delete', payload: { v: 2 } },
  { server_version: 4, table_name: 'sys_charms', uuid: 'a', operation: 'upsert', payload: { v: 1 } },
  { server_version: 5, table_name: 'cabinets', operation: 'upsert', payload: {} },
  { server_version: 6, table_name: 'cabinets', uuid: 'b', operation: 'upsert', payload: { v: 3 } },
];
const { kept, skipped } = latestChangesOnly(page);
assert.deepStrictEqual(kept.map((c) => c.server_version), [3, 4, 5, 6]);
assert.strictEqual(skipped, 2);

// Same values (ignoring id, synced, device_id, and columns the tablet lacks) count as unchanged.
const local = { id: 7, uuid: 'u', name: 'X', model: null, count: 3, synced: 1, device_id: 'me' };
assert.strictEqual(
  payloadMatchesLocal(local, { id: 99, uuid: 'u', name: 'X', model: null, count: '3', synced: 0, device_id: 'other', extra: 1 }),
  true
);
assert.strictEqual(payloadMatchesLocal(local, { uuid: 'u', name: 'Y' }), false);
assert.strictEqual(payloadMatchesLocal(local, { uuid: 'u', model: '' }), false);
assert.strictEqual(payloadMatchesLocal(local, { id: 1, synced: 1 }), false);
assert.strictEqual(payloadMatchesLocal(null, { uuid: 'u' }), false);

// Chunks stay under the byte limit and keep every row in order.
const rows = Array.from({ length: 300 }, (_, i) => ({ uuid: `r${i}`, text: 'x'.repeat(200 + (i % 7)) }));
const chunks = chunkObject({ sys_charms: rows, cabinets: rows.slice(0, 20) }, 8 * 1024);
for (const chunk of chunks) {
  assert.ok(Buffer.byteLength(JSON.stringify(chunk), 'utf8') <= 8 * 1024, 'chunk over limit');
}
const flat = chunks.flatMap((c) => Object.entries(c).flatMap(([t, r]) => r.map((x) => `${t}:${x.uuid}`)));
assert.strictEqual(flat.length, 320);
assert.strictEqual(flat[0], 'sys_charms:r0');
assert.strictEqual(flat[299], 'sys_charms:r299');
assert.strictEqual(flat[300], 'cabinets:r0');

// Registry rows: identical values are kept, duplicates pair one for one.
const fields = ['node', 'card', 'channel'];
const stored = [
  { row_key: 1, node: 'N1', card: '1', channel: '1' },
  { row_key: 2, node: 'N1', card: '1', channel: '1' },
  { row_key: 3, node: 'N1', card: '2', channel: null },
  { row_key: 4, node: 'OLD', card: '9', channel: '9' },
];
const incoming = [
  { node: 'N1', card: '1', channel: '1' },
  { node: 'N1', card: '2', channel: '' },
  { node: 'NEW', card: '1', channel: '1' },
];
const match = matchRowsByValues(stored, incoming, fields);
assert.deepStrictEqual(match.matched.map((r) => r.row_key), [1, 3]);
assert.deepStrictEqual(match.toInsert.map((r) => r.node), ['NEW']);
assert.deepStrictEqual(match.toRetire.map((r) => r.row_key).sort(), [2, 4]);
assert.strictEqual(registryValueUnchanged(null, ''), true);
assert.strictEqual(registryValueUnchanged('16.0', '16.1'), false);

console.log('sync-pull tests passed');
