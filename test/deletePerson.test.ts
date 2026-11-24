import { beforeAll, describe, expect, it } from 'vitest';
import { getPerson } from '../src/people.js';
import { setupNudge, uuid } from './helpers/nudge.js';

beforeAll(() => { process.env.LOG_LEVEL = 'error'; });

async function setup() {
  const t = await setupNudge({ env: { GOOGLE_OAUTH_CLIENT_ID: undefined } });
  const sup = await t.loginSuper();
  t.person('adm@example.com', 'admin');
  const admC = await t.loginWithCode('adm@example.com');
  const ann = t.person('ann@example.com', 'member');
  const annC = await t.loginWithCode('ann@example.com');
  const bob = t.person('bob@example.com', 'member');
  const bobC = await t.loginWithCode('bob@example.com');
  const a = uuid(); const b = uuid();
  await t.request('PUT', `/api/app/tasks/${a}`, { cookie: annC, body: { title: 'Ann task shared with Bob', assignees: [bob.id] } });
  const bt = (await t.request('PUT', `/api/app/tasks/${b}`, { cookie: bobC, body: { title: 'Bob task shared with Ann', assignees: [ann.id] } })).json;
  await t.request('POST', '/api/access-grants', { cookie: sup, body: { granteePersonId: ann.id, ownerPersonId: bob.id, level: 'view' } });
  return { t, sup, admC, ann, annC, bob, bobC, a, b, bt };
}

describe('permanent delete of a person', () => {
  it('superadmin only, deactivated only, never the superadmin row', async () => {
    const { t, sup, admC, ann } = await setup();
    expect((await t.request('DELETE', `/api/people/${ann.id}/permanent`, { cookie: admC })).status).toBe(403);
    const active = await t.request('DELETE', `/api/people/${ann.id}/permanent`, { cookie: sup });
    expect(active.status).toBe(400);
    expect(active.json.fields).toMatchObject({ active: 'deactivate first' });
    const me = (await t.request('POST', '/api/people/self', { cookie: sup })).json;
    expect((await t.request('DELETE', `/api/people/${me.id}/permanent`, { cookie: sup })).status).toBe(400);
    expect((await t.request('DELETE', '/api/people/9999/permanent', { cookie: sup })).status).toBe(404);
  });

  it('removes the person, their tasks, their shares, grants and sessions; other tasks get a new version', async () => {
    const { t, sup, ann, annC, bob, bobC, a, b, bt } = await setup();
    const people = (await t.request('GET', '/api/people', { cookie: sup })).json;
    expect(people.find((p: { id: number }) => p.id === ann.id).taskCount).toBe(1);
    expect((await t.request('DELETE', `/api/people/${ann.id}`, { cookie: sup })).status).toBe(200); // deactivate
    const del = await t.request('DELETE', `/api/people/${ann.id}/permanent`, { cookie: sup });
    expect(del.status).toBe(200);
    expect(del.json).toEqual({ ok: true, tasksDeleted: 1 });
    expect(getPerson(t.db, ann.id)).toBeUndefined();
    expect(t.db.prepare(`SELECT COUNT(*) n FROM tasks WHERE id = ?`).get(a)).toEqual({ n: 0 });
    expect(t.db.prepare(`SELECT COUNT(*) n FROM task_activity WHERE task_id = ?`).get(a)).toEqual({ n: 0 });
    expect(t.db.prepare(`SELECT COUNT(*) n FROM access_grants WHERE grantee_person_id = ? OR owner_person_id = ?`).get(ann.id, ann.id)).toEqual({ n: 0 });
    expect(t.db.prepare(`SELECT COUNT(*) n FROM admin_sessions WHERE email = 'ann@example.com'`).get()).toEqual({ n: 0 });
    const bobTask = (await t.request('GET', '/api/app/tasks', { cookie: bobC })).json.tasks.find((x: { id: string }) => x.id === b);
    expect(bobTask.assignees).toEqual([]);
    expect(bobTask.version).toBe(bt.version + 1);
    expect((await t.request('GET', '/api/me', { cookie: annC })).status).toBe(401);
    const audit = t.db.prepare(`SELECT details FROM audit_log WHERE action = 'person_delete'`).get() as { details: string };
    expect(JSON.parse(audit.details)).toMatchObject({ email: 'ann@example.com', tasksDeleted: 1 });
    void bob;
  });
});
