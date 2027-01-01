const test = require('node:test');
const assert = require('node:assert/strict');
const { createGuard, parseRetryAfter, backoffMs, BASE_MS, MAX_BACKOFF_MS, MIN_INTERVAL_MS } = require('./usage-guard.cjs');
const { fetchUsage } = require('./fetch.cjs');

const GOOD = {
  ok: true,
  error: null,
  plan: 'Team',
  identity: 'support@example.com',
  windows: [{ label: '5-hour', used: 40 }],
  fetchedAt: '2026-11-30T01:00:00.000Z',
};
const LIMITED = { ok: false, error: 'Claude asked us to wait. Refresh again in a minute.', plan: null, identity: null, windows: [], status: 429, retryAfterMs: 0, fetchedAt: '2026-11-30T01:05:00.000Z' };

function clock(start = 1_000_000) {
  const box = { t: start };
  return { box, now: () => box.t };
}

test('Retry-After reads seconds and dates, and ignores junk', () => {
  assert.equal(parseRetryAfter('30'), 30000);
  assert.equal(parseRetryAfter(' 2 '), 2000);
  assert.equal(parseRetryAfter(null), 0);
  assert.equal(parseRetryAfter('soon'), 0);
  const now = Date.parse('2026-11-30T01:00:00Z');
  assert.equal(parseRetryAfter('Mon, 30 Nov 2026 01:02:00 GMT', now), 120000);
  assert.equal(parseRetryAfter('Mon, 30 Nov 2026 00:00:00 GMT', now), 0);
  assert.equal(parseRetryAfter('999999999'), 2 * 60 * 60 * 1000);
});

test('backoff doubles, is capped, adds jitter and never undercuts Retry-After', () => {
  assert.equal(backoffMs(1, 0, () => 0), BASE_MS);
  assert.equal(backoffMs(2, 0, () => 0), BASE_MS * 2);
  assert.equal(backoffMs(3, 0, () => 0), BASE_MS * 4);
  assert.equal(backoffMs(50, 0, () => 0), MAX_BACKOFF_MS);
  assert.ok(backoffMs(2, 0, () => 1) > backoffMs(2, 0, () => 0));
  assert.ok(backoffMs(1, 5 * 60 * 1000, () => 0) >= 5 * 60 * 1000);
});

test('a 429 keeps the last good numbers, the email and marks them stale', () => {
  const { box, now } = clock();
  const guard = createGuard({ now, random: () => 0 });
  guard.record('a', GOOD);
  box.t += 60_000;
  const shown = guard.record('a', LIMITED);
  assert.equal(shown.ok, true);
  assert.equal(shown.stale, true);
  assert.equal(shown.identity, 'support@example.com');
  assert.deepEqual(shown.windows, GOOD.windows);
  assert.equal(shown.fetchedAt, GOOD.fetchedAt);
  assert.match(shown.staleReason, /asked us to wait/);
  assert.equal(new Date(shown.retryAt).getTime(), box.t + BASE_MS);
});

test('the account is left alone until its backoff ends, then asked again', () => {
  const { box, now } = clock();
  const guard = createGuard({ now, random: () => 0 });
  guard.record('a', GOOD);
  guard.record('a', { ...LIMITED, retryAfterMs: 5 * 60 * 1000 });
  assert.equal(guard.due('a'), false);
  assert.equal(guard.waiting('a').stale, true);
  assert.equal(guard.nextRetryAt(), box.t + 5 * 60 * 1000);
  box.t += 4 * 60 * 1000;
  assert.equal(guard.due('a'), false);
  box.t += 61 * 1000;
  assert.equal(guard.due('a'), true);
});

test('repeated 429s back off further, and a good reading resets it', () => {
  const { box, now } = clock();
  const guard = createGuard({ now, random: () => 0 });
  guard.record('a', GOOD);
  guard.record('a', LIMITED);
  box.t += BASE_MS;
  guard.record('a', LIMITED);
  assert.equal(guard.nextRetryAt(), box.t + BASE_MS * 2);
  box.t += BASE_MS * 2;
  const fresh = guard.record('a', { ...GOOD, windows: [{ label: '5-hour', used: 55 }] });
  assert.equal(fresh.stale, undefined);
  assert.equal(guard.nextRetryAt(), 0);
  guard.record('a', LIMITED);
  assert.equal(guard.nextRetryAt(), box.t + BASE_MS);
});

