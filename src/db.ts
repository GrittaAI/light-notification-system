import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';

export type DB = Database.Database;

// All timestamps are ISO-8601 UTC strings, e.g. "2026-11-15T09:30:00.000Z".
const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  event_id       TEXT NOT NULL,
  calendar_id    TEXT NOT NULL,
  client_name    TEXT NOT NULL,
  title          TEXT NOT NULL DEFAULT '',
  start_utc      TEXT NOT NULL,
  end_utc        TEXT NOT NULL,
  status         TEXT NOT NULL,          -- confirmed | tentative | cancelled
  meet_link      TEXT,
  attendees_json TEXT NOT NULL DEFAULT '[]',
  updated_at     TEXT NOT NULL,
  first_seen_utc TEXT NOT NULL,          -- set on first insert, never updated
  PRIMARY KEY (event_id, calendar_id)
);

CREATE INDEX IF NOT EXISTS idx_events_start ON events (start_utc);

-- calendar_id is part of the key: one Google invite can sit on several client
-- calendars with the same event_id, and each client group needs its own reminder.
CREATE TABLE IF NOT EXISTS sent_reminders (
  event_id    TEXT NOT NULL,
  calendar_id TEXT NOT NULL,
  start_utc   TEXT NOT NULL,
  offset_min  INTEGER NOT NULL,
  sent_at     TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'sent' CHECK (status IN ('sent', 'missed')),
  UNIQUE (event_id, calendar_id, start_utc, offset_min)
);

