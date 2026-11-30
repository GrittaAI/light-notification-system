import { beforeAll, describe, expect, it } from 'vitest';
import { runTaskNudges, updateMessage } from '../src/tasks/nudges.js';
import { T0, setupNudge, uuid } from './helpers/nudge.js';

beforeAll(() => { process.env.LOG_LEVEL = 'error'; });

const MIN = 60_000;
const jpeg = () => `data:image/jpeg;base64,${Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(500)]).toString('base64')}`;

async function setup() {
  const t = await setupNudge({ env: { GOOGLE_OAUTH_CLIENT_ID: undefined } });
  const ann = t.person('ann@example.com', 'member', { whatsapp: '919811111111' });
  const annC = await t.loginWithCode('ann@example.com');
  const bob = t.person('bob@example.com', 'member', { whatsapp: '919822222222' });
  const bobC = await t.loginWithCode('bob@example.com');
  const cy = t.person('cy@example.com', 'member', { whatsapp: '919833333333' });
  const cyC = await t.loginWithCode('cy@example.com');
  const id = uuid();
  const task = (await t.request('PUT', `/api/app/tasks/${id}`, { cookie: annC, body: { title: 'Client demo', assignees: [bob.id] } })).json;
  t.db.prepare(`DELETE FROM task_share_notices`).run();
  const dms: { chatId: string; text: string }[] = [];
  const whatsapp = { async sendGroupMessage() {}, async sendDirectMessage(chatId: string, text: string) { dms.push({ chatId, text }); } };
  const run = (min = 0) => runTaskNudges(t.db, { whatsapp, warned: new Map() }, new Date(T0 + min * MIN));
  const post = (c: string, body: Record<string, unknown>, uid = uuid()) => t.request('PUT', `/api/app/tasks/${id}/updates/${uid}`, { cookie: c, body });
  return { t, ann, annC, bob, bobC, cy, cyC, id, task, dms, run, post };
}

