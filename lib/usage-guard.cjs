// Keeps each account's last good reading and spaces out retries after the
// service says to slow down (HTTP 429, or a 5xx).
//
// A rate-limited account used to lose everything: its email, plan and rings
// were replaced by the error text, and the next refresh asked again at once.
// Now the board keeps showing the last good numbers, marked stale, and the
// account is left alone until its backoff has passed.

const BASE_MS = 60 * 1000;
const MAX_BACKOFF_MS = 30 * 60 * 1000;
// A server may ask for longer than our cap. Honour it up to this.
const MAX_RETRY_AFTER_MS = 2 * 60 * 60 * 1000;
const JITTER = 0.25;

// Retry-After is either a number of seconds or an HTTP date.
function parseRetryAfter(value, now = Date.now()) {
  if (value == null) return 0;
  const text = String(value).trim();
  if (!text) return 0;
  if (/^\d+(\.\d+)?$/.test(text)) return Math.min(Math.round(Number(text) * 1000), MAX_RETRY_AFTER_MS);
  const when = Date.parse(text);
  if (!Number.isFinite(when)) return 0;
  return Math.min(Math.max(0, when - now), MAX_RETRY_AFTER_MS);
}

// Exponential backoff with jitter. `failures` counts this one (1 = first).
// The jitter only ever adds, so a Retry-After is never undercut.
function backoffMs(failures, retryAfterMs = 0, random = Math.random) {
  const steps = Math.max(1, failures) - 1;
  const exponential = Math.min(BASE_MS * 2 ** Math.min(steps, 10), MAX_BACKOFF_MS);
  const wait = Math.max(exponential, retryAfterMs || 0);
  return Math.round(wait * (1 + JITTER * random()));
}

function isBackoffStatus(status) {
  return status === 429 || (status >= 500 && status <= 599);
}

// A failure that says nothing about the login: a timeout, no network, a busy
// server. The last good numbers are still the best answer.
function isTransient(snapshot) {
  const status = snapshot.status || 0;
  return status !== 401 && status !== 403 && status !== 404 && status !== 400;
}

function createGuard({ now = Date.now, random = Math.random, initial = {} } = {}) {
  const entries = new Map();

  function entry(id) {
    if (!entries.has(id)) entries.set(id, { last: null, failures: 0, nextAt: 0 });
    return entries.get(id);
  }

  for (const [id, last] of Object.entries(initial || {})) {
    if (last && typeof last === 'object') entry(id).last = last;
  }

  function stale(last, snapshot, nextAt) {
    return {
      ...last,
      ok: true,
      error: null,
      stale: true,
      staleReason: snapshot.error || null,
      retryAt: nextAt ? new Date(nextAt).toISOString() : null,
    };
  }

  return {
    // False while the account is backing off.
    due(id) {
      return now() >= entry(id).nextAt;
    },
    // What to show for an account we are not asking right now.
    waiting(id) {
      const state = entry(id);
      if (!state.last) return state.lastFail || null;
      return stale(state.last, { error: state.lastError }, state.nextAt);
    },
    // Takes a fresh result and returns the one to show and keep.
    record(id, snapshot) {
      const state = entry(id);
      if (snapshot.ok) {
        const { stale: _s, staleReason: _r, retryAt: _t, ...clean } = snapshot;
        state.last = clean;
        state.failures = 0;
        state.nextAt = 0;
        state.lastError = null;
        state.lastFail = null;
        return snapshot;
      }
      state.lastError = snapshot.error;
      if (isBackoffStatus(snapshot.status)) {
        state.failures += 1;
        state.nextAt = now() + backoffMs(state.failures, snapshot.retryAfterMs, random);
      } else {
        // An expired login is not fixed by waiting, so don't hold the account back.
        state.failures = 0;
        state.nextAt = 0;
      }
      const last = state.last;
      let shown;
      if (!last) {
        shown = state.nextAt ? { ...snapshot, retryAt: new Date(state.nextAt).toISOString() } : snapshot;
      } else if (isTransient(snapshot)) {
        shown = stale(last, snapshot, state.nextAt);
      } else {
        // Keep who it is, so the row is not blank.
        shown = { ...snapshot, identity: last.identity || null, plan: last.plan || null };
      }
      state.lastFail = shown.ok ? null : shown;
      return shown;
    },
    // The soonest moment any account is due again, or 0.
    nextRetryAt() {
      let soonest = 0;
      for (const state of entries.values()) {
        if (state.nextAt > now() && (!soonest || state.nextAt < soonest)) soonest = state.nextAt;
      }
      return soonest;
    },
    // The last good readings, safe to save: no logins in them.
    snapshotLast() {
      const out = {};
      for (const [id, state] of entries) if (state.last) out[id] = state.last;
      return out;
    },
    forget(id) {
      entries.delete(id);
    },
  };
}

module.exports = { createGuard, parseRetryAfter, backoffMs, isBackoffStatus, BASE_MS, MAX_BACKOFF_MS };
