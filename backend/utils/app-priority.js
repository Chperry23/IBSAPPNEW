/**
 * Windows process priority for the tablet server.
 * High is the class field techs set by hand (WMIC 128). Realtime is avoided.
 * Node maps PRIORITY_HIGH (-14) to HIGH_PRIORITY_CLASS.
 */

const os = require('os');

function highPriorityValue() {
  const value = os.constants?.priority?.PRIORITY_HIGH;
  return Number.isFinite(value) ? value : -14;
}

function raiseProcessPriority(pid = process.pid) {
  if (process.platform !== 'win32') return { ok: false, reason: 'not-windows' };
  const priority = highPriorityValue();
  try {
    os.setPriority(pid, priority);
    return { ok: true, priority, reported: os.getPriority(pid) };
  } catch (err) {
    return { ok: false, reason: err && err.message ? err.message : String(err) };
  }
}

module.exports = { highPriorityValue, raiseProcessPriority };
