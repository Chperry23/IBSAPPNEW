import { AlertTriangle, CheckCircle2, Loader2, RotateCw } from 'lucide-react';

function timeLabel(date) {
  if (!date) return '';
  return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

/**
 * Small always-visible autosave indicator. Shows a retry button when the last
 * save did not reach the database.
 */
export default function SaveStatus({ status, savedAt, error, onRetry, className = '' }) {
  if (status === 'idle') return null;

  if (status === 'error') {
    return (
      <div
        role="alert"
        className={`inline-flex max-w-full items-center gap-2 rounded-lg border border-red-500/60 bg-red-950/70 px-3 py-2 text-sm text-red-100 shadow-lg ${className}`}
      >
        <AlertTriangle className="h-4 w-4 shrink-0 text-red-300" aria-hidden />
        <span className="min-w-0">
          <strong>Not saved.</strong> <span className="text-red-200/90">{error || 'The last change did not save.'}</span>
        </span>
        {onRetry && (
          <button type="button" className="btn btn-danger btn-sm min-h-9 shrink-0" onClick={onRetry}>
            <RotateCw className="h-3.5 w-3.5" aria-hidden />
            Retry
          </button>
        )}
      </div>
    );
  }

  if (status === 'saving') {
    return (
      <div className={`inline-flex items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface)] px-3 py-1.5 text-sm text-gray-300 ${className}`}>
        <Loader2 className="h-4 w-4 animate-spin text-blue-300" aria-hidden />
        Saving…
      </div>
    );
  }

  return (
    <div className={`inline-flex items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface)] px-3 py-1.5 text-sm text-gray-300 ${className}`}>
      <CheckCircle2 className="h-4 w-4 text-emerald-400" aria-hidden />
      All changes saved {timeLabel(savedAt)}
    </div>
  );
}
