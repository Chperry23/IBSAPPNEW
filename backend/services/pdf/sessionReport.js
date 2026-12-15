/**
 * Customer-facing PM session report (HTML for Chrome print-to-PDF).
 *
 * Every value that came from a person or a file goes through esc() so a stray
 * "<" in a note cannot break the layout. Empty sections print a short
 * "None recorded" line instead of an empty table.
 */
const fs = require('fs');
const path = require('path');
const { VOLTAGE_RANGES, checkVoltageInRange } = require('../../utils/risk-assessment');
const { getControllerType, controllerSupportsRedundancyCheck, getEnhancedControllerType } = require('../../utils/controllerType');
const { categorizeMaintenanceNodes } = require('../../utils/nodeCategories');
const { ioKey } = require('./reportTrends');

const COMPANY = 'Equipment and Controls Inc.';
const REPORT_TITLE = 'DeltaV Preventive Maintenance Report';

const BUILT_IN_ERROR_LABELS = {
  bad: 'Component fault',
  not_communicating: 'Communication failure',
  abnormal: 'Abnormal status',
  fail: 'Device failure',
  warning: 'Warning condition',
  no_card: 'No card',
  short_circuit: 'Short circuit',
  loop_current_saturated: 'Loop current saturated',
  open_loop: 'Open loop',
  device_error: 'Device error',
  device_errors_on_link: 'Device errors on link',
  function_block_problems: 'Function block problems on link',
  device_not_in_range: 'Device not in range on link',
};

// Task ids match PMNotes.jsx.
const TASK_LABELS = {
  backup_database: 'Database backup',
  backup_sound: 'Sound files backup',
  backup_powerup: 'Power-up backup',
  backup_charts: 'Charts backup',
  backup_event_chronicle: 'Event Chronicle backup',
  backup_srs: 'SRS backup',
  backup_graphics: 'Graphics backup',
  backup_maintenance_tool: 'Maintenance Tool backup',
  backup_ddc: 'DDC backup',
  backup_uploaded_sys_reg: 'System Registration uploaded',
  all_machines_blown_out: 'All machines blown out',
  keyboards_cleaned: 'Keyboards cleaned',
  monitors_cleaned: 'Monitors cleaned',
  inspect_status_leds: 'Inspect status LEDs',
  clean_enclosure: 'Clean enclosure',
  test_fans: 'Test fans',
  check_power_supplies: 'Check power supplies',
  test_controllers: 'Test controllers',
  update_firmware: 'Update firmware',
  document_changes: 'Document changes',
  backup_configuration: 'Backup configuration',
  inspect_network: 'Inspect network',
  inspect_wiring: 'Inspect wiring',
  check_temperatures: 'Check temperatures',
  inspect_terminals: 'Inspect terminals',
};

const INSPECTION_ITEMS = [
  { key: 'cabinet_fans', label: 'Cabinet fans running (if installed)' },
  { key: 'controller_leds', label: 'Controller status LEDs' },
  { key: 'io_status', label: 'I/O status LEDs' },
  { key: 'network_status', label: 'Network equipment status' },
  { key: 'temperatures', label: 'Environmental temperatures nominal' },
  { key: 'is_clean', label: 'Enclosure cleaned' },
  { key: 'clean_filter_installed', label: 'Clean filter installed' },
  { key: 'ground_inspection', label: 'Ground inspection' },
];

// ── Formatting helpers ───────────────────────────────────────────────────────

