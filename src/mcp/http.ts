// HTTP endpoints of the Nudge MCP connector, served by the Nudge (tasks) process next to the PWA:
//   GET  /.well-known/oauth-protected-resource[/mcp]   RFC 9728: where to get a token for /mcp
//   GET  /.well-known/oauth-authorization-server       RFC 8414: the OAuth endpoints below
//   POST /oauth/register                               RFC 7591 dynamic client registration (Claude, ChatGPT)
//   GET  /oauth/authorize, POST /oauth/authorize       the person signs in to Nudge and allows the app
//   POST /oauth/token, POST /oauth/revoke              tokens (form-encoded)
//   POST /mcp                                          the MCP endpoint (Streamable HTTP), bearer token required
// Only available when TASKS_PUBLIC_URL is set (the issuer and token audience must be the public address).

import { cleanLabel } from '../tasks/source.js';
import type http from 'node:http';
import { createMcpHandler } from '@modelcontextprotocol/server';
import type { Auth, SessionUser } from '../admin/auth.js';
import type { DB } from '../db.js';
import { logger } from '../logger.js';
import type { createNudgeApi } from '../nudge/api.js';
import { addAudit } from '../store.js';
import type { WhatsApp } from '../whatsapp.js';
import {
  type AuthorizeRequest, checkAuthorize, exchangeCode, issueCode, type OAuthConfig, OAuthError, refreshTokens, registerClient, revokeToken, SCOPE, verifyAccessToken,
} from './oauth.js';
import { createNudgeMcpServer } from './tools.js';

const log = logger.child({ module: 'mcp' });
const MAX_FORM_BYTES = 64 * 1024;
const MAX_MCP_BYTES = 1024 * 1024;

export interface McpHttpDeps {
  db: DB;
  /** https://nudge.grittaai.com (no trailing slash). */
  publicUrl: string;
  superadminEmail: string;
  auth: Auth;
  api: ReturnType<typeof createNudgeApi>;
  appName: string;
  /** WAHA client for message_me. Without it that tool reports that WhatsApp is not configured. */
  whatsapp?: Pick<WhatsApp, 'sendDirectMessage'>;
  now?: () => Date;
}

/** Fixed-window rate limiter keyed by IP. */
function limiter(max: number, windowMs: number) {
  const hits = new Map<string, { n: number; reset: number }>();
  return (key: string, nowMs: number): boolean => {
    if (hits.size > 10_000) for (const [k, v] of hits) if (v.reset <= nowMs) hits.delete(k);
    const h = hits.get(key);
    if (!h || h.reset <= nowMs) { hits.set(key, { n: 1, reset: nowMs + windowMs }); return true; }
    h.n += 1;
    return h.n <= max;
  };
}

function readRaw(req: http.IncomingMessage, max: number): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on('data', (c: Buffer) => {
      if (over) return;
      size += c.length;
      if (size > max) { over = true; chunks.length = 0; req.resume(); return resolve(null); }
      chunks.push(c);
    });
    req.on('end', () => { if (!over) resolve(Buffer.concat(chunks)); });
    req.on('error', reject);
  });
}

const json = (res: http.ServerResponse, status: number, body: unknown, extra: http.OutgoingHttpHeaders = {}) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', Pragma: 'no-cache', ...extra });
  res.end(JSON.stringify(body));
};
const oauthErr = (res: http.ServerResponse, e: OAuthError, extra: http.OutgoingHttpHeaders = {}) =>
  json(res, e.status, { error: e.error, error_description: e.description }, extra);

// CORS for the endpoints machines call (no cookies are used there): lets browser-based MCP tools connect too.
const CORS: http.OutgoingHttpHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id, Last-Event-ID',
  'Access-Control-Expose-Headers': 'WWW-Authenticate, Mcp-Session-Id, Mcp-Protocol-Version',
  'Access-Control-Max-Age': '600',
};

// ---------- the consent page (server-rendered, no scripts) ----------

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

