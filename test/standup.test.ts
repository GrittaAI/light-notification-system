import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { previewText } from '../public/nudge/admin.js';
import { type DB, openDb } from '../src/db.js';
import { createPerson, getPerson, type PersonRow } from '../src/people.js';
import { computeDailyDigests, computeDigests, dailySlotDue, latestDailySlot, previewDigest, runTaskNudges } from '../src/tasks/nudges.js';
import { DEFAULT_TASK_SETTINGS, getTaskSettings } from '../src/tasks/settings.js';
import { saveTask, type TaskRow } from '../src/tasks/store.js';
import { setupNudge, uuid } from './helpers/nudge.js';

beforeAll(() => { process.env.LOG_LEVEL = 'error'; });

const MIN = 60_000;
const GROUP = '120363000000000001@g.us';
const OTHER = '120363000000000002@g.us';
const NUM = '919876543210';

// 2026-11-16, IST = UTC + 5:30. 09:00 IST = 03:30Z, 18:00 IST = 12:30Z, the IST day ends at 18:30Z.
const ist = (hhmm: string, day = 16) => {
  const [h, m] = hhmm.split(':').map(Number);
  return new Date(Date.UTC(2026, 10, day, h!, m!) - 330 * MIN);
};

const settings = (o: Partial<typeof DEFAULT_TASK_SETTINGS> = {}) => ({ ...DEFAULT_TASK_SETTINGS, defaultGroupId: GROUP, ...o });

const person = (o: Partial<PersonRow> = {}): PersonRow => ({
  id: 1, email: 'ann@example.com', name: 'Ann', whatsapp: NUM, role: 'member', active: true, notifyTarget: 'default', notifyGroupId: null,
  leadMinutes: null, repeatMinutes: null, quietHours: null, nudgeSchedule: null, dailyDigest: null, dailyTimes: null, voiceTidy: true, avatarAt: null,
  createdAt: 't', updatedAt: 't', ...o,
});

const task = (due: Date | null, o: Partial<TaskRow> = {}): TaskRow => ({
  id: uuid(), ownerPersonId: 1, title: 'Prepare deck', notes: '', status: 'todo', priority: 'medium', dueAt: due ? due.toISOString() : null,
  checklist: [], snoozedUntil: null, completedAt: null, firstAlertSentAt: null, lastNotifiedAt: null, createdBy: 'ann@example.com',
  createdAt: 't', updatedAt: 't', version: 1, deletedAt: null, assignees: [], private: false, notifyTarget: null, notifyGroupId: null, ...o,
} as TaskRow);

const daily = (now: Date, tasks: TaskRow[], o: { people?: PersonRow[]; last?: string | null; sent?: string[]; s?: ReturnType<typeof settings> } = {}) =>
  computeDailyDigests(now, o.people ?? [person()], new Map([[1, tasks]]),
    new Map([[1, { nextDigestAt: null, lastDigestAt: null, lastDailyAt: o.last ?? null, dailySent: o.sent ?? [] }]]), o.s ?? settings());

describe('team defaults', () => {
  it('reminders 1 h and 10 min before each task, plus the standup at 9:00 AM and 6:00 PM IST', () => {
    expect(getTaskSettings(openDb(':memory:'))).toMatchObject({ schedule: 'before', dailyDigest: true, dailyTimes: { start: '09:00', end: '18:00' } });
  });

  it('people who had picked "twice a day" get before each task plus the standup, once', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'nudge-')), 'app.db');
    let db = openDb(file);
    const ann = createPerson(db, { email: 'ann@example.com', name: 'Ann' });
    const bob = createPerson(db, { email: 'bob@example.com', name: 'Bob' });
    db.prepare(`UPDATE people SET nudge_schedule = 'daily' WHERE id = ?`).run(ann.id);
    db.prepare(`UPDATE people SET nudge_schedule = 'due' WHERE id = ?`).run(bob.id);
    db.prepare(`INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('tasks.schedule', '"daily"', 't')`).run();
    db.prepare(`DELETE FROM kv WHERE key = 'standup_switch_at'`).run();
    db.close();
    db = openDb(file);
    expect(getPerson(db, ann.id)).toMatchObject({ nudgeSchedule: 'before', dailyDigest: true });
    expect(getPerson(db, bob.id)).toMatchObject({ nudgeSchedule: 'due', dailyDigest: null });
    expect(getTaskSettings(db)).toMatchObject({ schedule: 'before', dailyDigest: true });
    db.close();
  });
});

