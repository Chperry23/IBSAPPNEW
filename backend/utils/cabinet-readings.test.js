const assert = require('assert');
const { cabinetVoltageCount, incomingWouldWipeReadings } = require('./cabinet-readings');

const filled = JSON.stringify([
  { line_neutral: '120', line_ground: '118', neutral_ground: '0.2', dc_reading: '24.1' },
]);
const blank = JSON.stringify([
  { line_neutral: '', line_ground: '', neutral_ground: '', dc_reading: '' },
]);

assert.strictEqual(cabinetVoltageCount({ power_supplies: filled }), 4);
assert.strictEqual(cabinetVoltageCount({ power_supplies: blank }), 0);
assert.strictEqual(
  incomingWouldWipeReadings({ power_supplies: filled }, { power_supplies: blank }),
  true
);
assert.strictEqual(
  incomingWouldWipeReadings({ power_supplies: blank }, { power_supplies: blank }),
  false
);
assert.strictEqual(
  incomingWouldWipeReadings({ power_supplies: filled }, { power_supplies: filled }),
  false
);

console.log('cabinet-readings tests passed');