describe('task updates', () => {
  it('post, reply, list newest first with author and time; idempotent by id; the task version does not change', async () => {
    const { t, annC, bobC, id, task, post } = await setup();
    const u1 = uuid();
    const r1 = await post(annC, { body: 'Kick-off done' }, u1);
    expect(r1.status).toBe(200);
    expect(r1.json[0]).toMatchObject({ id: u1, authorName: 'ann', author: 'ann@example.com', body: 'Kick-off done', parentId: null, replies: [] });
    expect((await post(annC, { body: 'Kick-off done' }, u1)).json).toHaveLength(1); // a retried post
    await post(bobC, { body: 'Deck shared' });
    const reply = await post(annC, { body: 'Thanks!', parentId: u1 });
    expect(reply.json.map((u: { body: string }) => u.body)).toEqual(['Deck shared', 'Kick-off done']);
    expect(reply.json[1].replies.map((r: { body: string }) => r.body)).toEqual(['Thanks!']);
    // no reply to a reply
    expect((await post(bobC, { body: 'x', parentId: reply.json[1].replies[0].id })).status).toBe(400);
    expect((await t.request('GET', `/api/app/tasks/${id}`, { cookie: annC })).json.version).toBe(task.version);
  });

  it('anyone who can see the task posts (view access is enough); others cannot', async () => {
    const { t, id, post, cyC } = await setup();
    expect((await post(cyC, { body: 'hi' })).status).toBe(404); // Cy cannot see Ann's task
    t.person('ada@example.com', 'admin');
    const adaC = await t.loginWithCode('ada@example.com');
    expect((await post(adaC, { body: 'Looks good' })).status).toBe(200); // admins view every list
    expect((await t.request('GET', `/api/app/tasks/${id}/updates`, { cookie: adaC })).json).toHaveLength(1);
  });

  it('only the author (or the superadmin) edits or deletes; deleting removes the replies too', async () => {
    const { t, annC, bobC, id, post } = await setup();
    const u = uuid();
    await post(bobC, { body: 'Draft' }, u);
    await post(annC, { body: 'Reply', parentId: u });
    expect((await post(annC, { body: 'Changed by ann' }, u)).status).toBe(400);
    const ed = await post(bobC, { body: 'Draft v2' }, u);
    expect(ed.json[0]).toMatchObject({ body: 'Draft v2', editedAt: expect.any(String) });
    expect((await t.request('DELETE', `/api/app/tasks/${id}/updates/${u}`, { cookie: annC })).status).toBe(400);
    const sup = await t.loginSuper();
    expect((await t.request('DELETE', `/api/app/tasks/${id}/updates/${u}`, { cookie: sup })).json).toEqual([]);
  });

  it('the task list shows the count, the unseen count per person and the latest update', async () => {
    const { t, annC, bobC, id, post } = await setup();
    await post(annC, { body: 'One' });
    t.advance(MIN);
    await post(annC, { body: 'Two, the latest' });
    const forBob = (await t.request('GET', '/api/app/tasks', { cookie: bobC })).json.tasks.find((x: { id: string }) => x.id === id);
    expect(forBob.updates).toMatchObject({ count: 2, unseen: 2, last: { authorName: 'ann', body: 'Two, the latest' } });
    const forAnn = (await t.request('GET', '/api/app/tasks', { cookie: annC })).json.tasks.find((x: { id: string }) => x.id === id);
    expect(forAnn.updates.unseen).toBe(0); // her own posts
    t.advance(MIN);
    await t.request('POST', `/api/app/tasks/${id}/updates-seen`, { cookie: bobC, body: {} });
    expect((await t.request('GET', `/api/app/tasks/${id}`, { cookie: bobC })).json.updates.unseen).toBe(0);
  });

  it('every update and reply goes as a direct WhatsApp to everyone involved except the author, with the text', async () => {
    const { annC, bobC, dms, run, post } = await setup();
    const u = uuid();
    await post(annC, { body: 'Client confirmed for 10 AM' }, u);
    await run();
    expect(dms).toEqual([{ chatId: '919822222222@c.us', text: '*ann posted an update*\n*Client demo*\n\nClient confirmed for 10 AM' }]);
    await run(1);
    expect(dms).toHaveLength(1); // sent once
    await post(bobC, { body: 'Great, I will prepare the deck', parentId: u });
    await run(2);
    expect(dms[1]).toEqual({ chatId: '919811111111@c.us', text: '*bob replied*\n*Client demo*\n\nGreat, I will prepare the deck' });
  });

  it('photos on an update (author only, up to 4) are counted in the message; private tasks hide title and text', async () => {
    const { t, annC, bobC, id, dms, run, post } = await setup();
    const u = uuid();
    await post(annC, { body: 'See the photos' }, u);
    expect((await t.request('PUT', `/api/app/tasks/${id}/images/${uuid()}`, { cookie: bobC, body: { data: jpeg(), updateId: u } })).status).toBe(400);
    for (let i = 0; i < 2; i++) expect((await t.request('PUT', `/api/app/tasks/${id}/images/${uuid()}`, { cookie: annC, body: { data: jpeg(), updateId: u } })).status).toBe(200);
    const list = (await t.request('GET', `/api/app/tasks/${id}/updates`, { cookie: annC })).json;
    expect(list[0].images).toHaveLength(2);
    expect((await t.request('GET', `/api/app/tasks/${id}`, { cookie: annC })).json.images).toEqual([]); // not in the task's own strip
    await run();
    expect(dms[0]!.text).toContain('_2 photos in the app_');
    expect(updateMessage({ authorName: 'Ann', body: 'secret', isReply: false, photos: 0 }, { title: 'Doctor', private: true }))
      .toBe('*Ann posted an update on a private task*\n\nOpen Pushup Nudge to read it.');
  });

  it('@tagging: someone not on the task is added and told; an involved person gets one "mentioned you" message', async () => {
    const { t, annC, bob, cy, cyC, id, dms, run, post } = await setup();
    const r = await post(annC, { body: '@bob Kumar and @cy please check', mentions: [bob.id, cy.id] });
    expect(r.status).toBe(200);
    expect(r.json[0].mentions).toEqual([bob.id, cy.id]);
    // Cy was not on the task: now shared, so Cy can open and reply
    const task = (await t.request('GET', `/api/app/tasks/${id}`, { cookie: annC })).json;
    expect(task.assignees.sort()).toEqual([bob.id, cy.id].sort());
    expect((await t.request('GET', `/api/app/tasks/${id}/updates`, { cookie: cyC })).status).toBe(200);
    await run();
    expect(dms.map((d) => d.chatId).sort()).toEqual(['919822222222@c.us', '919833333333@c.us']); // one each, no "added you" too
    expect(dms.every((d) => d.text.startsWith('*ann mentioned you in an update*'))).toBe(true);
    expect((t.db.prepare(`SELECT COUNT(*) AS n FROM task_share_notices`).get() as { n: number }).n).toBe(0);
    // a reply tagging Ann (the owner, involved): she gets "mentioned you in a reply"
    const ann = (t.db.prepare(`SELECT id FROM people WHERE email = 'ann@example.com'`).get() as { id: number }).id;
    await post(cyC, { body: '@ann done', parentId: r.json[0].id, mentions: [ann] });
    await run(1);
    const toAnn = dms.filter((d) => d.chatId === '919811111111@c.us');
    expect(toAnn).toHaveLength(1);
    expect(toAnn[0]!.text.startsWith('*cy mentioned you in a reply*')).toBe(true);
  });

  it('@tagging rules: active people only; on a private task only people already on it', async () => {
    const { t, annC, bob, cy, id, task, post } = await setup();
    t.db.prepare(`UPDATE people SET active = 0 WHERE id = ?`).run(cy.id);
    expect((await post(annC, { body: 'x', mentions: [cy.id] })).json.fields.mentions).toMatch(/active/);
    t.db.prepare(`UPDATE people SET active = 1 WHERE id = ?`).run(cy.id);
    await t.request('PUT', `/api/app/tasks/${id}`, { cookie: annC, body: { title: 'Client demo', private: true, baseVersion: task.version } });
    expect((await post(annC, { body: 'x', mentions: [cy.id] })).json.fields.mentions).toMatch(/private/);
    expect((await post(annC, { body: '@bob ok', mentions: [bob.id] })).status).toBe(200);
  });
});