-- Small key/value store, e.g. last_successful_sync for the health check.
CREATE TABLE IF NOT EXISTS kv (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Configuration managed in the admin UI (see src/store.ts).
CREATE TABLE IF NOT EXISTS closers (
  id         INTEGER PRIMARY KEY,
  name       TEXT NOT NULL,
  email      TEXT NOT NULL UNIQUE,       -- lowercased
  whatsapp   TEXT NOT NULL,              -- digits only
  active     INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS clients (
  id                INTEGER PRIMARY KEY,
  name              TEXT NOT NULL,
  calendar_id       TEXT NOT NULL UNIQUE,
  whatsapp_group_id TEXT NOT NULL,       -- ends in @g.us
  active            INTEGER NOT NULL DEFAULT 1,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,              -- JSON
  updated_at TEXT NOT NULL
);

-- The superadmin comes from the environment and is never stored here.
CREATE TABLE IF NOT EXISTS admin_users (
  email      TEXT PRIMARY KEY,           -- lowercased
  role       TEXT NOT NULL CHECK (role IN ('admin')),
  added_by   TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_sessions (
  token_hash TEXT PRIMARY KEY,           -- sha256 of the cookie token
  email      TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

-- People directory (replaces admin_users, which is kept but no longer used).
CREATE TABLE IF NOT EXISTS people (
  id              INTEGER PRIMARY KEY,
  email           TEXT NOT NULL UNIQUE,   -- lowercased
  name            TEXT NOT NULL,
  whatsapp        TEXT,                   -- digits only, or NULL
  role            TEXT NOT NULL CHECK (role IN ('admin', 'member')),
  active          INTEGER NOT NULL DEFAULT 1,
  notify_target   TEXT NOT NULL DEFAULT 'default' CHECK (notify_target IN ('default', 'group', 'dm')),
  notify_group_id TEXT,                   -- ends in @g.us when notify_target = 'group'
  lead_minutes    INTEGER,                -- personal nudge timing; NULL = the team default (tasks.* settings)
  repeat_minutes  INTEGER,
  quiet_hours     TEXT,                   -- JSON {enabled,start,end}; NULL = the team default
  nudge_schedule  TEXT,                   -- per-task reminders: 'before' (1 h and 10 min before) | 'due' (until done); NULL = the team default
  daily_digest    INTEGER,                -- the twice-a-day standup list: 1 on, 0 off; NULL = the team default
  daily_times     TEXT,                   -- JSON {start,end} HH:MM IST for the standup; NULL = the team default
  voice_tidy      INTEGER NOT NULL DEFAULT 1, -- 1: the AI also corrects the wording of voice tasks
  avatar          BLOB,                   -- profile picture, compressed on the device (WebP/JPEG, <= 64 KB)
  avatar_type     TEXT,
  avatar_at       TEXT,                   -- when it was set; part of the image URL so caches refresh
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  added_by        TEXT                    -- who created the person; NULL for rows migrated without it
);

-- One pending email sign-in code per address; only its sha256 is stored.
CREATE TABLE IF NOT EXISTS login_codes (
  email      TEXT PRIMARY KEY,
  code_hash  TEXT NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

-- MCP connector (Claude, ChatGPT): OAuth clients registered by dynamic client registration (public clients, PKCE).
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id     TEXT PRIMARY KEY,
  client_name   TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,          -- JSON array
  created_at    TEXT NOT NULL
);
-- Authorization codes: single use, 5 minutes, only the sha256 is stored.
CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash      TEXT PRIMARY KEY,
  client_id      TEXT NOT NULL,
  email          TEXT NOT NULL,
  redirect_uri   TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  resource       TEXT NOT NULL,
  scope          TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  expires_at     TEXT NOT NULL,
  label          TEXT                   -- the connection's name the person typed on the consent page
);
-- One row per connection (a person allowed a client). Tokens are stored as sha256 only; the refresh token
-- is replaced on every use (prev_refresh_hash catches reuse of an old one, which revokes the connection).
CREATE TABLE IF NOT EXISTS oauth_grants (
  id                 INTEGER PRIMARY KEY,
  client_id          TEXT NOT NULL,
  email              TEXT NOT NULL,
  scope              TEXT NOT NULL,
  resource           TEXT NOT NULL,
  access_hash        TEXT UNIQUE,
  access_expires_at  TEXT,
  refresh_hash       TEXT UNIQUE,
  prev_refresh_hash  TEXT,
  refresh_expires_at TEXT NOT NULL,
  created_at         TEXT NOT NULL,
  last_used_at       TEXT,
  label              TEXT                -- the connection's name (e.g. "Ravi's Claude"), shown as the source of its changes
);
CREATE INDEX IF NOT EXISTS idx_oauth_grants_email ON oauth_grants (email);

CREATE TABLE IF NOT EXISTS access_grants (
  id                 INTEGER PRIMARY KEY,
  grantee_person_id  INTEGER NOT NULL REFERENCES people(id),
  owner_person_id    INTEGER NOT NULL REFERENCES people(id),
  level              TEXT NOT NULL CHECK (level IN ('view', 'edit')),
  created_by         TEXT NOT NULL,
  created_at         TEXT NOT NULL,
  UNIQUE (grantee_person_id, owner_person_id)
);

CREATE TABLE IF NOT EXISTS tasks (
  id                  TEXT PRIMARY KEY,   -- UUID v4, may be generated by the client
  owner_person_id     INTEGER NOT NULL REFERENCES people(id),
  title               TEXT NOT NULL,
  notes               TEXT NOT NULL DEFAULT '',
  status              TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo', 'in_progress', 'done')),
  priority            TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('low', 'medium', 'high', 'urgent')),
  due_at              TEXT,               -- UTC ISO
  checklist_json      TEXT NOT NULL DEFAULT '[]',
  snoozed_until       TEXT,
  completed_at        TEXT,
  first_alert_sent_at TEXT,
  last_notified_at    TEXT,
  created_by          TEXT NOT NULL,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  version             INTEGER NOT NULL DEFAULT 1,
  deleted_at          TEXT,
  private             INTEGER NOT NULL DEFAULT 0, -- 1: only the owner, people on the task and the superadmin see it
  repeat              TEXT,               -- JSON repeat rule (src/tasks/repeat.ts) or NULL; needs due_at
  repeat_of           TEXT,               -- on the done copy of one occurrence: the repeating task's id
  notify_target       TEXT,               -- where this task's nudges go: NULL = each person's own setting, 'group', 'dm'
  notify_group_id     TEXT                -- the WhatsApp group when notify_target = 'group'
);
CREATE INDEX IF NOT EXISTS idx_tasks_owner_status ON tasks (owner_person_id, status);
CREATE INDEX IF NOT EXISTS idx_tasks_due ON tasks (due_at);
CREATE INDEX IF NOT EXISTS idx_tasks_updated ON tasks (updated_at);

-- Reference photos on a task (compressed on the device: WebP/JPEG, max 1600 px, <= 700 KB; up to 10 per task).
-- id is chosen by the app (UUID v4) so an upload queued offline is idempotent. A removed photo keeps its row
-- (deleted_at) without the data.
CREATE TABLE IF NOT EXISTS task_images (
  id         TEXT PRIMARY KEY,
  task_id    TEXT NOT NULL,
  type       TEXT NOT NULL,
  width      INTEGER,
  height     INTEGER,
  bytes      INTEGER NOT NULL,
  data       BLOB,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_task_images_task ON task_images (task_id);

-- Task updates (monday.com-style posts) and replies (parent_id). id is chosen by the app (UUID v4) so a post queued
-- offline is idempotent. author_name is kept as posted. A deleted update keeps its row (deleted_at) without the text.
CREATE TABLE IF NOT EXISTS task_updates (
  id          TEXT PRIMARY KEY,
  task_id     TEXT NOT NULL,
  parent_id   TEXT,
  author      TEXT NOT NULL,
  author_name TEXT NOT NULL,
  body        TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  edited_at   TEXT,
  deleted_at  TEXT
);
CREATE INDEX IF NOT EXISTS idx_task_updates_task ON task_updates (task_id, created_at);
-- When each person last looked at a task's updates (the "new" badge).
CREATE TABLE IF NOT EXISTS task_update_seen (
  task_id   TEXT NOT NULL,
  person_id INTEGER NOT NULL,
  seen_at   TEXT NOT NULL,
  PRIMARY KEY (task_id, person_id)
);
-- A direct WhatsApp message to each person on the task (except the author) for every update and reply, queued in the
-- same transaction as the post and sent by the nudge job.
CREATE TABLE IF NOT EXISTS task_update_notices (
  id          INTEGER PRIMARY KEY,
  update_id   TEXT NOT NULL,
  person_id   INTEGER NOT NULL,
  created_at  TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'skipped', 'failed')),
  attempts    INTEGER NOT NULL DEFAULT 0,
  last_error  TEXT,
  done_at     TEXT,
  UNIQUE (update_id, person_id)
);
CREATE INDEX IF NOT EXISTS idx_update_notices_pending ON task_update_notices (status, id);

-- The 'before' schedule: which reminder (minutes before due) went to whom for a task's current due time. due_at is
-- in the key, so a new due time gets fresh reminders. person_id 0 = the task's WhatsApp group.
CREATE TABLE IF NOT EXISTS task_reminders_sent (
  task_id    TEXT NOT NULL,
  person_id  INTEGER NOT NULL,
  due_at     TEXT NOT NULL,
  offset_min INTEGER NOT NULL,
  sent_at    TEXT NOT NULL,
  PRIMARY KEY (task_id, person_id, due_at, offset_min)
);

-- WhatsApp messages "X added you to a task" / "X removed you from a task", queued in the same transaction as the
-- change and sent by the nudge job (retried until sent). An add and a remove of the same person that were never
-- sent cancel out.
CREATE TABLE IF NOT EXISTS task_share_notices (
  id          INTEGER PRIMARY KEY,
  task_id     TEXT NOT NULL,
  person_id   INTEGER NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('added', 'removed')),
  actor       TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'skipped', 'failed')),
  attempts    INTEGER NOT NULL DEFAULT 0,
  last_error  TEXT,
  done_at     TEXT
);
CREATE INDEX IF NOT EXISTS idx_share_notices_pending ON task_share_notices (status, created_at);

