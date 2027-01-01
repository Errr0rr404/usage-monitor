// A second source of readings, and the rule for windows that have already reset.
//
// Other tools on the same computer can read an account's limits in their own
// way. When one of them writes what it saw to the file below, the board shows
// whichever reading is newer. The file holds numbers, times and the account's
// email; never a login. With no file, nothing changes.
//
//   { "readings": [ { "provider": "claude", "account": "you@example.com",
//     "readAt": "<ISO time>", "windows": [ { "key": "five_hour",
//     "usedPercent": 23, "resetsAt": "<ISO time>" } ] } ] }

const fs = require('fs');
const os = require('os');
const path = require('path');
const { gateShortWindows } = require('./weekly-gate.cjs');

const LABELS = { five_hour: '5 hours', seven_day: 'Week', 'weekly_scoped:Fable': 'Fable' };
// With no numbers of our own, a reading older than this is not worth showing.
const ALONE_MAX_AGE_MS = 30 * 60 * 1000;
// A window the other source does not name is kept only while it is this close
// in age to that source's reading.
const KEEP_OWN_MS = 30 * 60 * 1000;

function defaultFile(env = process.env, home = os.homedir()) {
  return env.USAGE_MONITOR_READINGS || path.join(home, '.config', 'usage-monitor', 'readings.json');
}

function loadReadings(file = defaultFile()) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(parsed?.readings) ? parsed.readings : [];
  } catch {
    return [];
  }
}

function usable(window) {
  return Boolean(window && LABELS[window.key] && Number.isFinite(window.usedPercent) && window.usedPercent >= 0);
}

function findReading(readings, provider, identity, now) {
  const who = String(identity || '').toLowerCase();
  if (!who) return null;
  let best = null;
  for (const reading of readings || []) {
    if (reading?.provider !== provider || String(reading.account || '').toLowerCase() !== who) continue;
    const at = Date.parse(reading.readAt);
    // A time in the future is a wrong clock, not a fresher reading.
    if (!Number.isFinite(at) || at > now + 60 * 1000) continue;
    if (!Array.isArray(reading.windows) || !reading.windows.some(usable)) continue;
    if (!best || at > Date.parse(best.readAt)) best = reading;
  }
  return best;
}

// Returns the snapshot to show: the one given, or the other source's numbers
// when those are newer.
function withReading(snapshot, { provider, identity = null, readings, now = Date.now() }) {
  if (!snapshot || (snapshot.ok && !snapshot.stale)) return snapshot;
  const who = snapshot.identity || identity;
  const reading = findReading(readings, provider, who, now);
  if (!reading) return snapshot;
  const at = Date.parse(reading.readAt);
  const ownAt = snapshot.ok ? Date.parse(snapshot.fetchedAt) : NaN;
  if (Number.isFinite(ownAt) ? at <= ownAt : now - at > ALONE_MAX_AGE_MS) return snapshot;

  const own = snapshot.ok && Array.isArray(snapshot.windows) ? snapshot.windows : [];
  const keepOwn = Number.isFinite(ownAt) && at - ownAt <= KEEP_OWN_MS;
  const theirs = new Map(reading.windows.filter(usable).map((window) => [window.key, window]));
  const merged = [];
  for (const window of own) {
    const newer = theirs.get(window.key);
    const { paused: _p, pausedBy: _b, ...clean } = window;
    if (newer) merged.push({ ...clean, usedPercent: newer.usedPercent, resetsAt: newer.resetsAt || null, resetsInMs: null });
    else if (keepOwn) merged.push(window);
    theirs.delete(window.key);
  }
  for (const [key, window] of theirs) {
    merged.push({ key, label: LABELS[key], usedPercent: window.usedPercent, used: null, limit: null, unit: 'percent', resetsAt: window.resetsAt || null, resetsInMs: null });
  }
  return {
    ...snapshot,
    ok: true,
    stale: true,
    error: null,
    identity: who,
    plan: snapshot.plan || null,
    windows: gateShortWindows(merged),
    fetchedAt: new Date(at).toISOString(),
  };
}

// True once a window's reset time is behind us: its percentage belongs to a
// period that is over.
function resetPassed(window, fetchedAt, now = Date.now()) {
  if (!window) return false;
  let deadline = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
  if (!Number.isFinite(deadline) && window.resetsInMs != null) {
    deadline = Date.parse(fetchedAt) + Number(window.resetsInMs);
  }
  return Number.isFinite(deadline) && deadline <= now;
}

module.exports = { loadReadings, withReading, findReading, resetPassed, defaultFile };
