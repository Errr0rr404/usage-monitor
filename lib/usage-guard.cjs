// Keeps each account's last good reading and spaces out retries after the
// service says to slow down (HTTP 429, or a 5xx).
//
// A rate-limited account used to lose everything: its email, plan and rings
// were replaced by the error text, and the next refresh asked again at once.
// Now the board keeps showing the last good numbers, marked stale, and the
// account is left alone until its backoff has passed.

const BASE_MS = 60 * 1000;
// However many windows, refresh clicks or timers ask, one account is asked at
// most once in this long. In between, the last answer is shown again.
const MIN_INTERVAL_MS = 60 * 1000;
const MAX_BACKOFF_MS = 30 * 60 * 1000;
// A server may ask for longer than our cap. Honour it up to this.
const MAX_RETRY_AFTER_MS = 2 * 60 * 60 * 1000;
const JITTER = 0.25;
// A refused login is not a passing fault: asking with it again and again only
// gets the account rate limited, so these waits are long from the first one.
const AUTH_BASE_MS = 15 * 60 * 1000;
// A count of failures older than this says nothing about now.
const FORGET_MS = 24 * 60 * 60 * 1000;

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
  // A service that keeps saying the same wait is given a longer one from the
  // third time on, up to the cap.
  const asked = retryAfterMs ? Math.max(retryAfterMs, Math.min(retryAfterMs * 2 ** Math.max(0, Math.min(steps, 10) - 1), MAX_RETRY_AFTER_MS)) : 0;
  const wait = Math.max(exponential, asked);
  return Math.round(wait * (1 + JITTER * random()));
}

function isAuthStatus(status) {
  return status === 401 || status === 403;
}

function authBackoffMs(failures) {
  return Math.min(AUTH_BASE_MS * 2 ** Math.min(Math.max(1, failures) - 1, 10), MAX_RETRY_AFTER_MS);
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

function createGuard({ now = Date.now, random = Math.random, initial = {}, backoff = {}, minIntervalMs = MIN_INTERVAL_MS } = {}) {
  const entries = new Map();

  function entry(id) {
    if (!entries.has(id)) entries.set(id, { last: null, failures: 0, nextAt: 0, askedAt: 0, rejected: false });
    return entries.get(id);
  }

  for (const [id, last] of Object.entries(initial || {})) {
    if (last && typeof last === 'object') entry(id).last = last;
  }
  // The wait and the count of failures survive a restart: reopening the app
  // must neither ask an account that was just told to wait nor start again
  // from the shortest wait.
  for (const [id, saved] of Object.entries(backoff || {})) {
    if (!saved || typeof saved !== 'object') continue;
    const nextAt = Number(saved.nextAt);
    if (!Number.isFinite(nextAt) || nextAt <= now() - FORGET_MS) continue;
    const state = entry(id);
    // A past time is kept as it is, so the count is saved again next time.
    state.nextAt = nextAt;
    state.failures = Math.max(1, Math.floor(Number(saved.failures) || 1));
    state.lastError = typeof saved.error === 'string' ? saved.error : null;
    state.rejected = saved.rejected === true;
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
    // False while the account is backing off, or was asked less than a minute ago.
    due(id) {
      const state = entry(id);
      const at = now();
      return at >= state.nextAt && at - state.askedAt >= minIntervalMs;
    },
    // What to show for an account we are not asking right now.
    waiting(id) {
      const state = entry(id);
      if (state.lastFail) return state.lastFail;
      if (!state.last) {
        if (state.nextAt <= now()) return null;
        // Told to wait before the restart and nothing good to show yet.
        return {
          ok: false,
          error: state.lastError || 'The service asked us to wait.',
          status: state.rejected ? 401 : 429,
          loginRejected: state.rejected,
          windows: [],
          plan: null,
          identity: null,
          retryAt: new Date(state.nextAt).toISOString(),
          fetchedAt: new Date(now()).toISOString(),
        };
      }
      if (!state.lastError && !state.nextAt) return state.last;
      return { ...stale(state.last, { error: state.lastError }, state.nextAt > now() ? state.nextAt : 0), loginRejected: state.rejected };
    },
    // Takes a fresh result and returns the one to show and keep.
    record(id, snapshot) {
      const state = entry(id);
      state.askedAt = now();
      if (snapshot.ok) {
        const { stale: _s, staleReason: _r, retryAt: _t, ...clean } = snapshot;
        state.last = clean;
        state.failures = 0;
        state.nextAt = 0;
        state.lastError = null;
        state.lastFail = null;
        state.rejected = false;
        return snapshot;
      }
      state.lastError = snapshot.error;
      if (isBackoffStatus(snapshot.status)) {
        state.failures += 1;
        state.nextAt = now() + backoffMs(state.failures, snapshot.retryAfterMs, random);
      } else if (isAuthStatus(snapshot.status)) {
        state.rejected = true;
        state.failures += 1;
        state.nextAt = now() + authBackoffMs(state.failures);
      } else {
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
      if (state.rejected) shown = { ...shown, loginRejected: true };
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
    // The accounts still waiting out a 429, safe to save: no logins in them.
    snapshotBackoff() {
      const out = {};
      for (const [id, state] of entries) {
        if (state.failures > 0) out[id] = { nextAt: state.nextAt, failures: state.failures, error: state.lastError || null, rejected: state.rejected };
      }
      return out;
    },
    // A new login for the account: ask again at once, whatever the old one was told.
    release(id) {
      const state = entry(id);
      state.nextAt = 0;
      state.askedAt = 0;
      state.failures = 0;
      state.rejected = false;
      state.lastFail = null;
    },
    forget(id) {
      entries.delete(id);
    },
  };
}

module.exports = { createGuard, parseRetryAfter, backoffMs, isBackoffStatus, BASE_MS, MAX_BACKOFF_MS, MIN_INTERVAL_MS };
