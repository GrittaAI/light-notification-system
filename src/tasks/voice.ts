// Voice tasks: the spoken sentence is sent here first and an OpenAI-compatible chat model (NVIDIA build.nvidia.com by
// default) splits it into { title, when, priority }, with `when` rewritten in plain English. The app then computes the
// due time from `when` with its tested IST parser (models get weekdays and Hindi day words wrong). The model never
// writes anything, and the spoken text is never logged.

import { z } from 'zod';
import { logger } from '../logger.js';

const log = logger.child({ module: 'voice' });

export interface VoiceResult {
  /** null when `unclear`. */
  title: string | null;
  /** The date/time words rewritten in plain English ("day after tomorrow at 3:30 pm"), or null. The app computes the date. */
  when: string | null;
  priority: 'low' | 'medium' | 'high' | 'urgent' | null;
  /** True when no actual task was said (only filler, or talk about making a task): the app asks again. */
  unclear: boolean;
}

export interface VoiceLlm {
  /** `tidy`: also correct and tidy the task wording (per-person setting, on by default). */
  parse(text: string, now: Date, opts?: { tidy?: boolean }): Promise<VoiceResult>;
  /** A dictated note with spelling, grammar and punctuation fixed (same language, nothing added). */
  tidyNote?(text: string): Promise<string>;
}

/** The prompt for dictated notes: correct, never rewrite or add. */
export const NOTE_PROMPT = [
  'You clean up a dictated note for a to-do app. The speaker is in India and may mix English and Hindi (Hinglish, in Latin or Devanagari script).',
  'Fix spelling, grammar, punctuation and capitalisation, remove filler ("umm", "uh", repeated words), and split it into short sentences or lines where natural.',
  'Keep the speaker\'s language: English stays English, Hinglish stays Hinglish in Latin script; never translate. Keep every fact, name, number and date exactly. Never add anything that was not said, never answer or comment.',
  'Reply with ONLY the cleaned note text, no quotes, no preface.',
].join('\n');

