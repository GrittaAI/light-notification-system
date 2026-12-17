// Task repository: validation, optimistic versioning, the single place that re-arms alerts, and activity rows.
// Access checks happen in the API layer (access.ts) before these functions are called.

import { currentSource, sourceDetails } from './source.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { DB } from '../db.js';
import { parseOrThrow, StoreError } from '../store-errors.js';
import { nextOccurrence, type RepeatRule, repeatSchema } from './repeat.js';

export type TaskStatus = 'todo' | 'in_progress' | 'done';
export type TaskPriority = 'low' | 'medium' | 'high' | 'urgent';
export interface ChecklistItem { id: string; text: string; done: boolean }

export interface TaskRow {
  id: string;
  ownerPersonId: number;
  title: string;
  notes: string;
  status: TaskStatus;
  priority: TaskPriority;
  dueAt: string | null;
  checklist: ChecklistItem[];
  snoozedUntil: string | null;
  completedAt: string | null;
  firstAlertSentAt: string | null;
  lastNotifiedAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  version: number;
  deletedAt: string | null;
  /** People on the task besides the owner (shared task). */
  assignees: number[];
  /** Only the owner, people on the task and the superadmin see it; nudges hide the title. */
  private: boolean;
  /** Repeat rule (needs dueAt): done keeps a done copy and moves the task to its next date. */
  repeat: RepeatRule | null;
  /** On the done copy of one occurrence: the repeating task it came from. */
  repeatOf: string | null;
  /** Reference photos (metadata; the bytes are served by GET .../images/:id). */
  images: TaskImage[];
  /** The creator's name (from createdBy), for "Created by" in the app. */
  createdByName: string | null;
  /** Made through an AI connection: its name (e.g. "Ravi's Claude"); null when made in the app. */
  createdVia: string | null;
  /** Who asked the AI to make it, as the AI reported it (not verified); null when not given. */
  requestedBy: string | null;
  /** Where this task's nudges go: null = each person's own setting; 'group' = one message in notifyGroupId tagging
   *  everyone on the task (nobody gets it personally); 'dm' = a direct message to each person on the task. */
  notifyTarget: 'group' | 'dm' | null;
  notifyGroupId: string | null;
  /** Who gave this task to its owner (assigned when creating, or handed over), and when; null when the owner made it. */
  assignedBy: string | null;
  assignedByName: string | null;
  assignedAt: string | null;
}

export interface TaskImage { id: string; width: number | null; height: number | null; createdAt: string }

export interface TaskDbRow {
  id: string; owner_person_id: number; title: string; notes: string; status: TaskStatus; priority: TaskPriority;
  due_at: string | null; checklist_json: string; snoozed_until: string | null; completed_at: string | null;
  first_alert_sent_at: string | null; last_notified_at: string | null; created_by: string; created_at: string;
  updated_at: string; version: number; deleted_at: string | null; private: number;
  repeat: string | null; repeat_of: string | null; notify_target: string | null; notify_group_id: string | null;
  assigned_by: string | null; assigned_at: string | null;
  created_via?: string | null; requested_by?: string | null;
}

export function toTask(r: TaskDbRow): TaskRow {
  let checklist: ChecklistItem[] = [];
  try { checklist = JSON.parse(r.checklist_json) as ChecklistItem[]; } catch { /* corrupt: show empty */ }
  let repeat: RepeatRule | null = null;
  try { repeat = r.repeat ? (JSON.parse(r.repeat) as RepeatRule) : null; } catch { /* corrupt: not repeating */ }
  return {
    id: r.id, ownerPersonId: r.owner_person_id, title: r.title, notes: r.notes, status: r.status, priority: r.priority,
    dueAt: r.due_at, checklist, snoozedUntil: r.snoozed_until, completedAt: r.completed_at,
    firstAlertSentAt: r.first_alert_sent_at, lastNotifiedAt: r.last_notified_at, createdBy: r.created_by,
    createdAt: r.created_at, updatedAt: r.updated_at, version: r.version, deletedAt: r.deleted_at, assignees: [], private: r.private === 1, repeat, repeatOf: r.repeat_of ?? null, images: [], createdByName: null,
    notifyTarget: r.notify_target === 'group' || r.notify_target === 'dm' ? r.notify_target : null, notifyGroupId: r.notify_group_id ?? null,
    assignedBy: r.assigned_by ?? null, assignedByName: null, assignedAt: r.assigned_at ?? null,
    createdVia: r.created_via ?? null, requestedBy: r.requested_by ?? null,
  };
}

