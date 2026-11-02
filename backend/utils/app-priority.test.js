const assert = require('assert');
const { highPriorityValue } = require('./app-priority');

const value = highPriorityValue();
assert.strictEqual(value, -14);
console.log('app-priority tests passed');
