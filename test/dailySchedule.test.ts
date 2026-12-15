import { beforeAll, describe, expect, it } from 'vitest';
import { previewText } from '../public/nudge/admin.js';
import { type DB, openDb } from '../src/db.js';
import { createPerson, type PersonRow } from '../src/people.js';
import {
  computeDailyDigests, computeDigests, computeGroupNudges, dailySlotDue, latestDailySlot, previewDigest, runTaskNudges,
} from '../src/tasks/nudges.js';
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
  leadMinutes: null, repeatMinutes: null, quietHours: null, nudgeSchedule: null, dailyTimes: null, voiceTidy: true, avatarAt: null,
  createdAt: 't', updatedAt: 't', ...o,
});

const task = (due: Date | null, o: Partial<TaskRow> = {}): TaskRow => ({
  id: uuid(), ownerPersonId: 1, title: 'Prepare deck', notes: '', status: 'todo', priority: 'medium', dueAt: due ? due.toISOString() : null,
  checklist: [], snoozedUntil: null, completedAt: null, firstAlertSentAt: null, lastNotifiedAt: null, createdBy: 'ann@example.com',
  createdAt: 't', updatedAt: 't', version: 1, deletedAt: null, assignees: [], private: false, notifyTarget: null, notifyGroupId: null, ...o,
} as TaskRow);

const daily = (now: Date, tasks: TaskRow[], o: { people?: PersonRow[]; last?: string | null; s?: ReturnType<typeof settings> } = {}) =>
  computeDailyDigests(now, o.people ?? [person()], new Map([[1, tasks]]), new Map([[1, { nextDigestAt: null, lastDigestAt: null, lastDailyAt: o.last ?? null }]]), o.s ?? settings());

describe('team defaults', () => {
  it('everyone is on twice a day by default, at 9:00 AM and 6:00 PM IST', () => {
    const db = openDb(':memory:');
    expect(getTaskSettings(db)).toMatchObject({ schedule: 'daily', dailyTimes: { start: '09:00', end: '18:00' } });
  });
});

describe('daily slots', () => {
  const times = { start: '09:00', end: '18:00' };
  it('finds the latest start or end of day at or before now, in IST', () => {
    expect(latestDailySlot(ist('09:00'), times)).toMatchObject({ kind: 'start', at: ist('09:00'), dayEnd: ist('00:00', 17) });
    expect(latestDailySlot(ist('17:59'), times)).toMatchObject({ kind: 'start', at: ist('09:00') });
    expect(latestDailySlot(ist('18:00'), times)).toMatchObject({ kind: 'end', at: ist('18:00') });
    // after midnight IST it is still yesterday's end of day
    expect(latestDailySlot(ist('02:00', 17), times)).toMatchObject({ kind: 'end', at: ist('18:00', 16), dayEnd: ist('00:00', 17) });
  });

  it('a slot is sent once, within 2 hours (15 minutes for someone never sent one)', () => {
    const slot = latestDailySlot(ist('09:00'), times);
    expect(dailySlotDue(ist('09:00'), slot, null)).toBe(true);
    expect(dailySlotDue(ist('09:15'), slot, null)).toBe(true);
    expect(dailySlotDue(ist('09:16'), slot, null)).toBe(false);
    const prev = ist('18:00', 15).toISOString();
    expect(dailySlotDue(ist('11:00'), slot, prev)).toBe(true);
    expect(dailySlotDue(ist('11:01'), slot, prev)).toBe(false);
    expect(dailySlotDue(ist('09:30'), slot, slot.at.toISOString())).toBe(false); // already handled
  });
});

