// The Nudge engine: decides which owners get a WhatsApp digest now (pure computeDigests) and sends them
// (runTaskNudges). State is written only after WAHA accepts a message, so a failure retries next minute.

import type { DB } from '../db.js';
import { logger } from '../logger.js';
import { type PersonDbRow, type PersonRow, toPerson } from '../people.js';
import type { WhatsApp } from '../whatsapp.js';
import { getTaskSettings, type TaskSettings } from './settings.js';
import { advanceMissedRepeats, getTask, type TaskDbRow, type TaskRow, toTask, withAssignees } from './store.js';

const log = logger.child({ module: 'task-nudges' });

export const MAX_LISTED = 20;
export const WARN_EVERY_MS = 3600_000;
const IST_OFFSET_MIN = 330;

export interface NudgeState { nextDigestAt: string | null; lastDigestAt: string | null; lastDailyAt?: string | null }

/** Settings plus the product name used in the message footer (default "Pushup Nudge"). */
export type DigestSettings = TaskSettings & { appName?: string };

export interface DigestTarget {
  type: 'group' | 'dm';
  chatId: string;
  /** Numbers to @mention (digits only); empty for a DM. */
  mentions: string[];
}

export interface Digest {
  ownerId: number;
  /** Every nudgeable task of the owner, overdue first, then by due time. */
  taskIds: string[];
  /** The subset that has never been alerted since it was (re)armed. */
  newTaskIds: string[];
  target: DigestTarget;
  message: string;
  /** The owner's repeat interval (personal or team default): next_digest_at = sent time + this. */
  repeatMinutes: number;
  /** Daily schedule only: the start/end-of-day slot (UTC) this digest is for; recorded as last_daily_at once sent. */
  slotAt?: string;
}

/** The settings that apply to one person: their own timing and quiet hours where set, else the team default. */
export function effectiveSettings<S extends TaskSettings>(p: PersonRow, s: S): S {
  return {
    ...s, leadMinutes: p.leadMinutes ?? s.leadMinutes, repeatMinutes: p.repeatMinutes ?? s.repeatMinutes, quietHours: p.quietHours ?? s.quietHours,
    schedule: p.nudgeSchedule ?? s.schedule, dailyTimes: p.dailyTimes ?? s.dailyTimes,
  };
}

// ---------- formatting ----------

const timeFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', hour12: true });
const istTime = (iso: string) => timeFmt.format(new Date(iso)).replace(/[  ]/g, ' ');

function span(min: number): string {
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h >= 48) return `${Math.floor(h / 24)} d`;
  const m = min % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

/** "due in 10 min", "overdue by 25 min" or "due now". */
export function relativeDue(dueIso: string, now: Date): string {
  const diff = Date.parse(dueIso) - now.getTime();
  if (diff > 0) return `due in ${span(Math.ceil(diff / 60_000))}`;
  const late = Math.floor(-diff / 60_000);
  return late < 1 ? 'due now' : `overdue by ${span(late)}`;
}

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

/** "Due in 5 min, at 12:05 PM", "Overdue by 20 min (was due 11:40 AM)" or "Due now, at 12:05 PM". */
function dueLine(dueIso: string, now: Date): string {
  const rel = relativeDue(dueIso, now);
  const at = istTime(dueIso);
  if (rel.startsWith('overdue')) return `Overdue${rel.slice('overdue'.length)} (was due ${at})`;
  return `${rel[0]!.toUpperCase()}${rel.slice(1)}, at ${at}`;
}

/**
 * WhatsApp text, kept minimal for the internal team: bold header, then one bold title + italic due line per task.
 * No links (so no preview card) and no closing hint. `who` is "@number" in a group, empty in a DM.
 */
/** A private task's title never goes to WhatsApp (not even a DM): the person opens the app to see it. */
const shownTitle = (t: TaskRow) => (t.private ? '🔒 Private task' : oneLine(t.title));

function buildMessage(tasks: TaskRow[], now: Date, who: string): string {
  const tag = who ? ` ${who}` : '';
  if (tasks.length === 1) {
    const t = tasks[0]!;
    return [`*Reminder: task ${relativeDue(t.dueAt!, now)}*${tag}`, '', `*${shownTitle(t)}*`, `_${dueLine(t.dueAt!, now)}_`].join('\n');
  }
  const lines = [`*Reminder: ${tasks.length} pending tasks*${tag}`];
  tasks.slice(0, MAX_LISTED).forEach((t, i) => {
    lines.push('', `*${i + 1}. ${shownTitle(t)}*`, `_${dueLine(t.dueAt!, now)}_`);
  });
  if (tasks.length > MAX_LISTED) lines.push('', `+ ${tasks.length - MAX_LISTED} more`);
  return lines.join('\n');
}

// ---------- quiet hours ----------

const toMinutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** Quiet hours in Asia/Kolkata; the window may cross midnight. Start is inclusive, end exclusive. */
export function inQuietHours(now: Date, q: TaskSettings['quietHours']): boolean {
  if (!q.enabled) return false;
  const istMin = (((Math.floor(now.getTime() / 60_000) + IST_OFFSET_MIN) % 1440) + 1440) % 1440;
  const start = toMinutes(q.start);
  const end = toMinutes(q.end);
  return start < end ? istMin >= start && istMin < end : istMin >= start || istMin < end;
}

// ---------- the pure decision ----------

/** Nudgeable: owner active, not done, not deleted, has a due time, within the lead window, and not snoozed. */
export function isNudgeable(t: TaskRow, now: Date, leadMinutes: number): boolean {
  if (t.status === 'done' || t.deletedAt !== null || t.dueAt === null) return false;
  if (now.getTime() < Date.parse(t.dueAt) - leadMinutes * 60_000) return false;
  return t.snoozedUntil === null || Date.parse(t.snoozedUntil) <= now.getTime();
}

