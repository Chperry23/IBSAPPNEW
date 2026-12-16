import { useCallback, useEffect, useRef, useState } from 'react';
import Layout from '../components/Layout';
import FlashMessage from '../components/FlashMessage';
import api, { errorMessage } from '../services/api';
import { dismissSyncResult, startSync } from '../services/syncRunner';
import useSyncState from '../hooks/useSyncState';
import useFlash from '../hooks/useFlash';
import soundSystem from '../utils/sounds';

const POLL_WHILE_RUNNING_MS = 3000;

const KIND_LABEL = { full: 'Full sync', push: 'Push', pull: 'Pull' };

function formatTime(iso) {
  if (!iso) return 'Never';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString();
}

function prettyTable(name) {
  return String(name).replace(/_/g, ' ');
}

function CountsList({ counts }) {
  const entries = Object.entries(counts || {}).filter(([, n]) => Number(n) > 0);
  if (entries.length === 0) return <span className="text-gray-500">none</span>;
  return (
    <span>
      {entries.map(([table, n], i) => (
        <span key={table}>
          {i > 0 && ', '}
          {prettyTable(table)}: <strong>{n}</strong>
        </span>
      ))}
    </span>
  );
}

function SyncResultPanel({ result, onDismiss }) {
  const color =
    result.status === 'success'
      ? 'border-green-500 bg-green-900/30'
      : result.status === 'warning'
      ? 'border-yellow-500 bg-yellow-900/30'
      : 'border-red-500 bg-red-900/30';
  const icon = result.status === 'success' ? '✅' : result.status === 'warning' ? '⚠️' : '❌';
  return (
    <div className={`card mb-6 border ${color}`} data-testid="sync-result" data-status={result.status}>
      <div className="card-header flex justify-between items-start">
        <div>
          <h3 className="text-lg font-semibold text-gray-100">
            {icon} Last sync result: {KIND_LABEL[result.kind] || result.kind}{' '}
            {result.status === 'error' ? 'FAILED' : result.status === 'warning' ? 'finished with conflicts' : 'succeeded'}
          </h3>
          <div className="text-xs text-gray-400 mt-1">
            Started {formatTime(result.startedAt)} · finished {formatTime(result.finishedAt)}
          </div>
        </div>
        <button type="button" onClick={onDismiss} className="btn btn-secondary btn-sm text-xs">
          Dismiss
        </button>
      </div>
      <div className="card-body space-y-3 text-sm text-gray-200">
        <div className="whitespace-pre-line">{result.message}</div>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
          <div>
            ⬆️ Pushed ({result.totals.pushed}): <CountsList counts={result.pushed} />
          </div>
          <div>
            ⬇️ Pulled ({result.totals.pulled}): <CountsList counts={result.pulled} />
          </div>
          <div>
            🗑️ Deleted ({result.totals.deleted}): <CountsList counts={result.deleted} />
          </div>
        </div>
        {result.backupFile && (
          <div className="text-xs text-gray-400">
            Local backup taken before sync: <span className="font-mono">{result.backupFile}</span>
          </div>
        )}

        {result.failed.length > 0 && (
          <div data-testid="sync-failed">
            <h4 className="font-semibold text-red-300 mb-1">
              ❌ {result.failed.length} record{result.failed.length !== 1 ? 's' : ''} failed to sync (still marked unsynced,
              will be retried):
            </h4>
            <div className="overflow-x-auto">
              <table className="table-dark text-xs">
                <thead>
                  <tr>
                    <th>Table</th>
                    <th>Record</th>
                    <th>Error</th>
                  </tr>
                </thead>
                <tbody>
                  {result.failed.map((f, i) => (
                    <tr key={`${f.table}-${f.uuid}-${i}`}>
                      <td>{prettyTable(f.table)}</td>
                      <td className="font-mono">{f.uuid || '-'}</td>
                      <td className="text-red-300">{f.error}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {result.conflicts.length > 0 && (
          <div data-testid="sync-conflicts">
            <h4 className="font-semibold text-yellow-300 mb-1">
              ⚠️ {result.conflicts.length} conflict{result.conflicts.length !== 1 ? 's' : ''} (the same record was changed
              here and on the master):
            </h4>
            <div className="overflow-x-auto">
              <table className="table-dark text-xs">
                <thead>
                  <tr>
                    <th>Table</th>
                    <th>Record</th>
                    <th>Resolution</th>
                    <th>Detail</th>
                  </tr>
                </thead>
                <tbody>
                  {result.conflicts.map((c, i) => (
                    <tr key={`${c.table}-${c.uuid}-${i}`}>
                      <td>{prettyTable(c.table)}</td>
                      <td className="font-mono">{c.uuid || '-'}</td>
                      <td>{c.resolution || '-'}</td>
                      <td>{typeof c.detail === 'string' ? c.detail : JSON.stringify(c.detail ?? '')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export default function Sync() {
  const syncState = useSyncState();
  const [status, setStatus] = useState(null);
  const [statusError, setStatusError] = useState(null);
  const [statusLoading, setStatusLoading] = useState(true);
  const [message, showMessage, dismissMessage] = useFlash();
  const mountedRef = useRef(true);

  const refreshStatus = useCallback(async () => {
    setStatusLoading(true);
    try {
      const data = await api.getSyncStatus();
      if (!mountedRef.current) return;
      setStatus(data);
      setStatusError(null);
    } catch (error) {
      if (!mountedRef.current) return;
      setStatusError(errorMessage(error, 'Could not load sync status'));
    } finally {
      if (mountedRef.current) setStatusLoading(false);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    refreshStatus();
    return () => {
      mountedRef.current = false;
    };
  }, [refreshStatus]);

  const localRunning = Boolean(syncState.running);
  const serverRunning = Boolean(status?.running);
  const running = localRunning || serverRunning;

  // While a sync runs (started here, in another tab, or before this page was
  // opened) poll the status so counts and the running flag stay current.
  useEffect(() => {
    if (!running) return undefined;
    const timer = setInterval(refreshStatus, POLL_WHILE_RUNNING_MS);
    return () => clearInterval(timer);
  }, [running, refreshStatus]);

  // Refresh once more when a local sync finishes.
  const prevLocalRunning = useRef(localRunning);
  useEffect(() => {
    if (prevLocalRunning.current && !localRunning) refreshStatus();
    prevLocalRunning.current = localRunning;
  }, [localRunning, refreshStatus]);

  const unsynced = status?.unsynced && typeof status.unsynced === 'object' ? status.unsynced : {};
  const totalUnsynced =
    typeof status?.totalUnsynced === 'number'
      ? status.totalUnsynced
      : Object.values(unsynced).reduce((a, n) => a + (Number(n) || 0), 0);
  const configured = status?.configured !== false;
  const connected = Boolean(status?.connected);

  const runSync = async (kind) => {
    if (running) return;
    if (kind === 'full' && !window.confirm('Start a full sync (push local changes, then pull from the master)?')) return;
    dismissMessage();
    const result = await startSync(kind);
    if (!mountedRef.current) return;
    if (result.status === 'busy') {
      showMessage(result.message, 'warning', { persist: true });
      refreshStatus();
      return;
    }
    if (result.status === 'error') soundSystem.playError();
    else soundSystem.playSuccess();
  };

  const disableReason = !status
    ? statusLoading
      ? 'Loading sync status…'
      : 'Sync status unavailable'
    : !configured
    ? 'Sync is not configured on this tablet'
    : running
    ? 'A sync is running'
    : null;
  const buttonsDisabled = Boolean(disableReason) || running;

  return (
    <Layout>
      <div className="mb-8 animate-fadeIn">
        <h1 className="text-4xl font-bold gradient-text mb-2">🔄 Data Synchronization</h1>
        <p className="text-gray-400">Sync data between this tablet and the master server</p>
      </div>

      <FlashMessage message={message} onDismiss={dismissMessage} />

      {running && (
        <div
          className="mb-6 px-4 py-3 rounded-lg bg-yellow-900/40 text-yellow-100 border border-yellow-500 flex items-center gap-3"
          data-testid="sync-running"
          role="status"
        >
          <div className="spinner h-5 w-5"></div>
          <div>
            {localRunning
              ? `${KIND_LABEL[syncState.running.kind]} in progress (started ${formatTime(syncState.running.startedAt)}). You can keep working; the result will appear here.`
              : 'A sync is running on this tablet. Buttons are disabled until it finishes.'}
          </div>
        </div>
      )}

      {syncState.result && !localRunning && <SyncResultPanel result={syncState.result} onDismiss={dismissSyncResult} />}

      {/* Status */}
      <div className="card mb-6">
        <div className="card-header flex justify-between items-center">
          <h3 className="text-lg font-semibold text-gray-100">📱 Tablet & Master Status</h3>
          <button
            type="button"
            onClick={refreshStatus}
            disabled={statusLoading}
            className="btn btn-secondary btn-sm text-xs"
          >
            {statusLoading ? 'Checking…' : '↻ Refresh status'}
          </button>
        </div>
        <div className="card-body">
          {statusError && (
            <div className="mb-4 px-4 py-3 rounded-lg bg-red-900/50 text-red-200 border border-red-500" role="alert" data-testid="sync-status-error">
              Could not load sync status: {statusError}
            </div>
          )}
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
            <div>
              <div className="text-xs text-gray-500 uppercase mb-1">Device ID</div>
              <div className="text-gray-200 font-mono text-sm bg-gray-700/50 px-3 py-2 rounded break-all">
                {status?.deviceId || (statusLoading && !status ? 'Loading…' : 'Unknown')}
              </div>
            </div>
            <div>
              <div className="text-xs text-gray-500 uppercase mb-1">Master server</div>
              <div className="flex items-center gap-2 py-2" data-testid="sync-connection">
                <div
                  className={`w-3 h-3 rounded-full ${
                    !status ? 'bg-gray-500' : !configured ? 'bg-gray-400' : connected ? 'bg-green-400' : 'bg-red-400'
                  }`}
                ></div>
                <span className="text-gray-200">
                  {!status
                    ? statusLoading
                      ? 'Checking…'
                      : 'Unknown'
                    : !configured
                    ? 'Not configured'
                    : connected
                    ? 'Connected'
                    : 'Unreachable'}
                </span>
              </div>
            </div>
            <div>
              <div className="text-xs text-gray-500 uppercase mb-1">Last pull</div>
              <div className="text-gray-200 py-2">{status ? formatTime(status.lastPull) : '—'}</div>
            </div>
            <div>
              <div className="text-xs text-gray-500 uppercase mb-1">Last push</div>
              <div className="text-gray-200 py-2">{status ? formatTime(status.lastPush) : '—'}</div>
            </div>
          </div>
          {status && configured && !connected && (
            <p className="text-sm text-yellow-300 mt-4">
              The master server cannot be reached right now. Your work is saved on this tablet and will be pushed the next
              time a sync succeeds.
            </p>
          )}
        </div>
      </div>

      {/* Unsynced Data Summary */}
      <div className="card mb-6">
        <div className="card-header">
          <h3 className="text-lg font-semibold text-gray-100">
            📦 Changes waiting to be pushed:{' '}
            <span className={totalUnsynced > 0 ? 'text-red-400' : 'text-green-400'} data-testid="sync-total-unsynced">
              {status ? totalUnsynced : '—'}
            </span>
          </h3>
        </div>
        {status && Object.keys(unsynced).length > 0 && (
          <div className="card-body">
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              {Object.entries(unsynced).map(([table, n]) => (
                <div key={table} className="bg-gray-800 rounded-lg p-3 border border-gray-700">
                  <div className={`text-2xl font-bold ${Number(n) > 0 ? 'text-yellow-300' : 'text-gray-500'}`}>{n}</div>
                  <div className="text-xs text-gray-400 capitalize">{prettyTable(table)}</div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Sync Actions */}
      <div className="card mb-6">
        <div className="card-header">
          <h3 className="text-lg font-semibold text-gray-100">⚡ Sync Actions</h3>
          {disableReason && <p className="text-xs text-gray-400 mt-1">{disableReason}</p>}
        </div>
        <div className="card-body">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <button
              onClick={() => runSync('full')}
              disabled={buttonsDisabled}
              className="btn btn-primary h-24 flex flex-col items-center justify-center"
            >
              <div className="text-2xl mb-2">🔄</div>
              <div className="font-semibold">Full Sync</div>
              <div className="text-xs opacity-75">Push local changes, then pull</div>
            </button>
            <button
              onClick={() => runSync('pull')}
              disabled={buttonsDisabled}
              className="btn btn-success h-24 flex flex-col items-center justify-center"
            >
              <div className="text-2xl mb-2">⬇️</div>
              <div className="font-semibold">Pull from Master</div>
              <div className="text-xs opacity-75">Download latest</div>
            </button>
            <button
              onClick={() => runSync('push')}
              disabled={buttonsDisabled}
              className="btn btn-warning h-24 flex flex-col items-center justify-center"
            >
              <div className="text-2xl mb-2">⬆️</div>
              <div className="font-semibold">Push to Master</div>
              <div className="text-xs opacity-75">Upload changes</div>
            </button>
          </div>
        </div>
      </div>
    </Layout>
  );
}