-- Shared tasks: people on a task besides its owner. Each has their own nudge state, so everyone is nudged
-- separately (own channel, timing, quiet hours). Re-arming a task clears first_alert_sent_at here too.
CREATE TABLE IF NOT EXISTS task_assignees (
  task_id             TEXT NOT NULL,
  person_id           INTEGER NOT NULL,
  added_by            TEXT,
  added_at            TEXT NOT NULL,
  first_alert_sent_at TEXT,
  last_notified_at    TEXT,
  PRIMARY KEY (task_id, person_id)
);
CREATE INDEX IF NOT EXISTS idx_task_assignees_person ON task_assignees (person_id);

CREATE TABLE IF NOT EXISTS task_activity (
  id      INTEGER PRIMARY KEY,
  task_id TEXT NOT NULL,
  at      TEXT NOT NULL,
  actor   TEXT NOT NULL,
  action  TEXT NOT NULL,
  details TEXT NOT NULL DEFAULT '{}'      -- JSON, never secrets
);
CREATE INDEX IF NOT EXISTS idx_task_activity_task ON task_activity (task_id, id);

CREATE TABLE IF NOT EXISTS task_digests (
  id              INTEGER PRIMARY KEY,
  owner_person_id INTEGER NOT NULL,
  sent_at         TEXT NOT NULL,
  target          TEXT NOT NULL,
  task_ids        TEXT NOT NULL           -- JSON array
);

