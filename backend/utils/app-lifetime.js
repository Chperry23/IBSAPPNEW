/**
 * Tablet process lifetime.
 * Closing the Cabinet PM window must stop the server so port 3000 and the
 * SQLite file are released. Logout only ends the signed-in session.
 */

const HANDOFF_MS = 2000;

function isLoopbackRequest(req) {
  const addr = String(req?.socket?.remoteAddress || req?.ip || '');
  return addr === '::1' || addr === '127.0.0.1' || addr.endsWith('127.0.0.1');
}

/**
 * Chrome/Edge sometimes exit the process we spawned and hand the window to
 * another process. That happens in the first couple of seconds, before anyone
 * can close the window. A later exit means the window was closed.
 */
function browserExitShouldStop({ livedMs, sawHeartbeat, handoffMs = HANDOFF_MS }) {
  if (sawHeartbeat) return true;
  if (livedMs < handoffMs) return false;
  return true;
}

/** A missed heartbeat means the window was closed only when that window is gone. */
function shouldQuitWhenHeartbeatStops(windowStillOpen) {
  return windowStillOpen === false;
}

function createHeartbeatWatch({
  onQuiet,
  missMs = 20000,
  confirmMs = 5000,
  checkMs = 2000,
} = {}) {
  let lastBeat = 0;
  let armed = false;
  let confirmTimer = null;
  let stopped = false;

  function note() {
    lastBeat = Date.now();
    armed = true;
    if (confirmTimer) {
      clearTimeout(confirmTimer);
      confirmTimer = null;
    }
  }

  const timer = setInterval(() => {
    if (stopped || !armed || confirmTimer) return;
    if (Date.now() - lastBeat < missMs) return;
    confirmTimer = setTimeout(() => {
      confirmTimer = null;
      if (stopped) return;
      if (Date.now() - lastBeat >= missMs) onQuiet();
    }, confirmMs);
  }, checkMs);
  if (typeof timer.unref === 'function') timer.unref();

  return {
    note,
    sawHeartbeat() {
      return armed;
    },
    stop() {
      stopped = true;
      clearInterval(timer);
      if (confirmTimer) clearTimeout(confirmTimer);
      confirmTimer = null;
    },
  };
}

function closeDatabase(db) {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    if (!db || typeof db.run !== 'function' || typeof db.close !== 'function') {
      done();
      return;
    }
    const finish = () => {
      try {
        db.close(() => done());
      } catch (_) {
        done();
      }
    };
    try {
      db.run('PRAGMA wal_checkpoint(TRUNCATE)', () => finish());
    } catch (_) {
      finish();
    }
    setTimeout(done, 3000);
  });
}

async function shutdownServer({ server, db, reason, log = console.log }) {
  log(`Cabinet PM stopping (${reason})`);
  if (server) {
    if (typeof server.closeAllConnections === 'function') {
      try { server.closeAllConnections(); } catch (_) {}
    }
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      try {
        server.close(() => done());
      } catch (_) {
        done();
      }
      setTimeout(done, 2000);
    });
  }
  await closeDatabase(db);
}

module.exports = {
  HANDOFF_MS,
  isLoopbackRequest,
  browserExitShouldStop,
  shouldQuitWhenHeartbeatStops,
  createHeartbeatWatch,
  closeDatabase,
  shutdownServer,
};
