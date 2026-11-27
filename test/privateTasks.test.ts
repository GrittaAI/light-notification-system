import { beforeAll, describe, expect, it } from 'vitest';
import { runTaskNudges } from '../src/tasks/nudges.js';
import { T0, setupNudge, uuid } from './helpers/nudge.js';

beforeAll(() => { process.env.LOG_LEVEL = 'error'; });

const GROUP = '120363000000000001@g.us';
const MIN = 60_000;
const ids = (r: { json: { tasks: { id: string }[] } }) => r.json.tasks.map((x) => x.id);

async function setup() {
  const t = await setupNudge({ env: { GOOGLE_OAUTH_CLIENT_ID: undefined } });
  const sup = await t.loginSuper();
  const cur = (await t.request('GET', '/api/task-settings', { cookie: sup })).json;
  await t.request('PUT', '/api/task-settings', { cookie: sup, body: { ...cur, defaultGroupId: GROUP, mergeAheadMinutes: 0 } });
  const ann = t.person('ann@example.com', 'member', { whatsapp: '919811111111' });
  const annC = await t.loginWithCode('ann@example.com');
  const bob = t.person('bob@example.com', 'member', { whatsapp: '919822222222' });
  const bobC = await t.loginWithCode('bob@example.com');
  t.person('ada@example.com', 'admin');
  const adaC = await t.loginWithCode('ada@example.com');
  const cy = t.person('cy@example.com', 'member');
  const cyC = await t.loginWithCode('cy@example.com');
  // Cy has edit access to Ann's whole list
  t.db.prepare(`INSERT INTO access_grants (grantee_person_id, owner_person_id, level, created_by, created_at) VALUES (?, ?, 'edit', 'x', 'x')`).run(cy.id, ann.id);
  const id = uuid();
  const created = await t.request('PUT', `/api/app/tasks/${id}`, { cookie: annC, body: { title: 'Doctor visit', dueAt: new Date(T0 + 20 * MIN).toISOString(), private: true } });
  expect(created.status).toBe(201);
  return { t, sup, ann, annC, bob, bobC, adaC, cy, cyC, id, created: created.json };
}

