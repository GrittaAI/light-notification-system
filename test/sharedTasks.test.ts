import { beforeAll, describe, expect, it } from 'vitest';
import { runTaskNudges } from '../src/tasks/nudges.js';
import { T0, setupNudge, uuid } from './helpers/nudge.js';

beforeAll(() => { process.env.LOG_LEVEL = 'error'; });

const GROUP = '120363000000000001@g.us';
const MIN = 60_000;

async function setup() {
  const t = await setupNudge({ env: { GOOGLE_OAUTH_CLIENT_ID: undefined } });
  const sup = await t.loginSuper();
  const cur = (await t.request('GET', '/api/task-settings', { cookie: sup })).json;
  await t.request('PUT', '/api/task-settings', { cookie: sup, body: { ...cur, defaultGroupId: GROUP, mergeAheadMinutes: 0 } });
  const ann = t.person('ann@example.com', 'member', { whatsapp: '919811111111' });
  const annC = await t.loginWithCode('ann@example.com');
  const bob = t.person('bob@example.com', 'member', { whatsapp: '919822222222' });
  const bobC = await t.loginWithCode('bob@example.com');
  const cy = t.person('cy@example.com', 'member', { whatsapp: '919833333333' });
  const cyC = await t.loginWithCode('cy@example.com');
  const id = uuid();
  const created = await t.request('PUT', `/api/app/tasks/${id}`, { cookie: annC, body: { title: 'Client demo', dueAt: new Date(T0 + 20 * MIN).toISOString(), assignees: [bob.id] } });
  expect(created.status).toBe(201);
  return { t, sup, ann, annC, bob, bobC, cy, cyC, id, created: created.json };
}

describe('shared tasks: access and sync', () => {
  it('people on a task see it in their pull and can work on it; others cannot', async () => {
    const { t, bob, bobC, cyC, id, created } = await setup();
    expect(created.assignees).toEqual([bob.id]);
    const pull = (await t.request('GET', '/api/app/tasks', { cookie: bobC })).json;
    expect(pull.tasks.map((x: { id: string }) => x.id)).toContain(id);
    expect(pull.assigned).toEqual([id]);
    const edit = await t.request('PUT', `/api/app/tasks/${id}`, { cookie: bobC, body: { title: 'Client demo', notes: 'bring laptop', baseVersion: created.version } });
    expect(edit.status).toBe(200);
    expect((await t.request('POST', `/api/app/tasks/${id}/snooze`, { cookie: bobC, body: { minutes: 30 } })).status).toBe(200);
    expect((await t.request('GET', `/api/app/tasks/${id}/activity`, { cookie: cyC })).status).toBe(404);
    expect((await t.request('POST', `/api/app/tasks/${id}/done`, { cookie: cyC, body: {} })).status).toBe(404);
  });

  it('anyone on the task can add people; only active team members; the owner is never listed', async () => {
    const { t, ann, bobC, cy, id, created } = await setup();
    const r = await t.request('PUT', `/api/app/tasks/${id}`, { cookie: bobC, body: { title: 'Client demo', assignees: [created.assignees[0], cy.id, ann.id], baseVersion: created.version } });
    expect(r.status).toBe(200);
    expect(r.json.assignees).toEqual([created.assignees[0], cy.id]);
    t.db.prepare(`UPDATE people SET active = 0 WHERE email = 'gone@example.com'`).run();
    const gone = t.person('gone@example.com', 'member');
    t.db.prepare(`UPDATE people SET active = 0 WHERE id = ?`).run(gone.id);
    expect((await t.request('PUT', `/api/app/tasks/${id}`, { cookie: bobC, body: { title: 'Client demo', assignees: [gone.id], baseVersion: r.json.version } })).status).toBe(400);
    expect((await t.request('PUT', `/api/app/tasks/${id}`, { cookie: bobC, body: { title: 'Client demo', assignees: [9999], baseVersion: r.json.version } })).status).toBe(400);
    const act = (await t.request('GET', `/api/app/tasks/${id}/activity`, { cookie: bobC })).json;
    expect(act.some((a: { details: { assignees?: { added: number[] } } }) => a.details.assignees?.added.includes(cy.id))).toBe(true);
  });

  it('done is done for everyone; only the owner (or an admin) deletes a shared task', async () => {
    const { t, annC, bobC, id } = await setup();
    expect((await t.request('POST', `/api/app/tasks/${id}/done`, { cookie: bobC, body: {} })).json.status).toBe('done');
    expect((await t.request('GET', '/api/app/tasks', { cookie: annC })).json.tasks.find((x: { id: string }) => x.id === id).status).toBe('done');
    expect((await t.request('DELETE', `/api/app/tasks/${id}`, { cookie: bobC })).status).toBe(403);
    expect((await t.request('DELETE', `/api/app/tasks/${id}`, { cookie: annC })).status).toBe(200);
  });

  it('someone taken off a task stops getting it (the pull no longer lists it as assigned)', async () => {
    const { t, annC, bobC, id, created } = await setup();
    await t.request('PUT', `/api/app/tasks/${id}`, { cookie: annC, body: { title: 'Client demo', assignees: [], baseVersion: created.version } });
    const pull = (await t.request('GET', '/api/app/tasks', { cookie: bobC })).json;
    expect(pull.assigned).toEqual([]);
    expect(pull.tasks.map((x: { id: string }) => x.id)).not.toContain(id);
    expect((await t.request('GET', `/api/app/tasks/${id}/activity`, { cookie: bobC })).status).toBe(404);
  });

  it('the team list for the picker: active people, names and pictures only', async () => {
    const { t, bobC } = await setup();
    const team = (await t.request('GET', '/api/app/team', { cookie: bobC })).json;
    expect(team.map((p: { name: string }) => p.name).sort()).toEqual(['ann', 'bob', 'cy']);
    expect(Object.keys(team[0]).sort()).toEqual(['avatarAt', 'id', 'name']);
  });
});

