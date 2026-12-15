import { createHash, createHmac, randomBytes } from 'node:crypto';
import http from 'node:http';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createWhatsApp } from '../src/whatsapp.js';
import { setupNudge } from './helpers/nudge.js';

beforeAll(() => { process.env.LOG_LEVEL = 'error'; });
afterEach(() => { vi.unstubAllGlobals(); });

const PUBLIC = 'https://nudge.test';
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const KEY = 'k'.repeat(32);

function raw(port: number, method: string, path: string, o: { body?: string; type?: string; headers?: Record<string, string> } = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string; json: any }>((resolve, reject) => {
    const headers: Record<string, string> = { Host: 'nudge.test', ...(o.type && { 'Content-Type': o.type }), ...(o.body !== undefined && { 'Content-Length': String(Buffer.byteLength(o.body)) }), ...o.headers };
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => { let json: any; try { json = JSON.parse(body); } catch { /* html */ } resolve({ status: res.statusCode!, headers: res.headers, body, json }); });
    });
    req.on('error', reject);
    req.end(o.body);
  });
}
const form = (o: Record<string, string>) => new URLSearchParams(o).toString();

async function setup(opts: { hmac?: boolean; stt?: boolean; lids?: Record<string, string>; media?: () => Promise<{ data: Buffer; type: string }> } = {}) {
  const sent: { chatId: string; text: string }[] = [];
  let n = 0;
  const whatsapp = {
    async sendGroupMessage() {}, async listGroups() { return []; },
    async sendDirectMessage(chatId: string, text: string) { sent.push({ chatId, text }); return `true_${chatId}_ID${++n}`; },
    async resolveLid(lid: string) { return opts.lids?.[lid] ?? null; },
    downloadMedia: vi.fn(opts.media ?? (async () => ({ data: Buffer.from('ogg'), type: 'audio/ogg' }))),
  };
  const t = await setupNudge({
    env: {
      GOOGLE_OAUTH_CLIENT_ID: undefined, TASKS_PUBLIC_URL: PUBLIC,
      ...(opts.hmac !== false && { WAHA_HOOK_HMAC_KEY: KEY }), ...(opts.stt && { STT_API_KEY: 'stt-key' }),
    },
    whatsapp,
  });
  const ann = t.person('ann@example.com', 'member', { whatsapp: '919811111111' });
  const bob = t.person('bob@example.com', 'member', { whatsapp: '919822222222' });
  t.person('nonum@example.com', 'member');
  const r = (method: string, path: string, o: Parameters<typeof raw>[3] = {}) => raw(t.port, method, path, o);

  async function connect(email: string) {
    const cookie = await t.loginWithCode(email);
    const reg = await r('POST', '/oauth/register', { type: 'application/json', body: JSON.stringify({ client_name: 'Claude', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' }) });
    const clientId = reg.json.client_id as string;
    const verifier = randomBytes(32).toString('base64url');
    const params = { response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', state: 'x', scope: 'tasks', resource: `${PUBLIC}/mcp` };
    const consent = await r('GET', `/oauth/authorize?${form(params)}`, { headers: { Cookie: cookie } });
    expect(consent.body).toContain('send you WhatsApp messages and read your replies');
    const allow = await r('POST', '/oauth/authorize', { type: 'application/x-www-form-urlencoded', body: form({ ...params, decision: 'allow' }), headers: { Cookie: cookie, Origin: PUBLIC } });
    const code = new URL(allow.headers.location!).searchParams.get('code')!;
    const tok = await r('POST', '/oauth/token', { type: 'application/x-www-form-urlencoded', body: form({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: REDIRECT, resource: `${PUBLIC}/mcp` }) });
    return tok.json.access_token as string;
  }
  let id = 0;
  const tool = async (access: string, name: string, args: Record<string, unknown> = {}) => {
    const res = await r('POST', '/mcp', {
      type: 'application/json', body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }),
      headers: { Authorization: `Bearer ${access}`, Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-06-18' },
    });
    let msg = res.json;
    if (!msg) { const d = res.body.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).pop(); msg = d ? JSON.parse(d) : undefined; }
    const text = msg?.result?.content?.[0]?.text as string;
    let data: any; try { data = JSON.parse(text); } catch { data = text; }
    return { isError: !!msg?.result?.isError, data };
  };
  const hook = (body: unknown, o: { key?: string; sign?: boolean; headers?: Record<string, string> } = {}) => {
    const payload = JSON.stringify(body);
    const headers: Record<string, string> = { ...o.headers };
    if (o.sign !== false) { headers['X-Webhook-Hmac'] = createHmac('sha512', o.key ?? KEY).update(payload).digest('hex'); headers['X-Webhook-Hmac-Algorithm'] = 'sha512'; }
    return r('POST', '/hooks/waha', { type: 'application/json', body: payload, headers });
  };
  let m = 0;
  const msg = (from: string, extra: Record<string, unknown> = {}, event = 'message') =>
    ({ event, session: 'default', payload: { id: `false_${from}_M${++m}`, from, fromMe: false, body: 'hello', hasMedia: false, ...extra } });
  const inbox = () => t.db.prepare(`SELECT * FROM whatsapp_inbox ORDER BY id`).all() as any[];
  return { t, ann, bob, whatsapp, sent, connect, tool, hook, msg, inbox, r };
}

describe('webhook /hooks/waha', () => {
  it('does not exist without WAHA_HOOK_HMAC_KEY', async () => {
    const s = await setup({ hmac: false });
    const res = await s.hook(s.msg('919811111111@c.us'), { sign: false });
    expect(res.status).not.toBe(200);
  });

  it('rejects a missing or wrong HMAC, accepts a right one', async () => {
    const s = await setup();
    expect((await s.hook(s.msg('919811111111@c.us'), { sign: false })).status).toBe(401);
    expect((await s.hook(s.msg('919811111111@c.us'), { key: 'z'.repeat(32) })).status).toBe(401);
    expect((await s.hook(s.msg('919811111111@c.us'))).status).toBe(200);
  });

  it('rejects a body over 256 KB', async () => {
    const s = await setup();
    const res = await s.r('POST', '/hooks/waha', { type: 'application/json', body: JSON.stringify({ pad: 'x'.repeat(300_000) }), headers: { 'X-Webhook-Hmac': 'aa' } });
    expect(res.status).toBe(413);
  });

  it('stores only direct replies from people messaged in the last 7 days', async () => {
    const s = await setup();
    const a = await s.connect('ann@example.com');
    // no assistant message yet: ignored
    expect((await s.hook(s.msg('919811111111@c.us'))).json.outcome).toBe('ignored');
    await s.tool(a, 'message_me', { text: 'hi' });
    expect((await s.hook(s.msg('919811111111@c.us'))).json.outcome).toBe('stored');
    expect((await s.hook(s.msg('919811111111@c.us', { fromMe: true }))).json.outcome).toBe('ignored');
    expect((await s.hook(s.msg('120363000@g.us'))).json.outcome).toBe('ignored');
    expect((await s.hook(s.msg('status@broadcast'))).json.outcome).toBe('ignored');
    expect((await s.hook(s.msg('1203@newsletter'))).json.outcome).toBe('ignored');
    expect((await s.hook(s.msg('919899999999@c.us'))).json.outcome).toBe('ignored'); // unknown sender
    expect((await s.hook(s.msg('919822222222@c.us'))).json.outcome).toBe('ignored'); // Bob: nothing sent to him
    expect((await s.hook({ event: 'message.ack', payload: {} })).json.outcome).toBe('ignored');
    expect(s.inbox()).toHaveLength(1);
    s.t.advance(8 * 24 * 3600_000);
    expect((await s.hook(s.msg('919811111111@c.us'))).json.outcome).toBe('ignored'); // older than 7 days
  });

  it('resolves @lid senders and dedupes by message id', async () => {
    const s = await setup({ lids: { '555@lid': '919811111111' } });
    const a = await s.connect('ann@example.com');
    await s.tool(a, 'message_me', { text: 'hi' });
    const m = s.msg('555@lid');
    expect((await s.hook(m)).json.outcome).toBe('stored');
    expect((await s.hook(m)).json.outcome).toBe('duplicate');
    expect((await s.hook(s.msg('777@lid'))).json.outcome).toBe('ignored');
    expect(s.inbox()).toHaveLength(1);
  });

  it('ignores Info.RecipientAlt as the sender address', async () => {
    const s = await setup();
    const a = await s.connect('ann@example.com');
    await s.tool(a, 'message_me', { text: 'hi' });
    const m = s.msg('555@lid') as any;
    m.payload._data = { Info: { RecipientAlt: '919811111111@s.whatsapp.net' } };
    expect((await s.hook(m)).json.outcome).toBe('ignored');
    expect(s.inbox()).toHaveLength(0);
  });

  it('matches the conversation by replyTo, else the latest one expecting a reply within 24 h', async () => {
    const s = await setup();
    const a = await s.connect('ann@example.com');
    const c1 = (await s.tool(a, 'message_me', { text: 'one' })).data.conversation_id;
    s.t.advance(10_000);
    const c2 = (await s.tool(a, 'message_me', { text: 'two' })).data.conversation_id;
    s.t.advance(10_000);
    await s.tool(a, 'message_me', { text: 'fyi', expects_reply: false });
    const first = s.t.db.prepare(`SELECT wa_message_id FROM assistant_messages WHERE id = ?`).get(c1) as { wa_message_id: string };
    await s.hook(s.msg('919811111111@c.us', { replyTo: { id: first.wa_message_id } }));
    await s.hook(s.msg('919811111111@c.us', { replyTo: { id: first.wa_message_id.split('_').pop() } }));
    await s.hook(s.msg('919811111111@c.us'));
    expect(s.inbox().map((r) => r.conversation_id)).toEqual([c1, c1, c2]);
    s.t.advance(25 * 3600_000);
    await s.hook(s.msg('919811111111@c.us'));
    expect(s.inbox().at(-1).conversation_id).toBeNull();
  });

  const voice = (from = '919811111111@c.us', url: string | null = 'http://waha:3000/api/files/default/a.oga') =>
    ({ hasMedia: true, body: '', media: { url, mimetype: 'audio/ogg; codecs=opus' }, from });
  const settle = async (s: Awaited<ReturnType<typeof setup>>) => {
    for (let i = 0; i < 100 && s.inbox().some((r) => r.transcript_status === 'pending'); i++) await new Promise((r) => setTimeout(r, 20));
  };

  it('transcribes voice notes', async () => {
    const s = await setup({ stt: true });
    const f = vi.fn(async () => new Response(JSON.stringify({ text: ' buy milk ' })));
    vi.stubGlobal('fetch', f);
    const a = await s.connect('ann@example.com');
    await s.tool(a, 'message_me', { text: 'hi' });
    const res = await s.hook(s.msg('919811111111@c.us', voice()));
    expect(res.json.outcome).toBe('stored');
    await settle(s);
    expect(s.inbox()[0]).toMatchObject({ kind: 'voice', transcript: 'buy milk', transcript_status: 'done' });
    expect((f.mock.calls[0] as unknown as [string])[0]).toBe('https://api.groq.com/openai/v1/audio/transcriptions');
    const got = await s.tool(a, 'get_replies', {});
    expect(got.data.replies[0]).toMatchObject({ kind: 'voice', text: 'buy milk', transcript_status: 'done' });
  });

  it('wait_for_reply stops waiting on a voice note stuck in transcription for over 5 minutes', async () => {
    const s = await setup({ stt: true });
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})));
    const a = await s.connect('ann@example.com');
    const m = await s.tool(a, 'message_me', { text: 'hi' });
    await s.hook(s.msg('919811111111@c.us', voice()));
    expect(s.inbox()[0].transcript_status).toBe('pending');
    const early = await s.tool(a, 'wait_for_reply', { conversation_id: m.data.conversation_id, timeout_seconds: 1 });
    expect(early.data.replied).toBe(false);
    s.t.advance(6 * 60_000);
    const late = await s.tool(a, 'wait_for_reply', { conversation_id: m.data.conversation_id, timeout_seconds: 1 });
    expect(late.data.replied).toBe(true);
  });

  it('marks a failed transcription (after one retry), missing media and a missing STT key', async () => {
    const s = await setup({ stt: true });
    const f = vi.fn(async () => new Response('no', { status: 500 }));
    vi.stubGlobal('fetch', f);
    const a = await s.connect('ann@example.com');
    await s.tool(a, 'message_me', { text: 'hi' });
    await s.hook(s.msg('919811111111@c.us', voice()));
    await settle(s);
    expect(f).toHaveBeenCalledTimes(2);
    await s.hook(s.msg('919811111111@c.us', voice('919811111111@c.us', null)));
    expect(s.inbox().map((r) => r.transcript_status)).toEqual(['failed', 'failed']);

    const u = await setup();
    const a2 = await u.connect('ann@example.com');
    await u.tool(a2, 'message_me', { text: 'hi' });
    await u.hook(u.msg('919811111111@c.us', voice()));
    expect(u.inbox()[0].transcript_status).toBe('unavailable');
  });

  it('stores other media with its caption', async () => {
    const s = await setup();
    const a = await s.connect('ann@example.com');
    await s.tool(a, 'message_me', { text: 'hi' });
    await s.hook(s.msg('919811111111@c.us', { hasMedia: true, body: 'look', media: { url: null, mimetype: 'image/jpeg' } }));
    expect(s.inbox()[0]).toMatchObject({ kind: 'other', body: 'look' });
  });
});

