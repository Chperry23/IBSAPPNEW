function cleanControllerName(name) {
  const text = String(name || '').trim();
  if (!text || /^node \d+$/i.test(text) || text.toLowerCase().endsWith('-partner')) return '';
  return text;
}

/**
 * Older cabinets stored only a node id. Use that row's name when it belongs to
 * this customer, or when the same controller name is already on another cabinet here.
 */
function applyNodeNames(visits, nodeRows, customerId) {
  const confirmed = new Set();
  visits.forEach((visit) => {
    visit.refs.forEach((ref) => {
      if (ref.name) confirmed.add(ref.name.toLowerCase());
    });
  });
  const byId = new Map();
  for (const row of nodeRows || []) {
    const name = cleanControllerName(row.node_name);
    if (!name) continue;
    const owned = Number(row.customer_id) === Number(customerId);
    if (owned || confirmed.has(name.toLowerCase())) byId.set(Number(row.id), name);
  }
  visits.forEach((visit) => {
    visit.refs.forEach((ref) => {
      if (!ref.name && byId.has(Number(ref.id))) ref.name = byId.get(Number(ref.id));
    });
    const labels = [];
    const seen = new Set();
    visit.refs.forEach((ref) => {
      const key = ref.name.toLowerCase();
      if (!ref.name || seen.has(key)) return;
      seen.add(key);
      labels.push(ref.name);
    });
    visit.controllerLabels = labels;
    visit.controllers = labels.map((name) => name.toLowerCase()).sort();
  });
}

/**
 * Group cabinet visits that are the same physical cabinet.
 * A controller name lines them up after a rename. A cabinet name lines up an
 * older visit that has no controller name with the visit that still used that name.
 * A controller name used on two cabinets in the same PM is not used as a link.
 */
function groupPowerSupplyVisits(visits) {
  const perSession = new Map();
  visits.forEach((visit, index) => {
    const list = perSession.get(visit.session_id) || [];
    list.push(index);
    perSession.set(visit.session_id, list);
  });

  const controllerKeys = visits.map(() => new Set());
  const nameKeys = visits.map(() => '');
  for (const indexes of perSession.values()) {
    const counts = new Map();
    indexes.forEach((index) => {
      visits[index].controllers.forEach((name) => counts.set(name, (counts.get(name) || 0) + 1));
    });
    const nameCounts = new Map();
    indexes.forEach((index) => {
      const cab = String(visits[index].cabinet_name || '').trim().toLowerCase();
      if (cab) nameCounts.set(cab, (nameCounts.get(cab) || 0) + 1);
    });
    indexes.forEach((index) => {
      visits[index].controllers.forEach((name) => {
        if (counts.get(name) === 1) controllerKeys[index].add(name);
      });
      const cab = String(visits[index].cabinet_name || '').trim().toLowerCase();
      if (cab && nameCounts.get(cab) === 1) nameKeys[index] = cab;
    });
  }

  const parent = visits.map((_, i) => i);
  const find = (i) => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  const unite = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  for (let i = 0; i < visits.length; i += 1) {
    for (let j = i + 1; j < visits.length; j += 1) {
      if (visits[i].session_id === visits[j].session_id) continue;
      const sharedController = [...controllerKeys[i]].some((name) => controllerKeys[j].has(name));
      const sameName = nameKeys[i] && nameKeys[i] === nameKeys[j];
      const oneSideUnnamed = controllerKeys[i].size === 0 || controllerKeys[j].size === 0;
      if (sharedController || (sameName && oneSideUnnamed)) unite(i, j);
    }
  }

  const groups = new Map();
  visits.forEach((visit, index) => {
    const root = find(index);
    const list = groups.get(root) || [];
    list.push(visit);
    groups.set(root, list);
  });

  return [...groups.values()].map((list) => {
    const latest = list[list.length - 1];
    const names = [...new Set(list.map((visit) => visit.cabinet_name).filter(Boolean))];
    const labels = latest.controllerLabels?.length
      ? latest.controllerLabels
      : (list.find((visit) => visit.controllerLabels?.length)?.controllerLabels || []);
    const matchedByControllers = list.some((visit) => visit.controllers.length > 0);
    return {
      id: latest.cabinet_id,
      name: latest.cabinet_name,
      other_names: names.filter((name) => name !== latest.cabinet_name),
      controllers: labels,
      matched_by: matchedByControllers ? 'controllers' : 'name',
      visits: list.map((visit) => ({
        session_id: visit.session_id,
        session_name: visit.session_name,
        status: visit.status,
        date: visit.date,
        cabinet_name: visit.cabinet_name,
        controllers: visit.controllerLabels || [],
        supplies: visit.supplies,
      })),
    };
  }).sort((a, b) => a.name.localeCompare(b.name));
}

module.exports = {
  cleanControllerName,
  applyNodeNames,
  groupPowerSupplyVisits,
};