/** Fills `assignees` and `images` for the given tasks (one query each per 500 tasks). */
export function withAssignees(db: DB, tasks: TaskRow[]): TaskRow[] {
  if (tasks.length === 0) return tasks;
  const byTask = new Map<string, number[]>();
  const imgs = new Map<string, TaskImage[]>();
  const ids = tasks.map((t) => t.id);
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const marks = chunk.map(() => '?').join(',');
    const rows = db.prepare(`SELECT task_id, person_id FROM task_assignees WHERE task_id IN (${marks}) ORDER BY added_at, person_id`)
      .all(...chunk) as { task_id: string; person_id: number }[];
    for (const r of rows) (byTask.get(r.task_id) ?? byTask.set(r.task_id, []).get(r.task_id)!).push(r.person_id);
    const irows = db.prepare(`SELECT id, task_id, width, height, created_at FROM task_images WHERE task_id IN (${marks}) AND deleted_at IS NULL AND update_id IS NULL ORDER BY created_at, id`)
      .all(...chunk) as { id: string; task_id: string; width: number | null; height: number | null; created_at: string }[];
    for (const r of irows) (imgs.get(r.task_id) ?? imgs.set(r.task_id, []).get(r.task_id)!).push({ id: r.id, width: r.width, height: r.height, createdAt: r.created_at });
  }
  const emails = [...new Set(tasks.flatMap((t) => [t.createdBy.toLowerCase(), ...(t.assignedBy ? [t.assignedBy.toLowerCase()] : [])]))];
  const names = new Map<string, string>();
  for (let i = 0; i < emails.length; i += 500) {
    const chunk = emails.slice(i, i + 500);
    for (const r of db.prepare(`SELECT email, name FROM people WHERE email IN (${chunk.map(() => '?').join(',')})`).all(...chunk) as { email: string; name: string }[]) names.set(r.email, r.name);
  }
  return tasks.map((t) => ({ ...t, assignees: byTask.get(t.id) ?? [], images: imgs.get(t.id) ?? [], createdByName: names.get(t.createdBy.toLowerCase()) ?? null,
    assignedByName: t.assignedBy ? names.get(t.assignedBy.toLowerCase()) ?? (t.assignedBy.split('@')[0] || null) : null }));
}

export const isAssignee = (db: DB, taskId: string, personId: number | null): boolean =>
  personId !== null && !!db.prepare(`SELECT 1 FROM task_assignees WHERE task_id = ? AND person_id = ?`).get(taskId, personId);

/** What the API returns: no internal alert bookkeeping; deleted tasks carry deleted:true. */
export function publicTask(t: TaskRow) {
  const { firstAlertSentAt: _a, deletedAt, ...rest } = t;
  void _a;
  return { ...rest, deleted: deletedAt !== null };
}

// ---------- validation ----------

export const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const isoDate = z
  .string()
  .refine((v) => !Number.isNaN(Date.parse(v)), 'Pick a valid date and time')
  .transform((v) => new Date(v).toISOString());

const checklistSchema = z
  .array(z.object({
    id: z.string().trim().min(1).max(64),
    text: z.string().max(300, 'Use at most 300 characters'),
    done: z.boolean({ error: 'Check or uncheck the item' }),
  }))
  .max(100, 'Use at most 100 items');

export const taskInputSchema = z.object({
  ownerPersonId: z.number().int().positive().optional(),
  title: z.string({ error: 'Enter a title' }).trim().min(1, 'Enter a title').max(200, 'Use at most 200 characters'),
  notes: z.string().max(10_000, 'Use at most 10000 characters').optional(),
  status: z.enum(['todo', 'in_progress', 'done']).optional(),
  priority: z.enum(['low', 'medium', 'high', 'urgent']).optional(),
  dueAt: isoDate.nullable().optional(),
  checklist: checklistSchema.optional(),
  /** People on the task besides the owner (replaces the list). */
  assignees: z.array(z.number().int().positive(), { error: 'Choose people from the team' }).max(20, 'Add at most 20 people').optional(),
  /** Private: only the owner, people on the task and the superadmin see it. */
  private: z.boolean({ error: 'Turn private on or off' }).optional(),
  /** Repeat rule, or null to stop repeating. Needs a due time. */
  repeat: repeatSchema.nullable().optional(),
  /** Where this task's nudges go: default (each person's own setting), group (needs notifyGroupId) or dm. */
  notifyTarget: z.enum(['default', 'group', 'dm'], { error: 'Choose where this task is announced' }).optional()
    .transform((v) => (v === undefined ? undefined : v === 'default' ? null : v)),
  notifyGroupId: z.string().trim().regex(/^[\w-]+@g\.us$/, 'Choose a WhatsApp group').nullable().optional(),
  baseVersion: z.number().int().min(1).optional(),
  /** Only `false` is accepted: it undeletes a soft-deleted task. Use DELETE to delete. */
  deleted: z.literal(false, { error: 'Use the delete action to delete a task' }).optional(),
});
export type TaskInput = z.output<typeof taskInputSchema>;

export const snoozeSchema = z.object({ minutes: z.number({ error: 'Choose between 15 minutes and 7 days' }).int('Choose between 15 minutes and 7 days').min(15, 'Choose between 15 minutes and 7 days').max(10_080, 'Choose between 15 minutes and 7 days') });

export function parseTaskInput(input: unknown): TaskInput {
  return parseOrThrow(taskInputSchema, input);
}