describe('computeDailyDigests', () => {
  it('at the start of day lists what is overdue or due today, nothing for tomorrow, overdue first', () => {
    const late = task(ist('16:00', 15), { title: 'Late one' });
    const today = task(ist('14:00'), { title: 'Call client' });
    const tomorrow = task(ist('10:00', 17), { title: 'Tomorrow' });
    const undated = task(null, { title: 'Someday' });
    expect(daily(ist('08:59'), [late, today, tomorrow]).digests).toHaveLength(0); // only yesterday's end, long past
    const { digests } = daily(ist('09:00'), [today, tomorrow, late, undated]);
    expect(digests).toHaveLength(1);
    expect(digests[0]!.taskIds).toEqual([late.id, today.id]);
    expect(digests[0]!.newTaskIds).toEqual([]);
    expect(digests[0]!.slotAt).toBe(ist('09:00').toISOString());
    expect(digests[0]!.target).toEqual({ type: 'group', chatId: GROUP, mentions: [NUM] });
    expect(digests[0]!.message.split('\n')[0]).toBe(`*Start of day: 2 tasks for today* @${NUM}`);
    expect(digests[0]!.message).toContain('*1. Late one*');
    expect(digests[0]!.message).toContain('*2. Call client*');
  });

  it('at the end of day lists what is still pending', () => {
    const { digests } = daily(ist('18:00'), [task(ist('14:00')), task(ist('14:00'), { status: 'done' })], { last: ist('09:00').toISOString() });
    expect(digests).toHaveLength(1);
    expect(digests[0]!.message.split('\n')[0]).toBe(`*End of day: 1 task still pending* @${NUM}`);
  });

  it('sends nothing more until the next slot, and nothing as tasks come due', () => {
    const t = task(ist('11:00'));
    const last = ist('09:00').toISOString();
    for (const now of ['09:01', '10:50', '11:00', '12:00', '17:59']) expect(daily(ist(now), [t], { last }).digests).toHaveLength(0);
    expect(computeDigests(ist('10:50'), [person()], new Map([[1, [t]]]), new Map(), settings())).toHaveLength(0);
  });

  it('a slot with nothing to list is recorded, so a task added later gets no late "start of day"', () => {
    const r = daily(ist('09:00'), [task(ist('10:00', 17))]);
    expect(r.digests).toHaveLength(0);
    expect(r.emptySlots).toEqual([{ ownerId: 1, slotAt: ist('09:00').toISOString() }]);
  });

  it('skips snoozed tasks, deleted tasks, inactive people and quiet hours', () => {
    expect(daily(ist('09:00'), [task(ist('14:00'), { snoozedUntil: ist('10:00').toISOString() })]).emptySlots).toHaveLength(1);
    expect(daily(ist('09:00'), [task(ist('14:00'), { deletedAt: 'x' })]).digests).toHaveLength(0);
    expect(daily(ist('09:00'), [task(ist('14:00'))], { people: [person({ active: false })] }).digests).toHaveLength(0);
    const quiet = settings({ quietHours: { enabled: true, start: '21:00', end: '09:30' } });
    const last = ist('18:00', 15).toISOString();
    expect(daily(ist('09:00'), [task(ist('14:00'))], { s: quiet, last }).digests).toHaveLength(0);
    expect(daily(ist('09:30'), [task(ist('14:00'))], { s: quiet, last }).digests).toHaveLength(1); // sent when quiet hours end
  });

  it('uses a person\'s own start and end of day, and leaves people on "when due" to the other engine', () => {
    const own = person({ dailyTimes: { start: '07:30', end: '20:00' } });
    expect(daily(ist('07:30'), [task(ist('14:00'))], { people: [own] }).digests).toHaveLength(1);
    expect(daily(ist('09:00'), [task(ist('14:00'))], { people: [own], last: ist('07:30').toISOString() }).digests).toHaveLength(0);
    const due = person({ nudgeSchedule: 'due' });
    const t = task(ist('09:05'));
    expect(daily(ist('09:00'), [t], { people: [due] }).digests).toHaveLength(0);
    expect(computeDigests(ist('09:00'), [due], new Map([[1, [t]]]), new Map(), settings())).toHaveLength(1);
    // and a person can choose twice a day when the team default is "when due"
    expect(daily(ist('09:00'), [t], { people: [person({ nudgeSchedule: 'daily' })], s: settings({ schedule: 'due' }) }).digests).toHaveLength(1);
  });

  it('tasks set to Personal go in a separate direct message', () => {
    const { digests } = daily(ist('09:00'), [task(ist('14:00')), task(ist('15:00'), { notifyTarget: 'dm' })]);
    expect(digests.map((d) => d.target.chatId).sort()).toEqual([`${NUM}@c.us`, GROUP].sort());
  });

  it('private tasks never show their title', () => {
    const { digests } = daily(ist('09:00'), [task(ist('14:00'), { private: true, title: 'Secret' })]);
    expect(digests[0]!.message).not.toContain('Secret');
    expect(digests[0]!.message).toContain('Private task');
  });
});

