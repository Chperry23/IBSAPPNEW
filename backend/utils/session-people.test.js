const assert = require('assert');
const {
  normalizePeople, canonicalPeople, parsePeople, serializePeople, displayNameFromUsername, matchRoster,
  collectPeopleSuggestions,
} = require('./session-people');

assert.deepStrictEqual(normalizePeople(['  Hunter  Perry ', 'hunter perry', '', null, 'Kyle Boogaart']), ['Hunter Perry', 'Kyle Boogaart']);
assert.deepStrictEqual(parsePeople('["A One","B Two"]'), ['A One', 'B Two']);
assert.deepStrictEqual(parsePeople('Dunae Jackson & Hunter Perry'), ['Dunae Jackson', 'Hunter Perry']);
assert.deepStrictEqual(parsePeople('[broken'), ['[broken']);
assert.deepStrictEqual(parsePeople(null), []);
assert.strictEqual(serializePeople([]), null);
assert.strictEqual(serializePeople(['X Y', 'x y']), '["X Y"]');
assert.strictEqual(displayNameFromUsername('cameron.timko'), 'Cameron Timko');
assert.strictEqual(displayNameFromUsername('Cameron.Timko@eci.us'), 'Cameron Timko');
assert.strictEqual(displayNameFromUsername('admin'), '');

function fakeDb(tables) {
  return {
    prepare: (sql) => ({
      all: async () => (sql.includes('FROM users') ? tables.users : tables.sessions),
    }),
  };
}

const roster = [
  { name: 'Duane Jackson', title: 'Field Service Technician' },
  { name: 'Adam Johnson', title: 'Field Service Engineer' },
  { name: 'Dustin Johnson', title: 'DCS Field Service Engineer' },
];
assert.strictEqual(matchRoster('Dunae Jackson', roster).name, 'Duane Jackson');
assert.strictEqual(matchRoster('adam johnson', roster).name, 'Adam Johnson');
assert.strictEqual(matchRoster('Aaron Johnson', roster), null, 'different first name is a different person');
assert.deepStrictEqual(canonicalPeople(['Dunae Jackson', 'Duane Jackson', 'New Hire'], roster), ['Duane Jackson', 'New Hire']);

collectPeopleSuggestions(fakeDb({
  sessions: [
    { prepared_by: '["Hunter Perry"]', ii_performed_by: null },
    { prepared_by: null, ii_performed_by: 'Dunae Jackson & hunter perry' },
  ],
  users: [{ username: 'admin' }, { username: 'cameron.timko' }, { username: 'Cameron.Timko' }],
}), roster).then((people) => {
  assert.deepStrictEqual(people.map((p) => p.name), ['Adam Johnson', 'Cameron Timko', 'Duane Jackson', 'Dustin Johnson', 'Hunter Perry']);
  assert.strictEqual(people.find((p) => p.name === 'Duane Jackson').title, 'Field Service Technician');
  assert.strictEqual(people.find((p) => p.name === 'Hunter Perry').title, '');
  console.log('session-people tests passed');
}).catch((err) => {
  console.error(err);
  process.exit(1);
});