function esc(value) {
  if (value == null) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isBlank(value) {
  return value == null || String(value).trim() === '';
}

/** Escaped text, or an em dash when blank. */
function dash(value) {
  return isBlank(value) ? '<span class="muted">—</span>' : esc(String(value).trim());
}

/** Escaped multi-line text with line breaks kept. */
function multiline(value) {
  return esc(String(value || '').trim()).replace(/\r?\n/g, '<br>');
}

/** Notes column: multi-line text, or an em dash when blank. */
function note(value) {
  return isBlank(value) ? '<span class="muted">—</span>' : multiline(value);
}

function parseDate(value) {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const text = String(value).trim();
  // SQLite CURRENT_TIMESTAMP is UTC without a zone marker.
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(text) ? `${text.replace(' ', 'T')}Z` : text;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

function formatLongDate(value) {
  const d = parseDate(value);
  if (!d) return '';
  return d.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
}

function formatDateTime(value) {
  const d = parseDate(value);
  if (!d) return '';
  return d.toLocaleString('en-US', {
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  });
}

function titleCase(value) {
  return String(value || '').replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Pass / Fail / N/A chip. Blank means the tech did not record it. */
function statusChip(raw, { blank = 'Not recorded' } = {}) {
  const value = String(raw == null ? '' : raw).trim().toLowerCase();
  if (!value) return `<span class="chip chip-none">${esc(blank)}</span>`;
  if (['pass', 'good', 'ok', 'passed', 'normal'].includes(value)) return '<span class="chip chip-pass">Pass</span>';
  if (['fail', 'bad', 'failed', 'replace', 'dead'].includes(value)) return '<span class="chip chip-fail">Fail</span>';
  if (['na', 'n/a', 'not_applicable', 'not applicable'].includes(value)) return '<span class="chip chip-na">N/A</span>';
  if (['warning', 'fair', 'attention', 'degraded'].includes(value)) return '<span class="chip chip-warn">Attention</span>';
  return `<span class="chip chip-na">${esc(titleCase(value))}</span>`;
}

/** A measured value; out-of-spec readings are flagged against the published ranges. */
function readingCell(value, rangeKey) {
  if (isBlank(value)) return '<td class="num"><span class="muted">—</span></td>';
  const check = rangeKey ? checkVoltageInRange(value, rangeKey) : { inRange: true };
  if (check.inRange) return `<td class="num">${esc(String(value).trim())}</td>`;
  return `<td class="num out-of-spec" title="Outside accepted range">${esc(String(value).trim())} <span class="flag">out of range</span></td>`;
}

function dcRangeKey(voltageType) {
  const v = String(voltageType || '').toUpperCase().replace(/\s+/g, '');
  if (v.startsWith('12')) return '12VDC';
  if (v.startsWith('24')) return '24VDC';
  return null;
}

function check(value) {
  return value ? '<span class="tick">✓</span>' : '<span class="muted">—</span>';
}

function plural(n, word, pluralWord = `${word}s`) {
  return `${n} ${n === 1 ? word : pluralWord}`;
}

function loadLogoDataUri() {
  const candidates = [
    path.join(__dirname, '../../../ECI_POWER_DELTAV-square.png'),
    path.join(process.cwd(), 'ECI_POWER_DELTAV-square.png'),
  ];
  for (const file of candidates) {
    try {
      return `data:image/png;base64,${fs.readFileSync(file).toString('base64')}`;
    } catch (_) { /* try next */ }
  }
  return '';
}

// ── Styles ───────────────────────────────────────────────────────────────────

function reportStyles() {
  return `
    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; }
    body {
      font-family: "Segoe UI", Arial, Helvetica, sans-serif;
      font-size: 9.5pt; line-height: 1.4; color: #1f2937;
      -webkit-print-color-adjust: exact; print-color-adjust: exact;
    }
    .page { page-break-before: always; }
    .page:first-child { page-break-before: auto; }
    h1, h2, h3, h4 { margin: 0; color: #0f2a4a; }
    .muted { color: #9ca3af; }
    .small { font-size: 8pt; }
    p { margin: 0 0 6px; }

    .page-title {
      font-size: 17pt; font-weight: 700; color: #0f2a4a;
      padding-bottom: 6px; margin-bottom: 14px; border-bottom: 2px solid #1d4ed8;
      display: flex; justify-content: space-between; align-items: baseline; gap: 12px;
    }
    .page-title .sub { font-size: 9pt; font-weight: 400; color: #6b7280; }
    .section-title {
      font-size: 11pt; font-weight: 700; color: #1d4ed8; margin: 16px 0 6px;
      text-transform: uppercase; letter-spacing: 0.4px; page-break-after: avoid; break-after: avoid;
    }
    .keep { page-break-inside: avoid; break-inside: avoid; }

    table { width: 100%; border-collapse: collapse; margin: 0 0 10px; }
    thead { display: table-header-group; }
    tr { page-break-inside: avoid; break-inside: avoid; }
    th {
      background: #eef2f7; color: #0f2a4a; font-weight: 600; font-size: 8pt;
      text-align: left; padding: 5px 6px; border-bottom: 1.5px solid #94a3b8; white-space: nowrap;
    }
    td { padding: 4px 6px; border-bottom: 1px solid #e5e7eb; vertical-align: top; word-break: break-word; }
    tbody tr:nth-child(even) td { background: #f9fafb; }
    td.num, th.num { text-align: right; white-space: nowrap; }
    td.center, th.center { text-align: center; }
    td.name { font-weight: 600; color: #111827; }
    td.notes { font-size: 8pt; color: #4b5563; }
    td.out-of-spec { color: #b91c1c; font-weight: 700; }
    .flag { font-size: 6.5pt; font-weight: 600; text-transform: uppercase; color: #b91c1c; display: block; }
    .tick { color: #15803d; font-weight: 700; }

    .chip { display: inline-block; padding: 1px 7px; border-radius: 9px; font-size: 7.5pt; font-weight: 600; white-space: nowrap; }
    .chip-pass { background: #dcfce7; color: #166534; }
    .chip-fail { background: #fee2e2; color: #991b1b; }
    .chip-warn { background: #fef3c7; color: #92400e; }
    .chip-na { background: #f3f4f6; color: #4b5563; }
    .chip-none { background: #ffffff; color: #9ca3af; border: 1px dashed #d1d5db; }

    .empty { padding: 8px 10px; color: #6b7280; font-style: italic; background: #f9fafb; border: 1px dashed #d1d5db; border-radius: 4px; margin-bottom: 10px; }
    .callout { padding: 9px 12px; border-left: 3px solid #1d4ed8; background: #f1f5fb; margin: 8px 0 12px; }
    .callout.warn { border-left-color: #d97706; background: #fffbeb; }
    .callout.bad { border-left-color: #dc2626; background: #fef2f2; }
    .callout.good { border-left-color: #16a34a; background: #f0fdf4; }
    .callout h4 { font-size: 9.5pt; margin-bottom: 4px; }
    .callout ul { margin: 2px 0 0; padding-left: 16px; }
    .callout li { margin: 2px 0; }
    .note-text { white-space: normal; }

    /* Cover */
    .cover { height: 9.3in; display: flex; flex-direction: column; justify-content: space-between; padding: 0.2in 0.1in 0; }
    .cover-logo { text-align: center; padding-top: 0.4in; }
    .cover-logo img { width: 2.9in; height: auto; }
    .cover-title { text-align: center; margin-top: 0.35in; }
    .cover-title h1 { font-size: 26pt; letter-spacing: 0.3px; }
    .cover-title .rule { width: 1.2in; height: 3px; background: #1d4ed8; margin: 12px auto; }
    .cover-title .customer { font-size: 16pt; color: #1f2937; font-weight: 600; }
    .cover-title .session { font-size: 11pt; color: #4b5563; margin-top: 4px; }
    .cover-meta { margin: 0.35in auto 0; width: 5.4in; border-top: 1px solid #d1d5db; }
    .cover-meta .row { display: flex; padding: 6px 2px; border-bottom: 1px solid #e5e7eb; font-size: 10pt; }
    .cover-meta .label { width: 1.9in; color: #6b7280; }
    .cover-meta .value { flex: 1; font-weight: 600; color: #111827; }
    .cover-foot { text-align: center; color: #6b7280; font-size: 8.5pt; padding-bottom: 0.1in; }
    .draft-badge { display: inline-block; margin-top: 10px; padding: 3px 12px; border: 1.5px solid #dc2626; color: #dc2626; font-weight: 700; letter-spacing: 2px; font-size: 10pt; }
    .draft-watermark {
      position: fixed; top: 42%; left: 0; right: 0; text-align: center;
      font-size: 110pt; font-weight: 800; color: rgba(220, 38, 38, 0.05);
      transform: rotate(-28deg); z-index: 0; pointer-events: none;
    }

    /* Summary */
    .summary-top { display: flex; gap: 14px; align-items: stretch; margin-bottom: 12px; }
    .score-card { width: 1.85in; border-radius: 6px; color: #fff; padding: 12px; text-align: center; }
    .score-card .label { font-size: 7.5pt; text-transform: uppercase; letter-spacing: 1px; opacity: 0.9; }
    .score-card .value { font-size: 36pt; font-weight: 700; line-height: 1.05; }
    .score-card .of { font-size: 8pt; opacity: 0.9; }
    .score-card .level { margin-top: 6px; font-size: 11pt; font-weight: 700; }
    .stat-grid { flex: 1; display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; }
    .stat { border: 1px solid #e5e7eb; border-radius: 5px; padding: 6px 8px; }
    .stat .v { font-size: 15pt; font-weight: 700; color: #0f2a4a; line-height: 1.1; }
    .stat .k { font-size: 7.5pt; color: #6b7280; }
    .stat.alert .v { color: #b91c1c; }
    .two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
    .legend { display: flex; gap: 4px; flex-wrap: wrap; margin: 4px 0 10px; font-size: 7pt; }
    .legend span { padding: 1px 6px; border-radius: 8px; color: #fff; font-weight: 600; }
    .bar { background: #e5e7eb; border-radius: 3px; height: 8px; overflow: hidden; }
    .bar > div { height: 100%; border-radius: 3px; }

    /* Cabinets */
    .cabinet-head { display: flex; justify-content: space-between; align-items: flex-end; border-bottom: 2px solid #1d4ed8; padding-bottom: 5px; margin-bottom: 8px; gap: 10px; }
    .cabinet-head .num { font-size: 8pt; color: #6b7280; text-transform: uppercase; letter-spacing: 0.6px; }
    .cabinet-head h2 { font-size: 15pt; }
    .cabinet-head .meta { text-align: right; font-size: 8.5pt; color: #4b5563; }
    .check-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 0 14px; margin-bottom: 8px; }
    .check-row { display: flex; justify-content: space-between; align-items: center; gap: 8px; padding: 4px 2px; border-bottom: 1px solid #eef0f3; }
    .check-row.full { grid-column: 1 / -1; }
    .detail { font-size: 8pt; color: #7f1d1d; padding: 2px 2px 4px 10px; grid-column: 1 / -1; }
    .comments { border: 1px solid #e5e7eb; border-radius: 4px; padding: 8px 10px; background: #fcfcfd; }

    /* I/O */
    .dist-row { display: flex; align-items: center; gap: 8px; margin: 3px 0; }
    .dist-row .lbl { width: 2.1in; text-align: right; font-size: 8pt; color: #374151; }
    .dist-row .track { flex: 1; background: #eef2f7; height: 12px; border-radius: 3px; overflow: hidden; }
    .dist-row .fill { height: 100%; background: #1d4ed8; }
    .dist-row .cnt { width: 0.4in; font-size: 8pt; font-weight: 700; }
    .err-chip { display: inline-block; padding: 1px 6px; border-radius: 3px; background: #fee2e2; color: #991b1b; font-size: 7.5pt; font-weight: 600; }

    .task-grid { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 2px 12px; }
    .task-grid div { padding: 2px 0; }
    .delta-big { color: #b45309; font-weight: 700; }
    .chip-repeat { background: #ede9fe; color: #5b21b6; }

    .photo-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
    .photo-grid figure { margin: 0; border: 1px solid #e5e7eb; border-radius: 4px; overflow: hidden; page-break-inside: avoid; }
    .photo-grid img { display: block; width: 100%; height: 2.6in; object-fit: cover; }
    .photo-grid figcaption { font-size: 8pt; color: #4b5563; padding: 3px 6px; }

    .signoff { display: grid; grid-template-columns: 1fr 1fr; gap: 18px; margin-top: 14px; }
    .signoff .line { border-bottom: 1px solid #6b7280; height: 0.55in; display: flex; align-items: flex-end; }
    .signoff .line img { max-height: 0.55in; max-width: 100%; }
    .signoff .cap { font-size: 7.5pt; color: #6b7280; margin-top: 3px; }
  `;
}

// ── Shared section pieces ────────────────────────────────────────────────────

function sectionTable(title, headers, rows, { keepTogetherBelow = 14, emptyText = null } = {}) {
  if (!rows.length) {
    if (!emptyText) return '';
    return `<div class="keep"><div class="section-title">${esc(title)}</div><div class="empty">${esc(emptyText)}</div></div>`;
  }
  const head = headers.map((h) => {
    const cls = typeof h === 'object' && h.cls ? ` class="${h.cls}"` : '';
    const label = typeof h === 'object' ? h.label : h;
    return `<th${cls}>${esc(label)}</th>`;
  }).join('');
  const body = rows.join('');
  const table = `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
  if (rows.length < keepTogetherBelow) {
    return `<div class="keep"><div class="section-title">${esc(title)}</div>${table}</div>`;
  }
  return `<div class="section-title">${esc(title)}</div>${table}`;
}

function healthColor(score) {
  if (score >= 95) return '#16a34a';
  if (score >= 75) return '#4f46e5';
  if (score >= 50) return '#ea580c';
  if (score >= 25) return '#ca8a04';
  return '#dc2626';
}

const LEVEL_LABELS = { GOOD: 'Good', ADVISORY: 'Advisory', MODERATE: 'Moderate', WARNING: 'Warning', CRITICAL: 'Critical' };

function errorLabel(type, customLabels) {
  if (!type) return 'Unspecified';
  const key = String(type).toLowerCase().replace(/\s+/g, '_');
  return customLabels[key] || customLabels[type] || BUILT_IN_ERROR_LABELS[key] || titleCase(type);
}

function performanceInfo(node) {
  const value = node.performance_value;
  if (value == null || value === '' || !node.performance_type) return { text: '', risky: false };
  const n = Number(value);
  if (node.performance_type === 'perf_index') {
    return { text: `${esc(value)} / 5`, risky: Number.isFinite(n) && n <= 2, label: 'Perf index' };
  }
  if (node.performance_type === 'free_time') {
    return { text: `${esc(value)}%`, risky: Number.isFinite(n) && n <= 28, label: 'Free time' };
  }
  return { text: esc(value), risky: false };
}

// ── Pages ────────────────────────────────────────────────────────────────────

function coverPage(data, ctx) {
  const { session, customer, preparedBy = [] } = data;
  const logo = loadLogoDataUri();
  const title = customer.displayName || customer.name;
  const rows = [
    ['Customer', title],
    ['DeltaV system ID', title !== customer.name ? customer.name : ''],
    ['Site / location', customer.location],
    ['Session', session.session_name],
    ['PM started', formatLongDate(session.created_at)],
    ['PM completed', session.status === 'completed' ? formatLongDate(session.completed_at) : 'In progress'],
    ['Prepared by', preparedBy.length ? preparedBy.join(', ') : ''],
    ['Company', COMPANY],
  ].filter(([, value]) => !isBlank(value));

  return `
    <section class="page cover">
      <div>
        ${logo ? `<div class="cover-logo"><img src="${logo}" alt="ECI DeltaV"></div>` : ''}
        <div class="cover-title">
          <h1>${esc(REPORT_TITLE)}</h1>
          <div class="rule"></div>
          <div class="customer">${dash(title)}</div>
          <div class="session">${esc(session.session_name || '')}</div>
          ${ctx.isDraft ? '<div class="draft-badge">DRAFT — SESSION NOT COMPLETED</div>' : ''}
        </div>
        <div class="cover-meta">
          ${rows.map(([label, value]) => `<div class="row"><div class="label">${esc(label)}</div><div class="value">${esc(value)}</div></div>`).join('')}
        </div>
      </div>
      <div class="cover-foot">
        Report generated ${esc(formatDateTime(data.generatedAt))}<br>
        ${esc(COMPANY)} — Confidential. Prepared for ${esc(title || 'the customer')}.
      </div>
    </section>`;
}

function executiveSummaryPage(data, ctx) {
  const { risk, cabinets, diagnostics, maintenance, pmNotes } = data;
  const { controllers, computers, switches } = categorizeMaintenanceNodes(maintenance);
  const racks = cabinets.filter((c) => c.cabinet_type === 'rack').length;
  const completedCabinets = cabinets.filter((c) => c.status === 'completed').length;
  const psuCount = cabinets.reduce((n, c) => n + c.power_supplies.length, 0);
  const affected = new Set(diagnostics.map((d) => d.controller_name).filter(Boolean)).size;
  const score = Number.isFinite(risk.siteScore) ? risk.siteScore : 100;
  const color = healthColor(score);

  const stats = [
    { k: racks ? `Cabinets (${racks} rack${racks === 1 ? '' : 's'})` : 'Cabinets inspected', v: cabinets.length },
    { k: 'Cabinets completed', v: `${completedCabinets} / ${cabinets.length}` },
    { k: 'Power supplies measured', v: psuCount },
    { k: 'Failed / out of spec', v: risk.failedComponents || 0, alert: (risk.failedComponents || 0) > 0 },
    { k: 'Controllers & CIOCs', v: controllers.length },
    { k: 'Workstations', v: computers.length },
    { k: 'Network switches', v: switches.length },
    { k: diagnostics.length ? `I/O errors (${plural(affected, 'controller')})` : 'I/O errors', v: diagnostics.length, alert: diagnostics.length > 0 },
  ];

  const findings = [
    ...(diagnostics.length
      ? [{ t: `${plural(diagnostics.length, 'I/O error')} logged on ${plural(affected, 'controller')}. See the I/O Errors section for each card and channel.`, sev: 'I/O errors', cls: 'chip-warn' }]
      : []),
    ...(risk.criticalIssues || []).map((t) => ({ t, sev: 'Critical', cls: 'chip-fail' })),
    ...(risk.warnings || []).map((t) => ({ t, sev: 'Moderate', cls: 'chip-warn' })),
    ...(risk.slightIssues || []).map((t) => ({ t, sev: 'Advisory', cls: 'chip-na' })),
  ];
  const topFindings = findings.slice(0, 8);

  const tasks = parseTasks(pmNotes);
  const work = [];
  if (completedCabinets) work.push(`${plural(completedCabinets, 'cabinet')} inspected and marked complete`);
  const hf = maintenance.filter((n) => n.hf_updated).length;
  if (hf) work.push(`DeltaV hotfixes applied on ${plural(hf, 'node')}`);
  const hdd = computers.filter((n) => n.hdd_replaced).length;
  if (hdd) work.push(`${plural(hdd, 'hard drive')} replaced`);
  const fw = switches.filter((n) => n.firmware_updated_checked).length;
  if (fw) work.push(`Firmware updated on ${plural(fw, 'switch', 'switches')}`);
  const redundancy = controllers.filter((n) => n.redundancy_checked).length;
  if (redundancy) work.push(`Redundancy verified on ${plural(redundancy, 'controller')}`);
  const cold = controllers.filter((n) => n.cold_restart_checked).length;
  if (cold) work.push(`Cold restart verified on ${plural(cold, 'controller')}`);
  if (tasks.length) work.push(`${plural(tasks.length, 'PM task')} completed (backups, cleaning, see PM Notes)`);

  const recs = [...(risk.recommendations || [])];
  const techRecs = pmNotes && !isBlank(pmNotes.recommendations_notes) ? pmNotes.recommendations_notes : '';

  return `
    <section class="page">
      <div class="page-title">Executive Summary <span class="sub">${esc(data.session.session_name || '')}</span></div>
      <div class="summary-top keep">
        <div class="score-card" style="background:${color}">
          <div class="label">Site health index</div>
          <div class="value">${esc(score)}</div>
          <div class="of">out of 100</div>
          <div class="level">${esc(LEVEL_LABELS[risk.riskLevel] || risk.riskLevel || '')}</div>
        </div>
        <div class="stat-grid">
          ${stats.map((s) => `<div class="stat${s.alert ? ' alert' : ''}"><div class="v">${esc(s.v)}</div><div class="k">${esc(s.k)}</div></div>`).join('')}
        </div>
      </div>

      <div class="section-title">Key findings</div>
      ${topFindings.length ? `
        <table>
          <thead><tr><th style="width:0.9in">Severity</th><th>Finding</th></tr></thead>
          <tbody>${topFindings.map((f) => `<tr><td><span class="chip ${f.cls}">${f.sev}</span></td><td>${esc(f.t)}</td></tr>`).join('')}</tbody>
        </table>
        ${findings.length > topFindings.length ? `<p class="small muted">${findings.length - topFindings.length} more finding(s) are listed under Site Health.</p>` : ''}
      ` : '<div class="callout good"><h4>No issues found</h4>Every recorded reading and inspection item was within specification.</div>'}

      <div class="two-col">
        <div class="keep">
          <div class="section-title">Work performed</div>
          ${work.length ? `<ul class="small" style="margin:0;padding-left:16px">${work.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : '<div class="empty">No maintenance actions were recorded.</div>'}
        </div>
        <div class="keep">
          <div class="section-title">Recommendations</div>
          <ul class="small" style="margin:0;padding-left:16px">${recs.map((r) => `<li>${esc(r)}</li>`).join('')}</ul>
          ${techRecs ? `<div class="callout" style="margin-top:8px"><h4>Technician recommendations</h4><div class="note-text small">${multiline(techRecs)}</div></div>` : ''}
        </div>
      </div>
      ${comparisonBlock(data)}
      ${ctx.isDraft ? '<div class="callout warn" style="margin-top:12px"><h4>Draft report</h4>This session has not been completed. Readings and findings may still change.</div>' : ''}
      ${signoffBlock(data)}
    </section>`;
}

function comparisonBlock(data) {
  const cmp = data.comparison;
  if (!cmp) return '';
  const nowScore = Number.isFinite(data.risk.siteScore) ? data.risk.siteScore : null;
  const arrow = (before, now, lowerIsBetter = false) => {
    if (before == null || now == null || before === now) return '';
    const better = lowerIsBetter ? now < before : now > before;
    return ` <span class="chip ${better ? 'chip-pass' : 'chip-warn'}">${better ? 'better' : 'worse'}</span>`;
  };
  const rows = [
    ['Site health index', cmp.siteScore, nowScore, false],
    ['Failed / out of spec', cmp.failedComponents, data.risk.failedComponents || 0, true],
    ['I/O errors', cmp.ioErrors, data.diagnostics.length, true],
  ];
  const drops = cmp.perfDrops.slice(0, 5);
  return `
    <div class="keep">
      <div class="section-title">Compared with the last PM</div>
      <p class="small">Last PM: ${esc(cmp.session.name)} (${esc(formatLongDate(cmp.session.date))}).</p>
      <table style="width:70%"><thead><tr><th>Measure</th><th class="num">Last PM</th><th class="num">This PM</th><th></th></tr></thead><tbody>
        ${rows.map(([label, before, now, lower]) => `<tr><td>${esc(label)}</td><td class="num">${before == null ? '—' : esc(before)}</td><td class="num">${now == null ? '—' : esc(now)}</td><td>${arrow(before, now, lower)}</td></tr>`).join('')}
        ${cmp.repeatCount ? `<tr><td>I/O errors also logged last PM</td><td class="num">—</td><td class="num">${esc(cmp.repeatCount)}</td><td><span class="chip chip-repeat">repeat</span></td></tr>` : ''}
      </tbody></table>
      ${drops.length ? `<div class="callout warn small"><h4>Controllers that lost performance since the last PM</h4><ul>${drops.map((d) => `<li>${esc(d.name)}: ${d.type === 'free_time' ? `free time ${esc(d.before)}% → ${esc(d.now)}%` : `perf index ${esc(d.before)} → ${esc(d.now)}`}</li>`).join('')}</ul></div>` : ''}
    </div>`;
}

function signoffBlock(data) {
  const s = data.signoff;
  const sigImg = s && /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(String(s.signature || ''))
    ? `<img src="${s.signature}" alt="Customer signature">`
    : '';
  return `
    <div class="keep">
      <div class="section-title">Acknowledgement</div>
      <div class="signoff">
        <div>
          <div class="line">${sigImg}</div>
          <div class="cap">Customer signature${s?.signedAt ? ` · signed ${esc(formatDateTime(s.signedAt))}` : ''}</div>
        </div>
        <div>
          <div class="line">${s?.name ? `<span style="font-size:11pt">${esc(s.name)}${s.title ? `, ${esc(s.title)}` : ''}</span>` : ''}</div>
          <div class="cap">Printed name and title</div>
        </div>
      </div>
    </div>`;
}

/** Everything that needs action after the visit, in one list for quoting and scheduling. */
function followUpPage(data) {
  const items = [];
  const label = (cab) => cab.cabinet_name || 'Cabinet';
  for (const cab of data.cabinets) {
    cab.power_supplies.forEach((ps, i) => {
      const failed = ps.psu_dead || String(ps.status || '').toLowerCase() === 'fail';
      if (!failed) return;
      items.push({
        area: 'Power',
        where: `${label(cab)} · PSU ${i + 1}`,
        action: `${ps.psu_dead ? 'Replace dead' : 'Inspect / replace'} ${ps.voltage_type || ''} power supply`.replace(/\s+/g, ' ').trim(),
        detail: [!isBlank(ps.dc_reading) ? `DC ${ps.dc_reading} V` : '', !isBlank(ps.neutral_ground) ? `N–G ${ps.neutral_ground} mV` : '', ps.comments].filter((t) => !isBlank(t)).join(' · '),
      });
    });
    if (cab.cabinet_type !== 'rack') {
      const insp = cab.inspection || {};
      for (const item of INSPECTION_ITEMS) {
        if (String(insp[item.key] || '').toLowerCase() !== 'fail') continue;
        if (item.key === 'cabinet_fans') {
          const fans = Array.isArray(insp.fan_failures) && insp.fan_failures.length
            ? insp.fan_failures
            : [{ fan: insp.fan_fail_fan, part_number: insp.fan_fail_part_number }];
          for (const fan of fans) {
            items.push({ area: 'Cooling', where: label(cab), action: 'Replace failed cabinet fan', detail: [fan.fan ? `Fan: ${fan.fan}` : '', fan.part_number ? `Part #: ${fan.part_number}` : ''].filter(Boolean).join(' · ') });
          }
        } else {
          items.push({ area: 'Inspection', where: label(cab), action: `Correct: ${item.label}`, detail: item.key === 'ground_inspection' ? insp.ground_fail_reason || '' : '' });
        }
      }
    }
    for (const [list, name] of [[cab.distribution_blocks, 'Distribution block'], [cab.diodes, 'Diode'], [cab.media_converters, 'Media converter'], [cab.power_injected_baseplates, 'Carrier']]) {
      list.forEach((entry, i) => {
        if (String(entry.status || entry.condition || '').toLowerCase() !== 'fail') return;
        items.push({ area: 'Power', where: `${label(cab)} · ${entry.diode_name || entry.mc_name || entry.pib_name || entry.type || `${name} ${i + 1}`}`, action: `Inspect / replace ${name.toLowerCase()}`, detail: !isBlank(entry.dc_reading) ? `DC ${entry.dc_reading} V` : '' });
      });
    }
  }
  const { controllers } = categorizeMaintenanceNodes(data.maintenance);
  for (const node of controllers) {
    const perf = performanceInfo(node);
    if (perf.risky) items.push({ area: 'Controller', where: node.node_name, action: 'Review controller load (below recommended minimum)', detail: `${perf.label}: ${String(perf.text).replace(/<[^>]+>/g, '')}` });
  }
  const repeats = data.comparison?.repeatKeys;
  if (repeats && repeats.size) {
    const seen = new Set();
    for (const d of data.diagnostics) {
      const key = ioKey(d);
      if (!repeats.has(key) || seen.has(key)) continue;
      seen.add(key);
      items.push({ area: 'I/O', where: `${d.controller_name || ''} · card ${d.card_display || d.card_number || '—'} · ch ${d.channel_number ?? '—'}`, action: 'Repair repeat I/O error (also logged last PM)', detail: errorLabel(d.error_type, data.customErrorLabels) });
    }
  }

  const dispatches = data.openDispatches || [];
  const techRecs = data.pmNotes && !isBlank(data.pmNotes.recommendations_notes) ? data.pmNotes.recommendations_notes : '';
  if (!items.length && !dispatches.length && !techRecs) {
    return `
      <section class="page">
        <div class="page-title">Recommended Follow-up</div>
        <div class="callout good"><h4>No follow-up items</h4>Nothing from this visit needs a part or a return trip.</div>
      </section>`;
  }
  const rows = items.map((it) => `<tr><td><span class="chip chip-na">${esc(it.area)}</span></td><td class="name">${esc(it.where)}</td><td>${esc(it.action)}</td><td class="notes">${note(it.detail)}</td></tr>`);
  const dispatchRows = dispatches.map((d) => `<tr><td class="name">${dash(d.node_name)}</td><td>${dash(d.service_tag)}</td><td>${dash(d.part_description || d.part_number)}</td><td>${esc(titleCase(d.status || ''))}</td><td>${dash(d.dps_number)}</td></tr>`);
  return `
    <section class="page">
      <div class="page-title">Recommended Follow-up <span class="sub">${plural(items.length, 'item')}</span></div>
      <p class="small">Items that need a part, a repair, or a return visit. Use this list to quote and schedule the work.</p>
      ${sectionTable('Action items', ['Area', 'Where', 'Action', 'Details'], rows, { emptyText: 'No failed items were recorded.' })}
      ${sectionTable('Dell parts already requested', ['Machine', 'Service tag', 'Part', 'Status', 'Dispatch #'], dispatchRows)}
      ${techRecs ? `<div class="keep"><div class="section-title">Technician recommendations</div><div class="callout"><div class="note-text">${multiline(techRecs)}</div></div></div>` : ''}
    </section>`;
}

function siteHealthPage(data) {
  const { risk, ioSubsystem } = data;
  const domainLabels = {
    controllers: 'Controllers',
    network: 'Network',
    power: 'Power',
    cabinet_condition: 'Cabinet condition',
    environmental: 'Environmental',
    node_maintenance: 'Equipment maintenance',
  };
  const rows = Object.keys(domainLabels).map((domain) => {
    const penalty = risk.domainScores ? risk.domainScores[domain] : null;
    if (penalty == null) {
      return `<tr><td class="name">${domainLabels[domain]}</td><td><span class="muted">Not inspected</span></td><td class="num muted">—</td></tr>`;
    }
    const health = Math.max(0, Math.round(100 - penalty));
    const color = healthColor(health);
    return `<tr><td class="name">${domainLabels[domain]}</td><td><div class="bar"><div style="width:${health}%;background:${color}"></div></div></td><td class="num" style="color:${color};font-weight:700">${health}</td></tr>`;
  });
  if (ioSubsystem && ioSubsystem.totalChannels > 0) {
    const rate = ioSubsystem.totalErrors / ioSubsystem.totalChannels;
    const health = Math.max(0, Math.round(100 - Math.min(1, rate / 0.5) * 100));
    const color = healthColor(health);
    rows.push(`<tr><td class="name">I/O subsystem<div class="small muted">${esc(ioSubsystem.totalErrors)} errors / ${esc(ioSubsystem.totalChannels)} I/O points (${(rate * 100).toFixed(1)}%)</div></td><td><div class="bar"><div style="width:${health}%;background:${color}"></div></div></td><td class="num" style="color:${color};font-weight:700">${health}</td></tr>`);
  }

  const coverage = risk.coverageTotal > 0
    ? `${risk.coverageCompleted} of ${risk.coverageTotal} check-points recorded (${Math.round((100 * risk.coverageCompleted) / risk.coverageTotal)}%)`
    : 'No check data recorded';
  const failureRate = risk.totalComponents > 0
    ? `${((risk.failedComponents / risk.totalComponents) * 100).toFixed(1)}%`
    : '—';

  const issueBlock = (title, items, cls) => (items && items.length ? `
    <div class="callout ${cls} keep"><h4>${esc(title)} (${items.length})</h4><ul>${items.map((i) => `<li>${esc(i)}</li>`).join('')}</ul></div>` : '');

  return `
    <section class="page">
      <div class="page-title">Site Health Assessment</div>
      <div class="legend">
        <span style="background:#16a34a">Good 95–100</span>
        <span style="background:#4f46e5">Advisory 75–94</span>
        <span style="background:#ea580c">Moderate 50–74</span>
        <span style="background:#ca8a04">Warning 25–49</span>
        <span style="background:#dc2626">Critical 0–24</span>
      </div>
      <div class="keep">
        <div class="section-title">Health by area (100 = healthy)</div>
        <table>
          <thead><tr><th style="width:2.2in">Area</th><th>Health</th><th class="num" style="width:0.6in">Score</th></tr></thead>
          <tbody>${rows.join('')}</tbody>
        </table>
      </div>
      <table class="keep" style="width:60%">
        <tbody>
          <tr><td>Components assessed</td><td class="num">${esc(risk.totalComponents || 0)}</td></tr>
          <tr><td>Failed or out of spec</td><td class="num">${esc(risk.failedComponents || 0)}</td></tr>
          <tr><td>Failure rate</td><td class="num">${esc(failureRate)}</td></tr>
          <tr><td>Inspection coverage</td><td class="num">${esc(coverage)}</td></tr>
        </tbody>
      </table>
      ${issueBlock('Critical issues', risk.criticalIssues, 'bad')}
      ${issueBlock('Moderate issues', risk.warnings, 'warn')}
      ${issueBlock('Advisory items', risk.slightIssues, '')}
      ${!(risk.criticalIssues || []).length && !(risk.warnings || []).length && !(risk.slightIssues || []).length
        ? '<div class="callout good"><h4>No issues found</h4>All recorded readings and checks were within specification.</div>' : ''}
    </section>`;
}

function maintenancePage(data) {
  const { controllers, computers, switches, other } = categorizeMaintenanceNodes(data.maintenance);
  if (!controllers.length && !computers.length && !switches.length && !other.length) {
    return `
      <section class="page">
        <div class="page-title">Equipment Maintenance</div>
        <div class="empty">No controllers, workstations, or switches were part of this session.</div>
      </section>`;
  }

  const notChecked = '<span class="muted">Not checked</span>';
  const prevPerf = data.comparison?.prevPerf;
  const wasText = (node) => {
    const before = prevPerf ? prevPerf.get(String(node.node_name || '').trim().toLowerCase()) : null;
    if (!before || before.type !== node.performance_type) return '';
    const unit = before.type === 'free_time' ? '%' : ' / 5';
    return `<span class="flag" style="color:#6b7280">last PM ${esc(before.value)}${unit}</span>`;
  };
  const controllerRows = controllers.map((node) => {
    const type = getControllerType(node) || 'Controller';
    const isRiu = type === 'RIU';
    const perf = performanceInfo(node);
    const redundancy = controllerSupportsRedundancyCheck(node) ? check(node.redundancy_checked) : '<span class="muted">N/A</span>';
    let errors = notChecked;
    if (node.has_maintenance_row) {
      errors = node.has_io_errors ? '<span class="chip chip-fail">Errors</span>' : '<span class="chip chip-pass">None</span>';
    }
    return `<tr>
      <td class="name">${dash(node.node_name)}</td>
      <td>${esc(type)}</td>
      <td>${isRiu ? '<span class="muted">N/A</span>' : dash(node.serial)}</td>
      <td class="num${perf.risky ? ' out-of-spec' : ''}">${perf.text || '<span class="muted">—</span>'}${perf.risky ? '<span class="flag">below minimum</span>' : ''}${perf.text ? wasText(node) : ''}</td>
      <td class="center">${check(node.hf_updated)}</td>
      <td class="center">${redundancy}</td>
      <td class="center">${check(node.cold_restart_checked)}</td>
      <td class="center">${errors}</td>
      <td class="center">${check(node.completed)}</td>
      <td class="notes">${note(node.notes)}</td>
    </tr>`;
  });

  const computerRow = (node) => `<tr>
      <td class="name">${dash(node.node_name)}</td>
      <td>${dash(node.node_type)}</td>
      <td>${dash(node.model)}</td>
      <td>${dash(node.serial)}</td>
      <td class="center">${check(node.dv_checked)}</td>
      <td class="center">${check(node.os_checked)}</td>
      <td class="center">${check(node.macafee_checked)}</td>
      <td class="center">${node.hdd_replaced ? '<span class="chip chip-warn">Replaced</span>' : '<span class="muted">—</span>'}</td>
      <td class="center">${check(node.completed)}</td>
      <td class="notes">${note(node.notes)}</td>
    </tr>`;

  const switchRows = switches.map((node) => `<tr>
      <td class="name">${dash(node.node_name)}</td>
      <td>${dash(node.model)}</td>
      <td>${dash(node.serial)}</td>
      <td>${dash(node.firmware)}</td>
      <td class="center">${check(node.firmware_updated_checked)}</td>
      <td class="center">${check(node.completed)}</td>
      <td class="notes">${note(node.notes)}</td>
    </tr>`);

  const lowPerf = controllers.filter((n) => performanceInfo(n).risky);
  const hddReplaced = computers.filter((n) => n.hdd_replaced);

  return `
    <section class="page">
      <div class="page-title">Equipment Maintenance</div>
      ${controllers.length ? `
      <div class="callout small">
        <h4>Controller performance reference (KBA AP-0900-0129)</h4>
        Free time (FRETIM) should stay at or above <strong>20%</strong>, or <strong>28%</strong> for SD Plus and SX controllers using CIOCs.
        Performance index (PERF_INDEX) should be <strong>2 or higher</strong>; the overall index is the lowest of its sub-indices.
        Values below these levels are flagged and should be trended across PMs.
      </div>` : ''}
      ${(lowPerf.length || hddReplaced.length) ? `
      <div class="callout warn keep">
        <h4>Attention</h4>
        <ul>
          ${lowPerf.map((n) => `<li>${esc(n.node_name)}: ${esc(performanceInfo(n).label || 'performance')} ${performanceInfo(n).text}, below the recommended minimum. Monitor for degraded performance.</li>`).join('')}
          ${hddReplaced.map((n) => `<li>Failed hard drive found on ${esc(n.node_name)} and replaced.</li>`).join('')}
        </ul>
      </div>` : ''}
      ${sectionTable(`Controllers, CIOCs & logic solvers (${controllers.length})`,
        ['Name', 'Type', 'Serial', { label: 'Performance', cls: 'num' }, { label: 'HF', cls: 'center' }, { label: 'Redundancy', cls: 'center' }, { label: 'Cold restart', cls: 'center' }, { label: 'I/O errors', cls: 'center' }, { label: 'Done', cls: 'center' }, 'Notes'],
        controllerRows)}
      ${sectionTable(`Workstations & servers (${computers.length})`,
        ['Name', 'Type', 'Model', 'Serial / tag', { label: 'DV HF', cls: 'center' }, { label: 'OS update', cls: 'center' }, { label: 'Antivirus', cls: 'center' }, { label: 'HDD', cls: 'center' }, { label: 'Done', cls: 'center' }, 'Notes'],
        computers.map(computerRow))}
      ${sectionTable(`Network switches (${switches.length})`,
        ['Name', 'Model', 'Serial', 'Firmware', { label: 'FW updated', cls: 'center' }, { label: 'Done', cls: 'center' }, 'Notes'],
        switchRows)}
      ${sectionTable(`Other equipment (${other.length})`,
        ['Name', 'Type', 'Model', 'Serial / tag', { label: 'DV HF', cls: 'center' }, { label: 'OS update', cls: 'center' }, { label: 'Antivirus', cls: 'center' }, { label: 'HDD', cls: 'center' }, { label: 'Done', cls: 'center' }, 'Notes'],
        other.map(computerRow))}
    </section>`;
}

function ioErrorsPage(data) {
  const { diagnostics, customErrorLabels } = data;
  if (!diagnostics.length) {
    return `
      <section class="page">
        <div class="page-title">I/O Errors</div>
        <div class="callout good"><h4>No I/O errors recorded</h4>No controller or I/O errors were logged during this maintenance visit.</div>
      </section>`;
  }
  const counts = new Map();
  const byController = new Map();
  for (const d of diagnostics) {
    const label = errorLabel(d.error_type, customErrorLabels);
    counts.set(label, (counts.get(label) || 0) + 1);
    const ctrl = d.controller_name || 'Unassigned';
    byController.set(ctrl, (byController.get(ctrl) || 0) + 1);
  }
  const dist = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  const max = dist[0][1] || 1;
  const ctrlRows = [...byController.entries()].sort((a, b) => b[1] - a[1]);

  const repeatKeys = data.comparison?.repeatKeys;
  const rows = diagnostics.map((d) => {
    const channel = d.channel_number == null || d.channel_number === '' ? '—' : esc(d.channel_number);
    const card = d.card_display || (d.card_number != null ? d.card_number : '');
    const repeat = repeatKeys && repeatKeys.has(ioKey(d));
    return `<tr>
      <td class="name">${dash(d.controller_name)}${repeat ? '<br><span class="chip chip-repeat">Also last PM</span>' : ''}</td>
      <td>${dash(d.device_name)}</td>
      <td>${dash(d.bus_type)}</td>
      <td class="center">${dash(card)}</td>
      <td class="center">${dash(d.port_number)}</td>
      <td class="center">${channel}</td>
      <td>${dash(d.ldt)}</td>
      <td><span class="err-chip">${esc(errorLabel(d.error_type, customErrorLabels))}</span></td>
      <td class="notes">${note(d.error_description || d.notes)}</td>
    </tr>`;
  });

  const repeatCount = data.comparison?.repeatCount || 0;
  return `
    <section class="page">
      <div class="page-title">I/O Errors <span class="sub">${plural(diagnostics.length, 'error')} on ${plural(byController.size, 'controller')}</span></div>
      ${repeatCount ? `<div class="callout warn"><h4>${plural(repeatCount, 'error')} also logged at the last PM</h4>The same controller, card, channel, and error type were recorded on ${esc(formatLongDate(data.comparison.session.date))}. These are marked "Also last PM" below and are the best candidates for repair.</div>` : ''}
      <div class="two-col keep">
        <div>
          <div class="section-title">By error type</div>
          ${dist.map(([label, n]) => `<div class="dist-row"><div class="lbl">${esc(label)}</div><div class="track"><div class="fill" style="width:${Math.max(2, Math.round((n / max) * 100))}%"></div></div><div class="cnt">${n}</div></div>`).join('')}
        </div>
        <div>
          <div class="section-title">By controller</div>
          <table><thead><tr><th>Controller</th><th class="num">Errors</th></tr></thead>
          <tbody>${ctrlRows.map(([name, n]) => `<tr><td class="name">${esc(name)}</td><td class="num">${n}</td></tr>`).join('')}</tbody></table>
        </div>
      </div>
      ${sectionTable(`Complete error log (${diagnostics.length})`,
        ['Controller', 'Device (DST)', 'Bus', { label: 'Card', cls: 'center' }, { label: 'Port', cls: 'center' }, { label: 'Ch', cls: 'center' }, 'LDT', 'Error', 'Description'],
        rows)}
    </section>`;
}

function parseTasks(pmNotes) {
  if (!pmNotes || pmNotes.common_tasks == null) return [];
  let tasks = pmNotes.common_tasks;
  if (typeof tasks === 'string') {
    try { tasks = JSON.parse(tasks || '[]'); } catch (_) { tasks = []; }
  }
  if (!Array.isArray(tasks)) return [];
  return tasks.filter((t) => !isBlank(t)).map((t) => {
    const key = String(t).trim().toLowerCase().replace(/[-\s]+/g, '_');
    return TASK_LABELS[key] || titleCase(key);
  });
}

function pmNotesPage(data) {
  const notes = data.pmNotes;
  const tasks = parseTasks(notes);
  const blocks = [
    ['Additional work performed', notes?.additional_work_notes, ''],
    ['Troubleshooting', notes?.troubleshooting_notes, 'warn'],
    ['Recommendations', notes?.recommendations_notes, ''],
  ].filter(([, text]) => !isBlank(text));

  if (!tasks.length && !blocks.length) {
    return `
      <section class="page">
        <div class="page-title">PM Notes</div>
        <div class="empty">No PM tasks or notes were recorded for this session.</div>
      </section>`;
  }
  return `
    <section class="page">
      <div class="page-title">PM Notes</div>
      ${tasks.length ? `
        <div class="keep">
          <div class="section-title">Tasks completed (${tasks.length})</div>
          <div class="task-grid">${tasks.map((t) => `<div><span class="tick">✓</span> ${esc(t)}</div>`).join('')}</div>
        </div>` : ''}
      ${blocks.map(([title, text, cls]) => `
        <div class="keep"><div class="section-title">${esc(title)}</div><div class="callout ${cls}"><div class="note-text">${multiline(text)}</div></div></div>`).join('')}
    </section>`;
}

/** Cabinets grouped by session location, in the order the locations are sorted. */
function groupCabinetsByLocation(cabinets, locations) {
  const byId = new Map(locations.map((loc) => [String(loc.id), loc]));
  const groups = locations.map((loc) => ({ name: loc.location_name, cabinets: [] }));
  const index = new Map(locations.map((loc, i) => [String(loc.id), i]));
  const unassigned = [];
  for (const cab of cabinets) {
    const key = cab.location_id != null ? String(cab.location_id) : '';
    if (key && byId.has(key)) groups[index.get(key)].cabinets.push(cab);
    else unassigned.push(cab);
  }
  const out = groups.filter((g) => g.cabinets.length);
  if (unassigned.length) out.push({ name: out.length ? 'No location assigned' : '', cabinets: unassigned });
  return out;
}

function cabinetFindings(cab) {
  let failed = 0;
  for (const ps of cab.power_supplies) {
    if (String(ps.status || '').toLowerCase() === 'fail' || ps.psu_dead) failed += 1;
  }
  for (const list of [cab.distribution_blocks, cab.diodes, cab.media_converters, cab.power_injected_baseplates]) {
    for (const item of list) if (String(item.status || item.condition || '').toLowerCase() === 'fail') failed += 1;
  }
  if (cab.cabinet_type !== 'rack') {
    for (const item of INSPECTION_ITEMS) if (String(cab.inspection?.[item.key] || '').toLowerCase() === 'fail') failed += 1;
  }
  return failed;
}

function cabinetIndexPage(groups) {
  let n = 0;
  const rows = [];
  for (const group of groups) {
    if (group.name) rows.push(`<tr><td colspan="5" style="background:#eef2f7;font-weight:700;color:#0f2a4a">${esc(group.name)}</td></tr>`);
    for (const cab of group.cabinets) {
      n += 1;
      const failed = cabinetFindings(cab);
      rows.push(`<tr>
        <td class="num" style="width:0.4in">${n}</td>
        <td class="name">${dash(cab.cabinet_name)}</td>
        <td>${cab.cabinet_type === 'rack' ? 'Rack' : 'Cabinet'}</td>
        <td class="center">${cab.status === 'completed' ? '<span class="chip chip-pass">Complete</span>' : '<span class="chip chip-none">Pending</span>'}</td>
        <td class="center">${failed ? `<span class="chip chip-fail">${failed} failed</span>` : '<span class="muted">—</span>'}</td>
      </tr>`);
    }
  }
  return `
    <section class="page">
      <div class="page-title">Cabinet Inspections <span class="sub">${plural(n, 'cabinet')}</span></div>
      <p class="small">Each cabinet below has its own page with power readings, equipment, the inspection checklist, and technician comments.
      Readings outside the accepted ranges (see the appendix) are shown in red.</p>
      ${n ? `<table><thead><tr><th class="num">#</th><th>Cabinet</th><th>Type</th><th class="center">Status</th><th class="center">Findings</th></tr></thead><tbody>${rows.join('')}</tbody></table>`
        : '<div class="empty">No cabinets were recorded for this session.</div>'}
    </section>`;
}

/** "23.90 (+0.12)" style cell for the last PM's DC reading. */
function lastPmCell(prevPs, currentPs) {
  if (!prevPs || isBlank(prevPs.dc_reading)) return '<td class="num"><span class="muted">—</span></td>';
  const before = Number(prevPs.dc_reading);
  const now = Number(currentPs?.dc_reading);
  let delta = '';
  if (Number.isFinite(before) && Number.isFinite(now)) {
    const diff = now - before;
    if (Math.abs(diff) >= 0.005) {
      const big = Math.abs(diff) >= 0.5;
      delta = ` <span class="small${big ? ' delta-big' : ' muted'}">(${diff > 0 ? '+' : '−'}${Math.abs(diff).toFixed(2)})</span>`;
    }
  }
  return `<td class="num">${esc(String(prevPs.dc_reading).trim())}${delta}</td>`;
}

function photoGrid(photos) {
  if (!photos || !photos.length) return '';
  const shown = photos.slice(0, 6);
  return `
    <div class="keep">
      <div class="section-title">Photos${photos.length > shown.length ? ` (${shown.length} of ${photos.length})` : ''}</div>
      <div class="photo-grid">
        ${shown.map((p) => {
          const mime = /^image\/(png|jpe?g|webp)$/i.test(p.mime_type || '') ? p.mime_type : 'image/jpeg';
          const data = String(p.data || '').replace(/^data:[^,]*,/, '');
          if (!/^[A-Za-z0-9+/=\s]+$/.test(data)) return '';
          return `<figure><img src="data:${mime};base64,${data}" alt="">${!isBlank(p.caption) ? `<figcaption>${esc(p.caption)}</figcaption>` : ''}</figure>`;
        }).join('')}
      </div>
    </div>`;
}

function cabinetSection(cab, number, locationName, { newPage = true, prevCab = null, photos = [] } = {}) {
  const isRack = cab.cabinet_type === 'rack';
  const inspection = cab.inspection || {};
  const showLastPm = Boolean(prevCab) && cab.power_supplies.length > 0;

  const psuRows = cab.power_supplies.map((ps, i) => {
    const notes = [ps.psu_dead ? 'PSU dead' : '', ps.comments].filter((t) => !isBlank(t)).join(' — ');
    return `<tr>
      <td class="num">${i + 1}</td>
      <td>${dash(ps.voltage_type)}</td>
      ${readingCell(ps.line_neutral, 'line_neutral')}
      ${readingCell(ps.line_ground, 'line_ground')}
      ${readingCell(ps.neutral_ground, 'neutral_ground')}
      ${readingCell(ps.dc_reading, dcRangeKey(ps.voltage_type))}
      ${showLastPm ? lastPmCell(prevCab.power_supplies[i], ps) : ''}
      <td class="center">${ps.psu_dead ? '<span class="chip chip-fail">Fail</span>' : statusChip(ps.status)}</td>
      <td class="notes">${note(notes)}</td>
    </tr>`;
  });

  const dcRows = (list, nameOf) => list.map((item, i) => `<tr>
      <td class="name">${dash(nameOf(item, i))}</td>
      <td>${dash(item.voltage_type)}</td>
      ${readingCell(item.dc_reading, dcRangeKey(item.voltage_type || '24VDC'))}
      <td class="center">${statusChip(item.status || item.condition)}</td>
      <td class="notes">${note(item.comments || item.notes)}</td>
    </tr>`);

  const controllerRows = cab.controllers.map((c) => `<tr>
      <td class="name">${dash(c.node_name)}${c.is_redundant ? ' <span class="small muted">(redundant)</span>' : ''}</td>
      <td>${esc(getEnhancedControllerType(c) || c.controller_type || '')}</td>
      <td>${dash(c.model)}</td>
      <td>${dash(c.serial)}</td>
      <td>${dash(c.firmware)}</td>
      <td class="center">${statusChip(c.status, { blank: '—' })}</td>
      <td class="notes">${note(c.notes)}</td>
    </tr>`);

  const workstationRows = cab.workstations.map((w) => `<tr>
      <td class="name">${dash(w.node_name)}</td>
      <td>${dash(w.node_type)}</td>
      <td>${dash(w.model)}</td>
      <td>${dash(w.serial)}</td>
      <td class="notes">${note(w.notes)}</td>
    </tr>`);

  const networkRows = cab.network_equipment.map((e) => `<tr>
      <td>${dash(e.equipment_type)}</td>
      <td class="name">${dash(e.node_name)}</td>
      <td>${dash(e.model_number || e.model)}</td>
      <td class="center">${dash(e.port_count)}</td>
      <td>${dash(e.serial)}</td>
      <td>${dash(e.firmware)}</td>
      <td class="center">${statusChip(e.condition || e.status, { blank: '—' })}</td>
      <td class="notes">${note(e.comments)}</td>
    </tr>`);

  let checklist = '';
  if (!isRack) {
    const items = INSPECTION_ITEMS.map((item) => {
      const value = inspection[item.key];
      let detail = '';
      if (item.key === 'cabinet_fans' && String(value || '').toLowerCase() === 'fail') {
        const fans = Array.isArray(inspection.fan_failures) && inspection.fan_failures.length
          ? inspection.fan_failures
          : (inspection.fan_fail_fan ? [{ fan: inspection.fan_fail_fan, part_number: inspection.fan_fail_part_number }] : []);
        detail = fans.length
          ? fans.map((f) => `<div class="detail">Failed fan: ${dash(f.fan)} · Part #: ${dash(f.part_number)}</div>`).join('')
          : '<div class="detail">Failed fan details not recorded.</div>';
      }
      if (item.key === 'ground_inspection' && String(value || '').toLowerCase() === 'fail') {
        detail = `<div class="detail">Reason: ${dash(inspection.ground_fail_reason)}</div>`;
      }
      return `<div class="check-row"><span>${esc(item.label)}</span>${statusChip(value, { blank: 'Not checked' })}</div>${detail}`;
    }).join('');
    checklist = `<div class="keep"><div class="section-title">Inspection checklist</div><div class="check-grid">${items}</div></div>`;
  }

  const rackEquipment = isRack ? `
    <div class="keep">
      <div class="section-title">Rack equipment present</div>
      <div class="check-grid">
        ${[['UPS', cab.rack_has_ups], ['HMI', cab.rack_has_hmi], ['KVM switch', cab.rack_has_kvm], ['Monitor', cab.rack_has_monitor]]
          .map(([label, has]) => `<div class="check-row"><span>${label}</span>${has ? '<span class="chip chip-pass">Present</span>' : '<span class="chip chip-na">Not present</span>'}</div>`).join('')}
      </div>
    </div>` : '';

  const comments = !isBlank(inspection.comments) ? inspection.comments : cab.comments;

  return `
    <section class="${newPage ? 'page' : ''}">
      <div class="cabinet-head">
        <div>
          <div class="num">${isRack ? 'Rack' : 'Cabinet'} ${number}${locationName ? ` · ${esc(locationName)}` : ''}</div>
          <h2>${dash(cab.cabinet_name)}</h2>
        </div>
        <div class="meta">${cab.status === 'completed' ? '<span class="chip chip-pass">Inspection complete</span>' : '<span class="chip chip-none">Inspection pending</span>'}</div>
      </div>
      ${sectionTable('Power supplies',
        [{ label: '#', cls: 'num' }, 'Type', { label: 'L–N (V)', cls: 'num' }, { label: 'L–G (V)', cls: 'num' }, { label: 'N–G (mV)', cls: 'num' }, { label: 'DC (V)', cls: 'num' },
          ...(showLastPm ? [{ label: 'Last PM DC', cls: 'num' }] : []), { label: 'Status', cls: 'center' }, 'Notes'],
        psuRows, { emptyText: isRack ? null : 'No power supplies recorded.' })}
      ${showLastPm && !isBlank(prevCab.cabinet_name) && prevCab.cabinet_name !== cab.cabinet_name
        ? `<p class="small muted" style="margin-top:-6px">Last PM readings are from "${esc(prevCab.cabinet_name)}", matched by its controllers.</p>` : ''}
      ${sectionTable('Distribution blocks', ['Block', 'Type', { label: 'DC (V)', cls: 'num' }, { label: 'Status', cls: 'center' }, 'Notes'],
        dcRows(cab.distribution_blocks, (b, i) => b.type || `Block ${i + 1}`))}
      ${sectionTable('Diodes', ['Diode', 'Type', { label: 'DC (V)', cls: 'num' }, { label: 'Status', cls: 'center' }, 'Notes'],
        dcRows(cab.diodes, (d, i) => d.diode_name || `Diode ${i + 1}`))}
      ${sectionTable('Media converters', ['Name', 'Type', { label: 'DC (V)', cls: 'num' }, { label: 'Status', cls: 'center' }, 'Notes'],
        dcRows(cab.media_converters, (m, i) => m.mc_name || `MC ${i + 1}`))}
      ${sectionTable('Carriers / power-injected baseplates', ['Name', 'Type', { label: 'DC (V)', cls: 'num' }, { label: 'Status', cls: 'center' }, 'Notes'],
        dcRows(cab.power_injected_baseplates, (p, i) => p.pib_name || `Carrier ${i + 1}`))}
      ${sectionTable('Controllers', ['Name', 'Type', 'Model', 'Serial', 'Firmware', { label: 'Status', cls: 'center' }, 'Notes'], controllerRows)}
      ${sectionTable('Workstations', ['Name', 'Type', 'Model', 'Serial / tag', 'Notes'], workstationRows,
        { emptyText: isRack ? 'No workstations recorded in this rack.' : null })}
      ${sectionTable('Network equipment', ['Type', 'Name', 'Model', { label: 'Ports', cls: 'center' }, 'Serial', 'Firmware', { label: 'Status', cls: 'center' }, 'Notes'], networkRows)}
      ${rackEquipment}
      ${checklist}
      ${photoGrid(photos)}
      <div class="keep">
        <div class="section-title">Technician comments</div>
        ${isBlank(comments) ? '<div class="empty">No comments.</div>' : `<div class="comments note-text">${multiline(comments)}</div>`}
      </div>
    </section>`;
}

