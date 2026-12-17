// OAuth 2.1 authorization server for the Nudge MCP connector (Claude, ChatGPT).
//   - Clients register themselves (RFC 7591 dynamic client registration) as public clients; PKCE S256 is required.
//   - The person signs in to Nudge as usual and allows the client; the client then gets an access token (1 hour)
//     and a refresh token that is replaced on every use. Only sha256 hashes of codes and tokens are stored.
//   - A token acts as the person, with exactly their Nudge access; it stops working when the person is deactivated,
//     deleted, or disconnects the app. Refresh tokens follow the session rules: members 30 days and admins 7 days
//     (sliding), the superadmin 3 hours from approval.
// Pure logic and storage here; the HTTP endpoints are in http.ts.

import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { ADMIN_SESSION_TTL_MS, MEMBER_SESSION_TTL_MS, SUPERADMIN_SESSION_TTL_MS } from '../admin/auth.js';
import type { DB } from '../db.js';
import { type Principal, resolvePrincipal } from '../people.js';

export const SCOPE = 'tasks';
export const ACCESS_TTL_MS = 3600_000;
export const CODE_TTL_MS = 5 * 60_000;

export interface OAuthConfig {
  /** The public origin, e.g. https://nudge.grittaai.com (issuer of tokens). */
  issuer: string;
  /** The MCP endpoint URL, e.g. https://nudge.grittaai.com/mcp (the token audience). */
  resource: string;
  superadminEmail: string;
}

export class OAuthError extends Error {
  constructor(readonly error: string, readonly description: string, readonly status = 400) { super(description); }
}

/**
 * Runs `fn` in a transaction where a thrown OAuthError still COMMITS what was written before it (a used code stays
 * used, a revoked connection stays revoked); the error is re-thrown after the commit. Other errors roll back.
 */