/** Where this person's nudges go (the same decision the nudge job makes), or why there is no usable target. */
export function targetFor(p: PersonRow, s: DigestSettings): { target: DigestTarget; who: string } | { skip: string } {
  const number = p.whatsapp;
  if (p.notifyTarget === 'dm') {
    return number ? { target: { type: 'dm', chatId: `${number}@c.us`, mentions: [] }, who: '' } : { skip: 'no whatsapp number for a direct message' };
  }
  const chatId = p.notifyTarget === 'group' ? p.notifyGroupId : s.defaultGroupId;
  if (!chatId) return { skip: p.notifyTarget === 'group' ? 'no group id set for this person' : 'no default group set' };
  if (!number) return { skip: 'no whatsapp number to mention' };
  return { target: { type: 'group', chatId, mentions: [number] }, who: `@${number}` };
}

/**
 * Pure: which digests to send at `now`. No I/O, no clock reads.
 * An owner gets one when any nudgeable task was never alerted, or their repeat timer has passed, and their quiet hours
 * are off. Lead time, repeat and quiet hours are per person (falling back to the team settings).
 * Such a digest also lists tasks that become nudgeable within `mergeAheadMinutes` (never the reason for a digest).
 * `onSkip` is told about owners that are due but have no usable target.
 */
export function computeDigests(
  now: Date,
  people: readonly PersonRow[],
  tasksByOwner: ReadonlyMap<number, readonly TaskRow[]>,
  nudgeStateByOwner: ReadonlyMap<number, NudgeState>,
  settings: DigestSettings,
  onSkip?: (ownerId: number, reason: string) => void,
): Digest[] {
  const out: Digest[] = [];
  for (const p of people) {
    if (!p.active) continue;
    const es = effectiveSettings(p, settings);
    if (es.schedule === 'daily') continue; // handled by computeDailyDigests
    if (inQuietHours(now, es.quietHours)) continue;
    const mine = tasksByOwner.get(p.id) ?? [];
    const nudgeable = mine.filter((t) => isNudgeable(t, now, es.leadMinutes));
    if (nudgeable.length === 0) continue;
    const next = nudgeStateByOwner.get(p.id)?.nextDigestAt ?? null;
    const newOnes = nudgeable.filter((t) => t.firstAlertSentAt === null);
    const repeatDue = next !== null && Date.parse(next) <= now.getTime();
    if (newOnes.length === 0 && !repeatDue) continue;
    // The digest is due anyway (decided only by tasks nudgeable NOW, so merging can never delay an alert).
    // Pull in tasks that become nudgeable within the look-ahead window: one message instead of pings minutes apart.
    const ahead = new Date(now.getTime() + settings.mergeAheadMinutes * 60_000);
    const listed = (settings.mergeAheadMinutes > 0 ? mine.filter((t) => isNudgeable(t, ahead, es.leadMinutes)) : nudgeable)
      .sort((a, b) => Date.parse(a.dueAt!) - Date.parse(b.dueAt!) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    // tasks set to "Personal" go to this person's direct messages; the rest follow their own setting
    // (one message when both end up in the same chat)
    const own = targetFor(p, settings);
    const dm = dmTargetFor(p);
    const buckets = new Map<string, { resolved: { target: DigestTarget; who: string }; tasks: TaskRow[] }>();
    for (const t of listed) {
      const r = t.notifyTarget === 'dm' ? dm : own;
      if ('skip' in r) { onSkip?.(p.id, r.skip); continue; }
      const key = r.target.chatId;
      (buckets.get(key) ?? buckets.set(key, { resolved: r, tasks: [] }).get(key)!).tasks.push(t);
    }
    for (const { resolved, tasks } of buckets.values()) {
      out.push({
        ownerId: p.id,
        taskIds: tasks.map((t) => t.id),
        newTaskIds: tasks.filter((t) => t.firstAlertSentAt === null).map((t) => t.id),
        target: resolved.target,
        message: buildMessage(tasks, now, resolved.who),
        repeatMinutes: es.repeatMinutes,
      });
    }
  }
  return out;
}

// ---------- the daily schedule (start and end of day) ----------

export type DailySlotKind = 'start' | 'end';
export interface DailySlot {
  kind: DailySlotKind;
  at: Date;
  /** Next IST midnight after the slot: tasks due before it are listed. */
  dayEnd: Date;
  /** The slot before this one: someone handled at or after it gets the full grace; anything older counts as never sent. */
  prevAt: Date;
}

/** A slot is still sent this long after its time (restarts, short outages, quiet hours ending soon after). */
export const DAILY_GRACE_MS = 2 * 3600_000;
/** For someone never sent a daily digest (just switched on, or a new deploy), only a slot this recent is sent. */
export const DAILY_FIRST_GRACE_MS = 15 * 60_000;

const DAY_MS = 86_400_000;

/** UTC instant of 00:00 IST on the IST day that contains `now`. */
function istMidnight(now: Date): number {
  const istMs = now.getTime() + IST_OFFSET_MIN * 60_000;
  return istMs - (((istMs % DAY_MS) + DAY_MS) % DAY_MS) - IST_OFFSET_MIN * 60_000;
}

/** The latest start- or end-of-day slot at or before `now` (today's or yesterday's), in Asia/Kolkata. */
export function latestDailySlot(now: Date, times: TaskSettings['dailyTimes']): DailySlot {
  const today = istMidnight(now);
  const slots: { kind: DailySlotKind; at: number; day: number }[] = [];
  for (const day of [today - 2 * DAY_MS, today - DAY_MS, today]) {
    for (const kind of ['start', 'end'] as const) slots.push({ kind, at: day + toMinutes(times[kind]) * 60_000, day });
  }
  // start < end, so the list is in time order; the latest at or before now always exists (yesterday's slots are past)
  let i = slots.length - 1;
  while (slots[i]!.at > now.getTime()) i--;
  const s = slots[i]!;
  return { kind: s.kind, at: new Date(s.at), dayEnd: new Date(s.day + DAY_MS), prevAt: new Date(slots[i - 1]!.at) };
}

/** Whether `slot` should be handled now, given when this person (or task) last had one. */
export function dailySlotDue(now: Date, slot: DailySlot, lastAt: string | null | undefined): boolean {
  const last = lastAt ? Date.parse(lastAt) : null;
  if (last !== null && last >= slot.at.getTime()) return false;
  // full grace only for someone whose previous slot was handled; a stale or missing record never sends a late one
  const grace = last !== null && last >= slot.prevAt.getTime() ? DAILY_GRACE_MS : DAILY_FIRST_GRACE_MS;
  return now.getTime() - slot.at.getTime() <= grace;
}

/** Listed in a daily digest: open, not deleted, dated, not snoozed now, and due before the end of the slot's day (overdue included). */
export function inDailyList(t: TaskRow, now: Date, slot: DailySlot): boolean {
  if (t.status === 'done' || t.deletedAt !== null || t.dueAt === null) return false;
  if (Date.parse(t.dueAt) >= slot.dayEnd.getTime()) return false;
  return t.snoozedUntil === null || Date.parse(t.snoozedUntil) <= now.getTime();
}

function buildDailyMessage(kind: DailySlotKind | 'upcoming', tasks: TaskRow[], now: Date, who: string): string {
  const tag = who ? ` ${who}` : '';
  const n = tasks.length;
  const word = n === 1 ? 'task' : 'tasks';
  const head = kind === 'start' ? `*Start of day: ${n} ${word} for today*${tag}`
    : kind === 'end' ? `*End of day: ${n} ${word} still pending*${tag}`
    : `*Coming up: ${n} ${word}*${tag}`;
  const lines = [head];
  tasks.slice(0, MAX_LISTED).forEach((t, i) => {
    lines.push('', n === 1 ? `*${shownTitle(t)}*` : `*${i + 1}. ${shownTitle(t)}*`, `_${dueLine(t.dueAt!, now)}_`);
  });
  if (n > MAX_LISTED) lines.push('', `+ ${n - MAX_LISTED} more`);
  return lines.join('\n');
}

const byDueThenCreated = (a: TaskRow, b: TaskRow) => Date.parse(a.dueAt!) - Date.parse(b.dueAt!) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);

