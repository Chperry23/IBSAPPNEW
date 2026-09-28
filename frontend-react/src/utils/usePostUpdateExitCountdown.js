import { useEffect, useState } from 'react';

/** After in-app update success, count down then reload so the user sees the app is no longer running. */
export function usePostUpdateExitCountdown(active, seconds = 5) {
  const [remaining, setRemaining] = useState(null);

  useEffect(() => {
    if (!active) {
      setRemaining(null);
      return undefined;
    }
    setRemaining(seconds);
    const id = setInterval(() => {
      setRemaining((n) => {
        if (n === null) return n;
        if (n <= 1) {
          clearInterval(id);
          window.location.reload();
          return 0;
        }
        return n - 1;
      });
    }, 1000);
    return () => clearInterval(id);
  }, [active, seconds]);

  return remaining;
}
