import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import { beforeAll, describe, expect, it } from 'vitest';
import { parseDue } from '../src/mcp/tools.js';
import { redirectMatches } from '../src/mcp/oauth.js';
import { T0, setupNudge, uuid } from './helpers/nudge.js';

beforeAll(() => { process.env.LOG_LEVEL = 'error'; });

const PUBLIC = 'https://nudge.test';
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';

interface Raw { status: number; headers: http.IncomingHttpHeaders; body: string; json: any }
function raw(port: number, method: string, path: string, o: { body?: string; type?: string; headers?: Record<string, string> } = {}): Promise<Raw> {
  return new Promise((resolve, reject) => {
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

async function setup() {
  const t = await setupNudge({ env: { GOOGLE_OAUTH_CLIENT_ID: undefined, TASKS_PUBLIC_URL: PUBLIC } });
  const ann = t.person('ann@example.com', 'member', { whatsapp: '919811111111' });
  const annC = await t.loginWithCode('ann@example.com');
  const r = (method: string, path: string, o: Parameters<typeof raw>[3] = {}) => raw(t.port, method, path, o);

  /** Registers a client, signs Ann in, allows it and exchanges the code: the whole Claude flow. */
  async function connect(cookie = annC) {
    const reg = await r('POST', '/oauth/register', { type: 'application/json', body: JSON.stringify({ client_name: 'Claude', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' }) });
    expect(reg.status).toBe(201);
    const clientId = reg.json.client_id as string;
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const params = { response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', state: 'xyz', scope: 'tasks', resource: `${PUBLIC}/mcp` };
    const consent = await r('GET', `/oauth/authorize?${form(params)}`, { headers: { Cookie: cookie } });
    expect(consent.status).toBe(200);
    expect(consent.body).toContain('Allow Claude to use your Pushup Nudge?');
    const allow = await r('POST', '/oauth/authorize', { type: 'application/x-www-form-urlencoded', body: form({ ...params, decision: 'allow' }), headers: { Cookie: cookie, Origin: PUBLIC } });
    expect(allow.status).toBe(302);
    const loc = new URL(allow.headers.location!);
    expect(`${loc.origin}${loc.pathname}`).toBe(REDIRECT);
    expect(loc.searchParams.get('state')).toBe('xyz');
    expect(loc.searchParams.get('iss')).toBe(PUBLIC);
    const code = loc.searchParams.get('code')!;
    const tok = await r('POST', '/oauth/token', { type: 'application/x-www-form-urlencoded', body: form({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: REDIRECT, resource: `${PUBLIC}/mcp` }) });
    expect(tok.status).toBe(200);
    return { clientId, code, verifier, params, access: tok.json.access_token as string, refresh: tok.json.refresh_token as string, tok: tok.json };
  }

  let rpcId = 0;
  /** A JSON-RPC call over Streamable HTTP (2025 stateless style, as many clients still speak it). */
  async function rpc(access: string, method: string, params: unknown = {}) {
    const res = await r('POST', '/mcp', {
      type: 'application/json', body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
      headers: { Authorization: `Bearer ${access}`, Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-06-18' },
    });
    let msg = res.json;
    if (!msg) { // SSE framing
      const data = res.body.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).pop();
      msg = data ? JSON.parse(data) : undefined;
    }
    return { status: res.status, msg, headers: res.headers };
  }
  const tool = async (access: string, name: string, args: Record<string, unknown> = {}) => {
    const { msg } = await rpc(access, 'tools/call', { name, arguments: args });
    const text = msg?.result?.content?.[0]?.text as string;
    let data: any; try { data = JSON.parse(text); } catch { data = text; }
    return { isError: !!msg?.result?.isError, data, msg };
  };
  return { t, ann, annC, r, connect, rpc, tool };
}

describe('MCP connector: discovery', () => {
  it('serves protected resource and authorization server metadata', async () => {
    const { r } = await setup();
    const prm = await r('GET', '/.well-known/oauth-protected-resource/mcp');
    expect(prm.json).toMatchObject({ resource: `${PUBLIC}/mcp`, authorization_servers: [PUBLIC], scopes_supported: ['tasks'] });
    expect((await r('GET', '/.well-known/oauth-protected-resource')).json.resource).toBe(`${PUBLIC}/mcp`);
    const as = (await r('GET', '/.well-known/oauth-authorization-server')).json;
    expect(as).toMatchObject({
      issuer: PUBLIC, authorization_endpoint: `${PUBLIC}/oauth/authorize`, token_endpoint: `${PUBLIC}/oauth/token`, registration_endpoint: `${PUBLIC}/oauth/register`,
      code_challenge_methods_supported: ['S256'], authorization_response_iss_parameter_supported: true,
    });
  });

  it('answers /mcp without a token with 401 and a resource_metadata challenge', async () => {
    const { r } = await setup();
    const res = await r('POST', '/mcp', { type: 'application/json', body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' });
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toBe(`Bearer resource_metadata="${PUBLIC}/.well-known/oauth-protected-resource/mcp", scope="tasks"`);
    const bad = await r('POST', '/mcp', { type: 'application/json', body: '{}', headers: { Authorization: 'Bearer nope' } });
    expect(bad.status).toBe(401);
    expect(bad.headers['www-authenticate']).toContain('error="invalid_token"');
  });

  it('without TASKS_PUBLIC_URL the connector routes do not exist', async () => {
    const t = await setupNudge({ env: { GOOGLE_OAUTH_CLIENT_ID: undefined } });
    expect((await raw(t.port, 'GET', '/.well-known/oauth-authorization-server')).status).toBe(404);
    expect((await raw(t.port, 'POST', '/mcp', { type: 'application/json', body: '{}' })).status).toBe(404);
  });
});

describe('MCP connector: OAuth', () => {
  it('full flow: register, consent, PKCE token exchange; the token works on /mcp', async () => {
    const { connect, rpc } = await setup();
    const c = await connect();
    expect(c.tok).toMatchObject({ token_type: 'Bearer', expires_in: 3600, scope: 'tasks' });
    const list = await rpc(c.access, 'tools/list');
    expect(list.status).toBe(200);
    const names = list.msg.result.tools.map((x: { name: string }) => x.name);
    expect(names).toEqual(expect.arrayContaining(['list_tasks', 'create_task', 'update_task', 'complete_task', 'snooze_task', 'delete_task', 'get_nudge_settings', 'preview_next_nudge']));
  });

  it('not signed in: the authorize page sends the person through the app sign-in and back', async () => {
    const { r, connect } = await setup();
    const c = await connect();
    const page = await r('GET', `/oauth/authorize?${form(c.params)}`);
    expect(page.status).toBe(200);
    expect(page.body).toContain(`href="/?next=${encodeURIComponent('/oauth/authorize?')}`);
    expect(page.body).not.toContain('<script');
  });

  it('rejects bad requests: unknown client, foreign redirect, no PKCE, wrong resource', async () => {
    const { r, annC, connect } = await setup();
    const c = await connect();
    const get = (p: Record<string, string>) => r('GET', `/oauth/authorize?${form(p)}`, { headers: { Cookie: annC } });
    expect((await get({ ...c.params, client_id: 'nope' })).body).toContain('not registered');
    const foreign = await get({ ...c.params, redirect_uri: 'https://evil.example/cb' });
    expect(foreign.status).toBe(400); // shown, never redirected to an unregistered address
    expect(foreign.headers.location).toBeUndefined();
    const noPkce = await get({ ...c.params, code_challenge_method: 'plain' });
    expect(noPkce.status).toBe(302);
    expect(new URL(noPkce.headers.location!).searchParams.get('error')).toBe('invalid_request');
    const wrongRes = await get({ ...c.params, resource: 'https://other.example/mcp' });
    expect(new URL(wrongRes.headers.location!).searchParams.get('error')).toBe('invalid_target');
    // registration: only https or loopback redirects
    const reg = await r('POST', '/oauth/register', { type: 'application/json', body: JSON.stringify({ redirect_uris: ['http://evil.example/cb'] }) });
    expect(reg.status).toBe(400);
  });

  it('consent POST needs our Origin and a session; Cancel returns access_denied', async () => {
    const { r, annC, connect } = await setup();
    const c = await connect();
    const post = (headers: Record<string, string>, decision = 'allow') =>
      r('POST', '/oauth/authorize', { type: 'application/x-www-form-urlencoded', body: form({ ...c.params, decision }), headers });
    expect((await post({ Cookie: annC, Origin: 'https://evil.example' })).status).toBe(400);
    expect((await post({ Origin: PUBLIC })).body).toContain('session has ended');
    const deny = await post({ Cookie: annC, Origin: PUBLIC }, 'deny');
    expect(new URL(deny.headers.location!).searchParams.get('error')).toBe('access_denied');
  });

  it('codes are single use and need the right verifier and client', async () => {
    const { r, connect } = await setup();
    const c = await connect();
    const again = await r('POST', '/oauth/token', { type: 'application/x-www-form-urlencoded', body: form({ grant_type: 'authorization_code', code: c.code, code_verifier: c.verifier, client_id: c.clientId }) });
    expect(again.status).toBe(400);
    expect(again.json.error).toBe('invalid_grant');
    expect((await r('POST', '/oauth/token', { type: 'application/json', body: '{}' })).json.error).toBe('invalid_request');
  });

  it('a code used with a wrong verifier cannot be retried with the right one', async () => {
    const { r, annC } = await setup();
    const reg = await r('POST', '/oauth/register', { type: 'application/json', body: JSON.stringify({ client_name: 'X', redirect_uris: [REDIRECT] }) });
    const verifier = randomBytes(32).toString('base64url');
    const params = { response_type: 'code', client_id: reg.json.client_id, redirect_uri: REDIRECT, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' };
    const allow = await r('POST', '/oauth/authorize', { type: 'application/x-www-form-urlencoded', body: form({ ...params, decision: 'allow' }), headers: { Cookie: annC, Origin: PUBLIC } });
    const code = new URL(allow.headers.location!).searchParams.get('code')!;
    const tok = (v: string) => r('POST', '/oauth/token', { type: 'application/x-www-form-urlencoded', body: form({ grant_type: 'authorization_code', code, code_verifier: v, client_id: reg.json.client_id }) });
    expect((await tok(randomBytes(32).toString('base64url'))).json.error).toBe('invalid_grant');
    expect((await tok(verifier)).json.error).toBe('invalid_grant');
  });

  it('refresh rotates the refresh token; reusing an old one revokes the connection', async () => {
    const { r, connect, rpc } = await setup();
    const c = await connect();
    const refresh = (token: string) => r('POST', '/oauth/token', { type: 'application/x-www-form-urlencoded', body: form({ grant_type: 'refresh_token', refresh_token: token, client_id: c.clientId }) });
    const r1 = await refresh(c.refresh);
    expect(r1.status).toBe(200);
    expect(r1.json.refresh_token).not.toBe(c.refresh);
    expect((await rpc(c.access, 'tools/list')).status).toBe(401); // the old access token was replaced
    expect((await rpc(r1.json.access_token, 'tools/list')).status).toBe(200);
    // the old refresh token again: treated as stolen, the whole connection ends
    expect((await refresh(c.refresh)).json.error).toBe('invalid_grant');
    expect((await refresh(r1.json.refresh_token)).json.error).toBe('invalid_grant');
    expect((await rpc(r1.json.access_token, 'tools/list')).status).toBe(401);
  });

  it('access ends when the person is deactivated or disconnects the app; access tokens expire after an hour', async () => {
    const { t, ann, annC, connect, rpc } = await setup();
    const c = await connect();
    const conns = (await t.request('GET', '/api/app/connections', { cookie: annC })).json;
    expect(conns).toHaveLength(1);
    expect(conns[0].app).toBe('Claude');
    expect((await t.request('DELETE', `/api/app/connections/${conns[0].id}`, { cookie: annC })).status).toBe(200);
    expect((await rpc(c.access, 'tools/list')).status).toBe(401);
    const c2 = await connect();
    t.db.prepare(`UPDATE people SET active = 0 WHERE id = ?`).run(ann.id);
    expect((await rpc(c2.access, 'tools/list')).status).toBe(401);
    t.db.prepare(`UPDATE people SET active = 1 WHERE id = ?`).run(ann.id);
    expect((await rpc(c2.access, 'tools/list')).status).toBe(200);
    t.advance(3601_000);
    expect((await rpc(c2.access, 'tools/list')).status).toBe(401);
  });

  it('loopback redirects match on any port; others must match exactly', () => {
    expect(redirectMatches(['http://localhost/callback'], 'http://localhost:3118/callback')).toBe(true);
    expect(redirectMatches(['http://127.0.0.1/callback'], 'http://127.0.0.1:5000/callback')).toBe(true);
    expect(redirectMatches(['https://claude.ai/api/mcp/auth_callback'], 'https://claude.ai/api/mcp/auth_callback?x=1')).toBe(false);
    expect(redirectMatches(['http://localhost/callback'], 'http://localhost:3118/other')).toBe(false);
  });
});

describe('MCP connector: tools', () => {
  it('create, list, update, complete, snooze, delete and restore through the tools', async () => {
    const { t, annC, connect, tool } = await setup();
    const c = await connect();
    const created = await tool(c.access, 'create_task', { title: 'Send invoice to Acme', due: '2026-11-16T18:30', priority: 'high', checklist: ['Draft', 'Send'] });
    expect(created.isError).toBe(false);
    const id = created.data.created.id as string;
    expect(created.data.created.dueAt).toBe('2026-11-16T13:00:00.000Z'); // 6:30 PM IST
    expect(created.data.created.due).toContain('6:30 pm IST');
    // the app sees it
    const app = (await t.request('GET', '/api/app/tasks', { cookie: annC })).json.tasks.find((x: { id: string }) => x.id === id);
    expect(app).toMatchObject({ title: 'Send invoice to Acme', priority: 'high' });
    expect((await tool(c.access, 'list_tasks', { search: 'acme' })).data.tasks.map((x: { id: string }) => x.id)).toEqual([id]);
    const upd = await tool(c.access, 'update_task', { task_id: id, title: 'Send invoice to Acme Corp', checklist: [{ text: 'Draft', done: true }, 'Send'] });
    expect(upd.data.updated).toMatchObject({ title: 'Send invoice to Acme Corp', priority: 'high', checklist: [{ text: 'Draft', done: true }, { text: 'Send', done: false }] });
    expect((await tool(c.access, 'snooze_task', { task_id: id, minutes: 30 })).data.task.snoozedUntil).toBeTruthy();
    expect((await tool(c.access, 'complete_task', { task_id: id })).data.task.status).toBe('done');
    expect((await tool(c.access, 'list_tasks', {})).data.total).toBe(0);
    expect((await tool(c.access, 'delete_task', { task_id: id })).data.deleted.id).toBe(id);
    expect((await tool(c.access, 'restore_task', { task_id: id })).data.restored.deleted).toBeUndefined();
    const act = (await t.request('GET', `/api/app/tasks/${id}/activity`, { cookie: annC })).json;
    expect(act.every((a: { actor: string }) => a.actor === 'ann@example.com')).toBe(true);
  });

  it('follows the app access rules: no access to others\' lists or private tasks', async () => {
    const { t, connect, tool } = await setup();
    const bob = t.person('bob@example.com', 'member');
    const bobC = await t.loginWithCode('bob@example.com');
    const bobTask = uuid();
    await t.request('PUT', `/api/app/tasks/${bobTask}`, { cookie: bobC, body: { title: 'Bob private thing', private: true } });
    const c = await connect();
    expect((await tool(c.access, 'get_task', { task_id: bobTask })).isError).toBe(true);
    expect((await tool(c.access, 'complete_task', { task_id: bobTask })).isError).toBe(true);
    const add = await tool(c.access, 'create_task', { title: 'x', list: bob.id });
    expect(add.isError).toBe(true);
    expect(add.data).toMatch(/No list you can access/);
    // an admin connects: sees Bob's list but not his private task
    t.person('ada@example.com', 'admin');
    const adaC = await t.loginWithCode('ada@example.com');
    const a = await connect(adaC);
    expect((await tool(a.access, 'list_tasks', { list: 'bob' })).data.total).toBe(0);
    expect((await tool(a.access, 'get_task', { task_id: bobTask })).isError).toBe(true);
  });

  it('repeating tasks through the tools: weekdays rule, done moves to the next date', async () => {
    const { connect, tool } = await setup();
    const c = await connect();
    const r = await tool(c.access, 'create_task', { title: 'Standup', due: '2026-11-16T09:00', repeat: { freq: 'weekly', days: ['mon', 'tue', 'wed', 'thu', 'fri'] } });
    expect(r.isError).toBe(false);
    expect(r.data.created.repeats).toBe('Weekdays');
    const d = await tool(c.access, 'complete_task', { task_id: r.data.created.id });
    expect(d.data.task).toMatchObject({ status: 'todo', dueAt: '2026-11-17T03:30:00.000Z' });
    const done = await tool(c.access, 'list_tasks', { status: 'done' });
    expect(done.data.tasks[0]).toMatchObject({ title: 'Standup', completedOccurrenceOf: r.data.created.id });
    const off = await tool(c.access, 'update_task', { task_id: r.data.created.id, repeat: null });
    expect(off.data.updated.repeats).toBeUndefined();
    expect((await tool(c.access, 'create_task', { title: 'x', repeat: { freq: 'daily' } })).isError).toBe(true); // needs a due time
  });

  it('nudge settings and preview go through the same rules', async () => {
    const { connect, tool } = await setup();
    const c = await connect();
    const set = await tool(c.access, 'update_nudge_settings', { lead_minutes: 20, notify_target: 'dm' });
    expect(set.data.prefs).toMatchObject({ leadMinutes: 20, notifyTarget: 'dm' });
    expect((await tool(c.access, 'get_nudge_settings')).data.prefs.leadMinutes).toBe(20);
    expect((await tool(c.access, 'update_nudge_settings', { lead_minutes: 0 })).isError).toBe(true);
  });

  it('reads due times as IST unless an offset is given', () => {
    expect(parseDue('2026-11-25T17:30')).toBe('2026-11-25T12:00:00.000Z');
    expect(parseDue('2026-11-25')).toBe('2026-11-25T03:30:00.000Z');
    expect(parseDue('2026-11-25T12:00:00Z')).toBe('2026-11-25T12:00:00.000Z');
    expect(() => parseDue('tomorrow 5pm')).toThrow(/ISO 8601/);
    void T0;
  });
});
