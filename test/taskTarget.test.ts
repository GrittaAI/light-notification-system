import { beforeAll, describe, expect, it } from 'vitest';
import { runTaskNudges } from '../src/tasks/nudges.js';
import { T0, setupNudge, uuid } from './helpers/nudge.js';

beforeAll(() => { process.env.LOG_LEVEL = 'error'; });

const TEAM = '120363000000000001@g.us';
const SALES = '120363000000000002@g.us';
const MIN = 60_000;

async function setup() {
  const t = await setupNudge({ env: { GOOGLE_OAUTH_CLIENT_ID: undefined } });
  const sup = await t.loginSuper();
  const cur = (await t.request('GET', '/api/task-settings', { cookie: sup })).json;
  await t.request('PUT', '/api/task-settings', { cookie: sup, body: { ...cur, defaultGroupId: TEAM, mergeAheadMinutes: 0, repeatMinutes: 30 } });
  const ann = t.person('ann@example.com', 'member', { whatsapp: '919811111111' });
  const annC = await t.loginWithCode('ann@example.com');
  const bob = t.person('bob@example.com', 'member', { whatsapp: '919822222222' });
  const bobC = await t.loginWithCode('bob@example.com');
  const sent: { kind: 'group' | 'dm'; chatId: string; text: string; mentions: string[] }[] = [];
  const whatsapp = {
    async sendGroupMessage(chatId: string, text: string, mentions: string[]) { if (text.startsWith('*Reminder')) sent.push({ kind: 'group', chatId, text, mentions }); },
    async sendDirectMessage(chatId: string, text: string) { if (text.startsWith('*Reminder')) sent.push({ kind: 'dm', chatId, text, mentions: [] }); },
  };
  const run = (min: number) => runTaskNudges(t.db, { whatsapp, warned: new Map() }, new Date(T0 + min * MIN));
  const add = async (title: string, extra: Record<string, unknown> = {}) => {
    const id = uuid();
    const r = await t.request('PUT', `/api/app/tasks/${id}`, { cookie: annC, body: { title, dueAt: new Date(T0 + 20 * MIN).toISOString(), ...extra } });
    expect(r.status).toBe(201);
    return r.json;
  };
  return { t, ann, annC, bob, bobC, sent, run, add };
}

describe('per-task nudge destination', () => {
  it('validates: a group needs a group id; default clears it', async () => {
    const { t, annC, add } = await setup();
    const bad = await t.request('PUT', `/api/app/tasks/${uuid()}`, { cookie: annC, body: { title: 'x', notifyTarget: 'group' } });
    expect(bad.status).toBe(400);
    expect(bad.json.fields.notifyGroupId).toMatch(/group/);
    const g = await add('Sales call', { notifyTarget: 'group', notifyGroupId: SALES });
    expect(g).toMatchObject({ notifyTarget: 'group', notifyGroupId: SALES });
    const d = await t.request('PUT', `/api/app/tasks/${g.id}`, { cookie: annC, body: { title: 'Sales call', notifyTarget: 'default', baseVersion: g.version } });
    expect(d.json).toMatchObject({ notifyTarget: null, notifyGroupId: null });
  });

  it('a group task: one message in that group tagging everyone on it, nobody personally; repeats on the owner\'s timer', async () => {
    const { bob, sent, run, add } = await setup();
    await add('Plain task'); // default: Ann's own setting (the team group)
    await add('Sales call', { notifyTarget: 'group', notifyGroupId: SALES, assignees: [bob.id] });
    await run(10); // lead 10
    const toSales = sent.filter((m) => m.chatId === SALES);
    expect(toSales).toHaveLength(1);
    expect(toSales[0]!.mentions).toEqual(['919811111111', '919822222222']);
    expect(toSales[0]!.text).toContain('Sales call');
    expect(toSales[0]!.text).toContain('@919811111111 @919822222222');
    // personal digests do not mention it
    const team = sent.filter((m) => m.chatId === TEAM);
    expect(team).toHaveLength(1); // Ann's digest with the plain task only (Bob has no plain tasks)
    expect(team[0]!.text).toContain('Plain task');
    expect(sent.some((m) => m.chatId !== SALES && m.text.includes('Sales call'))).toBe(false);
    sent.length = 0;
    await run(11);
    expect(sent.filter((m) => m.chatId === SALES)).toHaveLength(0);
    await run(40); // 30 min repeat
    expect(sent.filter((m) => m.chatId === SALES)).toHaveLength(1);
  });

  it('a personal task: a direct message to each person on it; other tasks keep their usual place', async () => {
    const { bob, sent, run, add } = await setup();
    await add('Plain task');
    await add('Doctor', { notifyTarget: 'dm', assignees: [bob.id] });
    await run(10);
    const dms = sent.filter((m) => m.kind === 'dm');
    expect(dms.map((m) => m.chatId).sort()).toEqual(['919811111111@c.us', '919822222222@c.us']);
    expect(dms.every((m) => m.text.includes('Doctor') && !m.text.includes('Plain task'))).toBe(true);
    const team = sent.filter((m) => m.chatId === TEAM);
    expect(team).toHaveLength(1);
    expect(team[0]!.text).toContain('Plain task');
    expect(team[0]!.text).not.toContain('Doctor');
  });

  it('changing the destination re-arms the task (the new place gets a fresh first alert)', async () => {
    const { t, annC, sent, run, add } = await setup();
    const task = await add('Sales call');
    await run(10);
    expect(sent.filter((m) => m.chatId === TEAM)).toHaveLength(1);
    t.advance(11 * MIN);
    const r = await t.request('PUT', `/api/app/tasks/${task.id}`, { cookie: annC, body: { title: 'Sales call', notifyTarget: 'group', notifyGroupId: SALES, baseVersion: task.version } });
    expect(r.status).toBe(200);
    await run(12);
    expect(sent.filter((m) => m.chatId === SALES)).toHaveLength(1);
  });
});