function cabinetsSection(data) {
  const groups = groupCabinetsByLocation(data.cabinets, data.locations || []);
  const matches = data.comparison?.cabinetMatch;
  let n = 0;
  const pages = [];
  for (const group of groups) {
    for (const cab of group.cabinets) {
      n += 1;
      pages.push(cabinetSection(cab, n, group.name, {
        prevCab: matches ? matches.get(cab.id) || null : null,
        photos: data.photos ? data.photos.get(cab.id) || [] : [],
      }));
    }
  }
  return cabinetIndexPage(groups) + pages.join('');
}

function appendixPage() {
  const labels = {
    '24VDC': '24 VDC (power supplies, distribution blocks, diodes)',
    '12VDC': '12 VDC',
    line_neutral: 'Line to neutral (AC)',
    line_ground: 'Line to ground (AC)',
    neutral_ground: 'Neutral to ground (AC)',
  };
  const rows = Object.entries(VOLTAGE_RANGES).map(([key, r]) => `<tr><td>${esc(labels[key] || titleCase(key))}</td><td class="num">${esc(r.min)}–${esc(r.max)} ${esc(r.unit || 'V')}</td></tr>`).join('');
  const measured = [
    ['Power supplies', 'Supply type, line to neutral, line to ground, and neutral to ground (AC), DC output, pass/fail, and notes. DC is compared with the last PM when one exists.'],
    ['Distribution blocks', 'Block type, DC voltage, pass/fail, and notes.'],
    ['Diodes', 'Diode type (24 VDC / 12 VDC), DC voltage, pass/fail, and notes.'],
    ['Media converters', 'Converter type, DC voltage, pass/fail, and notes.'],
    ['Carriers / power-injected baseplates', 'Carrier type, DC voltage, pass/fail, and notes.'],
    ['Controllers', 'Name, type, model, serial, firmware, status, and notes for each controller or CIOC assigned to the cabinet.'],
    ['Workstations', 'Name, type, model, and serial or service tag for workstations in the cabinet or rack.'],
    ['Network equipment', 'Switch or device type, name, model, port count, serial, firmware, status, and notes.'],
    ['Inspection checklist', `${INSPECTION_ITEMS.map((i) => i.label).join('; ')}. Failed fans list the fan and part number; failed grounds list the reason.`],
    ['Rack equipment', 'For racks: whether a UPS, HMI, KVM switch, and monitor are present.'],
    ['Photos and comments', 'Photos taken during the inspection and the technician\'s comments.'],
  ].map(([item, detail]) => `<tr><td class="name" style="width:2.1in">${esc(item)}</td><td>${esc(detail)}</td></tr>`).join('');
  return `
    <section class="page">
      <div class="page-title">Appendix: What We Measure and Reference Values</div>
      <div class="keep">
        <div class="section-title">What we measure in each cabinet</div>
        <table><thead><tr><th>Item</th><th>What is recorded</th></tr></thead><tbody>${measured}</tbody></table>
      </div>
      <div class="keep">
        <div class="section-title">Accepted measurement ranges</div>
        <table style="width:75%"><thead><tr><th>Measurement</th><th class="num">Accepted range</th></tr></thead><tbody>${rows}</tbody></table>
      </div>
      <div class="keep">
        <div class="section-title">Controller performance</div>
        <table style="width:75%"><thead><tr><th>Parameter</th><th>Recommended minimum</th></tr></thead><tbody>
          <tr><td>Free time (FRETIM)</td><td>20%; 28% for SD Plus and SX controllers using CIOCs</td></tr>
          <tr><td>Performance index (PERF_INDEX)</td><td>2 or higher on every sub-index</td></tr>
        </tbody></table>
      </div>
      <div class="keep">
        <div class="section-title">Status legend</div>
        <table style="width:75%"><tbody>
          <tr><td>${statusChip('pass')}</td><td>Checked and within specification</td></tr>
          <tr><td>${statusChip('fail')}</td><td>Failed the check or measured out of range</td></tr>
          <tr><td>${statusChip('na')}</td><td>Not applicable to this cabinet</td></tr>
          <tr><td>${statusChip('', { blank: 'Not checked' })}</td><td>No result was recorded during the visit</td></tr>
        </tbody></table>
      </div>
    </section>`;
}