describe('private tasks', () => {
  it('only the owner, people on it and the superadmin see it; admins and grant holders do not', async () => {
    const { t, sup, annC, bob, bobC, adaC, cyC, id, created } = await setup();
    expect(created.private).toBe(true);
    expect(ids(await t.request('GET', '/api/app/tasks', { cookie: annC }))).toContain(id);
    expect(ids(await t.request('GET', '/api/app/tasks', { cookie: sup }))).toContain(id);
    for (const c of [adaC, cyC, bobC]) {
      expect(ids(await t.request('GET', '/api/app/tasks', { cookie: c }))).not.toContain(id);
      expect((await t.request('GET', `/api/app/tasks/${id}/activity`, { cookie: c })).status).toBe(404);
      expect((await t.request('POST', `/api/app/tasks/${id}/done`, { cookie: c, body: {} })).status).toBe(404);
      expect((await t.request('PUT', `/api/app/tasks/${id}`, { cookie: c, body: { title: 'x', baseVersion: 1 } })).status).toBe(404);
      expect((await t.request('DELETE', `/api/app/tasks/${id}`, { cookie: c })).status).toBe(404);
    }
    // shared with Bob: he sees it
    const shared = await t.request('PUT', `/api/app/tasks/${id}`, { cookie: annC, body: { title: 'Doctor visit', assignees: [bob.id], baseVersion: created.version } });
    expect(shared.status).toBe(200);
    expect(ids(await t.request('GET', '/api/app/tasks', { cookie: bobC }))).toContain(id);
    expect(ids(await t.request('GET', '/api/app/tasks', { cookie: adaC }))).not.toContain(id);
  });

  it('a delta pull tells others to drop a task that became private, without its details', async () => {
    const { t, annC, adaC, id, created } = await setup();
    const open = await t.request('PUT', `/api/app/tasks/${id}`, { cookie: annC, body: { title: 'Doctor visit', private: false, baseVersion: created.version } });
    expect(open.json.private).toBe(false);
    expect(ids(await t.request('GET', '/api/app/tasks', { cookie: adaC }))).toContain(id);
    const since = new Date(T0).toISOString();
    t.advance(MIN);
    await t.request('PUT', `/api/app/tasks/${id}`, { cookie: annC, body: { title: 'Doctor visit', private: true, baseVersion: open.json.version } });
    const delta = (await t.request('GET', `/api/app/tasks?since=${encodeURIComponent(since)}`, { cookie: adaC })).json;
    expect(delta.tasks.find((x: { id: string }) => x.id === id)).toEqual({ id, deleted: true });
    expect(ids(await t.request('GET', '/api/app/tasks', { cookie: adaC }))).not.toContain(id);
  });

  it('only the owner or the superadmin turns private on or off', async () => {
    const { t, sup, ann, annC, cyC, bob, id, created } = await setup();
    // Cy (edit grant) cannot create a private task in Ann's list or make Ann's public task private
    expect((await t.request('PUT', `/api/app/tasks/${uuid()}`, { cookie: cyC, body: { title: 'x', ownerPersonId: ann.id, private: true } })).status).toBe(403);
    const pub = uuid();
    const p = await t.request('PUT', `/api/app/tasks/${pub}`, { cookie: annC, body: { title: 'Team lunch' } });
    expect(p.json.private).toBe(false);
    // Cy on Ann's shared task may edit it, but not make it private; sending the unchanged value is fine
    const cyId = (t.db.prepare(`SELECT id FROM people WHERE email = 'cy@example.com'`).get() as { id: number }).id;
    const sh = await t.request('PUT', `/api/app/tasks/${pub}`, { cookie: annC, body: { title: 'Team lunch', assignees: [cyId], baseVersion: p.json.version } });
    expect((await t.request('PUT', `/api/app/tasks/${pub}`, { cookie: cyC, body: { title: 'Team lunch', private: true, baseVersion: sh.json.version } })).status).toBe(403);
    expect((await t.request('PUT', `/api/app/tasks/${pub}`, { cookie: cyC, body: { title: 'Team lunch!', private: false, baseVersion: sh.json.version } })).status).toBe(200);
    // Bob on the private task can edit it but not make it public
    const s = await t.request('PUT', `/api/app/tasks/${id}`, { cookie: annC, body: { title: 'Doctor visit', assignees: [bob.id], baseVersion: created.version } });
    const bobC = await t.loginWithCode('bob@example.com');
    expect((await t.request('PUT', `/api/app/tasks/${id}`, { cookie: bobC, body: { title: 'Doctor visit', private: false, baseVersion: s.json.version } })).status).toBe(403);
    // the superadmin may
    const r = await t.request('PUT', `/api/app/tasks/${id}`, { cookie: sup, body: { title: 'Doctor visit', private: false, baseVersion: s.json.version } });
    expect(r.status).toBe(200);
    expect(r.json.private).toBe(false);
    const act = (await t.request('GET', `/api/app/tasks/${id}/activity`, { cookie: annC })).json;
    expect(act[0].details.changes.private).toEqual({ from: true, to: false });
  });

  it('nudges never show a private title, in a group or a DM', async () => {
    const { t, id } = await setup();
    const sent: string[] = [];
    const whatsapp = { async sendGroupMessage(_c: string, text: string) { sent.push(text); }, async sendDirectMessage(_c: string, text: string) { sent.push(text); } };
    await runTaskNudges(t.db, { whatsapp, warned: new Map() }, new Date(T0 + 10 * MIN));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('Private task');
    expect(sent[0]).not.toContain('Doctor');
    // as a DM too
    t.db.prepare(`UPDATE people SET notify_target = 'dm' WHERE email = 'ann@example.com'`).run();
    t.db.prepare(`UPDATE tasks SET first_alert_sent_at = NULL WHERE id = ?`).run(id);
    await runTaskNudges(t.db, { whatsapp, warned: new Map() }, new Date(T0 + 11 * MIN));
    expect(sent).toHaveLength(2);
    expect(sent[1]).not.toContain('Doctor');
  });
});
