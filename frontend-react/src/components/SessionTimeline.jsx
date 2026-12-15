import { Link } from 'react-router-dom';
import { CheckCircle2, ClipboardList, Copy, FileText, Pencil, PlayCircle } from 'lucide-react';
import EmptyState from './ui/EmptyState';

function shortDate(value) {
  if (!value) return '';
  const d = new Date(String(value).replace(' ', 'T'));
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

function Progress({ done, total, completed }) {
  const pct = total > 0 ? Math.round((done / total) * 100) : completed ? 100 : 0;
  return (
    <div className="w-28 shrink-0">
      <div className="mb-1 flex justify-between text-[11px] tabular-nums text-gray-400">
        <span>{done}/{total} cabinets</span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-white/10">
        <div className={`h-full rounded-full ${pct === 100 ? 'bg-emerald-500' : 'bg-blue-500'}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

/** Customer session history as a vertical timeline with actions on each row. */
export default function SessionTimeline({ sessions, kind, onEdit, onDuplicate, onReport, onComplete, onNew }) {
  if (!sessions.length) {
    return (
      <EmptyState
        icon={ClipboardList}
        title={kind === 'active' ? 'No PMs in progress' : 'No completed PMs yet'}
        message={kind === 'active' ? 'Start the next PM; it can bring over cabinets from the last one.' : undefined}
        action={kind === 'active' && onNew ? <button type="button" className="btn btn-primary btn-sm" onClick={onNew}>New PM</button> : null}
      />
    );
  }

  return (
    <ol className="relative px-4 py-3 sm:px-5">
      <span className="absolute bottom-6 left-[1.6rem] top-6 w-px bg-[var(--border-strong)] sm:left-[1.85rem]" aria-hidden />
      {sessions.map((session) => {
        const completed = session.status === 'completed';
        const isIi = session.session_type === 'ii';
        const to = isIi ? `/ii-session/${session.id}` : `/session/${session.id}`;
        return (
          <li key={session.id} className="relative flex gap-4 py-2.5">
            <span
              className={`relative z-10 mt-3 flex h-6 w-6 shrink-0 items-center justify-center rounded-full ring-4 ring-[var(--surface)] ${
                completed ? 'bg-emerald-600/25 text-emerald-300' : 'bg-blue-600/25 text-blue-300'
              }`}
              aria-hidden
            >
              {completed ? <CheckCircle2 className="h-4 w-4" /> : <PlayCircle className="h-4 w-4" />}
            </span>
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-inset)] px-4 py-3">
              <div className="min-w-[12rem] flex-1">
                <Link to={to} className="block truncate font-semibold text-gray-100 hover:text-blue-300">
                  {session.session_name}
                </Link>
                <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-gray-400">
                  <span>{completed ? `Completed ${shortDate(session.completed_at) || '—'}` : `Started ${shortDate(session.created_at)}`}</span>
                  {isIi && <span className="badge badge-yellow">I&amp;I</span>}
                  {session.node_scope === 'selected' && <span className="badge badge-blue">Partial equipment</span>}
                  {Number(session.location_count) > 0 && (
                    <span className="badge badge-gray">{session.location_count} location{Number(session.location_count) !== 1 ? 's' : ''}</span>
                  )}
                </div>
              </div>
              {!isIi && <Progress done={session.completed_cabinet_count || 0} total={session.cabinet_count || 0} completed={completed} />}
              <div className="flex flex-wrap items-center gap-1.5">
                <Link to={to} className="btn btn-primary btn-sm min-h-10">Open</Link>
                {!isIi && (
                  <button type="button" className="btn-icon" title="Report PDF" aria-label="Report PDF" onClick={() => onReport(session)}>
                    <FileText className="h-4 w-4" aria-hidden />
                  </button>
                )}
                <button type="button" className="btn-icon" title="Duplicate" aria-label="Duplicate" onClick={() => onDuplicate(session)}>
                  <Copy className="h-4 w-4" aria-hidden />
                </button>
                <button type="button" className="btn-icon" title="Edit name or date" aria-label="Edit" onClick={() => onEdit(session)}>
                  <Pencil className="h-4 w-4" aria-hidden />
                </button>
                {!completed && onComplete && (
                  <button type="button" className="btn btn-success btn-sm min-h-10" onClick={() => onComplete(session)}>
                    Complete
                  </button>
                )}
              </div>
            </div>
          </li>
        );
      })}
    </ol>
  );
}
