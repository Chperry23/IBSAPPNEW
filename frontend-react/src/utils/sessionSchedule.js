/** Scheduled PMs open for work this many days before their date (matches backend/utils/session-schedule.js). */
export const SCHEDULE_LEAD_DAYS = 7;

function pad(n) {
  return String(n).padStart(2, '0');
}

/** Today's local date as YYYY-MM-DD (not UTC, so evening work does not jump to tomorrow). */
export function localDateString(date = new Date()) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function toUtcDay(ymd) {
  const match = String(ymd || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return null;
  return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
}

/** Whole days from today until the date; negative once it has passed. */
export function daysUntil(scheduledDate, today = localDateString()) {
  const target = toUtcDay(scheduledDate);
  const now = toUtcDay(today);
  if (target == null || now == null) return null;
  return Math.round((target - now) / 86400000);
}

/** A date more than a week out creates a scheduled (not yet active) session. */
export function willBeScheduled(dateInput, today = localDateString()) {
  const days = daysUntil(dateInput, today);
  return days != null && days > SCHEDULE_LEAD_DAYS;
}

export function formatScheduledDate(scheduledDate) {
  const ms = toUtcDay(scheduledDate);
  if (ms == null) return '';
  return new Date(ms).toLocaleDateString(undefined, {
    timeZone: 'UTC',
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

/** Short status line for a scheduled session, e.g. "Opens in 12 days". */
export function scheduleCountdown(scheduledDate, today = localDateString()) {
  const days = daysUntil(scheduledDate, today);
  if (days == null) return 'No date set';
  const opensIn = days - SCHEDULE_LEAD_DAYS;
  if (opensIn <= 0) return 'Opens today';
  if (opensIn === 1) return 'Opens tomorrow';
  return `Opens in ${opensIn} days`;
}

export function sortByScheduledDate(a, b) {
  return String(a.scheduled_date || '9999').localeCompare(String(b.scheduled_date || '9999'));
}
