import api from '../services/api';

export function describeSyncProgress(p) {
  if (!p || p.phase === 'waiting' || p.phase === 'starting') return 'Starting…';
  if (p.phase === 'prepare') return 'Preparing local changes to upload…';
  if (p.phase === 'upload') return `Uploading chunk ${p.chunk || 1} of ${p.total || '?'}…`;
  if (p.phase === 'commit') {
    if (p.marked != null) {
      return `Cloud save finished. Marking ${Number(p.marked).toLocaleString()} of ${Number(p.total || p.marked).toLocaleString()} local rows…`;
    }
    return 'Cloud save finished. Updating this tablet…';
  }
  if (p.phase === 'fetch') {
    const saved = Number(p.pulled || 0).toLocaleString();
    return Number(p.pulled || 0) > 0
      ? `${saved} saved on this tablet. Asking the cloud for the next batch…`
      : 'Connected. Asking the cloud for the first batch…';
  }
  if (p.phase === 'pull') {
    const saved = Number(p.pulled || 0).toLocaleString();
    if (p.batchTotal) {
      return `Saving this batch… ${Number(p.batchSaved || 0).toLocaleString()} of ${Number(p.batchTotal).toLocaleString()} (${saved} total)`;
    }
    return `Downloading changes… ${saved} saved on this tablet`;
  }
  if (p.phase === 'registry') {
    return `Downloading ${p.table || 'equipment'} (${p.tableIndex || 1}/${p.tableTotal || '?'})… ${Number(p.fetched || 0).toLocaleString()} rows`;
  }
  return 'Working…';
}

/** Short summary of a finished sync, for a sync the page reattached to. */
export function describeSyncResult(kind, result) {
  if (!result) return { ok: false, text: 'Sync finished.' };
  if (!result.success) {
    return { ok: false, text: `Sync incomplete: ${result.error || result.message || 'see Data Status'}` };
  }
  if (kind === 'pull') return { ok: true, text: `Downloaded ${result.totalPulled ?? 0} records.` };
  if (kind === 'push') return { ok: true, text: `Uploaded ${result.totalPushed ?? 0} records.` };
  return {
    ok: true,
    text: `Sync complete — uploaded ${result.totalPushed ?? 0}, downloaded ${result.totalPulled ?? 0}.`,
  };
}

export function getActiveSync() {
  return api.request('/api/sync/enhanced-merge/active');
}

/** Poll the running sync until it finishes; returns the last /active snapshot. */
export async function waitForActiveSync(onUpdate, intervalMs = 1000) {
  let failures = 0;
  for (;;) {
    let job = null;
    try {
      job = await getActiveSync();
      failures = 0;
    } catch (_) {
      failures += 1;
      if (failures >= 30) return null;
    }
    if (job && onUpdate) onUpdate(job);
    if (job && !job.running) return job;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
