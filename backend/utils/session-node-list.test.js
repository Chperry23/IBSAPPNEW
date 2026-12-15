const assert = require('assert');
const { customNodeIdentity, normalizeNodeNameKey } = require('./session-node-list');

const shellSwitch = { node_id: 3127, node_name: 'PE1NWSLSN061P_$X', node_type: 'Smart Network Devices' };
const otherSite = {
  customer_id: 219,
  node_name: 'P2_PKG',
  node_type: 'Local Operator',
  model: 'Dell',
  serial: 'ABC',
};

const foreign = customNodeIdentity(shellSwitch, otherSite, 307);
assert.strictEqual(foreign.node_name, 'PE1NWSLSN061P_$X');
assert.strictEqual(foreign.node_type, 'Smart Network Devices');
assert.strictEqual(foreign.model, null);
assert.strictEqual(foreign.serial, null);

const sameCustomerWrongMachine = customNodeIdentity(
  { node_id: 3223, node_name: 'PE3NWSLSN011S_$X', node_type: 'Smart Network Devices' },
  { customer_id: 307, node_name: 'PE-VRTX-01', node_type: 'VRTX Chassis (Virtual)', model: 'Chassis' },
  307
);
assert.strictEqual(sameCustomerWrongMachine.node_name, 'PE3NWSLSN011S_$X');
assert.strictEqual(sameCustomerWrongMachine.node_type, 'Smart Network Devices');
assert.strictEqual(sameCustomerWrongMachine.model, null);

const realCustom = customNodeIdentity(
  { node_id: 50, node_name: 'PKG-HMI', node_type: 'Local Operator' },
  { customer_id: 307, node_name: 'PKG-HMI', node_type: 'Local Operator', model: 'Dell', serial: 'TAG1' },
  307
);
assert.strictEqual(realCustom.model, 'Dell');
assert.strictEqual(realCustom.serial, 'TAG1');
assert.strictEqual(normalizeNodeNameKey('PE-ACC-01'), normalizeNodeNameKey('pe acc 01'));

console.log('session-node-list tests passed');
