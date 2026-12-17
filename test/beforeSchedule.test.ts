import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { openDb } from '../src/db.js';
import { beforeWindow, runTaskNudges } from '../src/tasks/nudges.js';
import { getTaskSettings } from '../src/tasks/settings.js';
import { T0, setupNudge, uuid } from './helpers/nudge.js';

beforeAll(() => { process.env.LOG_LEVEL = 'error'; });

const GROUP = '120363000000000001@g.us';
const SALES = '120363000000000002@g.us';
const MIN = 60_000;

async function setup() {
  const t = await setupNudge({ schedule: 'before', env: { GOOGLE_OAUTH_CLIENT_ID: undefined } });
  const sup = await t.loginSuper();
  const cur = (await t.request('GET', '/api/task-settings', { cookie: sup })).json;
  await t.request('PUT', '/api/task-settings', { cookie: sup, body: { ...cur, defaultGroupId: GROUP } });
  const ann = t.person('ann@example.com', 'member', { whatsapp: '919811111111' });
  const annC = await t.loginWithCode('ann@example.com');
  const bob = t.person('bob@example.com', 'member', { whatsapp: '919822222222' });
  const sent: { at: number; chat: string; text: string; mentions: string[] }[] = [];
  let fail = false;
  const whatsapp = {
    async sendGroupMessage(chat: string, text: string, mentions: string[]) { if (fail) throw new Error('WAHA HTTP 500'); if (text.startsWith('*Reminder')) sent.push({ at: now, chat, text, mentions }); },
    async sendDirectMessage(chat: string, text: string) { if (fail) throw new Error('WAHA HTTP 500'); if (text.startsWith('*Reminder')) sent.push({ at: now, chat, text, mentions: [] }); },
  };
  let now = T0;
  const runAt = async (min: number) => { now = T0 + min * MIN; await runTaskNudges(t.db, { whatsapp, warned: new Map() }, new Date(now)); };
  const runFor = async (from: number, to: number) => { for (let m = from; m <= to; m++) await runAt(m); };
  const add = async (title: string, dueMin: number, extra: Record<string, unknown> = {}) =>
    (await t.request('PUT', `/api/app/tasks/${uuid()}`, { cookie: annC, body: { title, dueAt: new Date(T0 + dueMin * MIN).toISOString(), ...extra } })).json;
  return { t, ann, annC, bob, sent, runAt, runFor, add, setFail: (v: boolean) => { fail = v; } };
}
const minutesBefore = (s: { at: number }, dueMin: number) => dueMin - (s.at - T0) / MIN;

