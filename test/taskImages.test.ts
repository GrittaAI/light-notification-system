import { beforeAll, describe, expect, it } from 'vitest';
import { NOTE_PROMPT } from '../src/tasks/voice.js';
import { setupNudge, uuid } from './helpers/nudge.js';

beforeAll(() => { process.env.LOG_LEVEL = 'error'; });

// A tiny valid JPEG/WebP header is enough for the signature check.
const jpeg = (size = 2000) => `data:image/jpeg;base64,${Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(size)]).toString('base64')}`;
const webp = () => `data:image/webp;base64,${Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(100)]).toString('base64')}`;

async function setup(opts: Parameters<typeof setupNudge>[0] = {}) {
  const t = await setupNudge({ env: { GOOGLE_OAUTH_CLIENT_ID: undefined }, ...opts });
  t.person('ann@example.com', 'member');
  const annC = await t.loginWithCode('ann@example.com');
  const id = uuid();
  const created = await t.request('PUT', `/api/app/tasks/${id}`, { cookie: annC, body: { title: 'Fix the sign' } });
  return { t, annC, id, created: created.json };
}

describe('task photos', () => {
  it('upload, list on the task, download, remove; uploads are idempotent and bump the version', async () => {
    const { t, annC, id, created } = await setup();
    const img = uuid();
    const up = await t.request('PUT', `/api/app/tasks/${id}/images/${img}`, { cookie: annC, body: { data: jpeg(), width: 1600, height: 1200 } });
    expect(up.status).toBe(200);
    expect(up.json.images).toEqual([{ id: img, width: 1600, height: 1200, createdAt: expect.any(String) }]);
    expect(up.json.version).toBe(created.version + 1);
    const again = await t.request('PUT', `/api/app/tasks/${id}/images/${img}`, { cookie: annC, body: { data: jpeg() } });
    expect(again.json.version).toBe(up.json.version); // retried upload: nothing changes
    const get = await t.request('GET', `/api/app/tasks/${id}/images/${img}`, { cookie: annC });
    expect(get.status).toBe(200);
    expect(get.headers['content-type']).toBe('image/jpeg');
    expect(get.headers['cache-control']).toContain('immutable');
    // the pull carries the photo list
    const pull = (await t.request('GET', '/api/app/tasks', { cookie: annC })).json.tasks[0];
    expect(pull.images.map((x: { id: string }) => x.id)).toEqual([img]);
    const del = await t.request('DELETE', `/api/app/tasks/${id}/images/${img}`, { cookie: annC });
    expect(del.json.images).toEqual([]);
    expect((await t.request('GET', `/api/app/tasks/${id}/images/${img}`, { cookie: annC })).status).toBe(404);
    expect((await t.request('DELETE', `/api/app/tasks/${id}/images/${img}`, { cookie: annC })).status).toBe(200); // idempotent
    expect(((t.db.prepare(`SELECT data FROM task_images WHERE id = ?`).get(img)) as { data: Buffer | null }).data).toBeNull();
  });

  it('checks type, signature, size and the 10-photo limit', async () => {
    const { t, annC, id } = await setup();
    const put = (body: unknown) => t.request('PUT', `/api/app/tasks/${id}/images/${uuid()}`, { cookie: annC, body });
    expect((await put({ data: 'data:image/png;base64,iVBORw0KGgo=' })).status).toBe(400);
    expect((await put({ data: `data:image/jpeg;base64,${Buffer.from('not an image').toString('base64')}` })).status).toBe(400);
    // over the 1 MB body limit: refused with 413 (or, when the server answers before the body is sent, a reset connection)
    const big = await put({ data: jpeg(800 * 1024) }).then((r) => r.status, (e: NodeJS.ErrnoException) => e.code);
    expect([413, 'EPIPE', 'ECONNRESET']).toContain(big);
    expect((await put({ data: jpeg(710 * 1024) })).json.fields.image).toMatch(/too large/);
    expect((await put({ data: webp() })).status).toBe(200);
    for (let i = 0; i < 9; i++) expect((await put({ data: jpeg(100) })).status).toBe(200);
    const eleventh = await put({ data: jpeg(100) });
    expect(eleventh.status).toBe(400);
    expect(eleventh.json.fields.image).toMatch(/at most 10/);
  });

  it('follows task access: others cannot see or add; private tasks stay private', async () => {
    const { t, annC, id } = await setup();
    const img = uuid();
    await t.request('PUT', `/api/app/tasks/${id}/images/${img}`, { cookie: annC, body: { data: jpeg() } });
    t.person('bob@example.com', 'member');
    const bobC = await t.loginWithCode('bob@example.com');
    expect((await t.request('GET', `/api/app/tasks/${id}/images/${img}`, { cookie: bobC })).status).toBe(404);
    expect((await t.request('PUT', `/api/app/tasks/${id}/images/${uuid()}`, { cookie: bobC, body: { data: jpeg() } })).status).toBe(404);
    t.person('ada@example.com', 'admin');
    const adaC = await t.loginWithCode('ada@example.com');
    expect((await t.request('GET', `/api/app/tasks/${id}/images/${img}`, { cookie: adaC })).status).toBe(200);
    const task = (await t.request('GET', `/api/app/tasks/${id}`, { cookie: annC })).json;
    await t.request('PUT', `/api/app/tasks/${id}`, { cookie: annC, body: { title: task.title, private: true, baseVersion: task.version } });
    expect((await t.request('GET', `/api/app/tasks/${id}/images/${img}`, { cookie: adaC })).status).toBe(404);
  });

  it('permanent delete of a person removes their task photos', async () => {
    const { t, annC, id } = await setup();
    await t.request('PUT', `/api/app/tasks/${id}/images/${uuid()}`, { cookie: annC, body: { data: jpeg() } });
    const sup = await t.loginSuper();
    const ann = (await t.request('GET', '/api/people', { cookie: sup })).json.find((p: { email: string }) => p.email === 'ann@example.com');
    await t.request('DELETE', `/api/people/${ann.id}`, { cookie: sup }); // deactivate
    const r = await t.request('DELETE', `/api/people/${ann.id}/permanent`, { cookie: sup });
    expect(r.status).toBe(200);
    expect((t.db.prepare(`SELECT COUNT(*) AS n FROM task_images`).get() as { n: number }).n).toBe(0);
  });
});

