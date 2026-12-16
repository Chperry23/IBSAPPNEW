import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Page-level status message.
 * - success / info messages auto-dismiss (default 5 s)
 * - error messages stay until dismissed or replaced
 * - showing a new message cancels the previous timer, so an old timer can
 *   never dismiss a newer message
 */
export default function useFlash(autoDismissMs = 5000) {
  const [message, setMessage] = useState(null);
  const timerRef = useRef(null);

  const dismiss = useCallback(() => {
    clearTimeout(timerRef.current);
    timerRef.current = null;
    setMessage(null);
  }, []);

  const show = useCallback(
    (text, type = 'info', { persist } = {}) => {
      clearTimeout(timerRef.current);
      timerRef.current = null;
      setMessage({ text, type, id: Date.now() + Math.random() });
      const keep = persist ?? type === 'error';
      if (!keep && autoDismissMs > 0) {
        timerRef.current = setTimeout(() => {
          timerRef.current = null;
          setMessage(null);
        }, autoDismissMs);
      }
    },
    [autoDismissMs]
  );

  useEffect(() => () => clearTimeout(timerRef.current), []);

  return [message, show, dismiss];
}
