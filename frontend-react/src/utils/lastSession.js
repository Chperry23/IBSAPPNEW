const KEY = 'cabinetpm:lastSession';

/** Remember the open PM the technician was last working in, for "Continue PM". */
export function rememberLastSession({ id, name, customer }) {
  try {
    localStorage.setItem(KEY, JSON.stringify({ id, name, customer, at: Date.now() }));
  } catch (_) { /* storage unavailable */ }
}

export function readLastSession() {
  try {
    const value = JSON.parse(localStorage.getItem(KEY) || 'null');
    return value && value.id ? value : null;
  } catch (_) {
    return null;
  }
}

/** Clear it when that session is completed or deleted. */
export function forgetLastSession(id) {
  const current = readLastSession();
  if (!current || !id || current.id === id) {
    try { localStorage.removeItem(KEY); } catch (_) { /* ignore */ }
  }
}