function txKeep<T>(db: DB, fn: () => T): T {
  let fail: OAuthError | null = null;
  const out = db.transaction(() => {
    try { return fn(); } catch (e) { if (e instanceof OAuthError) { fail = e; return undefined; } throw e; }
  })();
  if (fail) throw fail;
  return out as T;
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const newToken = (prefix: string) => `${prefix}_${randomBytes(32).toString('base64url')}`;

// ---------- URLs ----------

/** Canonical form for comparing resource URLs: scheme and host lowercased (URL does that), no fragment, no trailing slash. */
function canonResource(raw: string): string | null {
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}${u.search}`;
  } catch {
    return null;
  }
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
function isLoopback(u: URL): boolean { return u.protocol === 'http:' && LOOPBACK.has(u.hostname); }

/** Allowed redirect URIs: https, or http on a loopback address (native clients); never a fragment. */
function redirectOk(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.hash || u.username || u.password) return false;
    return u.protocol === 'https:' || isLoopback(u);
  } catch {
    return false;
  }
}

/** Exact match, except that loopback redirects match on any port (RFC 8252 7.3). */
export function redirectMatches(registered: string[], uri: string): boolean {
  if (registered.includes(uri)) return true;
  let u: URL;
  try { u = new URL(uri); } catch { return false; }
  if (!isLoopback(u)) return false;
  return registered.some((r) => {
    try {
      const v = new URL(r);
      return isLoopback(v) && v.hostname === u.hostname && v.pathname === u.pathname && v.search === u.search;
    } catch { return false; }
  });
}

// ---------- clients (RFC 7591) ----------

const registrationSchema = z.object({
  redirect_uris: z.array(z.string().max(2000)).min(1).max(10),
  client_name: z.string().trim().max(100).optional(),
}).passthrough();

export interface OAuthClient { clientId: string; clientName: string; redirectUris: string[]; createdAt: string }

export function registerClient(db: DB, body: unknown, nowIso: string) {
  const r = registrationSchema.safeParse(body ?? {});
  if (!r.success) throw new OAuthError('invalid_client_metadata', 'redirect_uris (1 to 10) is required');
  const uris = r.data.redirect_uris;
  if (!uris.every(redirectOk)) throw new OAuthError('invalid_redirect_uri', 'redirect URIs must be https (or http on localhost) without a fragment');
  const clientId = newToken('nc');
  const clientName = r.data.client_name || 'An AI app';
  db.prepare(`INSERT INTO oauth_clients (client_id, client_name, redirect_uris, created_at) VALUES (?, ?, ?, ?)`)
    .run(clientId, clientName, JSON.stringify(uris), nowIso);
  return {
    client_id: clientId,
    client_id_issued_at: Math.floor(Date.parse(nowIso) / 1000),
    client_name: clientName,
    redirect_uris: uris,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    scope: SCOPE,
  };
}

export function getClient(db: DB, clientId: string): OAuthClient | undefined {
  const r = db.prepare(`SELECT client_id, client_name, redirect_uris, created_at FROM oauth_clients WHERE client_id = ?`).get(clientId) as
    { client_id: string; client_name: string; redirect_uris: string; created_at: string } | undefined;
  return r && { clientId: r.client_id, clientName: r.client_name, redirectUris: JSON.parse(r.redirect_uris) as string[], createdAt: r.created_at };
}

// ---------- authorization requests ----------

export interface AuthorizeRequest {
  client: OAuthClient;
  redirectUri: string;
  state: string | null;
  codeChallenge: string;
  resource: string;
  scope: string;
}

/**
 * Validates /oauth/authorize parameters. Problems with the client or redirect URI are shown to the person
 * (`redirect: false`: never redirect to an unverified URI); everything else goes back to the client as an error redirect.
 */
export function checkAuthorize(db: DB, cfg: OAuthConfig, p: URLSearchParams):
  { ok: true; req: AuthorizeRequest } | { ok: false; redirect: false; message: string } | { ok: false; redirect: true; redirectUri: string; state: string | null; error: string; description: string } {
  const clientId = p.get('client_id') ?? '';
  const client = clientId ? getClient(db, clientId) : undefined;
  if (!client) return { ok: false, redirect: false, message: 'This app is not registered with Pushup Nudge. Remove the connector and add it again.' };
  const redirectUri = p.get('redirect_uri') ?? (client.redirectUris.length === 1 ? client.redirectUris[0]! : '');
  if (!redirectUri || !redirectMatches(client.redirectUris, redirectUri)) {
    return { ok: false, redirect: false, message: 'The return address of this app does not match its registration.' };
  }
  const state = p.get('state');
  const fail = (error: string, description: string) => ({ ok: false as const, redirect: true as const, redirectUri, state, error, description });
  if (p.get('response_type') !== 'code') return fail('unsupported_response_type', 'response_type must be code');
  const codeChallenge = p.get('code_challenge') ?? '';
  if (p.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge)) {
    return fail('invalid_request', 'PKCE with code_challenge_method S256 is required');
  }
  const resourceRaw = p.get('resource');
  if (resourceRaw !== null && canonResource(resourceRaw) !== canonResource(cfg.resource)) {
    return fail('invalid_target', `resource must be ${cfg.resource}`);
  }
  return { ok: true, req: { client, redirectUri, state, codeChallenge, resource: cfg.resource, scope: SCOPE } };
}

/** Creates a single-use authorization code for the signed-in person. */
/** `label`: the connection's name the person typed (e.g. "Ravi's Claude"); the app's name when empty. */
export function issueCode(db: DB, req: AuthorizeRequest, email: string, now: Date, label?: string): string {
  const code = newToken('ncode');
  db.prepare(`DELETE FROM oauth_codes WHERE expires_at <= ?`).run(now.toISOString());
  db.prepare(`INSERT INTO oauth_codes (code_hash, client_id, email, redirect_uri, code_challenge, resource, scope, created_at, expires_at, label)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(sha(code), req.client.clientId, email, req.redirectUri, req.codeChallenge, req.resource, req.scope,
    now.toISOString(), new Date(now.getTime() + CODE_TTL_MS).toISOString(), label ?? null);
  return code;
}

// ---------- tokens ----------

export interface TokenResponse { access_token: string; token_type: 'Bearer'; expires_in: number; refresh_token: string; scope: string }

const refreshTtl = (role: Principal['role']) => (role === 'member' ? MEMBER_SESSION_TTL_MS : role === 'admin' ? ADMIN_SESSION_TTL_MS : SUPERADMIN_SESSION_TTL_MS);

function principalFor(db: DB, cfg: OAuthConfig, email: string): Principal | null {
  return resolvePrincipal(db, email, cfg.superadminEmail, true);
}

