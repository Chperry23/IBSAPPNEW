import { useCallback, useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';

/**
 * Page message state. Success and info messages clear themselves; errors stay
 * until the technician dismisses them, so a failure is not missed while their
 * eyes are on the cabinet.
 */
export function useFlashMessage(successMs = 5000) {
  const [message, setMessage] = useState(null);
  const timerRef = useRef(null);

  const showMessage = useCallback((text, type = 'info') => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = null;
    setMessage({ text, type });
    if (type !== 'error') {
      timerRef.current = setTimeout(() => setMessage(null), successMs);
    }
  }, [successMs]);

  const dismiss = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = null;
    setMessage(null);
  }, []);

  useEffect(() => () => timerRef.current && clearTimeout(timerRef.current), []);

  return { message, showMessage, dismiss, setMessage };
}

export default function FlashMessage({ message, onDismiss, className = '' }) {
  if (!message) return null;
  const tone =
    message.type === 'success' ? 'alert-success' : message.type === 'error' ? 'alert-error' : 'alert-info';
  return (
    <div role={message.type === 'error' ? 'alert' : 'status'} className={`alert ${tone} flex items-start gap-3 ${className}`}>
      <div className="min-w-0 flex-1 whitespace-pre-line">{message.text}</div>
      {onDismiss && (
        <button
          type="button"
          onClick={onDismiss}
          className="-m-1 inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md opacity-80 hover:bg-black/20 hover:opacity-100"
          aria-label="Dismiss message"
        >
          <X className="h-4 w-4" aria-hidden />
        </button>
      )}
    </div>
  );
}
