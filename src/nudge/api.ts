// Nudge JSON API: /api/me, /api/app/* (tasks, any signed-in person) and the Nudge admin APIs
// (/api/people, /api/access-grants, /api/task-settings; admin or superadmin only).

import { cleanLabel } from '../tasks/source.js';
import { z } from 'zod';
import { HttpError, type SessionUser } from '../admin/auth.js';
import { createGroupsCache } from '../admin/routes.js';
import type { Env } from '../config.js';
import type { DB } from '../db.js';
import type { ApiResult } from '../http/common.js';
import {
  clearAvatar, createPerson, deactivatePerson, deletePersonPermanently, ensureSuperadminPerson, getPerson, listPeople, notifyPrefsSchema, type PersonRow, setAvatar, updateNotifyPrefs, updatePerson,
} from '../people.js';
import { addAudit, listNudgeAudit, parseOrThrow, StoreError } from '../store.js';
import { canEdit, canView, visibleOwners } from '../tasks/access.js';
import { effectiveSettings, previewDigest, targetFor } from '../tasks/nudges.js';
import type { VoiceLlm } from '../tasks/voice.js';
import { getTaskSettings, setTaskSettings } from '../tasks/settings.js';
import { logger } from '../logger.js';
import type { WhatsApp } from '../whatsapp.js';
import { disconnect, renameConnection, listConnections } from '../mcp/oauth.js';
import { deleteUpdate, editUpdate, listUpdates, postUpdate, seen, updateSummaries } from '../tasks/updates.js';

const log = logger.child({ module: 'nudge-api' });
const TEST_NUDGE_COOLDOWN_MS = 30_000;
import {
  addTaskImage, applyAction, assignedTaskIds, completeOccurrence, getTask, getTaskImage, handOver, markAssigned, removeTaskImage, undoOccurrence, listActivity, listAssigned, listTasks, parseTaskInput, publicTask, saveTask, snoozeSchema,
  type TaskRow, UUID_V4,
} from '../tasks/store.js';

export interface NudgeApiDeps {
  db: DB;
  env: Pick<Env, 'SUPERADMIN_EMAIL'>;
  now?: () => Date;
  /** WAHA client for the groups list and test nudges. Without it those endpoints answer 503. */
  whatsapp?: Pick<WhatsApp, 'sendGroupMessage' | 'sendDirectMessage' | 'listGroups'>;
  appName?: string;
  /** Smart fallback for voice tasks (LLM_API_KEY set). Without it POST /api/app/voice-parse answers 503. */
  voiceLlm?: VoiceLlm;
}

const VOICE_PER_MIN = 20;
const voiceNoteSchema = z.object({ text: z.string({ error: 'say something first' }).trim().min(1, 'say something first').max(4000, 'that was too long; try a shorter note') });
const doneSchema = z.object({
  copyId: z.string().regex(UUID_V4, 'copyId must be a UUID v4').optional(),
  occurrence: z.string().refine((v) => !Number.isNaN(Date.parse(v)), 'occurrence must be a date-time').transform((v) => new Date(v).toISOString()).optional(),
});
const voiceSchema = z.object({ text: z.string({ error: 'say something first' }).trim().min(1, 'say something first').max(500, 'that was too long; try a shorter sentence') });

const ok = (body: unknown, status = 200): ApiResult => ({ status, body });
const isAdmin = (u: SessionUser) => u.role === 'admin' || u.role === 'superadmin';

function requireAdmin(u: SessionUser): void {
  if (!isAdmin(u)) throw new HttpError(403, 'admin only');
}

function parseIntId(raw: string | undefined): number {
  if (!raw || !/^\d+$/.test(raw)) throw new HttpError(404, 'not found');
  return Number(raw);
}

const grantSchema = z.object({
  granteePersonId: z.number().int().positive(),
  ownerPersonId: z.number().int().positive(),
  // other people's lists are view only: an 'edit' grant is stored as 'view'
  level: z.enum(['view', 'edit']).optional().transform(() => 'view' as const),
});

