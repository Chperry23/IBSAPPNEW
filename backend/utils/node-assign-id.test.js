const assert = require('assert');
const { resolveRegistryRowId, candidateRawIds } = require('./node-assign-id');

assert.deepStrictEqual(resolveRegistryRowId(2000298, 'controller'), { rawId: 298, category: 'controller' });
assert.deepStrictEqual(resolveRegistryRowId(2000300, 'controller'), { rawId: 300, category: 'controller' });
assert.deepStrictEqual(candidateRawIds(2100005, 'controller')[0], 5);
assert.ok(candidateRawIds(2100005, 'controller').includes(100005));
assert.deepStrictEqual(resolveRegistryRowId(3000010, 'switch'), { rawId: 10, category: 'switch' });
assert.deepStrictEqual(resolveRegistryRowId(1000042, 'workstation'), { rawId: 42, category: 'workstation' });
assert.deepStrictEqual(resolveRegistryRowId(4000007, 'cioc'), { rawId: 7, category: 'cioc' });
assert.strictEqual(candidateRawIds(4100007, 'cioc')[0], 7);
assert.deepStrictEqual(resolveRegistryRowId(298, 'controller'), { rawId: 298, category: 'controller' });
assert.strictEqual(candidateRawIds(2900001, 'controller').includes(900001), true);
assert.strictEqual(candidateRawIds(3000010, 'switch').includes(10), true);
assert.strictEqual(candidateRawIds(3000010, 'switch').includes(900010), false);

console.log('node-assign-id tests passed');
