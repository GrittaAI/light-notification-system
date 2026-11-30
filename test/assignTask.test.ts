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
  const sent: { text: string; mentions: string[] }[] = [];
  const whatsapp = { async sendGroupMessage(_c: string, text: string, mentions: string[]) { sent.push({ text, mentions }); }, async sendDirectMessage() {} };
  const run = (min = 0) => runTaskNudges(t.db, { whatsapp, warned: new Map() }, new Date(T0 + min * MIN));
  return { t, sup, ann, annC, bob, bobC, cy, cyC, sent, run };
}

describe('assigning a task to someone else', () => {
  it('goes into their list as owner, the creator stays on it, the owner is told "assigned you" and nudged', async () => {
    const { t, ann, annC, bob, bobC, sent, run } = await setup();
    const id = uuid();
    const r = await t.request('PUT', `/api/app/tasks/${id}`, { cookie: annC, body: { title: 'Prepare the deck', ownerPersonId: bob.id, dueAt: new Date(T0 + 30 * MIN).toISOString() } });
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ ownerPersonId: bob.id, assignees: [ann.id], assignedBy: 'ann@example.com', assignedByName: 'ann' });
    // in Bob's own list, and still in Ann's (she is on it)
    expect((await t.request('GET', `/api/app/tasks?owner=${bob.id}`, { cookie: bobC })).json.tasks.map((x: { id: string }) => x.id)).toEqual([id]);
    expect((await t.request('GET', '/api/app/tasks', { cookie: annC })).json.tasks.map((x: { id: string }) => x.id)).toContain(id);
    // Ann can still work on it as a shared person, but not delete it or make it private
    const v = r.json.version;
    expect((await t.request('PUT', `/api/app/tasks/${id}`, { cookie: annC, body: { title: 'Prepare the deck v2', baseVersion: v } })).status).toBe(200);
    expect((await t.request('DELETE', `/api/app/tasks/${id}`, { cookie: annC })).status).toBe(403);
    await run();
    expect(sent[0]!.text).toMatch(/^\*ann assigned you a task\* @919822222222\n\n\*Prepare the deck v2\*/);
    expect(sent).toHaveLength(1); // only Bob is told; Ann made it
  });

  it('rules: active people only; a new assigned task cannot be private; existing tasks still cannot be moved', async () => {
    const { t, annC, bob, cy } = await setup();
    t.db.prepare(`UPDATE people SET active = 0 WHERE id = ?`).run(cy.id);
    expect((await t.request('PUT', `/api/app/tasks/${uuid()}`, { cookie: annC, body: { title: 'x', ownerPersonId: cy.id } })).status).toBe(400);
    expect((await t.request('PUT', `/api/app/tasks/${uuid()}`, { cookie: annC, body: { title: 'x', ownerPersonId: bob.id, private: true } })).status).toBe(403);
    const mine = (await t.request('PUT', `/api/app/tasks/${uuid()}`, { cookie: annC, body: { title: 'mine' } })).json;
    expect((await t.request('PUT', `/api/app/tasks/${mine.id}`, { cookie: annC, body: { title: 'mine', ownerPersonId: bob.id, baseVersion: mine.version } })).status).toBe(403);
  });

  it('hand over: the owner gives it to someone on it, stays on it; only the owner can do it; the new owner is told', async () => {
    const { t, ann, annC, bob, bobC, cy, cyC, sent, run } = await setup();
    const id = uuid();
    await t.request('PUT', `/api/app/tasks/${id}`, { cookie: annC, body: { title: 'Client demo', assignees: [bob.id], dueAt: new Date(T0 + 60 * MIN).toISOString() } });
    await run(); sent.length = 0; // Bob's "added you"
    expect((await t.request('POST', `/api/app/tasks/${id}/handover`, { cookie: bobC, body: { personId: bob.id } })).status).toBe(403); // not the owner
    expect((await t.request('POST', `/api/app/tasks/${id}/handover`, { cookie: annC, body: { personId: cy.id } })).status).toBe(400); // not on the task
    const h = await t.request('POST', `/api/app/tasks/${id}/handover`, { cookie: annC, body: { personId: bob.id } });
    expect(h.status).toBe(200);
    expect(h.json).toMatchObject({ ownerPersonId: bob.id, assignees: [ann.id], assignedBy: 'ann@example.com' });
    const act = (await t.request('GET', `/api/app/tasks/${id}/activity`, { cookie: bobC })).json;
    expect(act[0]).toMatchObject({ action: 'handover', details: { from: ann.id, to: bob.id } });
    await run(1);
    expect(sent.map((m) => m.text.split('\n')[0])).toEqual(['*ann assigned you a task* @919822222222']);
    // Bob now owns it: he deletes; Cy (not on it) sees nothing
    expect((await t.request('GET', `/api/app/tasks/${id}`, { cookie: cyC })).status).toBe(404);
    expect((await t.request('DELETE', `/api/app/tasks/${id}`, { cookie: bobC })).status).toBe(200);
  });
});
