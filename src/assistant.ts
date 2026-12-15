// WhatsApp replies to messages the AI assistant (MCP connector) sent: the WAHA webhook, voice-note transcription
// and the rows the MCP tools read. Privacy: only people the assistant messaged in the last 7 days have replies stored.
// Message text, transcripts and keys are never logged.

import { createHmac, timingSafeEqual } from 'node:crypto';
import type http from 'node:http';
import type { DB } from './db.js';
import { logger } from './logger.js';
import type { WhatsApp } from './whatsapp.js';

const log = logger.child({ module: 'assistant-hook' });

export const HOOK_PATH = '/hooks/waha';
const MAX_BODY_BYTES = 256 * 1024;
const MAX_MEDIA_BYTES = 16 * 1024 * 1024;
const STT_TIMEOUT_MS = 60_000;
const DAY_MS = 24 * 3600_000;
const MAX_TEXT = 4000;

export interface AssistantHookDeps {
  db: DB;
  whatsapp: Partial<Pick<WhatsApp, 'resolveLid' | 'downloadMedia'>>;
  env: { WAHA_HOOK_HMAC_KEY?: string; STT_API_KEY?: string; STT_BASE_URL?: string; STT_MODEL?: string };
  now?: () => Date;
  fetchImpl?: typeof fetch;
}

/** The last "_"-separated part of a WhatsApp message id (WAHA ids look like "false_<chat>_<ID>"; a quote may carry only "<ID>"). */
const shortId = (id: string) => id.split('_').pop() ?? id;

function readLimited(req: http.IncomingMessage, max: number): Promise<Buffer | null> {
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
    req.on('aborted', () => resolve(null));
    req.on('close', () => { if (!req.complete) resolve(null); });
  });
}

function validHmac(key: string, raw: Buffer, header: string | string[] | undefined, algo: string | string[] | undefined): boolean {
  if (typeof header !== 'string' || !header) return false;
  if (typeof algo === 'string' && algo.toLowerCase() !== 'sha512') return false;
  const want = createHmac('sha512', key).update(raw).digest();
  const got = Buffer.from(header.trim().toLowerCase(), 'hex');
  return got.length === want.length && timingSafeEqual(got, want);
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});

export type HookOutcome = 'stored' | 'ignored' | 'duplicate';

