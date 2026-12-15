import { useEffect } from 'react';
import { X } from 'lucide-react';

const WIDTHS = { sm: 'max-w-md', md: 'max-w-lg', lg: 'max-w-2xl', xl: 'max-w-4xl' };

/**
 * Dialog shell: header, scrolling body, footer that stays visible.
 * Escape and a backdrop tap close it unless `busy` is set.
 */
export default function Modal({
  open = true,
  title,
  subtitle,
  icon: Icon,
  onClose,
  footer,
  size = 'lg',
  busy = false,
  children,
}) {
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => {
      if (e.key === 'Escape' && !busy) onClose?.();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, busy, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-3 backdrop-blur-sm sm:p-6"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose?.();
      }}
      role="presentation"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={typeof title === 'string' ? title : undefined}
        className={`flex max-h-[calc(100dvh-1.5rem)] w-full ${WIDTHS[size] || WIDTHS.lg} flex-col overflow-hidden border border-[var(--border-subtle)] bg-[var(--surface)] shadow-2xl shadow-black/60 animate-fadeIn`}
        style={{ borderRadius: 'var(--radius-card)' }}
      >
        <div className="flex items-start gap-3 border-b border-[var(--border-subtle)] px-5 py-4">
          {Icon && (
            <div className="mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-blue-600/15 text-blue-300">
              <Icon className="h-5 w-5" aria-hidden />
            </div>
          )}
          <div className="min-w-0 flex-1">
            <h2 className="text-lg font-semibold leading-tight text-white">{title}</h2>
            {subtitle && <p className="mt-0.5 text-sm text-gray-400">{subtitle}</p>}
          </div>
          {onClose && (
            <button
              type="button"
              className="btn-icon shrink-0 !border-transparent !bg-transparent"
              onClick={onClose}
              disabled={busy}
              aria-label="Close"
            >
              <X className="h-5 w-5" aria-hidden />
            </button>
          )}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-5">{children}</div>
        {footer && (
          <div className="flex flex-wrap items-center justify-end gap-3 border-t border-[var(--border-subtle)] bg-[var(--surface-inset)]/60 px-5 py-3.5">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
}
