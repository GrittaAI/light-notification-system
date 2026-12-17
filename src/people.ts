// People directory (table `people`): admins and members of the Nudge product, and the admins of the
// reminders console. Replaces admin_users (kept in the schema, no longer read or written).

import { z } from 'zod';
import { whatsappSchemaWith } from './config.js';
import type { DB } from './db.js';
import { parseOrThrow, StoreError } from './store-errors.js';
import { type DailyTimes, dailyDigestSchema, dailyTimesSchema, minutes, type NudgeSchedule, type QuietHours, quietHoursSchema, scheduleSchema } from './tasks/settings.js';

export type PersonRole = 'admin' | 'member';
export type NotifyTarget = 'default' | 'group' | 'dm';
/** Effective role of a signed-in user: 'superadmin' comes from SUPERADMIN_EMAIL and is never stored. */
export type UserRole = 'superadmin' | 'admin' | 'member';

export interface PersonRow {
  id: number;
  email: string;
  name: string;
  whatsapp: string | null;
  role: PersonRole;
  active: boolean;
  notifyTarget: NotifyTarget;
  notifyGroupId: string | null;
  /** Personal nudge timing; null = the team default. */
  leadMinutes: number | null;
  repeatMinutes: number | null;
  quietHours: QuietHours | null;
  /** Personal per-task reminders ('before' = 1 h and 10 min before, 'due' = until done); null = the team default. */
  nudgeSchedule: NudgeSchedule | null;
  /** The twice-a-day standup list on or off; null = the team default. */
  dailyDigest: boolean | null;
  /** Personal standup times; null = the team default. */
  dailyTimes: DailyTimes | null;
  /** The AI also corrects the wording of this person's voice tasks. */
  voiceTidy: boolean;
  /** When the profile picture was set (null: none). The image itself is served by /api/app/avatars/:id. */
  avatarAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PersonDbRow {
  id: number; email: string; name: string; whatsapp: string | null; role: PersonRole; active: number;
  notify_target: NotifyTarget; notify_group_id: string | null; created_at: string; updated_at: string;
  lead_minutes?: number | null; repeat_minutes?: number | null; quiet_hours?: string | null; voice_tidy?: number; avatar_at?: string | null;
  nudge_schedule?: string | null; daily_times?: string | null; daily_digest?: number | null;
}

/** A stored quiet-hours override, or null when unset or unreadable (the team default then applies). */
function parseQuiet(raw: string | null | undefined): QuietHours | null {
  if (!raw) return null;
  try {
    const r = quietHoursSchema().safeParse(JSON.parse(raw));
    return r.success ? r.data : null;
  } catch { return null; }
}

/** A stored daily-times override, or null when unset or unreadable (the team default then applies). */
function parseDaily(raw: string | null | undefined): DailyTimes | null {
  if (!raw) return null;
  try {
    const r = dailyTimesSchema().safeParse(JSON.parse(raw));
    return r.success ? r.data : null;
  } catch { return null; }
}

// 'daily' (the old twice-a-day schedule, migrated to 'before' + the standup) reads as 'before'
const parseSchedule = (raw: string | null | undefined): NudgeSchedule | null => (raw === 'before' || raw === 'due' ? raw : raw === 'daily' ? 'before' : null);

export const toPerson = (r: PersonDbRow): PersonRow => ({
  id: r.id, email: r.email, name: r.name, whatsapp: r.whatsapp, role: r.role, active: r.active === 1,
  notifyTarget: r.notify_target, notifyGroupId: r.notify_group_id,
  leadMinutes: r.lead_minutes ?? null, repeatMinutes: r.repeat_minutes ?? null, quietHours: parseQuiet(r.quiet_hours),
  nudgeSchedule: parseSchedule(r.nudge_schedule), dailyDigest: r.daily_digest === null || r.daily_digest === undefined ? null : r.daily_digest === 1,
  dailyTimes: parseDaily(r.daily_times),
  voiceTidy: r.voice_tidy !== 0, avatarAt: r.avatar_at ?? null,
  createdAt: r.created_at, updatedAt: r.updated_at,
});

const nowIso = () => new Date().toISOString();

function isUniqueViolation(err: unknown): boolean {
  const code = (err as { code?: string })?.code;
  return code === 'SQLITE_CONSTRAINT_UNIQUE' || code === 'SQLITE_CONSTRAINT_PRIMARYKEY';
}

export const personSchema = z
  .object({
    email: z.string({ error: 'Enter a valid email address' }).trim().toLowerCase().pipe(z.email({ error: 'Enter a valid email address' })),
    name: z.string({ error: 'Enter a name' }).trim().min(1, 'Enter a name').max(100, 'Use at most 100 characters'),
    whatsapp: z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? null : v), whatsappSchemaWith('Use the international format with country code, e.g. +91 98765 43210', 'Use the international format with country code, e.g. +91 98765 43210').nullable().optional()),
    role: z.enum(['admin', 'member'], { error: 'Choose a role' }).optional(),
    active: z.boolean({ error: 'Choose active or inactive' }).optional(),
    notifyTarget: z.enum(['default', 'group', 'dm'], { error: 'Choose where nudges go' }).optional(),
    notifyGroupId: z.preprocess(
      (v) => (typeof v === 'string' && v.trim() === '' ? null : v),
      z.string({ error: 'Choose a WhatsApp group' }).trim().regex(/^[\w-]+@g\.us$/, 'Choose a WhatsApp group').nullable().optional(),
    ),
  })
  .superRefine((p, ctx) => {
    if (p.notifyTarget === 'group' && !p.notifyGroupId) {
      ctx.addIssue({ code: 'custom', path: ['notifyGroupId'], message: 'Choose a WhatsApp group' });
    }
  });