export interface DailyRun {
  digests: Digest[];
  /** Slots that were due but had nothing to list: recorded as handled so a task added later does not trigger a late "start of day". */
  emptySlots: { ownerId: number; slotAt: string }[];
}

/**
 * Pure: the start/end-of-day digests to send at `now`, for people on the daily schedule. One per person (per chat)
 * when their latest slot has not been handled yet and is recent enough, outside their quiet hours. Lists every open
 * task due by the end of that day (overdue first), never tasks set to "a group" (computeGroupNudges handles those).
 */
export function computeDailyDigests(
  now: Date,
  people: readonly PersonRow[],
  tasksByOwner: ReadonlyMap<number, readonly TaskRow[]>,
  nudgeStateByOwner: ReadonlyMap<number, NudgeState>,
  settings: DigestSettings,
  onSkip?: (ownerId: number, reason: string) => void,
): DailyRun {
  const out: DailyRun = { digests: [], emptySlots: [] };
  for (const p of people) {
    if (!p.active) continue;
    const es = effectiveSettings(p, settings);
    if (es.schedule !== 'daily') continue;
    const slot = latestDailySlot(now, es.dailyTimes);
    if (!dailySlotDue(now, slot, nudgeStateByOwner.get(p.id)?.lastDailyAt)) continue;
    if (inQuietHours(now, es.quietHours)) continue;
    // a task already sent for this slot (the other chat of a split digest failed and is being retried) is not sent again
    const listed = (tasksByOwner.get(p.id) ?? [])
      .filter((t) => inDailyList(t, now, slot) && !(t.lastNotifiedAt && Date.parse(t.lastNotifiedAt) >= slot.at.getTime()))
      .sort(byDueThenCreated);
    const slotAt = slot.at.toISOString();
    if (listed.length === 0) { out.emptySlots.push({ ownerId: p.id, slotAt }); continue; }
    const own = targetFor(p, settings);
    const dm = dmTargetFor(p);
    const buckets = new Map<string, { resolved: { target: DigestTarget; who: string }; tasks: TaskRow[] }>();
    for (const t of listed) {
      const r = t.notifyTarget === 'dm' ? dm : own;
      if ('skip' in r) { onSkip?.(p.id, r.skip); continue; }
      const key = r.target.chatId;
      (buckets.get(key) ?? buckets.set(key, { resolved: r, tasks: [] }).get(key)!).tasks.push(t);
    }
    for (const { resolved, tasks } of buckets.values()) {
      out.digests.push({
        ownerId: p.id,
        taskIds: tasks.map((t) => t.id),
        newTaskIds: [], // the daily digest does not arm "as tasks come due" alerts, so switching back still alerts
        target: resolved.target,
        message: buildDailyMessage(slot.kind, tasks, now, resolved.who),
        repeatMinutes: es.repeatMinutes,
        slotAt,
      });
    }
  }
  return out;
}