// ── Public API ───────────────────────────────────────────────────────────────

function renderDocument(title, body, { isDraft = false } = {}) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>${esc(title)}</title>
<style>${reportStyles()}</style>
</head>
<body>
${isDraft ? '<div class="draft-watermark">DRAFT</div>' : ''}
${body}
</body>
</html>`;
}

/** Full session report HTML. `data` comes from loadSessionReportData(). */
function renderSessionReport(data) {
  const ctx = { isDraft: data.session.status !== 'completed' };
  const body = [
    coverPage(data, ctx),
    executiveSummaryPage(data, ctx),
    siteHealthPage(data),
    maintenancePage(data),
    ioErrorsPage(data),
    pmNotesPage(data),
    followUpPage(data),
    cabinetsSection(data),
    appendixPage(),
  ].join('\n');
  return renderDocument(`${REPORT_TITLE} - ${data.session.session_name || ''}`, body, ctx);
}

/** One cabinet as its own short report (cabinet page "PDF" button). */
function renderCabinetReport({ cabinet, session = {}, customer = {}, locationName = '', photos = [], generatedAt = new Date() }) {
  const isDraft = Boolean(session.status) && session.status !== 'completed';
  const header = `
    <div class="page-title">${esc(REPORT_TITLE)} <span class="sub">${esc(formatDateTime(generatedAt))}</span></div>
    <table style="width:70%;margin-bottom:14px"><tbody>
        <tr><td style="width:1.5in" class="muted">Customer</td><td class="name">${dash(customer.displayName || customer.name || session.customer_name)}</td></tr>
      <tr><td class="muted">Session</td><td>${dash(session.session_name)}</td></tr>
      <tr><td class="muted">PM date</td><td>${dash(formatLongDate(session.completed_at || session.created_at))}</td></tr>
    </tbody></table>`;
  const section = cabinetSection(cabinet, 1, locationName, { newPage: false, photos });
  return renderDocument(`${REPORT_TITLE} - ${cabinet.cabinet_name || 'Cabinet'}`, header + section, { isDraft });
}

/** Running header and footer for Chrome page.pdf(). Chrome needs inline styles and explicit font sizes. */
function pdfHeaderFooter({ customerName = '', sessionName = '', generatedAt = new Date(), isDraft = false } = {}) {
  const base = 'font-family: Segoe UI, Arial, sans-serif; font-size: 7.5px; color: #6b7280; width: 100%; padding: 0 0.5in; display: flex; justify-content: space-between;';
  const headerTemplate = `<div style="${base}"><span>${esc(customerName)}${sessionName ? ` — ${esc(sessionName)}` : ''}</span><span>${isDraft ? '<b style="color:#dc2626">DRAFT</b> · ' : ''}${esc(REPORT_TITLE)}</span></div>`;
  const footerTemplate = `<div style="${base}"><span>${esc(COMPANY)}</span><span>Generated ${esc(formatDateTime(generatedAt))}</span><span>Page <span class="pageNumber"></span> of <span class="totalPages"></span></span></div>`;
  return {
    displayHeaderFooter: true,
    headerTemplate,
    footerTemplate,
    margin: { top: '0.65in', right: '0.5in', bottom: '0.6in', left: '0.5in' },
  };
}

module.exports = {
  renderSessionReport,
  renderCabinetReport,
  pdfHeaderFooter,
  groupCabinetsByLocation,
  esc,
  statusChip,
  readingCell,
};