describe('group tasks follow the owner\'s schedule', () => {
  it('on twice a day, the group hears at the start and end of day only', () => {
    const owner = person();
    const t = task(ist('11:00'), { notifyTarget: 'group', notifyGroupId: OTHER });
    const people = new Map([[1, owner]]);
    expect(computeGroupNudges(ist('10:50'), [t], people, settings())).toHaveLength(0);
    const [g] = computeGroupNudges(ist('09:00'), [t], people, settings());
    expect(g).toMatchObject({ taskId: t.id, daily: true, target: { type: 'group', chatId: OTHER, mentions: [NUM] } });
    expect(g!.message.split('\n')[0]).toBe(`*Start of day: 1 task for today* @${NUM}`);
    const sent = { ...t, lastNotifiedAt: ist('09:00').toISOString() };
    expect(computeGroupNudges(ist('12:00'), [sent], people, settings())).toHaveLength(0);
    expect(computeGroupNudges(ist('18:00'), [sent], people, settings())).toHaveLength(1);
  });

  it('one message per group lists all the owner\'s tasks set to it', () => {
    const people = new Map([[1, person()]]);
    const a = task(ist('15:00'), { notifyTarget: 'group', notifyGroupId: OTHER, title: 'Later' });
    const b = task(ist('11:00'), { notifyTarget: 'group', notifyGroupId: OTHER, title: 'Sooner' });
    const out = computeGroupNudges(ist('09:00'), [a, b], people, settings());
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ taskId: b.id, taskIds: [b.id, a.id], daily: true });
    expect(out[0]!.message.split('\n')[0]).toBe(`*Start of day: 2 tasks for today* @${NUM}`);
  });
});

describe('preview', () => {
  it('shows the start-of-day message on the daily schedule', () => {
    const r = previewDigest(person(), [task(ist('14:00'))], ist('10:00'), settings());
    expect(r).toMatchObject({ ok: true, mode: 'due' });
    if (r.ok) expect(r.message.split('\n')[0]).toBe(`*Start of day: 1 task for today* @${NUM}`);
  });

  it('describes the daily schedule in plain English', () => {
    expect(previewText({ ...DEFAULT_TASK_SETTINGS })).toBe('Two messages a day, at 9:00 AM and 6:00 PM IST, listing what is due today and anything overdue.');
  });
});

// ---------- the job against a real database (team defaults: nothing set) ----------

