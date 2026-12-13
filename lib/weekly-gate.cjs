// A 5-hour (or other short) window only means something while the weekly pool
// behind it has room. When the week is spent the short window can refill and
// reset all it likes, nothing can be used, so it is shown as not available and
// raises no reset notice.
//
// Claude's Fable (any model-scoped weekly cap, key `weekly_scoped:*`) has its own
// weekly. If the main week is spent but such a cap still has room, the 5 hours
// still limits that model, so the ring stays and carries a "Fable only" hint.

const SHORT = /(^|\s)(\d+\s*(hours?|minutes?)|day)$/i;
const WEEK = /(^|\s)week$/i;

function isEmpty(window) {
  return window.usedPercent != null && window.unit !== 'unlimited' && 100 - window.usedPercent < 0.5;
}

function scopeOf(label, pattern) {
  return String(label || '').replace(pattern, '').trim().toLowerCase();
}

function isShort(window) {
  return window.key === 'five_hour' || SHORT.test(String(window.label || ''));
}

function isScopedWeek(window) {
  return String(window.key || '').startsWith('weekly_scoped');
}

function isWeek(window) {
  return !isScopedWeek(window) && (WEEK.test(String(window.label || '')) || window.key === 'seven_day');
}

function gateShortWindows(windows) {
  if (!Array.isArray(windows)) return windows;
  const weeks = new Map();
  for (const window of windows) {
    if (window && !window.paused && isWeek(window)) weeks.set(scopeOf(window.label, WEEK), window);
  }
  const scoped = windows.filter((window) => window && isScopedWeek(window));
  return windows.map((window) => {
    if (!window || window.paused || !isShort(window)) return window;
    const scope = String(window.label || '').replace(SHORT, '').trim().toLowerCase();
    const week = weeks.get(scope);
    if (!week || !isEmpty(week)) return window;
    if (!scope) {
      const open = scoped.filter((item) => !isEmpty(item) && item.usedPercent != null).map((item) => item.label);
      if (open.length) return { ...window, onlyFor: open.join(', ') };
    }
    return {
      ...window,
      paused: true,
      pausedBy: { label: week.label, resetsAt: week.resetsAt || null, resetsInMs: week.resetsInMs ?? null },
    };
  });
}

module.exports = { gateShortWindows };
