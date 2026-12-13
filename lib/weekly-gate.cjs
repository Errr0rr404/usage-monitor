// A 5-hour (or other short) window only means something while the weekly pool
// behind it has room. When the week is spent the short window can refill and
// reset all it likes, nothing can be used, so it is shown as not available and
// raises no reset notice.
//
// Claude's Fable (any model-scoped weekly cap, key `weekly_scoped:*`) is an extra
// cap inside the main week, not a separate pool. When the main week is spent
// nothing can be used, so Fable is gated exactly like the 5 hours: not available,
// no reset notice. It shows normally only while the main week has room.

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
  const mainWeek = weeks.get('');
  const spent = mainWeek && isEmpty(mainWeek) ? mainWeek : null;
  const pausedBy = spent && { label: spent.label, resetsAt: spent.resetsAt || null, resetsInMs: spent.resetsInMs ?? null };
  return windows.map((window) => {
    if (!window || window.paused) return window;
    if (spent && isScopedWeek(window)) return { ...window, paused: true, pausedBy };
    if (!isShort(window)) return window;
    const scope = String(window.label || '').replace(SHORT, '').trim().toLowerCase();
    const week = weeks.get(scope);
    if (!week || !isEmpty(week)) return window;
    return {
      ...window,
      paused: true,
      pausedBy: { label: week.label, resetsAt: week.resetsAt || null, resetsInMs: week.resetsInMs ?? null },
    };
  });
}

module.exports = { gateShortWindows };
