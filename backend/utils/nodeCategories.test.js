const assert = require('assert');
const { isControllerNode, isWorkstationNode, categorizeMaintenanceNodes } = require('./nodeCategories');

const vrtx = { id: 1, node_name: 'PE-VRTX-01', node_type: 'VRTX Chassis (Virtual)' };
const acc = { id: 2, node_name: 'PE-ACC-01', node_type: 'Host (Virtual)' };
const sis = { id: 3, node_name: 'S_PE1_01', node_type: 'SIS' };
const csls = { id: 4, node_name: '460-CJBS-103_S01', node_type: 'CSLS' };

assert.strictEqual(isControllerNode(vrtx), false);
assert.strictEqual(isWorkstationNode(vrtx), true);
assert.strictEqual(isControllerNode(acc), false);
assert.strictEqual(isWorkstationNode(acc), true);
assert.strictEqual(isControllerNode(sis), true);
assert.strictEqual(isControllerNode(csls), true);

const split = categorizeMaintenanceNodes([vrtx, acc, sis, csls]);
assert.deepStrictEqual(split.controllers.map((n) => n.node_name), ['S_PE1_01', '460-CJBS-103_S01']);
assert.deepStrictEqual(split.computers.map((n) => n.node_name), ['PE-VRTX-01', 'PE-ACC-01']);

console.log('nodeCategories tests passed');
