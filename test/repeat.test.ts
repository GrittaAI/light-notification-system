import { beforeAll, describe, expect, it } from 'vitest';
import { nextOccurrence, repeatLabel, repeatSchema, type RepeatRule } from '../src/tasks/repeat.js';
import * as client from '../public/nudge/repeat.js';
import { runTaskNudges } from '../src/tasks/nudges.js';
import { T0, setupNudge, uuid } from './helpers/nudge.js';

beforeAll(() => { process.env.LOG_LEVEL = 'error'; });

const ist = (s: string) => new Date(`${s}+05:30`).toISOString(); // "2026-11-27T09:00" IST -> UTC ISO
const next = (r: RepeatRule, due: string, after: string) => nextOccurrence(r, ist(due), Date.parse(ist(after)));

describe('next occurrence (IST)', () => {
  it('hourly, daily and every N days keep the step', () => {
    expect(next({ freq: 'hourly', interval: 2 }, '2026-11-27T10:00', '2026-11-27T10:00')).toBe(ist('2026-11-27T12:00'));
    expect(next({ freq: 'hourly', interval: 2 }, '2026-11-27T10:00', '2026-11-27T15:30')).toBe(ist('2026-11-27T16:00'));
    expect(next({ freq: 'daily', interval: 1 }, '2026-11-27T09:00', '2026-11-27T08:00')).toBe(ist('2026-11-28T09:00'));
    expect(next({ freq: 'daily', interval: 1 }, '2026-11-27T09:00', '2026-11-30T12:00')).toBe(ist('2026-12-01T09:00'));
    expect(next({ freq: 'daily', interval: 3 }, '2026-11-27T09:00', '2026-11-27T09:00')).toBe(ist('2026-11-30T09:00'));
  });

  it('weekdays skip the weekend; custom days; every 2 weeks', () => {
    const wk = { freq: 'weekly' as const, interval: 1, days: [1, 2, 3, 4, 5] };
    // Fri 27 Nov 2026 -> Mon 30 Nov
    expect(next(wk, '2026-11-27T09:30', '2026-11-27T09:30')).toBe(ist('2026-11-30T09:30'));
    expect(next(wk, '2026-11-30T09:30', '2026-11-30T10:00')).toBe(ist('2026-12-01T09:30'));
    const mwf = { freq: 'weekly' as const, interval: 1, days: [1, 3, 5] };
    expect(next(mwf, '2026-11-30T18:00', '2026-11-30T18:00')).toBe(ist('2026-12-02T18:00'));
    // every 2 weeks on Monday, anchored Mon 30 Nov -> Mon 14 Dec
    expect(next({ freq: 'weekly', interval: 2, days: [1] }, '2026-11-30T09:00', '2026-11-30T09:00')).toBe(ist('2026-12-14T09:00'));
    // 2-weekly Mon+Thu: Thu of the same week still counts, the next week does not
    expect(next({ freq: 'weekly', interval: 2, days: [1, 4] }, '2026-11-30T09:00', '2026-11-30T09:00')).toBe(ist('2026-12-03T09:00'));
    expect(next({ freq: 'weekly', interval: 2, days: [1, 4] }, '2026-12-03T09:00', '2026-12-03T09:00')).toBe(ist('2026-12-14T09:00'));
  });

  it('monthly on the same date (short months use their last day); yearly', () => {
    expect(next({ freq: 'monthly', interval: 1 }, '2026-01-31T10:00', '2026-01-31T10:00')).toBe(ist('2026-02-28T10:00'));
    expect(next({ freq: 'monthly', interval: 1 }, '2026-01-31T10:00', '2026-03-01T00:00')).toBe(ist('2026-03-31T10:00'));
    expect(next({ freq: 'monthly', interval: 1 }, '2026-11-05T09:00', '2026-11-05T09:00')).toBe(ist('2026-12-05T09:00'));
    expect(next({ freq: 'monthly', interval: 3 }, '2026-11-05T09:00', '2026-11-05T09:00')).toBe(ist('2027-02-05T09:00'));
    expect(next({ freq: 'yearly', interval: 1 }, '2028-02-29T09:00', '2028-02-29T09:00')).toBe(ist('2029-02-28T09:00'));
  });

  it('until ends the repeat (inclusive IST date)', () => {
    const r = { freq: 'daily' as const, interval: 1, until: '2026-11-28' };
    expect(next(r, '2026-11-27T23:30', '2026-11-27T23:30')).toBe(ist('2026-11-28T23:30'));
    expect(next(r, '2026-11-28T23:30', '2026-11-28T23:30')).toBeNull();
  });

  it('validates rules and labels them', () => {
    expect(repeatSchema.safeParse({ freq: 'weekly', interval: 1 }).success).toBe(false);
    expect(repeatSchema.safeParse({ freq: 'hourly', interval: 30 }).success).toBe(false);
    expect(repeatSchema.parse({ freq: 'weekly', interval: 1, days: [5, 1, 1, 3] })).toEqual({ freq: 'weekly', interval: 1, days: [1, 3, 5] });
    expect(repeatLabel({ freq: 'weekly', interval: 1, days: [1, 2, 3, 4, 5] })).toBe('Weekdays');
    expect(repeatLabel({ freq: 'hourly', interval: 6 })).toBe('Every 6 hours');
    expect(repeatLabel({ freq: 'daily', interval: 1, until: '2026-12-31' })).toBe('Every day until 31 Dec 2026');
    expect(repeatLabel({ freq: 'weekly', interval: 1, days: [1] })).toBe('Every Mon');
  });

  it('the app (public/nudge/repeat.js) computes exactly the same dates and labels', () => {
    const rules: RepeatRule[] = [
      { freq: 'hourly', interval: 1 }, { freq: 'hourly', interval: 6 }, { freq: 'daily', interval: 1 }, { freq: 'daily', interval: 4 },
      { freq: 'weekly', interval: 1, days: [1, 2, 3, 4, 5] }, { freq: 'weekly', interval: 2, days: [0, 3] }, { freq: 'weekly', interval: 3, days: [6] },
      { freq: 'monthly', interval: 1 }, { freq: 'monthly', interval: 5 }, { freq: 'yearly', interval: 1 }, { freq: 'daily', interval: 1, until: '2027-01-10' },
    ];
    let seed = 7;
    const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
    for (const r of rules) {
      expect(client.repeatLabel(r)).toBe(repeatLabel(r));
      for (let i = 0; i < 60; i++) {
        const due = new Date(Date.UTC(2026, 0, 1) + Math.floor(rnd() * 400 * 86_400_000 / 60_000) * 60_000).toISOString();
        const after = Date.parse(due) + Math.floor(rnd() * 90 * 86_400_000);
        expect(client.nextOccurrence(r, due, after)).toBe(nextOccurrence(r, due, after));
      }
    }
  });
});

