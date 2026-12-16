import { useEffect, useRef } from 'react';
import { useBlocker } from 'react-router-dom';
import { isSessionExpired } from '../services/authState';

const DEFAULT_MESSAGE = 'You have unsaved changes that will be lost. Leave this page anyway?';

/**
 * While `when` is true:
 * - closing / reloading the tab shows the browser's "leave site?" prompt
 * - in-app navigation is held. If `flush` is given it is awaited first (e.g.
 *   save now); navigation continues when it resolves. If there is no flush,
 *   or it fails, the user is asked to confirm leaving.
 * Navigation caused by an expired login is never blocked (pages that need it
 * keep a local draft).
 */
export default function useUnsavedChangesGuard(when, { message = DEFAULT_MESSAGE, flush = null } = {}) {
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      when &&
      !isSessionExpired() &&
      (currentLocation.pathname !== nextLocation.pathname || currentLocation.search !== nextLocation.search)
  );
  const handlingRef = useRef(false);
  const flushRef = useRef(flush);
  useEffect(() => {
    flushRef.current = flush;
  }, [flush]);

  useEffect(() => {
    if (blocker.state !== 'blocked' || handlingRef.current) return;
    handlingRef.current = true;
    const decide = async () => {
      const doFlush = flushRef.current;
      if (doFlush) {
        try {
          await doFlush();
          blocker.proceed();
          return;
        } catch (error) {
          const detail = error?.message ? `\n\nSave failed: ${error.message}` : '';
          if (window.confirm(`${message}${detail}`)) blocker.proceed();
          else blocker.reset();
          return;
        }
      }
      if (window.confirm(message)) blocker.proceed();
      else blocker.reset();
    };
    decide().finally(() => {
      handlingRef.current = false;
    });
  }, [blocker, message]);

  useEffect(() => {
    if (!when) return undefined;
    const handler = (event) => {
      event.preventDefault();
      event.returnValue = message; // required by some browsers
      return message;
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [when, message]);
}
