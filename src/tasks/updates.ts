// Task updates: monday.com-style posts on a task, with replies, each showing who posted it and when.
// Anyone who can see the task can post and reply; authors (and the superadmin) edit or delete their own.
// Every new update or reply queues a direct WhatsApp message to everyone involved in the task (owner + people on
// it) except the author, in the same transaction as the post (sent by the nudge job). Access is checked by the API.

import { currentSource, sourceDetails } from './source.js';
import { z } from 'zod';
import type { DB } from '../db.js';
import { parseOrThrow, StoreError } from '../store-errors.js';
import { type TaskRow, UUID_V4 } from './store.js';

export const MAX_UPDATE_CHARS = 5000;

export interface UpdateImage { id: string; width: number | null; height: number | null }
export interface TaskUpdate {
  id: string;
  taskId: string;
  parentId: string | null;
  author: string;
  authorName: string;
  authorPersonId: number | null;
  body: string;
  createdAt: string;
  editedAt: string | null;
  /** People @tagged in it (person ids). */
  mentions: number[];
  /** Posted through an AI connection: its name; null when posted in the app. */
  via: string | null;
  /** Who asked the AI to post it, as the AI reported it (not verified). */
  requestedBy: string | null;
  images: UpdateImage[];
  replies: TaskUpdate[];
}

export const updateInputSchema = z.object({
  body: z.string({ error: 'Write something first' }).trim().min(1, 'Write something first').max(MAX_UPDATE_CHARS, `Use at most ${MAX_UPDATE_CHARS} characters`),
  parentId: z.string().regex(UUID_V4, 'parentId must be a UUID v4').nullable().optional(),
  /** People @tagged (person ids): they are told, and added to the task when they are not on it yet. */
  mentions: z.array(z.number().int().positive()).max(20, 'Tag at most 20 people').optional(),
});

interface Row { id: string; task_id: string; parent_id: string | null; author: string; author_name: string; body: string; created_at: string; edited_at: string | null; deleted_at: string | null; mentions: string | null; via?: string | null; requested_by?: string | null }

const parseMentions = (raw: string | null): number[] => { try { const v = JSON.parse(raw ?? '[]'); return Array.isArray(v) ? v.filter((x) => Number.isInteger(x)) : []; } catch { return []; } };

/** The task's updates, newest first, each with its replies (oldest first) and photos. Deleted ones are left out. */
export function listUpdates(db: DB, taskId: string): TaskUpdate[] {
  const rows = db.prepare(`SELECT * FROM task_updates WHERE task_id = ? AND deleted_at IS NULL ORDER BY created_at, id`).all(taskId) as Row[];
  const imgs = db.prepare(`SELECT id, update_id, width, height FROM task_images WHERE task_id = ? AND update_id IS NOT NULL AND deleted_at IS NULL ORDER BY created_at, id`)
    .all(taskId) as { id: string; update_id: string; width: number | null; height: number | null }[];
  const people = new Map((db.prepare(`SELECT id, email FROM people`).all() as { id: number; email: string }[]).map((p) => [p.email, p.id]));
  const byId = new Map<string, TaskUpdate>();
  for (const r of rows) {
    byId.set(r.id, {
      id: r.id, taskId: r.task_id, parentId: r.parent_id, author: r.author, authorName: r.author_name, authorPersonId: people.get(r.author) ?? null,
      body: r.body, createdAt: r.created_at, editedAt: r.edited_at, mentions: parseMentions(r.mentions), via: r.via ?? null, requestedBy: r.requested_by ?? null, images: [], replies: [],
    });
  }
  for (const i of imgs) byId.get(i.update_id)?.images.push({ id: i.id, width: i.width, height: i.height });
  const top: TaskUpdate[] = [];
  for (const u of byId.values()) {
    if (u.parentId) { const p = byId.get(u.parentId); if (p) p.replies.push(u); } // a reply to a deleted update is hidden with it
    else top.push(u);
  }
  return top.reverse();
}

/** People involved in a task: the owner and everyone on it. */
const involved = (task: TaskRow) => [...new Set([task.ownerPersonId, ...task.assignees])];

/**
 * Checks @mentions: active team members; on a private task only people already on it. Returns those not on the task
 * yet (they get added). The author tagging themselves is ignored.
 */
function checkMentions(db: DB, task: TaskRow, mentions: number[], authorId: number | null): { tagged: number[]; toAdd: number[] } {
  const tagged = [...new Set(mentions)].filter((p) => p !== authorId);
  const on = new Set(involved(task));
  for (const p of tagged) {
    const r = db.prepare(`SELECT active FROM people WHERE id = ?`).get(p) as { active: number } | undefined;
    if (!r || r.active !== 1) throw new StoreError('validation', 'validation failed', { mentions: 'Tag active people from the team' });
    if (task.private && !on.has(p)) throw new StoreError('validation', 'validation failed', { mentions: 'On a private task you can only tag people already on it' });
  }
  return { tagged, toAdd: tagged.filter((p) => !on.has(p)) };
}