// ---------- reads ----------

export function getTask(db: DB, id: string): TaskRow | undefined {
  const r = db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(id) as TaskDbRow | undefined;
  return r && withAssignees(db, [toTask(r)])[0];
}

/** Tasks of the given owners. With `since`: everything changed at or after it, soft-deleted included. Otherwise non-deleted only. */
export function listTasks(db: DB, ownerIds: number[], since?: string): TaskRow[] {
  if (ownerIds.length === 0) return [];
  const marks = ownerIds.map(() => '?').join(',');
  // >= (not >): an update in the same millisecond as the client's last serverTime must not be missed; the client upserts by id.
  const sql = since
    ? `SELECT * FROM tasks WHERE owner_person_id IN (${marks}) AND updated_at >= ? ORDER BY updated_at, id`
    : `SELECT * FROM tasks WHERE owner_person_id IN (${marks}) AND deleted_at IS NULL ORDER BY COALESCE(due_at, '9999'), created_at, id`;
  const rows = db.prepare(sql).all(...ownerIds, ...(since ? [since] : [])) as TaskDbRow[];
  return withAssignees(db, rows.map(toTask));
}

/** Tasks shared with this person (they are on it, not the owner). Same `since` rules as listTasks. */
export function listAssigned(db: DB, personId: number, since?: string): TaskRow[] {
  const sql = since
    ? `SELECT t.* FROM tasks t JOIN task_assignees a ON a.task_id = t.id WHERE a.person_id = ? AND t.updated_at >= ? ORDER BY t.updated_at, t.id`
    : `SELECT t.* FROM tasks t JOIN task_assignees a ON a.task_id = t.id WHERE a.person_id = ? AND t.deleted_at IS NULL ORDER BY COALESCE(t.due_at, '9999'), t.created_at, t.id`;
  const rows = db.prepare(sql).all(personId, ...(since ? [since] : [])) as TaskDbRow[];
  return withAssignees(db, rows.map(toTask));
}

/** Ids of the (non-deleted) tasks shared with this person: the app drops local copies of tasks it was taken off. */
export const assignedTaskIds = (db: DB, personId: number): string[] =>
  (db.prepare(`SELECT a.task_id FROM task_assignees a JOIN tasks t ON t.id = a.task_id WHERE a.person_id = ? AND t.deleted_at IS NULL`).all(personId) as { task_id: string }[]).map((r) => r.task_id);

export function listActivity(db: DB, taskId: string, limit = 200) {
  return (db.prepare(`SELECT id, at, actor, action, details FROM task_activity WHERE task_id = ? ORDER BY id DESC LIMIT ?`)
    .all(taskId, limit) as { id: number; at: string; actor: string; action: string; details: string }[])
    .map((r) => ({ ...r, details: JSON.parse(r.details) as unknown }));
}

// ---------- the single place that decides state transitions and re-arming ----------

type Mutable = Pick<TaskRow,
  'ownerPersonId' | 'title' | 'notes' | 'status' | 'priority' | 'dueAt' | 'checklist' | 'snoozedUntil' | 'completedAt' | 'firstAlertSentAt' | 'deletedAt' | 'private' | 'repeat' | 'notifyTarget' | 'notifyGroupId'>;

const FIELDS: (keyof Mutable)[] = ['ownerPersonId', 'title', 'notes', 'status', 'priority', 'dueAt', 'checklist', 'snoozedUntil', 'completedAt', 'deletedAt', 'private', 'repeat', 'notifyTarget', 'notifyGroupId'];
/** Fields whose before/after values are small enough to keep in the activity details. */
const SHOWN = new Set<keyof Mutable>(['ownerPersonId', 'status', 'priority', 'dueAt', 'snoozedUntil', 'deletedAt', 'private', 'repeat', 'notifyTarget']);

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Applies `patch` to `prev` (null for a create) and returns the next state plus the changed field names.
 * Re-arming (first_alert_sent_at = NULL) is decided here and nowhere else: on create, and when due_at changes,
 * the task is snoozed or unsnoozed, reopened, undeleted (and, conservatively, when it moves to another owner).
 */
export function transition(prev: Mutable | null, patch: Partial<Mutable>, nowIso: string): { next: Mutable; changed: string[]; rearmed: boolean } {
  const base: Mutable = prev ?? {
    ownerPersonId: 0, title: '', notes: '', status: 'todo', priority: 'medium', dueAt: null, checklist: [],
    snoozedUntil: null, completedAt: null, firstAlertSentAt: null, deletedAt: null, private: false, repeat: null, notifyTarget: null, notifyGroupId: null,
  };
  const next: Mutable = { ...base, ...patch };
  let rearm = prev === null;
  if (next.status === 'done' && base.status !== 'done') next.completedAt = nowIso;
  if (next.status !== 'done' && base.status === 'done') { next.completedAt = null; rearm = true; } // reopened
  if (prev) {
    if (!same(next.dueAt, base.dueAt)) rearm = true;
    if (!same(next.snoozedUntil, base.snoozedUntil)) rearm = true;
    if (base.deletedAt !== null && next.deletedAt === null) rearm = true; // undeleted
    if (next.ownerPersonId !== base.ownerPersonId) rearm = true;
    // a new destination gets a fresh first alert
    if (next.notifyTarget !== base.notifyTarget || next.notifyGroupId !== base.notifyGroupId) rearm = true;
  }
  if (rearm) next.firstAlertSentAt = null;
  const changed: string[] = prev ? FIELDS.filter((f) => !same(base[f], next[f])) : ['title'];
  return { next, changed, rearmed: rearm };
}

