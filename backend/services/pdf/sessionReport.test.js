const assert = require('assert');
const { renderSessionReport, renderCabinetReport, groupCabinetsByLocation, esc } = require('./sessionReport');
const { parseList, parseObject } = require('./sessionReportData');

function baseData(overrides = {}) {
  return {
    generatedAt: new Date('2026-11-24T15:00:00Z'),
    session: { id: 's1', session_name: 'Plant PM-11/24/2026', status: 'completed', created_at: '2026-11-20 13:00:00', completed_at: '2026-11-21 20:00:00', created_by: 'tech1' },
    customer: { name: '0001-0002-0000', alias: 'Plant A', displayName: 'Plant A', location: 'Houston' },
    cabinets: [],
    locations: [],
    maintenance: [],
    diagnostics: [],
    pmNotes: null,
    customErrorLabels: {},
    ioSubsystem: null,
    risk: {
      siteScore: 100, riskLevel: 'GOOD', criticalIssues: [], warnings: [], slightIssues: [],
      recommendations: ['Continue regular maintenance schedule'], totalComponents: 0, failedComponents: 0,
      domainScores: {}, coverageCompleted: 0, coverageTotal: 0,
    },
    preparedBy: [],
    ...overrides,
  };
}

function cabinet(overrides = {}) {
  return {
    id: 'c1', cabinet_name: 'CAB-1', cabinet_type: 'cabinet', status: 'completed', location_id: null,
    power_supplies: [], distribution_blocks: [], diodes: [], media_converters: [], power_injected_baseplates: [],
    network_equipment: [], controllers: [], workstations: [], inspection: {}, comments: '',
    rack_has_ups: false, rack_has_hmi: false, rack_has_kvm: false, rack_has_monitor: false,
    ...overrides,
  };
}

// Damaged JSON columns become empty values instead of throwing.
assert.deepStrictEqual(parseList('{not json'), []);
assert.deepStrictEqual(parseList('{"a":1}'), []);
assert.deepStrictEqual(parseList(null), []);
assert.deepStrictEqual(parseObject('[1,2]'), {});
assert.deepStrictEqual(parseObject('oops'), {});

assert.strictEqual(esc('<b>"x" & \'y\'</b>'), '&lt;b&gt;&quot;x&quot; &amp; &#39;y&#39;&lt;/b&gt;');

// Empty session: every section still renders with a "none" message.
{
  const html = renderSessionReport(baseData());
  assert.ok(html.includes('No cabinets were recorded for this session.'));
  assert.ok(html.includes('No I/O errors recorded'));
  assert.ok(html.includes('No PM tasks or notes were recorded'));
  assert.ok(html.includes('No controllers, workstations, or switches'));
  assert.ok(!html.includes('DRAFT'), 'completed session is not a draft');
  assert.ok(html.includes('Plant A'));
  assert.ok(html.includes('0001-0002-0000'), 'system id still shown when alias leads');
  assert.ok(!html.includes('Prepared by'), 'no prepared-by row without people');
  assert.ok(!/Crew size|Labor on site|person-time/.test(html), 'no labor hours on the report');
  assert.ok(html.includes('What we measure in each cabinet'));
  assert.ok(html.includes('Ground inspection'), 'appendix lists the checklist items');
}

// Prepared-by names print together on the cover.
{
  const html = renderSessionReport(baseData({ preparedBy: ['Hunter Perry', 'Dunae <J>'] }));
  assert.ok(html.includes('Hunter Perry, Dunae &lt;J&gt;'));
}

