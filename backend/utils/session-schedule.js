/**
 * Scheduled PM sessions stay out of active work until they are close.
 * A session with status 'scheduled' opens (becomes 'active') this many days
 * before its scheduled_date, or immediately when someone taps Make active.
 */
const SCHEDULE_LEAD_DAYS = 7;

function pad(n) {
  return String(n).padStart(2, '0');
}

/** Local calendar date as YYYY-MM-DD. Field tablets work in local time. */
function localDateString(date = new Date()) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Accepts YYYY-MM-DD or an ISO timestamp. Returns YYYY-MM-DD or null. */
function normalizeScheduledDate(value) {
  if (value == null) return null;
  const text = String(value).trim();
  if (!text) return null;
  const match = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return null;
  const [, y, m, d] = match;
  const probe = new Date(Number(y), Number(m) - 1, Number(d));
  if (probe.getFullYear() !== Number(y) || probe.getMonth() !== Number(m) - 1 || probe.getDate() !== Number(d)) {
    return null;
  }
  return `${y}-${m}-${d}`;
}

function daysBetween(fromDate, toDate) {
  const [fy, fm, fd] = fromDate.split('-').map(Number);
  const [ty, tm, td] = toDate.split('-').map(Number);
  const from = Date.UTC(fy, fm - 1, fd);
  const to = Date.UTC(ty, tm - 1, td);
  return Math.round((to - from) / 86400000);
}

/** Days until the PM date (negative when the date has passed). */
function daysUntil(scheduledDate, today = localDateString()) {
  const date = normalizeScheduledDate(scheduledDate);
  if (!date) return null;
  return daysBetween(today, date);
}

/** Date the session opens for work, YYYY-MM-DD. */
function opensOn(scheduledDate) {
  const date = normalizeScheduledDate(scheduledDate);
  if (!date) return null;
  const [y, m, d] = date.split('-').map(Number);
  return localDateString(new Date(y, m - 1, d - SCHEDULE_LEAD_DAYS));
}

/** True when a scheduled session should still wait. */
function stillWaiting(scheduledDate, today = localDateString()) {
  const days = daysUntil(scheduledDate, today);
  return days != null && days > SCHEDULE_LEAD_DAYS;
}

/** Status a new or edited open session should get for this date. */
function statusForScheduledDate(scheduledDate, today = localDateString()) {
  return stillWaiting(scheduledDate, today) ? 'scheduled' : 'active';
}

/**
 * Open every scheduled session whose date is within the lead window (or has no date).
 * Returns the number of sessions opened.
 */
async function activateDueScheduledSessions(db, today = localDateString()) {
  const rows = await db.prepare(`
    SELECT rowid AS _rowid, scheduled_date FROM sessions
    WHERE status = 'scheduled' AND COALESCE(deleted, 0) = 0
  `).all([]);
  let opened = 0;
  for (const row of rows) {
    if (stillWaiting(row.scheduled_date, today)) continue;
    const result = await db.prepare(`
      UPDATE sessions SET status = 'active', synced = 0, updated_at = CURRENT_TIMESTAMP
      WHERE rowid = ? AND status = 'scheduled'
    `).run([row._rowid]);
    if (result && result.changes) opened += 1;
  }
  return opened;
}

async function getSessionStatus(db, sessionId) {
  const row = await db.prepare('SELECT status FROM sessions WHERE id = ?').get([sessionId]);
  return row ? row.status || 'active' : null;
}

/** Message for a write attempt on a session that is not open, or null when it is open. */
function lockedSessionMessage(status) {
  if (status === 'completed') return 'This PM session is completed and cannot be modified.';
  if (status === 'scheduled') return 'This PM session is scheduled. Tap Make active to start work on it.';
  return null;
}

module.exports = {
  SCHEDULE_LEAD_DAYS,
  localDateString,
  normalizeScheduledDate,
  daysUntil,
  opensOn,
  stillWaiting,
  statusForScheduledDate,
  activateDueScheduledSessions,
  getSessionStatus,
  lockedSessionMessage,
};