CREATE TABLE IF NOT EXISTS task_nudge_state (
  owner_person_id INTEGER PRIMARY KEY,
  next_digest_at  TEXT,
  last_digest_at  TEXT,
  last_daily_at   TEXT,                   -- the standup slot (start/end of day, UTC) last handled
  daily_sent      TEXT                    -- JSON ["<slot>|<chat id>"]: standup chats already sent for the current slot (retry only the rest)
);

-- Assistant (MCP) WhatsApp conversations: what the assistant sent a person, and their replies.
CREATE TABLE IF NOT EXISTS assistant_messages (
  id            TEXT PRIMARY KEY,         -- UUID, the conversation_id
  person_id     INTEGER NOT NULL,
  wa_message_id TEXT,
  text          TEXT NOT NULL,
  expects_reply INTEGER NOT NULL DEFAULT 1,
  client_name   TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  sent_by       TEXT                      -- email of the signed-in person whose assistant sent it (NULL = older rows, sent to themselves)
);
CREATE INDEX IF NOT EXISTS idx_assistant_messages_person ON assistant_messages (person_id, created_at);
CREATE TABLE IF NOT EXISTS whatsapp_inbox (
  id                INTEGER PRIMARY KEY,
  wa_message_id     TEXT NOT NULL UNIQUE,
  person_id         INTEGER NOT NULL,
  conversation_id   TEXT,
  kind              TEXT NOT NULL CHECK (kind IN ('text', 'voice', 'other')),
  body              TEXT NOT NULL DEFAULT '',
  transcript        TEXT,
  transcript_status TEXT NOT NULL DEFAULT 'none' CHECK (transcript_status IN ('none', 'pending', 'done', 'failed', 'unavailable')),
  reply_to_wa_id    TEXT,
  received_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_whatsapp_inbox_person ON whatsapp_inbox (person_id, received_at);
CREATE INDEX IF NOT EXISTS idx_whatsapp_inbox_conv ON whatsapp_inbox (conversation_id);

CREATE TABLE IF NOT EXISTS audit_log (
  id      INTEGER PRIMARY KEY,
  at      TEXT NOT NULL,
  actor   TEXT NOT NULL,
  action  TEXT NOT NULL,
  details TEXT NOT NULL                  -- JSON, never secrets
);
`;

export function setKv(db: DB, key: string, value: string): void {
  db.prepare(
    `INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, value, new Date().toISOString());
}