/** Adds tagged people to the task (shared) and queues their notices; runs inside the post's transaction. */
function applyMentions(db: DB, task: TaskRow, updateId: string, m: { tagged: number[]; toAdd: number[] }, actor: { email: string; personId: number | null }, nowIso: string): void {
  if (m.toAdd.length) {
    const ins = db.prepare(`INSERT OR IGNORE INTO task_assignees (task_id, person_id, added_by, added_at) VALUES (?, ?, ?, ?)`);
    for (const p of m.toAdd) ins.run(task.id, p, actor.email, nowIso);
    // the task's people changed: other devices must pull it (and stale edits see a conflict)
    db.prepare(`UPDATE tasks SET version = version + 1, updated_at = ? WHERE id = ?`).run(nowIso, task.id);
    db.prepare(`INSERT INTO task_activity (task_id, at, actor, action, details) VALUES (?, ?, ?, 'update', ?)`)
      .run(task.id, nowIso, actor.email, JSON.stringify({ fields: ['assignees'], changes: {}, assignees: { added: m.toAdd, removed: [] }, via: 'mention', ...sourceDetails() }));
  }
  const tag = db.prepare(`INSERT INTO task_update_notices (update_id, person_id, created_at, mentioned) VALUES (?, ?, ?, 1)
    ON CONFLICT(update_id, person_id) DO UPDATE SET mentioned = 1 WHERE status = 'pending'`);
  for (const p of m.tagged) if (p !== actor.personId) tag.run(updateId, p, nowIso);
}

/**
 * Posts an update (or a reply with parentId). Idempotent by id: the same id again returns the existing post unchanged
 * (a retried request), unless the author is editing it (see editUpdate). Queues the WhatsApp messages.
 */