export type PersonInput = z.output<typeof personSchema>;

export function listPeople(db: DB): PersonRow[] {
  return (db.prepare(`SELECT * FROM people ORDER BY name COLLATE NOCASE, id`).all() as PersonDbRow[]).map(toPerson);
}

export function getPerson(db: DB, id: number): PersonRow | undefined {
  const r = db.prepare(`SELECT * FROM people WHERE id = ?`).get(id) as PersonDbRow | undefined;
  return r && toPerson(r);
}

export function getPersonByEmail(db: DB, email: string): PersonRow | undefined {
  const r = db.prepare(`SELECT * FROM people WHERE email = ?`).get(email.trim().toLowerCase()) as PersonDbRow | undefined;
  return r && toPerson(r);
}

const DUP = 'a person with this email already exists';

const isSuper = (email: string, superadminEmail?: string) => !!superadminEmail && email === superadminEmail.trim().toLowerCase();
const SUPER_EMAIL_ERR = { email: 'is the superadmin' };

export interface PersonWriteOpts {
  /**
   * SUPERADMIN_EMAIL. Its person row (the superadmin's own task list) can be created and edited (name, WhatsApp,
   * notification fields) only by the superadmin; nobody can rename someone to it, change its role or deactivate it.
   */
  superadminEmail?: string;
  /** True when the signed-in actor is the superadmin. */
  actorIsSuperadmin?: boolean;
  /** Who is creating the person (stored as added_by). */
  addedBy?: string;
}