describe('repeating tasks: done, undo and missed occurrences', () => {
  async function setup() {
    const t = await setupNudge({ env: { GOOGLE_OAUTH_CLIENT_ID: undefined } });
    const sup = await t.loginSuper();
    const cur = (await t.request('GET', '/api/task-settings', { cookie: sup })).json;
    await t.request('PUT', '/api/task-settings', { cookie: sup, body: { ...cur, defaultGroupId: '120363000000000001@g.us', mergeAheadMinutes: 0 } });
    const ann = t.person('ann@example.com', 'member', { whatsapp: '919811111111' });
    const annC = await t.loginWithCode('ann@example.com');
    // T0 = Mon 16 Nov 2026 08:30 IST; daily standup at 09:00 IST
    const id = uuid();
    const created = await t.request('PUT', `/api/app/tasks/${id}`, { cookie: annC, body: {
      title: 'Standup', dueAt: ist('2026-11-16T09:00'), repeat: { freq: 'weekly', interval: 1, days: [1, 2, 3, 4, 5] },
      checklist: [{ id: 'a', text: 'Notes', done: true }],
    } });
    expect(created.status).toBe(201);
    return { t, ann, annC, id, created: created.json };
  }
  const pull = async (t: Awaited<ReturnType<typeof setupNudge>>, c: string) => (await t.request('GET', '/api/app/tasks', { cookie: c })).json.tasks as any[];

  it('a repeat needs a due time', async () => {
    const { t, annC } = await setup();
    const r = await t.request('PUT', `/api/app/tasks/${uuid()}`, { cookie: annC, body: { title: 'x', repeat: { freq: 'daily', interval: 1 } } });
    expect(r.status).toBe(400);
    expect(r.json.fields.repeat).toMatch(/due time/);
  });

  it('done keeps a done copy and moves the task to the next weekday, checklist unticked; idempotent with copyId', async () => {
    const { t, annC, id, created } = await setup();
    expect(created.repeat).toEqual({ freq: 'weekly', interval: 1, days: [1, 2, 3, 4, 5] });
    const copyId = uuid();
    const r = await t.request('POST', `/api/app/tasks/${id}/done`, { cookie: annC, body: { copyId, occurrence: created.dueAt } });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ status: 'todo', dueAt: ist('2026-11-17T09:00'), checklist: [{ id: 'a', text: 'Notes', done: false }] });
    const again = await t.request('POST', `/api/app/tasks/${id}/done`, { cookie: annC, body: { copyId, occurrence: created.dueAt } });
    expect(again.json.dueAt).toBe(ist('2026-11-17T09:00')); // not moved twice
    const tasks = await pull(t, annC);
    const copy = tasks.find((x) => x.id === copyId);
    expect(copy).toMatchObject({ title: 'Standup', status: 'done', dueAt: ist('2026-11-16T09:00'), repeat: null, repeatOf: id, checklist: [{ id: 'a', text: 'Notes', done: true }] });
    expect(tasks).toHaveLength(2);
    // undo: the copy goes, the task is back on Monday
    const u = await t.request('POST', `/api/app/tasks/${id}/undo-done`, { cookie: annC, body: { copyId } });
    expect(u.json).toMatchObject({ status: 'todo', dueAt: ist('2026-11-16T09:00'), checklist: [{ id: 'a', done: true }] });
    expect((await pull(t, annC)).map((x) => x.id)).toEqual([id]);
  });

  it('done without copyId (other clients, the AI connector, PUT status done) works the same', async () => {
    const { t, annC, id, created } = await setup();
    const r = await t.request('PUT', `/api/app/tasks/${id}`, { cookie: annC, body: { title: 'Standup', status: 'done', baseVersion: created.version } });
    expect(r.json).toMatchObject({ status: 'todo', dueAt: ist('2026-11-17T09:00') });
    const r2 = await t.request('POST', `/api/app/tasks/${id}/done`, { cookie: annC, body: {} });
    expect(r2.json.dueAt).toBe(ist('2026-11-18T09:00'));
    expect((await pull(t, annC)).filter((x) => x.status === 'done')).toHaveLength(2);
  });

  it('a missed occurrence is skipped when the next nudge time comes, then nudged fresh', async () => {
    const { t, id } = await setup();
    const sent: string[] = [];
    const whatsapp = { async sendGroupMessage(_c: string, text: string) { sent.push(text); }, async sendDirectMessage() {} };
    const at = (s: string) => new Date(ist(s));
    await runTaskNudges(t.db, { whatsapp, warned: new Map() }, at('2026-11-16T08:50')); // lead 10: Monday's nudge
    expect(sent).toHaveLength(1);
    // not done; Tuesday 08:49 still Monday's (overdue)
    await runTaskNudges(t.db, { whatsapp, warned: new Map() }, at('2026-11-17T08:49'));
    expect((t.db.prepare(`SELECT due_at FROM tasks WHERE id = ?`).get(id) as { due_at: string }).due_at).toBe(ist('2026-11-16T09:00'));
    const before = sent.length;
    // Tuesday 08:50: moved to Tuesday 09:00 and nudged as a fresh reminder
    await runTaskNudges(t.db, { whatsapp, warned: new Map() }, at('2026-11-17T08:50'));
    const row = t.db.prepare(`SELECT due_at, status FROM tasks WHERE id = ?`).get(id) as { due_at: string; status: string };
    expect(row).toEqual({ due_at: ist('2026-11-17T09:00'), status: 'todo' });
    expect(sent.length).toBe(before + 1);
    expect(sent.at(-1)).toContain('Standup');
    const act = t.db.prepare(`SELECT action, details FROM task_activity WHERE task_id = ? AND action = 'repeat_skip'`).get(id) as { details: string };
    expect(JSON.parse(act.details)).toMatchObject({ missed: ist('2026-11-16T09:00'), next: ist('2026-11-17T09:00') });
    // Friday -> skip lands on Monday after the weekend
    t.db.prepare(`UPDATE tasks SET due_at = ? WHERE id = ?`).run(ist('2026-11-20T09:00'), id);
    await runTaskNudges(t.db, { whatsapp, warned: new Map() }, at('2026-11-23T08:55'));
    expect((t.db.prepare(`SELECT due_at FROM tasks WHERE id = ?`).get(id) as { due_at: string }).due_at).toBe(ist('2026-11-23T09:00'));
    void T0;
  });

  it('a late done for an occurrence that was already skipped only records the copy', async () => {
    const { t, annC, id } = await setup();
    t.db.prepare(`UPDATE tasks SET due_at = ? WHERE id = ?`).run(ist('2026-11-17T09:00'), id); // skipped to Tuesday
    const copyId = uuid();
    const r = await t.request('POST', `/api/app/tasks/${id}/done`, { cookie: annC, body: { copyId, occurrence: ist('2026-11-16T09:00') } });
    expect(r.json.dueAt).toBe(ist('2026-11-17T09:00'));
    expect((await pull(t, annC)).find((x) => x.id === copyId)).toMatchObject({ status: 'done', dueAt: ist('2026-11-16T09:00') });
  });

  it('when the repeat has ended, done is an ordinary done', async () => {
    const { t, annC } = await setup();
    const id = uuid();
    const c = await t.request('PUT', `/api/app/tasks/${id}`, { cookie: annC, body: { title: 'Last', dueAt: ist('2026-11-16T09:00'), repeat: { freq: 'daily', interval: 1, until: '2026-11-16' } } });
    expect(c.status).toBe(201);
    const r = await t.request('POST', `/api/app/tasks/${id}/done`, { cookie: annC, body: {} });
    expect(r.json.status).toBe('done');
  });
});