function issueTokens(db: DB, grantId: number, now: Date, refreshExpiresAt: string, scope: string, prevRefreshHash: string | null): TokenResponse {
  const access = newToken('nat');
  const refresh = newToken('nrt');
  db.prepare(`UPDATE oauth_grants SET access_hash = ?, access_expires_at = ?, refresh_hash = ?, prev_refresh_hash = ?, refresh_expires_at = ? WHERE id = ?`)
    .run(sha(access), new Date(now.getTime() + ACCESS_TTL_MS).toISOString(), sha(refresh), prevRefreshHash, refreshExpiresAt, grantId);
  return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL_MS / 1000, refresh_token: refresh, scope };
}

/** grant_type=authorization_code */
export function exchangeCode(db: DB, cfg: OAuthConfig, f: URLSearchParams, clientId: string, now: Date): TokenResponse {
  const code = f.get('code') ?? '';
  const verifier = f.get('code_verifier') ?? '';
  return txKeep(db, () => {
    const row = db.prepare(`SELECT * FROM oauth_codes WHERE code_hash = ?`).get(sha(code)) as
      { client_id: string; email: string; redirect_uri: string; code_challenge: string; resource: string; scope: string; expires_at: string; label: string | null } | undefined;
    if (row) db.prepare(`DELETE FROM oauth_codes WHERE code_hash = ?`).run(sha(code)); // single use, even when the checks below fail
    if (!row || row.expires_at <= now.toISOString()) throw new OAuthError('invalid_grant', 'the authorization code is invalid or has expired');
    if (row.client_id !== clientId) throw new OAuthError('invalid_grant', 'the code was issued to another client');
    const redirectUri = f.get('redirect_uri');
    if (redirectUri !== null && redirectUri !== row.redirect_uri) throw new OAuthError('invalid_grant', 'redirect_uri does not match');
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || createHash('sha256').update(verifier).digest('base64url') !== row.code_challenge) {
      throw new OAuthError('invalid_grant', 'PKCE verification failed');
    }
    const resource = f.get('resource');
    if (resource !== null && canonResource(resource) !== canonResource(row.resource)) throw new OAuthError('invalid_target', `resource must be ${row.resource}`);
    const who = principalFor(db, cfg, row.email);
    if (!who) throw new OAuthError('invalid_grant', 'this account no longer has access to Pushup Nudge');
    const nowIso = now.toISOString();
    const info = db.prepare(`INSERT INTO oauth_grants (client_id, email, scope, resource, refresh_expires_at, created_at, last_used_at, label) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(row.client_id, row.email, row.scope, row.resource, nowIso, nowIso, nowIso, row.label ?? null);
    return issueTokens(db, Number(info.lastInsertRowid), now, new Date(now.getTime() + refreshTtl(who.role)).toISOString(), row.scope, null);
  });
}

/** grant_type=refresh_token: a new access token and a new refresh token; the old refresh token stops working. */
export function refreshTokens(db: DB, cfg: OAuthConfig, f: URLSearchParams, clientId: string, now: Date): TokenResponse {
  const hash = sha(f.get('refresh_token') ?? '');
  return txKeep(db, () => {
    const g = db.prepare(`SELECT * FROM oauth_grants WHERE refresh_hash = ?`).get(hash) as GrantRow | undefined;
    if (!g) {
      // an old (already replaced) refresh token: it may have been stolen, so the whole connection is revoked
      const reused = db.prepare(`SELECT id FROM oauth_grants WHERE prev_refresh_hash = ?`).get(hash) as { id: number } | undefined;
      if (reused) db.prepare(`DELETE FROM oauth_grants WHERE id = ?`).run(reused.id);
      throw new OAuthError('invalid_grant', 'the refresh token is invalid');
    }
    if (g.client_id !== clientId) throw new OAuthError('invalid_grant', 'the refresh token was issued to another client');
    if (g.refresh_expires_at <= now.toISOString()) {
      db.prepare(`DELETE FROM oauth_grants WHERE id = ?`).run(g.id);
      throw new OAuthError('invalid_grant', 'the refresh token has expired; connect the app again');
    }
    const who = principalFor(db, cfg, g.email);
    if (!who) throw new OAuthError('invalid_grant', 'this account no longer has access to Pushup Nudge');
    // the superadmin's limit counts from approval; everyone else slides, limited by their current role
    const expires = who.role === 'superadmin'
      ? new Date(Math.min(Date.parse(g.created_at) + SUPERADMIN_SESSION_TTL_MS, now.getTime() + SUPERADMIN_SESSION_TTL_MS)).toISOString()
      : new Date(now.getTime() + refreshTtl(who.role)).toISOString();
    if (expires <= now.toISOString()) {
      db.prepare(`DELETE FROM oauth_grants WHERE id = ?`).run(g.id);
      throw new OAuthError('invalid_grant', 'the connection has expired; connect the app again');
    }
    db.prepare(`UPDATE oauth_grants SET last_used_at = ? WHERE id = ?`).run(now.toISOString(), g.id);
    return issueTokens(db, g.id, now, expires, g.scope, hash);
  });
}

interface GrantRow {
  id: number; client_id: string; email: string; scope: string; resource: string; access_hash: string | null; access_expires_at: string | null;
  refresh_hash: string | null; prev_refresh_hash: string | null; refresh_expires_at: string; created_at: string; last_used_at: string | null; label?: string | null;
}

export interface VerifiedToken { user: Principal; grantId: number; clientId: string; scopes: string[]; expiresAt: number; /** The connection's name (else the app's). */ label: string }

/** Checks a bearer token for the MCP endpoint: known, not expired, for this resource, and the person still has access. */
export function verifyAccessToken(db: DB, cfg: OAuthConfig, token: string, now: Date): VerifiedToken | null {
  if (!token) return null;
  const g = db.prepare(`SELECT * FROM oauth_grants WHERE access_hash = ?`).get(sha(token)) as GrantRow | undefined;
  if (!g || !g.access_expires_at || g.access_expires_at <= now.toISOString()) return null;
  if (canonResource(g.resource) !== canonResource(cfg.resource)) return null;
  const user = principalFor(db, cfg, g.email);
  if (!user) return null;
  // last_used_at at most once a minute (it is shown in the person's connected apps)
  if (!g.last_used_at || now.getTime() - Date.parse(g.last_used_at) > 60_000) {
    db.prepare(`UPDATE oauth_grants SET last_used_at = ? WHERE id = ?`).run(now.toISOString(), g.id);
  }
  const label = g.label || (db.prepare(`SELECT client_name FROM oauth_clients WHERE client_id = ?`).get(g.client_id) as { client_name: string } | undefined)?.client_name || 'An AI app';
  return { user, grantId: g.id, clientId: g.client_id, scopes: g.scope.split(' '), expiresAt: Math.floor(Date.parse(g.access_expires_at) / 1000), label };
}

/** RFC 7009: revokes the connection a token belongs to (unknown tokens are ignored). */
export function revokeToken(db: DB, token: string): void {
  const h = sha(token);
  db.prepare(`DELETE FROM oauth_grants WHERE access_hash = ? OR refresh_hash = ?`).run(h, h);
}

// ---------- the person's connected apps ----------

export function listConnections(db: DB, email: string, now: Date) {
  return (db.prepare(`SELECT g.id, g.created_at, g.last_used_at, g.refresh_expires_at, g.label, c.client_name FROM oauth_grants g
      LEFT JOIN oauth_clients c ON c.client_id = g.client_id WHERE g.email = ? ORDER BY g.created_at DESC`).all(email.toLowerCase()) as
    { id: number; created_at: string; last_used_at: string | null; refresh_expires_at: string; label: string | null; client_name: string | null }[])
    .filter((r) => r.refresh_expires_at > now.toISOString())
    .map((r) => ({ id: r.id, app: r.client_name ?? 'An AI app', label: r.label || r.client_name || 'An AI app', connectedAt: r.created_at, lastUsedAt: r.last_used_at }));
}

/** Renames one of the person's connections (the name shown as the source of its changes). Null when not theirs. */
export function renameConnection(db: DB, email: string, id: number, label: string): { label: string } | null {
  const info = db.prepare(`UPDATE oauth_grants SET label = ? WHERE id = ? AND email = ?`).run(label, id, email.toLowerCase());
  return info.changes === 1 ? { label } : null;
}

export function disconnect(db: DB, email: string, id: number): { app: string } | null {
  const r = db.prepare(`SELECT g.id, c.client_name FROM oauth_grants g LEFT JOIN oauth_clients c ON c.client_id = g.client_id WHERE g.id = ? AND g.email = ?`)
    .get(id, email.toLowerCase()) as { id: number; client_name: string | null } | undefined;
  if (!r) return null;
  db.prepare(`DELETE FROM oauth_grants WHERE id = ?`).run(id);
  return { app: r.client_name ?? 'An AI app' };
}
