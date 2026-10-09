import { useEffect, useState } from 'react';
import { Power } from 'lucide-react';

const HEARTBEAT_MS = 8000;

export function AppHeartbeat() {
  useEffect(() => {
    let stopped = false;
    const beat = () => {
      if (stopped) return;
      fetch('/api/app/heartbeat', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      }).catch(() => {});
    };
    beat();
    const id = setInterval(beat, HEARTBEAT_MS);
    const onWake = () => {
      if (document.visibilityState === 'visible') beat();
    };
    document.addEventListener('visibilitychange', onWake);
    window.addEventListener('focus', beat);
    return () => {
      stopped = true;
      clearInterval(id);
      document.removeEventListener('visibilitychange', onWake);
      window.removeEventListener('focus', beat);
    };
  }, []);
  return null;
}

export function useCanQuitApp() {
  const [canQuit, setCanQuit] = useState(false);
  useEffect(() => {
    let cancelled = false;
    fetch('/api/app/lifetime', { credentials: 'include' })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!cancelled && data?.exitOnClose) setCanQuit(true);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);
  return canQuit;
}

export async function quitApp() {
  const ok = window.confirm(
    'Quit Cabinet PM? This stops the app and releases the database. Logout only signs you out.'
  );
  if (!ok) return;
  try {
    await fetch('/api/app/quit', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
  } catch (_) {
    /* server is already gone */
  }
}

export function QuitAppButton({ className, compact = false }) {
  const canQuit = useCanQuitApp();
  if (!canQuit) return null;
  return (
    <button
      type="button"
      onClick={quitApp}
      className={className}
      title="Stop Cabinet PM and release the database"
      aria-label="Quit"
    >
      <Power className="h-3.5 w-3.5" aria-hidden />
      {!compact && <span className="hidden sm:inline">Quit</span>}
    </button>
  );
}
