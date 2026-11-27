// Repeating tasks in the app: the next occurrence and the label. The same algorithm as the server
// (src/tasks/repeat.ts); test/repeat.test.ts checks that both give identical results. India time (fixed UTC+05:30).

const IST_MS = 330 * 60_000;
const DAY = 86_400_000;
const HOUR = 3_600_000;
const ist = (ms) => new Date(ms + IST_MS);
const istDate = (ms) => ist(ms).toISOString().slice(0, 10);
const dayNo = (ms) => Math.floor((ms + IST_MS) / DAY);
const daysInMonth = (y, m0) => new Date(Date.UTC(y, m0 + 1, 0)).getUTCDate();

function atAnchorTime(anchorMs, y, m0, d) {
  const a = ist(anchorMs);
  return Date.UTC(y, m0, d, a.getUTCHours(), a.getUTCMinutes(), a.getUTCSeconds(), a.getUTCMilliseconds()) - IST_MS;
}

/** The first occurrence strictly after both the anchor (current due, ISO) and `afterMs`; null when the rule has ended. */
export function nextOccurrence(rule, anchorIso, afterMs) {
  const anchor = Date.parse(anchorIso);
  const after = Math.max(anchor, afterMs);
  const ok = (ms) => (!rule.until || istDate(ms) <= rule.until ? new Date(ms).toISOString() : null);
  const n = rule.interval;
  switch (rule.freq) {
    case 'hourly': return ok(anchor + (Math.floor((after - anchor) / (n * HOUR)) + 1) * n * HOUR);
    case 'daily': return ok(anchor + (Math.floor((after - anchor) / (n * DAY)) + 1) * n * DAY);
    case 'weekly': {
      const days = new Set(rule.days || [ist(anchor).getUTCDay()]);
      const anchorMonday = dayNo(anchor) - ((ist(anchor).getUTCDay() + 6) % 7);
      const startDay = Math.max(dayNo(anchor), dayNo(after));
      for (let d = startDay; d <= startDay + 7 * n + 7; d++) {
        if (Math.floor((d - anchorMonday) / 7) % n !== 0) continue;
        const date = new Date(d * DAY);
        if (!days.has(date.getUTCDay())) continue;
        const ms = atAnchorTime(anchor, date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
        if (ms > after) return ok(ms);
      }
      return null;
    }
    case 'monthly':
    case 'yearly': {
      const step = rule.freq === 'yearly' ? 12 * n : n;
      const a = ist(anchor);
      const dom = a.getUTCDate();
      const af = ist(after);
      const monthsApart = (af.getUTCFullYear() - a.getUTCFullYear()) * 12 + (af.getUTCMonth() - a.getUTCMonth());
      const k0 = Math.max(1, Math.floor(monthsApart / step));
      for (let k = k0; k < k0 + 3; k++) {
        const m = a.getUTCMonth() + k * step;
        const y = a.getUTCFullYear() + Math.floor(m / 12);
        const m0 = ((m % 12) + 12) % 12;
        const ms = atAnchorTime(anchor, y, m0, Math.min(dom, daysInMonth(y, m0)));
        if (ms > after) return ok(ms);
      }
      return null;
    }
    default: return null;
  }
}

export const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function repeatLabel(rule) {
  const n = rule.interval;
  const unit = { hourly: 'hour', daily: 'day', weekly: 'week', monthly: 'month', yearly: 'year' }[rule.freq];
  let base;
  if (rule.freq === 'weekly') {
    const d = rule.days || [];
    const names = d.length === 5 && [1, 2, 3, 4, 5].every((x) => d.includes(x)) ? 'Weekdays'
      : d.length === 7 ? 'Every day' : d.map((x) => DAY_NAMES[x]).join(', ');
    base = n === 1 ? (d.length === 1 ? `Every ${DAY_NAMES[d[0]]}` : names) : `Every ${n} weeks: ${names}`;
  } else base = n === 1 ? `Every ${unit}` : `Every ${n} ${unit}s`;
  if (rule.until) {
    const [y, m, d] = rule.until.split('-').map(Number);
    base += ` until ${d} ${MONTHS[m - 1]} ${y}`;
  }
  return base;
}

/** The IST weekday (0 = Sunday) of an ISO instant. */
export const istWeekday = (iso) => ist(Date.parse(iso)).getUTCDay();

/** Quick choices for the pickers, given the due time (weekly = the due's weekday). */
export function presetRules(dueIso) {
  const wd = dueIso ? istWeekday(dueIso) : 1;
  return [
    { key: 'daily', label: 'Every day', rule: { freq: 'daily', interval: 1 } },
    { key: 'weekdays', label: 'Weekdays', rule: { freq: 'weekly', interval: 1, days: [1, 2, 3, 4, 5] } },
    { key: 'weekly', label: `Every ${DAY_NAMES[wd]}`, rule: { freq: 'weekly', interval: 1, days: [wd] } },
    { key: 'monthly', label: 'Every month', rule: { freq: 'monthly', interval: 1 } },
  ];
}

export const sameRule = (a, b) => JSON.stringify(a || null) === JSON.stringify(b || null);
