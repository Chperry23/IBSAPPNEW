import { useCallback, useEffect, useRef, useState } from 'react';

const RETRY_DELAYS_MS = [3000, 8000, 15000, 30000];

/**
 * Tracks background autosave so the technician can see whether work is saved.
 * On failure it retries with backoff until a save succeeds.
 *
 *   const save = useSaveStatus(() => flushNow());
 *   save.begin(); ... save.succeed(); / save.fail(err);
 */
export default function useSaveStatus(retrySave) {
  const [state, setState] = useState({ status: 'idle', savedAt: null, error: '' });
  const retryRef = useRef(retrySave);
  const timerRef = useRef(null);
  const attemptsRef = useRef(0);
  const statusRef = useRef('idle');

  retryRef.current = retrySave;

  const clearRetry = () => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = null;
  };

  const begin = useCallback(() => {
    statusRef.current = 'saving';
    setState((prev) => ({ ...prev, status: 'saving' }));
  }, []);

  const succeed = useCallback(() => {
    clearRetry();
    attemptsRef.current = 0;
    statusRef.current = 'saved';
    setState({ status: 'saved', savedAt: new Date(), error: '' });
  }, []);

  const fail = useCallback((err) => {
    const message = (err && (err.message || err.error)) || String(err || 'Save failed');
    statusRef.current = 'error';
    setState((prev) => ({ ...prev, status: 'error', error: message }));
    clearRetry();
    const delay = RETRY_DELAYS_MS[Math.min(attemptsRef.current, RETRY_DELAYS_MS.length - 1)];
    attemptsRef.current += 1;
    // A locked session will not accept the write; retrying only repeats the error.
    if (/completed|scheduled|cannot be modified/i.test(message)) return;
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      if (retryRef.current) retryRef.current();
    }, delay);
  }, []);

  const retryNow = useCallback(() => {
    clearRetry();
    if (retryRef.current) retryRef.current();
  }, []);

  useEffect(() => {
    const onBeforeUnload = (e) => {
      if (statusRef.current === 'error' || statusRef.current === 'saving') {
        e.preventDefault();
        e.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      clearRetry();
    };
  }, []);

  return { ...state, begin, succeed, fail, retryNow, isUnsaved: () => statusRef.current === 'error' };
}

/** Throws when an api.request() JSON body reports a failure. */
export function assertSaved(result, fallback = 'Save failed') {
  if (!result) throw new Error(fallback);
  if (result.success === false || (result.error && !result.success)) {
    throw new Error(result.message || result.error || fallback);
  }
  return result;
}
