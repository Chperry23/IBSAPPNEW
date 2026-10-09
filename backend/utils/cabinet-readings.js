const READING_KEYS = ['dc_reading', 'line_neutral', 'line_ground', 'neutral_ground'];

function parseList(value) {
  if (value == null || value === '') return [];
  if (Array.isArray(value)) return value;
  if (typeof value === 'object') return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

function countVoltageReadings(value) {
  let n = 0;
  for (const item of parseList(value)) {
    if (!item || typeof item !== 'object') continue;
    for (const key of READING_KEYS) {
      const v = item[key];
      if (v != null && String(v).trim() !== '') n += 1;
    }
  }
  return n;
}

function cabinetVoltageCount(row) {
  if (!row) return 0;
  return (
    countVoltageReadings(row.power_supplies) +
    countVoltageReadings(row.distribution_blocks) +
    countVoltageReadings(row.diodes)
  );
}

/** True when applying the cloud row would replace local voltage readings with blanks. */
function incomingWouldWipeReadings(localRow, incomingRow) {
  return cabinetVoltageCount(localRow) > 0 && cabinetVoltageCount(incomingRow) === 0;
}

module.exports = {
  countVoltageReadings,
  cabinetVoltageCount,
  incomingWouldWipeReadings,
};