describe('"before each task" schedule', () => {
  it('is the team default, and an earlier "twice a day" team setting is switched to it once', () => {
    expect(getTaskSettings(openDb(':memory:')).schedule).toBe('before');
    const file = join(mkdtempSync(join(tmpdir(), 'nudge-')), 'app.db');
    // a database from before this change: team set to twice a day, the switch not yet run
    let db = openDb(file);
    db.prepare(`INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('tasks.schedule', '"daily"', 't')`).run();
    db.prepare(`DELETE FROM kv WHERE key = 'schedule_before_default_at'`).run();
    db.close();
    db = openDb(file);
    expect(getTaskSettings(db).schedule).toBe('before');
    // after the switch, a later team choice of until done stays
    db.prepare(`UPDATE settings SET value = '"due"' WHERE key = 'tasks.schedule'`).run();
    db.close();
    db = openDb(file);
    expect(getTaskSettings(db).schedule).toBe('due');
    db.close();
  });

  it('exactly two reminders per task, 1 hour and 10 minutes before, one task per message, nothing after', async () => {
    const { sent, runFor, add } = await setup();
    await add('Call the client', 120);
    await add('Send the invoice', 120); // same due time: still separate messages
    await runFor(0, 200);
    expect(sent).toHaveLength(4);
    expect(sent.map((s) => minutesBefore(s, 120))).toEqual([60, 60, 10, 10]);
    for (const s of sent) expect(s.text.match(/\*Reminder: task/g)).toHaveLength(1); // a single task in each
    expect(sent.filter((s) => s.text.includes('Call the client'))).toHaveLength(2);
    expect(sent[0]!.text.split('\n')[0]).toBe('*Reminder: task due in 1 h* @919811111111');
    expect(sent.every((s) => s.chat === GROUP && s.mentions[0] === '919811111111')).toBe(true);
  });

  it('a task made 30 minutes before it is due gets one reminder at once, then the 10-minute one', async () => {
    const { sent, runFor, add, t } = await setup();
    t.advance(0);
    await add('Quick call', 30);
    await runFor(0, 40);
    expect(sent.map((s) => minutesBefore(s, 30))).toEqual([30, 10]);
  });

  it('a new due time starts over; snoozed or done tasks are not reminded', async () => {
    const { sent, runFor, runAt, add, t, annC } = await setup();
    const a = await add('Moved', 70);
    await runFor(0, 15); // the 1-hour one went out at minute 10
    expect(sent).toHaveLength(1);
    await t.request('PUT', `/api/app/tasks/${a.id}`, { cookie: annC, body: { title: 'Moved', dueAt: new Date(T0 + 200 * MIN).toISOString(), baseVersion: a.version } });
    await runFor(16, 210);
    expect(sent.map((s) => (s.at - T0) / MIN)).toEqual([10, 140, 190]);
    sent.length = 0;
    const b = await add('Snoozed', 260);
    t.advance(205 * MIN);
    await t.request('POST', `/api/app/tasks/${b.id}/snooze`, { cookie: annC, body: { minutes: 60 } }); // until minute 265 (after due)
    const c = await add('Done', 260);
    await t.request('POST', `/api/app/tasks/${c.id}/done`, { cookie: annC, body: {} });
    await runFor(206, 270);
    expect(sent).toEqual([]);
    void runAt;
  });

  it('a task set to a group: one message in the group tagging everyone; nobody gets it personally', async () => {
    const { sent, runFor, add, bob } = await setup();
    await add('Sales call', 90, { notifyTarget: 'group', notifyGroupId: SALES, assignees: [bob.id] });
    await runFor(0, 100);
    expect(sent.map((s) => [s.chat, minutesBefore(s, 90)])).toEqual([[SALES, 60], [SALES, 10]]);
    expect(sent[0]!.mentions).toEqual(['919811111111', '919822222222']);
  });

  it('a shared task: the owner and each person on it get their own; quiet hours hold a reminder until they end', async () => {
    const { sent, runFor, add, bob, t } = await setup();
    t.db.prepare(`UPDATE people SET notify_target = 'dm' WHERE id = ?`).run(bob.id);
    await add('Shared', 120, { assignees: [bob.id] });
    // Bob is in quiet hours until 10:00 IST (T0 is 08:30 IST, so minute 90): his 1-hour reminder waits, then goes at once
    t.db.prepare(`UPDATE people SET quiet_hours = ? WHERE id = ?`).run(JSON.stringify({ enabled: true, start: '22:00', end: '10:00' }), bob.id);
    await runFor(0, 130);
    const toBob = sent.filter((s) => s.chat === '919822222222@c.us').map((s) => minutesBefore(s, 120));
    const toAnn = sent.filter((s) => s.chat === GROUP).map((s) => minutesBefore(s, 120));
    expect(toAnn).toEqual([60, 10]);
    expect(toBob).toEqual([30, 10]);
  });

  it('a WhatsApp failure is retried the next minute, and nothing is sent twice', async () => {
    const { sent, runAt, add, setFail } = await setup();
    await add('Retry me', 60);
    setFail(true);
    await runAt(0);
    expect(sent).toHaveLength(0);
    setFail(false);
    await runAt(1);
    await runAt(2);
    expect(sent).toHaveLength(1);
  });

  it('beforeWindow picks the closest reminder window, nothing once due', () => {
    const due = new Date(T0 + 100 * MIN).toISOString();
    expect(beforeWindow(due, new Date(T0))).toBeNull();
    expect(beforeWindow(due, new Date(T0 + 40 * MIN))).toBe(60);
    expect(beforeWindow(due, new Date(T0 + 95 * MIN))).toBe(10);
    expect(beforeWindow(due, new Date(T0 + 100 * MIN))).toBeNull();
  });
});