describe('MCP message_me / get_replies / wait_for_reply', () => {
  it('sends only to the person\'s own number and records after success', async () => {
    const s = await setup();
    const a = await s.connect('ann@example.com');
    const res = await s.tool(a, 'message_me', { text: 'Deploy done?' });
    expect(res.isError).toBe(false);
    expect(res.data.conversation_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.data.sent_at).toContain('IST');
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]!.chatId).toBe('919811111111@c.us');
    expect(s.sent[0]!.text).toBe('🤖 *Claude*\nDeploy done?\n_Reply to this message (swipe right) to answer._');
    const row = s.t.db.prepare(`SELECT * FROM assistant_messages`).get() as any;
    expect(row).toMatchObject({ id: res.data.conversation_id, expects_reply: 1, client_name: 'Claude' });
    expect(row.wa_message_id).toContain('ID1');
    const audit = s.t.db.prepare(`SELECT details FROM audit_log WHERE action = 'assistant_message'`).get() as { details: string };
    expect(JSON.parse(audit.details)).toEqual({ conversation_id: res.data.conversation_id });
    const quiet = await s.tool(a, 'message_me', { text: 'later', expects_reply: false });
    expect(quiet.isError).toBe(true); // 5 s rule
    s.t.advance(6000);
    await s.tool(a, 'message_me', { text: 'later', expects_reply: false });
    expect(s.sent[1]!.text).toBe('🤖 *Claude*\nlater');
  });

  it('records nothing when WAHA fails, and needs a WhatsApp number', async () => {
    const s = await setup();
    const a = await s.connect('ann@example.com');
    s.whatsapp.sendDirectMessage = async () => { throw new Error('WAHA HTTP 500'); };
    const bad = await s.tool(a, 'message_me', { text: 'x' });
    expect(bad.isError).toBe(true);
    expect(s.t.db.prepare(`SELECT COUNT(*) AS n FROM assistant_messages`).get()).toEqual({ n: 0 });
    const n = await s.connect('nonum@example.com');
    const none = await s.tool(n, 'message_me', { text: 'x' });
    expect(none).toMatchObject({ isError: true, data: 'Add your WhatsApp number in My nudges first' });
  });

  it('allows 40 messages per rolling 24 hours', async () => {
    const s = await setup();
    const a = await s.connect('ann@example.com');
    for (let i = 0; i < 40; i++) { s.t.advance(6000); expect((await s.tool(a, 'message_me', { text: `m${i}` })).isError).toBe(false); }
    s.t.advance(6000);
    expect((await s.tool(a, 'message_me', { text: 'one too many' })).isError).toBe(true);
    s.t.advance(24 * 3600_000);
    expect((await s.tool(a, 'message_me', { text: 'next day' })).isError).toBe(false);
  });

  it('get_replies never returns another person\'s rows', async () => {
    const s = await setup();
    const a = await s.connect('ann@example.com');
    const b = await s.connect('bob@example.com');
    const ca = (await s.tool(a, 'message_me', { text: 'a' })).data.conversation_id;
    await s.tool(b, 'message_me', { text: 'b' });
    await s.hook(s.msg('919811111111@c.us', { body: 'from ann' }));
    await s.hook(s.msg('919822222222@c.us', { body: 'from bob' }));
    const mine = await s.tool(a, 'get_replies', {});
    expect(mine.data.replies.map((r: any) => r.text)).toEqual(['from ann']);
    expect(mine.data.replies[0].at).toContain('IST');
    expect((await s.tool(b, 'get_replies', {})).data.replies.map((r: any) => r.text)).toEqual(['from bob']);
    expect((await s.tool(b, 'get_replies', { conversation_id: ca })).isError).toBe(true);
    expect((await s.tool(a, 'get_replies', { conversation_id: ca })).data.replies).toHaveLength(1);
    expect((await s.tool(a, 'get_replies', { since: '2030-01-01' })).data.replies).toHaveLength(0);
  });

  it('wait_for_reply returns on a reply and times out otherwise', async () => {
    const s = await setup();
    const a = await s.connect('ann@example.com');
    const c = (await s.tool(a, 'message_me', { text: 'q' })).data.conversation_id;
    const none = await s.tool(a, 'wait_for_reply', { conversation_id: c, timeout_seconds: 1 });
    expect(none.data).toEqual({ replied: false, hint: 'No reply yet. Check again later with get_replies.' });
    setTimeout(() => { void s.hook(s.msg('919811111111@c.us', { body: 'yes' })); }, 300);
    const got = await s.tool(a, 'wait_for_reply', { conversation_id: c, timeout_seconds: 5 });
    expect(got.data.replied).toBe(true);
    expect(got.data.replies[0].text).toBe('yes');
    expect((await s.tool(a, 'wait_for_reply', { conversation_id: 'nope', timeout_seconds: 1 })).isError).toBe(true);
  });

  it('the nudge job deletes assistant rows older than 30 days', async () => {
    const { purgeAssistantMessages } = await import('../src/tasks/nudges.js');
    const s = await setup();
    const old = new Date(Date.parse('2026-01-01T00:00:00Z')).toISOString();
    s.t.db.prepare(`INSERT INTO assistant_messages (id, person_id, text, client_name, created_at) VALUES ('c1', 1, 't', 'Claude', ?)`).run(old);
    s.t.db.prepare(`INSERT INTO whatsapp_inbox (wa_message_id, person_id, kind, received_at) VALUES ('w1', 1, 'text', ?)`).run(old);
    purgeAssistantMessages(s.t.db, s.t.now());
    expect(s.t.db.prepare(`SELECT COUNT(*) AS n FROM assistant_messages`).get()).toEqual({ n: 0 });
    expect(s.inbox()).toHaveLength(0);
  });
});

