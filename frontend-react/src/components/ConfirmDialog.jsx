import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, HelpCircle } from 'lucide-react';

/**
 * Large in-app confirm dialog. Native confirm() boxes are small and easy to
 * dismiss by accident on a tablet; this one has big Cancel / Confirm targets.
 *
 *   if (!(await confirmDialog({ title: 'Delete cabinet?', message: '...', danger: true }))) return;
 */
let openDialog = null;

export function confirmDialog(options) {
  const opts = typeof options === 'string' ? { message: options } : options || {};
  if (!openDialog) {
    // Host not mounted (should not happen); fall back to the browser prompt.
    return Promise.resolve(window.confirm([opts.title, opts.message].filter(Boolean).join('\n\n')));
  }
  return new Promise((resolve) => openDialog({ ...opts, resolve }));
}

export function ConfirmHost() {
  const [dialog, setDialog] = useState(null);
  const confirmRef = useRef(null);

  useEffect(() => {
    openDialog = (opts) => setDialog(opts);
    return () => {
      openDialog = null;
    };
  }, []);

  useEffect(() => {
    if (!dialog) return undefined;
    const onKey = (e) => {
      if (e.key === 'Escape') close(false);
    };
    document.addEventListener('keydown', onKey);
    const timer = setTimeout(() => confirmRef.current?.focus(), 30);
    return () => {
      document.removeEventListener('keydown', onKey);
      clearTimeout(timer);
    };
  }, [dialog]);

  const close = (answer) => {
    setDialog((current) => {
      if (current) current.resolve(answer);
      return null;
    });
  };

  if (!dialog) return null;
  const Icon = dialog.danger ? AlertTriangle : HelpCircle;

  return (
    <div className="modal-backdrop z-[100]" role="presentation" onMouseDown={(e) => e.target === e.currentTarget && close(false)}>
      <div role="alertdialog" aria-modal="true" aria-labelledby="confirm-title" className="modal-panel mx-4 w-full max-w-md p-6">
        <div className="mb-4 flex items-start gap-3">
          <div className={`rounded-full p-2 ${dialog.danger ? 'bg-red-600/20 text-red-300' : 'bg-blue-600/20 text-blue-300'}`}>
            <Icon className="h-6 w-6" aria-hidden />
          </div>
          <div className="min-w-0">
            <h3 id="confirm-title" className="text-lg font-semibold text-gray-100">
              {dialog.title || 'Are you sure?'}
            </h3>
            {dialog.message && <p className="mt-1 whitespace-pre-line text-sm text-gray-300">{dialog.message}</p>}
          </div>
        </div>
        <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
          <button type="button" className="btn btn-secondary min-h-12 sm:min-w-[7rem]" onClick={() => close(false)}>
            {dialog.cancelLabel || 'Cancel'}
          </button>
          <button
            ref={confirmRef}
            type="button"
            className={`btn min-h-12 sm:min-w-[7rem] ${dialog.danger ? 'btn-danger' : 'btn-primary'}`}
            onClick={() => close(true)}
          >
            {dialog.confirmLabel || 'Confirm'}
          </button>
        </div>
      </div>
    </div>
  );
}