export function getKv(db: DB, key: string): string | undefined {
  const row = db.prepare(`SELECT value FROM kv WHERE key = ?`).get(key) as { value: string } | undefined;
  return row?.value;
}

/**
 * One-off: databases created before calendar_id was added have the old
 * sent_reminders table. It held no real data, so drop it and let SCHEMA recreate it.
 */
function dropLegacySentReminders(db: DB): void {
  const cols = db.prepare(`PRAGMA table_info(sent_reminders)`).all() as { name: string }[];
  if (cols.length > 0 && !cols.some((c) => c.name === 'calendar_id')) {
    db.exec(`DROP TABLE sent_reminders`);
  }
}

function hasColumn(db: DB, table: string, column: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return cols.some((c) => c.name === column);
}

/** Adds columns introduced after a database was created (CREATE TABLE IF NOT EXISTS won't). */
function addMissingColumns(db: DB): void {
  db.transaction(() => {
    if (!hasColumn(db, 'events', 'first_seen_utc')) {
      db.exec(`ALTER TABLE events ADD COLUMN first_seen_utc TEXT`);
      db.exec(`UPDATE events SET first_seen_utc = updated_at WHERE first_seen_utc IS NULL`);
    }
    // Sessions: members get 30-day sliding sessions (sliding = 1, extended_at = last extension).
    if (!hasColumn(db, 'admin_sessions', 'sliding')) {
      db.exec(`ALTER TABLE admin_sessions ADD COLUMN sliding INTEGER NOT NULL DEFAULT 0`);
    }
    if (!hasColumn(db, 'admin_sessions', 'extended_at')) {
      db.exec(`ALTER TABLE admin_sessions ADD COLUMN extended_at TEXT`);
    }
    if (!hasColumn(db, 'people', 'added_by')) {
      db.exec(`ALTER TABLE people ADD COLUMN added_by TEXT`);
    }
    // Personal nudge timing (NULL = team default).
    if (!hasColumn(db, 'people', 'lead_minutes')) db.exec(`ALTER TABLE people ADD COLUMN lead_minutes INTEGER`);
    if (!hasColumn(db, 'people', 'repeat_minutes')) db.exec(`ALTER TABLE people ADD COLUMN repeat_minutes INTEGER`);
    if (!hasColumn(db, 'people', 'quiet_hours')) db.exec(`ALTER TABLE people ADD COLUMN quiet_hours TEXT`);
    // Twice-a-day schedule (NULL = team default; the team default is 'daily' at 09:00 and 18:00 IST).
    if (!hasColumn(db, 'people', 'nudge_schedule')) db.exec(`ALTER TABLE people ADD COLUMN nudge_schedule TEXT`);
    if (!hasColumn(db, 'people', 'daily_times')) db.exec(`ALTER TABLE people ADD COLUMN daily_times TEXT`);
    if (!hasColumn(db, 'task_nudge_state', 'last_daily_at')) db.exec(`ALTER TABLE task_nudge_state ADD COLUMN last_daily_at TEXT`);
    // The standup becomes its own switch next to the per-task reminders (NULL = team default, which is on).
    // Where a change came from: the AI connection's name and who the AI says asked (NULL = made in the app).
    if (!hasColumn(db, 'tasks', 'created_via')) db.exec(`ALTER TABLE tasks ADD COLUMN created_via TEXT`);
    if (!hasColumn(db, 'tasks', 'requested_by')) db.exec(`ALTER TABLE tasks ADD COLUMN requested_by TEXT`);
    if (!hasColumn(db, 'task_updates', 'via')) db.exec(`ALTER TABLE task_updates ADD COLUMN via TEXT`);
    if (!hasColumn(db, 'task_updates', 'requested_by')) db.exec(`ALTER TABLE task_updates ADD COLUMN requested_by TEXT`);
    if (!hasColumn(db, 'oauth_codes', 'label')) db.exec(`ALTER TABLE oauth_codes ADD COLUMN label TEXT`);
    if (!hasColumn(db, 'oauth_grants', 'label')) db.exec(`ALTER TABLE oauth_grants ADD COLUMN label TEXT`);
    if (!hasColumn(db, 'people', 'daily_digest')) db.exec(`ALTER TABLE people ADD COLUMN daily_digest INTEGER`);
    if (!hasColumn(db, 'task_nudge_state', 'daily_sent')) db.exec(`ALTER TABLE task_nudge_state ADD COLUMN daily_sent TEXT`);
    // Dec 2026: the team default becomes "1 hour and 10 minutes before each task" (once; people's own choices stay).
    if (!db.prepare(`SELECT 1 FROM kv WHERE key = 'schedule_before_default_at'`).get()) {
      db.prepare(`UPDATE settings SET value = '"before"', updated_at = ? WHERE key = 'tasks.schedule'`).run(new Date().toISOString());
      db.prepare(`INSERT INTO kv (key, value, updated_at) VALUES ('schedule_before_default_at', ?, ?)`).run(new Date().toISOString(), new Date().toISOString());
    }
    // Dec 2026: "twice a day" is no longer a schedule but the standup switch. Once: people who picked it get
    // 'before each task' plus the standup they had; a team 'daily' becomes 'before' (the standup is on by default).
    if (!db.prepare(`SELECT 1 FROM kv WHERE key = 'standup_switch_at'`).get()) {
      const at = new Date().toISOString();
      db.prepare(`UPDATE people SET nudge_schedule = 'before', daily_digest = 1, updated_at = ? WHERE nudge_schedule = 'daily'`).run(at);
      db.prepare(`UPDATE settings SET value = '"before"', updated_at = ? WHERE key = 'tasks.schedule' AND value = '"daily"'`).run(at);
      db.prepare(`INSERT INTO kv (key, value, updated_at) VALUES ('standup_switch_at', ?, ?)`).run(at, at);
    }
    if (!hasColumn(db, 'people', 'voice_tidy')) db.exec(`ALTER TABLE people ADD COLUMN voice_tidy INTEGER NOT NULL DEFAULT 1`);
    if (!hasColumn(db, 'people', 'avatar')) db.exec(`ALTER TABLE people ADD COLUMN avatar BLOB`);
    if (!hasColumn(db, 'people', 'avatar_type')) db.exec(`ALTER TABLE people ADD COLUMN avatar_type TEXT`);
    if (!hasColumn(db, 'people', 'avatar_at')) db.exec(`ALTER TABLE people ADD COLUMN avatar_at TEXT`);
    // Private tasks: hidden from admins and grant holders; nudges show "Private task" instead of the title.
    if (!hasColumn(db, 'tasks', 'private')) db.exec(`ALTER TABLE tasks ADD COLUMN private INTEGER NOT NULL DEFAULT 0`);
    // Repeating tasks: the rule, and on each done copy the task it came from.
    if (!hasColumn(db, 'tasks', 'repeat')) db.exec(`ALTER TABLE tasks ADD COLUMN repeat TEXT`);
    if (!hasColumn(db, 'tasks', 'repeat_of')) db.exec(`ALTER TABLE tasks ADD COLUMN repeat_of TEXT`);
    // Per-task nudge destination (NULL = each person's My nudges setting).
    if (!hasColumn(db, 'tasks', 'notify_target')) db.exec(`ALTER TABLE tasks ADD COLUMN notify_target TEXT`);
    if (!hasColumn(db, 'tasks', 'notify_group_id')) db.exec(`ALTER TABLE tasks ADD COLUMN notify_group_id TEXT`);
    // Photos attached to a task update (NULL = the task's own photo strip).
    if (!hasColumn(db, 'task_images', 'update_id')) db.exec(`ALTER TABLE task_images ADD COLUMN update_id TEXT`);
    // @mentions in updates/replies: the people tagged (JSON ids), and whether a notice is for a mention.
    if (!hasColumn(db, 'task_updates', 'mentions')) db.exec(`ALTER TABLE task_updates ADD COLUMN mentions TEXT`);
    // Assigning a task to someone else (they own it, the assigner stays on it), and the "assigned you" notice.
    if (!hasColumn(db, 'tasks', 'assigned_by')) db.exec(`ALTER TABLE tasks ADD COLUMN assigned_by TEXT`);
    if (!hasColumn(db, 'tasks', 'assigned_at')) db.exec(`ALTER TABLE tasks ADD COLUMN assigned_at TEXT`);
    if (!hasColumn(db, 'task_share_notices', 'assigned')) db.exec(`ALTER TABLE task_share_notices ADD COLUMN assigned INTEGER NOT NULL DEFAULT 0`);
    if (!hasColumn(db, 'task_update_notices', 'mentioned')) db.exec(`ALTER TABLE task_update_notices ADD COLUMN mentioned INTEGER NOT NULL DEFAULT 0`);
    // Which product issued the session: a reminders-console session is never valid in Nudge and vice versa.
    if (!hasColumn(db, 'admin_sessions', 'product')) {
      db.exec(`ALTER TABLE admin_sessions ADD COLUMN product TEXT NOT NULL DEFAULT 'reminders'`);
    }
    // Who sent an assistant message: an admin can message any member and read the replies to their own conversations.
    if (!hasColumn(db, 'assistant_messages', 'sent_by')) db.exec(`ALTER TABLE assistant_messages ADD COLUMN sent_by TEXT`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_assistant_messages_sender ON assistant_messages (sent_by, created_at)`);
    if (!hasColumn(db, 'sent_reminders', 'status')) {
      db.exec(`ALTER TABLE sent_reminders ADD COLUMN status TEXT NOT NULL DEFAULT 'sent' CHECK (status IN ('sent', 'missed'))`);
    }
  })();
}

export const KV_PEOPLE_MIGRATED_AT = 'people_migrated_at';

/**
 * One-off, idempotent: copies every admin_users row into people (role 'admin', name = email local part).
 * Guarded by a kv flag so that an admin later removed from people is never resurrected from the old table.
 */
export function migrateAdminUsers(db: DB): number {
  return db.transaction(() => {
    if (getKv(db, KV_PEOPLE_MIGRATED_AT)) return 0;
    const now = new Date().toISOString();
    const rows = db.prepare(`SELECT email, created_at, added_by FROM admin_users`).all() as { email: string; created_at: string; added_by: string | null }[];
    const ins = db.prepare(
      `INSERT OR IGNORE INTO people (email, name, whatsapp, role, active, notify_target, notify_group_id, created_at, updated_at, added_by)
       VALUES (?, ?, NULL, 'admin', 1, 'default', NULL, ?, ?, ?)`,
    );
    let n = 0;
    for (const r of rows) {
      const email = r.email.trim().toLowerCase();
      n += ins.run(email, email.split('@')[0] || email, r.created_at, now, r.added_by ?? null).changes;
    }
    setKv(db, KV_PEOPLE_MIGRATED_AT, now);
    return n;
  })();
}

/** Opens (creating if needed) the SQLite database and ensures the schema exists. */
export function openDb(path: string): DB {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  // busy_timeout first: two processes (reminders + nudge) may open the same file at the same moment.
  db.pragma('busy_timeout = 5000');
  db.pragma('journal_mode = WAL'); // safe concurrent reads, durable writes
  db.pragma('synchronous = NORMAL');
  // Every migration is idempotent and runs in one IMMEDIATE transaction, so simultaneous startups are safe.
  db.transaction(() => {
    dropLegacySentReminders(db);
    db.exec(SCHEMA);
    addMissingColumns(db);
    migrateAdminUsers(db);
  }).immediate();
  return db;
}