test('accounts back off independently', () => {
  const { box, now } = clock();
  const guard = createGuard({ now, random: () => 0 });
  guard.record('a', GOOD);
  guard.record('b', GOOD);
  guard.record('a', { ...LIMITED, retryAfterMs: 5 * 60 * 1000 });
  box.t += MIN_INTERVAL_MS;
  assert.equal(guard.due('a'), false);
  assert.equal(guard.due('b'), true);
});

test('a rate-limited account with no good reading yet still says when it retries', () => {
  const { now } = clock();
  const guard = createGuard({ now, random: () => 0 });
  const shown = guard.record('a', LIMITED);
  assert.equal(shown.ok, false);
  assert.ok(shown.retryAt);
  assert.equal(guard.waiting('a').error, LIMITED.error);
});

test('a saved reading survives a restart, so the email is there at once', () => {
  const { now } = clock();
  const first = createGuard({ now, random: () => 0 });
  first.record('a', GOOD);
  const saved = JSON.parse(JSON.stringify(first.snapshotLast()));
  const second = createGuard({ now, random: () => 0, initial: saved });
  const shown = second.record('a', LIMITED);
  assert.equal(shown.identity, 'support@example.com');
  assert.equal(shown.stale, true);
});

test('a rejected login is not hidden, keeps the email, and is asked ever more rarely', () => {
  const { box, now } = clock();
  const guard = createGuard({ now, random: () => 0 });
  guard.record('a', GOOD);
  const rejected = { ...LIMITED, status: 401, error: 'That Claude login was rejected.' };
  const shown = guard.record('a', rejected);
  assert.equal(shown.ok, false);
  assert.equal(shown.loginRejected, true);
  assert.equal(shown.identity, 'support@example.com');
  const minute = 60 * 1000;
  for (const wait of [15, 30, 60, 120, 120]) {
    assert.equal(guard.nextRetryAt(), box.t + wait * minute);
    box.t += wait * minute;
    assert.equal(guard.due('a'), true);
    guard.record('a', rejected);
  }
});

test('the 429 after a rejected login still says the login was refused', () => {
  const { box, now } = clock();
  const guard = createGuard({ now, random: () => 0 });
  guard.record('a', GOOD);
  guard.record('a', { ...LIMITED, status: 401, error: 'That Claude login was rejected.' });
  box.t += 15 * 60 * 1000;
  const shown = guard.record('a', { ...LIMITED, retryAfterMs: 60 * 60 * 1000 });
  assert.equal(shown.stale, true);
  assert.equal(shown.loginRejected, true);
  box.t += 2 * 60 * 60 * 1000;
  assert.equal(guard.record('a', GOOD).loginRejected, undefined);
});

test('the same Retry-After again and again is waited out longer each time', () => {
  const hour = 60 * 60 * 1000;
  assert.equal(backoffMs(1, hour / 2, () => 0), hour / 2);
  assert.equal(backoffMs(2, hour / 2, () => 0), hour / 2);
  assert.equal(backoffMs(3, hour / 2, () => 0), hour);
  assert.equal(backoffMs(4, hour / 2, () => 0), 2 * hour);
  assert.equal(backoffMs(20, hour / 2, () => 0), 2 * hour);
});

test('the count of failures survives two restarts, also after the wait ended', () => {
  const { box, now } = clock();
  let guard = createGuard({ now, random: () => 0 });
  guard.record('a', LIMITED);
  for (let i = 0; i < 2; i += 1) {
    box.t += 10 * 60 * 1000;
    const backoff = JSON.parse(JSON.stringify(guard.snapshotBackoff()));
    guard = createGuard({ now, random: () => 0, backoff });
    assert.equal(guard.due('a'), true);
  }
  guard.record('a', LIMITED);
  assert.equal(guard.snapshotBackoff().a.failures, 2);
});

