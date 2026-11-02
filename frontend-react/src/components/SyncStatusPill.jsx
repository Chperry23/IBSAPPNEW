import { useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { describeSyncProgress, describeSyncResult, getActiveSync } from '../utils/syncProgress';

const RUNNING_POLL_MS = 2000;
const IDLE_POLL_MS = 5000;
const FINISHED_SHOW_MS = 20000;

/** Header indicator for a sync that is running while the user is on another page. */
export default function SyncStatusPill() {
  const location = useLocation();
  const [job, setJob] = useState(null);
  const [finished, setFinished] = useState(null);
  const lastRunningId = useRef(null);

  useEffect(() => {
    let stopped = false;
    let timer = null;
    const poll = async () => {
      let next = null;
      try {
        next = await getActiveSync();
      } catch (_) {
        next = null;
      }
      if (stopped) return;
      if (next?.running) {
        lastRunningId.current = next.jobId;
        setFinished(null);
        setJob(next);
      } else {
        if (next && lastRunningId.current && next.jobId === lastRunningId.current) {
          setFinished({ ...describeSyncResult(next.kind, next.result), at: Date.now() });
        }
        lastRunningId.current = null;
        setJob(null);
      }
      timer = setTimeout(poll, next?.running ? RUNNING_POLL_MS : IDLE_POLL_MS);
    };
    poll();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, []);

  useEffect(() => {
    if (!finished) return undefined;
    const t = setTimeout(() => setFinished(null), FINISHED_SHOW_MS);
    return () => clearTimeout(t);
  }, [finished]);

  if (location.pathname === '/sync') return null;

  if (job?.running) {
    return (
      <Link
        to="/sync"
        className="flex max-w-xs items-center gap-2 truncate rounded-full border border-blue-700/60 bg-blue-950/70 px-3 py-1 text-xs text-blue-100 hover:bg-blue-900/70"
        title={describeSyncProgress(job.progress)}
      >
        <span className="inline-block h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-blue-300 border-t-transparent" />
        <span className="truncate">Syncing… {describeSyncProgress(job.progress)}</span>
      </Link>
    );
  }

  if (finished) {
    return (
      <Link
        to="/sync"
        className={`max-w-xs truncate rounded-full border px-3 py-1 text-xs ${
          finished.ok
            ? 'border-green-700/60 bg-green-950/60 text-green-200'
            : 'border-red-700/60 bg-red-950/60 text-red-200'
        }`}
        title={finished.text}
      >
        {finished.text}
      </Link>
    );
  }

  return null;
}