function world() {
  const db: DB = openDb(':memory:');
  const ann = createPerson(db, { email: 'ann@example.com', name: 'Ann', whatsapp: NUM });
  db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES ('tasks.default_group_id', ?, 't')`).run(JSON.stringify(GROUP));
  const sent: { to: string; text: string; at: Date }[] = [];
  let clock = ist('08:00');
  const whatsapp = {
    async sendGroupMessage(g: string, text: string) { sent.push({ to: g, text, at: clock }); },
    async sendDirectMessage(c: string, text: string) { sent.push({ to: c, text, at: clock }); },
  };
  const create = (title: string, due: Date, who = ann.id) => {
    const id = uuid();
    saveTask(db, id, { title, dueAt: due.toISOString() } as any, { email: 'ann@example.com', personId: who }, ist('07:00').toISOString());
    return id;
  };
  const tick = (hhmm: string, day = 16) => { clock = ist(hhmm, day); return runTaskNudges(db, { whatsapp, warned: new Map() }, clock); };
  return { db, ann, sent, create, tick };
}

describe('runTaskNudges on the default schedule', () => {
  it('sends exactly two messages a day: start and end of day', async () => {
    const w = world();
    w.create('Call client', ist('11:00'));
    w.create('Send invoice', ist('16:00'));
    for (let m = 8 * 60; m < 24 * 60; m += 5) await w.tick(`${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`);
    expect(w.sent.map((s) => [s.at.toISOString(), s.text.split('\n')[0]])).toEqual([
      [ist('09:00').toISOString(), `*Start of day: 2 tasks for today* @${NUM}`],
      [ist('18:00').toISOString(), `*End of day: 2 tasks still pending* @${NUM}`],
    ]);
    const st = w.db.prepare(`SELECT last_daily_at, next_digest_at FROM task_nudge_state`).get();
    expect(st).toEqual({ last_daily_at: ist('18:00').toISOString(), next_digest_at: null });
    // no "as tasks come due" alert state, so switching back still alerts
    expect(w.db.prepare(`SELECT COUNT(*) n FROM tasks WHERE first_alert_sent_at IS NOT NULL`).get()).toEqual({ n: 0 });
  });

  it('an empty start of day is recorded; a task added at 10:00 waits for the end of day', async () => {
    const w = world();
    await w.tick('09:00');
    expect(w.sent).toHaveLength(0);
    expect(w.db.prepare(`SELECT last_daily_at FROM task_nudge_state`).get()).toEqual({ last_daily_at: ist('09:00').toISOString() });
    w.create('Late add', ist('11:00'));
    await w.tick('10:00');
    await w.tick('10:50');
    expect(w.sent).toHaveLength(0);
    await w.tick('18:00');
    expect(w.sent).toHaveLength(1);
  });

  it('someone who picks "when due" gets nudges as tasks come due', async () => {
    const w = world();
    w.db.prepare(`UPDATE people SET nudge_schedule = 'due' WHERE id = ?`).run(w.ann.id);
    w.create('Call client', ist('11:00'));
    await w.tick('09:00');
    expect(w.sent).toHaveLength(0);
    await w.tick('10:50');
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]!.text.split('\n')[0]).toContain('Reminder');
  });

  it('a send failure leaves the slot unhandled, so the next minute retries', async () => {
    const w = world();
    w.create('Call client', ist('11:00'));
    let fail = true;
    const sent: string[] = [];
    const whatsapp = { async sendGroupMessage(_g: string, text: string) { if (fail) throw new Error('down'); sent.push(text); }, async sendDirectMessage() {} };
    await runTaskNudges(w.db, { whatsapp, warned: new Map() }, ist('09:00'));
    expect(w.db.prepare(`SELECT COUNT(*) n FROM task_nudge_state`).get()).toEqual({ n: 0 });
    fail = false;
    await runTaskNudges(w.db, { whatsapp, warned: new Map() }, ist('09:01'));
    await runTaskNudges(w.db, { whatsapp, warned: new Map() }, ist('09:02'));
    expect(sent).toHaveLength(1);
  });

  it('when one of two chats fails, the retry sends only the chat that did not go out', async () => {
    const w = world();
    w.create('Team task', ist('11:00'));
    const dm = w.create('Personal task', ist('12:00'));
    w.db.prepare(`UPDATE tasks SET notify_target = 'dm' WHERE id = ?`).run(dm);
    let failDm = true;
    const sent: string[] = [];
    const whatsapp = {
      async sendGroupMessage(g: string) { sent.push(g); },
      async sendDirectMessage(c: string) { if (failDm) throw new Error('down'); sent.push(c); },
    };
    await runTaskNudges(w.db, { whatsapp, warned: new Map() }, ist('09:00'));
    expect(sent).toEqual([GROUP]);
    expect(w.db.prepare(`SELECT last_daily_at FROM task_nudge_state`).get()).toEqual({ last_daily_at: null });
    failDm = false;
    await runTaskNudges(w.db, { whatsapp, warned: new Map() }, ist('09:01'));
    await runTaskNudges(w.db, { whatsapp, warned: new Map() }, ist('09:02'));
    expect(sent).toEqual([GROUP, `${NUM}@c.us`]);
    expect(w.db.prepare(`SELECT last_daily_at FROM task_nudge_state`).get()).toEqual({ last_daily_at: ist('09:00').toISOString() });
  });
});

describe('personal settings API', () => {
  it('shows the team schedule, and each person can pick their own schedule and times', async () => {
    const wa = { async listGroups() { return [{ id: GROUP, name: 'Sales' }]; }, async sendGroupMessage() {}, async sendDirectMessage() {} };
    const t = await setupNudge({ whatsapp: wa, schedule: 'daily', env: { GOOGLE_OAUTH_CLIENT_ID: undefined } });
    t.person('ann@example.com', 'member', { whatsapp: '919811111111' });
    const annC = await t.loginWithCode('ann@example.com');
    const r = await t.request('GET', '/api/app/notify-settings', { cookie: annC });
    expect(r.json).toMatchObject({
      prefs: { nudgeSchedule: null, dailyTimes: null },
      team: { schedule: 'daily', dailyTimes: { start: '09:00', end: '18:00' } },
    });
    const put = await t.request('PUT', '/api/app/notify-settings', { cookie: annC, body: { nudgeSchedule: 'daily', dailyTimes: { start: '08:30', end: '19:00' } } });
    expect(put.status).toBe(200);
    expect(put.json.prefs).toMatchObject({ nudgeSchedule: 'daily', dailyTimes: { start: '08:30', end: '19:00' } });
    const due = await t.request('PUT', '/api/app/notify-settings', { cookie: annC, body: { nudgeSchedule: 'due' } });
    expect(due.json.prefs).toMatchObject({ nudgeSchedule: 'due', dailyTimes: { start: '08:30', end: '19:00' } });
    const back = await t.request('PUT', '/api/app/notify-settings', { cookie: annC, body: { nudgeSchedule: null, dailyTimes: null } });
    expect(back.json.prefs).toMatchObject({ nudgeSchedule: null, dailyTimes: null });
    for (const bad of [{ nudgeSchedule: 'hourly' }, { dailyTimes: { start: '19:00', end: '08:00' } }, { dailyTimes: { start: '8:00', end: '19:00' } }]) {
      const res = await t.request('PUT', '/api/app/notify-settings', { cookie: annC, body: bad });
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
  });
});
