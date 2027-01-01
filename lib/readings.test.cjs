const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadReadings, withReading, resetPassed, defaultFile } = require('./readings.cjs');
const { trayDisplay } = require('./tray.cjs');

const NOW = Date.parse('2027-01-01T17:00:00Z');
const ago = (minutes) => new Date(NOW - minutes * 60 * 1000).toISOString();
const ahead = (minutes) => new Date(NOW + minutes * 60 * 1000).toISOString();

const window = (key, label, usedPercent, resetsAt = ahead(60)) => ({ key, label, usedPercent, unit: 'percent', resetsAt });
const STALE = {
  ok: true,
  stale: true,
  identity: 'you@example.com',
  plan: 'Team',
  fetchedAt: ago(540),
  retryAt: ahead(30),
  windows: [window('five_hour', '5 hours', 30), window('seven_day', 'Week', 57)],
};
const reading = (minutes, over = {}) => ({
  provider: 'claude',
  account: 'You@Example.com',
  readAt: ago(minutes),
  windows: [{ key: 'five_hour', usedPercent: 23, resetsAt: ahead(90) }, { key: 'seven_day', usedPercent: 74, resetsAt: ahead(900) }],
  ...over,
});
const apply = (snapshot, readings, identity) => withReading(snapshot, { provider: 'claude', identity, readings, now: NOW });

test('the newer reading wins and carries its own time', () => {
  const shown = apply(STALE, [reading(5)]);
  assert.deepEqual(shown.windows.map((w) => [w.label, w.usedPercent]), [['5 hours', 23], ['Week', 74]]);
  assert.equal(shown.fetchedAt, ago(5));
  assert.equal(shown.stale, true);
  assert.equal(shown.retryAt, STALE.retryAt);
});

test('an older reading, another account, or a time in the future changes nothing', () => {
  assert.equal(apply(STALE, [reading(600)]), STALE);
  assert.equal(apply(STALE, [reading(5, { account: 'other@example.com' })]), STALE);
  assert.equal(apply(STALE, [reading(-30)]), STALE);
  assert.equal(apply(STALE, []), STALE);
});

test('a fresh answer from the app itself is left alone', () => {
  const fresh = { ...STALE, stale: undefined, fetchedAt: ago(1) };
  assert.equal(apply(fresh, [reading(0)]), fresh);
});

test('a window the other source does not name is dropped once it is much older', () => {
  const own = { ...STALE, windows: [...STALE.windows, window('weekly_scoped:Fable', 'Fable', 10)] };
  assert.equal(apply(own, [reading(5)]).windows.length, 2);
  assert.equal(apply({ ...own, fetchedAt: ago(20) }, [reading(5)]).windows.length, 3);
});

test('a refused login with a recent reading still shows numbers, and says so', () => {
  const refused = { ok: false, status: 401, loginRejected: true, error: 'rejected', identity: null, windows: [], fetchedAt: ago(0) };
  const shown = apply(refused, [reading(5)], 'you@example.com');
  assert.equal(shown.ok, true);
  assert.equal(shown.loginRejected, true);
  assert.equal(shown.windows.length, 2);
  assert.equal(apply(refused, [reading(90)], 'you@example.com'), refused);
  assert.equal(apply(refused, [reading(5)], null), refused);
});

test('with no file, or a broken one, there are no readings', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'um-readings-'));
  try {
    const file = path.join(dir, 'readings.json');
    assert.deepEqual(loadReadings(file), []);
    fs.writeFileSync(file, 'not json');
    assert.deepEqual(loadReadings(file), []);
    fs.writeFileSync(file, JSON.stringify({ readings: [reading(5)] }));
    assert.equal(loadReadings(file).length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(defaultFile({ USAGE_MONITOR_READINGS: '/x' }), '/x');
  assert.match(defaultFile({}, '/home/me'), /usage-monitor[/\\]readings\.json$/);
});

test('a window past its reset gives no percentage in the menu bar', () => {
  assert.equal(resetPassed(window('five_hour', '5 hours', 30, ago(1)), ago(60), NOW), true);
  assert.equal(resetPassed(window('five_hour', '5 hours', 30), ago(60), NOW), false);
  assert.equal(resetPassed({ resetsInMs: 60_000 }, ago(5), NOW), true);
  assert.equal(resetPassed({}, ago(5), NOW), false);
  const display = trayDisplay({
    accounts: [{ id: 'a', provider: 'claude', isDefault: true }],
    snapshots: { a: { ...STALE, windows: [window('five_hour', '5 hours', 30, new Date(Date.now() - 1000).toISOString()), window('seven_day', 'Week', 57, '2999-01-01T00:00:00Z')] } },
  });
  assert.equal(display.percentText, '');
  assert.match(display.tooltip, /5 hours · resets now/);
});
