import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { applyAppUpdate, checkAppUpdate, markPendingUpdateVersion } from '../utils/appUpdates';
import { usePostUpdateExitCountdown } from '../utils/usePostUpdateExitCountdown';

const DISMISS_KEY = 'cabinet-pm-update-banner-dismissed';

export default function AppUpdateBanner() {
  const [info, setInfo] = useState(null);
  const [busy, setBusy] = useState(false);
  const [phase, setPhase] = useState(null);
  const [detail, setDetail] = useState('');
  const [dismissed, setDismissed] = useState(() => sessionStorage.getItem(DISMISS_KEY) === '1');
  const exitCountdown = usePostUpdateExitCountdown(phase === 'success', 5);

  useEffect(() => {
    let cancelled = false;
    checkAppUpdate()
      .then((result) => {
        if (!cancelled) setInfo(result);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  if (dismissed || !info?.updateAvailable) return null;

  const version = info.remote?.version || 'a newer build';

  const install = async () => {
    const targetVersion = info.remote?.version || '';
    setBusy(true);
    setPhase('downloading');
    setDetail('Downloading installer…');

    const finishSuccess = (message) => {
      markPendingUpdateVersion(targetVersion);
      setPhase('success');
      setDetail(message || 'Installer started. Cabinet PM will close shortly.');
    };

    try {
      const result = await applyAppUpdate();
      if (result.ok) {
        finishSuccess(result.message);
        return;
      }
      setPhase('error');
      setDetail(result.error || 'Update failed');
      setBusy(false);
    } catch (e) {
      if (targetVersion) {
        finishSuccess('Update is installing. Reopen Cabinet PM from the desktop shortcut when setup finishes.');
        return;
      }
      setPhase('error');
      setDetail(e.message || 'Update failed');
      setBusy(false);
    }
  };

  return (
    <div className="border-b border-blue-700/50 bg-blue-950/80 px-4 py-3 text-sm text-blue-50">
      <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="font-semibold">Update available — {version}</div>
          {info.remote?.notes && <div className="text-blue-100/80">{info.remote.notes}</div>}
          {phase === 'downloading' && (
            <div className="mt-2 flex items-center gap-2 text-blue-100/90">
              <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-blue-300 border-t-transparent" />
              {detail}
            </div>
          )}
          {phase === 'success' && (
            <div className="mt-2 font-medium text-green-300">
              ✓ {detail}
              {exitCountdown != null && exitCountdown > 0 && (
                <span className="block text-amber-200/95 font-normal mt-1">
                  Reloading in {exitCountdown}… Reopen Cabinet PM from the desktop shortcut after
                  setup.
                </span>
              )}
            </div>
          )}
          {phase === 'error' && <div className="mt-2 text-red-300">{detail}</div>}
        </div>
        <button
          type="button"
          onClick={install}
          disabled={busy}
          className="rounded-lg bg-blue-600 px-3 py-1.5 text-white hover:bg-blue-500 disabled:opacity-50"
        >
          {phase === 'downloading' ? 'Installing…' : phase === 'success' ? 'Installing…' : 'Install update'}
        </button>
        <Link to="/sync" className="text-blue-200 hover:text-white underline">
          Details
        </Link>
        <button
          type="button"
          className="text-blue-200/80 hover:text-white"
          onClick={() => {
            sessionStorage.setItem(DISMISS_KEY, '1');
            setDismissed(true);
          }}
        >
          Dismiss
        </button>
      </div>
    </div>
  );
}