describe('shared tasks: nudges', () => {
  const sender = () => {
    const sent: { chatId: string; text: string; mentions: string[] }[] = [];
    // only reminders here ("added you" messages are tested below)
    return { sent, whatsapp: { async sendGroupMessage(chatId: string, text: string, mentions: string[]) { if (text.startsWith('*Reminder')) sent.push({ chatId, text, mentions }); }, async sendDirectMessage() {} } };
  };

  it('owner and each person on the task get their own nudge; state is per person; snooze re-arms everyone', async () => {
    const { t, ann, bob, bobC, id } = await setup();
    const w = sender();
    const at = (min: number) => new Date(T0 + min * MIN);
    await runTaskNudges(t.db, { whatsapp: w.whatsapp, warned: new Map() }, at(10)); // due at +20, lead 10
    expect(w.sent.map((m) => m.mentions[0]).sort()).toEqual(['919811111111', '919822222222']);
    expect(w.sent.every((m) => m.text.includes('Client demo'))).toBe(true);
    const ownerRow = t.db.prepare(`SELECT first_alert_sent_at FROM tasks WHERE id = ?`).get(id) as { first_alert_sent_at: string | null };
    const bobRow = t.db.prepare(`SELECT first_alert_sent_at FROM task_assignees WHERE task_id = ? AND person_id = ?`).get(id, bob.id) as { first_alert_sent_at: string | null };
    expect(ownerRow.first_alert_sent_at).not.toBeNull();
    expect(bobRow.first_alert_sent_at).not.toBeNull();
    // nothing new a minute later
    await runTaskNudges(t.db, { whatsapp: w.whatsapp, warned: new Map() }, at(11));
    expect(w.sent).toHaveLength(2);
    // Bob snoozes: re-armed for both owner and Bob
    t.advance(11 * MIN);
    await t.request('POST', `/api/app/tasks/${id}/snooze`, { cookie: bobC, body: { minutes: 15 } });
    const b2 = t.db.prepare(`SELECT first_alert_sent_at FROM task_assignees WHERE task_id = ? AND person_id = ?`).get(id, bob.id) as { first_alert_sent_at: string | null };
    const o2 = t.db.prepare(`SELECT first_alert_sent_at FROM tasks WHERE id = ?`).get(id) as { first_alert_sent_at: string | null };
    expect(b2.first_alert_sent_at).toBeNull();
    expect(o2.first_alert_sent_at).toBeNull();
    void ann;
  });

  it('a done shared task nudges nobody', async () => {
    const { t, annC, id } = await setup();
    await t.request('POST', `/api/app/tasks/${id}/done`, { cookie: annC, body: {} });
    const w = sender();
    await runTaskNudges(t.db, { whatsapp: w.whatsapp, warned: new Map() }, new Date(T0 + 30 * MIN));
    expect(w.sent).toHaveLength(0);
  });

  it('people added to a task get "X added you" (and "X removed you") on WhatsApp, once, with the title and due', async () => {
    const { t, annC, bob, cy, id } = await setup();
    const all: { chatId: string; text: string; mentions: string[] }[] = [];
    const whatsapp = { async sendGroupMessage(chatId: string, text: string, mentions: string[]) { all.push({ chatId, text, mentions }); }, async sendDirectMessage() {} };
    await runTaskNudges(t.db, { whatsapp, warned: new Map() }, new Date(T0)); // due at +20, lead 10: no reminder yet
    expect(all).toHaveLength(1);
    expect(all[0]!.text).toBe('*ann added you to a task* @919822222222\n\n*Client demo*\n_Due in 20 min, at 8:50 AM_');
    expect(all[0]!.mentions).toEqual(['919822222222']);
    await runTaskNudges(t.db, { whatsapp, warned: new Map() }, new Date(T0 + MIN));
    expect(all).toHaveLength(1); // sent once
    // added then removed before the job runs: nothing; a real removal: "removed you"
    const cur = (await t.request('GET', `/api/app/tasks/${id}`, { cookie: annC })).json;
    const v2 = (await t.request('PUT', `/api/app/tasks/${id}`, { cookie: annC, body: { title: 'Client demo', assignees: [bob.id, cy.id], baseVersion: cur.version } })).json;
    await t.request('PUT', `/api/app/tasks/${id}`, { cookie: annC, body: { title: 'Client demo', assignees: [], baseVersion: v2.version } });
    await runTaskNudges(t.db, { whatsapp, warned: new Map() }, new Date(T0 + 2 * MIN));
    expect(all.map((m) => m.text.split('\n')[0])).toEqual(['*ann added you to a task* @919822222222', '*ann removed you from a task* @919822222222']);
  });

  it('notices: nobody is told about their own change; failures retry; private titles stay hidden', async () => {
    const { t, bob, bobC, cy, id } = await setup();
    t.db.prepare(`DELETE FROM task_share_notices`).run();
    // Bob (on the task) adds Cy: Cy is told "bob added you", Bob is not told anything
    const cur = (await t.request('GET', `/api/app/tasks/${id}`, { cookie: bobC })).json;
    await t.request('PUT', `/api/app/tasks/${id}`, { cookie: bobC, body: { title: 'Client demo', assignees: [bob.id, cy.id], baseVersion: cur.version } });
    let fail = true;
    const all: string[] = [];
    const whatsapp = { async sendGroupMessage(_c: string, text: string) { if (fail) throw new Error('WAHA HTTP 500'); all.push(text); }, async sendDirectMessage() {} };
    await runTaskNudges(t.db, { whatsapp, warned: new Map() }, new Date(T0));
    expect(all).toHaveLength(0);
    expect((t.db.prepare(`SELECT status, attempts FROM task_share_notices`).get() as { status: string; attempts: number })).toEqual({ status: 'pending', attempts: 1 });
    fail = false;
    await runTaskNudges(t.db, { whatsapp, warned: new Map() }, new Date(T0 + MIN));
    expect(all).toEqual(['*bob added you to a task* @919833333333\n\n*Client demo*\n_Due in 19 min, at 8:50 AM_']);
    // a private task: the title never goes to WhatsApp
    const { noticeMessage } = await import('../src/tasks/nudges.js');
    const task = { title: 'Doctor', private: true, dueAt: null } as any;
    expect(noticeMessage('added', 'Ann', task, new Date(T0), '@91')).toBe('*Ann added you to a task* @91\n\n*🔒 Private task*\n_No due date_');
  });
});
