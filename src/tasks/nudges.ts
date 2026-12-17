// The Nudge engine: decides which owners get a WhatsApp digest now (pure computeDigests) and sends them
// (runTaskNudges). State is written only after WAHA accepts a message, so a failure retries next minute.

import type { DB } from '../db.js';
import { logger } from '../logger.js';
import { type PersonDbRow, type PersonRow, toPerson } from '../people.js';
import type { WhatsApp } from '../whatsapp.js';
import { getTaskSettings, REMIND_BEFORE_MINUTES, type TaskSettings } from './settings.js';
import { advanceMissedRepeats, getTask, type TaskDbRow, type TaskRow, toTask, withAssignees } from './store.js';

const log = logger.child({ module: 'task-nudges' });

export const MAX_LISTED = 20;
export const WARN_EVERY_MS = 3600_000;
const IST_OFFSET_MIN = 330;

export interface NudgeState {
  nextDigestAt: string | null; lastDigestAt: string | null; lastDailyAt?: string | null;
  /** Standup chats already sent for a slot ("<slot>|<chat id>"), so a retry sends only the ones that failed. */
  dailySent?: readonly string[];
}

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
  /** Standup only: the start/end-of-day slot (UTC) this list is for; recorded as last_daily_at once every chat went out. */
  slotAt?: string;
}