export function createNudgeApi(deps: NudgeApiDeps) {
  const { db } = deps;
  const clock = () => (deps.now ?? (() => new Date()))();
  const groups = createGroupsCache(async () => {
    if (!deps.whatsapp) throw new HttpError(503, 'WhatsApp is not configured on this server');
    return deps.whatsapp.listGroups();
  }, clock);
  const wa = () => {
    if (!deps.whatsapp) throw new HttpError(503, 'WhatsApp is not configured on this server');
    return deps.whatsapp;
  };
  /** WAHA errors become a 502 with only the HTTP status (never the key or the raw error text). */
  const wahaFail = (what: string, err: unknown): HttpError => {
    if (err instanceof HttpError) return err;
    const status = /HTTP (\d{3})/.exec(err instanceof Error ? err.message : '')?.[1];
    return new HttpError(502, `${what}${status ? ` (WAHA HTTP ${status})` : ''}`);
  };
  const lastTestNudge = new Map<number, number>();
  const voiceHits = new Map<string, number[]>();

  /** Spoken sentence -> { title, dueIso, priority, past } via the model. The client always shows it for review first. */
  async function voiceParse(user: SessionUser, body: unknown): Promise<ApiResult> {
    if (!deps.voiceLlm) throw new HttpError(503, 'smart voice understanding is not set up on this server');
    const { text } = parseOrThrow(voiceSchema, body);
    const nowMs = clock().getTime();
    const recent = (voiceHits.get(user.email) ?? []).filter((t) => nowMs - t < 60_000);
    if (recent.length >= VOICE_PER_MIN) throw new HttpError(429, 'too many voice requests; wait a minute');
    recent.push(nowMs);
    voiceHits.set(user.email, recent);
    try {
      const me = user.personId === null ? undefined : getPerson(db, user.personId);
      return ok({ ...(await deps.voiceLlm.parse(text, clock(), { tidy: me ? me.voiceTidy : true })), source: 'ai' });
    } catch (err) {
      log.warn('voice parse failed', { err: err instanceof Error ? err.message : String(err) });
      throw new HttpError(502, 'could not understand that automatically');
    }
  }
  /** Dictated notes: the AI corrects the wording (the person's AI wording switch decides whether the app asks). */
  async function voiceNote(user: SessionUser, body: unknown): Promise<ApiResult> {
    const { text } = parseOrThrow(voiceNoteSchema, body);
    // the person's "AI corrects the wording" switch: off = their exact words (no AI call)
    const me = user.personId === null ? undefined : getPerson(db, user.personId);
    if (me && !me.voiceTidy) return ok({ text, source: 'words' });
    if (!deps.voiceLlm?.tidyNote) throw new HttpError(503, 'smart voice understanding is not set up on this server');
    const nowMs = clock().getTime();
    const recent = (voiceHits.get(user.email) ?? []).filter((t) => nowMs - t < 60_000);
    if (recent.length >= VOICE_PER_MIN) throw new HttpError(429, 'too many voice requests; wait a minute');
    recent.push(nowMs);
    voiceHits.set(user.email, recent);
    try {
      return ok({ text: await deps.voiceLlm.tidyNote(text), source: 'ai' });
    } catch (err) {
      log.warn('voice note tidy failed', { err: err instanceof Error ? err.message : String(err) });
      throw new HttpError(502, 'could not tidy that automatically');
    }
  }
  const isSuperEmail = (email: string) => email.toLowerCase() === deps.env.SUPERADMIN_EMAIL.toLowerCase();

  // ----- tasks -----

  // People on a shared task can see and work on that task (not the owner's whole list), if they are active.
  const onTask = (user: SessionUser, task: TaskRow) => user.personId !== null && task.assignees.includes(user.personId)
    && getPerson(db, user.personId)?.active === true;
  // A private task is seen only by its owner, the people on it and the superadmin (not admins or grant holders).
  const privateOk = (user: SessionUser, task: TaskRow) => !task.private || user.role === 'superadmin'
    || (user.personId !== null && user.personId === task.ownerPersonId) || onTask(user, task);
  const canViewTask = (user: SessionUser, task: TaskRow) => privateOk(user, task) && (canView(db, user, task.ownerPersonId) || onTask(user, task));
  const canEditTask = (user: SessionUser, task: TaskRow) => privateOk(user, task) && (canEdit(db, user, task.ownerPersonId) || onTask(user, task));

  /** Adds each task's updates summary for this viewer (count, how many they have not seen, the latest). */
  function withSummary<T extends { id: string; deleted?: boolean }>(user: SessionUser, tasks: T[]): (T & { updates?: unknown })[] {
    const sums = updateSummaries(db, tasks.filter((t) => !t.deleted && 'title' in t).map((t) => t.id), user);
    return tasks.map((t) => ('title' in t ? { ...t, updates: sums.get(t.id) ?? { count: 0, unseen: 0, last: null } } : t));
  }

  /** Loads a task the actor may see (404 otherwise, so existence is not leaked) and, if `edit`, may change (403). */
  function taskFor(user: SessionUser, id: string, edit: boolean, allowDeleted = !edit): TaskRow {
    const task = getTask(db, id);
    if (!task || (task.deletedAt !== null && !allowDeleted)) throw new HttpError(404, 'not found');
    if (!canViewTask(user, task)) throw new HttpError(404, 'not found');
    if (edit && !canEditTask(user, task)) throw new HttpError(403, 'you can only view this list');
    return task;
  }

  /** People added to a task must be active team members (people already on it may stay). */
  function checkAssignees(input: { assignees?: number[] }, existing: TaskRow | undefined): void {
    if (!input.assignees) return;
    const had = new Set(existing ? existing.assignees : []);
    for (const id of input.assignees) {
      if (had.has(id)) continue;
      const p = getPerson(db, id);
      if (!p || !p.active) throw new StoreError('validation', 'validation failed', { assignees: 'Choose active people from the team' });
    }
  }

  function putTask(user: SessionUser, id: string, body: unknown): ApiResult {
    if (!UUID_V4.test(id)) throw new HttpError(400, 'task id must be a UUID v4');
    const input = parseTaskInput(body);
    const existing = getTask(db, id);
    const newOwner = input.ownerPersonId ?? existing?.ownerPersonId ?? user.personId;
    if (newOwner === null || newOwner === undefined) {
      throw new StoreError('validation', 'validation failed', { ownerPersonId: 'is required' });
    }
    if (existing) {
      if (!canViewTask(user, existing)) throw new HttpError(404, 'not found');
      if (!canEditTask(user, existing)) throw new HttpError(403, 'you can only view this list');
    }
    if (input.ownerPersonId !== undefined && !getPerson(db, newOwner)) {
      throw new StoreError('validation', 'validation failed', { ownerPersonId: 'unknown person' });
    }
    // moving a task to another list needs edit on that list; someone on a shared task may edit it where it is.
    // The one exception: ASSIGNING a new task to a teammate (it goes into their list, they own it) as long as the
    // creator stays on it; they are told on WhatsApp and the task shows "assigned by".
    const moving = !existing || newOwner !== existing.ownerPersonId;
    const assigning = !existing && moving && user.personId !== null && newOwner !== user.personId && !canEdit(db, user, newOwner);
    if (assigning) {
      const target = getPerson(db, newOwner);
      if (!target || !target.active) throw new StoreError('validation', 'validation failed', { ownerPersonId: 'Assign to an active team member' });
      input.assignees = [...new Set([...(input.assignees ?? []), user.personId!])]; // the assigner stays in the loop
    } else if (moving && !canEdit(db, user, newOwner)) throw new HttpError(403, 'you cannot edit that list');
    checkAssignees(input, existing);
    // "done" on a repeating task through PUT works like the done action: a done copy, and the task moves on
    const repeating = input.repeat !== undefined ? input.repeat : existing?.repeat ?? null;
    const completeAfter = !!existing && input.status === 'done' && existing.status !== 'done' && !!repeating;
    if (completeAfter) delete input.status;
    // only the owner (of the list it is in now) or the superadmin turns private on or off
    if (input.private !== undefined && input.private !== (existing?.private ?? false)
      && user.role !== 'superadmin' && user.personId !== (existing?.ownerPersonId ?? newOwner)) {
      throw new HttpError(403, 'only the task owner can make a task private or public');
    }
    const nowIso = clock().toISOString();
    // assigned to someone else (or created by the superadmin in someone's list): record it and tell the owner, with the save
    const giving = !existing && newOwner !== user.personId;
    const r = db.transaction(() => {
      const res = saveTask(db, id, { ...input, ownerPersonId: newOwner }, user, nowIso);
      if (res.ok && giving) { markAssigned(db, id, newOwner, user.email, nowIso); return { ok: true as const, task: getTask(db, id)! }; }
      return res;
    })();
    if (!r.ok) return ok({ error: 'conflict', task: publicTask(r.conflict) }, 409);
    if (completeAfter) return ok(publicTask(completeOccurrence(db, r.task, user.email, clock().toISOString(), {})));
    return ok(publicTask(r.task), existing ? 200 : 201);
  }

  function getTasks(user: SessionUser, query: URLSearchParams): ApiResult {
    const serverTime = clock().toISOString();
    const sinceRaw = query.get('since');
    let since: string | undefined;
    if (sinceRaw) {
      if (Number.isNaN(Date.parse(sinceRaw))) throw new HttpError(400, 'since must be an ISO-8601 date-time');
      since = new Date(sinceRaw).toISOString();
    }
    const ownerRaw = query.get('owner');
    let owners: number[];
    if (ownerRaw) {
      const id = parseIntId(ownerRaw);
      if (!canView(db, user, id)) throw new HttpError(403, 'no access to that list');
      owners = [id];
    } else {
      owners = visibleOwners(db, user).map((o) => o.id);
    }
    const tasks = listTasks(db, owners, since);
    // plus tasks shared with me (all lists pull them; duplicates of visible lists are dropped)
    if (!ownerRaw && user.personId !== null && getPerson(db, user.personId)?.active) {
      const seen = new Set(tasks.map((t) => t.id));
      for (const t of listAssigned(db, user.personId, since)) if (!seen.has(t.id)) tasks.push(t);
    }
    const assigned = user.personId === null ? [] : assignedTaskIds(db, user.personId);
    // Private tasks of others: a full pull leaves them out; a delta pull sends only {id, deleted: true} so a device
    // that cached the task before it was made private drops it (no title or other details are sent).
    // (the lists above are already ones this user may see; only the private rule is left to check)
    const out = tasks.flatMap((t) => (privateOk(user, t) ? [publicTask(t)] : since ? [{ id: t.id, deleted: true }] : []));
    return ok({ serverTime, tasks: withSummary(user, out), assigned });
  }

  function taskRoutes(user: SessionUser, method: string, segments: string[], body: unknown): ApiResult | undefined {
    const [, , id, action] = segments;
    if (!id) return undefined;
    if (segments.length === 3 && method === 'PUT') return putTask(user, id, body);
    if (segments.length === 3 && method === 'GET') return ok(withSummary(user, [publicTask(taskFor(user, id, false))])[0]);
    // updates (posts and replies): anyone who can see the task reads and posts; authors edit or delete their own
    if (segments.length === 4 && action === 'updates' && method === 'GET') return ok(listUpdates(db, taskFor(user, id, false).id));
    if (segments.length === 4 && action === 'updates-seen' && method === 'POST') {
      const task = taskFor(user, id, false);
      if (user.personId !== null) seen(db, task.id, user.personId, clock().toISOString());
      return ok({ ok: true });
    }
    if (segments.length === 5 && action === 'updates') {
      const updateId = segments[4]!;
      if (!UUID_V4.test(updateId)) throw new HttpError(404, 'not found');
      const task = taskFor(user, id, false);
      const nowIso = clock().toISOString();
      const who = { email: user.email, superadmin: user.role === 'superadmin' };
      if (method === 'PUT') {
        const mine = db.prepare(`SELECT author, body FROM task_updates WHERE id = ? AND task_id = ? AND deleted_at IS NULL`).get(updateId, task.id) as { author: string; body: string } | undefined;
        const text = (body as { body?: unknown } | null)?.body;
        if (mine && typeof text === 'string' && text.trim() !== mine.body) editUpdate(db, task, updateId, body, who, nowIso);
        else postUpdate(db, task, updateId, body, { email: user.email, name: user.name, personId: user.personId }, nowIso);
        return ok(listUpdates(db, task.id));
      }
      if (method === 'DELETE') { deleteUpdate(db, task, updateId, who, nowIso); return ok(listUpdates(db, task.id)); }
    }
    // reference photos: anyone who can see the task can view them, anyone who can edit it can add or remove them
    if (segments.length === 5 && action === 'images') {
      const imageId = segments[4]!;
      if (!UUID_V4.test(imageId)) throw new HttpError(404, 'not found');
      if (method === 'GET') {
        const task = taskFor(user, id, false);
        const img = getTaskImage(db, task.id, imageId);
        if (!img) throw new HttpError(404, 'not found');
        // the id never points at other bytes, so it can be cached for good (private: per signed-in person)
        return { status: 200, body: null, binary: { type: img.type, data: img.bytes, cache: 'private, max-age=31536000, immutable' } };
      }
      if (method === 'PUT') {
        // a photo on one's own update needs only view access (anyone who sees the task can post); a task photo needs edit
        const forUpdate = !!(body && typeof body === 'object' && (body as { updateId?: unknown }).updateId);
        return ok(publicTask(addTaskImage(db, taskFor(user, id, !forUpdate), imageId, body, user.email, clock().toISOString())));
      }
      if (method === 'DELETE') return ok(publicTask(removeTaskImage(db, taskFor(user, id, true), imageId, user.email, clock().toISOString())));
    }
    if (segments.length === 3 && method === 'DELETE') {
      const task = taskFor(user, id, true, true); // deleting twice is fine
      // a shared task is deleted for everyone: only those who can edit the owner's list may do it
      if (!canEdit(db, user, task.ownerPersonId)) throw new HttpError(403, 'only the task owner or an admin can delete a shared task');
      return ok(publicTask(applyAction(db, task, 'delete', user.email, clock().toISOString())));
    }
    if (segments.length === 4 && action === 'activity' && method === 'GET') {
      taskFor(user, id, false);
      return ok(listActivity(db, id));
    }
    if (segments.length === 4 && method === 'POST' && action === 'done') {
      // a repeating task: the app sends the done copy's id (idempotency) and the occurrence it completed
      const task = taskFor(user, id, true);
      const o = parseOrThrow(doneSchema, body ?? {});
      if (task.repeat && (o.copyId || o.occurrence)) {
        return ok(publicTask(completeOccurrence(db, task, user.email, clock().toISOString(), { ...(o.copyId && { copyId: o.copyId }), ...(o.occurrence && { occurrence: o.occurrence }) })));
      }
      return ok(publicTask(applyAction(db, task, 'done', user.email, clock().toISOString())));
    }
    if (segments.length === 4 && method === 'POST' && action === 'handover') {
      // only the owner (or the superadmin) hands a task over, to someone already on it
      const task = taskFor(user, id, true);
      if (!canEdit(db, user, task.ownerPersonId)) throw new HttpError(403, 'only the task owner can hand it over');
      const { personId } = parseOrThrow(z.object({ personId: z.number({ error: 'Choose who takes it over' }).int().positive() }), body ?? {});
      return ok(publicTask(handOver(db, task, personId, user.email, clock().toISOString())));
    }
    if (segments.length === 4 && method === 'POST' && action === 'undo-done') {
      const task = taskFor(user, id, true);
      const { copyId } = parseOrThrow(z.object({ copyId: z.string().regex(UUID_V4, 'copyId must be a UUID v4') }), body ?? {});
      return ok(publicTask(undoOccurrence(db, task, copyId, user.email, clock().toISOString())));
    }
    if (segments.length === 4 && method === 'POST' && ['reopen', 'snooze', 'unsnooze'].includes(action!)) {
      const task = taskFor(user, id, true);
      const minutes = action === 'snooze' ? parseOrThrow(snoozeSchema, body).minutes : undefined;
      return ok(publicTask(applyAction(db, task, action as 'done', user.email, clock().toISOString(), minutes)));
    }
    return undefined;
  }

  /** Where the actor's own nudges go (read-only, for the profile sheet): the kind of target and whether it is set up. */
  function nudgeTarget(user: SessionUser): ApiResult {
    const p = user.personId === null ? undefined : getPerson(db, user.personId);
    if (!p) return ok({ target: 'none', configured: false });
    const configured = p.notifyTarget === 'dm' ? !!p.whatsapp : p.notifyTarget === 'group' ? !!p.notifyGroupId : !!getTaskSettings(db).defaultGroupId;
    return ok({ target: p.notifyTarget, configured });
  }

  // ----- personal notification settings (each person sets their own; the superadmin can change anyone's) -----

  /** Whose settings: yourself by default; admins may VIEW anyone's; only the person or the superadmin may change them. */
  function notifySubject(user: SessionUser, raw: unknown, edit: boolean): PersonRow {
    const id = raw === undefined || raw === null || raw === '' ? user.personId : parseIntId(String(raw));
    if (id === null || id === undefined) throw new HttpError(409, 'Create your task list first');
    const p = getPerson(db, id);
    if (!p) throw new HttpError(404, 'not found');
    const self = id === user.personId;
    if (!self && !isAdmin(user)) throw new HttpError(403, 'you can only see your own notification settings');
    if (edit && !self && user.role !== 'superadmin') throw new HttpError(403, `only ${p.name} or the owner can change these settings`);
    return p;
  }

  function notifyView(user: SessionUser, p: PersonRow): ApiResult {
    const team = getTaskSettings(db);
    return ok({
      person: { id: p.id, name: p.name, email: p.email, active: p.active, avatarAt: p.avatarAt },
      canEdit: p.id === user.personId || user.role === 'superadmin',
      prefs: {
        whatsapp: p.whatsapp, notifyTarget: p.notifyTarget, notifyGroupId: p.notifyGroupId,
        leadMinutes: p.leadMinutes, repeatMinutes: p.repeatMinutes, quietHours: p.quietHours, voiceTidy: p.voiceTidy,
        nudgeSchedule: p.nudgeSchedule, dailyDigest: p.dailyDigest, dailyTimes: p.dailyTimes,
      },
      team: {
        schedule: team.schedule, dailyDigest: team.dailyDigest, dailyTimes: team.dailyTimes,
        leadMinutes: team.leadMinutes, repeatMinutes: team.repeatMinutes, quietHours: team.quietHours, mergeAheadMinutes: team.mergeAheadMinutes, defaultGroupId: team.defaultGroupId,
      },
    });
  }

  function putNotify(user: SessionUser, body: unknown): ApiResult {
    const raw = (body ?? {}) as Record<string, unknown>;
    const p = notifySubject(user, raw.personId, true);
    const { personId: _ignored, ...input } = raw;
    const { before, after } = updateNotifyPrefs(db, p.id, input);
    // A new repeat interval applies from the last nudge, so a shorter one takes effect now rather than after the old wait.
    const team = getTaskSettings(db);
    const oldRepeat = effectiveSettings(before, team).repeatMinutes;
    const newRepeat = effectiveSettings(after, team).repeatMinutes;
    if (oldRepeat !== newRepeat) {
      const st = db.prepare(`SELECT last_digest_at FROM task_nudge_state WHERE owner_person_id = ?`).get(p.id) as { last_digest_at: string | null } | undefined;
      if (st?.last_digest_at) {
        db.prepare(`UPDATE task_nudge_state SET next_digest_at = ? WHERE owner_person_id = ?`)
          .run(new Date(Date.parse(st.last_digest_at) + newRepeat * 60_000).toISOString(), p.id);
      }
    }
    addAudit(db, user.email, 'person_notify_update', {
      id: p.id, email: p.email, notifyTarget: after.notifyTarget, whatsappSet: !!after.whatsapp,
      leadMinutes: after.leadMinutes, repeatMinutes: after.repeatMinutes, quietHours: after.quietHours, voiceTidy: after.voiceTidy,
      nudgeSchedule: after.nudgeSchedule, dailyDigest: after.dailyDigest, dailyTimes: after.dailyTimes,
    });
    return notifyView(user, after);
  }

  /** Profile pictures: your own, or anyone's for the superadmin. */
  function avatarSubject(user: SessionUser, raw: unknown): PersonRow {
    const id = raw === undefined || raw === null || raw === '' ? user.personId : parseIntId(String(raw));
    if (id === null || id === undefined) throw new HttpError(409, 'Create your task list first');
    const p = getPerson(db, id);
    if (!p) throw new HttpError(404, 'not found');
    if (id !== user.personId && user.role !== 'superadmin') throw new HttpError(403, 'you can only change your own picture');
    return p;
  }
  function putAvatar(user: SessionUser, body: unknown): ApiResult {
    const b = (body ?? {}) as { personId?: unknown; image?: unknown };
    const p = avatarSubject(user, b.personId);
    const row = setAvatar(db, p.id, b.image, clock().toISOString());
    addAudit(db, user.email, 'person_avatar_set', { id: p.id, email: p.email });
    return ok({ avatarAt: row.avatarAt });
  }
  function deleteAvatar(user: SessionUser, query: URLSearchParams): ApiResult {
    const p = avatarSubject(user, query.get('person'));
    clearAvatar(db, p.id, clock().toISOString());
    addAudit(db, user.email, 'person_avatar_remove', { id: p.id, email: p.email });
    return ok({ avatarAt: null });
  }

  /** True when an admin's People edit would change notification fields (those belong to the person and the superadmin). */
  function changesNotify(before: PersonRow, body: unknown): boolean {
    const b = (body ?? {}) as Record<string, unknown>;
    const r = notifyPrefsSchema.safeParse({ whatsapp: b.whatsapp, notifyTarget: b.notifyTarget, notifyGroupId: b.notifyGroupId });
    if (!r.success) return false; // updatePerson reports the validation error
    const v = r.data;
    if (v.whatsapp !== undefined && v.whatsapp !== before.whatsapp) return true;
    if (v.notifyTarget !== undefined && v.notifyTarget !== before.notifyTarget) return true;
    const target = v.notifyTarget ?? before.notifyTarget;
    return target === 'group' && v.notifyGroupId !== undefined && v.notifyGroupId !== before.notifyGroupId;
  }

  // ----- test notifications: preview / send a person's nudge now -----

  /** The person whose nudge is previewed: yourself, or (admins) anyone except the superadmin's own row. */
  function previewSubject(user: SessionUser, raw: unknown): PersonRow {
    const id = raw === undefined || raw === null || raw === '' ? user.personId : parseIntId(String(raw));
    if (id === null || id === undefined) throw new HttpError(409, 'Create your task list first');
    const p = getPerson(db, id);
    if (!p) throw new HttpError(404, 'not found');
    if (id !== user.personId) {
      if (!isAdmin(user)) throw new HttpError(403, 'you can only test your own nudges');
      if (isSuperEmail(p.email) && user.role !== 'superadmin') throw new HttpError(403, 'only the superadmin can test their own nudges');
    }
    if (!p.active) throw new HttpError(409, 'this person is deactivated');
    return p;
  }

  /** kind 'standup': the morning/evening list; anything else: the per-task reminder. */
  function previewFor(p: PersonRow, kind: unknown) {
    const settings = { ...getTaskSettings(db), ...(deps.appName && { appName: deps.appName }) };
    const own = listTasks(db, [p.id], undefined);
    const tasks = [...own, ...listAssigned(db, p.id).filter((t) => !own.some((o) => o.id === t.id))];
    return previewDigest(p, tasks, clock(), settings, kind === 'standup' ? 'standup' : 'reminder');
  }

  const targetLabel = (t: { type: string; chatId: string }) => ({ type: t.type, chatId: t.chatId });

  function getPreview(user: SessionUser, query: URLSearchParams): ApiResult {
    const p = previewSubject(user, query.get('person'));
    const r = previewFor(p, query.get('kind'));
    if (!r.ok) {
      return ok({ person: { id: p.id, name: p.name }, ready: false, reason: r.reason, ...(r.reason === 'no_target' && { detail: r.detail }) });
    }
    return ok({ person: { id: p.id, name: p.name }, ready: true, mode: r.mode, target: targetLabel(r.target), message: r.message, taskCount: r.taskIds.length });
  }

  async function sendPreview(user: SessionUser, body: unknown): Promise<ApiResult> {
    const b = (body ?? {}) as { personId?: unknown; kind?: unknown };
    const p = previewSubject(user, b.personId);
    const r = previewFor(p, b.kind);
    if (!r.ok) {
      throw new HttpError(409, r.reason === 'no_target' ? `Nudges can't be delivered yet: ${r.detail}` : 'No open tasks with a due date to preview');
    }
    const whatsapp = wa();
    const nowMs = clock().getTime();
    const last = lastTestNudge.get(p.id);
    if (last !== undefined && nowMs - last < TEST_NUDGE_COOLDOWN_MS) throw new HttpError(429, 'Wait a few seconds before sending another test');
    lastTestNudge.set(p.id, nowMs);
    const text = `🧪 [TEST] Preview of a ${deps.appName ?? 'Pushup Nudge'} reminder, nothing is due because of this message.\n\n${r.message}`;
    try {
      if (r.target.type === 'dm') await whatsapp.sendDirectMessage(r.target.chatId, text);
      else await whatsapp.sendGroupMessage(r.target.chatId, text, r.target.mentions);
    } catch (err) {
      lastTestNudge.delete(p.id);
      log.warn('test digest failed', { personId: p.id, target: r.target.type, err: err instanceof Error ? err.message : String(err) });
      throw wahaFail('could not send the test message', err);
    }
    addAudit(db, user.email, 'person_test_digest', { id: p.id, email: p.email, target: targetLabel(r.target), tasks: r.taskIds.length, mode: r.mode });
    return ok({ target: targetLabel(r.target), taskCount: r.taskIds.length, mode: r.mode });
  }

  // ----- admin: people -----

  /** Only the superadmin may create or demote admins (or change an admin's role/active state). */
  function guardAdminChange(user: SessionUser, before: PersonRow | undefined, after: { role?: string; active?: boolean; email?: unknown }): void {
    if (user.role === 'superadmin') return;
    // Changing an admin's email would hand the admin row to whoever owns the new address.
    const newEmail = typeof after.email === 'string' ? after.email.trim().toLowerCase() : undefined;
    if (before?.role === 'admin' && newEmail !== undefined && newEmail !== before.email) {
      throw new HttpError(403, 'only the superadmin can change an admin\'s email');
    }
    const makesAdmin = after.role === 'admin' && before?.role !== 'admin';
    const touchesAdmin = before?.role === 'admin' && ((after.role !== undefined && after.role !== 'admin') || after.active === false);
    // an admin the superadmin deactivated stays deactivated until the superadmin reactivates them
    const reactivatesAdmin = before?.role === 'admin' && !before.active && after.active === true;
    if (reactivatesAdmin) throw new HttpError(403, 'only the superadmin can reactivate an admin');
    if (makesAdmin || touchesAdmin) throw new HttpError(403, 'only the superadmin can create or demote admins');
  }

  async function peopleRoutes(user: SessionUser, method: string, segments: string[], body: unknown): Promise<ApiResult | undefined> {
    const audit = (a: string, d: Record<string, unknown>) => addAudit(db, user.email, a, d);
    const b = (body ?? {}) as { role?: string; active?: boolean; email?: unknown };
    const sup = deps.env.SUPERADMIN_EMAIL;
    const isSuperActor = user.role === 'superadmin';
    // isSuperadmin lets the UI mark the owner's row (locked for admins) without knowing SUPERADMIN_EMAIL
    if (segments.length === 1 && method === 'GET') {
      // taskCount: tasks each person owns (shown before a permanent delete)
      const counts = new Map((db.prepare(`SELECT owner_person_id, COUNT(*) AS n FROM tasks WHERE deleted_at IS NULL GROUP BY owner_person_id`).all() as
        { owner_person_id: number; n: number }[]).map((r) => [r.owner_person_id, r.n]));
      return ok(listPeople(db).map((p) => ({ ...p, isSuperadmin: isSuperEmail(p.email), taskCount: counts.get(p.id) ?? 0 })));
    }
    if (segments.length === 3 && segments[2] === 'permanent' && method === 'DELETE') {
      // permanent delete: superadmin only, deactivated people only (checked in deletePersonPermanently)
      if (!isSuperActor) throw new HttpError(403, 'only the owner can delete people permanently');
      const id = parseIntId(segments[1]);
      const { person, tasksDeleted } = deletePersonPermanently(db, id, clock().toISOString(), { superadminEmail: sup, actorIsSuperadmin: true });
      audit('person_delete', { id: person.id, email: person.email, name: person.name, tasksDeleted });
      return ok({ ok: true, tasksDeleted });
    }
    if (segments.length === 2 && segments[1] === 'self' && method === 'POST') {
      // The superadmin's own person row (own task list): creates it or returns the existing one.
      if (!isSuperActor) throw new HttpError(403, 'superadmin only');
      const { person, created, repaired } = ensureSuperadminPerson(db, sup, (body ?? {}) as { name?: unknown; whatsapp?: unknown });
      if (created) audit('person_self_create', { id: person.id, email: person.email });
      if (repaired) audit('person_self_repair', { id: person.id, email: person.email });
      return ok(person, created ? 201 : 200);
    }
    if (segments.length === 1 && method === 'POST') {
      guardAdminChange(user, undefined, b);
      const row = createPerson(db, body, { superadminEmail: sup, actorIsSuperadmin: isSuperActor, addedBy: user.email });
      audit('person_create', { id: row.id, email: row.email, role: row.role });
      return ok(row, 201);
    }
    if (segments.length === 3 && segments[2] === 'test-nudge' && method === 'POST') {
      const p = getPerson(db, parseIntId(segments[1]));
      if (!p) throw new HttpError(404, 'not found');
      if (!p.active) throw new HttpError(409, 'this person is deactivated');
      if (isSuperEmail(p.email) && !isSuperActor) throw new HttpError(403, 'only the superadmin can test their own nudges');
      const resolved = targetFor(p, getTaskSettings(db));
      if ('skip' in resolved) throw new HttpError(409, `no usable nudge target: ${resolved.skip}`);
      const t = resolved.target;
      const text = `✅ Test nudge from ${deps.appName ?? 'Pushup Nudge'}: notifications for ${p.name} are set up correctly.`;
      const whatsapp = wa();
      const nowMs = clock().getTime();
      const last = lastTestNudge.get(p.id);
      if (last !== undefined && nowMs - last < TEST_NUDGE_COOLDOWN_MS) throw new HttpError(429, 'Wait a few seconds before sending another test');
      lastTestNudge.set(p.id, nowMs);
      try {
        if (t.type === 'dm') await whatsapp.sendDirectMessage(t.chatId, text);
        else await whatsapp.sendGroupMessage(t.chatId, `${resolved.who} ${text}`, t.mentions);
      } catch (err) {
        lastTestNudge.delete(p.id); // a failed send is not a spam risk: allow an immediate retry
        log.warn('test nudge failed', { personId: p.id, target: t.type, err: err instanceof Error ? err.message : String(err) });
        throw wahaFail('could not send the test nudge', err);
      }
      audit('person_test_nudge', { id: p.id, email: p.email, target: { type: t.type, chatId: t.chatId } });
      return ok({ target: { type: t.type, chatId: t.chatId } });
    }
    if (segments.length === 2 && method === 'PUT') {
      const id = parseIntId(segments[1]);
      const before = getPerson(db, id);
      guardAdminChange(user, before, b);
      if (before && !isSuperActor && user.personId !== id && changesNotify(before, body)) {
        throw new HttpError(403, `only ${before.name} or the owner can change their WhatsApp number and where nudges go`);
      }
      const row = updatePerson(db, id, body, { superadminEmail: sup, actorIsSuperadmin: isSuperActor });
      audit('person_update', { id: row.id, email: row.email, role: row.role, active: row.active, notifyTarget: row.notifyTarget });
      return ok(row);
    }
    if (segments.length === 2 && method === 'DELETE') {
      const id = parseIntId(segments[1]);
      guardAdminChange(user, getPerson(db, id), { active: false });
      const row = deactivatePerson(db, id, { superadminEmail: sup, actorIsSuperadmin: isSuperActor });
      audit('person_deactivate', { id: row.id, email: row.email });
      return ok({ ok: true });
    }
    return undefined;
  }

  // ----- admin: access grants -----

  function grantRows() {
    return (db.prepare(
      `SELECT g.id, g.grantee_person_id, g.owner_person_id, g.level, g.created_by, g.created_at,
              ge.name AS grantee_name, o.name AS owner_name
       FROM access_grants g JOIN people ge ON ge.id = g.grantee_person_id JOIN people o ON o.id = g.owner_person_id
       ORDER BY ge.name COLLATE NOCASE, o.name COLLATE NOCASE`).all() as {
      id: number; grantee_person_id: number; owner_person_id: number; level: string; created_by: string; created_at: string;
      grantee_name: string; owner_name: string;
    }[]).map((r) => ({
      id: r.id, granteePersonId: r.grantee_person_id, granteeName: r.grantee_name, ownerPersonId: r.owner_person_id,
      ownerName: r.owner_name, level: r.level, createdBy: r.created_by, createdAt: r.created_at,
    }));
  }

  function grantRoutes(user: SessionUser, method: string, segments: string[], body: unknown): ApiResult | undefined {
    const audit = (a: string, d: Record<string, unknown>) => addAudit(db, user.email, a, d);
    if (segments.length === 1 && method === 'GET') return ok(grantRows());
    if (segments.length === 1 && method === 'POST') {
      const v = parseOrThrow(grantSchema, body);
      if (v.granteePersonId === v.ownerPersonId) {
        throw new StoreError('validation', 'validation failed', { granteePersonId: 'must differ from the owner' });
      }
      if (!getPerson(db, v.granteePersonId)) throw new StoreError('validation', 'validation failed', { granteePersonId: 'unknown person' });
      const ownerRow = getPerson(db, v.ownerPersonId);
      if (!ownerRow) throw new StoreError('validation', 'validation failed', { ownerPersonId: 'unknown person' });
      if (isSuperEmail(ownerRow.email) && user.role !== 'superadmin') throw new HttpError(403, "only the superadmin can change access to the superadmin's list");
      // Granting again changes the level (idempotent for an unchanged grant).
      db.prepare(
        `INSERT INTO access_grants (grantee_person_id, owner_person_id, level, created_by, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(grantee_person_id, owner_person_id) DO UPDATE SET level = excluded.level, created_by = excluded.created_by`,
      ).run(v.granteePersonId, v.ownerPersonId, v.level, user.email, clock().toISOString());
      audit('access_grant_set', { granteePersonId: v.granteePersonId, ownerPersonId: v.ownerPersonId, level: v.level });
      const row = grantRows().find((g) => g.granteePersonId === v.granteePersonId && g.ownerPersonId === v.ownerPersonId)!;
      return ok(row, 201);
    }
    if (segments.length === 2 && method === 'DELETE') {
      const id = parseIntId(segments[1]);
      const row = db.prepare(`SELECT grantee_person_id, owner_person_id, level FROM access_grants WHERE id = ?`).get(id) as
        { grantee_person_id: number; owner_person_id: number; level: string } | undefined;
      if (!row) throw new HttpError(404, 'not found');
      const owner = getPerson(db, row.owner_person_id);
      if (owner && isSuperEmail(owner.email) && user.role !== 'superadmin') throw new HttpError(403, "only the superadmin can change access to the superadmin's list");
      db.prepare(`DELETE FROM access_grants WHERE id = ?`).run(id);
      audit('access_grant_remove', { granteePersonId: row.grantee_person_id, ownerPersonId: row.owner_person_id, level: row.level });
      return ok({ ok: true });
    }
    return undefined;
  }

  return async function handle(
    user: SessionUser, method: string, segments: string[], query: URLSearchParams, body: unknown,
  ): Promise<ApiResult> {
    const [resource, sub] = segments;
    let result: ApiResult | undefined;
    switch (resource) {
      case 'me':
        if (method === 'GET' && segments.length === 1) {
          result = ok({ email: user.email, name: user.name, role: user.role, personId: user.personId });
        }
        break;
      case 'app':
        if (sub === 'owners' && method === 'GET' && segments.length === 2) result = ok(visibleOwners(db, user));
        else if (sub === 'nudge-target' && method === 'GET' && segments.length === 2) result = nudgeTarget(user);
        else if (sub === 'nudge-preview' && method === 'GET' && segments.length === 2) result = getPreview(user, query);
        else if (sub === 'nudge-preview' && segments[2] === 'send' && method === 'POST' && segments.length === 3) result = await sendPreview(user, body);
        else if (sub === 'voice-parse' && method === 'POST' && segments.length === 2) result = await voiceParse(user, body);
        else if (sub === 'voice-parse' && method === 'GET' && segments.length === 2) result = ok({ ai: !!deps.voiceLlm });
        else if (sub === 'voice-note' && method === 'POST' && segments.length === 2) result = await voiceNote(user, body);
        else if (sub === 'team' && method === 'GET' && segments.length === 2) {
          // everyone you can put on a shared task: active team members (names and pictures only)
          if (user.personId === null && !isAdmin(user)) throw new HttpError(403, 'Create your task list first');
          result = ok(listPeople(db).filter((p) => p.active).map((p) => ({ id: p.id, name: p.name, avatarAt: p.avatarAt })));
        } else if (sub === 'avatar' && method === 'PUT' && segments.length === 2) result = putAvatar(user, body);
        else if (sub === 'avatar' && method === 'DELETE' && segments.length === 2) result = deleteAvatar(user, query);
        else if (sub === 'notify-settings' && method === 'GET' && segments.length === 2) result = notifyView(user, notifySubject(user, query.get('person'), false));
        else if (sub === 'notify-settings' && method === 'PUT' && segments.length === 2) result = putNotify(user, body);
        else if (sub === 'groups' && method === 'GET' && segments.length === 2) {
          // for choosing where your own nudges go; only admins may force a refresh from WhatsApp
          if (user.personId === null && !isAdmin(user)) throw new HttpError(403, 'Create your task list first');
          try {
            result = ok(await groups(isAdmin(user) && query.get('refresh') === '1'));
          } catch (err) {
            log.warn('listing WhatsApp groups failed', { err: err instanceof Error ? err.message : String(err) });
            throw wahaFail('could not list WhatsApp groups', err);
          }
        } else if (sub === 'connections' && method === 'GET' && segments.length === 2) result = ok(listConnections(db, user.email, clock()));
        else if (sub === 'connections' && method === 'PUT' && segments.length === 3) {
          // rename a connection: its name is shown as the source of the changes made through it
          const label = cleanLabel((body as { label?: unknown } | null)?.label);
          if (!label) throw new StoreError('validation', 'validation failed', { label: 'Give the connection a name' });
          const r = renameConnection(db, user.email, parseIntId(segments[2]), label);
          if (!r) throw new HttpError(404, 'not found');
          result = ok(r);
        } else if (sub === 'connections' && method === 'DELETE' && segments.length === 3) {
          // AI apps (Claude, ChatGPT) the person connected through the MCP connector; each person manages their own
          const gone = disconnect(db, user.email, parseIntId(segments[2]));
          if (!gone) throw new HttpError(404, 'not found');
          addAudit(db, user.email, 'mcp_disconnect', { app: gone.app });
          result = ok({ ok: true });
        } else if (sub === 'tasks' && method === 'GET' && segments.length === 2) result = getTasks(user, query);
        else if (sub === 'tasks') result = taskRoutes(user, method, segments, body);
        break;
      case 'nudge':
        requireAdmin(user);
        if (sub === 'groups' && method === 'GET' && segments.length === 2) {
          try {
            result = ok(await groups(query.get('refresh') === '1'));
          } catch (err) {
            log.warn('listing WhatsApp groups failed', { err: err instanceof Error ? err.message : String(err) });
            throw wahaFail('could not list WhatsApp groups', err);
          }
        } else if (sub === 'audit' && method === 'GET' && segments.length === 2) {
          result = ok(listNudgeAudit(db, 200));
        }
        break;
      case 'people':
        requireAdmin(user);
        result = await peopleRoutes(user, method, segments, body);
        break;
      case 'access-grants':
        requireAdmin(user);
        result = grantRoutes(user, method, segments, body);
        break;
      case 'task-settings':
        requireAdmin(user);
        if (segments.length === 1 && method === 'GET') result = ok(getTaskSettings(db));
        if (segments.length === 1 && method === 'PUT') {
          if (user.role !== 'superadmin') throw new HttpError(403, 'only the owner can change the team notification settings');
          const next = setTaskSettings(db, body);
          addAudit(db, user.email, 'task_settings_update', { ...next });
          result = ok(next);
        }
        break;
    }
    if (!result) throw new HttpError(404, 'not found');
    return result;
  };
}