test('a timeout keeps the numbers but does not start a backoff', () => {
  const { box, now } = clock();
  const guard = createGuard({ now, random: () => 0 });
  guard.record('a', GOOD);
  const shown = guard.record('a', { ...LIMITED, status: 0, error: 'Claude took too long to answer.' });
  assert.equal(shown.stale, true);
  box.t += MIN_INTERVAL_MS;
  assert.equal(guard.due('a'), true);
});

test('a new login is tried at once, not after the old wait', () => {
  const { now } = clock();
  const guard = createGuard({ now, random: () => 0 });
  guard.record('a', { ...LIMITED, retryAfterMs: 10 * 60 * 1000 });
  assert.equal(guard.due('a'), false);
  guard.release('a');
  assert.equal(guard.due('a'), true);
  assert.deepEqual(guard.snapshotBackoff(), {});
});

// The real fetch path: a 429 from Claude carries Retry-After into the result.
async function withFetch(handler, run) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push(String(url));
    return handler(String(url));
  };
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = original;
  }
}

const claude = { id: 'c1', provider: 'claude', label: 'Claude', meta: {} };
const OAUTH = 'sk-ant-oat01-fake-token-for-tests';

test('fetchUsage reports a Claude 429 with its status and Retry-After', async () => {
  const { result } = await withFetch(() => ({
    ok: false,
    status: 429,
    headers: new Headers({ 'retry-after': '90' }),
    text: async () => JSON.stringify({ error: { type: 'rate_limit_error', message: 'Rate limited.' } }),
  }), () => fetchUsage(claude, OAUTH));
  assert.equal(result.ok, false);
  assert.equal(result.status, 429);
  assert.equal(result.retryAfterMs, 90000);
  assert.match(result.error, /asked us to wait/);
});

test('a 429 with an HTML body still carries Retry-After', async () => {
  const { result } = await withFetch(() => ({
    ok: false,
    status: 429,
    headers: new Headers({ 'retry-after': '45' }),
    text: async () => '<html>slow down</html>',
  }), () => fetchUsage(claude, OAUTH));
  assert.equal(result.status, 429);
  assert.equal(result.retryAfterMs, 45000);
});

test('a known email is reused for an hour instead of asking again', async () => {
  const usage = { five_hour: { utilization: 10, resets_at: '2026-11-30T05:00:00Z' } };
  const handler = (url) => ({
    ok: true,
    status: 200,
    headers: new Headers(),
    text: async () => JSON.stringify(url.endsWith('/profile') ? { account: { email: 'new@example.com' } } : usage),
  });
  const known = { identity: 'support@example.com', plan: 'Team', at: Date.now() - 5 * 60 * 1000 };
  const reused = await withFetch(handler, () => fetchUsage({ ...claude, meta: { knownIdentity: known } }, OAUTH));
  assert.equal(reused.result.identity, 'support@example.com');
  assert.equal(reused.calls.length, 1);
  const old = { ...known, at: Date.now() - 2 * 60 * 60 * 1000 };
  const asked = await withFetch(handler, () => fetchUsage({ ...claude, meta: { knownIdentity: old } }, OAUTH));
  assert.equal(asked.result.identity, 'new@example.com');
  assert.equal(asked.calls.length, 2);
});

test('when the profile call is the one that fails, the known email still shows', async () => {
  const usage = { five_hour: { utilization: 10, resets_at: '2026-11-30T05:00:00Z' } };
  const handler = (url) => url.endsWith('/profile')
    ? { ok: false, status: 429, headers: new Headers(), text: async () => '{}' }
    : { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify(usage) };
  const known = { identity: 'support@example.com', plan: 'Team', at: Date.now() - 2 * 60 * 60 * 1000 };
  const { result } = await withFetch(handler, () => fetchUsage({ ...claude, meta: { knownIdentity: known } }, OAUTH));
  assert.equal(result.ok, true);
  assert.equal(result.identity, 'support@example.com');
});