/** A direct message to this person (for tasks set to "Personal"). */
export function dmTargetFor(p: PersonRow): { target: DigestTarget; who: string } | { skip: string } {
  return p.whatsapp ? { target: { type: 'dm', chatId: `${p.whatsapp}@c.us`, mentions: [] }, who: '' } : { skip: 'no whatsapp number for a direct message' };
}

export interface GroupNudge {
  taskId: string;
  ownerId: number;
  isNew: boolean;
  /** Daily schedule: one message per owner and group listing all their due tasks; only last_notified_at is recorded. */
  daily?: boolean;
  /** Daily schedule: every task in the message (taskId is the first). */
  taskIds?: string[];
  target: DigestTarget;
  message: string;
}

/**
 * Pure: nudges for tasks set to "a group": one message per task in that group, tagging the owner and everyone on the
 * task who has a WhatsApp number. Timing follows the owner (their lead, repeat and quiet hours, else the team's);
 * the alert state is the task row's (first_alert_sent_at, last_notified_at + repeat).
 */
export function computeGroupNudges(now: Date, tasks: readonly TaskRow[], peopleById: ReadonlyMap<number, PersonRow>, settings: DigestSettings): GroupNudge[] {
  const out: GroupNudge[] = [];
  // daily owners: one message per owner and group at each start/end of day, listing all their tasks set to that group
  const bundles = new Map<string, { ownerId: number; groupId: string; kind: DailySlotKind; tasks: TaskRow[] }>();
  const numbersOf = (t: TaskRow) => [t.ownerPersonId, ...t.assignees].map((id) => peopleById.get(id)).filter((p) => p && p.active && p.whatsapp).map((p) => p!.whatsapp!);
  for (const t of tasks) {
    if (t.notifyTarget !== 'group' || !t.notifyGroupId) continue;
    const owner = peopleById.get(t.ownerPersonId);
    if (!owner || !owner.active) continue;
    const es = effectiveSettings(owner, settings);
    if (es.schedule === 'daily') {
      const slot = latestDailySlot(now, es.dailyTimes);
      if (!dailySlotDue(now, slot, t.lastNotifiedAt) || inQuietHours(now, es.quietHours) || !inDailyList(t, now, slot)) continue;
      const key = `${t.ownerPersonId}|${t.notifyGroupId}`;
      (bundles.get(key) ?? bundles.set(key, { ownerId: t.ownerPersonId, groupId: t.notifyGroupId, kind: slot.kind, tasks: [] }).get(key)!).tasks.push(t);
      continue;
    }
    if (inQuietHours(now, es.quietHours) || !isNudgeable(t, now, es.leadMinutes)) continue;
    const isNew = t.firstAlertSentAt === null;
    const repeatDue = t.lastNotifiedAt !== null && Date.parse(t.lastNotifiedAt) + es.repeatMinutes * 60_000 <= now.getTime();
    if (!isNew && !repeatDue) continue;
    const numbers = [...new Set([t.ownerPersonId, ...t.assignees].map((id) => peopleById.get(id)).filter((p) => p && p.active && p.whatsapp).map((p) => p!.whatsapp!))];
    out.push({
      taskId: t.id, ownerId: t.ownerPersonId, isNew,
      target: { type: 'group', chatId: t.notifyGroupId, mentions: numbers },
      message: buildMessage([t], now, numbers.map((n) => `@${n}`).join(' ')),
    });
  }
  for (const b of bundles.values()) {
    const sorted = b.tasks.sort(byDueThenCreated);
    const numbers = [...new Set(sorted.flatMap(numbersOf))];
    out.push({
      taskId: sorted[0]!.id, taskIds: sorted.map((t) => t.id), ownerId: b.ownerId, isNew: false, daily: true,
      target: { type: 'group', chatId: b.groupId, mentions: numbers },
      message: buildDailyMessage(b.kind, sorted, now, numbers.map((n) => `@${n}`).join(' ')),
    });
  }
  return out;
}

// ---------- preview (test notifications) ----------

export type PreviewMode = 'due' | 'upcoming';

export type DigestPreview =
  | { ok: true; mode: PreviewMode; target: DigestTarget; message: string; taskIds: string[] }
  | { ok: false; reason: 'no_target'; detail: string }
  | { ok: false; reason: 'no_tasks' };

/**
 * Pure: the WhatsApp message this person would get if a nudge went out at `now`, built with the real
 * formatter and target rules. Uses the tasks nudgeable now (plus the merge-ahead window, as a real digest
 * would); if none are, it previews their open dated tasks instead, so the format can still be checked.
 * Ignores quiet hours and the repeat timer, and changes nothing.
 */
