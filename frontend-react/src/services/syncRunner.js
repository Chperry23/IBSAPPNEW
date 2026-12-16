import api, { ApiError, errorMessage } from './api';

/**
 * App-wide sync state that survives leaving the Sync page:
 * - the in-flight sync request started from this tab
 * - the last sync result (persisted in localStorage until dismissed)
 * The server's /api/sync/status `running` flag remains the source of truth
 * for syncs started elsewhere (another tab, or before a page reload).
 */
const RESULT_KEY = 'cabinet-pm-last-sync-result';

let state = {
  running: null, // { kind, startedAt } while a request from this tab is in flight
  result: loadResult(),
};
const listeners = new Set();

function loadResult() {
  try {
    const raw = localStorage.getItem(RESULT_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function setState(patch) {
  state = { ...state, ...patch };
  listeners.forEach((fn) => fn(state));
}

export function getSyncState() {
  return state;
}

export function subscribeSync(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function dismissSyncResult() {
  localStorage.removeItem(RESULT_KEY);
  setState({ result: null });
}

function sumCounts(map) {
  if (!map || typeof map !== 'object') return 0;
  return Object.values(map).reduce((acc, n) => acc + (Number(n) || 0), 0);
}

/** Normalise a /api/sync/{full,push,pull} response (see CONTRACT.md). */
export function normaliseSyncResponse(kind, body, startedAt) {
  const data = body && typeof body === 'object' ? body : {};
  const conflicts = Array.isArray(data.conflicts) ? data.conflicts : [];
  const failed = Array.isArray(data.failed) ? data.failed : [];
  const success = data.success === true && failed.length === 0;
  return {
    kind,
    startedAt,
    finishedAt: new Date().toISOString(),
    success,
    // A response that says success but lists conflicts is still a success:
    // conflicts are resolved by the server; we only report them.
    status: success ? (conflicts.length ? 'warning' : 'success') : 'error',
    message: data.message || data.error || (success ? 'Sync finished' : 'Sync failed'),
    pushed: data.pushed || {},
    pulled: data.pulled || {},
    deleted: data.deleted || {},
    totals: {
      pushed: sumCounts(data.pushed),
      pulled: sumCounts(data.pulled),
      deleted: sumCounts(data.deleted),
    },
    conflicts,
    failed,
    backupFile: data.backupFile || null,
  };
}

/**
 * Start a sync. Resolves with the normalised result; never rejects.
 * If another sync is running (here or on the server) resolves with
 * { status: 'busy' } and does not overwrite the stored result.
 */
export async function startSync(kind) {
  if (state.running) {
    return { status: 'busy', kind, message: 'A sync is already running.' };
  }
  const startedAt = new Date().toISOString();
  setState({ running: { kind, startedAt } });
  let result;
  try {
    const body = await api.runSync(kind);
    result = normaliseSyncResponse(kind, body, startedAt);
  } catch (error) {
    if (error instanceof ApiError && error.status === 409) {
      setState({ running: null });
      return { status: 'busy', kind, message: 'A sync is already running on this tablet. Wait for it to finish.' };
    }
    if (error instanceof ApiError && error.data && typeof error.data === 'object' && 'success' in error.data) {
      // Server reported a failed sync with an error status: keep its details.
      result = normaliseSyncResponse(kind, { ...error.data, success: false }, startedAt);
      result.message = errorMessage(error);
    } else {
      result = {
        ...normaliseSyncResponse(kind, { success: false }, startedAt),
        message: errorMessage(error, 'Sync failed'),
      };
    }
  }
  try {
    localStorage.setItem(RESULT_KEY, JSON.stringify(result));
  } catch {
    // storage full / disabled: result still shown for this page view
  }
  setState({ running: null, result });
  return result;
}