function activityDetails(prev: Mutable | null, next: Mutable, changed: string[]): Record<string, unknown> {
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  for (const f of changed as (keyof Mutable)[]) {
    if (SHOWN.has(f)) changes[f] = { from: prev ? prev[f] : null, to: next[f] };
  }
  return { fields: changed, changes };
}

/** Records one activity row; a change made through an AI connection also carries its source (and requester). */
function addActivity(db: DB, taskId: string, actor: string, action: string, at: string, details: Record<string, unknown>): void {
  db.prepare(`INSERT INTO task_activity (task_id, at, actor, action, details) VALUES (?, ?, ?, ?, ?)`)
    .run(taskId, at, actor, action, JSON.stringify({ ...details, ...sourceDetails() }));
}

export type SaveResult = { ok: true; task: TaskRow } | { ok: false; conflict: TaskRow };

/**
 * Writes `next` over `prev` (or inserts it), bumps the version and records activity. All in one transaction.
 * `assignees`: the new set of people on the task (undefined: unchanged). `rearmed` also re-arms every assignee.
 */
function persist(db: DB, id: string, prev: TaskRow | null, next: Mutable, changed: string[], action: string, actor: string, nowIso: string,
  rearmed = false, assignees?: { set: number[]; added: number[]; removed: number[] }, extra?: Record<string, unknown>): TaskRow {
  return db.transaction(() => {
    if (!prev) {
      const src = currentSource();
      db.prepare(
        `INSERT INTO tasks (id, owner_person_id, title, notes, status, priority, due_at, checklist_json, snoozed_until, completed_at,
           first_alert_sent_at, last_notified_at, created_by, created_at, updated_at, version, deleted_at, private, repeat, notify_target, notify_group_id,
           created_via, requested_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, next.ownerPersonId, next.title, next.notes, next.status, next.priority, next.dueAt, JSON.stringify(next.checklist),
        next.snoozedUntil, next.completedAt, next.firstAlertSentAt, actor, nowIso, nowIso, next.deletedAt, next.private ? 1 : 0,
        next.repeat ? JSON.stringify(next.repeat) : null, next.notifyTarget, next.notifyGroupId, src?.via ?? null, src?.requestedBy ?? null);
    } else {
      const info = db.prepare(
        `UPDATE tasks SET owner_person_id = ?, title = ?, notes = ?, status = ?, priority = ?, due_at = ?, checklist_json = ?,
           snoozed_until = ?, completed_at = ?, first_alert_sent_at = ?, deleted_at = ?, private = ?, repeat = ?, notify_target = ?, notify_group_id = ?, updated_at = ?, version = version + 1
         WHERE id = ? AND version = ?`,
      ).run(next.ownerPersonId, next.title, next.notes, next.status, next.priority, next.dueAt, JSON.stringify(next.checklist),
        next.snoozedUntil, next.completedAt, next.firstAlertSentAt, next.deletedAt, next.private ? 1 : 0,
        next.repeat ? JSON.stringify(next.repeat) : null, next.notifyTarget, next.notifyGroupId, nowIso, id, prev.version);
      if (info.changes !== 1) throw new Error('task changed concurrently');
    }
    if (assignees) {
      const del = db.prepare(`DELETE FROM task_assignees WHERE task_id = ? AND person_id = ?`);
      for (const p of assignees.removed) del.run(id, p);
      const ins = db.prepare(`INSERT OR IGNORE INTO task_assignees (task_id, person_id, added_by, added_at) VALUES (?, ?, ?, ?)`);
      for (const p of assignees.added) ins.run(id, p, actor, nowIso);
      queueShareNotices(db, id, assignees, next.ownerPersonId, actor, nowIso);
    }
    // the same re-arm decision (transition) applies to everyone on the task
    if (rearmed && prev) db.prepare(`UPDATE task_assignees SET first_alert_sent_at = NULL WHERE task_id = ?`).run(id);
    const details = activityDetails(prev, next, changed);
    if (assignees && (assignees.added.length || assignees.removed.length)) Object.assign(details, { assignees: { added: assignees.added, removed: assignees.removed } });
    if (extra) Object.assign(details, extra);
    if (changed.length > 0 || !prev) addActivity(db, id, actor, action, nowIso, details);
    return getTask(db, id)!;
  })();
}

/**
 * Create or update by client UUID. For an existing task `input.baseVersion` must equal the current version,
 * otherwise the server copy comes back as a conflict. The caller has already checked edit access.
 */
export function saveTask(db: DB, id: string, input: TaskInput, actor: { email: string; personId: number | null }, nowIso: string): SaveResult {
  const prev = getTask(db, id) ?? null;
  if (prev) {
    if (input.baseVersion !== prev.version) return { ok: false, conflict: prev };
    // A soft-deleted task is only revived on purpose.
    if (prev.deletedAt !== null && input.deleted !== false) return { ok: false, conflict: prev };
  }
  const patch: Partial<Mutable> = {
    title: input.title,
    ...(input.notes !== undefined && { notes: input.notes }),
    ...(input.status !== undefined && { status: input.status }),
    ...(input.priority !== undefined && { priority: input.priority }),
    ...(input.dueAt !== undefined && { dueAt: input.dueAt }),
    ...(input.checklist !== undefined && { checklist: input.checklist }),
    ...(input.private !== undefined && { private: input.private }),
    ...(input.repeat !== undefined && { repeat: input.repeat }),
    ...(input.notifyTarget !== undefined && { notifyTarget: input.notifyTarget }),
    ...(input.notifyGroupId !== undefined && { notifyGroupId: input.notifyGroupId }),
    ...(input.deleted === false && { deletedAt: null }),
  };
  const owner = input.ownerPersonId ?? prev?.ownerPersonId ?? actor.personId;
  if (owner === null || owner === undefined) throw new Error('owner required'); // callers validate this first
  patch.ownerPersonId = owner;
  const { next, changed, rearmed } = transition(prev, patch, nowIso);
  if (next.repeat && !next.dueAt) throw new StoreError('validation', 'validation failed', { repeat: 'Pick a due time for a repeating task' });
  if (next.notifyTarget !== 'group') next.notifyGroupId = null; // a group only matters for group tasks
  else if (!next.notifyGroupId) throw new StoreError('validation', 'validation failed', { notifyGroupId: 'Choose a WhatsApp group for this task' });
  // people on the task: never the owner, no duplicates; an owner change drops the new owner from the list
  let assignees: { set: number[]; added: number[]; removed: number[] } | undefined;
  const current = prev ? prev.assignees : [];
  const wanted = input.assignees !== undefined ? input.assignees : current;
  const set = [...new Set(wanted)].filter((p) => p !== next.ownerPersonId);
  const added = set.filter((p) => !current.includes(p));
  const removed = current.filter((p) => !set.includes(p));
  if (added.length || removed.length) { assignees = { set, added, removed }; changed.push('assignees'); }
  const undeleting = prev !== null && prev.deletedAt !== null && next.deletedAt === null;
  const action = !prev ? 'create' : undeleting ? 'undelete' : 'update';
  return { ok: true, task: persist(db, id, prev, next, changed, action, actor.email, nowIso, rearmed, assignees) };
}

export type TaskAction = 'done' | 'reopen' | 'snooze' | 'unsnooze' | 'delete';

/** Idempotent actions; no baseVersion. Returns the task (unchanged, and not version-bumped, if there was nothing to do). */
export function applyAction(db: DB, task: TaskRow, action: TaskAction, actor: string, nowIso: string, minutes?: number): TaskRow {
  if (task.deletedAt !== null) return task;
  let patch: Partial<Mutable> | null = null;
  switch (action) {
    case 'done':
      if (task.status !== 'done' && task.repeat && task.dueAt) return completeOccurrence(db, task, actor, nowIso, {});
      if (task.status !== 'done') patch = { status: 'done' };
      break;
    case 'reopen':
      if (task.status === 'done') patch = { status: 'todo' };
      break;
    case 'snooze':
      if (task.status !== 'done') patch = { snoozedUntil: new Date(Date.parse(nowIso) + (minutes ?? 0) * 60_000).toISOString() };
      break;
    case 'unsnooze':
      if (task.snoozedUntil !== null) patch = { snoozedUntil: null };
      break;
    case 'delete':
      patch = { deletedAt: nowIso };
      break;
  }
  if (!patch) return task;
  const { next, changed, rearmed } = transition(task, patch, nowIso);
  if (changed.length === 0) return task;
  return persist(db, task.id, task, next, changed, action, actor, nowIso, rearmed);
}

// ---------- repeating tasks ----------

/** The task at its next occurrence: back to To do, checklist unticked, snooze cleared (transition re-arms the nudge). */
function advancePatch(task: TaskRow, nextDue: string): Partial<Mutable> {
  return { dueAt: nextDue, status: 'todo', snoozedUntil: null, checklist: task.checklist.map((c) => ({ ...c, done: false })) };
}

/**
 * Done on a repeating task: a done copy of this occurrence is kept (history, Done list, calendar) and the task moves
 * to its next date. `copyId` (chosen by the app) makes it idempotent: a retried request finds the copy and does
 * nothing. `occurrence` (the due time the person completed): when the task has already moved past it (skipped
 * meanwhile), only the copy is recorded. When the rule has ended, the task is simply marked done.
 */
export function completeOccurrence(db: DB, task: TaskRow, actor: string, nowIso: string, opts: { copyId?: string; occurrence?: string }): TaskRow {
  if (!task.repeat || !task.dueAt || task.deletedAt !== null) return task;
  if (opts.copyId && getTask(db, opts.copyId)) return task; // already applied
  const occurrence = opts.occurrence ?? task.dueAt;
  if (occurrence > task.dueAt) return task; // a future occurrence cannot be completed yet
  const behind = occurrence < task.dueAt;
  if (!behind && task.status === 'done') return task;
  const next = behind ? null : nextOccurrence(task.repeat, task.dueAt, Math.max(Date.parse(nowIso), Date.parse(task.dueAt)));
  if (!behind && !next) {
    // the repeat has ended: an ordinary done
    const { next: n, changed, rearmed } = transition(task, { status: 'done' }, nowIso);
    return persist(db, task.id, task, n, changed, 'done', actor, nowIso, rearmed, undefined, { repeatEnded: true });
  }
  const copyId = opts.copyId ?? randomUUID();
  return db.transaction(() => {
    db.prepare(
      `INSERT INTO tasks (id, owner_person_id, title, notes, status, priority, due_at, checklist_json, snoozed_until, completed_at,
         first_alert_sent_at, last_notified_at, created_by, created_at, updated_at, version, deleted_at, private, repeat, repeat_of)
       VALUES (?, ?, ?, ?, 'done', ?, ?, ?, NULL, ?, ?, NULL, ?, ?, ?, 1, NULL, ?, NULL, ?)`,
    ).run(copyId, task.ownerPersonId, task.title, task.notes, task.priority, occurrence, JSON.stringify(task.checklist), nowIso, nowIso,
      actor, nowIso, nowIso, task.private ? 1 : 0, task.id);
    const ins = db.prepare(`INSERT OR IGNORE INTO task_assignees (task_id, person_id, added_by, added_at, first_alert_sent_at) VALUES (?, ?, ?, ?, ?)`);
    for (const p of task.assignees) ins.run(copyId, p, actor, nowIso, nowIso);
    addActivity(db, copyId, actor, 'done', nowIso, { fields: ['status'], changes: {}, fromRepeat: task.id, occurrence });
    if (behind) {
      addActivity(db, task.id, actor, 'repeat_done', nowIso, { fields: [], changes: {}, occurrence, copyId });
      return getTask(db, task.id)!;
    }
    const { next: n, changed, rearmed } = transition(task, advancePatch(task, next!), nowIso);
    return persist(db, task.id, task, n, changed, 'repeat_done', actor, nowIso, rearmed, undefined, { occurrence, next, copyId });
  })();
}

/** Undo of a repeating done: the copy is deleted and the task goes back to that occurrence (as it was). */
export function undoOccurrence(db: DB, task: TaskRow, copyId: string, actor: string, nowIso: string): TaskRow {
  const copy = getTask(db, copyId);
  if (!copy || copy.repeatOf !== task.id || copy.deletedAt !== null || task.deletedAt !== null || !copy.dueAt) return task;
  const due = copy.dueAt;
  return db.transaction(() => {
    const { next: c, changed: cc } = transition(copy, { deletedAt: nowIso }, nowIso);
    persist(db, copy.id, copy, c, cc, 'delete', actor, nowIso);
    if (!task.dueAt || due >= task.dueAt) return getTask(db, task.id)!; // the task never moved past it
    const { next: n, changed, rearmed } = transition(task, { dueAt: due, status: 'todo', checklist: copy.checklist }, nowIso);
    return persist(db, task.id, task, n, changed, 'repeat_undo', actor, nowIso, rearmed, undefined, { occurrence: due });
  })();
}

/**
 * Missed occurrences: when the next occurrence's nudge time (its due time minus the owner's lead) arrives and the
 * current one is still not done, the task moves on to the next occurrence (logged as repeat_skip in its activity).
 * Called every minute by the nudge job. Returns how many tasks moved.
 */
export function advanceMissedRepeats(db: DB, now: Date, leadMinutesFor: (ownerPersonId: number) => number): number {
  const nowIso = now.toISOString();
  const rows = db.prepare(`SELECT * FROM tasks WHERE repeat IS NOT NULL AND deleted_at IS NULL AND status != 'done' AND due_at IS NOT NULL AND due_at <= ?`)
    .all(nowIso) as TaskDbRow[];
  let moved = 0;
  for (const row of rows) {
    const task = withAssignees(db, [toTask(row)])[0]!;
    if (!task.repeat || !task.dueAt) continue;
    const leadMs = leadMinutesFor(task.ownerPersonId) * 60_000;
    const upcoming = nextOccurrence(task.repeat, task.dueAt, Date.parse(task.dueAt));
    if (!upcoming || Date.parse(upcoming) - leadMs > now.getTime()) continue;
    const target = nextOccurrence(task.repeat, task.dueAt, now.getTime() - leadMs);
    if (!target) continue;
    const { next, changed, rearmed } = transition(task, advancePatch(task, target), nowIso);
    persist(db, task.id, task, next, changed, 'repeat_skip', 'system', nowIso, rearmed, undefined, { missed: task.dueAt, next: target });
    moved += 1;
  }
  return moved;
}

// ---------- reference photos ----------

export const MAX_TASK_IMAGES = 10;
export const MAX_IMAGE_BYTES = 700 * 1024;
const IMAGE_TYPES = {
  'image/webp': (b: Buffer) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP',
  'image/jpeg': (b: Buffer) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
} as const;

export const MAX_UPDATE_IMAGES = 4;
export const imageInputSchema = z.object({
  data: z.string({ error: 'Add a photo' }),
  /** Attach to this task update (by its author) instead of the task's photo strip. */
  updateId: z.string().regex(UUID_V4, 'updateId must be a UUID v4').optional(),
  width: z.number().int().min(1).max(10_000).optional(),
  height: z.number().int().min(1).max(10_000).optional(),
});

/** A photo changed: the task's version moves on so other devices pull it (and stale edits see a conflict). */
function touch(db: DB, taskId: string, nowIso: string): void {
  db.prepare(`UPDATE tasks SET version = version + 1, updated_at = ? WHERE id = ?`).run(nowIso, taskId);
}

/**
 * Adds a photo (a data URL, already compressed on the device). Idempotent by `imageId`: uploading the same id again
 * changes nothing. Checks type, file signature, size and the per-task limit.
 */
export function addTaskImage(db: DB, task: TaskRow, imageId: string, input: unknown, actor: string, nowIso: string): TaskRow {
  const existing = db.prepare(`SELECT task_id FROM task_images WHERE id = ?`).get(imageId) as { task_id: string } | undefined;
  if (existing) {
    if (existing.task_id !== task.id) throw new StoreError('validation', 'validation failed', { image: 'That photo belongs to another task' });
    return task; // already uploaded (a retried request)
  }
  const v = parseOrThrow(imageInputSchema, input);
  const m = /^data:(image\/(?:webp|jpeg));base64,([A-Za-z0-9+/=]+)$/.exec(v.data);
  if (!m) throw new StoreError('validation', 'validation failed', { image: 'Use a JPEG or WebP photo' });
  const type = m[1] as keyof typeof IMAGE_TYPES;
  const bytes = Buffer.from(m[2]!, 'base64');
  if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) throw new StoreError('validation', 'validation failed', { image: 'The photo is too large' });
  if (!IMAGE_TYPES[type](bytes)) throw new StoreError('validation', 'validation failed', { image: 'That file is not a valid photo' });
  if (v.updateId) {
    // a photo on a task update: only its author adds them, up to 4; the task itself does not change
    const u = db.prepare(`SELECT author FROM task_updates WHERE id = ? AND task_id = ? AND deleted_at IS NULL`).get(v.updateId, task.id) as { author: string } | undefined;
    if (!u) throw new StoreError('validation', 'validation failed', { image: 'Post the update first' });
    if (u.author !== actor.toLowerCase()) throw new StoreError('validation', 'validation failed', { image: 'Only the author can add photos to an update' });
    const n = (db.prepare(`SELECT COUNT(*) AS n FROM task_images WHERE update_id = ? AND deleted_at IS NULL`).get(v.updateId) as { n: number }).n;
    if (n >= MAX_UPDATE_IMAGES) throw new StoreError('validation', 'validation failed', { image: `An update can have at most ${MAX_UPDATE_IMAGES} photos` });
    db.prepare(`INSERT INTO task_images (id, task_id, type, width, height, bytes, data, created_by, created_at, update_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(imageId, task.id, type, v.width ?? null, v.height ?? null, bytes.length, bytes, actor, nowIso, v.updateId);
    return task;
  }
  if (task.images.length >= MAX_TASK_IMAGES) throw new StoreError('validation', 'validation failed', { image: `A task can have at most ${MAX_TASK_IMAGES} photos` });
  return db.transaction(() => {
    db.prepare(`INSERT INTO task_images (id, task_id, type, width, height, bytes, data, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(imageId, task.id, type, v.width ?? null, v.height ?? null, bytes.length, bytes, actor, nowIso);
    touch(db, task.id, nowIso);
    addActivity(db, task.id, actor, 'image_add', nowIso, { fields: ['images'], changes: {}, imageId });
    return getTask(db, task.id)!;
  })();
}

/** Removes a photo (idempotent). The row stays as a tombstone without its data. */
export function removeTaskImage(db: DB, task: TaskRow, imageId: string, actor: string, nowIso: string): TaskRow {
  const r = db.prepare(`SELECT id, update_id FROM task_images WHERE id = ? AND task_id = ? AND deleted_at IS NULL`).get(imageId, task.id) as { id: string; update_id: string | null } | undefined;
  if (!r) return task;
  if (r.update_id) throw new StoreError('validation', 'validation failed', { image: 'Delete the update to remove its photos' });
  return db.transaction(() => {
    db.prepare(`UPDATE task_images SET deleted_at = ?, data = NULL WHERE id = ?`).run(nowIso, imageId);
    touch(db, task.id, nowIso);
    addActivity(db, task.id, actor, 'image_remove', nowIso, { fields: ['images'], changes: {}, imageId });
    return getTask(db, task.id)!;
  })();
}

export function getTaskImage(db: DB, taskId: string, imageId: string): { bytes: Buffer; type: string } | undefined {
  const r = db.prepare(`SELECT data, type FROM task_images WHERE id = ? AND task_id = ? AND deleted_at IS NULL AND data IS NOT NULL`).get(imageId, taskId) as
    { data: Buffer; type: string } | undefined;
  return r ? { bytes: r.data, type: r.type } : undefined;
}

// ---------- "added you / removed you" WhatsApp notices ----------

/**
 * Queues one notice per person added to or removed from a task (never for the person who made the change, nor for the
 * owner). An unsent opposite notice for the same person cancels out instead (added then removed = nothing to say).
 * Runs inside the task's write transaction, so a notice exists exactly when the change does.
 */
function queueShareNotices(db: DB, taskId: string, a: { added: number[]; removed: number[] }, ownerId: number, actor: string, nowIso: string): void {
  const self = (db.prepare(`SELECT id FROM people WHERE email = ?`).get(actor.toLowerCase()) as { id: number } | undefined)?.id;
  const opposite = db.prepare(`SELECT id FROM task_share_notices WHERE task_id = ? AND person_id = ? AND kind = ? AND status = 'pending'`);
  const drop = db.prepare(`DELETE FROM task_share_notices WHERE id = ?`);
  const ins = db.prepare(`INSERT INTO task_share_notices (task_id, person_id, kind, actor, created_at) VALUES (?, ?, ?, ?, ?)`);
  const queue = (personId: number, kind: 'added' | 'removed') => {
    if (personId === self || personId === ownerId) return;
    const o = opposite.get(taskId, personId, kind === 'added' ? 'removed' : 'added') as { id: number } | undefined;
    if (o) { drop.run(o.id); return; }
    ins.run(taskId, personId, kind, actor, nowIso);
  };
  for (const p of a.added) queue(p, 'added');
  for (const p of a.removed) queue(p, 'removed');
}

// ---------- assigning a task to someone else ----------

/**
 * Records that `actor` gave the task to its owner (assigned when creating it, or handed it over) and queues the owner's
 * "*Ann assigned you a task*" WhatsApp. Runs inside the caller's transaction.
 */
export function markAssigned(db: DB, taskId: string, ownerId: number, actor: string, nowIso: string): void {
  db.prepare(`UPDATE tasks SET assigned_by = ?, assigned_at = ? WHERE id = ?`).run(actor.toLowerCase(), nowIso, taskId);
  const self = (db.prepare(`SELECT id FROM people WHERE email = ?`).get(actor.toLowerCase()) as { id: number } | undefined)?.id;
  if (self === ownerId) return;
  db.prepare(`DELETE FROM task_share_notices WHERE task_id = ? AND person_id = ? AND status = 'pending'`).run(taskId, ownerId);
  db.prepare(`INSERT INTO task_share_notices (task_id, person_id, kind, actor, created_at, assigned) VALUES (?, ?, 'added', ?, ?, 1)`).run(taskId, ownerId, actor.toLowerCase(), nowIso);
}

/**
 * Hand over: the owner gives the task to someone already on it. They become the owner (their list, their nudges);
 * the previous owner stays on the task as a shared person. One transaction; activity 'handover'.
 */
export function handOver(db: DB, task: TaskRow, newOwnerId: number, actor: string, nowIso: string): TaskRow {
  if (newOwnerId === task.ownerPersonId) return task;
  if (!task.assignees.includes(newOwnerId)) throw new StoreError('validation', 'validation failed', { personId: 'Hand over to someone already on the task' });
  const p = db.prepare(`SELECT active FROM people WHERE id = ?`).get(newOwnerId) as { active: number } | undefined;
  if (!p || p.active !== 1) throw new StoreError('validation', 'validation failed', { personId: 'Choose an active team member' });
  return db.transaction(() => {
    const { next, changed, rearmed } = transition(task, { ownerPersonId: newOwnerId }, nowIso);
    const set = [...task.assignees.filter((x) => x !== newOwnerId), task.ownerPersonId];
    persist(db, task.id, task, next, changed, 'handover', actor, nowIso, rearmed,
      { set, added: [task.ownerPersonId], removed: [newOwnerId] }, { from: task.ownerPersonId, to: newOwnerId });
    markAssigned(db, task.id, newOwnerId, actor, nowIso);
    return getTask(db, task.id)!;
  })();
}
