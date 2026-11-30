const test = require('node:test');
const assert = require('node:assert/strict');
const { createGuard, parseRetryAfter, backoffMs, BASE_MS, MAX_BACKOFF_MS } = require('./usage-guard.cjs');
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
  assert.equal(guard.due('a'), true);
  assert.equal(guard.nextRetryAt(), 0);
  guard.record('a', LIMITED);
  assert.equal(guard.nextRetryAt(), box.t + BASE_MS);
});

test('accounts back off independently', () => {
  const { now } = clock();
  const guard = createGuard({ now, random: () => 0 });
  guard.record('a', GOOD);
  guard.record('b', GOOD);
  guard.record('a', LIMITED);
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

test('a rejected login is not hidden, but keeps the email and is not held back', () => {
  const { now } = clock();
  const guard = createGuard({ now, random: () => 0 });
  guard.record('a', GOOD);
  const shown = guard.record('a', { ...LIMITED, status: 401, error: 'That Claude login was rejected.' });
  assert.equal(shown.ok, false);
  assert.equal(shown.identity, 'support@example.com');
  assert.equal(guard.due('a'), true);
});

test('a timeout keeps the numbers but does not start a backoff', () => {
  const { now } = clock();
  const guard = createGuard({ now, random: () => 0 });
  guard.record('a', GOOD);
  const shown = guard.record('a', { ...LIMITED, status: 0, error: 'Claude took too long to answer.' });
  assert.equal(shown.stale, true);
  assert.equal(guard.due('a'), true);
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