export interface VoiceLlmConfig {
  baseUrl: string;
  model: string;
  apiKey: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

const modelReply = z.object({
  title: z.string().trim().max(200).nullable().optional(),
  unclear: z.boolean().optional(),
  when: z.string().trim().max(120).nullable().optional(),
  priority: z.enum(['low', 'medium', 'high', 'urgent']).nullable().optional(),
});

/**
 * The model only does language: it separates the task from the date/time words and rewrites those in plain English.
 * Date arithmetic (which small models get wrong: weekdays, "parso", "13th") is done by the app's tested parser.
 */
export function systemPrompt(tidy = true): string {
  return [
    'You split one spoken to-do item into JSON. The speaker is in India and may mix English and Hindi (Hinglish, in Latin or Devanagari script).',
    'Reply with ONLY one JSON object, no other text: {"title": string, "when": string or null, "priority": "low"|"medium"|"high"|"urgent" or null}.',
    tidy
      ? 'title: the task as a short, clear, correctly spelled to-do title, without the date, time, priority or filler ("remind me to", "umm", repeated words). Fix grammar and spelling and capitalise names. Keep the speaker\'s language: English stays English, Hinglish stays Hinglish in Latin script; never translate. Keep names, numbers and key words; do not add anything that was not said.'
      : 'title: the task itself without the date, time, priority or filler like "remind me to"; keep the speaker\'s own words exactly (Hinglish stays Hinglish, in Latin script); capital first letter.',
    'when: ONLY the date and time words, rewritten in simple English using forms like: "today", "tonight", "tomorrow", "day after tomorrow", "on friday", "next friday", "on 13th", "on 13 december", "in 3 days", "at 3:30 pm", "at 9 am", "in 2 hours", "in 30 minutes", "in the morning", "in the afternoon", "in the evening", "at night". Do NOT calculate dates; just translate.',
    'Hindi: kal = tomorrow (ALWAYS tomorrow, never today or tonight), parso = day after tomorrow, aaj = today, subah = morning (am), dopahar = afternoon (pm), shaam = evening (pm), raat = night (pm), baje = o\'clock, saade 3 = 3:30, sava 3 = 3:15, paune 3 = 2:45, 13 tarikh = on 13th, somvar/mangalvar/budhvar/guruvar/shukravar/shanivar/ravivar = monday..sunday.',
    'Always write am or pm with a time: from the words (shaam/evening/raat/night/dopahar = pm, subah/morning = am), else from context.',
    'when is null if no date or time is said. Never invent one.',
    'If the speaker never says WHAT the task is (only greetings or filler like "hello", "uh", "you know", or talk about making a task such as "I want to schedule a task"), do not invent a title: reply {"title": null, "when": null, "priority": null, "unclear": true}.',
    'priority only when the speaker says it: urgent/asap/bahut zaruri = urgent, important/zaruri = high, low priority/no rush = low; otherwise null.',
    'Examples:',
    '"parso dopahar saade 3 baje bank jana hai" -> {"title":"Bank jana hai","when":"day after tomorrow at 3:30 pm","priority":null}',
    tidy
      ? '"umm remind me to like send the the invoice to acme corp on 13th" -> {"title":"Send the invoice to Acme Corp","when":"on 13th","priority":null}\n'
        + '"kal shaam 6 baje client ko call karna hai zaruri" -> {"title":"Client ko call karna","when":"tomorrow at 6 pm","priority":"high"} (Hinglish stays Hinglish; kal = tomorrow)'
      : '"Get a demo for margin sales on 13th" -> {"title":"Get a demo for margin sales","when":"on 13th","priority":null}',
    '"remind me to call Ravi in 2 hours, it is important" -> {"title":"Call Ravi","when":"in 2 hours","priority":"high"}',
  ].join('\n');
}

/** The first {...} block in a model reply (models sometimes wrap JSON in prose or code fences). */
export function extractJson(content: string): unknown {
  const start = content.indexOf('{');
  const end = content.lastIndexOf('}');
  if (start === -1 || end <= start) throw new Error('no JSON in model reply');
  return JSON.parse(content.slice(start, end + 1));
}

/** Validates the model's JSON. */
/** A "title" that only says a task should exist ("Schedule a task", "Create a reminder"): no actual task was said. */
const GENERIC_TITLE = /^(?:(?:i want to |i need to |please )?(?:schedule|create|add|make|set(?: up)?|new)\s+)?(?:a |an |the |one |my )?(?:new )?(?:task|reminder|event|to-?do|meeting|thing|something)s?$/i;

export function toResult(raw: unknown): VoiceResult {
  const v = modelReply.parse(raw);
  const when = v.when && v.when.trim() && !/^(null|none|n\/a)$/i.test(v.when.trim()) ? v.when.trim() : null;
  const title = (v.title ?? '').replace(/[.!?]+$/, '').trim();
  if (v.unclear === true || !title || GENERIC_TITLE.test(title)) return { title: null, when, priority: v.priority ?? null, unclear: true };
  return { title: title.charAt(0).toUpperCase() + title.slice(1), when, priority: v.priority ?? null, unclear: false };
}

export function createVoiceLlm(cfg: VoiceLlmConfig): VoiceLlm {
  const doFetch = cfg.fetch ?? fetch;
  const url = `${cfg.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const isNvidia = /(^|\.)nvidia\.com$/i.test(new URL(cfg.baseUrl).hostname);
  /** One chat completion; returns the reply text. The spoken text is never logged. */
  async function chat(system: string, text: string, maxTokens: number): Promise<string> {
    const started = Date.now();
    const res = await doFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}`, Accept: 'application/json' },
      body: JSON.stringify({
        model: cfg.model,
        temperature: 0,
        max_tokens: maxTokens,
        messages: [{ role: 'system', content: system }, { role: 'user', content: text }],
        // NVIDIA-hosted reasoning models (Nemotron) otherwise spend the whole budget "thinking" and return no
        // content. Only sent to NVIDIA: other OpenAI-compatible APIs may reject unknown fields.
        ...(isNvidia && { chat_template_kwargs: { enable_thinking: false } }),
      }),
      signal: AbortSignal.timeout(cfg.timeoutMs ?? 10_000),
    });
    if (!res.ok) {
      log.warn('voice model request failed', { status: res.status, ms: Date.now() - started });
      throw new Error(`model HTTP ${res.status}`);
    }
    const body = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    const content = body.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) throw new Error('empty model reply (is it a reasoning model with thinking on?)');
    return content;
  }
  return {
    async tidyNote(text) {
      const started = Date.now();
      const out = (await chat(NOTE_PROMPT, text, 1500)).trim().replace(/^["'“]+|["'”]+$/g, '').trim();
      if (!out) throw new Error('empty note');
      log.info('voice note tidied by model', { ms: Date.now() - started, chars: text.length });
      return out.slice(0, 10_000);
    },
    async parse(text, now, opts) {
      const started = Date.now();
      const content = await chat(systemPrompt(opts?.tidy ?? true), text, 300);
      const result = toResult(extractJson(content));
      log.info('voice task parsed by model', { ms: Date.now() - started, chars: text.length, hasWhen: result.when !== null, unclear: result.unclear });
      return result;
    },
  };
}
