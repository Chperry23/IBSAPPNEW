/** Dispatch is still active on the local tracker (not closed out). */
export const DISPATCH_OPEN_STATUSES = new Set([
  'draft',
  'queued',
  'submitted',
  'issued',
  'shipped',
  'received',
]);

export const DISPATCH_TERMINAL_STATUSES = new Set(['completed', 'installed', 'denied']);

export function isDispatchOpen(status) {
  return DISPATCH_OPEN_STATUSES.has(status);
}

export function canMarkDispatchComplete(status) {
  return status && !DISPATCH_TERMINAL_STATUSES.has(status);
}
