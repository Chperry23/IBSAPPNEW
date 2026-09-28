import api from '../services/api';

const PENDING_UPDATE_KEY = 'cabinet-pm-pending-update-version';

export function markPendingUpdateVersion(version) {
  if (version) sessionStorage.setItem(PENDING_UPDATE_KEY, String(version));
}

export function consumePendingUpdateSuccess(currentVersion) {
  const pending = sessionStorage.getItem(PENDING_UPDATE_KEY);
  if (!pending || !currentVersion) return null;
  if (String(pending) !== String(currentVersion)) return null;
  sessionStorage.removeItem(PENDING_UPDATE_KEY);
  return pending;
}

export async function fetchAppVersion() {
  const response = await fetch('/api/app/version', { credentials: 'include' });
  if (!response.ok) return null;
  return response.json();
}

export async function checkAppUpdate() {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return {
      ok: true,
      reachable: false,
      updateAvailable: false,
      message: 'Offline — update check skipped.',
    };
  }
  return api.request('/api/updates/check');
}

export async function applyAppUpdate() {
  const response = await fetch('/api/updates/apply', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });

  let data = {};
  const text = await response.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch (_) {
      data = { ok: false, error: 'Invalid response from update server' };
    }
  }

  if (!response.ok || data.ok === false) {
    return { ok: false, error: data.error || `Install failed (HTTP ${response.status})` };
  }
  return { ok: true, ...data };
}
