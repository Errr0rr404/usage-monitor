const test = require('node:test');
const assert = require('node:assert/strict');
const { gateShortWindows } = require('./weekly-gate.cjs');
const { collectResets, describeResets } = require('./reset-alarm.cjs');

const w = (key, label, usedPercent, extra = {}) => ({ key, label, usedPercent, unit: 'percent', resetsAt: '2026-12-20T00:00:00Z', ...extra });
const by = (list, label) => list.find((window) => window.label === label);

test('week at 0% left makes the 5 hours not available, pointing at the week reset', () => {
  const out = gateShortWindows([w('five_hour', '5 hours', 0), w('seven_day', 'Week', 100)]);
  assert.equal(by(out, '5 hours').paused, true);
  assert.equal(by(out, '5 hours').pausedBy.resetsAt, '2026-12-20T00:00:00Z');
  assert.equal(by(out, 'Week').paused, undefined);
});

test('a week with room leaves the 5 hours alone', () => {
  const out = gateShortWindows([w('five_hour', '5 hours', 0), w('seven_day', 'Week', 40)]);
  assert.equal(by(out, '5 hours').paused, undefined);
});

test('spent main week gates Fable too, even with Fable room; Fable shows while the week has room', () => {
  const out = gateShortWindows([w('five_hour', '5 hours', 0), w('seven_day', 'Week', 100), w('weekly_scoped:Fable', 'Fable', 20)]);
  assert.equal(by(out, '5 hours').paused, true);
  assert.equal(by(out, 'Fable').paused, true);
  assert.equal(by(out, 'Fable').pausedBy.resetsAt, '2026-12-20T00:00:00Z');
  assert.equal(by(out, '5 hours').onlyFor, undefined);
  const ok = gateShortWindows([w('five_hour', '5 hours', 0), w('seven_day', 'Week', 40), w('weekly_scoped:Fable', 'Fable', 20)]);
  assert.equal(by(ok, 'Fable').paused, undefined);
});

test('Codex and MiniMax pairs gate by name, video day follows video week', () => {
  const out = gateShortWindows([
    w('primary', '5 hours', 0), w('secondary', 'Week', 100),
    w('v:interval', 'Video day', 0), w('v:weekly', 'Video week', 100),
    w('t:interval', 'Text day', 0), w('t:weekly', 'Text week', 50),
  ]);
  assert.equal(by(out, '5 hours').paused, true);
  assert.equal(by(out, 'Video day').paused, true);
  assert.equal(by(out, 'Text day').paused, undefined);
});

test('unlimited week never gates', () => {
  const out = gateShortWindows([w('five_hour', '5 hours', 0), w('week', 'Week', 0, { unit: 'unlimited' })]);
  assert.equal(by(out, '5 hours').paused, undefined);
});

test('no reset notice for a 5-hour refill while the week is spent; the week refresh sends one', () => {
  const account = { id: 'a', provider: 'claude', label: 'x' };
  const t0 = Date.parse('2026-12-13T00:00:00Z');
  const snap = (five, week, fiveReset, weekReset) => ({ ok: true, windows: gateShortWindows([
    w('five_hour', '5 hours', five, { resetsAt: fiveReset }), w('seven_day', 'Week', week, { resetsAt: weekReset }),
  ]) });
  const weekEnd = '2026-12-14T00:00:00Z';
  let r = collectResets({ marks: {}, accounts: [account], snapshots: { a: snap(100, 100, '2026-12-13T03:00:00Z', weekEnd) }, now: t0 });
  r = collectResets({ marks: r.marks, accounts: [account], snapshots: { a: snap(0, 100, '2026-12-13T08:00:00Z', weekEnd) }, now: t0 + 4 * 3600e3 });
  assert.equal(r.events.length, 0);
  r = collectResets({ marks: r.marks, accounts: [account], snapshots: { a: snap(0, 100, '2026-12-14T00:00:00Z', weekEnd) }, now: t0 + 20 * 3600e3 });
  assert.equal(r.events.length, 0);
  r = collectResets({ marks: r.marks, accounts: [account], snapshots: { a: snap(0, 0, '2026-12-14T05:00:00Z', '2026-12-21T00:00:00Z') }, now: t0 + 24.5 * 3600e3 });
  // One notice for the account; the week is the news and the 5 hours rides along.
  const notice = describeResets(r.events);
  assert.equal(notice.accounts.length, 1);
  assert.ok(notice.accounts[0].windows.includes('Week'));
});