describe('daily slots', () => {
  const times = { start: '09:00', end: '18:00' };
  it('finds the latest start or end of day at or before now, in IST', () => {
    expect(latestDailySlot(ist('09:00'), times)).toMatchObject({ kind: 'start', at: ist('09:00'), dayEnd: ist('00:00', 17) });
    expect(latestDailySlot(ist('17:59'), times)).toMatchObject({ kind: 'start', at: ist('09:00') });
    expect(latestDailySlot(ist('18:00'), times)).toMatchObject({ kind: 'end', at: ist('18:00') });
    expect(latestDailySlot(ist('02:00', 17), times)).toMatchObject({ kind: 'end', at: ist('18:00', 16), dayEnd: ist('00:00', 17) });
  });

  it('a slot is sent once, within 2 hours (15 minutes for someone never sent one)', () => {
    const slot = latestDailySlot(ist('09:00'), times);
    expect(dailySlotDue(ist('09:15'), slot, null)).toBe(true);
    expect(dailySlotDue(ist('09:16'), slot, null)).toBe(false);
    const prev = ist('18:00', 15).toISOString();
    expect(dailySlotDue(ist('11:00'), slot, prev)).toBe(true);
    expect(dailySlotDue(ist('11:01'), slot, prev)).toBe(false);
    expect(dailySlotDue(ist('09:30'), slot, slot.at.toISOString())).toBe(false);
  });
});