export function previewDigest(person: PersonRow, tasks: readonly TaskRow[], now: Date, settings: DigestSettings): DigestPreview {
  const resolved = targetFor(person, settings);
  if ('skip' in resolved) return { ok: false, reason: 'no_target', detail: resolved.skip };
  const byDue = byDueThenCreated;
  const es = effectiveSettings(person, settings);
  if (es.schedule === 'daily') {
    // the start- or end-of-day message: the end one once today's end of day has passed (or before today's start)
    const slot = latestDailySlot(now, es.dailyTimes);
    const today = istMidnight(now);
    const shown = { ...slot, dayEnd: new Date(today + DAY_MS) };
    // before today's start of day the latest slot is yesterday's end: preview the morning message instead
    const kind: DailySlotKind = slot.at.getTime() < today ? 'start' : slot.kind;
    const daily = tasks.filter((t) => inDailyList(t, now, shown)).sort(byDue);
    if (daily.length > 0) return { ok: true, mode: 'due', target: resolved.target, message: buildDailyMessage(kind, daily, now, resolved.who), taskIds: daily.map((t) => t.id) };
    const upcoming = tasks.filter((t) => t.status !== 'done' && t.deletedAt === null && t.dueAt !== null).sort(byDue);
    if (upcoming.length === 0) return { ok: false, reason: 'no_tasks' };
    return { ok: true, mode: 'upcoming', target: resolved.target, message: buildDailyMessage('upcoming', upcoming, now, resolved.who), taskIds: upcoming.map((t) => t.id) };
  }
  const ahead = new Date(now.getTime() + settings.mergeAheadMinutes * 60_000);
  let mode: PreviewMode = 'due';
  const lead = effectiveSettings(person, settings).leadMinutes;
  let listed = tasks.filter((t) => isNudgeable(t, ahead, lead)).sort(byDue);
  if (listed.length === 0) {
    mode = 'upcoming';
    listed = tasks.filter((t) => t.status !== 'done' && t.deletedAt === null && t.dueAt !== null).sort(byDue);
  }
  if (listed.length === 0) return { ok: false, reason: 'no_tasks' };
  return { ok: true, mode, target: resolved.target, message: buildMessage(listed, now, resolved.who), taskIds: listed.map((t) => t.id) };
}

// ---------- the job ----------

export interface NudgeDeps {
  whatsapp: Pick<WhatsApp, 'sendGroupMessage' | 'sendDirectMessage'>;
  /** Product name for the message footer (APP_NAME). */
  appName?: string;
  /** When each owner was last warned about a missing target (so the warning is logged at most hourly). */
  warned?: Map<number, number>;
}

export interface NudgeRunResult { digests: number; sent: number; failed: number; ok: boolean }

const defaultWarned = new Map<number, number>();

/**
 * One run of the nudge job. Never throws. For each digest: send; only after WAHA accepts it, in ONE transaction,
 * set first_alert_sent_at on newly alerted tasks, last_notified_at on all listed tasks, the owner's nudge state
 * and a task_digests row. On a send failure nothing changes, so the next minute retries.
 */
