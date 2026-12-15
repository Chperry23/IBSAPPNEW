const assert = require('assert');
const { cell, toCsv, readingsCsv, ioCsv } = require('./session-csv');

assert.strictEqual(cell('plain'), 'plain');
assert.strictEqual(cell('a,b'), '"a,b"');
assert.strictEqual(cell('say "hi"'), '"say ""hi"""');
assert.strictEqual(cell('line1\nline2'), '"line1\nline2"');
assert.strictEqual(cell('=SUM(A1)'), "'=SUM(A1)", 'formula injection is neutralized');
assert.strictEqual(cell(null), '');

const csv = toCsv([{ key: 'a', label: 'A' }], [{ a: 1 }, { a: 'x,y' }]);
assert.ok(csv.startsWith('\uFEFFA\r\n1\r\n"x,y"'));

const data = {
  locations: [{ id: 'L1', location_name: 'North' }],
  cabinets: [{
    cabinet_name: 'CAB-1', cabinet_type: 'cabinet', location_id: 'L1',
    power_supplies: [{ voltage_type: '24VDC', dc_reading: '24.1', status: 'pass' }],
    distribution_blocks: [], diodes: [{ diode_name: 'D1', dc_reading: '23.9' }], media_converters: [], power_injected_baseplates: [],
  }],
  diagnostics: [{ controller_name: 'CTRL', card_number: 3, channel_number: 1, error_type: 'open_loop', error_description: 'Broken' }],
};
const readings = readingsCsv(data);
assert.ok(readings.includes('North,CAB-1,Cabinet,Power supply,1,,24VDC'));
assert.ok(readings.includes('Diode,1,D1'));
const io = ioCsv(data, (t) => t.replace(/_/g, ' '));
assert.ok(io.includes('CTRL,,,3,,1,,open loop,Broken'));

console.log('session-csv tests passed');