describe('dictated notes', () => {
  it('the AI tidies a dictated note; 503 without the AI', async () => {
    let seen = '';
    const voiceLlm = { async parse() { throw new Error('unused'); }, async tidyNote(text: string) { seen = text; return 'Call Ravi about the invoice. Bring the receipts.'; } };
    const { t, annC } = await setup({ voiceLlm });
    const r = await t.request('POST', '/api/app/voice-note', { cookie: annC, body: { text: 'umm call ravi about the the invoice bring receipts' } });
    expect(r.json).toEqual({ text: 'Call Ravi about the invoice. Bring the receipts.', source: 'ai' });
    expect(seen).toContain('ravi');
    expect((await t.request('POST', '/api/app/voice-note', { cookie: annC, body: { text: '' } })).status).toBe(400);
    // AI wording switched off: the exact words come back, the AI is not called
    seen = '';
    await t.request('PUT', '/api/app/notify-settings', { cookie: annC, body: { voiceTidy: false } });
    expect((await t.request('POST', '/api/app/voice-note', { cookie: annC, body: { text: 'as said' } })).json).toEqual({ text: 'as said', source: 'words' });
    expect(seen).toBe('');
    const plain = await setup();
    expect((await plain.t.request('POST', '/api/app/voice-note', { cookie: plain.annC, body: { text: 'hi' } })).status).toBe(503);
    expect(NOTE_PROMPT).toMatch(/never translate/i);
  });
});
