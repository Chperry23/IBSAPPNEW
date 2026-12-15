import { useState } from 'react';
import { Link } from 'react-router-dom';
import { CalendarClock, Play } from 'lucide-react';
import {
  formatScheduledDate,
  scheduleCountdown,
  sortByScheduledDate,
} from '../utils/sessionSchedule';

/**
 * Scheduled PMs that are not open for work yet. They open on their own a week
 * before the date; Make active opens one now.
 */
export default function UpcomingSessions({
  sessions,
  onMakeActive,
  showCustomer = false,
  title = 'Upcoming PMs',
  limit = null,
  className = '',
}) {
  const [busyId, setBusyId] = useState(null);
  const sorted = [...(sessions || [])].sort(sortByScheduledDate);
  const shown = limit ? sorted.slice(0, limit) : sorted;
  if (!shown.length) return null;

  const makeActive = async (session) => {
    if (!onMakeActive || busyId) return;
    setBusyId(session.id);
    try {
      await onMakeActive(session);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className={`section-card ${className}`}>
      <div className="section-card-header">
        <h2 className="section-card-title flex items-center gap-2.5">
          <CalendarClock className="h-[18px] w-[18px] text-amber-300" aria-hidden />
          {title}
          <span className="badge badge-yellow">{sorted.length}</span>
        </h2>
        <p className="hidden text-xs text-gray-400 sm:block">Each one opens for work a week before its date.</p>
      </div>
      <ul className="border-t border-[var(--border-subtle)]">
        {shown.map((session) => (
          <li key={session.id} className="list-row flex-wrap">
            <div className="w-[7.5rem] shrink-0 rounded-lg bg-amber-500/10 px-2 py-1.5 text-center">
              <div className="text-sm font-semibold text-amber-200">
                {formatScheduledDate(session.scheduled_date) || 'No date'}
              </div>
              <div className="text-[11px] text-amber-100/70">{scheduleCountdown(session.scheduled_date)}</div>
            </div>
            <div className="min-w-0 flex-1">
              <Link
                to={`/session/${session.id}`}
                className="block truncate font-medium text-gray-100 hover:text-blue-300"
              >
                {session.session_name}
              </Link>
              {showCustomer && session.customer_name && (
                <Link
                  to={`/customer/${session.customer_id}`}
                  className="block truncate text-sm text-blue-400 hover:text-blue-300"
                >
                  {session.customer_alias || session.customer_name}
                </Link>
              )}
            </div>
            {onMakeActive && (
              <button
                type="button"
                className="btn btn-secondary min-h-11"
                disabled={busyId === session.id}
                onClick={() => makeActive(session)}
              >
                <Play className="h-4 w-4" aria-hidden />
                {busyId === session.id ? 'Opening…' : 'Make active'}
              </button>
            )}
          </li>
        ))}
      </ul>
      {limit && sorted.length > limit && (
        <div className="border-t border-[var(--border-subtle)] px-4 py-2.5 text-right">
          <Link to="/sessions?status=scheduled" className="text-sm text-blue-400 hover:text-blue-300">
            See all {sorted.length} scheduled PMs
          </Link>
        </div>
      )}
    </div>
  );
}
