// Where a change came from. The MCP connector runs each Nudge API call inside a source context (the connection's name,
// e.g. "Ravi's Claude", and who the AI says asked for it); the task store reads it when it records a task, an update or
// an activity row. Changes from the app have no source context.

import { AsyncLocalStorage } from 'node:async_hooks';

export interface ChangeSource {
  /** The connection's name, as the person named it when they allowed the app (default: the app's name). */
  via: string;
  /** Who asked the AI for this change, as the AI reported it (not verified). */
  requestedBy?: string;
}

const store = new AsyncLocalStorage<ChangeSource>();

export function withSource<T>(source: ChangeSource, fn: () => T): T {
  return store.run(source, fn);
}

export function currentSource(): ChangeSource | undefined {
  return store.getStore();
}

/** `{ source, requestedBy }` for activity details (empty for changes made in the app). */
export function sourceDetails(): { source?: string; requestedBy?: string } {
  const s = store.getStore();
  if (!s) return {};
  return { source: s.via, ...(s.requestedBy && { requestedBy: s.requestedBy }) };
}

/** Cleans a connection name or a requester name: one line, at most 60 characters, or undefined when empty. */
export function cleanLabel(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const v = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  return v || undefined;
}
