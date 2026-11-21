import { beforeAll, describe, expect, it } from 'vitest';
import { setupNudge } from './helpers/nudge.js';

beforeAll(() => { process.env.LOG_LEVEL = 'error'; });

const webp = (size = 200) => { const b = Buffer.alloc(size); b.write('RIFF', 0, 'latin1'); b.writeUInt32LE(size - 8, 4); b.write('WEBP', 8, 'latin1'); return b; };
const jpeg = (size = 200) => { const b = Buffer.alloc(size); b[0] = 0xff; b[1] = 0xd8; b[2] = 0xff; return b; };
const dataUrl = (type: string, b: Buffer) => `data:${type};base64,${b.toString('base64')}`;

async function setup() {
  const t = await setupNudge({ env: { GOOGLE_OAUTH_CLIENT_ID: undefined } });
  const sup = await t.loginSuper();
  const ann = t.person('ann@example.com', 'member');
  const annC = await t.loginWithCode('ann@example.com');
  const bob = t.person('bob@example.com', 'member');
  const bobC = await t.loginWithCode('bob@example.com');
  return { t, sup, ann, annC, bob, bobC };
}

describe('profile pictures', () => {
  it('a person sets their own picture; teammates can load it; owners carry avatarAt for cache-busting', async () => {
    const { t, ann, annC, bobC } = await setup();
    const put = await t.request('PUT', '/api/app/avatar', { cookie: annC, body: { image: dataUrl('image/webp', webp()) } });
    expect(put.status).toBe(200);
    expect(typeof put.json.avatarAt).toBe('string');
    const img = await t.request('GET', `/api/app/avatars/${ann.id}?v=1`, { cookie: bobC });
    expect(img.status).toBe(200);
    expect(img.headers['content-type']).toBe('image/webp');
    expect(img.headers['content-length']).toBe('200');
    expect(img.headers['cache-control']).toContain('immutable');
    expect((await t.request('GET', `/api/app/avatars/${ann.id}`)).status).toBe(401);
    const owners = (await t.request('GET', '/api/app/owners', { cookie: annC })).json;
    expect(owners[0]).toMatchObject({ id: ann.id, avatarAt: put.json.avatarAt });
  });

  it('accepts only small JPEG/WebP files with a real image signature', async () => {
    const { t, annC } = await setup();
    const put = (image: string) => t.request('PUT', '/api/app/avatar', { cookie: annC, body: { image } });
    expect((await put(dataUrl('image/jpeg', jpeg()))).status).toBe(200);
    expect((await put(dataUrl('image/png', jpeg()))).status).toBe(400);
    expect((await put(dataUrl('image/webp', jpeg()))).status).toBe(400); // wrong signature
    expect((await put(dataUrl('image/jpeg', jpeg(65 * 1024)))).status).toBe(400); // too large
    expect((await put('not a data url')).status).toBe(400);
  });

  it('only you (or the superadmin) can change or remove your picture', async () => {
    const { t, sup, ann, bob, annC } = await setup();
    expect((await t.request('PUT', '/api/app/avatar', { cookie: annC, body: { personId: bob.id, image: dataUrl('image/webp', webp()) } })).status).toBe(403);
    expect((await t.request('PUT', '/api/app/avatar', { cookie: sup, body: { personId: ann.id, image: dataUrl('image/webp', webp()) } })).status).toBe(200);
    expect((await t.request('DELETE', `/api/app/avatar?person=${ann.id}`, { cookie: sup })).status).toBe(200);
    expect((await t.request('GET', `/api/app/avatars/${ann.id}`, { cookie: annC })).status).toBe(404);
    const audit = t.db.prepare(`SELECT action FROM audit_log WHERE action LIKE 'person_avatar%' ORDER BY id`).all() as { action: string }[];
    expect(audit.map((a) => a.action)).toEqual(['person_avatar_set', 'person_avatar_remove']);
  });
});