/** The settings that apply to one person: their own timing and quiet hours where set, else the team default. */
export function effectiveSettings<S extends TaskSettings>(p: PersonRow, s: S): S {
  return {
    ...s, leadMinutes: p.leadMinutes ?? s.leadMinutes, repeatMinutes: p.repeatMinutes ?? s.repeatMinutes, quietHours: p.quietHours ?? s.quietHours,
    schedule: p.nudgeSchedule ?? s.schedule, dailyDigest: p.dailyDigest ?? s.dailyDigest, dailyTimes: p.dailyTimes ?? s.dailyTimes,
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
    if (es.schedule !== 'due') continue; // 'before': computeBeforeReminders (the standup is computeDailyDigests)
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

// ---------- the standup (start and end of day, on top of the per-task reminders) ----------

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
/** For someone never sent a standup (just switched on, or a new deploy), only a slot this recent is sent. */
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

/** Whether `slot` should be handled now, given when this person last had one. */
export function dailySlotDue(now: Date, slot: DailySlot, lastAt: string | null | undefined): boolean {
  const last = lastAt ? Date.parse(lastAt) : null;
  if (last !== null && last >= slot.at.getTime()) return false;
  // full grace only for someone whose previous slot was handled; a stale or missing record never sends a late one
  const grace = last !== null && last >= slot.prevAt.getTime() ? DAILY_GRACE_MS : DAILY_FIRST_GRACE_MS;
  return now.getTime() - slot.at.getTime() <= grace;
}

/**
 * Listed in the standup: open, not deleted, not snoozed now, and either overdue / due before the end of the slot's
 * day, or without a due date. Tasks due on later days are left out so the list stays short.
 */
export function inDailyList(t: TaskRow, now: Date, slot: DailySlot): boolean {
  if (t.status === 'done' || t.deletedAt !== null) return false;
  if (t.dueAt !== null && Date.parse(t.dueAt) >= slot.dayEnd.getTime()) return false;
  return t.snoozedUntil === null || Date.parse(t.snoozedUntil) <= now.getTime();
}

/** Standup order: overdue and today's by due time, then tasks without a date (oldest first). */
const standupOrder = (a: TaskRow, b: TaskRow) => (a.dueAt === null ? 1 : 0) - (b.dueAt === null ? 1 : 0)
  || (a.dueAt && b.dueAt ? Date.parse(a.dueAt) - Date.parse(b.dueAt) : 0) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);

/**
 * The standup message: a header, then the tasks in sections (Overdue, Today, No due date), numbered across sections.
 * `kind` 'upcoming' is only for previews when nothing is pending today.
 */
function buildDailyMessage(kind: DailySlotKind | 'upcoming', tasks: TaskRow[], now: Date, who: string): string {
  const tag = who ? ` ${who}` : '';
  const n = tasks.length;
  const word = n === 1 ? 'task' : 'tasks';
  const head = kind === 'start' ? `*☀️ Morning standup: ${n} pending ${word}*${tag}`
    : kind === 'end' ? `*🌙 Evening check-in: ${n} ${word} still pending*${tag}`
    : `*Coming up: ${n} ${word}*${tag}`;
  const lines = [head];
  const section = (t: TaskRow) => (t.dueAt === null ? 'No due date' : Date.parse(t.dueAt) <= now.getTime() ? 'Overdue' : kind === 'upcoming' ? 'Coming up' : 'Today');
  let current = '';
  tasks.slice(0, MAX_LISTED).forEach((t, i) => {
    const sec = section(t);
    if (sec !== current) { lines.push('', `_${sec}_`); current = sec; }
    lines.push(`*${i + 1}. ${shownTitle(t)}*`);
    if (t.dueAt) lines.push(`_${dueLine(t.dueAt, now)}_`);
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
 * Pure: the standup lists to send at `now`, for everyone with the standup on (whatever their per-task reminders).
 * One per person (per chat) when their latest slot has not been handled yet and is recent enough, outside their quiet
 * hours. Lists every open task they own or are on that is overdue, due today or has no date (overdue first). Tasks set
 * to "Personal" go to their DM; everything else (tasks set to a group too) to their own place. `tasksByPerson` holds
 * every open task of each person, dated or not, whatever its destination.
 */
export function computeDailyDigests(
  now: Date,
  people: readonly PersonRow[],
  tasksByPerson: ReadonlyMap<number, readonly TaskRow[]>,
  nudgeStateByOwner: ReadonlyMap<number, NudgeState>,
  settings: DigestSettings,
  onSkip?: (ownerId: number, reason: string) => void,
): DailyRun {
  const out: DailyRun = { digests: [], emptySlots: [] };
  for (const p of people) {
    if (!p.active) continue;
    const es = effectiveSettings(p, settings);
    if (!es.dailyDigest) continue;
    const slot = latestDailySlot(now, es.dailyTimes);
    const st = nudgeStateByOwner.get(p.id);
    if (!dailySlotDue(now, slot, st?.lastDailyAt)) continue;
    if (inQuietHours(now, es.quietHours)) continue;
    const listed = (tasksByPerson.get(p.id) ?? []).filter((t) => inDailyList(t, now, slot)).sort(standupOrder);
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
      // a chat already sent for this slot (another chat of the same standup failed and is being retried) is not resent
      if (st?.dailySent?.includes(`${slotAt}|${resolved.target.chatId}`)) continue;
      out.digests.push({
        ownerId: p.id,
        taskIds: tasks.map((t) => t.id),
        newTaskIds: [], // the standup never touches the per-task alert state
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
  for (const t of tasks) {
    if (t.notifyTarget !== 'group' || !t.notifyGroupId) continue;
    const owner = peopleById.get(t.ownerPersonId);
    if (!owner || !owner.active) continue;
    const es = effectiveSettings(owner, settings);
    if (es.schedule === 'before') continue; // computeBeforeReminders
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
  return out;
}

// ---------- 'before' schedule: 1 hour and 10 minutes before each task ----------

export interface BeforeReminder {
  taskId: string;
  ownerId: number;
  /** The recipient: a person, or 0 for the task's WhatsApp group. */
  personId: number;
  dueAt: string;
  /** The reminders this message covers (a late one covers the earlier one it replaces too). */
  offsets: number[];
  target: DigestTarget;
  message: string;
}

/** Which of the 'before' reminders is due at `now` for a task due at `dueAt`: the smallest window it is in, or null. */
export function beforeWindow(dueAt: string, now: Date): number | null {
  const left = Date.parse(dueAt) - now.getTime();
  if (left <= 0) return null; // overdue: no more reminders
  const inside = REMIND_BEFORE_MINUTES.filter((m) => left <= m * 60_000);
  return inside.length ? inside[inside.length - 1]! : null;
}
export const reminderKey = (taskId: string, personId: number, dueAt: string, offset: number) => `${taskId}|${personId}|${dueAt}|${offset}`;

/**
 * Pure: the per-task reminders to send at `now` for people on the 'before' schedule. Each message is about ONE task.
 * A task gets a reminder when it is within 1 hour of its due time and again within 10 minutes, once each (keys in
 * `sent` include the due time, so a new due time starts over). A task first seen inside a window (made late, or
 * after quiet hours / a snooze) gets one reminder at once for the window it is in. Nothing after the due time.
 * Recipients: the task's group (when it is set to a group; the owner's schedule and quiet hours decide), else the
 * owner and everyone on it who is on this schedule, each to their own place (or their DM for "Personal" tasks).
 */
export function computeBeforeReminders(
  now: Date,
  tasks: readonly TaskRow[],
  peopleById: ReadonlyMap<number, PersonRow>,
  settings: DigestSettings,
  sent: ReadonlySet<string>,
  onSkip?: (personId: number, reason: string) => void,
): BeforeReminder[] {
  const out: BeforeReminder[] = [];
  const numbersOf = (t: TaskRow) => [...new Set([t.ownerPersonId, ...t.assignees].map((id) => peopleById.get(id))
    .filter((p) => p && p.active && p.whatsapp).map((p) => p!.whatsapp!))];
  for (const t of tasks) {
    if (t.status === 'done' || t.deletedAt !== null || !t.dueAt) continue;
    if (t.snoozedUntil && Date.parse(t.snoozedUntil) > now.getTime()) continue;
    const offset = beforeWindow(t.dueAt, now);
    if (offset === null) continue;
    const owner = peopleById.get(t.ownerPersonId);
    if (!owner || !owner.active) continue;
    const covers = REMIND_BEFORE_MINUTES.filter((m) => m >= offset);
    const push = (personId: number, target: DigestTarget, who: string) => {
      if (sent.has(reminderKey(t.id, personId, t.dueAt!, offset))) return;
      out.push({ taskId: t.id, ownerId: t.ownerPersonId, personId, dueAt: t.dueAt!, offsets: covers, target, message: buildMessage([t], now, who) });
    };
    if (t.notifyTarget === 'group' && t.notifyGroupId) {
      const es = effectiveSettings(owner, settings);
      if (es.schedule !== 'before' || inQuietHours(now, es.quietHours)) continue;
      const nums = numbersOf(t);
      push(0, { type: 'group', chatId: t.notifyGroupId, mentions: nums }, nums.map((n) => `@${n}`).join(' '));
      continue;
    }
    for (const pid of [...new Set([t.ownerPersonId, ...t.assignees])]) {
      const p = peopleById.get(pid);
      if (!p || !p.active) continue;
      const es = effectiveSettings(p, settings);
      if (es.schedule !== 'before' || inQuietHours(now, es.quietHours)) continue;
      const r = t.notifyTarget === 'dm' ? dmTargetFor(p) : targetFor(p, settings);
      if ('skip' in r) { onSkip?.(p.id, r.skip); continue; }
      push(p.id, r.target, r.who);
    }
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
export function previewDigest(person: PersonRow, tasks: readonly TaskRow[], now: Date, settings: DigestSettings, kind: 'reminder' | 'standup' = 'reminder'): DigestPreview {
  const resolved = targetFor(person, settings);
  if ('skip' in resolved) return { ok: false, reason: 'no_target', detail: resolved.skip };
  const byDue = byDueThenCreated;
  const es = effectiveSettings(person, settings);
  if (kind === 'standup') return previewStandup(resolved, tasks, now, es);
  if (es.schedule === 'before') {
    // one task per message: the next one coming up (else the most recently overdue), as its reminder would read
    const open = tasks.filter((t) => t.status !== 'done' && t.deletedAt === null && t.dueAt !== null).sort(byDue);
    const next = open.find((t) => Date.parse(t.dueAt!) > now.getTime()) ?? open[open.length - 1];
    if (!next) return { ok: false, reason: 'no_tasks' };
    const mode: PreviewMode = beforeWindow(next.dueAt!, now) !== null ? 'due' : 'upcoming';
    return { ok: true, mode, target: resolved.target, message: buildMessage([next], now, resolved.who), taskIds: [next.id] };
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

/** The standup this person would get now: the evening one once today's end of day has passed, else the morning one. */
function previewStandup(resolved: { target: DigestTarget; who: string }, tasks: readonly TaskRow[], now: Date, es: TaskSettings): DigestPreview {
  const slot = latestDailySlot(now, es.dailyTimes);
  const today = istMidnight(now);
  const shown = { ...slot, dayEnd: new Date(today + DAY_MS) };
  // before today's start of day the latest slot is yesterday's end: preview the morning message instead
  const kind: DailySlotKind = slot.at.getTime() < today ? 'start' : slot.kind;
  const listed = tasks.filter((t) => inDailyList(t, now, shown)).sort(standupOrder);
  if (listed.length > 0) return { ok: true, mode: 'due', target: resolved.target, message: buildDailyMessage(kind, listed, now, resolved.who), taskIds: listed.map((t) => t.id) };
  const upcoming = tasks.filter((t) => t.status !== 'done' && t.deletedAt === null && t.dueAt !== null).sort(byDueThenCreated);
  if (upcoming.length === 0) return { ok: false, reason: 'no_tasks' };
  return { ok: true, mode: 'upcoming', target: resolved.target, message: buildDailyMessage('upcoming', upcoming, now, resolved.who), taskIds: upcoming.map((t) => t.id) };
}

// ---------- the job ----------

const parseSent = (raw: string | null): string[] => {
  if (!raw) return [];
  try { const v = JSON.parse(raw); return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []; } catch { return []; }
};

/** Every open task of each active person for the standup: the ones they own and the ones they are on, dated or not, any destination. */
function standupTasks(db: DB): Map<number, TaskRow[]> {
  const out = new Map<number, TaskRow[]>();
  const add = (pid: number, t: TaskRow) => (out.get(pid) ?? out.set(pid, []).get(pid)!).push(t);
  const owned = db.prepare(
    `SELECT t.* FROM tasks t JOIN people p ON p.id = t.owner_person_id
     WHERE p.active = 1 AND t.deleted_at IS NULL AND t.status != 'done'`,
  ).all() as TaskDbRow[];
  for (const r of owned) { const t = toTask(r); add(t.ownerPersonId, t); }
  const shared = db.prepare(
    `SELECT t.*, a.person_id AS a_person FROM task_assignees a JOIN tasks t ON t.id = a.task_id JOIN people p ON p.id = a.person_id
     WHERE p.active = 1 AND t.deleted_at IS NULL AND t.status != 'done' AND a.person_id != t.owner_person_id`,
  ).all() as (TaskDbRow & { a_person: number })[];
  for (const r of shared) add(r.a_person, toTask(r));
  return out;
}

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
      // the next occurrence's first nudge: 1 hour before for the 'before' schedule, else the person's lead time
      const leadOf = new Map(people.map((p) => { const es = effectiveSettings(p, settings); return [p.id, es.schedule === 'before' ? REMIND_BEFORE_MINUTES[0] : es.leadMinutes]; }));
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
      (db.prepare(`SELECT owner_person_id, next_digest_at, last_digest_at, last_daily_at, daily_sent FROM task_nudge_state`).all() as
        { owner_person_id: number; next_digest_at: string | null; last_digest_at: string | null; last_daily_at: string | null; daily_sent: string | null }[])
        .map((r) => [r.owner_person_id, { nextDigestAt: r.next_digest_at, lastDigestAt: r.last_digest_at, lastDailyAt: r.last_daily_at, dailySent: parseSent(r.daily_sent) }]),
    );
    const warned = deps.warned ?? defaultWarned;
    const onSkip = (ownerId: number, reason: string) => {
      const last = warned.get(ownerId);
      if (last !== undefined && now.getTime() - last < WARN_EVERY_MS) return;
      warned.set(ownerId, now.getTime());
      log.warn('task nudge skipped: no usable target', { ownerId, reason });
    };
    const daily = computeDailyDigests(now, people, standupTasks(db), state, settings, onSkip);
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
        log.error(d.slotAt ? 'standup send failed; will retry next run' : 'task digest send failed; will retry next run', { ownerId: d.ownerId, tasks: d.taskIds.length, err });
        if (d.slotAt) dailyFailed.add(d.ownerId);
        continue;
      }
      try {
        db.transaction(() => {
          // the alert state belongs to this person: the owner's on the task row, anyone else's on their task_assignees row
          const alert = db.prepare(`UPDATE tasks SET first_alert_sent_at = ? WHERE id = ? AND owner_person_id = ? AND first_alert_sent_at IS NULL`);
          const alertShared = db.prepare(`UPDATE task_assignees SET first_alert_sent_at = ? WHERE task_id = ? AND person_id = ? AND first_alert_sent_at IS NULL`);
          for (const id of d.newTaskIds) { alert.run(nowIso, id, d.ownerId); alertShared.run(nowIso, id, d.ownerId); }
          if (d.slotAt) {
            // standup: the per-task alert state and timers are left alone; this chat is noted as sent for the slot,
            // and last_daily_at is written once every chat of the slot went out (below)
            const cur = parseSent((db.prepare(`SELECT daily_sent FROM task_nudge_state WHERE owner_person_id = ?`).get(d.ownerId) as { daily_sent: string | null } | undefined)?.daily_sent ?? null);
            const sentNow = [...cur.filter((k) => k.startsWith(`${d.slotAt}|`)), `${d.slotAt}|${d.target.chatId}`];
            db.prepare(
              `INSERT INTO task_nudge_state (owner_person_id, daily_sent) VALUES (?, ?)
               ON CONFLICT(owner_person_id) DO UPDATE SET daily_sent = excluded.daily_sent`,
            ).run(d.ownerId, JSON.stringify(sentNow));
          } else {
            const notified = db.prepare(`UPDATE tasks SET last_notified_at = ? WHERE id = ? AND owner_person_id = ?`);
            const notifiedShared = db.prepare(`UPDATE task_assignees SET last_notified_at = ? WHERE task_id = ? AND person_id = ?`);
            for (const id of d.taskIds) { notified.run(nowIso, id, d.ownerId); notifiedShared.run(nowIso, id, d.ownerId); }
            db.prepare(
              `INSERT INTO task_nudge_state (owner_person_id, next_digest_at, last_digest_at) VALUES (?, ?, ?)
               ON CONFLICT(owner_person_id) DO UPDATE SET next_digest_at = excluded.next_digest_at, last_digest_at = excluded.last_digest_at`,
            ).run(d.ownerId, nextIso, nowIso);
          }
          db.prepare(`INSERT INTO task_digests (owner_person_id, sent_at, target, task_ids) VALUES (?, ?, ?, ?)`)
            .run(d.ownerId, nowIso, d.target.chatId, JSON.stringify(d.taskIds));
        })();
        result.sent++;
        log.info(d.slotAt ? 'standup sent' : 'task digest sent', { ownerId: d.ownerId, tasks: d.taskIds.length, target: d.target.type });
      } catch (err) {
        // Sent but not recorded: the next run would resend. Loud, because it means the database is unhealthy.
        result.failed++;
        result.ok = false;
        log.error('task digest sent but state write failed', { ownerId: d.ownerId, err });
        if (d.slotAt) dailyFailed.add(d.ownerId);
      }
    }
    // a standup slot is handled once all its chats went out; otherwise the next run retries only the unsent chats
    // (daily_sent lists the ones that already went out)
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
          db.prepare(`UPDATE tasks SET first_alert_sent_at = COALESCE(first_alert_sent_at, ?), last_notified_at = ? WHERE id = ?`).run(nowIso, nowIso, g.taskId);
          db.prepare(`INSERT INTO task_digests (owner_person_id, sent_at, target, task_ids) VALUES (?, ?, ?, ?)`)
            .run(g.ownerId, nowIso, g.target.chatId, JSON.stringify([g.taskId]));
        })();
        result.sent++;
        log.info('group task nudge sent', { taskId: g.taskId, tagged: g.target.mentions.length });
      } catch (err) {
        result.failed++;
        result.ok = false;
        log.error('group task nudge sent but state write failed', { taskId: g.taskId, err });
      }
    }
    // 'before' schedule: one message per task, 1 hour and 10 minutes before it is due (own guard: a fault here must
    // not hide the other schedules' results)
    try {
      await sendBeforeReminders(db, deps, now, settings, allPeople, result, onSkip);
    } catch (err) {
      result.ok = false;
      log.error('before-due reminders failed', { err });
    }
  } catch (err) {
    result.ok = false;
    log.error('task nudge run crashed', { err });
  }
  return result;
}

/** Loads the tasks coming due within the hour, sends their reminders, and records each only after WhatsApp accepts it. */
async function sendBeforeReminders(db: DB, deps: NudgeDeps, now: Date, settings: DigestSettings, people: ReadonlyMap<number, PersonRow>,
  result: NudgeRunResult, onSkip: (personId: number, reason: string) => void): Promise<void> {
  const nowIso = now.toISOString();
  const horizon = new Date(now.getTime() + REMIND_BEFORE_MINUTES[0] * 60_000).toISOString();
  const rows = db.prepare(
    `SELECT t.* FROM tasks t JOIN people p ON p.id = t.owner_person_id
     WHERE p.active = 1 AND t.deleted_at IS NULL AND t.status != 'done' AND t.due_at IS NOT NULL AND t.due_at > ? AND t.due_at <= ?`,
  ).all(nowIso, horizon) as TaskDbRow[];
  if (!rows.length) return;
  const tasks = withAssignees(db, rows.map(toTask));
  const sent = new Set<string>();
  const q = db.prepare(`SELECT person_id, offset_min FROM task_reminders_sent WHERE task_id = ? AND due_at = ?`);
  for (const t of tasks) for (const r of q.all(t.id, t.dueAt) as { person_id: number; offset_min: number }[]) sent.add(reminderKey(t.id, r.person_id, t.dueAt!, r.offset_min));
  for (const r of computeBeforeReminders(now, tasks, people, settings, sent, onSkip)) {
    result.digests++;
    try {
      if (r.target.type === 'dm') await deps.whatsapp.sendDirectMessage(r.target.chatId, r.message);
      else await deps.whatsapp.sendGroupMessage(r.target.chatId, r.message, r.target.mentions);
    } catch (err) {
      result.failed++;
      result.ok = false;
      log.error('task reminder send failed; will retry next run', { taskId: r.taskId, personId: r.personId, err });
      continue;
    }
    try {
      db.transaction(() => {
        const ins = db.prepare(`INSERT OR IGNORE INTO task_reminders_sent (task_id, person_id, due_at, offset_min, sent_at) VALUES (?, ?, ?, ?, ?)`);
        for (const o of r.offsets) ins.run(r.taskId, r.personId, r.dueAt, o, nowIso);
        if (r.personId === 0 || r.personId === r.ownerId) db.prepare(`UPDATE tasks SET last_notified_at = ? WHERE id = ?`).run(nowIso, r.taskId);
        else db.prepare(`UPDATE task_assignees SET last_notified_at = ? WHERE task_id = ? AND person_id = ?`).run(nowIso, r.taskId, r.personId);
        db.prepare(`INSERT INTO task_digests (owner_person_id, sent_at, target, task_ids) VALUES (?, ?, ?, ?)`)
          .run(r.personId || r.ownerId, nowIso, r.target.chatId, JSON.stringify([r.taskId]));
      })();
      result.sent++;
      log.info('task reminder sent', { taskId: r.taskId, personId: r.personId, before: Math.min(...r.offsets), target: r.target.type });
    } catch (err) {
      result.failed++;
      result.ok = false;
      log.error('task reminder sent but state write failed', { taskId: r.taskId, err });
    }
  }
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