test('an account is asked at most once a minute, however often refresh is clicked', () => {
  const { box, now } = clock();
  const guard = createGuard({ now, random: () => 0 });
  assert.equal(guard.due('a'), true);
  guard.record('a', GOOD);
  assert.equal(guard.due('a'), false);
  assert.equal(guard.waiting('a').stale, undefined);
  assert.deepEqual(guard.waiting('a').windows, GOOD.windows);
  box.t += MIN_INTERVAL_MS - 1;
  assert.equal(guard.due('a'), false);
  box.t += 1;
  assert.equal(guard.due('a'), true);
});

test('the one-minute floor is per account', () => {
  const { now } = clock();
  const guard = createGuard({ now, random: () => 0 });
  guard.record('a', GOOD);
  assert.equal(guard.due('a'), false);
  assert.equal(guard.due('b'), true);
});

test('after a failed ask the floor still shows the failure, not nothing', () => {
  const { now } = clock();
  const guard = createGuard({ now, random: () => 0 });
  guard.record('a', GOOD);
  guard.record('a', { ...LIMITED, status: 401, error: 'That Claude login was rejected.' });
  assert.equal(guard.due('a'), false);
  const shown = guard.waiting('a');
  assert.equal(shown.ok, false);
  assert.equal(shown.identity, 'support@example.com');
});

test('a 429 wait survives a restart, so the reopened app does not ask again at once', () => {
  const { box, now } = clock();
  const first = createGuard({ now, random: () => 0 });
  first.record('a', GOOD);
  box.t += 120_000;
  first.record('a', { ...LIMITED, retryAfterMs: 10 * 60 * 1000 });
  const last = JSON.parse(JSON.stringify(first.snapshotLast()));
  const backoff = JSON.parse(JSON.stringify(first.snapshotBackoff()));
  box.t += 30_000; // the app was closed and opened again
  const second = createGuard({ now, random: () => 0, initial: last, backoff });
  assert.equal(second.due('a'), false);
  const shown = second.waiting('a');
  assert.equal(shown.stale, true);
  assert.equal(shown.identity, 'support@example.com');
  assert.match(shown.staleReason, /asked us to wait/);
  assert.equal(second.nextRetryAt(), first.nextRetryAt());
  box.t += 10 * 60 * 1000;
  assert.equal(second.due('a'), true);
});

test('a saved wait with no good reading yet still holds the account back and says so', () => {
  const { box, now } = clock();
  const first = createGuard({ now, random: () => 0 });
  first.record('a', { ...LIMITED, retryAfterMs: 5 * 60 * 1000 });
  const backoff = JSON.parse(JSON.stringify(first.snapshotBackoff()));
  box.t += 10_000;
  const second = createGuard({ now, random: () => 0, backoff });
  assert.equal(second.due('a'), false);
  const shown = second.waiting('a');
  assert.equal(shown.ok, false);
  assert.match(shown.error, /asked us to wait/);
  assert.ok(shown.retryAt);
});

test('a day-old count, or junk in the saved file, is ignored', () => {
  const { box, now } = clock();
  const first = createGuard({ now, random: () => 0 });
  first.record('a', { ...LIMITED, retryAfterMs: 60_000 });
  const backoff = JSON.parse(JSON.stringify(first.snapshotBackoff()));
  box.t += 25 * 60 * 60 * 1000;
  const second = createGuard({ now, random: () => 0, backoff: { ...backoff, b: null, c: { nextAt: 'soon' }, d: 5 } });
  assert.equal(second.due('a'), true);
  assert.equal(second.due('c'), true);
  assert.deepEqual(second.snapshotBackoff(), {});
});

test('a good reading clears the saved wait', () => {
  const { box, now } = clock();
  const guard = createGuard({ now, random: () => 0 });
  guard.record('a', { ...LIMITED, retryAfterMs: 5 * 60 * 1000 });
  assert.ok(guard.snapshotBackoff().a);
  box.t += 6 * 60 * 1000;
  guard.record('a', GOOD);
  assert.deepEqual(guard.snapshotBackoff(), {});
});