// User text is escaped, blank checklist items are not shown as Pass, readings are flagged.
{
  const html = renderSessionReport(baseData({
    session: { ...baseData().session, status: 'active', completed_at: null },
    cabinets: [cabinet({
      cabinet_name: 'CAB <script>alert(1)</script>',
      power_supplies: [
        { voltage_type: '24VDC', line_neutral: '119', line_ground: '120', neutral_ground: '1500', dc_reading: '21.0', status: 'fail', comments: 'Hot & noisy\nreplace soon' },
        { voltage_type: '12VDC', dc_reading: '', status: '' },
      ],
      inspection: { cabinet_fans: 'fail', fan_failures: [{ fan: 'Top <left>', part_number: 'P-1' }], ground_inspection: '' },
      comments: 'Line one\nLine <two>',
    })],
    pmNotes: { common_tasks: '["backup_database","backup-charts"]', troubleshooting_notes: 'Reset <CIOC>' },
  }));
  assert.ok(html.includes('DRAFT'), 'open session is marked draft');
  assert.ok(!html.includes('<script>alert(1)</script>'), 'cabinet name is escaped');
  assert.ok(html.includes('CAB &lt;script&gt;'));
  assert.ok(html.includes('Hot &amp; noisy<br>replace soon'), 'multi-line notes keep breaks');
  assert.ok(html.includes('Line one<br>Line &lt;two&gt;'));
  assert.ok(html.includes('Top &lt;left&gt;'));
  assert.ok(html.includes('Reset &lt;CIOC&gt;'));
  assert.ok(html.includes('Not checked'), 'blank checklist item shows Not checked');
  assert.ok(/1500 <span class="flag">out of range/.test(html), 'N-G out of range flagged');
  assert.ok(/21\.0 <span class="flag">out of range/.test(html), '24V DC below range flagged');
  assert.ok(html.includes('Database backup'));
  assert.ok(html.includes('Charts backup'), 'hyphenated legacy task id is labeled');
}

// Racks show workstations and rack equipment, not the cabinet checklist.
{
  const html = renderSessionReport(baseData({
    cabinets: [cabinet({
      cabinet_type: 'rack', cabinet_name: 'Server Rack',
      workstations: [{ node_name: 'PROPLUS', node_type: 'Local ProfessionalPlus', model: 'Dell R740', serial: 'ABC123' }],
      rack_has_ups: true,
    })],
  }));
  assert.ok(html.includes('PROPLUS'));
  assert.ok(html.includes('Rack equipment present'));
  assert.ok(!html.includes('<div class="section-title">Inspection checklist</div>'));
}

// Cabinets group by location in sort order; unassigned go last.
{
  const groups = groupCabinetsByLocation(
    [cabinet({ id: 'a', location_id: 'L2' }), cabinet({ id: 'b' }), cabinet({ id: 'c', location_id: 'L1' })],
    [{ id: 'L1', location_name: 'North' }, { id: 'L2', location_name: 'South' }]
  );
  assert.deepStrictEqual(groups.map((g) => g.name), ['North', 'South', 'No location assigned']);
  const noLocations = groupCabinetsByLocation([cabinet()], []);
  assert.strictEqual(noLocations.length, 1);
  assert.strictEqual(noLocations[0].name, '');
}

// Equipment rows with no saved maintenance show "Not checked", not "Errors".
{
  const html = renderSessionReport(baseData({
    maintenance: [{ id: 2000001, node_name: 'CTRL-1', node_type: 'Controller', has_io_errors: true, has_maintenance_row: false, performance_type: 'free_time', performance_value: 12 }],
  }));
  assert.ok(html.includes('CTRL-1'));
  assert.ok(html.includes('Not checked'));
  assert.ok(html.includes('below minimum'), 'low free time flagged');
}

// I/O errors appear in key findings even though the health score does not count them.
{
  const html = renderSessionReport(baseData({
    diagnostics: [{ controller_name: 'CTRL-1', card_number: 3, channel_number: 2, error_type: 'open_loop', error_description: '<bad>' }],
  }));
  assert.ok(html.includes('1 I/O error logged on 1 controller'));
  assert.ok(html.includes('Open loop'));
  assert.ok(html.includes('&lt;bad&gt;'));
}

// Single-cabinet report.
{
  const html = renderCabinetReport({
    cabinet: cabinet({ cabinet_name: 'CAB-9' }),
    session: { session_name: 'PM', status: 'completed', created_at: '2026-11-20 13:00:00' },
    customer: { displayName: 'Plant A' },
  });
  assert.ok(html.includes('CAB-9'));
  assert.ok(html.includes('Plant A'));
}

console.log('sessionReport tests passed');