export async function runTaskNudges(db: DB, deps: NudgeDeps, now: Date = new Date()): Promise<NudgeRunResult> {
  const result: NudgeRunResult = { digests: 0, sent: 0, failed: 0, ok: true };
  try {
    const settings: DigestSettings = { ...getTaskSettings(db), ...(deps.appName && { appName: deps.appName }) };
    const people = (db.prepare(`SELECT * FROM people WHERE active = 1 ORDER BY id`).all() as PersonDbRow[]).map(toPerson);
    // repeating tasks whose next occurrence is about to be nudged move on from a missed one first (own guard:
    // a problem here must never stop the nudges)
    try {
      const leadOf = new Map(people.map((p) => [p.id, effectiveSettings(p, settings).leadMinutes]));
      const moved = advanceMissedRepeats(db, now, (owner) => leadOf.get(owner) ?? settings.leadMinutes);
      if (moved) log.info('repeating tasks moved past missed occurrences', { moved });
    } catch (err) {
      log.error('advancing repeating tasks failed', { err });
    }
    // "X added you to a task" messages (own guard as well)
    try {
      await sendShareNotices(db, deps, now, settings);
    } catch (err) {
      log.error('sending share notices failed', { err });
    }
    // new task updates and replies: a direct message to everyone involved (own guard as well)
    try {
      await sendUpdateNotices(db, deps, now);
    } catch (err) {
      log.error('sending update notices failed', { err });
    }
    // assistant WhatsApp conversations and replies are kept 30 days (own guard as well)
    try {
      purgeAssistantMessages(db, now);
    } catch (err) {
      log.error('purging assistant messages failed', { err });
    }
    const tasksByOwner = new Map<number, TaskRow[]>();
    const rows = db
      .prepare(
        `SELECT t.* FROM tasks t JOIN people p ON p.id = t.owner_person_id
         WHERE p.active = 1 AND t.deleted_at IS NULL AND t.status != 'done' AND t.due_at IS NOT NULL
           AND (t.notify_target IS NULL OR t.notify_target != 'group')`,
      )
      .all() as TaskDbRow[];
    for (const r of rows) {
      const t = toTask(r);
      (tasksByOwner.get(t.ownerPersonId) ?? tasksByOwner.set(t.ownerPersonId, []).get(t.ownerPersonId)!).push(t);
    }
    // shared tasks: each person on a task gets it in their own digest, with their own alert state
    const shared = db
      .prepare(
        `SELECT t.*, a.person_id AS a_person, a.first_alert_sent_at AS a_first, a.last_notified_at AS a_last
         FROM task_assignees a JOIN tasks t ON t.id = a.task_id JOIN people p ON p.id = a.person_id
         WHERE p.active = 1 AND t.deleted_at IS NULL AND t.status != 'done' AND t.due_at IS NOT NULL
           AND (t.notify_target IS NULL OR t.notify_target != 'group')`,
      )
      .all() as (TaskDbRow & { a_person: number; a_first: string | null; a_last: string | null })[];
    for (const r of shared) {
      const t = { ...toTask(r), firstAlertSentAt: r.a_first, lastNotifiedAt: r.a_last };
      (tasksByOwner.get(r.a_person) ?? tasksByOwner.set(r.a_person, []).get(r.a_person)!).push(t);
    }
    const state = new Map<number, NudgeState>(
      (db.prepare(`SELECT owner_person_id, next_digest_at, last_digest_at, last_daily_at FROM task_nudge_state`).all() as
        { owner_person_id: number; next_digest_at: string | null; last_digest_at: string | null; last_daily_at: string | null }[])
        .map((r) => [r.owner_person_id, { nextDigestAt: r.next_digest_at, lastDigestAt: r.last_digest_at, lastDailyAt: r.last_daily_at }]),
    );
    const warned = deps.warned ?? defaultWarned;
    const onSkip = (ownerId: number, reason: string) => {
      const last = warned.get(ownerId);
      if (last !== undefined && now.getTime() - last < WARN_EVERY_MS) return;
      warned.set(ownerId, now.getTime());
      log.warn('task nudge skipped: no usable target', { ownerId, reason });
    };
    const daily = computeDailyDigests(now, people, tasksByOwner, state, settings, onSkip);
    const digests = [...computeDigests(now, people, tasksByOwner, state, settings, onSkip), ...daily.digests];
    result.digests = digests.length;
    // a start/end of day with nothing to list is still handled (so a task added later does not get a late "start of day")
    for (const e of daily.emptySlots) {
      try {
        db.prepare(
          `INSERT INTO task_nudge_state (owner_person_id, last_daily_at) VALUES (?, ?)
           ON CONFLICT(owner_person_id) DO UPDATE SET last_daily_at = excluded.last_daily_at`,
        ).run(e.ownerId, e.slotAt);
      } catch (err) {
        log.error('recording an empty daily slot failed', { ownerId: e.ownerId, err });
      }
    }

    const nowIso = now.toISOString();
    const dailyFailed = new Set<number>(); // owners with a daily chat that did not go out this run
    for (const d of digests) {
      const nextIso = new Date(now.getTime() + d.repeatMinutes * 60_000).toISOString();
      try {
        if (d.target.type === 'dm') await deps.whatsapp.sendDirectMessage(d.target.chatId, d.message);
        else await deps.whatsapp.sendGroupMessage(d.target.chatId, d.message, d.target.mentions);
      } catch (err) {
        result.failed++;
        result.ok = false;
        log.error('task digest send failed; will retry next run', { ownerId: d.ownerId, tasks: d.taskIds.length, err });
        if (d.slotAt) dailyFailed.add(d.ownerId);
        continue;
      }
      try {
        db.transaction(() => {
          // the alert state belongs to this person: the owner's on the task row, anyone else's on their task_assignees row
          const alert = db.prepare(`UPDATE tasks SET first_alert_sent_at = ? WHERE id = ? AND owner_person_id = ? AND first_alert_sent_at IS NULL`);
          const alertShared = db.prepare(`UPDATE task_assignees SET first_alert_sent_at = ? WHERE task_id = ? AND person_id = ? AND first_alert_sent_at IS NULL`);
          for (const id of d.newTaskIds) { alert.run(nowIso, id, d.ownerId); alertShared.run(nowIso, id, d.ownerId); }
          const notified = db.prepare(`UPDATE tasks SET last_notified_at = ? WHERE id = ? AND owner_person_id = ?`);
          const notifiedShared = db.prepare(`UPDATE task_assignees SET last_notified_at = ? WHERE task_id = ? AND person_id = ?`);
          for (const id of d.taskIds) { notified.run(nowIso, id, d.ownerId); notifiedShared.run(nowIso, id, d.ownerId); }
          if (d.slotAt) {
            // daily schedule: last_daily_at is written once every chat of this slot went out (below); the
            // "as tasks come due" timer is left alone
            db.prepare(
              `INSERT INTO task_nudge_state (owner_person_id, last_digest_at) VALUES (?, ?)
               ON CONFLICT(owner_person_id) DO UPDATE SET last_digest_at = excluded.last_digest_at`,
            ).run(d.ownerId, nowIso);
          } else {
            db.prepare(
              `INSERT INTO task_nudge_state (owner_person_id, next_digest_at, last_digest_at) VALUES (?, ?, ?)
               ON CONFLICT(owner_person_id) DO UPDATE SET next_digest_at = excluded.next_digest_at, last_digest_at = excluded.last_digest_at`,
            ).run(d.ownerId, nextIso, nowIso);
          }
          db.prepare(`INSERT INTO task_digests (owner_person_id, sent_at, target, task_ids) VALUES (?, ?, ?, ?)`)
            .run(d.ownerId, nowIso, d.target.chatId, JSON.stringify(d.taskIds));
        })();
        result.sent++;
        log.info('task digest sent', { ownerId: d.ownerId, tasks: d.taskIds.length, target: d.target.type });
      } catch (err) {
        // Sent but not recorded: the next run would resend. Loud, because it means the database is unhealthy.
        result.failed++;
        result.ok = false;
        log.error('task digest sent but state write failed', { ownerId: d.ownerId, err });
        if (d.slotAt) dailyFailed.add(d.ownerId);
      }
    }
    // a daily slot is handled once all its chats went out; otherwise the next run retries only the unsent tasks
    // (tasks already sent for the slot carry last_notified_at >= the slot and are left out)
    for (const d of digests) {
      if (!d.slotAt || dailyFailed.has(d.ownerId)) continue;
      try {
        db.prepare(
          `INSERT INTO task_nudge_state (owner_person_id, last_daily_at) VALUES (?, ?)
           ON CONFLICT(owner_person_id) DO UPDATE SET last_daily_at = excluded.last_daily_at`,
        ).run(d.ownerId, d.slotAt);
      } catch (err) {
        log.error('recording a daily slot failed', { ownerId: d.ownerId, err });
      }
    }
    // tasks announced in a group: one message per task, tagging everyone on it (nobody gets these personally)
    const groupRows = db.prepare(
      `SELECT t.* FROM tasks t JOIN people p ON p.id = t.owner_person_id
       WHERE p.active = 1 AND t.notify_target = 'group' AND t.deleted_at IS NULL AND t.status != 'done' AND t.due_at IS NOT NULL`,
    ).all() as TaskDbRow[];
    const allPeople = new Map((db.prepare(`SELECT * FROM people`).all() as PersonDbRow[]).map((r) => [r.id, toPerson(r)]));
    for (const g of computeGroupNudges(now, withAssignees(db, groupRows.map(toTask)), allPeople, settings)) {
      result.digests++;
      try {
        await deps.whatsapp.sendGroupMessage(g.target.chatId, g.message, g.target.mentions);
      } catch (err) {
        result.failed++;
        result.ok = false;
        log.error('group task nudge send failed; will retry next run', { taskId: g.taskId, err });
        continue;
      }
      try {
        db.transaction(() => {
          const ids = g.taskIds ?? [g.taskId];
          if (g.daily) for (const id of ids) db.prepare(`UPDATE tasks SET last_notified_at = ? WHERE id = ?`).run(nowIso, id);
          else db.prepare(`UPDATE tasks SET first_alert_sent_at = COALESCE(first_alert_sent_at, ?), last_notified_at = ? WHERE id = ?`).run(nowIso, nowIso, g.taskId);
          db.prepare(`INSERT INTO task_digests (owner_person_id, sent_at, target, task_ids) VALUES (?, ?, ?, ?)`)
            .run(g.ownerId, nowIso, g.target.chatId, JSON.stringify(ids));
        })();
        result.sent++;
        log.info('group task nudge sent', { taskId: g.taskId, tagged: g.target.mentions.length });
      } catch (err) {
        result.failed++;
        result.ok = false;
        log.error('group task nudge sent but state write failed', { taskId: g.taskId, err });
      }
    }
  } catch (err) {
    result.ok = false;
    log.error('task nudge run crashed', { err });
  }
  return result;
}

