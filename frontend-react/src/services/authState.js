// Tiny module-level flag so non-React code (route blockers) knows that the
// login expired and a redirect to the login page is in progress.
let sessionExpired = false;

export function markSessionExpired(value = true) {
  sessionExpired = value;
}

export function isSessionExpired() {
  return sessionExpired;
}