export function postUpdate(db: DB, task: TaskRow, id: string, input: unknown, actor: { email: string; name: string; personId: number | null }, nowIso: string): { created: boolean } {
  const existing = db.prepare(`SELECT task_id FROM task_updates WHERE id = ?`).get(id) as { task_id: string } | undefined;
  if (existing) {
    if (existing.task_id !== task.id) throw new StoreError('validation', 'validation failed', { id: 'That id belongs to another task' });
    return { created: false };
  }
  const v = parseOrThrow(updateInputSchema, input);
  if (v.parentId) {
    const p = db.prepare(`SELECT parent_id FROM task_updates WHERE id = ? AND task_id = ? AND deleted_at IS NULL`).get(v.parentId, task.id) as { parent_id: string | null } | undefined;
    if (!p) throw new StoreError('validation', 'validation failed', { parentId: 'That update no longer exists' });
    if (p.parent_id) throw new StoreError('validation', 'validation failed', { parentId: 'Reply to the update, not to a reply' });
  }
  const m = checkMentions(db, task, v.mentions ?? [], actor.personId);
  db.transaction(() => {
    const src = currentSource();
    db.prepare(`INSERT INTO task_updates (id, task_id, parent_id, author, author_name, body, created_at, mentions, via, requested_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, task.id, v.parentId ?? null, actor.email.toLowerCase(), actor.name, v.body, nowIso, m.tagged.length ? JSON.stringify(m.tagged) : null,
        src?.via ?? null, src?.requestedBy ?? null);
    // other devices see the new summary on their next pull; the version is NOT bumped (no edit conflicts)
    db.prepare(`UPDATE tasks SET updated_at = ? WHERE id = ?`).run(nowIso, task.id);
    if (actor.personId !== null) seen(db, task.id, actor.personId, nowIso);
    const ins = db.prepare(`INSERT OR IGNORE INTO task_update_notices (update_id, person_id, created_at) VALUES (?, ?, ?)`);
    for (const p of involved(task)) if (p !== actor.personId) ins.run(id, p, nowIso);
    applyMentions(db, task, id, m, actor, nowIso);
  })();
  return { created: true };
}

/** Changes the text of one's own update (the superadmin may edit any). */
export function editUpdate(db: DB, task: TaskRow, id: string, input: unknown, actor: { email: string; superadmin: boolean; personId?: number | null }, nowIso: string): void {
  const r = db.prepare(`SELECT author, mentions FROM task_updates WHERE id = ? AND task_id = ? AND deleted_at IS NULL`).get(id, task.id) as { author: string; mentions: string | null } | undefined;
  if (!r) throw new StoreError('not_found', 'not found');
  if (r.author !== actor.email.toLowerCase() && !actor.superadmin) throw new StoreError('validation', 'validation failed', { id: 'You can only edit your own updates' });
  const v = parseOrThrow(updateInputSchema.pick({ body: true, mentions: true }), input);
  const before = parseMentions(r.mentions);
  const authorId = (db.prepare(`SELECT id FROM people WHERE email = ?`).get(r.author) as { id: number } | undefined)?.id ?? null;
  // people newly tagged by the edit are told (and added) too; earlier tags stay as they were
  const m = v.mentions ? checkMentions(db, task, v.mentions.filter((p) => !before.includes(p)), authorId) : { tagged: [], toAdd: [] };
  db.transaction(() => {
    db.prepare(`UPDATE task_updates SET body = ?, edited_at = ?, mentions = ? WHERE id = ?`)
      .run(v.body, nowIso, v.mentions ? JSON.stringify([...new Set([...before, ...m.tagged])]) : r.mentions, id);
    db.prepare(`UPDATE tasks SET updated_at = ? WHERE id = ?`).run(nowIso, task.id);
    applyMentions(db, task, id, m, { email: actor.email, personId: authorId }, nowIso);
  })();
}

/** Deletes one's own update (with its replies and photos). Idempotent. */
export function deleteUpdate(db: DB, task: TaskRow, id: string, actor: { email: string; superadmin: boolean }, nowIso: string): void {
  const r = db.prepare(`SELECT author, deleted_at FROM task_updates WHERE id = ? AND task_id = ?`).get(id, task.id) as { author: string; deleted_at: string | null } | undefined;
  if (!r || r.deleted_at) return;
  if (r.author !== actor.email.toLowerCase() && !actor.superadmin) throw new StoreError('validation', 'validation failed', { id: 'You can only delete your own updates' });
  db.transaction(() => {
    const ids = [id, ...(db.prepare(`SELECT id FROM task_updates WHERE parent_id = ?`).all(id) as { id: string }[]).map((x) => x.id)];
    for (const u of ids) {
      db.prepare(`UPDATE task_updates SET deleted_at = ?, body = '' WHERE id = ?`).run(nowIso, u);
      db.prepare(`UPDATE task_images SET deleted_at = ?, data = NULL WHERE update_id = ?`).run(nowIso, u);
      db.prepare(`UPDATE task_update_notices SET status = 'skipped', done_at = ?, last_error = 'deleted' WHERE update_id = ? AND status = 'pending'`).run(nowIso, u);
    }
    db.prepare(`UPDATE tasks SET updated_at = ? WHERE id = ?`).run(nowIso, task.id);
  })();
}

/** Marks the task's updates as seen by this person now (the "new" badge). */
export function seen(db: DB, taskId: string, personId: number, nowIso: string): void {
  db.prepare(`INSERT INTO task_update_seen (task_id, person_id, seen_at) VALUES (?, ?, ?)
    ON CONFLICT(task_id, person_id) DO UPDATE SET seen_at = excluded.seen_at`).run(taskId, personId, nowIso);
}

export interface UpdateSummary { count: number; unseen: number; last: { authorName: string; body: string; at: string } | null }

/** For the task list: how many updates (and replies) each task has, how many this person has not seen, and the latest. */
export function updateSummaries(db: DB, taskIds: string[], viewer: { email: string; personId: number | null }): Map<string, UpdateSummary> {
  const out = new Map<string, UpdateSummary>();
  for (let i = 0; i < taskIds.length; i += 500) {
    const chunk = taskIds.slice(i, i + 500);
    if (!chunk.length) continue;
    const marks = chunk.map(() => '?').join(',');
    const rows = db.prepare(
      `SELECT u.task_id, COUNT(*) AS n,
              SUM(CASE WHEN u.author != ? AND (s.seen_at IS NULL OR u.created_at > s.seen_at) THEN 1 ELSE 0 END) AS unseen
       FROM task_updates u LEFT JOIN task_update_seen s ON s.task_id = u.task_id AND s.person_id = ?
       WHERE u.task_id IN (${marks}) AND u.deleted_at IS NULL GROUP BY u.task_id`,
    ).all(viewer.email.toLowerCase(), viewer.personId ?? -1, ...chunk) as { task_id: string; n: number; unseen: number }[];
    const last = db.prepare(
      `SELECT task_id, author_name, body, created_at FROM task_updates u WHERE task_id IN (${marks}) AND deleted_at IS NULL
         AND created_at = (SELECT MAX(created_at) FROM task_updates v WHERE v.task_id = u.task_id AND v.deleted_at IS NULL)`,
    ).all(...chunk) as { task_id: string; author_name: string; body: string; created_at: string }[];
    for (const r of rows) out.set(r.task_id, { count: r.n, unseen: r.unseen, last: null });
    for (const l of last) {
      const s = out.get(l.task_id);
      if (s && !s.last) s.last = { authorName: l.author_name, body: l.body.length > 140 ? `${l.body.slice(0, 140)}…` : l.body, at: l.created_at };
    }
  }
  return out;
}