describe('computeDailyDigests (the standup)', () => {
  it('lists overdue, due today and undated tasks in sections, never later days', () => {
    const late = task(ist('16:00', 15), { title: 'Late one' });
    const today = task(ist('14:00'), { title: 'Call client' });
    const tomorrow = task(ist('10:00', 17), { title: 'Tomorrow' });
    const undated = task(null, { title: 'Someday' });
    const { digests } = daily(ist('09:00'), [undated, today, tomorrow, late]);
    expect(digests).toHaveLength(1);
    expect(digests[0]!.taskIds).toEqual([late.id, today.id, undated.id]);
    expect(digests[0]!.newTaskIds).toEqual([]);
    expect(digests[0]!.target).toEqual({ type: 'group', chatId: GROUP, mentions: [NUM] });
    const lines = digests[0]!.message.split('\n');
    expect(lines[0]).toBe(`*☀️ Morning standup: 3 pending tasks* @${NUM}`);
    expect(lines).toEqual(expect.arrayContaining(['_Overdue_', '*1. Late one*', '_Today_', '*2. Call client*', '_No due date_', '*3. Someday*']));
    expect(digests[0]!.message).not.toContain('Tomorrow');
    expect(lines.indexOf('_Overdue_')).toBeLessThan(lines.indexOf('_Today_'));
    expect(lines.indexOf('_Today_')).toBeLessThan(lines.indexOf('_No due date_'));
  });

  it('the evening one lists what is still pending', () => {
    const { digests } = daily(ist('18:00'), [task(ist('14:00')), task(ist('14:00'), { status: 'done' })], { last: ist('09:00').toISOString() });
    expect(digests[0]!.message.split('\n')[0]).toBe(`*🌙 Evening check-in: 1 task still pending* @${NUM}`);
  });

  it('comes on top of either kind of per-task reminder, and follows the switch (team or own)', () => {
    const t = task(ist('09:05'));
    expect(daily(ist('09:00'), [t], { people: [person({ nudgeSchedule: 'before' })] }).digests).toHaveLength(1);
    expect(daily(ist('09:00'), [t], { people: [person({ nudgeSchedule: 'due' })] }).digests).toHaveLength(1);
    // the per-task engine still nudges a 'due' person as well
    expect(computeDigests(ist('09:00'), [person({ nudgeSchedule: 'due' })], new Map([[1, [t]]]), new Map(), settings())).toHaveLength(1);
    expect(daily(ist('09:00'), [t], { s: settings({ dailyDigest: false }) }).digests).toHaveLength(0);
    expect(daily(ist('09:00'), [t], { people: [person({ dailyDigest: false })] }).digests).toHaveLength(0);
    expect(daily(ist('09:00'), [t], { people: [person({ dailyDigest: true })], s: settings({ dailyDigest: false }) }).digests).toHaveLength(1);
  });

  it('sends nothing between slots; an empty slot is recorded', () => {
    const t = task(ist('11:00'));
    for (const now of ['09:01', '12:00', '17:59']) expect(daily(ist(now), [t], { last: ist('09:00').toISOString() }).digests).toHaveLength(0);
    const r = daily(ist('09:00'), [task(ist('10:00', 17))]);
    expect(r.digests).toHaveLength(0);
    expect(r.emptySlots).toEqual([{ ownerId: 1, slotAt: ist('09:00').toISOString() }]);
  });

  it('skips snoozed and deleted tasks, inactive people and quiet hours', () => {
    expect(daily(ist('09:00'), [task(ist('14:00'), { snoozedUntil: ist('10:00').toISOString() })]).emptySlots).toHaveLength(1);
    expect(daily(ist('09:00'), [task(null, { deletedAt: 'x' })]).digests).toHaveLength(0);
    expect(daily(ist('09:00'), [task(ist('14:00'))], { people: [person({ active: false })] }).digests).toHaveLength(0);
    const quiet = settings({ quietHours: { enabled: true, start: '21:00', end: '09:30' } });
    const last = ist('18:00', 15).toISOString();
    expect(daily(ist('09:00'), [task(ist('14:00'))], { s: quiet, last }).digests).toHaveLength(0);
    expect(daily(ist('09:30'), [task(ist('14:00'))], { s: quiet, last }).digests).toHaveLength(1);
  });

  it('uses a person\'s own times', () => {
    const own = person({ dailyTimes: { start: '07:30', end: '20:00' } });
    expect(daily(ist('07:30'), [task(ist('14:00'))], { people: [own] }).digests).toHaveLength(1);
    expect(daily(ist('09:00'), [task(ist('14:00'))], { people: [own], last: ist('07:30').toISOString() }).digests).toHaveLength(0);
  });

  it('Personal tasks go to the DM; tasks set to a group are listed in the person\'s own place', () => {
    const { digests } = daily(ist('09:00'), [task(ist('14:00')), task(ist('15:00'), { notifyTarget: 'dm' }), task(ist('16:00'), { notifyTarget: 'group', notifyGroupId: OTHER })]);
    expect(digests.map((d) => [d.target.chatId, d.taskIds.length]).sort()).toEqual([[`${NUM}@c.us`, 1], [GROUP, 2]].sort());
  });

  it('a chat already sent for the slot is not sent again', () => {
    const tasks = [task(ist('14:00')), task(ist('15:00'), { notifyTarget: 'dm' })];
    const { digests } = daily(ist('09:01'), tasks, { sent: [`${ist('09:00').toISOString()}|${GROUP}`] });
    expect(digests.map((d) => d.target.chatId)).toEqual([`${NUM}@c.us`]);
  });

  it('private tasks never show their title', () => {
    const { digests } = daily(ist('09:00'), [task(ist('14:00'), { private: true, title: 'Secret' })]);
    expect(digests[0]!.message).not.toContain('Secret');
    expect(digests[0]!.message).toContain('Private task');
  });
});

