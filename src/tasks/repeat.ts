// Repeating tasks: the rule, its validation, and the next occurrence. All calendar maths is in India time
// (Asia/Kolkata, a fixed UTC+05:30 with no daylight saving), anchored on the task's current due time.
// The same algorithm runs in the app (public/nudge/repeat.js); test/repeat.test.ts checks both agree.

import { z } from 'zod';

export interface RepeatRule {
  freq: 'hourly' | 'daily' | 'weekly' | 'monthly' | 'yearly';
  /** Every `interval` hours/days/weeks/months/years. */
  interval: number;
  /** weekly only: IST weekdays, 0 = Sunday .. 6 = Saturday. */
  days?: number[];
  /** Last IST date (inclusive) an occurrence may fall on, "YYYY-MM-DD". */
  until?: string | null;
}

export const repeatSchema = z.object({
  freq: z.enum(['hourly', 'daily', 'weekly', 'monthly', 'yearly'], { error: 'Choose how often it repeats' }),
  interval: z.number({ error: 'Choose how often it repeats' }).int().min(1, 'Use 1 or more').max(366, 'Use at most 366'),
  days: z.array(z.number().int().min(0).max(6)).min(1, 'Pick at least one day').max(7).optional(),
  until: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Pick an end date').nullable().optional(),
}).superRefine((r, ctx) => {
  if (r.freq === 'hourly' && r.interval > 24) ctx.addIssue({ code: 'custom', path: ['interval'], message: 'Use at most 24 hours' });
  if (r.freq === 'weekly' && !r.days) ctx.addIssue({ code: 'custom', path: ['days'], message: 'Pick at least one day' });
  if (r.freq !== 'weekly' && r.days) ctx.addIssue({ code: 'custom', path: ['days'], message: 'Days only apply to weekly repeats' });
}).transform((r): RepeatRule => ({
  freq: r.freq, interval: r.interval,
  ...(r.freq === 'weekly' && { days: [...new Set(r.days)].sort((a, b) => a - b) }),
  ...(r.until && { until: r.until }),
}));

const IST_MS = 330 * 60_000;
const DAY = 86_400_000;
const HOUR = 3_600_000;

/** IST wall-clock fields of an instant, read through UTC getters on a shifted Date. */
const ist = (ms: number) => new Date(ms + IST_MS);
const istDate = (ms: number) => ist(ms).toISOString().slice(0, 10);
/** Days since 1970-01-01 of the IST calendar date. */
const dayNo = (ms: number) => Math.floor((ms + IST_MS) / DAY);
const daysInMonth = (y: number, m0: number) => new Date(Date.UTC(y, m0 + 1, 0)).getUTCDate();

/** The instant of IST date (y, m0, d) at the anchor's IST time of day. */
function atAnchorTime(anchorMs: number, y: number, m0: number, d: number): number {
  const a = ist(anchorMs);
  return Date.UTC(y, m0, d, a.getUTCHours(), a.getUTCMinutes(), a.getUTCSeconds(), a.getUTCMilliseconds()) - IST_MS;
}

/**
 * The first occurrence strictly after both the anchor (the current due time) and `afterMs`, or null when the
 * rule has ended (until). Occurrences keep the anchor's IST time of day (hourly: the anchor plus whole steps).
 */
export function nextOccurrence(rule: RepeatRule, anchorIso: string, afterMs: number): string | null {
  const anchor = Date.parse(anchorIso);
  const after = Math.max(anchor, afterMs);
  const ok = (ms: number) => (!rule.until || istDate(ms) <= rule.until ? new Date(ms).toISOString() : null);
  const n = rule.interval;
  switch (rule.freq) {
    case 'hourly': {
      const k = Math.floor((after - anchor) / (n * HOUR)) + 1;
      return ok(anchor + k * n * HOUR);
    }
    case 'daily': {
      const k = Math.floor((after - anchor) / (n * DAY)) + 1;
      return ok(anchor + k * n * DAY);
    }
    case 'weekly': {
      const days = new Set(rule.days ?? [ist(anchor).getUTCDay()]);
      const a = ist(anchor);
      // weeks run Monday..Sunday; only every n-th week (counted from the anchor's week) qualifies
      const anchorMonday = dayNo(anchor) - ((a.getUTCDay() + 6) % 7);
      const startDay = Math.max(dayNo(anchor), dayNo(after));
      for (let d = startDay; d <= startDay + 7 * n + 7; d++) {
        const week = Math.floor((d - anchorMonday) / 7);
        if (week % n !== 0) continue;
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
      // the same day of month (or the month's last day when it is shorter: 31st -> 30th, 29 Feb -> 28 Feb)
      for (let k = Math.max(1, Math.floor(monthsApart / step)); k < Math.max(1, Math.floor(monthsApart / step)) + 3; k++) {
        const m = a.getUTCMonth() + k * step;
        const y = a.getUTCFullYear() + Math.floor(m / 12);
        const m0 = ((m % 12) + 12) % 12;
        const ms = atAnchorTime(anchor, y, m0, Math.min(dom, daysInMonth(y, m0)));
        if (ms > after) return ok(ms);
      }
      return null;
    }
  }
}

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** "Every day", "Weekdays", "Every 2 hours", "Mon, Wed, Fri", "Every month", "… until 31 Dec 2026". */
export function repeatLabel(rule: RepeatRule): string {
  const n = rule.interval;
  const unit = { hourly: 'hour', daily: 'day', weekly: 'week', monthly: 'month', yearly: 'year' }[rule.freq];
  let base: string;
  if (rule.freq === 'weekly') {
    const d = rule.days ?? [];
    const names = d.length === 5 && [1, 2, 3, 4, 5].every((x) => d.includes(x)) ? 'Weekdays'
      : d.length === 7 ? 'Every day' : d.map((x) => DAY_NAMES[x]).join(', ');
    base = n === 1 ? (d.length === 1 ? `Every ${DAY_NAMES[d[0]!]}` : names) : `Every ${n} weeks: ${names}`;
  } else base = n === 1 ? `Every ${unit}` : `Every ${n} ${unit}s`;
  if (rule.until) {
    const [y, m, d] = rule.until.split('-').map(Number) as [number, number, number];
    base += ` until ${d} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][m - 1]} ${y}`;
  }
  return base;
}
