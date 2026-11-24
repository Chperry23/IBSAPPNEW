const assert = require('assert');
const { selectSurvivor } = require('./replace-running-app');

const older = { pid: 100, started: 1_000 };
const newer = { pid: 200, started: 2_000 };
assert.strictEqual(selectSurvivor([older, newer], 200), 200);
assert.strictEqual(selectSurvivor([older, newer], 100), 200);

const tieLow = { pid: 10, started: 5_000 };
const tieHigh = { pid: 11, started: 5_000 };
assert.strictEqual(selectSurvivor([tieLow, tieHigh], 10), 11);
assert.strictEqual(selectSurvivor([tieLow], 10), 10);
assert.strictEqual(selectSurvivor([], 42), 42);

console.log('replace-running-app tests passed');