/** Deletes assistant_messages and whatsapp_inbox rows older than 30 days. */
export function purgeAssistantMessages(db: DB, now: Date): void {
  const cutoff = new Date(now.getTime() - 30 * 24 * 3600_000).toISOString();
  db.prepare(`DELETE FROM whatsapp_inbox WHERE received_at < ?`).run(cutoff);
  db.prepare(`DELETE FROM assistant_messages WHERE created_at < ?`).run(cutoff);
}

// ---------- "added you / removed you" messages ----------

const NOTICE_MAX_ATTEMPTS = 10;
const NOTICE_MAX_AGE_MS = 48 * 3600_000;

/** Who made the change, as a name ("Ravi Kumar"); the email's first part when they have no person row. */
function actorName(db: DB, email: string): string {
  const r = db.prepare(`SELECT name FROM people WHERE email = ?`).get(email.toLowerCase()) as { name: string } | undefined;
  return r?.name ?? (email.split('@')[0] || email);
}

/** The message for one notice. Private tasks never show their title (same rule as nudges). */
export function noticeMessage(kind: 'added' | 'removed', actor: string, task: TaskRow, now: Date, who: string, assigned = false): string {
  const tag = who ? ` ${who}` : '';
  if (kind === 'removed') return [`*${oneLine(actor)} removed you from a task*${tag}`, '', `*${shownTitle(task)}*`].join('\n');
  const due = task.dueAt ? dueLine(task.dueAt, now) : 'No due date';
  return [`*${oneLine(actor)} ${assigned ? 'assigned you a task' : 'added you to a task'}*${tag}`, '', `*${shownTitle(task)}*`, `_${due}_`].join('\n');
}

/**
 * Sends queued notices to each person's usual nudge destination (their group tag or DM), right away (quiet hours do
 * not hold these back). A notice is marked sent only after WhatsApp accepts it; failures are retried every minute
 * (up to 10 times, within 48 hours). Notices for deleted tasks, deactivated people or people without a target are skipped.
 */
export async function sendShareNotices(db: DB, deps: NudgeDeps, now: Date, settings: DigestSettings): Promise<number> {
  const rows = db.prepare(`SELECT * FROM task_share_notices WHERE status = 'pending' ORDER BY id LIMIT 50`).all() as
    { id: number; task_id: string; person_id: number; kind: 'added' | 'removed'; actor: string; created_at: string; attempts: number; assigned: number }[];
  const finish = db.prepare(`UPDATE task_share_notices SET status = ?, done_at = ?, last_error = ? WHERE id = ?`);
  const retry = db.prepare(`UPDATE task_share_notices SET attempts = attempts + 1, last_error = ? WHERE id = ?`);
  const nowIso = now.toISOString();
  let sent = 0;
  for (const n of rows) {
    if (now.getTime() - Date.parse(n.created_at) > NOTICE_MAX_AGE_MS) { finish.run('failed', nowIso, 'too old', n.id); continue; }
    const task = getTask(db, n.task_id);
    const pr = db.prepare(`SELECT * FROM people WHERE id = ?`).get(n.person_id) as PersonDbRow | undefined;
    const person = pr ? toPerson(pr) : undefined;
    if (!task || task.deletedAt !== null) { finish.run('skipped', nowIso, 'task deleted', n.id); continue; }
    if (!person || !person.active) { finish.run('skipped', nowIso, 'person inactive', n.id); continue; }
    // still on the task for "added" (and still off it for "removed"); a later change may have reversed it
    // "assigned you" is for the owner; "added"/"removed" for people on it (a later change may have reversed it)
    const onIt = n.assigned ? task.ownerPersonId === person.id : task.assignees.includes(person.id);
    if ((n.kind === 'added') !== onIt) { finish.run('skipped', nowIso, 'changed again', n.id); continue; }
    const t = targetFor(person, settings);
    if ('skip' in t) { finish.run('skipped', nowIso, t.skip, n.id); log.warn('share notice skipped: no target', { personId: person.id, reason: t.skip }); continue; }
    const text = noticeMessage(n.kind, actorName(db, n.actor), task, now, t.who, n.assigned === 1);
    try {
      if (t.target.type === 'dm') await deps.whatsapp.sendDirectMessage(t.target.chatId, text);
      else await deps.whatsapp.sendGroupMessage(t.target.chatId, text, t.target.mentions);
      finish.run('sent', nowIso, null, n.id);
      sent += 1;
      log.info('share notice sent', { kind: n.kind, personId: person.id, target: t.target.type });
    } catch (err) {
      const msg = err instanceof Error ? err.message.replace(/[\w.+-]+@[\w.-]+/g, '<email>').slice(0, 200) : String(err);
      if (n.attempts + 1 >= NOTICE_MAX_ATTEMPTS) { finish.run('failed', nowIso, msg, n.id); log.error('share notice gave up', { personId: person.id, err: msg }); }
      else retry.run(msg, n.id);
    }
  }
  return sent;
}