export function createAssistantHook(deps: AssistantHookDeps) {
  const { db, env } = deps;
  const clock = () => (deps.now ?? (() => new Date()))();
  const doFetch: typeof fetch = deps.fetchImpl ?? ((input, init) => fetch(input, init));
  /** Transcriptions still running (so tests and shutdown can wait for them). */
  const running = new Set<Promise<void>>();
  // A transcription cut off by a restart would stay 'pending' forever; nothing is running yet, so mark those failed.
  db.prepare(`UPDATE whatsapp_inbox SET transcript_status = 'failed' WHERE transcript_status = 'pending'`).run();

  async function senderDigits(p: Record<string, unknown>): Promise<string | null> {
    const from = str(p.from);
    if (from.endsWith('@c.us')) return from.split('@')[0]!.split(':')[0]! || null;
    if (!from.endsWith('@lid')) return null;
    // GOWS reports the phone JID next to the LID in its engine data
    const info = obj(obj(p._data).Info);
    const isDm = info.IsGroup !== true;
    const alts = [str(info.SenderAlt)];
    if (isDm) alts.push(str(info.Chat), str(info.ChatAlt));
    for (const alt of alts) {
      if (alt.endsWith('@s.whatsapp.net')) return alt.split('@')[0]!.split(':')[0]! || null;
    }
    return (await deps.whatsapp.resolveLid?.(from)) ?? null;
  }

  async function transcribe(rowId: number, mediaUrl: string): Promise<void> {
    const fail = () => db.prepare(`UPDATE whatsapp_inbox SET transcript_status = 'failed' WHERE id = ? AND transcript_status = 'pending'`).run(rowId);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const media = await deps.whatsapp.downloadMedia!(mediaUrl, MAX_MEDIA_BYTES);
        const form = new FormData();
        form.append('file', new Blob([new Uint8Array(media.data)], { type: media.type }), 'voice.ogg');
        form.append('model', env.STT_MODEL ?? 'whisper-large-v3-turbo');
        form.append('response_format', 'json');
        const base = (env.STT_BASE_URL ?? 'https://api.groq.com/openai/v1').replace(/\/+$/, '');
        const res = await doFetch(`${base}/audio/transcriptions`, {
          method: 'POST', headers: { Authorization: `Bearer ${env.STT_API_KEY}` }, body: form, signal: AbortSignal.timeout(STT_TIMEOUT_MS),
        });
        if (!res.ok) throw new Error(`STT HTTP ${res.status}`);
        const data = (await res.json()) as { text?: unknown };
        if (typeof data.text !== 'string') throw new Error('STT response had no text');
        db.prepare(`UPDATE whatsapp_inbox SET transcript = ?, transcript_status = 'done' WHERE id = ? AND transcript_status = 'pending'`)
          .run(data.text.trim().slice(0, 10_000), rowId);
        return;
      } catch (err) {
        log.warn('voice transcription failed', { attempt: attempt + 1, err: err instanceof Error ? err.message : 'error' });
      }
    }
    fail();
  }

  /** Stores one webhook event when it is a direct reply from a person the assistant messaged recently. */
  async function handleEvent(event: unknown): Promise<HookOutcome> {
    const ev = obj(event);
    const name = str(ev.event);
    if (name !== 'message' && name !== 'message.any') return 'ignored';
    const p = obj(ev.payload);
    if (p.fromMe !== false) return 'ignored';
    const from = str(p.from);
    const waId = str(p.id);
    if (!waId || !(from.endsWith('@c.us') || from.endsWith('@lid'))) return 'ignored';

    const digits = await senderDigits(p);
    if (!digits) return 'ignored';
    const person = db.prepare(`SELECT id FROM people WHERE active = 1 AND whatsapp = ?`).get(digits) as { id: number } | undefined;
    if (!person) return 'ignored';
    const now = clock();
    const nowIso = now.toISOString();
    const recent = db.prepare(`SELECT 1 FROM assistant_messages WHERE person_id = ? AND created_at >= ? LIMIT 1`)
      .get(person.id, new Date(now.getTime() - 7 * DAY_MS).toISOString());
    if (!recent) return 'ignored';

    // which conversation: the message it quotes, else the latest one that expects a reply (24 h)
    const replyTo = str(obj(p.replyTo).id);
    let conversationId: string | null = null;
    if (replyTo) {
      const rows = db.prepare(`SELECT id, wa_message_id FROM assistant_messages WHERE person_id = ? AND wa_message_id IS NOT NULL ORDER BY created_at DESC LIMIT 200`)
        .all(person.id) as { id: string; wa_message_id: string }[];
      conversationId = rows.find((r) => r.wa_message_id === replyTo || shortId(r.wa_message_id) === shortId(replyTo))?.id ?? null;
    }
    if (!conversationId) {
      const row = db.prepare(`SELECT id FROM assistant_messages WHERE person_id = ? AND expects_reply = 1 AND created_at >= ? ORDER BY created_at DESC, rowid DESC LIMIT 1`)
        .get(person.id, new Date(now.getTime() - DAY_MS).toISOString()) as { id: string } | undefined;
      conversationId = row?.id ?? null;
    }

    const media = obj(p.media);
    const mime = str(media.mimetype).toLowerCase();
    const mediaUrl = str(media.url);
    const text = str(p.body).slice(0, MAX_TEXT);
    let kind: 'text' | 'voice' | 'other' = 'text';
    let status: 'none' | 'pending' | 'failed' | 'unavailable' = 'none';
    if (p.hasMedia === true) {
      if (mime.startsWith('audio/')) {
        kind = 'voice';
        status = !env.STT_API_KEY ? 'unavailable' : !mediaUrl || !deps.whatsapp.downloadMedia ? 'failed' : 'pending';
      } else kind = 'other';
    } else if (!text) return 'ignored';

    const res = db.prepare(
      `INSERT OR IGNORE INTO whatsapp_inbox (wa_message_id, person_id, conversation_id, kind, body, transcript, transcript_status, reply_to_wa_id, received_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
    ).run(waId, person.id, conversationId, kind, kind === 'voice' ? '' : text, status, replyTo || null, nowIso);
    if (res.changes === 0) return 'duplicate';
    log.info('assistant reply stored', { kind, conversation: !!conversationId });

    if (status === 'pending') {
      const job = transcribe(Number(res.lastInsertRowid), mediaUrl).catch(() => {}).finally(() => running.delete(job));
      running.add(job);
    }
    return 'stored';
  }

  /** Handles POST /hooks/waha; false when the request is not for this route. */
  async function handle(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<boolean> {
    if (url.pathname !== HOOK_PATH || req.method !== 'POST' || !env.WAHA_HOOK_HMAC_KEY) return false;
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    const raw = await readLimited(req, MAX_BODY_BYTES);
    if (!raw) { send(413, { error: 'too large' }); return true; }
    if (!validHmac(env.WAHA_HOOK_HMAC_KEY, raw, req.headers['x-webhook-hmac'], req.headers['x-webhook-hmac-algorithm'])) {
      send(401, { error: 'unauthorized' });
      return true;
    }
    let event: unknown;
    try { event = JSON.parse(raw.toString('utf8')); } catch { send(400, { error: 'invalid json' }); return true; }
    try {
      const outcome = await handleEvent(event);
      send(200, { ok: true, outcome });
    } catch (err) {
      // never make WAHA retry or fail on our own problems
      log.error('assistant webhook failed', { err: err instanceof Error ? err.message : 'error' });
      send(200, { ok: true, outcome: 'ignored' });
    }
    return true;
  }

  return Object.assign(handle, { idle: () => Promise.all([...running]).then(() => undefined) });
}
