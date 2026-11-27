// Access control for task lists. Every /api/app route goes through here; the UI only hides things.
//   - Only the owner (and the superadmin, for support) edits a list: nobody creates or changes tasks in someone
//     else's list. People on a shared task can still work on that task (checked in the API).
//   - Admins see every list, read-only; members see the lists an access grant opens to them, read-only
//     (a grant's level is kept but no longer gives edit).
//   - Deactivated people have no access.

import type { DB } from '../db.js';
import type { UserRole } from '../people.js';

export type AccessLevel = 'view' | 'edit';

/** The signed-in user as far as access is concerned (a SessionUser fits). */
export interface Actor {
  email: string;
  role: UserRole;
  personId: number | null;
}

export interface OwnerEntry {
  id: number;
  name: string;
  level: AccessLevel;
  avatarAt: string | null;
}

interface PersonLite { id: number; name: string; active: number; avatar_at?: string | null }

const person = (db: DB, id: number) =>
  db.prepare(`SELECT id, name, active FROM people WHERE id = ?`).get(id) as PersonLite | undefined;

/** The actor's own person row must be active (the superadmin may have none). */
function actorActive(db: DB, actor: Actor): boolean {
  if (actor.role === 'superadmin') return true;
  if (actor.personId === null) return false;
  return person(db, actor.personId)?.active === 1;
}

export function accessLevel(db: DB, actor: Actor, ownerPersonId: number): AccessLevel | null {
  if (!actorActive(db, actor)) return null;
  const owner = person(db, ownerPersonId);
  if (!owner) return null;
  if (actor.role === 'superadmin') return 'edit';
  if (actor.personId === ownerPersonId && owner.active === 1) return 'edit';
  if (actor.role === 'admin') return 'view';
  if (owner.active !== 1) return null;
  if (actor.personId === null) return null;
  const g = db
    .prepare(`SELECT level FROM access_grants WHERE grantee_person_id = ? AND owner_person_id = ?`)
    .get(actor.personId, ownerPersonId) as { level: AccessLevel } | undefined;
  return g ? 'view' : null;
}

export const canView = (db: DB, actor: Actor, ownerPersonId: number): boolean => accessLevel(db, actor, ownerPersonId) !== null;
export const canEdit = (db: DB, actor: Actor, ownerPersonId: number): boolean => accessLevel(db, actor, ownerPersonId) === 'edit';

/** Active people whose lists the actor can see, the actor first, then by name. */
export function visibleOwners(db: DB, actor: Actor): OwnerEntry[] {
  if (!actorActive(db, actor)) return [];
  const all = db.prepare(`SELECT id, name, active, avatar_at FROM people WHERE active = 1 ORDER BY name COLLATE NOCASE, id`).all() as PersonLite[];
  let out: OwnerEntry[];
  const entry = (p: PersonLite, level: AccessLevel): OwnerEntry => ({ id: p.id, name: p.name, level, avatarAt: p.avatar_at ?? null });
  if (actor.role === 'superadmin') {
    out = all.map((p) => entry(p, 'edit'));
  } else if (actor.role === 'admin') {
    out = all.map((p) => entry(p, p.id === actor.personId ? 'edit' : 'view'));
  } else {
    const grants = new Map(
      (db.prepare(`SELECT owner_person_id, level FROM access_grants WHERE grantee_person_id = ?`).all(actor.personId) as
        { owner_person_id: number; level: AccessLevel }[]).map((g) => [g.owner_person_id, g.level]),
    );
    out = all.flatMap((p) => {
      if (p.id === actor.personId) return [entry(p, 'edit')];
      return grants.has(p.id) ? [entry(p, 'view')] : [];
    });
  }
  return [...out.filter((o) => o.id === actor.personId), ...out.filter((o) => o.id !== actor.personId)];
}
