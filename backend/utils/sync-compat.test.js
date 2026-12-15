const assert = require('assert');
const { withoutEmptyNewColumns } = require('./sync-compat');

const session = { id: 's1', uuid: 'u', session_name: 'PM', status: 'active', prepared_by: null, scheduled_date: '', customer_signature: null, notes: null };
const out = withoutEmptyNewColumns('sessions', session);
assert.deepStrictEqual(Object.keys(out).sort(), ['id', 'notes', 'session_name', 'status', 'uuid']);
assert.strictEqual(session.prepared_by, null, 'input row is not modified');

const used = withoutEmptyNewColumns('sessions', { uuid: 'u', prepared_by: '["Hunter Perry"]', scheduled_date: '2027-01-15' });
assert.strictEqual(used.prepared_by, '["Hunter Perry"]');
assert.strictEqual(used.scheduled_date, '2027-01-15');

const customer = withoutEmptyNewColumns('customers', { id: 1, uuid: 'c', name: 'Plant', registry_imported_at: null });
assert.ok(!('registry_imported_at' in customer));

const cabinet = { id: 'c1', uuid: 'x', prepared_by: null };
assert.strictEqual(withoutEmptyNewColumns('cabinets', cabinet), cabinet, 'other tables pass through');

console.log('sync-compat tests passed');