export function createPerson(db: DB, input: unknown, opts: PersonWriteOpts = {}): PersonRow {
  const v = parseOrThrow(personSchema, input);
  const creatingSuper = isSuper(v.email, opts.superadminEmail);
  if (creatingSuper && !opts.actorIsSuperadmin) {
    throw new StoreError('validation', 'only the superadmin can create their own person row', SUPER_EMAIL_ERR);
  }
  if (creatingSuper && v.role === 'member') throw new StoreError('validation', 'the superadmin is always an admin', { role: 'is the superadmin' });
  if (creatingSuper && v.active === false) throw new StoreError('validation', 'the superadmin cannot be inactive', { active: 'is the superadmin' });
  const now = nowIso();
  const target = v.notifyTarget ?? 'default';
  try {
    const info = db
      .prepare(
        `INSERT INTO people (email, name, whatsapp, role, active, notify_target, notify_group_id, created_at, updated_at, added_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(v.email, v.name, v.whatsapp ?? null, creatingSuper ? 'admin' : v.role ?? 'member', v.active === false ? 0 : 1, target,
        target === 'group' ? v.notifyGroupId ?? null : null, now, now, opts.addedBy ?? null);
    return getPerson(db, Number(info.lastInsertRowid))!;
  } catch (err) {
    if (isUniqueViolation(err)) throw new StoreError('conflict', DUP, { email: 'already exists' });
    throw err;
  }
}

/** Full replace of the editable fields; omitted role/active/notify fields keep their current values. */
export function updatePerson(db: DB, id: number, input: unknown, opts: PersonWriteOpts = {}): PersonRow {
  const current = getPerson(db, id);
  if (!current) throw new StoreError('not_found', 'person not found');
  const v = parseOrThrow(personSchema, input);
  const currentIsSuper = isSuper(current.email, opts.superadminEmail);
  if (!currentIsSuper && isSuper(v.email, opts.superadminEmail)) {
    throw new StoreError('validation', 'the superadmin is managed in the environment', SUPER_EMAIL_ERR);
  }
  if (currentIsSuper && !opts.actorIsSuperadmin) {
    throw new StoreError('validation', 'only the superadmin can edit their own person row', SUPER_EMAIL_ERR);
  }
  // The superadmin's own row: name, WhatsApp and notification fields are editable; email, role and active are not.
  if (currentIsSuper && v.email !== current.email) {
    throw new StoreError('validation', 'the superadmin email cannot change', SUPER_EMAIL_ERR);
  }
  if (currentIsSuper && v.role !== undefined && v.role !== 'admin') {
    throw new StoreError('validation', 'the superadmin cannot be re-roled', { role: 'is the superadmin' });
  }
  if (currentIsSuper && v.active === false) {
    throw new StoreError('validation', 'the superadmin cannot be deactivated', { active: 'is the superadmin' });
  }
  const target = v.notifyTarget ?? current.notifyTarget;
  const groupId = v.notifyGroupId === undefined ? current.notifyGroupId : v.notifyGroupId;
  if (target === 'group' && !groupId) {
    throw new StoreError('validation', 'validation failed', { notifyGroupId: 'Choose a WhatsApp group' });
  }
  try {
    db.transaction(() => {
      db.prepare(
        `UPDATE people SET email = ?, name = ?, whatsapp = ?, role = ?, active = ?, notify_target = ?, notify_group_id = ?, updated_at = ?
         WHERE id = ?`,
      ).run(v.email, v.name, v.whatsapp === undefined ? current.whatsapp : v.whatsapp, currentIsSuper ? 'admin' : v.role ?? current.role,
        (v.active ?? current.active) ? 1 : 0, target, target === 'group' ? groupId : null, nowIso(), id);
      // Sessions are keyed by email: a changed email, a deactivation or a role change signs the person out.
      // Never for the superadmin address: its sessions are not a person's to revoke.
      if (!currentIsSuper && (v.email !== current.email || (v.active ?? current.active) === false || (v.role ?? current.role) !== current.role)) {
        db.prepare(`DELETE FROM admin_sessions WHERE email = ?`).run(current.email);
      }
    })();
  } catch (err) {
    if (isUniqueViolation(err)) throw new StoreError('conflict', DUP, { email: 'already exists' });
    throw err;
  }
  return getPerson(db, id)!;
}

// ---------- profile pictures ----------

export const AVATAR_MAX_BYTES = 64 * 1024;
const AVATAR_TYPES = { 'image/webp': (b: Buffer) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP',
  'image/jpeg': (b: Buffer) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff } as const;

/** Stores a profile picture sent as a data URL (already compressed on the device). Checks type, signature and size. */
export function setAvatar(db: DB, id: number, dataUrl: unknown, nowIsoStr: string): PersonRow {
  if (!getPerson(db, id)) throw new StoreError('not_found', 'person not found');
  const m = typeof dataUrl === 'string' ? /^data:(image\/(?:webp|jpeg));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl) : null;
  if (!m) throw new StoreError('validation', 'validation failed', { image: 'Use a JPEG or WebP image' });
  const type = m[1] as keyof typeof AVATAR_TYPES;
  const bytes = Buffer.from(m[2]!, 'base64');
  if (bytes.length === 0 || bytes.length > AVATAR_MAX_BYTES) throw new StoreError('validation', 'validation failed', { image: 'The picture is too large' });
  if (!AVATAR_TYPES[type](bytes)) throw new StoreError('validation', 'validation failed', { image: 'That file is not a valid image' });
  db.prepare(`UPDATE people SET avatar = ?, avatar_type = ?, avatar_at = ?, updated_at = ? WHERE id = ?`).run(bytes, type, nowIsoStr, nowIsoStr, id);
  return getPerson(db, id)!;
}

export function clearAvatar(db: DB, id: number, nowIsoStr: string): void {
  db.prepare(`UPDATE people SET avatar = NULL, avatar_type = NULL, avatar_at = NULL, updated_at = ? WHERE id = ?`).run(nowIsoStr, id);
}

export function getAvatar(db: DB, id: number): { bytes: Buffer; type: string } | undefined {
  const r = db.prepare(`SELECT avatar, avatar_type FROM people WHERE id = ? AND avatar IS NOT NULL`).get(id) as { avatar: Buffer; avatar_type: string } | undefined;
  return r ? { bytes: r.avatar, type: r.avatar_type } : undefined;
}

// ---------- personal notification settings ----------

const blankToNull = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? null : v);

/** Every field optional (omitted = unchanged); null on a timing field = back to the team default. */
export const notifyPrefsSchema = z.object({
  whatsapp: personSchema.shape.whatsapp,
  notifyTarget: z.enum(['default', 'group', 'dm'], { error: 'Choose where nudges go' }).optional(),
  notifyGroupId: z.preprocess(blankToNull,
    z.string({ error: 'Choose a WhatsApp group' }).trim().regex(/^[\w-]+@g\.us$/, 'Choose a WhatsApp group').nullable().optional()),
  leadMinutes: minutes(1, 1440).nullable().optional(),
  repeatMinutes: minutes(5, 1440).nullable().optional(),
  quietHours: quietHoursSchema().nullable().optional(),
  nudgeSchedule: scheduleSchema().nullable().optional(),
  dailyDigest: dailyDigestSchema().nullable().optional(),
  dailyTimes: dailyTimesSchema().nullable().optional(),
  voiceTidy: z.boolean({ error: 'Turn AI wording on or off' }).optional(),
});

/** The fields only the person themselves (or the superadmin) may change after the person was created. */
export const NOTIFY_FIELDS = ['whatsapp', 'notifyTarget', 'notifyGroupId', 'leadMinutes', 'repeatMinutes', 'quietHours', 'nudgeSchedule', 'dailyDigest', 'dailyTimes', 'voiceTidy'] as const;

/** Updates a person's own notification settings (where nudges go, WhatsApp number, timing). Validated on every write. */
export function updateNotifyPrefs(db: DB, id: number, input: unknown): { before: PersonRow; after: PersonRow } {
  const before = getPerson(db, id);
  if (!before) throw new StoreError('not_found', 'person not found');
  const v = parseOrThrow(notifyPrefsSchema, input);
  const pick = <K extends keyof typeof v>(k: K, cur: PersonRow[K & keyof PersonRow]) => (v[k] === undefined ? cur : v[k]);
  const whatsapp = pick('whatsapp', before.whatsapp) as string | null;
  const target = (v.notifyTarget ?? before.notifyTarget) as NotifyTarget;
  const groupId = pick('notifyGroupId', before.notifyGroupId) as string | null;
  if (target === 'group' && !groupId) throw new StoreError('validation', 'validation failed', { notifyGroupId: 'Choose a WhatsApp group' });
  if (target === 'dm' && !whatsapp) throw new StoreError('validation', 'validation failed', { whatsapp: 'Add your WhatsApp number to get direct messages' });
  const lead = pick('leadMinutes', before.leadMinutes) as number | null;
  const repeat = pick('repeatMinutes', before.repeatMinutes) as number | null;
  const quiet = pick('quietHours', before.quietHours) as QuietHours | null;
  const schedule = pick('nudgeSchedule', before.nudgeSchedule) as NudgeSchedule | null;
  const daily = pick('dailyTimes', before.dailyTimes) as DailyTimes | null;
  const digest = pick('dailyDigest', before.dailyDigest) as boolean | null;
  const tidy = v.voiceTidy ?? before.voiceTidy;
  db.prepare(
    `UPDATE people SET whatsapp = ?, notify_target = ?, notify_group_id = ?, lead_minutes = ?, repeat_minutes = ?, quiet_hours = ?,
       nudge_schedule = ?, daily_digest = ?, daily_times = ?, voice_tidy = ?, updated_at = ?
     WHERE id = ?`,
  ).run(whatsapp, target, target === 'group' ? groupId : null, lead, repeat, quiet ? JSON.stringify(quiet) : null,
    schedule, digest === null ? null : digest ? 1 : 0, daily ? JSON.stringify(daily) : null, tidy ? 1 : 0, nowIso(), id);
  return { before, after: getPerson(db, id)! };
}

/**
 * Permanent delete (superadmin only, checked by the caller): only a DEACTIVATED person, never the superadmin's row.
 * Removes the person, the tasks they own (with their history and shares), their place on other people's shared tasks
 * (those tasks get a new version so every phone updates), access grants to or from them, nudge state, sessions and
 * pending sign-in codes. One transaction. The audit log keeps the record. Returns what was removed.
 */
export function deletePersonPermanently(db: DB, id: number, nowIsoStr: string, opts: PersonWriteOpts = {}): { person: PersonRow; tasksDeleted: number } {
  const p = getPerson(db, id);
  if (!p) throw new StoreError('not_found', 'person not found');
  if (isSuper(p.email, opts.superadminEmail)) throw new StoreError('validation', 'the superadmin cannot be deleted', { email: 'is the superadmin' });
  if (p.active) throw new StoreError('validation', 'deactivate this person before deleting them', { active: 'deactivate first' });
  return db.transaction(() => {
    const owned = (db.prepare(`SELECT id FROM tasks WHERE owner_person_id = ?`).all(id) as { id: string }[]).map((r) => r.id);
    for (const taskId of owned) {
      db.prepare(`DELETE FROM task_activity WHERE task_id = ?`).run(taskId);
      db.prepare(`DELETE FROM task_assignees WHERE task_id = ?`).run(taskId);
    }
    db.prepare(`DELETE FROM tasks WHERE owner_person_id = ?`).run(id);
    // shared tasks they were on: take them off and bump the task so other phones drop them from the People list
    const sharedOn = (db.prepare(`SELECT task_id FROM task_assignees WHERE person_id = ?`).all(id) as { task_id: string }[]).map((r) => r.task_id);
    db.prepare(`DELETE FROM task_assignees WHERE person_id = ?`).run(id);
    const bump = db.prepare(`UPDATE tasks SET version = version + 1, updated_at = ? WHERE id = ?`);
    for (const taskId of sharedOn) bump.run(nowIsoStr, taskId);
    db.prepare(`DELETE FROM access_grants WHERE grantee_person_id = ? OR owner_person_id = ?`).run(id, id);
    db.prepare(`DELETE FROM task_nudge_state WHERE owner_person_id = ?`).run(id);
    db.prepare(`DELETE FROM task_digests WHERE owner_person_id = ?`).run(id);
    db.prepare(`DELETE FROM admin_sessions WHERE email = ?`).run(p.email);
    db.prepare(`DELETE FROM login_codes WHERE email = ?`).run(p.email);
    db.prepare(`DELETE FROM oauth_grants WHERE email = ?`).run(p.email); // connected AI apps
    db.prepare(`DELETE FROM task_images WHERE task_id NOT IN (SELECT id FROM tasks)`).run(); // photos of the deleted tasks
    // updates on the deleted tasks, and this person's notices and "seen" marks (their posts on others' tasks stay, by name)
    db.prepare(`DELETE FROM task_updates WHERE task_id NOT IN (SELECT id FROM tasks)`).run();
    db.prepare(`DELETE FROM task_update_notices WHERE person_id = ? OR update_id NOT IN (SELECT id FROM task_updates)`).run(id);
    db.prepare(`DELETE FROM task_update_seen WHERE person_id = ? OR task_id NOT IN (SELECT id FROM tasks)`).run(id);
    db.prepare(`DELETE FROM people WHERE id = ?`).run(id);
    return { person: p, tasksDeleted: owned.length };
  })();
}

/** Soft delete: the person and their tasks stay, but they can no longer sign in or be nudged. */
export function deactivatePerson(db: DB, id: number, opts: PersonWriteOpts = {}): PersonRow {
  const current = getPerson(db, id);
  if (!current) throw new StoreError('not_found', 'person not found');
  if (isSuper(current.email, opts.superadminEmail)) {
    throw new StoreError('validation', 'the superadmin cannot be deactivated', { email: 'is the superadmin' });
  }
  db.transaction(() => {
    db.prepare(`UPDATE people SET active = 0, updated_at = ? WHERE id = ?`).run(nowIso(), id);
    db.prepare(`DELETE FROM admin_sessions WHERE email = ?`).run(current.email);
  })();
  return getPerson(db, id)!;
}

// ---------- roles ----------

/** 'superadmin' for the env email, else the role of an ACTIVE person, else null. */
export function roleOf(db: DB, email: string, superadminEmail: string): UserRole | null {
  const e = email.trim().toLowerCase();
  if (e === superadminEmail.toLowerCase()) return 'superadmin';
  const r = db.prepare(`SELECT role FROM people WHERE email = ? AND active = 1`).get(e) as { role: PersonRole } | undefined;
  return r ? r.role : null;
}

export interface Principal {
  email: string;
  name: string;
  role: UserRole;
  personId: number | null;
}

/** Resolves an email to a signed-in identity, or null. `allowMembers: false` (reminders console) accepts admins only. */
export function resolvePrincipal(db: DB, email: string, superadminEmail: string, allowMembers: boolean): Principal | null {
  const role = roleOf(db, email, superadminEmail);
  if (!role || (role === 'member' && !allowMembers)) return null;
  const e = email.trim().toLowerCase();
  const person = getPersonByEmail(db, e);
  return { email: e, name: person?.name ?? (e.split('@')[0] || e), role, personId: person?.id ?? null };
}

/**
 * The superadmin's own person row (so they have a task list): returns it, creating it on first use.
 * Name defaults to the part of the email before @; role is always 'admin'. A pre-existing row that is not an
 * active admin is repaired. Only the API layer's superadmin-only route calls this.
 */
export function ensureSuperadminPerson(
  db: DB, superadminEmail: string, input: { name?: unknown; whatsapp?: unknown } | undefined,
): { person: PersonRow; created: boolean; repaired: boolean } {
  const email = superadminEmail.trim().toLowerCase();
  const existing = getPersonByEmail(db, email);
  if (existing) {
    if (existing.role !== 'admin' || !existing.active) {
      db.prepare(`UPDATE people SET role = 'admin', active = 1, updated_at = ? WHERE id = ?`).run(nowIso(), existing.id);
      return { person: getPerson(db, existing.id)!, created: false, repaired: true };
    }
    return { person: existing, created: false, repaired: false };
  }
  const name = typeof input?.name === 'string' && input.name.trim() ? input.name : email.split('@')[0] || email;
  const person = createPerson(db, { email, name, whatsapp: input?.whatsapp, role: 'admin' },
    { superadminEmail: email, actorIsSuperadmin: true, addedBy: email });
  return { person, created: true, repaired: false };
}