describe('preview', () => {
  it('previews the standup separately from the task reminder', () => {
    const tasks = [task(ist('14:00'), { title: 'Call client' }), task(null, { title: 'Someday' })];
    const s = previewDigest(person(), tasks, ist('10:00'), settings(), 'standup');
    expect(s).toMatchObject({ ok: true, mode: 'due' });
    if (s.ok) expect(s.message.split('\n')[0]).toBe(`*☀️ Morning standup: 2 pending tasks* @${NUM}`);
    const r = previewDigest(person(), tasks, ist('10:00'), settings());
    if (r.ok) expect(r.message.split('\n')[0]).toContain('*Reminder: task');
  });

  it('describes the standup in plain English', () => {
    expect(previewText({ ...DEFAULT_TASK_SETTINGS })).toContain('Standup: a list of everything pending at 9:00 AM and 6:00 PM IST.');
    expect(previewText({ ...DEFAULT_TASK_SETTINGS, dailyDigest: false })).not.toContain('Standup');
  });
});

// ---------- the job against a real database (team defaults: before each task + standup) ----------

function world() {
  const db: DB = openDb(':memory:');
  const ann = createPerson(db, { email: 'ann@example.com', name: 'Ann', whatsapp: NUM });
  const bob = createPerson(db, { email: 'bob@example.com', name: 'Bob', whatsapp: '919822222222' });
  db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES ('tasks.default_group_id', ?, 't')`).run(JSON.stringify(GROUP));
  const sent: { to: string; text: string; at: Date }[] = [];
  let clock = ist('08:00');
  const whatsapp = {
    async sendGroupMessage(g: string, text: string) { sent.push({ to: g, text, at: clock }); },
    async sendDirectMessage(c: string, text: string) { sent.push({ to: c, text, at: clock }); },
  };
  const create = (title: string, due: Date | null, extra: Record<string, unknown> = {}) => {
    const id = uuid();
    saveTask(db, id, { title, dueAt: due ? due.toISOString() : null, ...extra } as any, { email: 'ann@example.com', personId: ann.id }, ist('07:00').toISOString());
    return id;
  };
  const tick = (hhmm: string, day = 16) => { clock = ist(hhmm, day); return runTaskNudges(db, { whatsapp, warned: new Map() }, clock); };
  const standups = () => sent.filter((s) => /standup|check-in/.test(s.text.split('\n')[0]!));
  return { db, ann, bob, sent, create, tick, standups };
}

describe('runTaskNudges with the standup', () => {
  it('a day: the two per-task reminders for each task, plus a morning and an evening standup', async () => {
    const w = world();
    w.create('Call client', ist('11:00'));
    w.create('Someday', null);
    for (let m = 8 * 60; m < 24 * 60; m += 5) await w.tick(`${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`);
    expect(w.sent.map((s) => [s.at.toISOString(), s.text.split('\n')[0]])).toEqual([
      [ist('09:00').toISOString(), `*☀️ Morning standup: 2 pending tasks* @${NUM}`],
      [ist('10:00').toISOString(), `*Reminder: task due in 1 h* @${NUM}`],
      [ist('10:50').toISOString(), `*Reminder: task due in 10 min* @${NUM}`],
      [ist('18:00').toISOString(), `*🌙 Evening check-in: 2 tasks still pending* @${NUM}`],
    ]);
    expect(w.db.prepare(`SELECT last_daily_at FROM task_nudge_state WHERE owner_person_id = ?`).get(w.ann.id)).toEqual({ last_daily_at: ist('18:00').toISOString() });
  });

  it('people on a shared task see it in their own standup', async () => {
    const w = world();
    w.create('Shared', ist('15:00'), { assignees: [w.bob.id] });
    await w.tick('09:00');
    expect(w.standups().map((s) => s.text.split('\n')[0])).toEqual([`*☀️ Morning standup: 1 pending task* @${NUM}`, '*☀️ Morning standup: 1 pending task* @919822222222']);
  });

  it('switched off: only the per-task reminders', async () => {
    const w = world();
    w.db.prepare(`UPDATE people SET daily_digest = 0 WHERE id = ?`).run(w.ann.id);
    w.create('Call client', ist('11:00'));
    await w.tick('09:00');
    await w.tick('10:00');
    expect(w.sent.map((s) => s.text.split('\n')[0])).toEqual([`*Reminder: task due in 1 h* @${NUM}`]);
  });

  it('a send failure leaves the slot unhandled, so the next minute retries', async () => {
    const w = world();
    w.create('Someday', null);
    let fail = true;
    const sent: string[] = [];
    const whatsapp = { async sendGroupMessage(_g: string, text: string) { if (fail) throw new Error('down'); sent.push(text); }, async sendDirectMessage() {} };
    await runTaskNudges(w.db, { whatsapp, warned: new Map() }, ist('09:00'));
    expect(w.db.prepare(`SELECT last_daily_at FROM task_nudge_state WHERE owner_person_id = ?`).get(w.ann.id)).toBeUndefined();
    fail = false;
    await runTaskNudges(w.db, { whatsapp, warned: new Map() }, ist('09:01'));
    await runTaskNudges(w.db, { whatsapp, warned: new Map() }, ist('09:02'));
    expect(sent).toHaveLength(1);
  });

  it('when one of two chats fails, the retry sends only the chat that did not go out', async () => {
    const w = world();
    w.create('Team task', null);
    w.create('Personal task', null, { notifyTarget: 'dm' });
    let failDm = true;
    const sent: string[] = [];
    const whatsapp = {
      async sendGroupMessage(g: string) { sent.push(g); },
      async sendDirectMessage(c: string) { if (failDm) throw new Error('down'); sent.push(c); },
    };
    await runTaskNudges(w.db, { whatsapp, warned: new Map() }, ist('09:00'));
    expect(sent).toEqual([GROUP]);
    failDm = false;
    await runTaskNudges(w.db, { whatsapp, warned: new Map() }, ist('09:01'));
    await runTaskNudges(w.db, { whatsapp, warned: new Map() }, ist('09:02'));
    expect(sent).toEqual([GROUP, `${NUM}@c.us`]);
    expect(w.db.prepare(`SELECT last_daily_at FROM task_nudge_state WHERE owner_person_id = ?`).get(w.ann.id)).toEqual({ last_daily_at: ist('09:00').toISOString() });
  });
});

describe('personal settings API', () => {
  it('each person can turn the standup on or off and pick its times', async () => {
    const wa = { async listGroups() { return [{ id: GROUP, name: 'Sales' }]; }, async sendGroupMessage() {}, async sendDirectMessage() {} };
    const t = await setupNudge({ whatsapp: wa, schedule: 'before', standup: true, env: { GOOGLE_OAUTH_CLIENT_ID: undefined } });
    t.person('ann@example.com', 'member', { whatsapp: '919811111111' });
    const annC = await t.loginWithCode('ann@example.com');
    const r = await t.request('GET', '/api/app/notify-settings', { cookie: annC });
    expect(r.json).toMatchObject({
      prefs: { nudgeSchedule: null, dailyDigest: null, dailyTimes: null },
      team: { schedule: 'before', dailyDigest: true, dailyTimes: { start: '09:00', end: '18:00' } },
    });
    const off = await t.request('PUT', '/api/app/notify-settings', { cookie: annC, body: { dailyDigest: false, nudgeSchedule: 'due' } });
    expect(off.json.prefs).toMatchObject({ dailyDigest: false, nudgeSchedule: 'due' });
    const times = await t.request('PUT', '/api/app/notify-settings', { cookie: annC, body: { dailyDigest: true, dailyTimes: { start: '08:30', end: '19:00' } } });
    expect(times.json.prefs).toMatchObject({ dailyDigest: true, nudgeSchedule: 'due', dailyTimes: { start: '08:30', end: '19:00' } });
    const back = await t.request('PUT', '/api/app/notify-settings', { cookie: annC, body: { dailyDigest: null, nudgeSchedule: null, dailyTimes: null } });
    expect(back.json.prefs).toMatchObject({ dailyDigest: null, nudgeSchedule: null, dailyTimes: null });
    for (const bad of [{ nudgeSchedule: 'daily' }, { dailyDigest: 'yes' }, { dailyTimes: { start: '19:00', end: '08:00' } }]) {
      const res = await t.request('PUT', '/api/app/notify-settings', { cookie: annC, body: bad });
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
    const pv = await t.request('GET', '/api/app/nudge-preview?kind=standup', { cookie: annC });
    expect(pv.status).toBe(200);
  });
});
