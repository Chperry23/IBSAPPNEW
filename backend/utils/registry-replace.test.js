const assert = require('assert');
const { pickRegistryRow, idsToRetire, normalizeRegistryNameKey } = require('./registry-replace');
const { filterSessionExcludedNodes } = require('./session-node-list');

assert.strictEqual(normalizeRegistryNameKey('UTIL_OS3'), normalizeRegistryNameKey('UTIL-OS3'));

const rows = [
  { id: 126, name: 'UTIL_OS3', assigned_cabinet_id: null },
  { id: 936, name: 'UTIL-OS3', assigned_cabinet_id: 'cab-1' },
  { id: 50, name: 'OLD-CTRL', assigned_cabinet_id: null },
];
const claimed = new Set();

const hyphen = pickRegistryRow(rows, 'UTIL-OS3', claimed);
assert.strictEqual(hyphen.id, 936);
claimed.add(String(hyphen.id));

const renamed = pickRegistryRow(
  [{ id: 126, name: 'UTIL_OS3', assigned_cabinet_id: 'cab-2' }],
  'UTIL-OS3',
  new Set()
);
assert.strictEqual(renamed.id, 126);

const fresh = pickRegistryRow(rows, 'UTIL-NEW', claimed);
assert.strictEqual(fresh, null);

const kept = new Set(['936']);
assert.deepStrictEqual(idsToRetire(rows, kept).sort((a, b) => a - b), [50, 126]);

const visible = filterSessionExcludedNodes(
  [
    { id: 1000936, node_name: 'UTIL-OS3' },
    { id: 1000126, node_name: 'UTIL_OS3' },
    { id: 12, node_name: 'UTIL_OS3' },
  ],
  new Set(['1000126']),
  new Set(['utilos3'])
);
assert.deepStrictEqual(visible.map((n) => n.id), [1000936]);

console.log('registry-replace tests passed');