function page(res: http.ServerResponse, status: number, title: string, body: string, formAction = "'self'"): void {
  // the consent form redirects to the app's own address after posting, so form-action must allow it
  res.setHeader('Content-Security-Policy', `default-src 'self'; style-src 'self'; img-src 'self' data:; script-src 'none'; base-uri 'none'; form-action ${formAction}; frame-ancestors 'none'`);
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title><link rel="stylesheet" href="/styles.css"><meta name="color-scheme" content="light dark"></head>
<body><main class="login-page"><div class="login-card">
<div class="brand"><div class="logo"><svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.268 21a2 2 0 0 0 3.464 0"/><path d="M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326"/></svg></div>
<h1>Pushup Nudge</h1><span class="by-line">by Gritta AI</span></div>
${body}
</div></main></body></html>`);
}

function errorPage(res: http.ServerResponse, message: string): void {
  page(res, 400, 'Cannot connect', `<div class="callout danger" role="alert"><span>${esc(message)}</span></div><p class="muted center">You can close this window.</p>`);
}

function hostOf(uri: string): string { try { return new URL(uri).host; } catch { return uri; } }

function consentPage(res: http.ServerResponse, r: AuthorizeRequest, user: SessionUser, params: URLSearchParams): void {
  const hidden = ['client_id', 'redirect_uri', 'response_type', 'state', 'code_challenge', 'code_challenge_method', 'resource', 'scope']
    .filter((k) => params.get(k) !== null).map((k) => `<input type="hidden" name="${k}" value="${esc(params.get(k)!)}">`).join('');
  const app = esc(r.client.clientName);
  const redirectOrigin = new URL(r.redirectUri).origin;
  page(res, 200, `Allow ${r.client.clientName}?`, `
<div class="stack"><h2 class="center">Allow ${app} to use your Pushup Nudge?</h2>
<p class="muted center">Signed in as <strong>${esc(user.name)}</strong> (${esc(user.email)})</p></div>
<div class="callout info"><span>${app} will be able to see your tasks and the lists you have access to; create, change, complete, snooze and delete tasks; see and change your nudge settings; and send you WhatsApp messages and read your replies to them${user.role === 'member' ? '' : '. As an admin, you can also have it WhatsApp a team member for you and read their replies'}. It acts as you, with exactly your access.</span></div>
<p class="small muted">After you allow, you go back to <strong>${esc(hostOf(r.redirectUri))}</strong>. You can disconnect it any time in My nudges.</p>
<form method="post" action="/oauth/authorize" class="stack">${hidden}
<div class="field"><label for="conn-label">Name this connection</label>
<input class="input" id="conn-label" type="text" name="label" maxlength="60" value="${esc(`${user.name.split(' ')[0]}'s ${r.client.clientName}`.slice(0, 60))}" autocomplete="off">
<p class="small muted">Tasks and updates made through it show this name, e.g. "via Ravi's Claude". Useful when several people use this account.</p></div>
<button class="btn block big" type="submit" name="decision" value="allow">Allow</button>
<button class="btn text block" type="submit" name="decision" value="deny">Cancel</button>
</form>`, `'self' ${redirectOrigin}`);
}

function signInPage(res: http.ServerResponse, url: URL): void {
  const next = `${url.pathname}${url.search}`;
  page(res, 200, 'Sign in to Pushup Nudge', `
<div class="stack"><h2 class="center">Connect an AI app to Pushup Nudge</h2>
<p class="muted center">Sign in to Pushup Nudge first. You will come straight back here to allow the app.</p></div>
<a class="btn block big" href="/?next=${encodeURIComponent(next)}">Continue to Pushup Nudge</a>`);
}

function redirectWith(res: http.ServerResponse, redirectUri: string, params: Record<string, string | null>): void {
  const u = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) if (v !== null) u.searchParams.set(k, v);
  res.writeHead(302, { Location: u.toString(), 'Cache-Control': 'no-store' });
  res.end();
}

// ---------- node <-> fetch ----------

function toWebRequest(req: http.IncomingMessage, res: http.ServerResponse, url: string, body: Buffer | undefined): Request {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    for (const one of Array.isArray(v) ? v : [v]) headers.append(k, one);
  }
  const ac = new AbortController();
  res.once('close', () => ac.abort());
  return new Request(url, { method: req.method, headers, body: body && body.length ? new Uint8Array(body) : undefined, signal: ac.signal });
}

async function sendWeb(res: http.ServerResponse, r: Response, extra: http.OutgoingHttpHeaders): Promise<void> {
  const headers: http.OutgoingHttpHeaders = { ...extra };
  r.headers.forEach((v, k) => { headers[k] = v; });
  res.writeHead(r.status, headers);
  if (!r.body) return void res.end();
  const reader = r.body.getReader();
  res.on('close', () => { void reader.cancel().catch(() => {}); });
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    res.write(value);
  }
  res.end();
}

// ---------- routes ----------

export function createMcpRoutes(deps: McpHttpDeps) {
  const { db } = deps;
  const now = () => (deps.now ?? (() => new Date()))();
  const cfg: OAuthConfig = { issuer: deps.publicUrl, resource: `${deps.publicUrl}/mcp`, superadminEmail: deps.superadminEmail };
  const prmUrl = `${deps.publicUrl}/.well-known/oauth-protected-resource/mcp`;
  const registerLimit = limiter(20, 3600_000);
  const tokenLimit = limiter(120, 60_000);
  const mcpLimit = limiter(600, 60_000);

  const handler = createMcpHandler(
    (ctx) => {
      const user = ctx.authInfo?.extra?.user as SessionUser | undefined;
      if (!user) throw new Error('MCP request without a verified user');
      const clientId = ctx.authInfo?.clientId;
      const client = clientId ? db.prepare(`SELECT client_name FROM oauth_clients WHERE client_id = ?`).get(clientId) as { client_name: string } | undefined : undefined;
      return createNudgeMcpServer(deps.api, user, {
        appName: deps.appName, publicUrl: deps.publicUrl, now, db, clientName: client?.client_name || 'Claude', ...(deps.whatsapp && { whatsapp: deps.whatsapp }),
        connectionLabel: (ctx.authInfo?.extra?.label as string | undefined) || client?.client_name || 'An AI app',
      });
    },
    { onerror: (e) => log.warn('mcp request failed', { err: e.message }) },
  );

  const resourceMetadata = {
    resource: cfg.resource,
    authorization_servers: [cfg.issuer],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ['header'],
    resource_name: deps.appName,
    resource_documentation: deps.publicUrl,
  };
  const asMetadata = {
    issuer: cfg.issuer,
    authorization_endpoint: `${cfg.issuer}/oauth/authorize`,
    token_endpoint: `${cfg.issuer}/oauth/token`,
    registration_endpoint: `${cfg.issuer}/oauth/register`,
    revocation_endpoint: `${cfg.issuer}/oauth/revoke`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [SCOPE, 'offline_access'],
    authorization_response_iss_parameter_supported: true,
    service_documentation: deps.publicUrl,
  };

  const ip = (req: http.IncomingMessage) => deps.auth.clientIp(req.socket.remoteAddress, req.headers['x-forwarded-for']);

  async function readForm(req: http.IncomingMessage): Promise<URLSearchParams> {
    const type = (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    if (type !== 'application/x-www-form-urlencoded') throw new OAuthError('invalid_request', 'use application/x-www-form-urlencoded');
    const raw = await readRaw(req, MAX_FORM_BYTES);
    if (!raw) throw new OAuthError('invalid_request', 'request too large', 413);
    return new URLSearchParams(raw.toString('utf8'));
  }

  /** client_id from the form or from HTTP Basic (public clients have no secret to check). */
  function clientIdOf(req: http.IncomingMessage, f: URLSearchParams): string {
    const basic = /^Basic\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1];
    if (basic) {
      const id = decodeURIComponent(Buffer.from(basic, 'base64').toString('utf8').split(':')[0] ?? '');
      if (id) return id;
    }
    const id = f.get('client_id');
    if (!id) throw new OAuthError('invalid_client', 'client_id is required', 401);
    return id;
  }

  async function authorizePost(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // CSRF: the session cookie is SameSite=Strict, and the form must come from this origin
    const origin = req.headers.origin ?? (req.headers.referer ? (() => { try { return new URL(req.headers.referer!).origin; } catch { return ''; } })() : '');
    if (origin !== new URL(cfg.issuer).origin) return errorPage(res, 'This request did not come from the Pushup Nudge page. Start again from your AI app.');
    let f: URLSearchParams;
    try { f = await readForm(req); } catch { return errorPage(res, 'Something went wrong. Start again from your AI app.'); }
    const user = deps.auth.authenticate(req.headers.cookie);
    if (!user) return errorPage(res, 'Your Pushup Nudge session has ended. Start again from your AI app.');
    const r = checkAuthorize(db, cfg, f);
    if (!r.ok) {
      if (!r.redirect) return errorPage(res, r.message);
      return redirectWith(res, r.redirectUri, { error: r.error, error_description: r.description, state: r.state, iss: cfg.issuer });
    }
    if (f.get('decision') !== 'allow') {
      return redirectWith(res, r.req.redirectUri, { error: 'access_denied', error_description: 'The person did not allow access', state: r.req.state, iss: cfg.issuer });
    }
    const label = cleanLabel(f.get('label')) ?? r.req.client.clientName;
    const code = issueCode(db, r.req, user.email, now(), label);
    addAudit(db, user.email, 'mcp_connect', { app: r.req.client.clientName, label, redirectHost: hostOf(r.req.redirectUri) });
    log.info('mcp app connected', { app: r.req.client.clientName });
    redirectWith(res, r.req.redirectUri, { code, state: r.req.state, iss: cfg.issuer });
  }

  async function token(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      if (!tokenLimit(ip(req), now().getTime())) throw new OAuthError('slow_down', 'too many requests', 429);
      const f = await readForm(req);
      const clientId = clientIdOf(req, f);
      const grant = f.get('grant_type');
      const out = grant === 'authorization_code' ? exchangeCode(db, cfg, f, clientId, now())
        : grant === 'refresh_token' ? refreshTokens(db, cfg, f, clientId, now())
          : (() => { throw new OAuthError('unsupported_grant_type', 'grant_type must be authorization_code or refresh_token'); })();
      json(res, 200, out, CORS);
    } catch (e) {
      if (e instanceof OAuthError) return oauthErr(res, e, CORS);
      throw e;
    }
  }

  async function mcp(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
    const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? '';
    const v = bearer ? verifyAccessToken(db, cfg, bearer, now()) : null;
    if (!v) {
      const challenge = `Bearer resource_metadata="${prmUrl}", scope="${SCOPE}"${bearer ? ', error="invalid_token", error_description="The access token is invalid or has expired"' : ''}`;
      req.resume();
      return json(res, 401, { error: bearer ? 'invalid_token' : 'unauthorized', error_description: 'Connect Pushup Nudge in your AI app to sign in.' },
        { ...CORS, 'WWW-Authenticate': challenge });
    }
    if (!mcpLimit(`u:${v.user.email}`, now().getTime())) { req.resume(); return json(res, 429, { error: 'too many requests' }, CORS); }
    const body = req.method === 'POST' ? await readRaw(req, MAX_MCP_BYTES) : undefined;
    if (body === null) return json(res, 413, { error: 'request too large' }, CORS);
    const request = toWebRequest(req, res, `${deps.publicUrl}${url.pathname}${url.search}`, body);
    const response = await handler.fetch(request, {
      authInfo: { token: bearer, clientId: v.clientId, scopes: v.scopes, expiresAt: v.expiresAt, resource: new URL(cfg.resource), extra: { user: v.user, label: v.label } },
    });
    await sendWeb(res, response, CORS);
  }

  /** Handles the connector routes; false when the path is not one of them. */
  return async function handle(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<boolean> {
    const path = url.pathname;
    const method = req.method ?? 'GET';
    const machine = path.startsWith('/.well-known/') || path === '/mcp' || path === '/oauth/token' || path === '/oauth/register' || path === '/oauth/revoke';
    if (method === 'OPTIONS' && machine) { res.writeHead(204, CORS); res.end(); return true; }

    if (method === 'GET' && (path === '/.well-known/oauth-protected-resource' || path === '/.well-known/oauth-protected-resource/mcp')) {
      json(res, 200, resourceMetadata, { ...CORS, 'Cache-Control': 'max-age=300' }); return true;
    }
    if (method === 'GET' && (path === '/.well-known/oauth-authorization-server' || path === '/.well-known/oauth-authorization-server/mcp')) {
      json(res, 200, asMetadata, { ...CORS, 'Cache-Control': 'max-age=300' }); return true;
    }
    if (path === '/oauth/register' && method === 'POST') {
      try {
        if (!registerLimit(ip(req), now().getTime())) throw new OAuthError('slow_down', 'too many registrations; try again later', 429);
        const raw = await readRaw(req, MAX_FORM_BYTES);
        if (!raw) throw new OAuthError('invalid_client_metadata', 'request too large', 413);
        let body: unknown;
        try { body = JSON.parse(raw.toString('utf8')); } catch { throw new OAuthError('invalid_client_metadata', 'the body must be JSON'); }
        const out = registerClient(db, body, now().toISOString());
        log.info('mcp client registered', { app: out.client_name });
        json(res, 201, out, CORS);
      } catch (e) {
        if (e instanceof OAuthError) oauthErr(res, e, CORS); else throw e;
      }
      return true;
    }
    if (path === '/oauth/authorize' && method === 'GET') {
      const r = checkAuthorize(db, cfg, url.searchParams);
      if (!r.ok) {
        if (!r.redirect) errorPage(res, r.message);
        else redirectWith(res, r.redirectUri, { error: r.error, error_description: r.description, state: r.state, iss: cfg.issuer });
        return true;
      }
      // Arriving from Claude/ChatGPT is a cross-site navigation, so the SameSite=Strict session cookie is not sent:
      // the sign-in page links through the app, which sends the person back here (same-site) once signed in.
      const user = deps.auth.authenticate(req.headers.cookie);
      if (!user) signInPage(res, url); else consentPage(res, r.req, user, url.searchParams);
      return true;
    }
    if (path === '/oauth/authorize' && method === 'POST') { await authorizePost(req, res); return true; }
    if (path === '/oauth/token' && method === 'POST') { await token(req, res); return true; }
    if (path === '/oauth/revoke' && method === 'POST') {
      try {
        const f = await readForm(req);
        revokeToken(db, f.get('token') ?? '');
        json(res, 200, {}, CORS);
      } catch (e) {
        if (e instanceof OAuthError) oauthErr(res, e, CORS); else throw e;
      }
      return true;
    }
    if (path === '/mcp') { await mcp(req, res, url); return true; }
    return false;
  };
}