describe('WhatsApp client additions', () => {
  const env = { WAHA_URL: 'http://waha:3000', WAHA_SESSION: 'default', WAHA_API_KEY: 'k' };

  it('sendDirectMessage returns the id (string or object) or null', async () => {
    const mk = (body: unknown) => createWhatsApp(env, (async () => new Response(JSON.stringify(body))) as unknown as typeof fetch);
    expect(await mk({ id: 'true_1@c.us_A' }).sendDirectMessage('1@c.us', 't')).toBe('true_1@c.us_A');
    expect(await mk({ id: { _serialized: 'S' } }).sendDirectMessage('1@c.us', 't')).toBe('S');
    expect(await mk({}).sendDirectMessage('1@c.us', 't')).toBeNull();
  });

  it('resolveLid returns digits, null on 404 or no pn', async () => {
    const calls: string[] = [];
    const f = (async (url: string) => {
      calls.push(String(url));
      if (String(url).includes('404')) return new Response('', { status: 404 });
      return new Response(JSON.stringify({ lid: 'x', pn: String(url).includes('none') ? null : '919811111111@c.us' }));
    }) as unknown as typeof fetch;
    const wa = createWhatsApp(env, f);
    expect(await wa.resolveLid('12@lid')).toBe('919811111111');
    expect(calls[0]).toBe('http://waha:3000/api/default/lids/12%40lid');
    expect(await wa.resolveLid('404@lid')).toBeNull();
    expect(await wa.resolveLid('none@lid')).toBeNull();
  });

  it('downloadMedia only fetches from WAHA\'s origin (rewriting /api/files/ paths) and enforces maxBytes', async () => {
    const calls: { url: string; key: string }[] = [];
    const f = (async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), key: (init.headers as Record<string, string>)['X-Api-Key']! });
      return new Response(Buffer.from('abcdef'), { headers: { 'content-type': 'audio/ogg' } });
    }) as unknown as typeof fetch;
    const wa = createWhatsApp(env, f);
    const ok = await wa.downloadMedia('http://waha:3000/api/files/default/a.oga', 100);
    expect(ok.data.toString()).toBe('abcdef');
    expect(ok.type).toBe('audio/ogg');
    await wa.downloadMedia('https://waha.public.example/api/files/default/a.oga', 100);
    expect(calls.map((c) => c.url)).toEqual(['http://waha:3000/api/files/default/a.oga', 'http://waha:3000/api/files/default/a.oga']);
    expect(calls[0]!.key).toBe('k');
    await expect(wa.downloadMedia('https://evil.example/other', 100)).rejects.toThrow('unexpected path');
    await expect(wa.downloadMedia('http://waha:3000/api/default/chats', 100)).rejects.toThrow('unexpected path');
    await expect(wa.downloadMedia('http://waha:3000/api/files/default/a.oga', 3)).rejects.toThrow('too large');
    expect(calls).toHaveLength(3);
  });
});
