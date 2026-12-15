/**
 * CSV exports of one PM session for Excel: power readings, equipment checks,
 * and I/O errors. Built from the same data as the PDF report.
 */
const { categorizeMaintenanceNodes } = require('./nodeCategories');

function cell(value) {
  if (value == null) return '';
  const text = String(value);
  // Leading =, +, -, @ would run as a formula in Excel.
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function toCsv(columns, rows) {
  const lines = [columns.map((c) => cell(c.label)).join(',')];
  for (const row of rows) lines.push(columns.map((c) => cell(row[c.key])).join(','));
  // BOM so Excel opens UTF-8 (names with accents, the ° sign) correctly.
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

function locationNames(data) {
  return new Map((data.locations || []).map((l) => [String(l.id), l.location_name]));
}

function readingsCsv(data) {
  const locs = locationNames(data);
  const rows = [];
  for (const cab of data.cabinets) {
    const base = {
      location: locs.get(String(cab.location_id)) || '',
      cabinet: cab.cabinet_name,
      cabinet_type: cab.cabinet_type === 'rack' ? 'Rack' : 'Cabinet',
    };
    cab.power_supplies.forEach((ps, i) => rows.push({
      ...base, item: 'Power supply', index: i + 1, voltage_type: ps.voltage_type,
      line_neutral: ps.line_neutral, line_ground: ps.line_ground, neutral_ground_mv: ps.neutral_ground,
      dc_reading: ps.dc_reading, status: ps.psu_dead ? 'dead' : ps.status, notes: ps.comments,
    }));
    for (const [list, label, nameKey] of [
      [cab.distribution_blocks, 'Distribution block', 'type'],
      [cab.diodes, 'Diode', 'diode_name'],
      [cab.media_converters, 'Media converter', 'mc_name'],
      [cab.power_injected_baseplates, 'Carrier', 'pib_name'],
    ]) {
      list.forEach((item, i) => rows.push({
        ...base, item: label, index: i + 1, name: item[nameKey] || '', voltage_type: item.voltage_type,
        dc_reading: item.dc_reading, status: item.status || item.condition, notes: item.comments || item.notes,
      }));
    }
  }
  return toCsv([
    { key: 'location', label: 'Location' }, { key: 'cabinet', label: 'Cabinet' }, { key: 'cabinet_type', label: 'Type' },
    { key: 'item', label: 'Item' }, { key: 'index', label: '#' }, { key: 'name', label: 'Name' },
    { key: 'voltage_type', label: 'Voltage type' }, { key: 'line_neutral', label: 'L-N (V)' },
    { key: 'line_ground', label: 'L-G (V)' }, { key: 'neutral_ground_mv', label: 'N-G (mV)' },
    { key: 'dc_reading', label: 'DC (V)' }, { key: 'status', label: 'Status' }, { key: 'notes', label: 'Notes' },
  ], rows);
}

function equipmentCsv(data) {
  const { controllers, computers, switches, other } = categorizeMaintenanceNodes(data.maintenance);
  const yes = (v) => (v ? 'Yes' : '');
  const rows = [
    ...controllers.map((n) => ({ group: 'Controller', ...n })),
    ...computers.map((n) => ({ group: 'Workstation', ...n })),
    ...switches.map((n) => ({ group: 'Switch', ...n })),
    ...other.map((n) => ({ group: 'Other', ...n })),
  ].map((n) => ({
    group: n.group,
    name: n.node_name,
    type: n.node_type,
    model: n.model,
    serial: n.serial,
    performance_type: n.performance_value != null ? (n.performance_type === 'perf_index' ? 'Perf index' : 'Free time %') : '',
    performance_value: n.performance_value,
    hf_updated: yes(n.hf_updated),
    dv_checked: yes(n.dv_checked),
    os_checked: yes(n.os_checked),
    antivirus: yes(n.macafee_checked),
    redundancy: yes(n.redundancy_checked),
    cold_restart: yes(n.cold_restart_checked),
    hdd_replaced: yes(n.hdd_replaced),
    firmware_updated: yes(n.firmware_updated_checked),
    io_errors: n.group === 'Controller' && n.has_maintenance_row ? (n.has_io_errors ? 'Yes' : 'No') : '',
    done: yes(n.completed),
    notes: n.notes,
  }));
  return toCsv([
    { key: 'group', label: 'Group' }, { key: 'name', label: 'Name' }, { key: 'type', label: 'Type' },
    { key: 'model', label: 'Model' }, { key: 'serial', label: 'Serial / tag' },
    { key: 'performance_type', label: 'Performance measure' }, { key: 'performance_value', label: 'Performance' },
    { key: 'hf_updated', label: 'HF updated' }, { key: 'dv_checked', label: 'DV HF (workstation)' },
    { key: 'os_checked', label: 'OS update' }, { key: 'antivirus', label: 'Antivirus' },
    { key: 'redundancy', label: 'Redundancy checked' }, { key: 'cold_restart', label: 'Cold restart' },
    { key: 'hdd_replaced', label: 'HDD replaced' }, { key: 'firmware_updated', label: 'Firmware updated' },
    { key: 'io_errors', label: 'Has I/O errors' }, { key: 'done', label: 'Done' }, { key: 'notes', label: 'Notes' },
  ], rows);
}

function ioCsv(data, labelFor) {
  const rows = data.diagnostics.map((d) => ({
    controller: d.controller_name,
    device: d.device_name,
    bus: d.bus_type,
    card: d.card_display || d.card_number,
    port: d.port_number,
    channel: d.channel_number,
    ldt: d.ldt,
    error: labelFor(d.error_type),
    description: d.error_description || d.notes,
    logged: d.created_at,
  }));
  return toCsv([
    { key: 'controller', label: 'Controller' }, { key: 'device', label: 'Device (DST)' }, { key: 'bus', label: 'Bus' },
    { key: 'card', label: 'Card' }, { key: 'port', label: 'Port' }, { key: 'channel', label: 'Channel' },
    { key: 'ldt', label: 'LDT' }, { key: 'error', label: 'Error' }, { key: 'description', label: 'Description' },
    { key: 'logged', label: 'Logged' },
  ], rows);
}

module.exports = { toCsv, readingsCsv, equipmentCsv, ioCsv, cell };