// ---------- task updates: a direct message to everyone involved ----------

const UPDATE_TEXT_MAX = 700;

/** The direct message for a new update or reply. Private tasks never show their title or the text. */
export function updateMessage(u: { authorName: string; body: string; isReply: boolean; photos: number; mentioned?: boolean }, task: Pick<TaskRow, 'title' | 'private'>): string {
  const who = oneLine(u.authorName);
  const what = u.mentioned ? `mentioned you in ${u.isReply ? 'a reply' : 'an update'}` : u.isReply ? 'replied' : 'posted an update';
  if (task.private) return [`*${who} ${u.mentioned ? what : u.isReply ? 'replied' : 'posted an update'} on a private task*`, '', 'Open Pushup Nudge to read it.'].join('\n');
  const text = u.body.length > UPDATE_TEXT_MAX ? `${u.body.slice(0, UPDATE_TEXT_MAX)}…` : u.body;
  const lines = [`*${who} ${what}*`, `*${oneLine(task.title)}*`, '', text];
  if (u.photos) lines.push('', `_${u.photos === 1 ? '1 photo' : `${u.photos} photos`} in the app_`);
  return lines.join('\n');
}

/**
 * Sends queued update notices as direct WhatsApp messages (to the person's number, whatever their usual target),
 * right away. Marked sent only after WhatsApp accepts; failures retry every minute (up to 10 times within 48 hours).
 * Skipped when the update or task was deleted, the person is inactive, has no number, or is no longer on the task.
 */
export async function sendUpdateNotices(db: DB, deps: NudgeDeps, now: Date): Promise<number> {
  const rows = db.prepare(
    `SELECT n.id, n.person_id, n.created_at, n.attempts, n.mentioned, u.id AS update_id, u.task_id, u.parent_id, u.author_name, u.body, u.deleted_at
     FROM task_update_notices n JOIN task_updates u ON u.id = n.update_id WHERE n.status = 'pending' ORDER BY n.id LIMIT 50`,
  ).all() as { id: number; person_id: number; created_at: string; attempts: number; mentioned: number; update_id: string; task_id: string; parent_id: string | null; author_name: string; body: string; deleted_at: string | null }[];
  const finish = db.prepare(`UPDATE task_update_notices SET status = ?, done_at = ?, last_error = ? WHERE id = ?`);
  const retry = db.prepare(`UPDATE task_update_notices SET attempts = attempts + 1, last_error = ? WHERE id = ?`);
  const nowIso = now.toISOString();
  let sent = 0;
  for (const n of rows) {
    if (now.getTime() - Date.parse(n.created_at) > NOTICE_MAX_AGE_MS) { finish.run('failed', nowIso, 'too old', n.id); continue; }
    if (n.deleted_at) { finish.run('skipped', nowIso, 'update deleted', n.id); continue; }
    const task = getTask(db, n.task_id);
    if (!task || task.deletedAt !== null) { finish.run('skipped', nowIso, 'task deleted', n.id); continue; }
    const pr = db.prepare(`SELECT * FROM people WHERE id = ?`).get(n.person_id) as PersonDbRow | undefined;
    const person = pr ? toPerson(pr) : undefined;
    if (!person || !person.active) { finish.run('skipped', nowIso, 'person inactive', n.id); continue; }
    if (person.id !== task.ownerPersonId && !task.assignees.includes(person.id)) { finish.run('skipped', nowIso, 'no longer on the task', n.id); continue; }
    if (!person.whatsapp) { finish.run('skipped', nowIso, 'no whatsapp number', n.id); continue; }
    const photos = (db.prepare(`SELECT COUNT(*) AS c FROM task_images WHERE update_id = ? AND deleted_at IS NULL`).get(n.update_id) as { c: number }).c;
    const text = updateMessage({ authorName: n.author_name, body: n.body, isReply: !!n.parent_id, photos, mentioned: n.mentioned === 1 }, task);
    try {
      await deps.whatsapp.sendDirectMessage(`${person.whatsapp}@c.us`, text);
      finish.run('sent', nowIso, null, n.id);
      sent += 1;
      log.info('update notice sent', { personId: person.id, reply: !!n.parent_id });
    } catch (err) {
      const msg = err instanceof Error ? err.message.replace(/[\w.+-]+@[\w.-]+/g, '<email>').slice(0, 200) : String(err);
      if (n.attempts + 1 >= NOTICE_MAX_ATTEMPTS) { finish.run('failed', nowIso, msg, n.id); log.error('update notice gave up', { personId: person.id, err: msg }); }
      else retry.run(msg, n.id);
    }
  }
  return sent;
}
