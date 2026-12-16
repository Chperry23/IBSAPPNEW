/**
 * Minimal RFC 4180 CSV parser: handles quoted fields, escaped quotes ("")
 * and commas / newlines inside quotes. Returns an array of rows (arrays of
 * strings). Blank lines are dropped.
 */
export function parseCSVRows(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const src = String(text || '').replace(/^\uFEFF/, ''); // strip BOM

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows
    .map((r) => r.map((v) => v.trim()))
    .filter((r) => r.some((v) => v !== ''));
}

const WINDOWS_TYPE = /Operator|Application|Professional/;

/**
 * Map a DeltaV node CSV export (header row + data rows) to node objects,
 * using the header names (column order does not matter) and the same type
 * mapping as the legacy customer-detail import:
 *   - CSLS / "Charms Smart Logic Solver" / "SZ Controller" -> SIS
 *   - controllers keep the long description ("DeltaV SX Controller") in `model`
 *   - Windows computers store the service tag (Serial) in `model`
 *   - `redundant` keeps the CSV text ("Yes"/"No")
 * Returns { nodes, skipped, errors, headers }.
 */
export function parseNodeCSV(text) {
  const rows = parseCSVRows(text);
  if (rows.length < 2) {
    throw new Error('CSV must have a header row and at least one data row');
  }
  const headers = rows[0];
  const index = {};
  headers.forEach((h, i) => {
    index[h.toLowerCase()] = i;
  });
  const col = (row, name) => {
    const i = index[name.toLowerCase()];
    return i === undefined ? '' : (row[i] || '').trim();
  };

  if (index['node name'] === undefined || index.type === undefined) {
    throw new Error('CSV header must contain "Node Name" and "Type" columns');
  }

  const nodes = [];
  let skipped = 0;
  for (let r = 1; r < rows.length; r++) {
    const row = rows[r];
    const nodeName = col(row, 'Node Name');
    const rawType = col(row, 'Type');
    if (!nodeName || !rawType) {
      skipped++;
      continue;
    }

    let nodeType = rawType;
    if (rawType === 'Charms Smart Logic Solver' || rawType === 'CSLS' || rawType === 'SZ Controller') {
      nodeType = 'SIS';
    }
    const isWindowsComputer = WINDOWS_TYPE.test(rawType);

    const description = col(row, 'Description');
    const serial = col(row, 'Serial');
    let model = col(row, 'Model');
    if (description && /Controller|Logic Solver|CHARM/.test(description)) {
      model = description;
    }
    if (isWindowsComputer) {
      model = serial; // service tag
    }

    nodes.push({
      node_name: nodeName,
      node_type: nodeType,
      model,
      description,
      serial,
      firmware: col(row, 'Firmware'),
      version: col(row, 'Version'),
      status: col(row, 'Status'),
      redundant: col(row, 'Redundant'),
      os_name: col(row, 'OS Name'),
      os_service_pack: col(row, 'OS Service Pack'),
      bios_version: col(row, 'Bios Version'),
      oem_type_description: col(row, 'OEM Type Description'),
    });
  }
  return { nodes, skipped, headers };
}
