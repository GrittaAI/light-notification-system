// Nudge PWA (Material 3). Vanilla JS, no build. All user/API text is inserted with textContent or text nodes (never HTML strings).
// Icons are Lucide symbols from icons.svg (ISC licence). Every time shown is Asia/Kolkata (see sync-core.js).
// Layout: compact (< 840px) top app bar + FAB; expanded (>= 840px) navigation drawer; large (>= 1200px) list + detail pane.
import * as idb from './idb.js';
import { renderAdminPage, renderNudgeSettingsPage } from './admin.js';
import { hasDevanagari, parseVoiceTask } from './voice-parse.js';
import { DAY_NAMES, nextOccurrence, presetRules, repeatLabel, sameRule } from './repeat.js';
import {
  applyActionLocal, applyPushed, calendarMonth, checklistProgress, DAY_MS, dayKey, dayKeyStart, fmtDayKey, shiftMonth, tasksOnDay, diffOutbox, dueChip, enqueue, mergeOutbox, newOwnerIds, fmtDateTime, fmtRelative, fmtTime, groupTasks,
  isoToIstInput, isSnoozed, istAt, istInputToIso, istParts, mergePull, newTask, pendingTaskIds, pruneInvisible, pushOutbox, putBody,
  reconcileOutbox, toastReplaces, MAX_CHECKLIST, pendingPhoto, pendingUpdates,
} from './sync-core.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const $app = document.getElementById('app');
// ---------- loading veil ----------
const $splash = document.getElementById('splash');
const splashStart = performance.now();
let splashGone = false;
const splashProgress = (pct) => { if ($splash && !splashGone) $splash.style.setProperty('--p', `${pct}%`); };
/** Lifts the veil once the first screen is drawn; shown at least ~0.7 s so it never just flickers. */
function hideSplash() {
  if (!$splash || splashGone) return;
  splashProgress(100);
  splashGone = true;
  const wait = Math.max(0, 700 - (performance.now() - splashStart)) + 200;
  setTimeout(() => { $splash.classList.add('done'); setTimeout(() => $splash.remove(), 900); }, wait);
}
setTimeout(hideSplash, 10_000); // never trap anyone behind it
const $toasts = document.getElementById('toasts');
const $alerts = document.getElementById('alerts');
const $sheetRoot = document.getElementById('sheet-root');
const mqExpanded = window.matchMedia('(min-width: 840px)');
/** Browser speech recognition (Chrome, Edge, Safari); absent in Firefox, where the mic buttons are hidden. */
const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
const voiceSupported = !!SpeechRec;
const mqLarge = window.matchMedia('(min-width: 1200px)');

// ---------- DOM helpers ----------
function h(tag, attrs, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (k === 'checked' || k === 'disabled' || k === 'selected') node[k] = !!v;
    else node.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat()) {
    if (c === undefined || c === null || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}
const clear = (node) => { while (node.firstChild) node.removeChild(node.firstChild); return node; };
/** Replaces node's children; flattens arrays and skips null/false (native append would print them). */
const fill = (node, ...kids) => { clear(node).append(...kids.flat(Infinity).filter((k) => k !== null && k !== undefined && k !== false)); return node; };

/**
 * Icons point into the sprite. Once the sprite is inlined in the page (loadIconSprite), a new icon renders at once;
 * an external '/icons.svg#x' reference would blank out on every re-render while the file is resolved.
 */
let iconBase = '/icons.svg';
async function loadIconSprite() {
  try {
    const text = await (await fetch('/icons.svg')).text(); // from the service worker cache when installed
    const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
    if (doc.querySelector('parsererror') || doc.documentElement.nodeName !== 'svg') return;
    const sprite = document.importNode(doc.documentElement, true);
    sprite.setAttribute('class', 'icon-sprite');
    sprite.setAttribute('aria-hidden', 'true');
    document.body.prepend(sprite);
    iconBase = '';
  } catch { /* keep the external reference */ }
}
function icon(name, cls) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'icon' + (cls ? ' ' + cls : ''));
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', iconBase + '#' + name);
  svg.append(use);
  return svg;
}
const initials = (name) => (String(name).trim().split(/\s+/).map((w) => w[0]).slice(0, 2).join('') || '?').toUpperCase();
/** A person's avatar: their photo when they have one (cached; the URL changes when it changes), otherwise initials. */
function avatar(p, cls) {
  const el = h('span', { class: 'avatar' + (cls ? ' ' + cls : '') }, initials((p && p.name) || '?'));
  if (p && p.id && p.avatarAt) {
    const img = h('img', { class: 'avatar-img', alt: '', decoding: 'async', src: `/api/app/avatars/${p.id}?v=${encodeURIComponent(p.avatarAt)}` });
    img.addEventListener('error', () => img.remove()); // offline and not cached yet: the initials stay
    el.append(img);
  }
  return el;
}
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const nowMs = () => Date.now();
const nowIso = () => new Date().toISOString();
/** 30 minutes from now, rounded up to the next 5 minutes (the default time when "today" is picked). */
const soonIso = () => new Date(Math.ceil((Date.now() + 30 * 60_000) / 300_000) * 300_000).toISOString();
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* storage unavailable */ } },
  remove(k) { try { localStorage.removeItem(k); } catch { /* storage unavailable */ } },
};
/** A Material list item. `opts.onclick` makes it a button; `opts.href` a link. */
function listItem({ lead, head, sub, trail, onclick, href, cls, disabled, label, attrs }) {
  const tag = onclick ? 'button' : href ? 'a' : 'div';
  return h(tag, {
    class: 'list-item' + (sub ? ' two' : '') + (onclick || href ? ' clickable' : '') + (cls ? ' ' + cls : ''),
    ...(onclick && { type: 'button', onclick, disabled }), ...(href && { href }), ...(label && { 'aria-label': label }), ...(attrs || {}),
  },
  lead && h('span', { class: 'li-lead' }, lead),
  h('span', { class: 'li-body' }, h('span', { class: 'li-head' }, head), sub && h('span', { class: 'li-sub' }, sub)),
  trail && h('span', { class: 'li-trail' }, trail));
}
/** Grows a textarea with its content without inline styles (rows only). */
function autoRows(el, max = 8) {
  el.rows = 1;
  while (el.scrollHeight > el.clientHeight + 2 && el.rows < max) el.rows += 1;
}

// ---------- toasts ----------
/**
 * Toasts: a new passive toast replaces the previous passive one; toasts with an action (Undo, the update prompt) are never
 * removed by a passive toast (see toastReplaces). Errors use the role=alert region, the rest the polite one.
 */
function toast(text, opts = {}) {
  const kind = opts.action ? (opts.timeout === 0 ? 'sticky' : 'undo') : 'passive';
  for (const box of [$toasts, $alerts]) {
    for (const old of [...box.children]) if (toastReplaces(kind, old.dataset.kind)) { clearTimeout(Number(old.dataset.timer)); old.remove(); }
  }
  const box = opts.kind === 'error' ? $alerts : $toasts;
  const el = h('div', { class: 'toast' + (opts.kind === 'error' ? ' error' : ''), 'data-kind': kind }, h('span', {}, text));
  const remove = () => { clearTimeout(Number(el.dataset.timer)); el.remove(); };
  if (opts.action) {
    el.append(h('button', { type: 'button', onclick: () => { remove(); opts.action.fn(); } }, opts.action.label));
  }
  box.append(el);
  if (opts.timeout !== 0) el.dataset.timer = String(setTimeout(remove, opts.timeout || (opts.kind === 'error' ? 7000 : 4000)));
  return remove;
}

// ---------- API ----------
async function rawFetch(method, path, body) {
  const res = await fetch(path, {
    method, credentials: 'same-origin', signal: AbortSignal.timeout(20_000),
    headers: body !== undefined || method !== 'GET' ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : method !== 'GET' ? '{}' : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch { /* no body */ }
  return { status: res.status, body: json };
}
/** Throws {status, message} for non-2xx, {network: true} when the network failed. */
async function api(method, path, body) {
  let r;
  try { r = await rawFetch(method, path, body); } catch { S.online = false; renderStatus(); throw Object.assign(new Error('You are offline'), { network: true }); }
  S.online = true;
  if (r.status >= 200 && r.status < 300) return r.body;
  throw Object.assign(new Error((r.body && r.body.error) || `Request failed (${r.status})`), { status: r.status, body: r.body });
}

// ---------- state ----------
const S = {
  me: null, tasks: new Map(), owners: [], outbox: [], meta: {}, ownerId: null,
  online: navigator.onLine, syncing: false, syncAgain: false, loaded: false, forceFull: false, storageOk: true,
  showDone: false, active: true, epoch: 0, wiping: false, updates: new Map(), // taskId -> its updates (newest first)
  homeView: store.get('nudge.view') === 'calendar' ? 'calendar' : 'list', cal: null, // 'list' | 'calendar'; cal = { year, month, sel: 'YYYY-MM-DD' } (IST)
};
let writeChain = Promise.resolve();
function persist(changes) {
  if (!S.storageOk || S.wiping || !S.active) return writeChain;
  writeChain = writeChain.then(() => idb.write(changes)).catch(() => { S.storageOk = false; });
  return writeChain;
}
/** Sets the outbox and returns the per-entry storage change for it (put by seq, delete by seq; never clear-and-replace). */
function setOutbox(next) {
  const diff = diffOutbox(S.outbox, next);
  S.outbox = next;
  return { outbox: diff };
}

const ownerOf = (id) => S.owners.find((o) => o.id === id);
const canEditOwner = (id) => { const o = ownerOf(id); return !!o && o.level === 'edit'; };
/** A shared task: people on it may work on it even without access to the owner's list. Deleting stays with the owner's list. */
const onTask = (t) => myOwnerId() !== null && (t.assignees || []).includes(myOwnerId());
const canEditTask = (t) => canEditOwner(t.ownerPersonId) || onTask(t);
const canDeleteTask = (t) => canEditOwner(t.ownerPersonId);
const inList = (t, ownerId) => t.ownerPersonId === ownerId || (t.assignees || []).includes(ownerId);
/** Someone by id, from the lists or the team (names and pictures for shared tasks). */
const personLite = (id) => ownerOf(id) || (S.meta.team || []).find((p) => p.id === id) || { id, name: 'Someone', avatarAt: null };
const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || 'Someone';
const myOwnerId = () => (S.me && S.me.personId !== null ? S.me.personId : null);
const meAvatar = (cls) => avatar({ id: myOwnerId(), name: S.me.name || S.me.email, avatarAt: (ownerOf(myOwnerId()) || {}).avatarAt }, cls);
const pendingFor = (taskId) => S.outbox.some((e) => e.taskId === taskId);
const isAdmin = () => !!S.me && (S.me.role === 'admin' || S.me.role === 'superadmin');
/** Only the owner of the list (or the superadmin) makes a task private or public; the server checks this too. */
const canSetPrivate = (ownerId) => !!S.me && (S.me.role === 'superadmin' || ownerId === myOwnerId());
const openCount = (ownerId) => [...S.tasks.values()].filter((t) => inList(t, ownerId) && !t.deleted && t.status !== 'done').length;
const listTitle = () => {
  const o = ownerOf(S.ownerId);
  if (!o) return 'Tasks';
  return o.id === myOwnerId() ? 'My tasks' : `${o.name}’s tasks`;
};

function chooseOwner() {
  const saved = Number(store.get('nudge.owner'));
  const mine = myOwnerId();
  if (S.owners.some((o) => o.id === saved)) S.ownerId = saved;
  else if (S.owners.some((o) => o.id === mine)) S.ownerId = mine;
  else S.ownerId = S.owners.length ? S.owners[0].id : null;
}
function selectOwner(id) {
  S.ownerId = id;
  store.set('nudge.owner', String(id));
  if (route().name !== 'home') location.hash = '#/';
  else { view.route = null; renderAll(false); }
}

// ---------- local writes (instant, then outbox) ----------
function mutate(task, op, opts = {}) {
  if (!S.active) return;
  S.tasks.set(task.id, task);
  persist({ tasks: { put: [task] }, ...setOutbox(enqueue(S.outbox, { taskId: task.id, ...op })) });
  afterLocalWrite(task.id, opts);
}
let listTimer = null;
/** `list`: 'now' (default), 'soon' (typing a title: once the typing pauses) or 'none' (notes: not shown in the list). */
function afterLocalWrite(taskId, { list = 'now' } = {}) {
  renderStatus();
  clearTimeout(listTimer);
  if (list === 'now') { renderHomeList(); renderDrawerCounts(); }
  else if (list === 'soon') listTimer = setTimeout(() => { renderHomeList(); renderDrawerCounts(); }, 400);
  updateTaskPageState(taskId);
  scheduleSync();
}
function createTask({ title, dueAt, priority, notes, assignees, isPrivate, repeat, notifyTarget, notifyGroupId, assignTo }) {
  if (!S.active) return undefined;
  // assigned to a teammate: it goes into their list (they own it) and the creator stays on it, in the loop
  const owner = assignTo || S.ownerId;
  if (assignTo && myOwnerId() !== null) assignees = [...new Set([...(assignees || []), myOwnerId()])].filter((p) => p !== assignTo);
  const assigned = !!assignTo && assignTo !== S.ownerId;
  if (assigned) isPrivate = false;
  const t0 = newTask({ id: crypto.randomUUID(), ownerPersonId: owner, title, dueAt, priority, notes, assignees, isPrivate: isPrivate && canSetPrivate(owner), repeat: repeat || null, notifyTarget: notifyTarget || null, notifyGroupId: notifyGroupId || null, createdBy: S.me.email }, nowIso());
  const t = assigned ? { ...t0, assignedBy: S.me.email, assignedByName: S.me.name || S.me.email, assignedAt: nowIso() } : t0;
  mutate(t, { kind: 'put', body: putBody(t), baseVersion: null, isCreate: true });
  return t;
}
function editTask(id, patch) {
  if (!S.active) return;
  const t = S.tasks.get(id);
  if (!t || !canEditTask(t)) return;
  const nt = { ...t, ...patch, updatedAt: nowIso() };
  const keys = Object.keys(patch);
  const list = keys.every((k) => k === 'notes') ? 'none' : keys.every((k) => k === 'notes' || k === 'title') ? 'soon' : 'now';
  mutate(nt, { kind: 'put', body: putBody(nt), baseVersion: t.version || null, isCreate: t.version === 0 }, { list });
}
function actOn(id, action, minutes) {
  if (!S.active) return;
  const t = S.tasks.get(id);
  if (!t || !canEditTask(t)) return;
  mutate(applyActionLocal(t, action, nowIso(), minutes), { kind: 'action', action, ...(minutes !== undefined && { minutes }) });
}
function deleteTask(id) {
  if (!S.active) return;
  const t = S.tasks.get(id);
  if (!t || !canDeleteTask(t)) return;
  S.tasks.delete(id);
  persist({ tasks: { remove: [id] }, ...setOutbox(enqueue(S.outbox, { taskId: id, kind: 'delete' })) });
  renderStatus();
  renderHomeList();
  renderDrawerCounts();
  scheduleSync();
}
// ---------- task updates (posts with author and time, replies) ----------
let lastTab = { id: null, tab: null }; // the tab last shown on the task page (kept while you stay on that task)
let tabSwipeInstalled = false;
// No browser menus on right-click or long-press (it is an app, not a web page), except in text fields: copy and paste work there.
document.addEventListener('contextmenu', (ev) => {
  const el = ev.target instanceof Element ? ev.target : null;
  if (!(el && el.closest('input, textarea, [contenteditable="true"]'))) ev.preventDefault();
});
document.addEventListener('dragstart', (ev) => { if (ev.target instanceof HTMLImageElement || ev.target instanceof HTMLAnchorElement) ev.preventDefault(); });
/** One listener for the whole screen (a short tab leaves empty space below it): swipes go to the open task page. */
function installTabSwipe() {
  if (tabSwipeInstalled) return;
  tabSwipeInstalled = true;
  // only touches that start on the task page (on a wide screen the list beside it keeps its own row swipes)
  document.addEventListener('touchstart', (ev) => {
    if (!taskPage || !taskPage.tabSwipe || !document.contains(taskPage.mount) || !(ev.target instanceof Node)) return;
    // phone: the task page is the whole screen (also the empty space below a short tab); wide screen: only the task side
    if (layout() === 'large' && !taskPage.mount.contains(ev.target)) return;
    taskPage.tabSwipe.start(ev);
  }, { passive: true });
  document.addEventListener('touchmove', (ev) => { if (taskPage && taskPage.tabSwipe) taskPage.tabSwipe.move(ev); }, { passive: true });
  document.addEventListener('touchend', (ev) => { if (taskPage && taskPage.tabSwipe) taskPage.tabSwipe.end(ev); }, { passive: true });
  document.addEventListener('touchcancel', (ev) => { if (taskPage && taskPage.tabSwipe) taskPage.tabSwipe.end(ev); }, { passive: true });
}
const updCount = (list) => (list || []).reduce((n, u) => n + 1 + (u.replies || []).length, 0);
const postedAt = (iso) => { const ms = Date.parse(iso); const now = nowMs(); return `${fmtRelative(ms, now)} · ${fmtDateTime(ms, now)}`; };
function enqueueOnly(op) {
  if (!S.active) return;
  persist({ ...setOutbox(enqueue(S.outbox, op)) });
  renderStatus();
  scheduleSync();
}
async function cachedUpdates(id) {
  if (S.updates.has(id)) return;
  try { const c = await idb.getMeta('upd:' + id); if (c && !S.updates.has(id)) S.updates.set(id, c); } catch { /* no storage */ }
}
async function loadUpdates(id) {
  await cachedUpdates(id);
  drawFeed(id);
  if (!S.online) return;
  try {
    const list = await api('GET', `/api/app/tasks/${encodeURIComponent(id)}/updates`);
    S.updates.set(id, list);
    persist({ meta: { ['upd:' + id]: list } });
    drawFeed(id);
  } catch { /* offline: the cached feed stays */ }
}
let updRefreshAt = 0;
function refreshUpdatesIfChanged(id) {
  const t = S.tasks.get(id);
  if (!t || !t.updates || !S.online || Date.now() - updRefreshAt < 3000) return;
  if (updCount(S.updates.get(id)) !== t.updates.count) { updRefreshAt = Date.now(); loadUpdates(id); }
}
/** The person opened the Updates tab: nothing there is "new" any more. */
function markUpdatesSeen(id) {
  const t = S.tasks.get(id);
  if (t && t.updates && t.updates.unseen) {
    const nt = { ...t, updates: { ...t.updates, unseen: 0 } };
    S.tasks.set(id, nt);
    persist({ tasks: { put: [nt] } });
    renderHomeList();
  }
  if (S.online) api('POST', `/api/app/tasks/${encodeURIComponent(id)}/updates-seen`, {}).catch(() => {});
}
/** Posts an update (or a reply), offline-first; photos follow it in the queue. */
function postUpdate(taskId, text, parentId, photos = [], mentions = []) {
  const updateId = crypto.randomUUID();
  enqueueOnly({ taskId, kind: 'update-put', updateId, body: text, parentId: parentId || null, mentions });
  for (const p of photos) enqueueOnly({ taskId, kind: 'image-put', imageId: p.id, data: p.data, width: p.width, height: p.height, updateId });
  drawFeed(taskId);
}
/** The feed: posts waiting to be sent first, then the server's (newest first), each with its replies. */
function feedItems(taskId) {
  const me = S.me || {};
  const mine = { authorName: me.name || 'You', author: me.email, authorPersonId: myOwnerId() };
  const server = (S.updates.get(taskId) || []).map((u) => ({ ...u, replies: [...(u.replies || [])] }));
  const queued = pendingUpdates(S.outbox, taskId);
  const photosOf = (updateId) => S.outbox.filter((e) => e.kind === 'image-put' && e.updateId === updateId).map((e) => ({ id: e.imageId, data: e.data }));
  const edits = new Map(queued.map((e) => [e.updateId, e]));
  const deleted = new Set(S.outbox.filter((e) => e.taskId === taskId && e.kind === 'update-delete').map((e) => e.updateId));
  const known = new Set(server.flatMap((u) => [u.id, ...u.replies.map((r) => r.id)]));
  const apply = (u) => (edits.has(u.id) ? { ...u, body: edits.get(u.id).body, pending: true } : u);
  let list = server.filter((u) => !deleted.has(u.id)).map((u) => ({ ...apply(u), replies: u.replies.filter((r) => !deleted.has(r.id)).map(apply) }));
  const fresh = queued.filter((e) => !known.has(e.updateId)).map((e) => ({ id: e.updateId, parentId: e.parentId, body: e.body, mentions: e.mentions || [], ...mine, createdAt: null, pending: true, images: [], localPhotos: photosOf(e.updateId), replies: [] }));
  for (const r of fresh.filter((x) => x.parentId)) { const p = list.find((u) => u.id === r.parentId); if (p) p.replies.push(r); }
  list = [...fresh.filter((x) => !x.parentId).reverse(), ...list];
  return list;
}
function updatePhotos(taskId, u) {
  const imgs = [...(u.localPhotos || []).map((p) => ({ id: p.id, src: p.data })), ...(u.images || []).map((i) => ({ id: i.id, src: photoSrc(taskId, i) }))];
  if (!imgs.length) return null;
  const srcOf = (i) => i.src;
  return h('div', { class: 'photo-strip upd-photos' }, imgs.map((img, i) => h('button', { type: 'button', class: 'photo-thumb', 'aria-label': `Photo ${i + 1} of ${imgs.length}`,
    onclick: () => photoViewer(imgs, i, srcOf, null) }, h('img', { src: img.src, alt: '', loading: 'lazy' }))));
}
/**
 * @mentions for a text box: typing "@" (and a few letters) shows team members to pick; a pick inserts "@Full Name ".
 * On a private task only people already on it are offered. `tagged()` = the picked people still named in the text.
 */
function withMentions(box, taskId) {
  const picked = new Map(); // person id -> name
  const list = h('div', { class: 'mention-list', role: 'listbox', 'aria-label': 'Tag someone', hidden: true });
  const wrap = h('div', { class: 'mention-wrap' });
  const query = () => {
    const before = box.value.slice(0, box.selectionStart || 0);
    const m = /(^|\s)@([^\s@]{0,20})$/.exec(before);
    return m ? { q: m[2].toLowerCase(), at: before.length - m[2].length - 1 } : null;
  };
  const people = () => {
    const t = S.tasks.get(taskId);
    const team = (S.meta.team || []).filter((p) => p.id !== myOwnerId());
    if (t && t.private) { const on = new Set([t.ownerPersonId, ...(t.assignees || [])]); return team.filter((p) => on.has(p.id)); }
    return team;
  };
  const close = () => { list.hidden = true; };
  const draw = () => {
    const q = query();
    if (!q) return close();
    const hits = people().filter((p) => p.name.toLowerCase().split(/\s+/).some((w) => w.startsWith(q.q)) || p.name.toLowerCase().startsWith(q.q)).slice(0, 6);
    if (!hits.length) return close();
    fill(list, hits.map((p) => h('button', { type: 'button', role: 'option', class: 'mention-opt', onmousedown: (ev) => ev.preventDefault(),
      onclick: () => {
        const cur = query() || q;
        const text = `@${p.name} `;
        box.value = box.value.slice(0, cur.at) + text + box.value.slice(box.selectionStart || cur.at);
        const caret = cur.at + text.length;
        box.setSelectionRange(caret, caret);
        picked.set(p.id, p.name);
        close();
        box.focus();
        box.dispatchEvent(new Event('input', { bubbles: true }));
      } }, avatar(p, 'xs'), h('span', {}, p.name))));
    list.hidden = false;
  };
  box.addEventListener('input', draw);
  box.addEventListener('click', draw);
  box.addEventListener('blur', () => setTimeout(close, 150));
  box.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') close(); });
  return {
    wrap: (...kids) => fill(wrap, ...kids, list),
    tagged: () => [...picked].filter(([, name]) => box.value.includes(`@${name}`)).map(([id]) => id),
    reset: () => { picked.clear(); close(); },
  };
}
/** The update text with the tagged people's "@Name" highlighted. */
function updateBody(u) {
  const names = (u.mentions || []).map((id) => personLite(id).name).filter((n) => n && n !== 'Someone').sort((a, b) => b.length - a.length);
  if (!names.length) return u.body;
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(@(?:${names.map(esc).join('|')}))`, 'g');
  return u.body.split(re).map((part, i) => (i % 2 ? h('span', { class: 'mention' }, part) : part));
}
/** "via Ravi's Claude · asked by Ravi": made through an AI connection (the requester is what the AI reported, not checked). */
function sourceText(via, requestedBy) {
  return [via && `via ${via}`, requestedBy && `asked by ${requestedBy} (per the AI)`].filter(Boolean).join(' · ');
}
function sourceTag(via, requestedBy) {
  return h('span', { class: 'src-tag', title: requestedBy ? 'Who asked is what the AI reported; it is not checked' : 'Made through a connected AI app' },
    icon('sparkles', 'xs'), sourceText(via, requestedBy));
}
const canChangeUpdate = (u) => !!S.me && (u.author === S.me.email || S.me.role === 'superadmin');
function updateCard(taskId, u, isReply) {
  const card = h(isReply ? 'div' : 'article', { class: isReply ? 'upd-reply' : 'upd-card', 'data-id': u.id });
  const person = u.authorPersonId ? personLite(u.authorPersonId) : { id: 0, name: u.authorName, avatarAt: null };
  const name = u.author && S.me && u.author === S.me.email ? 'You' : u.authorName;
  const body = h('p', { class: 'upd-text' }, updateBody(u));
  const edit = () => {
    const box = h('textarea', { class: 'textarea', rows: '3', maxlength: '5000', 'aria-label': 'Edit update' });
    box.value = u.body;
    const men = withMentions(box, taskId);
    body.replaceWith(h('div', { class: 'stack upd-edit' }, men.wrap(box), h('div', { class: 'row' }, h('span', { class: 'spacer' }),
      h('button', { type: 'button', class: 'btn text', onclick: () => drawFeed(taskId) }, 'Cancel'),
      h('button', { type: 'button', class: 'btn', onclick: () => {
        const v = box.value.trim();
        if (v && v !== u.body) enqueueOnly({ taskId, kind: 'update-put', updateId: u.id, body: v, mentions: [...new Set([...(u.mentions || []), ...men.tagged()])] });
        drawFeed(taskId);
      } }, 'Save'))));
    autoRows(box, 12);
    box.focus();
  };
  const del = () => {
    const content = h('div', {});
    const close = openSheet(content, { label: 'Delete update' });
    content.append(...sheetHead('Delete this update?', isReply ? 'The reply is removed for everyone.' : 'The update and its replies are removed for everyone.'),
      h('div', { class: 'sheet-actions' }, h('button', { type: 'button', class: 'btn text', onclick: close }, 'Cancel'),
        h('button', { type: 'button', class: 'btn danger', id: 'upd-delete-yes', onclick: () => { close(); enqueueOnly({ taskId, kind: 'update-delete', updateId: u.id }); drawFeed(taskId); toast('Update deleted'); } }, 'Delete')));
  };
  const replyBox = h('div', { class: 'upd-reply-box', hidden: true });
  const openReply = () => {
    const box = h('textarea', { class: 'textarea', rows: '2', maxlength: '5000', placeholder: 'Write a reply… (type @ to tag someone)', 'aria-label': 'Reply' });
    const men = withMentions(box, taskId);
    const send = h('button', { type: 'button', class: 'btn', disabled: true, onclick: () => { const v = box.value.trim(); if (!v) return; postUpdate(taskId, v, u.id, [], men.tagged()); } }, 'Reply');
    box.addEventListener('input', () => { send.disabled = !box.value.trim(); autoRows(box, 8); });
    fill(replyBox, men.wrap(box), h('div', { class: 'row' }, h('span', { class: 'spacer' }), h('button', { type: 'button', class: 'btn text', onclick: () => { replyBox.hidden = true; } }, 'Cancel'), send));
    replyBox.hidden = false;
    box.focus();
  };
  fill(card,
    h('header', { class: 'upd-head' }, avatar(person, isReply ? 'xs' : 'sm'),
      h('div', { class: 'upd-who' }, h('strong', {}, name), h('span', { class: 'small muted' }, u.pending ? 'Sending…' : postedAt(u.createdAt), u.editedAt && !u.pending ? ' · edited' : ''),
        (u.via || u.requestedBy) && sourceTag(u.via, u.requestedBy))),
    body,
    updatePhotos(taskId, u),
    !isReply && (u.replies || []).length > 0 && h('div', { class: 'upd-replies' }, u.replies.map((r) => updateCard(taskId, r, true))),
    h('footer', { class: 'upd-foot' },
      !isReply && !u.pending && h('button', { type: 'button', class: 'link-btn', onclick: openReply }, 'Reply'),
      canChangeUpdate(u) && !u.pending && h('button', { type: 'button', class: 'link-btn muted', onclick: edit }, 'Edit'),
      canChangeUpdate(u) && h('button', { type: 'button', class: 'link-btn muted', onclick: del }, 'Delete')),
    !isReply && replyBox);
  return card;
}
function drawFeed(taskId) {
  if (!taskPage || taskPage.id !== taskId || !taskPage.refs.feed) return;
  const { refs } = taskPage;
  const items = feedItems(taskId);
  if (refs.updCount) { const n = updCount(items); refs.updCount.textContent = n ? String(n) : ''; }
  fill(refs.feed, items.length ? items.map((u) => updateCard(taskId, u, false))
    : h('div', { class: 'empty small-empty' }, h('p', { class: 'muted' }, S.updates.has(taskId) || !S.online ? 'No updates yet. Post the first one: progress, decisions, questions.' : 'Loading updates…')));
}
/** The writing box: text, photos (up to 4), the mic, Post. */
function updateComposer(taskId) {
  const st = { photos: [] };
  const box = h('textarea', { class: 'upd-input', id: 'upd-text', rows: '2', maxlength: '5000', placeholder: 'Write an update… (type @ to tag someone)', 'aria-label': 'Write an update' });
  const men = withMentions(box, taskId);
  const postBtn = h('button', { type: 'button', class: 'btn', id: 'upd-post', disabled: true }, 'Post');
  const photosEl = h('div', {});
  const sync = () => { postBtn.disabled = !box.value.trim(); };
  const drawPhotos = () => fill(photosEl, st.photos.length ? h('div', { class: 'photo-strip upd-photos' }, st.photos.map((p, i) => h('button', { type: 'button', class: 'photo-thumb', 'aria-label': `Remove photo ${i + 1}`,
    onclick: () => { st.photos.splice(i, 1); drawPhotos(); } }, h('img', { src: p.data, alt: '' })))) : null);
  const fileIn = h('input', { type: 'file', accept: 'image/*', multiple: true, id: 'upd-photo-file', class: 'sr-only', tabindex: '-1', onchange: async (ev) => {
    const files = [...ev.target.files]; ev.target.value = '';
    for (const f of files) {
      if (st.photos.length >= 4) { toast('An update can have up to 4 photos', { kind: 'error' }); break; }
      try { st.photos.push({ id: crypto.randomUUID(), ...(await compressPhoto(f)) }); } catch (e) { toast(e.message, { kind: 'error' }); }
    }
    drawPhotos();
  } });
  box.addEventListener('input', () => { autoRows(box, 10); sync(); });
  postBtn.addEventListener('click', () => {
    const text = box.value.trim();
    if (!text) return;
    const tagged = men.tagged();
    postUpdate(taskId, text, null, st.photos, tagged);
    box.value = ''; st.photos = []; men.reset(); autoRows(box, 10); drawPhotos(); sync();
    const t = S.tasks.get(taskId);
    const added = tagged.filter((p) => t && p !== t.ownerPersonId && !(t.assignees || []).includes(p));
    if (added.length) toast(`${added.map((p) => firstName(personLite(p).name)).join(', ')} will be added to this task`);
    toast(S.online ? 'Update posted' : 'Update saved; it will post when you are online');
  });
  return h('div', { class: 'upd-composer' },
    h('div', { class: 'upd-compose-row' }, meAvatar('sm'), men.wrap(box)),
    photosEl,
    h('div', { class: 'row upd-tools' },
      h('label', { class: 'icon-btn tonal', for: 'upd-photo-file', title: 'Add photo', 'aria-label': 'Add photo' }, icon('image-plus', 'sm'), fileIn),
      voiceSupported && h('button', { type: 'button', class: 'icon-btn tonal', id: 'upd-mic', 'aria-label': 'Dictate the update', title: 'Dictate',
        onclick: () => voiceSheet({ note: { label: 'Add to the update', onText: (txt) => { box.value = box.value.trim() ? `${box.value.replace(/\s+$/, '')} ${txt}` : txt; autoRows(box, 10); sync(); } } }) }, icon('mic', 'sm')),
      h('span', { class: 'spacer' }), postBtn));
}

// ---------- task photos ----------
const MAX_PHOTOS = 10;
const PHOTO_PX = 1600;
const PHOTO_MAX = 600 * 1024;

const readAsDataUrl = (blob) => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(r.result);
  r.onerror = () => reject(new Error('Could not read that photo'));
  r.readAsDataURL(blob);
});
async function decodePhoto(file) {
  if (window.createImageBitmap) {
    try { return await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch { /* fall back */ }
  }
  const img = new Image();
  img.src = await readAsDataUrl(file);
  await img.decode();
  return img;
}
/** Shrinks a photo on the device: at most 1600 px on the long side, WebP (JPEG where WebP cannot be made), <= 600 KB. */
async function compressPhoto(file) {
  if (!file || !/^image\//.test(file.type)) throw new Error('Choose a photo');
  if (file.size > 40 * 1024 * 1024) throw new Error('That photo is too large');
  const src = await decodePhoto(file);
  const w0 = src.width || src.naturalWidth, h0 = src.height || src.naturalHeight;
  for (const px of [PHOTO_PX, 1280, 1024]) {
    const scale = Math.min(1, px / Math.max(w0, h0));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w0 * scale)); canvas.height = Math.max(1, Math.round(h0 * scale));
    const g = canvas.getContext('2d');
    g.imageSmoothingQuality = 'high';
    g.drawImage(src, 0, 0, canvas.width, canvas.height);
    for (const [type, qualities] of [['image/webp', [0.82, 0.7, 0.58]], ['image/jpeg', [0.85, 0.72, 0.6]]]) {
      for (const q of qualities) {
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, type, q));
        if (!blob || blob.type !== type) break; // this browser cannot encode this type (Safari: WebP)
        if (blob.size <= PHOTO_MAX) { if (src.close) src.close(); return { data: await readAsDataUrl(blob), width: canvas.width, height: canvas.height }; }
      }
    }
  }
  if (src.close) src.close();
  throw new Error('Could not make that photo small enough');
}
/** A photo still waiting to upload shows from the device; otherwise from the server (cached by the service worker). */
const photoSrc = (taskId, img) => pendingPhoto(S.outbox, img.id) || `/api/app/tasks/${encodeURIComponent(taskId)}/images/${img.id}`;

/** Adds photos to a task: shown at once, uploaded with the next sync (also after coming back online). */
async function addPhotos(taskId, files) {
  const list = [...files];
  let added = 0;
  for (const file of list) {
    const cur = S.tasks.get(taskId);
    if (!cur || !canEditTask(cur) || !S.active) return;
    if ((cur.images || []).length >= MAX_PHOTOS) { toast(`A task can have up to ${MAX_PHOTOS} photos`, { kind: 'error' }); break; }
    let p;
    try { p = await compressPhoto(file); } catch (e) { toast(e.message, { kind: 'error' }); continue; }
    const imageId = crypto.randomUUID();
    const now = S.tasks.get(taskId);
    if (!now) return;
    mutate({ ...now, images: [...(now.images || []), { id: imageId, width: p.width, height: p.height, createdAt: nowIso() }], updatedAt: nowIso() },
      { kind: 'image-put', imageId, data: p.data, width: p.width, height: p.height });
    added += 1;
  }
  if (added) toast(added === 1 ? 'Photo added' : `${added} photos added`);
}
function removePhoto(taskId, imageId) {
  const cur = S.tasks.get(taskId);
  if (!cur || !canEditTask(cur)) return;
  mutate({ ...cur, images: (cur.images || []).filter((i) => i.id !== imageId), updatedAt: nowIso() }, { kind: 'image-delete', imageId });
  toast('Photo removed');
}

/** Thumbnails plus an Add photo button (camera or gallery). `onAdd(files)`, `onOpen(index)`. */
function photoStrip({ images, srcOf, editable, onAdd, onOpen, inputId }) {
  const input = editable && h('input', { type: 'file', accept: 'image/*', multiple: true, id: inputId, class: 'sr-only', tabindex: '-1',
    onchange: (ev) => { const files = [...ev.target.files]; ev.target.value = ''; if (files.length) onAdd(files); } });
  return h('div', { class: 'photo-strip' },
    images.map((img, i) => h('button', { type: 'button', class: 'photo-thumb', 'aria-label': `Photo ${i + 1} of ${images.length}`, onclick: () => onOpen(i) },
      h('img', { src: srcOf(img), alt: '', loading: 'lazy', decoding: 'async' }))),
    editable && images.length < MAX_PHOTOS && h('label', { class: 'photo-add', for: inputId, title: 'Add photo' }, icon('image-plus'), h('span', {}, 'Add photo'), input),
    !editable && !images.length && h('span', { class: 'small muted' }, 'No photos'));
}

/** Full-size view with previous/next and Delete. */
function photoViewer(images, index, srcOf, onDelete) {
  let i = index;
  const content = h('div', { class: 'photo-view' });
  const close = openSheet(content, { label: 'Photo' });
  const draw = () => {
    const img = images[i];
    fill(content,
      h('div', { class: 'photo-frame' }, h('img', { src: srcOf(img), alt: `Photo ${i + 1}` })),
      h('div', { class: 'sheet-actions' },
        images.length > 1 && h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Previous photo', disabled: i === 0, onclick: () => { i -= 1; draw(); } }, icon('chevron-left')),
        images.length > 1 && h('span', { class: 'small muted' }, `${i + 1} / ${images.length}`),
        images.length > 1 && h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Next photo', disabled: i === images.length - 1, onclick: () => { i += 1; draw(); } }, icon('chevron-right')),
        h('span', { class: 'spacer' }),
        onDelete && h('button', { type: 'button', class: 'btn text danger-text', id: 'photo-delete', onclick: () => { close(); onDelete(img); } }, icon('trash-2'), 'Delete'),
        h('button', { type: 'button', class: 'btn', onclick: () => close() }, 'Close')));
  };
  draw();
}

/** Appends dictated text to a task's notes (a new line when there is text already). */
function appendToNotes(id, text, field) {
  const cur = S.tasks.get(id);
  if (!cur || !canEditTask(cur)) return;
  const notes = cur.notes && cur.notes.trim() ? `${cur.notes.replace(/\s+$/, '')}\n${text}` : text;
  editTask(id, { notes });
  if (field) { field.value = notes; autoRows(field, 30); }
  toast('Added to notes');
}

function markDone(id) {
  if (!S.active) return;
  const t = S.tasks.get(id);
  if (t && t.repeat && t.dueAt && t.status !== 'done' && canEditTask(t)) return markRepeatDone(t);
  actOn(id, 'done');
  toast('Task completed', { timeout: 5000, action: { label: 'Undo', fn: () => actOn(id, 'reopen') } });
}
/**
 * Done on a repeating task, offline-first: a done copy of this occurrence appears at once and the task moves to its
 * next date (the server does the same; the copy's id makes a retried request harmless). Undo puts both back.
 */
function markRepeatDone(t) {
  const now = nowIso();
  const next = nextOccurrence(t.repeat, t.dueAt, Math.max(Date.parse(now), Date.parse(t.dueAt)));
  if (!next) { actOn(t.id, 'done'); toast('Task completed · the repeat has ended'); return; }
  const copyId = crypto.randomUUID();
  const copy = { ...t, id: copyId, status: 'done', completedAt: now, snoozedUntil: null, repeat: null, repeatOf: t.id, version: 0, updatedAt: now, createdAt: now };
  const moved = { ...t, dueAt: next, status: 'todo', completedAt: null, snoozedUntil: null, checklist: (t.checklist || []).map((c) => ({ ...c, done: false })), updatedAt: now };
  S.tasks.set(copyId, copy);
  persist({ tasks: { put: [copy] } });
  mutate(moved, { kind: 'action', action: 'done', copyId, occurrence: t.dueAt });
  toast(`Done · next ${fmtDateTime(Date.parse(next), nowMs())}`, { timeout: 6000, action: { label: 'Undo', fn: () => {
    if (!S.active) return;
    S.tasks.delete(copyId);
    persist({ tasks: { remove: [copyId] } });
    const cur = S.tasks.get(t.id) || moved;
    mutate({ ...cur, dueAt: t.dueAt, status: t.status, checklist: t.checklist, updatedAt: nowIso() }, { kind: 'action', action: 'undo-done', copyId });
  } } });
}

// ---------- where a task's nudges go ----------
/** WhatsApp groups for the per-task choice (kept on the device for names offline). */
async function loadGroupsCached(refresh) {
  try {
    const g = await api('GET', '/api/app/groups' + (refresh ? '?refresh=1' : ''));
    S.meta.groups = g;
    persist({ meta: { groups: g } });
  } catch { /* offline or WhatsApp not ready: keep what we have */ }
  return S.meta.groups || [];
}
const groupLabel = (id) => ((S.meta.groups || []).find((g) => g.id === id) || {}).name || 'a WhatsApp group';
const notifyLabel = (t) => (t.notifyTarget === 'group' ? `Group: ${groupLabel(t.notifyGroupId)}`
  : t.notifyTarget === 'dm' ? 'Personal message to each person' : 'Each person’s nudge settings');

/**
 * Where this task's nudges go: Default (each person's My nudges setting), Personal (a direct message to each person on
 * the task) or a WhatsApp group (one message there tagging everyone on the task; nobody gets it personally).
 * `onChange({ target, groupId })` with target null | 'dm' | 'group'.
 */
function notifyChooser(initial, onChange) {
  let cur = { target: initial.target || null, groupId: initial.groupId || null };
  let query = '';
  let loading = false;
  const box = h('div', { class: 'stack notify-chooser' });
  const set = (v) => { cur = v; onChange(cur); draw(); };
  const draw = () => {
    const opt = (target, ic, head, sub) => listItem({ lead: icon(ic), head, sub,
      trail: cur.target === target ? icon('circle-check-big', 'sm') : h('span', { class: 'pick-empty' }),
      attrs: { role: 'radio', 'aria-checked': String(cur.target === target) },
      onclick: () => { if (target === 'group') { set({ target: 'group', groupId: cur.groupId }); if (!(S.meta.groups || []).length) refresh(false); } else set({ target, groupId: null }); } });
    const groups = (S.meta.groups || []).filter((g) => !query || g.name.toLowerCase().includes(query.toLowerCase()));
    fill(box,
      h('div', { class: 'list', role: 'radiogroup', 'aria-label': 'Where nudges go' },
        opt(null, 'bell', 'Default', 'Each person’s own setting in My nudges'),
        opt('dm', 'message-circle', 'Personal', 'A direct WhatsApp message to each person on the task'),
        opt('group', 'users', 'A WhatsApp group', 'One message in the group, tagging everyone on the task')),
      cur.target === 'group' && h('div', { class: 'card stack group-pick' },
        h('label', { class: 'search' }, icon('search', 'sm'), h('input', { type: 'search', placeholder: 'Search groups', 'aria-label': 'Search groups', value: query,
          oninput: (ev) => { query = ev.target.value; drawSoon(); } })),
        loading && !groups.length ? h('p', { class: 'small muted card-pad' }, 'Loading groups…')
          : !groups.length ? h('p', { class: 'small muted card-pad' }, S.online ? 'No WhatsApp groups found.' : 'Connect to the internet to load the groups.')
            : h('div', { class: 'list group-list' }, groups.slice(0, 50).map((g) => listItem({ lead: icon('users', 'sm'), head: g.name,
              trail: cur.groupId === g.id ? icon('check', 'sm') : null, attrs: { role: 'radio', 'aria-checked': String(cur.groupId === g.id) },
              onclick: () => set({ target: 'group', groupId: g.id }) }))),
        h('button', { type: 'button', class: 'link-btn small', onclick: () => refresh(true) }, icon('refresh-cw', 'xs'), ' Refresh the group list')));
  };
  let t = null;
  const drawSoon = () => { clearTimeout(t); t = setTimeout(() => { const f = document.activeElement; draw(); if (f && f.type === 'search') { const i = box.querySelector('input[type=search]'); if (i) { i.focus(); i.setSelectionRange(i.value.length, i.value.length); } } }, 150); };
  const refresh = async (force) => { loading = true; draw(); await loadGroupsCached(force); loading = false; draw(); };
  draw();
  if (cur.target === 'group') refresh(false);
  return { el: box, get: () => cur };
}

function notifySheet(id) {
  const t = S.tasks.get(id);
  if (!t || !canEditTask(t)) return;
  let pick = { target: t.notifyTarget || null, groupId: t.notifyGroupId || null };
  const content = h('div', {});
  const close = openSheet(content, { label: 'Where nudges go', keepOpen: true });
  const err = h('p', { class: 'error-text', hidden: true });
  const chooser = notifyChooser(pick, (v) => { pick = v; err.hidden = true; });
  content.append(...sheetHead('Where nudges go', 'For this task only. Other tasks follow My nudges.'),
    h('div', { class: 'sheet-body' }, chooser.el, err),
    h('div', { class: 'sheet-actions' }, h('button', { type: 'button', class: 'btn text', onclick: close }, 'Cancel'),
      h('button', { type: 'button', class: 'btn', id: 'notify-save', onclick: () => {
        if (pick.target === 'group' && !pick.groupId) { err.textContent = 'Choose a group.'; err.hidden = false; return; }
        close();
        if (pick.target === (t.notifyTarget || null) && (pick.groupId || null) === (t.notifyGroupId || null)) return;
        editTask(id, { notifyTarget: pick.target, notifyGroupId: pick.target === 'group' ? pick.groupId : null });
        toast(pick.target === 'group' ? `Nudges go to ${groupLabel(pick.groupId)}` : pick.target === 'dm' ? 'Nudges go as personal messages' : 'Nudges follow each person’s settings');
      } }, 'Save')));
}

/**
 * The repeat picker (New task sheet and the task's Repeat sheet): off, quick choices, or custom
 * (every N hours/days/weeks/months/years, weekdays for weekly, optional end date). Calls onChange(rule|null).
 */
function repeatPicker(initial, getDue, onChange) {
  let rule = initial || null;
  let custom = !!rule && !presetRules(getDue()).some((p) => sameRule(p.rule, rule));
  const box = h('div', { class: 'stack repeat-picker' });
  const set = (r) => { rule = r; onChange(rule); draw(); };
  const UNITS = [['hourly', 'hours'], ['daily', 'days'], ['weekly', 'weeks'], ['monthly', 'months'], ['yearly', 'years']];
  const draw = () => {
    const presets = presetRules(getDue());
    const chips = h('div', { class: 'chip-row', role: 'radiogroup', 'aria-label': 'Repeat' },
      h('button', { type: 'button', class: 'chip', role: 'radio', 'aria-checked': String(!rule), 'aria-pressed': String(!rule), onclick: () => { custom = false; set(null); } }, 'Does not repeat'),
      presets.map((p) => {
        const on = !custom && sameRule(p.rule, rule);
        return h('button', { type: 'button', class: 'chip', role: 'radio', 'aria-checked': String(on), 'aria-pressed': String(on), onclick: () => { custom = false; set(p.rule); } }, p.label);
      }),
      h('button', { type: 'button', class: 'chip', role: 'radio', id: 'repeat-custom', 'aria-checked': String(custom), 'aria-pressed': String(custom),
        onclick: () => { custom = true; set(rule || { freq: 'weekly', interval: 1, days: [1, 2, 3, 4, 5] }); } }, icon('sliders-horizontal', 'xs'), 'Custom'));
    let editor = null;
    if (custom && rule) {
      const num = h('input', { class: 'input num-input', type: 'number', id: 'repeat-n', min: '1', max: rule.freq === 'hourly' ? '24' : '366', inputmode: 'numeric', 'aria-label': 'Repeat every' });
      num.value = String(rule.interval);
      num.addEventListener('change', () => {
        const n = Math.max(1, Math.min(rule.freq === 'hourly' ? 24 : 366, Math.round(Number(num.value) || 1)));
        set({ ...rule, interval: n });
      });
      const unit = h('select', { class: 'input', id: 'repeat-unit', 'aria-label': 'Unit' }, UNITS.map(([v, l]) => h('option', { value: v, selected: rule.freq === v }, l)));
      unit.addEventListener('change', () => {
        const freq = unit.value;
        const due = getDue();
        const wd = due ? new Date(Date.parse(due) + 330 * 60_000).getUTCDay() : 1;
        const { days: _d, ...rest } = rule;
        set({ ...rest, freq, interval: freq === 'hourly' ? Math.min(rule.interval, 24) : rule.interval, ...(freq === 'weekly' && { days: rule.days || [wd] }) });
      });
      const days = rule.freq === 'weekly' && h('div', { class: 'day-row', role: 'group', 'aria-label': 'On these days' },
        [1, 2, 3, 4, 5, 6, 0].map((d) => {
          const on = (rule.days || []).includes(d);
          return h('button', { type: 'button', class: 'day-btn', 'aria-pressed': String(on), 'aria-label': DAY_NAMES[d], onclick: () => {
            const cur = new Set(rule.days || []);
            if (on) cur.delete(d); else cur.add(d);
            if (cur.size) set({ ...rule, days: [...cur].sort((a, b) => a - b) });
          } }, DAY_NAMES[d].slice(0, 1));
        }));
      const until = h('input', { class: 'input', type: 'date', id: 'repeat-until', 'aria-label': 'Ends on' });
      if (rule.until) until.value = rule.until;
      until.addEventListener('change', () => { const { until: _u, ...rest } = rule; set(until.value ? { ...rest, until: until.value } : rest); });
      const ends = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Ends' },
        h('button', { type: 'button', role: 'radio', 'aria-checked': String(!rule.until), onclick: () => { const { until: _u, ...rest } = rule; set(rest); } }, 'Never'),
        h('button', { type: 'button', role: 'radio', 'aria-checked': String(!!rule.until), onclick: () => {
          const due = getDue();
          const d = new Date((due ? Date.parse(due) : Date.now()) + 330 * 60_000 + 30 * DAY_MS).toISOString().slice(0, 10);
          set({ ...rule, until: rule.until || d });
        } }, 'On a date'));
      editor = h('div', { class: 'card card-pad stack repeat-custom' },
        h('div', { class: 'row repeat-every' }, h('span', {}, 'Every'), num, unit),
        days,
        h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Ends'), ends, rule.until && until));
    }
    fill(box, chips, editor, rule && h('p', { class: 'small muted', id: 'repeat-summary' }, icon('repeat', 'xs'), ` ${repeatLabel(rule)}${getDue() ? `, at ${fmtTime(Date.parse(getDue()))}` : ''}. A done copy is kept each time; a missed one moves on by itself.`));
  };
  draw();
  return { el: box, redraw: draw };
}

function repeatSheet(id) {
  const t = S.tasks.get(id);
  if (!t || !canEditTask(t)) return;
  let rule = t.repeat || null;
  const due = t.dueAt || soonIso();
  const content = h('div', {});
  const close = openSheet(content, { label: 'Repeat', keepOpen: true });
  const picker = repeatPicker(rule, () => due, (r) => { rule = r; });
  content.append(...sheetHead('Repeat', t.dueAt ? `From ${fmtDateTime(Date.parse(t.dueAt), nowMs())}` : `No due time yet: it will start ${fmtDateTime(Date.parse(due), nowMs())}`),
    h('div', { class: 'sheet-body' }, picker.el),
    h('div', { class: 'sheet-actions' }, h('button', { type: 'button', class: 'btn text', onclick: close }, 'Cancel'),
      h('button', { type: 'button', class: 'btn', id: 'repeat-save', onclick: () => {
        close();
        if (sameRule(rule, t.repeat)) return;
        editTask(id, { repeat: rule, ...(rule && !t.dueAt && { dueAt: due }) });
        toast(rule ? `Repeats: ${repeatLabel(rule)}` : 'No longer repeats');
      } }, 'Save')));
}
function snoozeTo(id, minutes) {
  actOn(id, 'snooze', minutes);
  toast(`Snoozed until ${fmtDateTime(nowMs() + minutes * 60_000, nowMs())}`, { timeout: 5000, action: { label: 'Undo', fn: () => actOn(id, 'unsnooze') } });
}

// ---------- sync ----------
let syncTimer = null;
function scheduleSync(ms = 800) {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => sync('write'), ms);
}

function sync() {
  if (!S.me || !S.active) return Promise.resolve();
  if (S.syncing) { S.syncAgain = true; return Promise.resolve(); }
  S.syncing = true;
  renderStatus();
  // one sync at a time across tabs (defence in depth; the active-tab lock already keeps a second tab idle)
  const run = () => doSync();
  const p = navigator.locks ? navigator.locks.request('nudge-sync', run) : run();
  return p.finally(() => {
    S.syncing = false;
    renderAll(true);
    if (S.syncAgain) { S.syncAgain = false; scheduleSync(300); }
  });
}

async function doSync() {
  const epoch = S.epoch;
  const stale = () => epoch !== S.epoch || !S.me;
  const ownerBefore = S.ownerId;
  try {
    // the stored outbox is the truth: wait for our own queued writes, then merge in anything another writer left
    await writeChain;
    if (S.storageOk) {
      try { const stored = await idb.getAll('outbox'); if (!stale()) S.outbox = mergeOutbox(stored, S.outbox); } catch { /* keep memory */ }
    }
    if (stale()) return;
    const snapshot = S.outbox.slice();
    let needFull = S.forceFull;
    if (snapshot.length) {
      const result = await pushOutbox(snapshot, async (req) => {
        const r = await rawFetch(req.method, req.path, req.body);
        S.online = true;
        return r;
      });
      if (stale()) return;
      const outboxChange = setOutbox(reconcileOutbox(snapshot, result.remaining, S.outbox, result));
      applyPushResults(result);
      if (result.conflicts.length && document.activeElement) document.activeElement.blur(); // the server copy must show, even over a field being edited
      if (result.conflicts.length) toast('This task was changed elsewhere; showing the latest version', { kind: 'error' });
      if (result.rejected.length) {
        needFull = true;
        toast(`A change could not be saved: ${result.rejected[0].error}`, { kind: 'error' });
      }
      persist(outboxChange);
      if (result.state === 'unauthorized') return signedOut('Your session expired. Sign in to continue; your changes are kept.');
      if (result.state !== 'ok') {
        if (result.state === 'offline') S.online = false;
        return;
      }
    }
    // owners first, so a newly granted list is noticed before the pull
    const owners = await api('GET', '/api/app/owners');
    if (stale()) return;
    // the team (names and pictures) for shared tasks; kept for offline use
    try { const team = await api('GET', '/api/app/team'); if (!stale()) { S.meta.team = team; persist({ meta: { team } }); } } catch { /* not available for this account */ }
    const freshOwners = newOwnerIds(S.owners, owners);
    const since = S.meta.lastSync;
    const full = needFull || !since;
    const pulled = await api('GET', '/api/app/tasks' + (full ? '' : `?since=${encodeURIComponent(since)}`));
    if (stale()) return;
    const merged = mergePull([...S.tasks.values()], pulled.tasks, { pendingIds: pendingTaskIds(S.outbox), full });
    for (const t of merged.put) S.tasks.set(t.id, t);
    for (const id of merged.remove) S.tasks.delete(id);
    S.meta.lastSync = pulled.serverTime;
    S.forceFull = false;
    persist({ tasks: { put: merged.put, remove: merged.remove }, meta: { lastSync: pulled.serverTime } });
    // a list that became visible since the last sync has never been pulled: fetch it whole (not just changes since lastSync)
    if (!full) {
      for (const id of freshOwners) {
        const list = await api('GET', `/api/app/tasks?owner=${id}`);
        if (stale()) return;
        const m = mergePull([...S.tasks.values()], list.tasks, { pendingIds: pendingTaskIds(S.outbox) });
        for (const t of m.put) S.tasks.set(t.id, t);
        persist({ tasks: { put: m.put } });
      }
    }
    // only now commit the owners (a failed pull above retries the new owners next time), then drop tasks of owners no longer visible
    const ownersChanged = JSON.stringify(S.owners) !== JSON.stringify(owners);
    S.owners = owners;
    const gone = pruneInvisible([...S.tasks.values()], S.owners, pulled.assigned || []);
    for (const id of gone) S.tasks.delete(id);
    persist({ owners: { replace: S.owners }, tasks: { remove: gone } });
    if (!S.owners.some((o) => o.id === S.ownerId)) chooseOwner();
    if (ownersChanged) view.shellKey = null; // the drawer lists the owners: rebuild it
    S.loaded = true;
    if (taskPage) refreshUpdatesIfChanged(taskPage.id); // someone posted on the open task: fetch the feed
  } catch (e) {
    if (e.status === 401 && !stale()) signedOut('Your session expired. Sign in to continue; your changes are kept.');
    else if (!e.network) console.error('sync failed', e);
  } finally {
    if (S.me && S.ownerId !== ownerBefore) view.route = null; // the list changed: rebuild the page
  }
}

function applyPushResults(result) {
  const pend = pendingTaskIds(S.outbox);
  const puts = [];
  const removes = [];
  for (const item of result.applied) {
    if (Array.isArray(item.updates)) { S.updates.set(item.taskId, item.updates); persist({ meta: { ['upd:' + item.taskId]: item.updates } }); drawFeed(item.taskId); }
    const r = applyPushed(item, S.tasks.get(item.taskId), pend.has(item.taskId));
    if (r.put) { S.tasks.set(r.put.id, r.put); puts.push(r.put); }
    if (r.remove) { S.tasks.delete(r.remove); removes.push(r.remove); }
  }
  for (const c of result.conflicts) {
    if (c.task && !c.task.deleted) { S.tasks.set(c.task.id, c.task); puts.push(c.task); }
    else { S.tasks.delete(c.taskId); removes.push(c.taskId); }
  }
  for (const r of result.rejected) if (r.status === 404 || r.status === 403) S.forceFull = true;
  persist({ tasks: { put: puts, remove: removes } });
}

let loopStarted = false;
function startSyncLoop() {
  sync('start');
  if (loopStarted) return;
  loopStarted = true;
  setInterval(() => { if (!document.hidden) sync('tick'); }, 30_000);
  setInterval(() => { if (!document.hidden) renderHomeList(); }, 30_000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) sync('visible'); });
  window.addEventListener('online', () => { S.online = true; renderStatus(); sync('online'); });
  window.addEventListener('offline', () => { S.online = false; renderStatus(); });
}

// ---------- sheets (bottom sheets on phones, dialogs on larger screens) ----------
let closeSheet = null;
/** While a sheet or dialog is open, everything behind it is inert (no Tab, no taps, hidden from screen readers). */
function setBackgroundInert(on) {
  const shell = document.querySelector('.app');
  if (shell) shell.inert = on;
}
/** `keepOpen`: for forms, a tap on the backdrop must not discard what was typed (Esc and the buttons still close). */
/**
 * Sheets and the Back button: opening a sheet adds one history entry (shared when one sheet replaces another), so the
 * phone's Back closes the sheet instead of leaving the app. Closing it any other way removes that entry again.
 */
const isSheetEntry = () => !!(history.state && history.state.nudgeSheet);
window.addEventListener('popstate', () => { if (closeSheet && !isSheetEntry()) closeSheet({ fromBack: true }); });
if (isSheetEntry()) history.replaceState(null, ''); // a reload while a sheet was open: no sheet is open now

function openSheet(content, { label, keepOpen, onClose }) {
  if (closeSheet) closeSheet({ replacing: true });
  if (!isSheetEntry()) history.pushState({ nudgeSheet: true }, '');
  const opener = document.activeElement;
  const panel = h('div', { class: 'sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': label }, h('div', { class: 'sheet-grip' }), content);
  const back = h('div', { class: 'backdrop' }, panel);
  const focusables = () => [...panel.querySelectorAll('button, input, select, textarea, a[href]')].filter((el) => !el.disabled && !el.hidden && el.tabIndex >= 0);
  const onKey = (ev) => {
    if (ev.key === 'Escape') return close();
    if (ev.key !== 'Tab') return undefined;
    // keep Tab inside the dialog: wrap from the last control to the first and back
    const list = focusables();
    if (list.length === 0) { ev.preventDefault(); return undefined; }
    const first = list[0];
    const last = list[list.length - 1];
    const inside = panel.contains(document.activeElement);
    if (ev.shiftKey && (!inside || document.activeElement === first)) { ev.preventDefault(); last.focus(); }
    else if (!ev.shiftKey && (!inside || document.activeElement === last)) { ev.preventDefault(); first.focus(); }
    return undefined;
  };
  function close(opts) {
    if (closeSheet !== close) return; // already closed
    document.removeEventListener('keydown', onKey);
    back.remove();
    closeSheet = null;
    setBackgroundInert(false);
    if (onClose) { try { onClose(); } catch { /* never block closing */ } }
    const how = opts && typeof opts === 'object' && !('target' in opts) ? opts : {};
    // closed by Cancel/Escape/backdrop: drop our history entry, unless another sheet took over or the app navigated
    if (!how.fromBack && !how.replacing) setTimeout(() => { if (!closeSheet && isSheetEntry()) history.back(); }, 0);
    if (opener && opener.isConnected && opener !== document.body) {
      opener.focus();
      if (document.activeElement !== opener) requestAnimationFrame(() => opener.focus()); // style update after un-inert
    }
  }
  if (!keepOpen) back.addEventListener('click', (ev) => { if (ev.target === back) close(); });
  document.addEventListener('keydown', onKey);
  $sheetRoot.append(back);
  setBackgroundInert(true);
  closeSheet = close;
  const first = panel.querySelector('[data-autofocus], input, textarea, select, button');
  if (first) first.focus();
  return close;
}
const sheetHead = (title, sub, extra) => [h('div', { class: 'sheet-head' }, h('h2', { class: 'headline' }, title), extra), sub && h('p', { class: 'sheet-sub' }, sub)].filter(Boolean);

/** Named snooze/due times in IST, Gmail style: each shows exactly when. */
function namedTimes(now, { forSnooze }) {
  const p = istParts(now);
  const out = [];
  const add = (key, ic, label, iso) => { const ms = Date.parse(iso); if (ms > now + 14 * 60_000) out.push({ key, ic, label, ms, iso }); };
  if (forSnooze) add('1h', 'timer', 'In 1 hour', new Date(Math.ceil((now + 3_600_000) / 60_000) * 60_000).toISOString());
  if (p.hour < 17) add('later', 'sun', 'Later today', istAt(now, 0, 18));
  else if (p.hour < 20) add('evening', 'moon', 'This evening', istAt(now, 0, 21));
  add('tomorrow', 'sunrise', 'Tomorrow', istAt(now, 1, 9));
  const toMonday = ((8 - p.weekday) % 7) || 7;
  if (toMonday > 1) add('nextweek', 'calendar-days', 'Next week', istAt(now, toMonday, 9));
  if (!forSnooze) add('1h', 'timer', 'In 1 hour', new Date(Math.ceil((now + 3_600_000) / 60_000) * 60_000).toISOString());
  return forSnooze ? out.filter((x) => x.ms - now <= 10_080 * 60_000) : out;
}
const whenText = (ms, now) => fmtDateTime(ms, now).replace(/^(Today|Tomorrow) /, '');

function snoozeSheet(taskId) {
  const t = S.tasks.get(taskId);
  if (!t) return;
  const content = h('div', {});
  const close = openSheet(content, { label: 'Snooze' });
  const now = nowMs();
  const pick = (ms) => { close(); snoozeTo(taskId, Math.ceil((ms - nowMs()) / 60_000)); };
  const custom = () => {
    const input = h('input', { class: 'input', type: 'datetime-local', id: 'snooze-custom', 'aria-label': 'Snooze until (IST)', 'data-autofocus': true });
    const err = h('p', { class: 'error-text', hidden: true });
    clear(content).append(...sheetHead('Pick date & time', 'No nudges until then. Times are IST.'),
      h('div', { class: 'sheet-body' }, h('div', { class: 'field' }, h('label', { for: 'snooze-custom' }, 'Snooze until'), input, err)),
      h('div', { class: 'sheet-actions' },
        h('button', { type: 'button', class: 'btn text', onclick: () => snoozeSheet(taskId) }, 'Back'),
        h('button', { type: 'button', class: 'btn', onclick: () => {
          const iso = istInputToIso(input.value);
          const m = iso ? Math.ceil((Date.parse(iso) - nowMs()) / 60_000) : NaN;
          if (!Number.isFinite(m) || m < 15 || m > 10_080) { err.textContent = 'Pick a time between 15 minutes and 7 days from now.'; err.hidden = false; return; }
          close(); snoozeTo(taskId, m);
        } }, 'Snooze')));
    input.focus();
  };
  const snoozed = isSnoozed(t, now);
  content.append(
    ...sheetHead('Snooze until…', snoozed ? `Snoozed until ${fmtDateTime(Date.parse(t.snoozedUntil), now)}` : 'No WhatsApp nudges until then'),
    h('div', { class: 'list' },
      snoozed && listItem({ lead: icon('rotate-ccw'), head: 'Unsnooze', sub: 'Nudge again as normal', onclick: () => { close(); actOn(taskId, 'unsnooze'); toast('Snooze cleared'); } }),
      namedTimes(now, { forSnooze: true }).map((x) => listItem({ lead: icon(x.ic), head: x.label, trail: whenText(x.ms, now), onclick: () => pick(x.ms) })),
      listItem({ lead: icon('calendar-clock'), head: 'Pick date & time', trail: icon('chevron-right', 'sm'), onclick: custom })));
}

/** Due date picker: named times, a custom date-time and Clear. `onPick(iso|null)`. */
function dueSheet(current, onPick) {
  const content = h('div', {});
  const close = openSheet(content, { label: 'Due date', keepOpen: true });
  const now = nowMs();
  const input = h('input', { class: 'input', type: 'datetime-local', id: 'due-custom', 'aria-label': 'Due date and time (IST)' });
  if (current) input.value = isoToIstInput(current);
  const err = h('p', { class: 'error-text', hidden: true });
  content.append(
    ...sheetHead('Due date', current ? `Currently ${fmtDateTime(Date.parse(current), now)} IST` : 'We nudge on WhatsApp before it is due'),
    h('div', { class: 'list' }, namedTimes(now, { forSnooze: false }).map((x) => listItem({ lead: icon(x.ic), head: x.label, trail: whenText(x.ms, now), onclick: () => { close(); onPick(x.iso); } }))),
    h('div', { class: 'sheet-body' }, h('div', { class: 'field' }, h('label', { for: 'due-custom' }, 'Or pick a date and time (IST)'), input, err)),
    h('div', { class: 'sheet-actions' },
      current && h('button', { type: 'button', class: 'btn danger-text', onclick: () => { close(); onPick(null); } }, icon('x'), 'Clear date'),
      h('span', { class: 'spacer' }),
      h('button', { type: 'button', class: 'btn text', onclick: close }, 'Cancel'),
      h('button', { type: 'button', class: 'btn', onclick: () => {
        const iso = istInputToIso(input.value);
        if (!iso) { err.textContent = 'Pick a date and time.'; err.hidden = false; return; }
        close(); onPick(iso);
      } }, 'Set')));
}

const PRIO = [['urgent', 'Urgent'], ['high', 'High'], ['medium', 'Medium'], ['low', 'Low']];
function prioritySheet(current, onPick) {
  const content = h('div', {});
  const close = openSheet(content, { label: 'Priority' });
  content.append(...sheetHead('Priority'),
    h('div', { class: 'list', role: 'radiogroup', 'aria-label': 'Priority' }, PRIO.map(([p, l]) => listItem({
      lead: icon('flag', `p-${p}-c`), head: l, trail: current === p ? icon('check', 'sm') : null,
      attrs: { role: 'radio', 'aria-checked': String(current === p) }, onclick: () => { close(); onPick(p); },
    }))));
}

function confirmDelete(taskId, after) {
  const t = S.tasks.get(taskId);
  if (!t) return;
  const content = h('div', {});
  const close = openSheet(content, { label: 'Delete task' });
  content.append(
    ...sheetHead('Delete task?', `“${t.title}” will be deleted for everyone who can see this list.`),
    h('div', { class: 'sheet-actions' },
      h('button', { type: 'button', class: 'btn text', onclick: close, 'data-autofocus': true }, 'Cancel'),
      h('button', { type: 'button', class: 'btn danger', onclick: () => { close(); deleteTask(taskId); toast('Task deleted'); if (after) after(); } }, 'Delete')));
}

/** Hand over: the owner gives the task to someone already on it (they own it; the previous owner stays on it). */
function handOverSheet(taskId) {
  const t = S.tasks.get(taskId);
  if (!t || !canEditOwner(t.ownerPersonId)) return;
  const content = h('div', {});
  const close = openSheet(content, { label: 'Hand over' });
  const people = (t.assignees || []).map(personLite);
  content.append(...sheetHead('Hand over to…', 'They become the owner (their list, their nudges). You stay on the task.'),
    people.length ? h('div', { class: 'list', id: 'handover-list' }, people.map((p) => listItem({ lead: avatar(p, 'sm'), head: p.name, onclick: () => {
      close();
      const cur = S.tasks.get(taskId);
      if (!cur || !S.active) return;
      const moved = { ...cur, ownerPersonId: p.id, assignees: [...cur.assignees.filter((x) => x !== p.id), cur.ownerPersonId],
        assignedBy: S.me.email, assignedByName: S.me.name || S.me.email, assignedAt: nowIso(), updatedAt: nowIso() };
      mutate(moved, { kind: 'action', action: 'handover', personId: p.id });
      toast(`${firstName(p.name)} now owns this task`);
    } })))
      : h('div', { class: 'sheet-body' }, h('p', { class: 'muted' }, 'Share the task with someone first (People), then hand it over to them.')));
}

function taskActions(taskId) {
  const t = S.tasks.get(taskId);
  if (!t) return;
  const content = h('div', {});
  const close = openSheet(content, { label: 'Task actions' });
  const now = nowMs();
  const done = t.status === 'done';
  const sub = t.dueAt ? `Due ${fmtDateTime(Date.parse(t.dueAt), now)}` : 'No due date';
  content.append(...sheetHead(t.title, sub),
    h('div', { class: 'list' },
      done ? listItem({ lead: icon('rotate-ccw'), head: 'Reopen', onclick: () => { close(); actOn(taskId, 'reopen'); } })
        : listItem({ lead: icon('circle-check-big'), head: 'Mark as done', onclick: () => { close(); markDone(taskId); } }),
      !done && listItem({ lead: icon('alarm-clock'), head: 'Snooze', trail: icon('chevron-right', 'sm'), onclick: () => snoozeSheet(taskId) }),
      listItem({ lead: icon('square-pen'), head: 'Open details', onclick: () => { close(); location.hash = '#/t/' + encodeURIComponent(taskId); } }),
      canEditOwner(t.ownerPersonId) && (t.assignees || []).length > 0 && listItem({ lead: icon('user'), head: 'Hand over…', sub: 'Make someone on the task its owner', trail: icon('chevron-right', 'sm'), onclick: () => handOverSheet(taskId) }),
      canDeleteTask(t) && h('div', { class: 'sheet-divider' }),
      canDeleteTask(t) && listItem({ lead: icon('trash-2'), head: 'Delete', cls: 'danger', onclick: () => confirmDelete(taskId) })));
}

/**
 * New task sheet. `opts`: { dueIso } (calendar day) or a voice result { title, dueIso, priority, voice: { transcript, past, source } }.
 * A voice result is only a draft: nothing is created until Add is tapped.
 */
function newTaskSheet(opts) {
  if (S.ownerId === null || !canEditOwner(S.ownerId)) return;
  if (!opts || opts instanceof Event) opts = {};
  const voice = opts.voice || null;
  const st = { due: opts.dueIso ? { key: 'pick', iso: opts.dueIso } : null, priority: opts.priority || 'medium', assignees: [], picking: false, repeat: null, photos: [], notify: { target: null, groupId: null }, notifyOpen: false, assignTo: null, assignOpen: false };
  // photos chosen before the task exists: compressed now, attached right after Add
  const ntPhotos = h('div', {});
  const drawPhotos = () => fill(ntPhotos, photoStrip({ images: st.photos, srcOf: (p) => p.data, editable: true, inputId: 'nt-photo-file',
    onAdd: async (files) => {
      for (const f of files) {
        if (st.photos.length >= MAX_PHOTOS) { toast(`A task can have up to ${MAX_PHOTOS} photos`, { kind: 'error' }); break; }
        try { st.photos.push({ id: crypto.randomUUID(), ...(await compressPhoto(f)) }); } catch (e) { toast(e.message, { kind: 'error' }); }
      }
      drawPhotos();
    },
    onOpen: (i) => photoViewer(st.photos, i, (p) => p.data, null) }));
  drawPhotos();
  // where this task's nudges go (collapsed to one line until opened)
  const ntNotify = h('div', {});
  const drawNotify = () => {
    const label = st.notify.target === 'group' ? `Group: ${groupLabel(st.notify.groupId)}` : st.notify.target === 'dm' ? 'Personal message' : 'Default (My nudges)';
    fill(ntNotify,
      h('button', { type: 'button', class: 'chip', id: 'nt-notify', 'aria-expanded': String(st.notifyOpen), onclick: () => { st.notifyOpen = !st.notifyOpen; drawNotify(); } },
        icon(st.notifyOpen ? 'chevron-up' : 'send', 'xs'), st.notifyOpen ? 'Done' : label),
      st.notifyOpen && notifyChooser(st.notify, (v) => { st.notify = v; }).el);
  };
  drawNotify();
  let repeatPick = null; // the repeat picker (made below; draw() refreshes it when the due time changes)
  const content = h('div', {});
  const close = openSheet(content, { label: 'New task', keepOpen: true });
  const privIn = h('input', { id: 'nt-private', class: 'switch', type: 'checkbox', role: 'switch', 'aria-label': 'Private task' });
  const privSub = h('span', { class: 'li-sub' });
  const drawPriv = () => { privSub.textContent = privIn.checked ? 'Only you and the people you share it with can see it' : 'Off: others with access to your list can see it'; };
  privIn.addEventListener('change', drawPriv);
  drawPriv();
  const title = h('textarea', { class: 'title-input', id: 'nt-title', rows: '1', maxlength: '200', placeholder: 'What needs doing?', 'aria-label': 'Task title', 'data-autofocus': !voice });
  if (opts.title) title.value = String(opts.title).slice(0, 200);
  const notesIn = h('textarea', { class: 'textarea nt-notes', id: 'nt-notes', rows: '2', maxlength: '10000', placeholder: 'Add notes (optional)', 'aria-label': 'Notes' });
  notesIn.addEventListener('input', () => autoRows(notesIn, 8));
  const dueRow = h('div', { class: 'chip-row', role: 'group', 'aria-label': 'Due date' });
  const prioRow = h('div', { class: 'chip-row', role: 'radiogroup', 'aria-label': 'Priority' });
  const addBtn = h('button', { type: 'button', class: 'btn', id: 'nt-add' }, 'Add task');
  const draw = () => {
    const now = nowMs();
    fill(dueRow,
      h('button', { type: 'button', class: 'chip', 'aria-pressed': String(!!st.due && st.due.key === 'pick'),
        onclick: () => dueSheetInline() }, icon('calendar'), st.due && st.due.key === 'pick' ? fmtDateTime(Date.parse(st.due.iso), now) : 'Pick date'),
      namedTimes(now, { forSnooze: false }).slice(0, 3).map((x) => h('button', { type: 'button', class: 'chip', 'aria-pressed': String(!!st.due && st.due.key === x.key),
        onclick: () => { st.due = st.due && st.due.key === x.key ? null : { key: x.key, iso: x.iso }; draw(); } }, icon(x.ic), `${x.label} · ${fmtTime(x.ms)}`)));
    fill(prioRow, PRIO.slice().reverse().map(([p, l]) => h('button', { type: 'button', class: 'chip', role: 'radio', 'aria-checked': String(st.priority === p), 'aria-pressed': String(st.priority === p),
      onclick: () => { st.priority = p; draw(); } }, icon('flag', `p-${p}-c`), l)));
    addBtn.disabled = !title.value.trim();
    if (repeatPick) { if (!st.due) st.repeat = null; repeatPick.redraw(); }
  };
  // repeat: needs a due time, so choosing one without a date starts it soon (shown, and editable above)
  repeatPick = repeatPicker(null, () => (st.due ? st.due.iso : null), (r) => {
    st.repeat = r;
    if (r && !st.due) { st.due = { key: 'pick', iso: soonIso() }; draw(); repeatPick.redraw(); }
  });
  // share with team members: chips for who is chosen, and an inline list (a second sheet would replace this one)
  const shareBox = h('div', { class: 'stack' });
  const drawShare = () => {
    const team = (S.meta.team || []).filter((p) => p.id !== S.ownerId && p.id !== st.assignTo);
    fill(shareBox,
      h('div', { class: 'chip-row' },
        st.assignees.map((id) => h('button', { type: 'button', class: 'chip person-chip', 'aria-label': `Remove ${personLite(id).name}`,
          onclick: () => { st.assignees = st.assignees.filter((x) => x !== id); drawShare(); } }, avatar(personLite(id), 'xs'), firstName(personLite(id).name), icon('x', 'xs'))),
        h('button', { type: 'button', class: 'chip', id: 'nt-share', 'aria-expanded': String(st.picking), onclick: () => { st.picking = !st.picking; drawShare(); } },
          icon(st.picking ? 'chevron-up' : 'users', 'xs'), st.picking ? 'Done' : st.assignees.length ? 'Add more' : 'Add people')),
      st.picking && h('div', { class: 'list people-pick inline' }, team.map((p) => listItem({
        lead: avatar(p, 'sm'), head: p.name + (p.id === myOwnerId() ? ' (you)' : ''),
        trail: st.assignees.includes(p.id) ? icon('circle-check-big', 'sm') : h('span', { class: 'pick-empty' }),
        attrs: { role: 'checkbox', 'aria-checked': String(st.assignees.includes(p.id)) },
        onclick: () => { st.assignees = st.assignees.includes(p.id) ? st.assignees.filter((x) => x !== p.id) : [...st.assignees, p.id]; drawShare(); },
      }))));
  };
  drawShare();
  const inlinePick = h('div', { class: 'field', hidden: true });
  const dueSheetInline = () => {
    const input = h('input', { class: 'input', type: 'datetime-local', id: 'nt-due', 'aria-label': 'Due date and time (IST)' });
    if (st.due) input.value = isoToIstInput(st.due.iso);
    input.addEventListener('change', () => { const iso = istInputToIso(input.value); st.due = iso ? { key: 'pick', iso } : null; draw(); });
    clear(inlinePick).append(h('label', { for: 'nt-due' }, 'Due date and time (IST)'), input);
    inlinePick.hidden = false;
    input.focus();
    if (typeof input.showPicker === 'function') { try { input.showPicker(); } catch { /* not allowed here */ } }
  };
  const submit = () => {
    const text = title.value.trim();
    if (!text) return;
    const created = createTask({ title: text, dueAt: st.due ? st.due.iso : null, priority: st.priority, notes: notesIn.value.trim(), assignees: st.assignees, isPrivate: privIn.checked, repeat: st.due ? st.repeat : null,
      notifyTarget: st.notify.target === 'group' && !st.notify.groupId ? null : st.notify.target, notifyGroupId: st.notify.groupId,
      ...(st.assignTo && { assignTo: st.assignTo }) });
    for (const p of created ? st.photos : []) {
      const cur = S.tasks.get(created.id);
      mutate({ ...cur, images: [...(cur.images || []), { id: p.id, width: p.width, height: p.height, createdAt: nowIso() }] },
        { kind: 'image-put', imageId: p.id, data: p.data, width: p.width, height: p.height });
    }
    close();
    toast(st.due ? `Task added · due ${fmtDateTime(Date.parse(st.due.iso), nowMs())}` : 'Task added');
  };
  addBtn.addEventListener('click', submit);
  title.addEventListener('input', () => { autoRows(title, 4); draw(); });
  title.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); submit(); } });
  // private (hidden while the task is being assigned to someone else: only its owner makes a task private)
  const privRow = h('label', { class: 'setting', for: 'nt-private' }, h('span', { class: 'icon-chip' }, icon('lock', 'sm')),
        h('span', { class: 'li-body' }, h('span', { class: 'li-head' }, 'Private'), privSub), privIn);
  // assign to: me (default) or a teammate (it goes into their list, they own it; I stay on it)
  const canAssign = S.ownerId === myOwnerId() && (S.meta.team || []).some((p) => p.id !== myOwnerId());
  const assignBox = h('div', { class: 'stack' });
  const drawAssign = () => {
    const who = st.assignTo ? personLite(st.assignTo) : null;
    const team = (S.meta.team || []).filter((p) => p.id !== myOwnerId());
    privRow.hidden = !!st.assignTo;
    fill(assignBox,
      h('div', { class: 'chip-row', role: 'radiogroup', 'aria-label': 'Assign to' },
        h('button', { type: 'button', class: 'chip', role: 'radio', 'aria-checked': String(!who), 'aria-pressed': String(!who), onclick: () => { st.assignTo = null; st.assignOpen = false; drawAssign(); drawShare(); } }, meAvatar('xs'), 'Me'),
        who && h('button', { type: 'button', class: 'chip person-chip', role: 'radio', 'aria-checked': 'true', 'aria-pressed': 'true', onclick: () => { st.assignOpen = !st.assignOpen; drawAssign(); } }, avatar(who, 'xs'), who.name),
        h('button', { type: 'button', class: 'chip', id: 'nt-assign', 'aria-expanded': String(st.assignOpen), onclick: () => { st.assignOpen = !st.assignOpen; drawAssign(); } },
          icon(st.assignOpen ? 'chevron-up' : 'user', 'xs'), st.assignOpen ? 'Done' : who ? 'Change' : 'Someone else')),
      st.assignOpen && h('div', { class: 'list people-pick inline' }, team.map((p) => listItem({
        lead: avatar(p, 'sm'), head: p.name,
        trail: st.assignTo === p.id ? icon('circle-check-big', 'sm') : h('span', { class: 'pick-empty' }),
        attrs: { role: 'radio', 'aria-checked': String(st.assignTo === p.id) },
        onclick: () => { st.assignTo = p.id; st.assignees = st.assignees.filter((x) => x !== p.id); st.assignOpen = false; drawAssign(); drawShare(); },
      }))),
      who && h('p', { class: 'small muted' }, `${firstName(who.name)} will own it (their list and nudges) and get a WhatsApp. You stay on it to follow along.`));
  };
  drawAssign();
  const micBtn = voiceSupported && h('button', { type: 'button', class: 'icon-btn tonal', id: 'nt-mic', 'aria-label': 'Say the task instead', title: 'Say it', onclick: () => voiceSheet({ dueIso: st.due ? st.due.iso : null }) }, icon('mic'));
  const pastWarn = voice && voice.past && st.due;
  content.append(...sheetHead(voice ? 'Check your task' : 'New task', ownerOf(S.ownerId) && S.ownerId !== myOwnerId() ? `In ${ownerOf(S.ownerId).name}’s list` : voice ? 'Fix anything, then tap Add task' : null, micBtn),
    h('div', { class: 'sheet-body' },
      voice && h('div', { class: 'voice-heard' }, icon(voice.source === 'ai' ? 'sparkles' : 'mic', 'sm'), h('span', {}, `“${voice.transcript}”`)),
      pastWarn && h('div', { class: 'callout warn', role: 'alert' }, icon('alert-triangle'), h('span', {}, 'That time has already passed. Pick another time below.')),
      voice && voice.dayFromContext && st.due && h('div', { class: 'callout info' }, icon('calendar'), h('span', {}, `No date was said, so it is on ${fmtDateTime(Date.parse(st.due.iso), nowMs())}. Change it below if needed.`)),
      voice && !st.due && h('div', { class: 'callout info' }, icon('calendar'), h('span', {}, voice.source === 'fallback' ? 'I could not work out a date. Pick one below, or leave it without a date.' : 'No date was said. Pick one below, or leave it without a date.')),
      title,
      notesIn,
      ntPhotos,
      h('div', { class: 'stack' }, h('span', { class: 'field-label' }, 'Due'), dueRow, inlinePick),
      h('div', { class: 'stack' }, h('span', { class: 'field-label' }, 'Priority'), prioRow),
      h('div', { class: 'stack' }, h('span', { class: 'field-label' }, 'Repeat'), repeatPick.el),
      h('div', { class: 'stack' }, h('span', { class: 'field-label' }, 'Nudges go to'), ntNotify),
      canAssign && h('div', { class: 'stack' }, h('span', { class: 'field-label' }, 'Assign to'), assignBox),
      (S.meta.team || []).some((p) => p.id !== S.ownerId) && h('div', { class: 'stack' }, h('span', { class: 'field-label' }, 'Share with'), shareBox),
      canSetPrivate(S.ownerId) && privRow),
    h('div', { class: 'sheet-actions' }, h('button', { type: 'button', class: 'btn text', onclick: close }, 'Cancel'), addBtn));
  draw();
  autoRows(title, 4);
  if (voice) addBtn.focus(); else title.focus();
}

// ---------- voice ----------

/**
 * Voice input (Indian English, which also catches Hinglish). Keeps listening, restarting quietly when the browser
 * stops on a pause, until the person taps Done; the transcript stays on screen. Then: the server's AI first; the
 * in-app parser only when the AI is not set up, the device is offline, or the AI call fails.
 * Always ends in the New task sheet for review; nothing is created here.
 */
const VOICE_MAX_MS = 3 * 60_000;

/** Where to re-allow the microphone: a page cannot ask again once the browser has blocked it. */
function micHelp() {
  const ua = navigator.userAgent;
  if (/iPhone|iPad|iPod/.test(ua)) return 'On iPhone: tap “aA” in the address bar → Website Settings → Microphone → Allow. Also check Settings → Safari → Microphone.';
  if (/Android/.test(ua)) return 'On Android Chrome: tap ⋮ → Settings → Site settings → Microphone, find this site and set it to Allow. Also check Android Settings → Apps → Chrome → Permissions → Microphone.';
  if (/Edg\//.test(ua)) return 'In Edge: click the lock icon left of the address → Permissions for this site → Microphone → Allow, then reload.';
  if (/Safari/.test(ua) && !/Chrome/.test(ua)) return 'In Safari: Safari menu → Settings for This Website → Microphone → Allow.';
  return 'In Chrome: click the icon left of the address (lock or sliders) → Microphone → Allow, then reload the page. Also check that your computer allows the browser to use the microphone.';
}

/**
 * Speech recognition said "not-allowed". Tell apart a real block (the site has no microphone permission) from the
 * speech service refusing (Android: the Google app, which does the speech-to-text, lacks microphone permission).
 */
async function diagnoseMic() {
  const android = /Android/.test(navigator.userAgent);
  let micOk = null;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((t) => t.stop());
    micOk = true;
  } catch (e) {
    micOk = e && e.name === 'NotAllowedError' ? false : null;
  }
  if (micOk === true) {
    return android
      ? 'Chrome can use the microphone, but Android’s speech service cannot. Open Android Settings → Apps → Google → Permissions → Microphone → Allow, and make sure Google voice typing is turned on (Settings → System → Languages & input). Then try again. (code: not-allowed, mic ok)'
      : 'The browser can use the microphone, but its speech service refused. Check the browser’s voice / speech settings, then try again. (code: not-allowed, mic ok)';
  }
  if (micOk === false) return `Microphone access is blocked for this site, so the browser will not ask again. ${micHelp()} (code: not-allowed, mic blocked)`;
  return `Voice input was refused. ${micHelp()} (code: not-allowed)`;
}

function voiceSheet(opts = {}) {
  // opts.note = { onText(text) }: dictate into a task's notes instead of creating a task
  const note = opts.note || null;
  if (!voiceSupported || (!note && (S.ownerId === null || !canEditOwner(S.ownerId)))) return;
  const content = h('div', { class: 'voice' });
  let rec = null;
  let state = 'listening'; // listening | paused | understanding | closed | error
  let sessions = 0;
  // Android Chrome only starts recognition right after a tap: a pause there waits for a tap instead of auto-restarting
  const tapToResume = /Android/.test(navigator.userAgent);
  const finals = []; // finished phrases from every recognition session
  let sessionFinals = []; // finished phrases of the current session
  let interim = '';
  const startedAt = Date.now();
  let quickEnds = 0; // sessions that ended at once without hearing anything (a broken mic must not loop forever)
  let sessionStart = 0;
  let sessionHeard = false;
  // Back (or any close) also stops the microphone and drops a pending result
  const close = openSheet(content, { label: note ? 'Dictate a note' : 'Say a task', keepOpen: true, onClose: () => { if (state !== 'closed') { state = 'closed'; stopRec(true); } } });
  const live = h('p', { class: 'voice-text', 'aria-live': 'polite' });
  const status = h('p', { class: 'voice-status' }, 'Listening… tap Done when you finish');
  const doneBtn = h('button', { type: 'button', class: 'btn', id: 'voice-done', onclick: () => finish() }, icon('check'), 'Done');
  const orb = h('button', { type: 'button', class: 'voice-orb listening', 'aria-label': 'Done speaking', onclick: () => (state === 'paused' ? resume() : finish()) }, icon('mic'));
  const actions = h('div', { class: 'sheet-actions' }, h('button', { type: 'button', class: 'btn text', onclick: () => cancel() }, 'Cancel'), doneBtn);
  content.append(...sheetHead(note ? 'Dictate a note' : 'Say a task'), h('div', { class: 'voice-body' }, orb, status, live,
    h('p', { class: 'voice-hint' }, note ? 'Speak your note, then tap Done. You can check and edit it before it is added.'
      : 'Say the whole task, then tap Done. Try “Demo for Gritta AI tomorrow at 9:30 pm” or “kal shaam 6 baje client call”.')), actions);

  const transcript = () => [...finals, ...sessionFinals, interim].map((x) => x.trim()).filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
  const show = () => { live.textContent = transcript(); doneBtn.disabled = !transcript(); };
  const stopRec = (abort) => { try { if (rec) (abort ? rec.abort() : rec.stop()); } catch { /* already stopped */ } };
  const cancel = () => { state = 'closed'; stopRec(true); close(); };

  // the AI heard no actual task (only filler, or "I want to schedule a task"): ask again instead of opening a card
  const askAgain = (text) => {
    state = 'error';
    stopRec(true);
    orb.disabled = false;
    orb.classList.remove('listening', 'muted');
    fill(orb, icon('mic'));
    orb.setAttribute('aria-label', 'Try again');
    orb.onclick = () => voiceSheet(opts);
    status.textContent = 'I couldn’t find a task in that. Say what needs doing, like “Call Ravi tomorrow at 10 am”.';
    live.textContent = `“${text}”`;
    fill(actions,
      h('button', { type: 'button', class: 'btn text', onclick: () => cancel() }, 'Cancel'),
      h('button', { type: 'button', class: 'btn text', id: 'voice-use-words', onclick: () => { const l = parseVoiceTask(text, nowMs()); draft(l, text, 'app'); } }, 'Use my words'),
      h('button', { type: 'button', class: 'btn', id: 'voice-retry', onclick: () => voiceSheet(opts) }, icon('mic'), 'Try again'));
  };

  const showError = (msg, retry = true) => {
    state = 'error';
    stopRec(true);
    orb.classList.remove('listening');
    orb.setAttribute('aria-label', 'Try again');
    orb.onclick = () => voiceSheet(opts);
    status.textContent = msg;
    const text = transcript();
    fill(actions, h('button', { type: 'button', class: 'btn text', onclick: () => cancel() }, 'Cancel'),
      retry && h('button', { type: 'button', class: 'btn tonal', onclick: () => voiceSheet(opts) }, icon('mic'), 'Try again'),
      text ? h('button', { type: 'button', class: 'btn', onclick: () => understand(text) }, 'Use what I said')
        : h('button', { type: 'button', class: 'btn text', onclick: () => { cancel(); if (!note) newTaskSheet(); } }, note ? 'Close' : 'Type instead'));
  };

  const draft = (r, text, source) => {
    if (state === 'closed') return;
    state = 'closed';
    // no date said: the day this started from (a calendar day, or the date already picked in the New task sheet)
    const dueIso = r.dueIso || opts.dueIso || null;
    newTaskSheet({ title: r.title || text, dueIso, priority: r.priority, voice: { transcript: text, past: r.dueIso ? !!r.past : false, source, dayFromContext: !r.dueIso && !!opts.dueIso } });
  };

  /** Note mode: the server tidies the words (when the person's AI wording switch is on), then the person checks them. */
  async function noteReview(text) {
    state = 'understanding';
    stopRec(true);
    orb.classList.remove('listening');
    orb.disabled = true;
    doneBtn.disabled = true;
    live.textContent = `“${text}”`;
    let out = text;
    let how = 'Your exact words.';
    if (S.online) {
      status.textContent = 'Tidying…';
      try {
        const r = await api('POST', '/api/app/voice-note', { text });
        out = r.text || text;
        how = r.source === 'ai' ? 'Spelling and grammar corrected by AI. Edit anything, then add it.' : 'Your exact words (AI wording is off in My nudges).';
      } catch { how = 'Your exact words (the AI could not be reached).'; }
    }
    if (state === 'closed') return;
    state = 'closed';
    const box = h('textarea', { class: 'textarea', id: 'note-dictated', rows: '5', maxlength: '10000', 'aria-label': 'Dictated note' });
    box.value = out;
    fill(content, ...sheetHead(note.label || 'Add to notes', how),
      h('div', { class: 'sheet-body' }, box, h('p', { class: 'small muted' }, `Heard: “${text}”`)),
      h('div', { class: 'sheet-actions' },
        h('button', { type: 'button', class: 'btn text', onclick: () => close() }, 'Cancel'),
        h('button', { type: 'button', class: 'btn tonal', onclick: () => { close(); voiceSheet(opts); } }, icon('mic'), 'Again'),
        h('button', { type: 'button', class: 'btn', id: 'note-add', onclick: () => { const v = box.value.trim(); close(); if (v) note.onText(v); } }, icon('check'), 'Add')));
    autoRows(box, 10);
    box.focus();
  }

  async function understand(text) {
    if (note) return noteReview(text);
    state = 'understanding';
    stopRec(true);
    orb.classList.remove('listening');
    orb.disabled = true;
    doneBtn.disabled = true;
    live.textContent = `“${text}”`;
    const local = () => parseVoiceTask(text, nowMs());
    if (!S.online) { draft(local(), text, 'app'); return; }
    status.textContent = 'Understanding…';
    try {
      // the AI separates the task from the date words (translated to plain English); the dates are computed here
      const r = await api('POST', '/api/app/voice-parse', { text });
      if (r.unclear || !r.title) { askAgain(text); return; } // no actual task was said: never invent one
      const fromWhen = r.when ? parseVoiceTask(r.when, nowMs()) : null;
      const fromText = parseVoiceTask(text, nowMs());
      const due = fromWhen && fromWhen.dueIso ? fromWhen : fromText.dueIso && !hasDevanagari(text) ? fromText : null;
      draft({ title: r.title, dueIso: due ? due.dueIso : null, priority: r.priority || fromText.priority, past: due ? due.past : false }, text, 'ai');
    } catch {
      // AI not set up (503), failing or rate limited: fall back to the in-app parser
      const r = local();
      draft(r, text, r.understood && !hasDevanagari(text) ? 'app' : 'fallback');
    }
  }

  // Android stops listening on every pause and only restarts on a tap: show a red, muted mic that says "tap to talk"
  function pause() {
    state = 'paused';
    orb.classList.remove('listening');
    orb.classList.add('muted');
    fill(orb, icon('mic-off'));
    orb.setAttribute('aria-label', 'Microphone paused. Tap to talk');
    status.textContent = transcript() ? 'Mic paused. Tap the red mic to keep talking, or tap Done.' : 'Mic paused. Tap the red mic to talk.';
  }
  function resume() {
    if (state !== 'paused') return;
    state = 'listening';
    orb.classList.remove('muted');
    orb.classList.add('listening');
    fill(orb, icon('mic'));
    orb.setAttribute('aria-label', 'Done speaking');
    status.textContent = 'Listening… tap Done when you finish';
    startSession(); // runs inside the tap, so Android allows it
  }

  function finish() {
    if (state !== 'listening' && state !== 'paused') return;
    const text = transcript();
    if (!text) { status.textContent = 'I haven’t heard anything yet. Speak, then tap Done.'; return; }
    understand(text);
  }

  const startSession = () => {
    if (!window.isSecureContext) {
      showError('The microphone only works on a secure page. Open Nudge over https (or at http://localhost on this computer), not a plain http network address.', false);
      return;
    }
    try {
      rec = new SpeechRec();
      rec.lang = 'en-IN';
      rec.interimResults = true;
      rec.continuous = true;
      rec.maxAlternatives = 1;
    } catch {
      showError('Voice input is not available in this browser.', false);
      return;
    }
    sessions += 1;
    sessionFinals = [];
    sessionHeard = false;
    sessionStart = Date.now();
    rec.onresult = (ev) => {
      sessionHeard = true;
      // rebuilt from the whole result list each time (Android repeats earlier text inside later results)
      const fin = [];
      let inter = '';
      for (let i = 0; i < ev.results.length; i++) {
        const t = ev.results[i][0].transcript.trim();
        if (!t) continue;
        if (ev.results[i].isFinal) {
          const last = fin[fin.length - 1];
          if (last && t.toLowerCase().startsWith(last.toLowerCase())) fin[fin.length - 1] = t;
          else fin.push(t);
        } else inter += ' ' + t;
      }
      sessionFinals = fin;
      interim = inter.trim();
      show();
    };
    rec.onerror = (ev) => {
      if (state !== 'listening') return;
      if (ev.error === 'no-speech' || ev.error === 'aborted') return; // a pause: onend restarts
      if (ev.error === 'not-allowed' && sessions > 1) { pause(); return; } // a restart without a tap was refused: not a real block
      if (ev.error === 'not-allowed') {
        showError('Checking the microphone…');
        diagnoseMic().then((m) => { if (state === 'error') status.textContent = m; });
        return;
      }
      const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
      const homeScreen = ios && (navigator.standalone || window.matchMedia('(display-mode: standalone)').matches);
      const msg = {
        'service-not-allowed': ios
          ? `Voice input is turned off on this iPhone. Turn on Settings → General → Keyboard → Enable Dictation${homeScreen ? ', or open nudge.grittaai.com in the Safari app (the home-screen app may not allow voice)' : ''}, then try again.`
          : 'Voice input is turned off for this site or device. Check the browser’s microphone and voice settings.',
        'audio-capture': 'No microphone was found, or another app is using it.',
        network: 'Voice input needs an internet connection (speech is turned into text online).',
        'language-not-supported': 'This device does not support voice input in Indian English.',
      }[ev.error];
      showError(`${msg || 'Voice input stopped unexpectedly.'} (code: ${ev.error})`, ev.error !== 'audio-capture');
    };
    rec.onend = () => {
      // keep what this session heard (an unfinished phrase counts too), then keep listening until Done
      finals.push(...sessionFinals);
      if (interim) finals.push(interim);
      sessionFinals = [];
      interim = '';
      show();
      if (state !== 'listening') return;
      if (Date.now() - startedAt > VOICE_MAX_MS) { finish(); return; }
      if (tapToResume) { pause(); return; }
      quickEnds = !sessionHeard && Date.now() - sessionStart < 1000 ? quickEnds + 1 : 0;
      if (quickEnds >= 5) { showError('The microphone keeps stopping. Check it, then try again.'); return; }
      startSession();
    };
    try { rec.start(); } catch { showError('Could not start the microphone.'); }
  };
  show();
  startSession();
}

// ---------- sign-in ----------
let gisReady = false;
let gisHandler = () => {};
let googleLoading = null;
function loadGoogle() {
  if (window.google && window.google.accounts) return Promise.resolve();
  if (!googleLoading) {
    googleLoading = new Promise((resolve, reject) => {
      const s = h('script', { src: 'https://accounts.google.com/gsi/client', async: true, defer: true });
      s.onload = resolve;
      s.onerror = () => { googleLoading = null; reject(new Error('load failed')); };
      document.head.append(s);
    });
  }
  return googleLoading;
}

async function signedOut(message) {
  S.me = null;
  S.epoch += 1;
  clear($sheetRoot);
  closeSheet = null;
  setBackgroundInert(false);
  view.shellKey = null;
  renderSignIn(message);
}

async function renderSignIn(message) {
  clear($app);
  const msg = h('div', { class: 'stack' });
  const body = h('div', { class: 'stack' });
  const card = h('div', { class: 'login-card' },
    h('div', { class: 'brand' }, h('div', { class: 'logo' }, icon('bell')), h('h1', {}, 'Pushup Nudge'), h('span', { class: 'by-line' }, 'by Gritta AI'),
      h('p', { class: 'muted' }, 'Your tasks, with a WhatsApp nudge when they are due.')),
    msg, body);
  $app.append(h('main', { class: 'login-page' }, card));
  const showError = (text) => { clear(msg).append(h('div', { class: 'callout danger', role: 'alert' }, icon('alert-triangle'), h('span', {}, text))); };
  if (message) showError(message);

  let cfg;
  try { cfg = await api('GET', '/api/auth/config'); } catch (e) { showError(e.network ? 'You are offline. Connect to the internet to sign in.' : e.message); return; }

  const done = async () => { stopCountdown(); try { await boot(); } catch (e) { showError(e.message); } };
  let email = '';
  let resendAt = 0;
  let countdown = null;
  const stopCountdown = () => { if (countdown) { clearInterval(countdown); countdown = null; } };

  const renderEmail = () => {
    stopCountdown();
    const input = h('input', { id: 'login-email', class: 'input', type: 'email', inputmode: 'email', autocomplete: 'username', autocapitalize: 'none', required: true, placeholder: 'you@company.com' });
    input.value = email;
    const btn = h('button', { class: 'btn block big', type: 'submit' }, icon('mail'), 'Email me a sign-in code');
    clear(body).append(h('form', { class: 'stack',
      onsubmit: async (ev) => {
        ev.preventDefault();
        email = input.value.trim().toLowerCase();
        btn.disabled = true;
        try { await requestCode(); renderCode(); }
        catch (e) { showError(codeError(e)); }
        finally { btn.disabled = false; }
      },
    }, h('div', { class: 'field' }, h('label', { for: 'login-email' }, 'Work email'), input), btn));
    if (cfg.googleClientId) {
      body.append(h('div', { class: 'divider' }, 'or'), h('div', { class: 'gsi-holder', id: 'gsi-button' }));
      gisHandler = async (resp) => {
        try { await api('POST', '/api/auth/google', { credential: resp.credential }); await done(); }
        catch (e) { showError(e.status === 403 ? 'This Google account is not authorised.' : e.message); }
      };
      loadGoogle().then(() => {
        if (!gisReady) {
          gisReady = true;
          window.google.accounts.id.initialize({ client_id: cfg.googleClientId, callback: (r) => gisHandler(r) });
        }
        const holder = document.getElementById('gsi-button');
        if (holder) window.google.accounts.id.renderButton(holder, { theme: 'outline', size: 'large', shape: 'pill', width: 300 });
      }).catch(() => {});
    }
    if (cfg.passwordLogin) {
      body.append(h('p', { class: 'center' }, h('button', { type: 'button', class: 'link-btn', onclick: renderPassword }, 'Admin password sign-in')));
    }
    if (!cfg.emailCode && !cfg.googleClientId && !cfg.passwordLogin) showError('No sign-in method is configured.');
    input.focus();
  };

  const codeError = (e) => (e.network ? 'You are offline. Connect to the internet and try again.'
    : e.status === 429 ? 'Too many attempts, try again in a few minutes.' : e.message);

  const requestCode = async () => {
    await api('POST', '/api/auth/email-code', { email });
    resendAt = Date.now() + 30_000;
  };

  const renderCode = () => {
    clear(msg);
    const input = h('input', {
      id: 'login-code', class: 'input code-input', type: 'text', inputmode: 'numeric', autocomplete: 'one-time-code',
      pattern: '[0-9]*', maxlength: '12', 'aria-label': '6-digit code', placeholder: '••••••',
    });
    let busy = false;
    const submit = async () => {
      const code = input.value.replace(/\D/g, '').slice(0, 6);
      if (code.length !== 6 || busy) return;
      busy = true;
      try { await api('POST', '/api/auth/email-code/verify', { email, code }); await done(); }
      catch (e) { showError(e.status === 401 ? 'That code is wrong or has expired. Check it or request a new one.' : codeError(e)); input.select(); }
      finally { busy = false; }
    };
    input.addEventListener('input', () => {
      const digits = input.value.replace(/\D/g, '').slice(0, 6); // paste support: strips spaces and dashes
      if (input.value !== digits) input.value = digits;
      if (digits.length === 6) submit();
    });
    const resend = h('button', { type: 'button', class: 'link-btn', onclick: async () => {
      resend.disabled = true;
      try { await requestCode(); clear(msg).append(h('div', { class: 'callout info' }, icon('mail'), h('span', {}, 'A new code is on its way.'))); tick(); }
      catch (e) { showError(codeError(e)); tick(); }
    } });
    const tick = () => {
      const left = Math.ceil((resendAt - Date.now()) / 1000);
      resend.disabled = left > 0;
      resend.textContent = left > 0 ? `Resend in ${left}s` : 'Resend code';
      if (left <= 0) stopCountdown();
    };
    stopCountdown();
    countdown = setInterval(tick, 1000);
    tick();
    clear(body).append(
      h('form', { class: 'stack', onsubmit: (ev) => { ev.preventDefault(); submit(); } },
        h('p', { class: 'muted center', id: 'code-hint' }, 'We sent a 6-digit code to ', h('strong', {}, email), '. It expires in 10 minutes.'),
        h('div', { class: 'field' }, h('label', { for: 'login-code' }, 'Sign-in code'), input),
        h('button', { class: 'btn block big', type: 'submit' }, 'Sign in')),
      h('div', { class: 'row center' }, h('button', { type: 'button', class: 'link-btn', onclick: () => { clear(msg); renderEmail(); } }, 'Use a different email'), h('span', { class: 'spacer' }), resend));
    input.focus();
  };

  const renderPassword = () => {
    stopCountdown();
    clear(msg);
    const em = h('input', { id: 'pw-email', class: 'input', type: 'email', autocomplete: 'username', required: true });
    const pw = h('input', { id: 'pw-pass', class: 'input', type: 'password', autocomplete: 'current-password', required: true });
    const eye = h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Show password', 'aria-pressed': 'false', onclick: () => {
      const show = pw.type === 'password';
      pw.type = show ? 'text' : 'password';
      eye.setAttribute('aria-pressed', String(show));
      eye.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
    } }, icon('eye'));
    const btn = h('button', { class: 'btn block big', type: 'submit' }, 'Sign in');
    clear(body).append(
      h('form', { class: 'stack', onsubmit: async (ev) => {
        ev.preventDefault();
        btn.disabled = true;
        try { await api('POST', '/api/auth/password', { email: em.value, password: pw.value }); pw.value = ''; await done(); }
        catch (e) { showError(e.status === 429 ? 'Too many attempts, try again in a few minutes.' : e.network ? 'You are offline.' : e.message); }
        finally { btn.disabled = false; }
      } },
      h('div', { class: 'field' }, h('label', { for: 'pw-email' }, 'Admin email'), em),
      h('div', { class: 'field' }, h('label', { for: 'pw-pass' }, 'Password'), h('div', { class: 'pw-wrap' }, pw, eye)), btn),
      h('p', { class: 'center' }, h('button', { type: 'button', class: 'link-btn', onclick: renderEmail }, 'Back to email code')));
    em.focus();
  };

  if (!cfg.emailCode) { renderPassword(); if (cfg.googleClientId) { renderEmail(); } } else renderEmail();
}

// ---------- shell ----------
const view = { app: null, drawer: null, header: null, title: null, status: null, content: null, detail: null, route: null, shellKey: null, fab: null };

function route() {
  const m = /^#\/t\/([^/?]+)/.exec(location.hash);
  if (m) {
    try { return { name: 'task', id: decodeURIComponent(m[1]) }; } catch { return { name: 'home' }; } // malformed escape: go home
  }
  const nm = /^#\/nudges(?:\/(\d+))?/.exec(location.hash);
  if (nm) return { name: 'nudges', person: nm[1] ? Number(nm[1]) : null };
  const am = /^#\/admin(?:\/([a-z]+))?/.exec(location.hash);
  if (am) return { name: 'admin', tab: am[1] || 'people' };
  return { name: 'home' };
}
const layout = () => (mqLarge.matches ? 'large' : mqExpanded.matches ? 'expanded' : 'compact');

function renderAll(soft) {
  if (!S.me || !S.active) return; // a signed-out or stolen tab never rebuilds the app
  const r = route();
  const key = layout() + '|' + S.owners.map((o) => o.id + o.level + (o.avatarAt || '')).join(',') + '|' + S.ownerId + '|' + S.me.personId;
  if (!view.app || !view.app.isConnected || view.shellKey !== key) { buildShell(); view.shellKey = key; view.route = null; }
  renderStatus();
  const split = layout() === 'large' && r.name === 'task';
  view.app.classList.toggle('with-detail', split);
  const pageKey = r.name + (r.id || r.tab || r.person || '') + (split ? '|split' : '');
  if (soft && view.route === pageKey) {
    renderHomeList();
    renderDrawerCounts();
    if (r.name === 'task') { if (taskPage && taskPage.id === r.id) refreshTaskPage(r.id); else renderTask(r.id); }
    return;
  }
  view.route = pageKey;
  renderNav(r);
  if (r.name === 'admin') renderAdmin(r);
  else if (r.name === 'nudges') renderNudges(r);
  else if (r.name === 'task' && !split) renderTask(r.id);
  else {
    renderHome();
    if (split) renderTask(r.id);
    else { clear(view.detail); taskPage = null; }
  }
}
window.addEventListener('hashchange', () => { if (closeSheet) closeSheet(); if (S.me && S.active) renderAll(false); });
for (const mq of [mqExpanded, mqLarge]) mq.addEventListener('change', () => { if (S.me && S.active) { view.shellKey = null; renderAll(false); } });

function buildShell() {
  clear($app);
  const admin = isAdmin();
  view.status = h('button', { type: 'button', class: 'icon-btn', onclick: () => sync('manual') });
  view.title = h('h1', {});
  const who = h('button', { type: 'button', class: 'who', onclick: ownersSheet, 'aria-label': 'Switch list' });
  const avatarBtn = h('button', { type: 'button', class: 'icon-btn avatar-btn', 'aria-label': 'Account and settings', onclick: openMenu },
    meAvatar('sm'));
  view.who = who;
  view.header = h('header', { class: 'topbar' }, who, view.title, view.status, avatarBtn);
  view.content = h('main', { class: 'content', id: 'main', tabindex: '-1' });
  view.detail = h('aside', { class: 'detail', 'aria-label': 'Task details' });
  view.fab = h('div', { class: 'fab-stack' },
    voiceSupported && h('button', { type: 'button', class: 'fab-mic', id: 'fab-mic', 'aria-label': 'Say a task', title: 'Say a task',
      onclick: () => voiceSheet(S.homeView === 'calendar' && S.cal && S.cal.sel && S.cal.sel >= dayKey(nowMs()) ? { dueIso: dueForDay(S.cal.sel) } : {}) }, icon('mic')),
    h('button', { type: 'button', class: 'fab', id: 'fab-new', onclick: () => newTaskSheet() }, icon('plus'), h('span', {}, 'New task')));

  // navigation drawer (expanded layouts)
  view.drawerLists = h('div', { class: 'stack-0' });
  view.drawer = h('nav', { class: 'drawer', 'aria-label': 'Navigation' },
    h('div', { class: 'brand-row' }, h('div', { class: 'logo' }, icon('bell')), h('span', { class: 'brand-text' }, h('span', { class: 'title-l' }, 'Pushup Nudge'), h('span', { class: 'by-line' }, 'by Gritta AI'))),
    h('div', { class: 'drawer-new', id: 'drawer-new' },
      h('button', { type: 'button', class: 'fab', id: 'fab-new-drawer', onclick: () => newTaskSheet() }, icon('plus'), h('span', {}, 'New task')),
      voiceSupported && h('button', { type: 'button', class: 'icon-btn tonal drawer-mic', id: 'drawer-mic', 'aria-label': 'Say a task', title: 'Say a task', onclick: () => voiceSheet() }, icon('mic'))),
    h('div', { class: 'nav-label' }, 'Lists'), view.drawerLists,
    h('div', { class: 'sheet-divider' }),
    admin && h('a', { class: 'nav-item', href: '#/admin', 'data-nav': 'admin' }, icon('settings'), h('span', { class: 'nav-text' }, 'Admin')),
    h('a', { class: 'nav-item', href: '#/nudges', 'data-nav': 'nudges' }, icon('bell-ring'), h('span', { class: 'nav-text' }, 'My nudges')),
    h('div', { class: 'user-card' }, meAvatar(),
      h('span', { class: 'li-body' }, h('span', { class: 'title-s' }, S.me.name || S.me.email), h('span', { class: 'small muted' }, S.me.email)),
      h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Sign out', onclick: signOut }, icon('log-out'))));
  view.app = h('div', { class: 'app' }, view.drawer, h('div', { class: 'main-col' }, view.header, view.content, view.fab), view.detail);
  $app.append(view.app);
  const onScroll = () => view.header.classList.toggle('scrolled', window.scrollY > 4);
  window.removeEventListener('scroll', view.onScroll || (() => {}));
  view.onScroll = onScroll;
  window.addEventListener('scroll', onScroll, { passive: true });
}

function renderNav(r) {
  // drawer lists + current item
  clear(view.drawerLists);
  for (const o of S.owners) {
    const mine = o.id === myOwnerId();
    view.drawerLists.append(h('button', { type: 'button', class: 'nav-item', 'data-owner': o.id, 'aria-current': String((r.name === 'home' || r.name === 'task') && o.id === S.ownerId), onclick: () => selectOwner(o.id) },
      avatar(o), h('span', { class: 'nav-text' }, mine ? 'My tasks' : o.name),
      o.level === 'view' && h('span', { class: 'sr-only' }, 'view only'), o.level === 'view' && icon('eye', 'xs'),
      h('span', { class: 'nav-count' }, String(openCount(o.id) || ''))));
  }
  const adm = view.drawer.querySelector('[data-nav="admin"]');
  if (adm) adm.setAttribute('aria-current', r.name === 'admin' || (r.name === 'nudges' && r.person !== null) ? 'page' : 'false');
  const nud = view.drawer.querySelector('[data-nav="nudges"]');
  if (nud) nud.setAttribute('aria-current', r.name === 'nudges' && r.person === null ? 'page' : 'false');
  // top bar: on phones the title is the list switcher
  const page = r.name === 'admin' ? 'Admin' : r.name === 'nudges' ? (r.person === null ? 'My nudges' : 'Nudge settings') : null;
  const t = page || listTitle();
  view.title.textContent = t;
  const o = ownerOf(S.ownerId);
  fill(view.who, h('span', { class: 'title-l' }, t), S.owners.length > 1 && icon('chevrons-up-down', 'sm'));
  view.who.hidden = !!page;
  view.title.hidden = !page && layout() === 'compact';
  view.header.hidden = r.name === 'task' && layout() !== 'large';
  view.fab.hidden = r.name !== 'home' && !(r.name === 'task' && layout() === 'large') || S.ownerId === null || !canEditOwner(S.ownerId);
  const fab2 = view.drawer.querySelector('#drawer-new');
  if (fab2) fab2.hidden = S.ownerId === null || !canEditOwner(S.ownerId);
}
function renderDrawerCounts() {
  if (!view.drawerLists) return;
  for (const el of view.drawerLists.querySelectorAll('[data-owner]')) {
    const c = el.querySelector('.nav-count');
    if (c) c.textContent = String(openCount(Number(el.dataset.owner)) || '');
  }
}

function renderStatus() {
  if (!view.status) return;
  const n = S.outbox.length;
  const offline = !S.online;
  const text = offline ? (n ? `Offline, ${n} change${n > 1 ? 's' : ''} waiting to sync` : 'Offline')
    : S.syncing ? 'Syncing' : n ? `${n} change${n > 1 ? 's' : ''} waiting to sync` : 'All changes saved';
  const key = `${text}|${offline}|${S.syncing}|${n}`;
  if (view.status.dataset.key === key) return;
  view.status.dataset.key = key;
  view.status.setAttribute('aria-label', `${text}. Sync now`);
  view.status.title = text;
  clear(view.status).append(icon(offline ? 'cloud-off' : S.syncing ? 'refresh-cw' : 'cloud'), h('span', { class: 'status-dot ' + (offline ? 'off' : n || S.syncing ? 'wait' : 'on') }));
}

function ownersSheet() {
  if (S.owners.length <= 1) return;
  const content = h('div', {});
  const close = openSheet(content, { label: 'Lists' });
  content.append(...sheetHead('Lists', 'Your own list and the lists shared with you'),
    h('div', { class: 'list' }, S.owners.map((o) => listItem({
      lead: avatar(o), head: o.id === myOwnerId() ? 'My tasks' : o.name,
      sub: [`${openCount(o.id)} open`, o.level === 'view' ? ' · View only' : ''].join(''),
      trail: o.id === S.ownerId ? icon('check', 'sm') : null, attrs: { 'aria-current': String(o.id === S.ownerId) },
      onclick: () => { close(); selectOwner(o.id); },
    }))));
}

function openMenu() {
  const content = h('div', {});
  const close = openSheet(content, { label: 'Account' });
  content.append(
    h('div', { class: 'sheet-head' }, meAvatar(),
      h('div', { class: 'li-body' }, h('span', { class: 'title-m' }, S.me.name || S.me.email), h('span', { class: 'muted' }, S.me.email))),
    h('div', { class: 'list' },
      S.owners.length > 1 && listItem({ lead: icon('users'), head: 'Switch list', trail: icon('chevron-right', 'sm'), onclick: () => ownersSheet() }),
      listItem({ lead: icon('bell-ring'), head: 'My nudges', sub: 'Timing, quiet hours, where nudges go · test', onclick: () => { close(); location.hash = '#/nudges'; } }),
      isAdmin() && listItem({ lead: icon('settings'), head: 'Admin', sub: 'People, access and notification settings', onclick: () => { close(); location.hash = '#/admin'; } }),
      listItem({ lead: icon('refresh-cw'), head: 'Sync now', onclick: () => { close(); sync('manual'); } }),
      h('div', { class: 'sheet-divider' }),
      listItem({ lead: icon('log-out'), head: 'Sign out', onclick: () => { close(); signOut(); } })));
}

async function signOut() {
  if (S.outbox.length) {
    const ok = await new Promise((resolve) => {
      const content = h('div', {});
      const close = openSheet(content, { label: 'Unsynced changes' });
      content.append(
        ...sheetHead('Sign out with unsynced changes?', `${S.outbox.length} change${S.outbox.length > 1 ? 's have' : ' has'} not synced yet and will be lost if you sign out.`),
        h('div', { class: 'sheet-actions' },
          h('button', { type: 'button', class: 'btn text', 'data-autofocus': true, onclick: () => { close(); resolve(false); } }, 'Stay signed in'),
          h('button', { type: 'button', class: 'btn danger', onclick: () => { close(); resolve(true); } }, 'Sign out anyway')));
    });
    if (!ok) return;
  }
  try { await api('POST', '/api/auth/logout', {}); } catch (e) {
    if (e.network) { toast('You are offline. Connect to sign out.', { kind: 'error' }); return; }
  }
  await wipeLocal();
  S.tasks = new Map(); S.outbox = []; S.owners = []; S.meta = {}; S.loaded = false;
  view.app = null;
  signedOut();
}

/** Wipes everything stored for the signed-in person. Sets a new epoch first so no in-flight sync writes after the wipe. */
async function wipeLocal() {
  S.epoch += 1;
  S.wiping = true;
  try {
    clearTimeout(syncTimer);
    try { await writeChain; } catch { /* a failed write is irrelevant now */ }
    try { await idb.clearAll(); } catch { /* nothing stored */ }
    store.remove('nudge.owner');
    await wipeCaches();
  } finally {
    S.wiping = false;
  }
}

async function wipeCaches() {
  try {
    for (const k of await caches.keys()) await caches.delete(k);
    if (navigator.serviceWorker && navigator.serviceWorker.controller) navigator.serviceWorker.controller.postMessage({ type: 'PRECACHE' });
  } catch { /* no Cache API */ }
}

// ---------- home ----------
function ownerTasks() {
  return [...S.tasks.values()].filter((t) => inList(t, S.ownerId) && !t.deleted);
}

function renderHome() {
  clear(view.content);
  view.content.className = 'content';
  const viewOnly = S.ownerId !== null && !canEditOwner(S.ownerId);
  const viewSwitch = S.ownerId !== null && h('div', { class: 'view-switch' },
    h('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'View' },
      [['list', 'List', 'list-checks'], ['calendar', 'Calendar', 'calendar-days']].map(([v, l, ic]) => h('button', {
        type: 'button', role: 'radio', 'aria-checked': String(S.homeView === v), 'data-view': v,
        onclick: () => { if (S.homeView === v) return; S.homeView = v; store.set('nudge.view', v); renderHome(); },
      }, icon(ic, 'xs'), l))));
  view.content.append(h('div', { class: 'list-pane' },
    viewOnly && h('div', { class: 'pad' }, h('div', { class: 'callout info' }, icon('eye'), h('span', {}, 'View only. You can read this list but not change it.'))),
    viewSwitch,
    h('div', { id: 'home-list' })));
  renderHomeList();
}

// ---------- calendar view ----------
const WEEKDAY_LETTERS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];

/** Month grid (IST) with a dot on days that have tasks, and the selected day's tasks below it. */
function renderCalendar(box) {
  const now = nowMs();
  const todayKey = dayKey(now);
  if (!S.cal) { const p = istParts(now); S.cal = { year: p.year, month: p.month, sel: todayKey }; }
  const tasks = ownerTasks();
  const m = calendarMonth(S.cal.year, S.cal.month, tasks, now);
  const redraw = (focus) => {
    renderHomeList();
    if (focus) { const el = document.querySelector('.cal-day[aria-pressed="true"]'); if (el) el.focus(); }
  };
  const go = (d) => { const n = shiftMonth(S.cal.year, S.cal.month, d); S.cal.year = n.year; S.cal.month = n.month; redraw(false); };
  const select = (key, focus) => {
    const [y, mo] = key.split('-').map(Number);
    S.cal = { year: y, month: mo, sel: key };
    redraw(focus);
  };
  const moveBy = (days) => select(dayKey(dayKeyStart(S.cal.sel) + days * DAY_MS + 12 * 3_600_000), true);
  const grid = h('div', { class: 'cal-grid', role: 'group', 'aria-label': `${m.label}, choose a day`,
    onkeydown: (ev) => {
      const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[ev.key];
      if (step) { ev.preventDefault(); moveBy(step); }
    } },
  m.weeks.flat().map((c) => {
    const n = c.open + c.overdue + c.done;
    const dot = c.overdue ? 'overdue' : c.open ? 'open' : c.done ? 'done' : null;
    const label = `${fmtDayKey(c.key)}${c.today ? ', today' : ''}${n ? `, ${n} task${n > 1 ? 's' : ''}${c.overdue ? `, ${c.overdue} overdue` : ''}` : ', no tasks'}`;
    return h('button', {
      type: 'button', class: 'cal-day' + (c.inMonth ? '' : ' out') + (c.today ? ' today' : '') + (c.past ? ' past' : ''),
      'aria-pressed': String(c.key === S.cal.sel), 'aria-label': label, tabindex: c.key === S.cal.sel ? '0' : '-1',
      onclick: () => select(c.key, true),
    }, h('span', { class: 'cal-num' }, String(c.day)), dot ? h('span', { class: 'cal-dot ' + dot, 'aria-hidden': 'true' }) : h('span', { class: 'cal-dot none', 'aria-hidden': 'true' }));
  }));
  const dayTasks = tasksOnDay(tasks, S.cal.sel);
  // the day's tasks, as Personal and Shared when it has both (the same split as the list view)
  const dayList = (list) => {
    const mine = list.filter((t) => !isSharedTask(t));
    const shared = list.filter(isSharedTask);
    if (!mine.length || !shared.length) return h('ul', { class: 'list' }, list.map((t) => taskRow(t)));
    const part = (id, ic, title, items) => [
      h('h3', { class: 'group-head sm', id }, icon(ic, 'xs'), title, h('span', { class: 'count' }, String(items.length))),
      h('ul', { class: 'list' }, items.map((t) => taskRow(t)))];
    return h('div', { class: 'day-groups' }, part('cal-group-personal', 'user', 'Personal', mine), part('cal-group-shared', 'users', 'Shared', shared));
  };
  const editable = canEditOwner(S.ownerId);
  const canAddHere = editable && S.cal.sel >= todayKey;
  // a picked day presets the time: today = 30 minutes from now, a later day = 9:00 AM
  const addForDay = () => newTaskSheet({ dueIso: dueForDay(S.cal.sel) });
  const undated = tasks.filter((t) => !t.deleted && !t.dueAt && t.status !== 'done').length;
  const dayTitle = S.cal.sel === todayKey ? `Today · ${fmtDayKey(S.cal.sel)}` : fmtDayKey(S.cal.sel);
  box.append(...[
    h('div', { class: 'cal' },
      h('div', { class: 'cal-head' },
        h('h2', { class: 'cal-title', 'aria-live': 'polite' }, m.label),
        h('span', { class: 'spacer' }),
        S.cal.sel !== todayKey || S.cal.month !== istParts(now).month || S.cal.year !== istParts(now).year ? h('button', { type: 'button', class: 'btn text', id: 'cal-today', onclick: () => select(todayKey, true) }, 'Today') : null,
        h('button', { type: 'button', class: 'icon-btn', id: 'cal-prev', 'aria-label': 'Previous month', onclick: () => go(-1) }, icon('chevron-left')),
        h('button', { type: 'button', class: 'icon-btn', id: 'cal-next', 'aria-label': 'Next month', onclick: () => go(1) }, icon('chevron-right'))),
      h('div', { class: 'cal-grid cal-weekdays', 'aria-hidden': 'true' }, WEEKDAY_LETTERS.map((d) => h('span', {}, d))),
      grid,
      h('div', { class: 'cal-legend', 'aria-hidden': 'true' },
        h('span', {}, h('span', { class: 'cal-dot open' }), 'Due'), h('span', {}, h('span', { class: 'cal-dot overdue' }), 'Overdue'), h('span', {}, h('span', { class: 'cal-dot done' }), 'Done'))),
    h('section', { 'aria-label': dayTitle },
      h('h2', { class: 'subhead' }, dayTitle, h('span', { class: 'count' }, String(dayTasks.length || ''))),
      dayTasks.length ? dayList(dayTasks)
        : h('div', { class: 'cal-empty' }, h('p', { class: 'muted' }, 'Nothing due this day.'),
          canAddHere && h('button', { type: 'button', class: 'btn tonal', id: 'cal-add', onclick: addForDay }, icon('plus'), 'Add a task')),
      dayTasks.length > 0 && canAddHere && h('div', { class: 'cal-add-row' }, h('button', { type: 'button', class: 'btn text', id: 'cal-add', onclick: addForDay }, icon('plus'), 'Add a task on this day'))),
    undated > 0 && h('p', { class: 'cal-note small muted' }, `${undated} open task${undated > 1 ? 's have' : ' has'} no date. `,
      h('button', { type: 'button', class: 'link-btn', onclick: () => { S.homeView = 'list'; store.set('nudge.view', 'list'); renderHome(); } }, 'See them in List view')),
    h('div', { class: 'cal-end', 'aria-hidden': 'true' }),
  ].filter(Boolean)); // native append would print a skipped `cond && el` as "false"
  const sel = route().name === 'task' ? route().id : null;
  if (sel) { const row = box.querySelector(`[data-id="${CSS.escape(sel)}"] .task`); if (row) row.classList.add('selected'); }
}

/** The default due time for a calendar day: today = 30 minutes from now, a later day = 9:00 AM (IST). */
const dueForDay = (key) => (key === dayKey(nowMs()) ? soonIso() : new Date(dayKeyStart(key) + 9 * 3_600_000).toISOString());

/** Shared = shared with others, or someone else's task this person is on (vs Personal: only this list's owner). */
const isSharedTask = (t) => (t.assignees || []).length > 0 || t.ownerPersonId !== S.ownerId;

function section(key, title, tasks, cls, collapsible) {
  if (tasks.length === 0) return null;
  const open = !collapsible || S.showDone;
  const head = collapsible
    ? h('button', { type: 'button', class: 'subhead', 'aria-expanded': String(open), onclick: () => { S.showDone = !S.showDone; renderHomeList(); } },
      icon(open ? 'chevron-down' : 'chevron-right', 'sm'), title, h('span', { class: 'count' }, String(tasks.length)))
    : h('h2', { class: 'subhead' + (cls === 'overdue' ? ' error' : '') }, title, h('span', { class: 'count' }, String(tasks.length)));
  return h('section', { 'aria-label': title }, head, open && h('ul', { class: 'list' }, tasks.map((t) => taskRow(t))));
}

function homeListKey() {
  const rows = ownerTasks().map((t) => [t.id, t.title, t.status, t.priority, t.dueAt, t.snoozedUntil, t.completedAt, (t.assignees || []).join('.'),
    (t.checklist || []).map((c) => (c.done ? 1 : 0)).join(''), t.private ? 1 : 0, t.repeat ? JSON.stringify(t.repeat) : '', (t.images || []).length,
    t.version === 0 ? 1 : 0, t.updates ? `${t.updates.count}/${t.updates.unseen}/${t.updates.last ? t.updates.last.at : ''}` : ''].join('\u0001'));
  return JSON.stringify([rows, S.ownerId, S.showDone, S.homeView, S.cal, S.loaded, S.online, S.me && S.me.personId,
    route().name === 'task' ? route().id : null, Math.floor(nowMs() / 60_000), canEditOwner(S.ownerId)]);
}
function renderHomeList() {
  const box = document.getElementById('home-list');
  if (!box || !S.me) return;
  const key = homeListKey();
  if (box.dataset.key === key) return; // nothing visible changed (e.g. notes typed, or a sync that changed nothing shown)
  box.dataset.key = key;
  clear(box);
  if (!S.loaded && S.tasks.size === 0 && S.online) {
    box.append(h('div', { 'aria-hidden': 'true' }, h('div', { class: 'skeleton' }), h('div', { class: 'skeleton' }), h('div', { class: 'skeleton' })));
    return;
  }
  if (S.me.role === 'superadmin' && S.me.personId === null) {
    box.append(h('div', { class: 'empty' }, h('div', { class: 'icon-wrap' }, icon('list-checks', 'xl')), h('h2', {}, 'Create your task list'),
      h('p', {}, 'You manage Pushup Nudge as the owner. Create your own list to add tasks and get nudges too.'),
      h('button', { type: 'button', class: 'btn', id: 'create-self', onclick: createSelf }, icon('plus'), 'Create my task list')));
    if (S.ownerId === null) return;
  }
  if (S.homeView === 'calendar' && S.ownerId !== null) { renderCalendar(box); return; }
  const g = groupTasks(ownerTasks(), nowMs());
  const activeCount = g.overdue.length + g.today.length + g.upcoming.length + g.none.length;
  if (S.ownerId !== null && activeCount === 0) {
    const editable = canEditOwner(S.ownerId);
    box.append(h('div', { class: 'empty' }, h('div', { class: 'icon-wrap' }, icon('circle-check-big', 'xl')),
      h('h2', {}, g.done.length ? 'All done' : 'Nothing to do'),
      h('p', {}, editable ? 'Add a task with a due time and we will nudge you on WhatsApp before it is due.' : 'There are no open tasks in this list.'),
      editable && h('button', { type: 'button', class: 'btn tonal', onclick: () => newTaskSheet() }, icon('plus'), 'New task')));
  }
  const sel = route().name === 'task' ? route().id : null;
  // Personal (only this list's owner) and Shared (shared with others, or someone else's task you are on) as two groups,
  // each with its own date sections; one kind only = the plain list. Completed stays one folded section at the end.
  const open = (list) => groupTasks(list, nowMs());
  const openCountOf = (x) => x.overdue.length + x.today.length + x.upcoming.length + x.none.length;
  const dateSections = (x, prefix) => [
    section(prefix + 'overdue', 'Overdue', x.overdue, 'overdue'), section(prefix + 'today', 'Today', x.today, 'today'),
    section(prefix + 'upcoming', 'Upcoming', x.upcoming, 'upcoming'), section(prefix + 'none', 'No date', x.none, 'none'),
  ];
  const all = ownerTasks();
  const personal = open(all.filter((t) => !isSharedTask(t)));
  const shared = open(all.filter(isSharedTask));
  const grouped = openCountOf(personal) > 0 && openCountOf(shared) > 0;
  const blocks = grouped
    ? [
      h('h2', { class: 'group-head', id: 'group-personal' }, icon('user', 'sm'), 'Personal', h('span', { class: 'count' }, String(openCountOf(personal)))),
      ...dateSections(personal, 'p-'),
      h('h2', { class: 'group-head', id: 'group-shared' }, icon('users', 'sm'), 'Shared', h('span', { class: 'count' }, String(openCountOf(shared)))),
      ...dateSections(shared, 's-'),
    ]
    : dateSections(g, '');
  for (const s of [...blocks, section('done', 'Completed', g.done, 'done', true)]) if (s) box.append(s);
  if (sel) { const row = box.querySelector(`[data-id="${CSS.escape(sel)}"] .task`); if (row) row.classList.add('selected'); }
  if (S.ownerId !== null && canEditOwner(S.ownerId) && activeCount > 0 && !store.get('nudge.swipeHint') && !mqExpanded.matches) {
    box.append(h('p', { class: 'small muted center pad' }, 'Tip: swipe a task right to complete it, left to snooze.'));
  }
}

/** Swipe right = done, swipe left = snooze (touch only). The row follows the finger via a CSS variable (no inline style). */
function attachSwipe(wrap, row, link, t) {
  const THRESH = 88;
  let sx = null; let sy = 0; let dx = 0; let dragging = false; let swallow = false;
  const doneBg = wrap.querySelector('.swipe-bg.done');
  const snBg = wrap.querySelector('.swipe-bg.snooze');
  const set = (x) => {
    row.style.setProperty('--dx', `${x}px`);
    const p = Math.min(1, Math.abs(x) / THRESH);
    doneBg.style.setProperty('opacity', x > 0 ? String(p) : '0');
    snBg.style.setProperty('opacity', x < 0 ? String(p) : '0');
  };
  row.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' || e.button !== 0) return;
    sx = e.clientX; sy = e.clientY; dx = 0; dragging = false;
  });
  row.addEventListener('pointermove', (e) => {
    if (sx === null) return;
    const mx = e.clientX - sx; const my = e.clientY - sy;
    if (!dragging) {
      if (Math.abs(mx) > 10 && Math.abs(mx) > Math.abs(my) * 1.4) { dragging = true; row.classList.add('dragging'); try { row.setPointerCapture(e.pointerId); } catch { /* ok */ } }
      else if (Math.abs(my) > 12) { sx = null; return; }
      else return;
    }
    dx = t.status === 'done' ? Math.max(0, mx) : mx;
    set(dx);
  });
  const end = () => {
    if (sx === null) return;
    sx = null;
    if (!dragging) return;
    row.classList.remove('dragging');
    swallow = true;
    setTimeout(() => { swallow = false; }, 350);
    const go = dx;
    set(0);
    if (go > THRESH) { store.set('nudge.swipeHint', '1'); if (t.status === 'done') actOn(t.id, 'reopen'); else markDone(t.id); }
    else if (go < -THRESH && t.status !== 'done') { store.set('nudge.swipeHint', '1'); snoozeSheet(t.id); }
  };
  row.addEventListener('pointerup', end);
  row.addEventListener('pointercancel', () => { sx = null; dragging = false; row.classList.remove('dragging'); set(0); });
  link.addEventListener('click', (e) => { if (swallow) { e.preventDefault(); swallow = false; } });
}

/** Whose task it is, from this person's point of view: "Assigned by Ann", "Bob's task · you assigned it", "Shared with Bob". */
function ownerLine(t, ownerIsMe) {
  const me = S.me && S.me.email;
  const by = t.assignedBy && t.assignedBy !== me ? firstName(t.assignedByName || t.assignedBy) : null;
  if (ownerIsMe) return by ? `Assigned by ${by}` : `Shared with ${firstName(personLite(t.assignees[0]).name)}${t.assignees.length > 1 ? ` +${t.assignees.length - 1}` : ''}`;
  const owner = `${firstName(personLite(t.ownerPersonId).name)}’s task`;
  return t.assignedBy && t.assignedBy === me ? `${owner} · you assigned it` : by ? `${owner} · from ${by}` : owner;
}

function taskRow(t) {
  const now = nowMs();
  const editable = canEditTask(t);
  // a shared task shows whose it is: the owner's and the others' pictures, and "Ann's task" or "Shared with Bob"
  const isShared = (t.assignees || []).length > 0;
  const ownerIsMe = t.ownerPersonId === myOwnerId();
  // the people on a shared task, owner first (ringed), then up to 2 more and "+n"
  const peopleStack = isShared && h('span', { class: 'people-stack', role: 'img',
    'aria-label': `Owner ${personLite(t.ownerPersonId).name}; shared with ${t.assignees.map((i) => personLite(i).name).join(', ')}` },
  avatar(personLite(t.ownerPersonId), 'xs owner'),
  t.assignees.slice(0, 2).map((i) => avatar(personLite(i), 'xs')),
  t.assignees.length > 2 && h('span', { class: 'avatar xs more' }, `+${t.assignees.length - 2}`));
  const done = t.status === 'done';
  const chip = t.dueAt && !done ? dueChip(t.dueAt, now) : null;
  const prog = checklistProgress(t);
  const today = chip && !chip.overdue && Date.parse(t.dueAt) - now < 86_400_000;
  const meta = [
    chip && h('span', { class: 'meta' + (chip.overdue ? ' overdue' : today ? ' today' : '') }, icon(chip.overdue ? 'alarm-clock' : 'calendar'), chip.text),
    t.dueAt && done && h('span', { class: 'meta' }, icon('check'), `Done ${t.completedAt ? fmtDateTime(Date.parse(t.completedAt), now) : ''}`.trim()),
    isSnoozed(t, now) && h('span', { class: 'meta' }, icon('alarm-clock'), `Snoozed · ${fmtTime(Date.parse(t.snoozedUntil))}`),
    prog && h('span', { class: 'meta' }, icon('list-checks'), `${prog.done}/${prog.total}`),
    (t.images || []).length > 0 && h('span', { class: 'meta' }, icon('image'), String(t.images.length)),
    t.updates && t.updates.count > 0 && h('span', { class: 'meta' + (t.updates.unseen ? ' upd-new' : '') }, icon('message-circle'),
      `${t.updates.count} update${t.updates.count === 1 ? '' : 's'}${t.updates.unseen ? ` · ${t.updates.unseen} new` : ''}`),
    t.repeat && h('span', { class: 'meta' }, icon('repeat'), repeatLabel(t.repeat)),
    t.private && h('span', { class: 'meta' }, icon('lock'), 'Private'),
    t.createdVia && h('span', { class: 'meta src-meta', title: sourceText(t.createdVia, t.requestedBy) }, icon('sparkles'), t.requestedBy ? `${t.createdVia} · ${firstName(t.requestedBy)}` : t.createdVia),
    t.notifyTarget === 'group' && h('span', { class: 'meta' }, icon('send'), groupLabel(t.notifyGroupId)),
    t.notifyTarget === 'dm' && h('span', { class: 'meta' }, icon('message-circle'), 'Personal'),
    // a shared task says whose it is: "Ann's task" when someone else owns it, "Shared with Bob +1" when you do
    isShared && h('span', { class: 'meta owner-meta' }, icon(ownerIsMe ? 'users' : 'user'), ownerLine(t, ownerIsMe)),
    (t.priority === 'high' || t.priority === 'urgent') && h('span', { class: 'meta' }, icon('flag', `p-${t.priority}-c`), cap(t.priority)),
    t.version === 0 && h('span', { class: 'meta' }, icon('cloud-off'), 'Not synced'),
  ];
  const href = '#/t/' + encodeURIComponent(t.id);
  const link = h('a', { class: 'task-main', href },
    h('span', { class: 'task-title' }, t.title), meta.some(Boolean) && h('span', { class: 'task-meta' }, meta),
    t.updates && t.updates.last && !done && h('span', { class: 'task-last-update' }, `${firstName(t.updates.last.authorName)}: ${t.updates.last.body.replace(/\s+/g, ' ')}`),
    h('span', { class: 'sr-only' }, `${t.priority} priority${done ? ', completed' : ''}`));
  const row = h('div', { class: `task p-${t.priority}` + (done ? ' is-done' : '') },
    h('span', { class: 'ring', 'aria-hidden': 'true' }, icon('check', 'xs')),
    link,
    h('span', { class: 'task-actions' },
      peopleStack,
      editable && !done && h('button', { type: 'button', class: 'icon-btn hover-act', 'aria-label': `Snooze: ${t.title}`, title: 'Snooze', onclick: () => snoozeSheet(t.id) }, icon('alarm-clock', 'sm')),
      editable && h('button', { type: 'button', class: 'icon-btn hover-act', 'aria-label': done ? `Reopen: ${t.title}` : `Mark done: ${t.title}`, title: done ? 'Reopen' : 'Mark done',
        onclick: () => (done ? actOn(t.id, 'reopen') : markDone(t.id)) }, icon(done ? 'rotate-ccw' : 'circle-check-big', 'sm')),
      h('button', { type: 'button', class: 'icon-btn', 'aria-label': `More actions: ${t.title}`, disabled: !editable, onclick: () => taskActions(t.id) }, icon('ellipsis-vertical'))));
  const wrap = h('li', { class: 'task-wrap', 'data-id': t.id },
    h('div', { class: 'swipe-bg done', 'aria-hidden': 'true' }, icon(done ? 'rotate-ccw' : 'circle-check-big'), done ? 'Reopen' : 'Done'),
    h('div', { class: 'swipe-bg snooze', 'aria-hidden': 'true' }, 'Snooze', icon('alarm-clock')),
    row);
  if (editable) attachSwipe(wrap, row, link, t);
  return wrap;
}

async function createSelf() {
  if (!S.active) return;
  try {
    await api('POST', '/api/people/self', {});
    S.me = await api('GET', '/api/me');
    S.meta.me = S.me;
    persist({ meta: { me: S.me } });
    store.set('nudge.owner', '');
    S.forceFull = true;
    await sync('self');
    S.ownerId = null;
    chooseOwner();
    view.shellKey = null;
    renderAll(false);
    toast('Your task list is ready');
  } catch (e) { toast(e.network ? 'You are offline.' : e.message, { kind: 'error' }); }
}

// ---------- task detail (page on phones, pane on large screens) ----------
let taskPage = null; // { id, refs, editable, mount }

function renderTask(id) {
  const split = layout() === 'large';
  const mount = split ? view.detail : view.content;
  clear(mount);
  if (!split) view.content.className = 'content page';
  taskPage = null;
  const t = S.tasks.get(id);
  const backBtn = h('a', { class: 'icon-btn', href: '#/', 'aria-label': split ? 'Close details' : 'Back to tasks' }, icon(split ? 'x' : 'arrow-left'));
  if (!t) {
    mount.append(h('div', { class: 'page-head' }, backBtn), S.loaded || !S.online
      ? h('div', { class: 'empty' }, h('div', { class: 'icon-wrap' }, icon('info', 'xl')), h('h2', {}, 'Task not found'), h('p', {}, 'It may have been deleted, or it is not shared with you.'),
        h('a', { class: 'btn tonal', href: '#/' }, 'Back to tasks'))
      : h('div', { 'aria-hidden': 'true' }, h('div', { class: 'skeleton' }), h('div', { class: 'skeleton' })));
    return;
  }
  const editable = canEditTask(t);
  const refs = {};
  const owner = ownerOf(t.ownerPersonId) || personLite(t.ownerPersonId);
  refs.save = h('span', { class: 'save-state', 'aria-live': 'polite' });

  const title = h('textarea', { class: 'title-input', rows: '1', maxlength: '200', 'aria-label': 'Title', disabled: !editable });
  title.value = t.title;
  title.addEventListener('input', () => { autoRows(title); if (title.value.trim()) editTask(id, { title: title.value.trim() }); });
  title.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); title.blur(); } });
  title.addEventListener('blur', () => { if (!title.value.trim()) title.value = S.tasks.get(id).title; });
  refs.title = title;

  refs.status = [['todo', 'To do'], ['in_progress', 'In progress'], ['done', 'Done']].map(([v, l]) =>
    h('button', { type: 'button', role: 'radio', 'data-v': v, disabled: !editable, onclick: () => setStatus(id, v) }, h('span', { class: 'check-ic' }, icon('check', 'xs')), l));

  refs.dueVal = h('span', { class: 'li-val' });
  refs.prioVal = h('span', { class: 'li-val' });
  refs.prioIcon = h('span', {});
  refs.snoozeVal = h('span', { class: 'li-val' });
  refs.repeatVal = h('span', { class: 'li-val' });
  refs.notifyVal = h('span', { class: 'li-val' });
  refs.peopleLead = h('span', { class: 'avatar-stack' });
  refs.peopleVal = h('span', { class: 'li-val' });
  refs.privIn = h('input', { id: 'task-private', class: 'switch', type: 'checkbox', role: 'switch', 'aria-label': 'Private task', disabled: !editable || !canSetPrivate(t.ownerPersonId),
    onchange: (ev) => { editTask(id, { private: ev.target.checked }); toast(ev.target.checked ? 'Private: only you and people on it can see it' : 'No longer private'); } });
  refs.privSub = h('span', { class: 'li-val' });
  const prop = (lead, label, val, onclick) => listItem({ lead, head: label, sub: val, onclick: editable ? onclick : undefined, trail: editable ? icon('chevron-right', 'sm') : null });

  const notes = h('textarea', { class: 'textarea', id: 'notes', maxlength: '10000', placeholder: 'Add notes…', 'aria-label': 'Notes', disabled: !editable });
  notes.value = t.notes;
  notes.addEventListener('input', () => editTask(id, { notes: notes.value }));
  refs.notes = notes;
  // the history timeline waits while you type; catch it up when you leave the field
  const catchUp = () => setTimeout(() => refreshTaskPage(id), 0);
  notes.addEventListener('blur', catchUp);
  title.addEventListener('blur', catchUp);

  refs.photos = h('div', { class: 'photos-block' });
  refs.checklist = h('div', {});
  refs.clAdd = h('input', { type: 'text', maxlength: '300', placeholder: 'Add a step', 'aria-label': 'New checklist item', disabled: !editable,
    onkeydown: (ev) => {
      if (ev.key !== 'Enter') return;
      ev.preventDefault();
      const text = refs.clAdd.value.trim();
      const cur = S.tasks.get(id);
      if (!text || cur.checklist.length >= MAX_CHECKLIST) return;
      editTask(id, { checklist: [...cur.checklist, { id: crypto.randomUUID(), text, done: false }] });
      refs.clAdd.value = '';
      renderChecklist(id, refs, true);
    } });
  refs.clAddRow = h('label', { class: 'cl-add' }, icon('plus'), refs.clAdd);
  refs.clNote = h('span', { class: 'small muted' });
  refs.activity = h('ul', { class: 'timeline' });

  const more = h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Delete task', title: 'Delete task', disabled: !canDeleteTask(t),
    onclick: () => confirmDelete(id, () => { location.hash = '#/'; }) }, icon('trash-2'));
  // tabs: Updates (posts with author and time) | Details (everything else) | Activity (the change log)
  const remembered = lastTab.id === id ? lastTab.tab : null;
  const startTab = remembered || (t.updates && t.updates.count > 0 ? 'updates' : 'details');
  refs.feed = h('div', { class: 'upd-feed' });
  refs.updCount = h('span', { class: 'tab-count' });
  refs.panelUpdates = h('div', { class: 'tab-panel stack', id: 'panel-updates', role: 'tabpanel', 'aria-labelledby': 'tab-updates' }, !t.repeatOf && updateComposer(id), refs.feed);
  const TAB_ORDER = ['updates', 'details', 'activity'];
  const showTab = (k) => {
    lastTab = { id, tab: k };
    refs.tabBtns.forEach((b) => b.setAttribute('aria-selected', String(b.id === 'tab-' + k)));
    for (const p of mount.querySelectorAll('.tab-panel')) p.hidden = p.id !== 'panel-' + k;
    if (k === 'updates') { markUpdatesSeen(id); drawFeed(id); }
  };
  // swipe left/right to move between tabs: the page follows the finger, the next tab slides in beside it, and on
  // release it settles on the new tab (a long or fast swipe) or springs back
  const tabSwipe = (() => {
    let g = null; // { x, y, t, lock: null | 'x', cur, curKey, nbr, nbrKey, w, dx }
    const EASE = 'transform .26s cubic-bezier(.2,.8,.2,1)';
    const panel = (k) => mount.querySelector('#panel-' + k);
    const clean = (el) => { if (el) { el.style.transition = ''; el.style.transform = ''; el.classList.remove('tab-peek'); } };
    const place = (el, x) => { el.style.transform = `translate3d(${x}px, 0, 0)`; };
    const setNbr = (key) => {
      if (g.nbrKey === key) return;
      if (g.nbr) { clean(g.nbr); g.nbr.hidden = true; }
      g.nbrKey = key;
      g.nbr = key ? panel(key) : null;
      if (g.nbr) { g.nbr.hidden = false; g.nbr.classList.add('tab-peek'); }
    };
    return {
      start: (ev) => {
        g = null;
        const tch = ev.touches[0];
        const el = ev.target instanceof Element ? ev.target : null;
        // not from text fields, horizontally scrolling strips, sheets, or the screen edges (the system Back gesture)
        if (ev.touches.length !== 1 || !tch || tch.clientX < 24 || tch.clientX > window.innerWidth - 24) return;
        if (el && el.closest('input, textarea, select, .photo-strip, [contenteditable="true"], .backdrop, .sheet, .drawer, .toast')) return;
        g = { x: tch.clientX, y: tch.clientY, t: Date.now(), lock: null, dx: 0, nbr: null, nbrKey: undefined };
      },
      move: (ev) => {
        if (!g) return;
        const tch = ev.touches[0];
        if (!tch) return;
        const dx = tch.clientX - g.x, dy = tch.clientY - g.y;
        if (!g.lock) {
          if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) { g = null; return; } // a vertical scroll
          if (Math.abs(dx) < 10) return;
          g.lock = 'x';
          g.curKey = lastTab.id === id ? lastTab.tab : startTab;
          g.cur = panel(g.curKey);
          g.w = (g.cur && g.cur.parentElement.clientWidth) || window.innerWidth;
          if (!g.cur) { g = null; return; }
        }
        const i = TAB_ORDER.indexOf(g.curKey);
        setNbr(TAB_ORDER[i + (dx < 0 ? 1 : -1)] || null);
        // past the first or last tab: a little give, then it springs back
        g.dx = g.nbr ? dx : dx / 3;
        place(g.cur, g.dx);
        if (g.nbr) place(g.nbr, g.dx + (dx < 0 ? g.w : -g.w));
      },
      end: () => {
        if (!g || g.lock !== 'x') { g = null; return; }
        const s0 = g;
        g = null;
        const speed = Math.abs(s0.dx) / Math.max(1, Date.now() - s0.t);
        const go = !!s0.nbr && (Math.abs(s0.dx) > s0.w * 0.25 || (speed > 0.45 && Math.abs(s0.dx) > 30));
        const dir = s0.dx < 0 ? -1 : 1;
        for (const el of [s0.cur, s0.nbr]) if (el) el.style.transition = EASE;
        requestAnimationFrame(() => {
          if (go) { place(s0.cur, dir * s0.w); place(s0.nbr, 0); }
          else { place(s0.cur, 0); if (s0.nbr) place(s0.nbr, -dir * s0.w); }
        });
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clean(s0.cur); clean(s0.nbr);
          if (go) { showTab(s0.nbrKey); refs.tabBar.scrollIntoView({ block: 'nearest' }); }
          else if (s0.nbr) s0.nbr.hidden = true;
        };
        (go ? s0.nbr : s0.cur).addEventListener('transitionend', finish, { once: true });
        setTimeout(finish, 320); // in case the transition never fires
      },
    };
  })();
  refs.tabBtns = [['updates', 'Updates'], ['details', 'Details'], ['activity', 'Activity']].map(([k, l]) =>
    h('button', { type: 'button', role: 'tab', id: 'tab-' + k, 'aria-controls': 'panel-' + k, onclick: () => showTab(k) }, l, k === 'updates' && refs.updCount));
  refs.tabBar = h('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Task sections' }, refs.tabBtns);
  fill(mount,
    h('div', { class: 'page-head' }, backBtn, h('span', { class: 'spacer' }), refs.save, more),
    h('div', { class: 'detail-body' },
      !editable && h('div', { class: 'callout info' }, icon('eye'), h('span', {}, 'View only. You can read this task but not change it.')),
      t.repeatOf && h('div', { class: 'callout info' }, icon('repeat'), h('span', {}, 'A completed occurrence of a repeating task. ',
        S.tasks.has(t.repeatOf) && h('a', { href: '#/t/' + encodeURIComponent(t.repeatOf) }, 'Open the repeating task'))),
      title,
      h('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Status' }, refs.status),
      refs.tabBar,
      h('div', { class: 'tab-viewport' }, refs.panelUpdates,
      h('div', { class: 'tab-panel detail-panel', id: 'panel-details', role: 'tabpanel', 'aria-labelledby': 'tab-details' },
      h('div', { class: 'card prop-list' },
        prop(icon('calendar'), 'Due', refs.dueVal, () => dueSheet(S.tasks.get(id).dueAt, (iso) => editTask(id, { dueAt: iso, ...(iso === null && { repeat: null }) }))),
        !t.repeatOf && prop(icon('repeat'), 'Repeat', refs.repeatVal, () => repeatSheet(id)),
        !t.repeatOf && prop(icon('send'), 'Nudges go to', refs.notifyVal, () => notifySheet(id)),
        prop(refs.prioIcon, 'Priority', refs.prioVal, () => prioritySheet(S.tasks.get(id).priority, (p) => editTask(id, { priority: p }))),
        prop(icon('alarm-clock'), 'Snooze', refs.snoozeVal, () => snoozeSheet(id)),
        prop(refs.peopleLead, 'People', refs.peopleVal, () => peopleSheet(id)),
        h('label', { class: 'list-item two private-row', for: 'task-private' }, h('span', { class: 'li-lead' }, icon('lock')),
          h('span', { class: 'li-body' }, h('span', { class: 'li-head' }, 'Private'), h('span', { class: 'li-sub' }, refs.privSub)), h('span', { class: 'li-trail' }, refs.privIn)),
        listItem({ lead: owner ? avatar(owner, 'sm') : h('span', { class: 'avatar sm' }, '?'), head: 'List', sub: h('span', { class: 'li-val' }, owner ? (owner.id === myOwnerId() ? 'My tasks' : owner.name) : 'Unknown') }),
        t.assignedBy && listItem({ lead: icon('send'), head: 'Assigned by', sub: h('span', { class: 'li-val' },
          `${t.assignedBy === (S.me && S.me.email) ? 'You' : t.assignedByName || t.assignedBy.split('@')[0]}${t.assignedAt ? ` · ${fmtDateTime(Date.parse(t.assignedAt), nowMs())}` : ''}`) }),
        listItem({ lead: icon(t.createdVia ? 'sparkles' : 'user'), head: 'Created by', sub: h('span', { class: 'li-val' },
          `${t.createdBy === (S.me && S.me.email) ? 'You' : t.createdByName || (t.createdBy || '').split('@')[0] || 'Someone'}${t.createdVia ? ` · via ${t.createdVia}` : ''} · ${fmtDateTime(Date.parse(t.createdAt), nowMs())}`) }),
        t.requestedBy && listItem({ lead: icon('message-circle'), head: 'Asked by', sub: h('span', { class: 'li-val' }, `${t.requestedBy} · as reported by the AI, not checked`) })),
      h('div', {}, h('div', { class: 'block-label' }, icon('pencil', 'sm'), 'Notes', h('span', { class: 'spacer' }),
        editable && voiceSupported && h('button', { type: 'button', class: 'icon-btn tonal', id: 'notes-mic', 'aria-label': 'Dictate a note', title: 'Dictate a note',
          onclick: () => voiceSheet({ note: { onText: (txt) => appendToNotes(id, txt, notes) } }) }, icon('mic', 'sm'))),
        notes, refs.photos),
      h('div', {}, h('div', { class: 'block-label' }, icon('list-checks', 'sm'), 'Checklist', h('span', { class: 'spacer' }), refs.clNote),
        h('div', { class: 'card' }, refs.checklist, refs.clAddRow))),
      h('div', { class: 'tab-panel', id: 'panel-activity', role: 'tabpanel', 'aria-labelledby': 'tab-activity' }, h('div', { class: 'card' }, refs.activity)))),
    // no big Snooze / Mark as done buttons (too easy to tap by accident): swipe the task in the list, or use the status bar or the ⋮ menu
  );
  taskPage = { id, refs, editable, mount, tabSwipe };
  installTabSwipe();
  showTab(startTab);
  refreshTaskPage(id, true);
  autoRows(title);
  loadActivity(id, refs);
  loadUpdates(id);
  if (!split) window.scrollTo(0, 0);
}

function setStatus(id, v) {
  const t = S.tasks.get(id);
  if (!t || t.status === v) return;
  if (v === 'done') return markDone(id);
  if (t.status === 'done') {
    actOn(id, 'reopen');
    if (v === 'in_progress') editTask(id, { status: 'in_progress' });
    return;
  }
  editTask(id, { status: v });
}

function checklistItemSheet(id, item, i, total, refs) {
  const content = h('div', {});
  const close = openSheet(content, { label: 'Checklist item' });
  const save = (items) => { close(); editTask(id, { checklist: items }); renderChecklist(id, refs); };
  const list = () => S.tasks.get(id).checklist.slice();
  content.append(...sheetHead(item.text || 'Checklist item'),
    h('div', { class: 'list' },
      i > 0 && listItem({ lead: icon('arrow-up'), head: 'Move up', onclick: () => { const a = list(); [a[i - 1], a[i]] = [a[i], a[i - 1]]; save(a); } }),
      i < total - 1 && listItem({ lead: icon('arrow-down'), head: 'Move down', onclick: () => { const a = list(); [a[i + 1], a[i]] = [a[i], a[i + 1]]; save(a); } }),
      listItem({ lead: icon('trash-2'), head: 'Delete step', cls: 'danger', onclick: () => save(list().filter((c) => c.id !== item.id)) })));
}

function renderChecklist(id, refs, focusLast) {
  const t = S.tasks.get(id);
  const editable = taskPage && taskPage.editable;
  clear(refs.checklist);
  t.checklist.forEach((item, i) => {
    const input = h('input', { class: 'cl-input', type: 'text', maxlength: '300', 'aria-label': `Step ${i + 1}`, disabled: !editable });
    input.value = item.text;
    input.addEventListener('input', () => {
      const cur = S.tasks.get(id).checklist.map((c) => (c.id === item.id ? { ...c, text: input.value } : c));
      editTask(id, { checklist: cur });
    });
    refs.checklist.append(h('div', { class: 'cl-item' + (item.done ? ' checked' : '') },
      h('button', { type: 'button', class: 'cl-check', 'aria-pressed': String(item.done), 'aria-label': item.done ? 'Mark step not done' : 'Mark step done', disabled: !editable,
        onclick: () => { editTask(id, { checklist: S.tasks.get(id).checklist.map((c) => (c.id === item.id ? { ...c, done: !c.done } : c)) }); renderChecklist(id, refs); } },
      h('span', { class: 'box' }, icon('check', 'xs'))),
      input,
      editable && h('button', { type: 'button', class: 'icon-btn', 'aria-label': `Options for step ${i + 1}`, onclick: () => checklistItemSheet(id, item, i, t.checklist.length, refs) }, icon('ellipsis-vertical', 'sm'))));
  });
  const full = t.checklist.length >= MAX_CHECKLIST;
  refs.clAddRow.hidden = full || !editable;
  refs.clNote.textContent = full ? `Full (${MAX_CHECKLIST} steps)` : t.checklist.length ? `${t.checklist.filter((c) => c.done).length} of ${t.checklist.length}` : '';
  if (focusLast) refs.clAdd.focus();
}

/** Brings the visible controls in line with the stored task. Text fields are only touched when not focused. */
/** The People row: avatars and names of everyone on the task (owner first). */
function drawPeople(t, refs) {
  const ids = [t.ownerPersonId, ...(t.assignees || [])];
  fill(refs.peopleLead, ids.slice(0, 2).map((i) => avatar(personLite(i), 'sm')));
  refs.peopleVal.textContent = ids.length === 1 ? `Only ${ids[0] === myOwnerId() ? 'you' : firstName(personLite(ids[0]).name)}${canEditTask(t) ? ' · tap to share' : ''}`
    : ids.map((i, k) => `${i === myOwnerId() ? 'You' : firstName(personLite(i).name)}${k === 0 ? ' (owner)' : ''}`).join(', ');
}

/** Who is on the task: everyone listed gets it in their own list and their own WhatsApp nudge. */
function peopleSheet(id) {
  const t = S.tasks.get(id);
  if (!t || !canEditTask(t)) return;
  const team = (S.meta.team || []).filter((p) => p.id !== t.ownerPersonId);
  const chosen = new Set(t.assignees || []);
  let query = '';
  const content = h('div', {});
  const close = openSheet(content, { label: 'People on this task', keepOpen: true });
  const list = h('div', { class: 'list people-pick', role: 'group', 'aria-label': 'Team members' });
  const draw = () => {
    const q = query.trim().toLowerCase();
    fill(list,
      listItem({ lead: avatar(personLite(t.ownerPersonId)), head: personLite(t.ownerPersonId).name, sub: 'Owner', trail: icon('check', 'sm'), cls: 'owner-row' }),
      team.filter((p) => !q || p.name.toLowerCase().includes(q)).map((p) => listItem({
        lead: avatar(p), head: p.name + (p.id === myOwnerId() ? ' (you)' : ''), trail: chosen.has(p.id) ? icon('circle-check-big', 'sm') : h('span', { class: 'pick-empty' }),
        attrs: { role: 'checkbox', 'aria-checked': String(chosen.has(p.id)) },
        onclick: () => { if (chosen.has(p.id)) chosen.delete(p.id); else chosen.add(p.id); draw(); },
      })),
      !team.length && h('p', { class: 'small muted card-pad' }, S.online ? 'No one else in the team yet.' : 'Connect to the internet once to load the team.'));
  };
  content.append(...sheetHead('People on this task', 'Everyone here sees the task and gets their own WhatsApp nudge'),
    h('div', { class: 'sheet-body' },
      h('label', { class: 'search' }, icon('search', 'sm'), h('input', { type: 'search', placeholder: 'Search the team', 'aria-label': 'Search the team', oninput: (ev) => { query = ev.target.value; draw(); } })),
      list),
    h('div', { class: 'sheet-actions' },
      h('button', { type: 'button', class: 'btn text', onclick: close }, 'Cancel'),
      h('button', { type: 'button', class: 'btn', id: 'people-save', onclick: () => {
        const next = [...chosen];
        close();
        if (next.join() !== (t.assignees || []).join()) { editTask(id, { assignees: next }); toast(next.length ? 'Shared' : 'No longer shared'); }
      } }, 'Save')));
  draw();
}

function refreshTaskPage(id, force) {
  if (!taskPage || taskPage.id !== id) return;
  const t = S.tasks.get(id);
  const { refs } = taskPage;
  if (!t) { renderTask(id); return; }
  const focused = document.activeElement;
  const setIfIdle = (el, value) => { if (el !== focused && el.value !== value) el.value = value; };
  setIfIdle(refs.title, t.title);
  setIfIdle(refs.notes, t.notes);
  refs.status.forEach((b) => b.setAttribute('aria-checked', String(b.dataset.v === t.status)));
  const now = nowMs();
  if (t.dueAt) {
    const ms = Date.parse(t.dueAt);
    refs.dueVal.textContent = `${fmtDateTime(ms, now)} · ${fmtRelative(ms, now)}`;
    refs.dueVal.classList.toggle('overdue', ms < now && t.status !== 'done');
  } else { refs.dueVal.textContent = 'No due date · no nudges'; refs.dueVal.classList.remove('overdue'); }
  refs.prioVal.textContent = cap(t.priority);
  if (refs.repeatVal) refs.repeatVal.textContent = t.repeat ? repeatLabel(t.repeat) : 'Does not repeat';
  if (refs.notifyVal) refs.notifyVal.textContent = notifyLabel(t);
  if (refs.prioIcon.dataset.p !== t.priority) { refs.prioIcon.dataset.p = t.priority; clear(refs.prioIcon).append(icon('flag', `p-${t.priority}-c`)); }
  const snoozed = isSnoozed(t, now);
  refs.snoozeVal.textContent = snoozed ? `Until ${fmtDateTime(Date.parse(t.snoozedUntil), now)}` : t.status === 'done' ? 'Completed' : 'Not snoozed';
  refs.privIn.checked = !!t.private;
  refs.privSub.textContent = t.private ? 'Only the people on it and the superadmin can see it' : canSetPrivate(t.ownerPersonId) ? 'Off: others with access to this list can see it' : 'Off';
  const peopleKey = [t.ownerPersonId, ...(t.assignees || [])].join('.');
  if (refs.peopleKey !== peopleKey) { refs.peopleKey = peopleKey; drawPeople(t, refs); }
  const photoKey = JSON.stringify((t.images || []).map((i) => [i.id, !!pendingPhoto(S.outbox, i.id)])) + '|' + canEditTask(t);
  if (force || refs.photoKey !== photoKey) {
    refs.photoKey = photoKey;
    const imgs = t.images || [];
    const srcOf = (img) => photoSrc(id, img);
    fill(refs.photos, photoStrip({ images: imgs, srcOf, editable: canEditTask(t), inputId: 'task-photo-file', onAdd: (files) => addPhotos(id, files),
      onOpen: (i) => photoViewer(imgs, i, srcOf, canEditTask(t) ? (img) => removePhoto(id, img.id) : null) }));
  }
  const clKey = JSON.stringify(t.checklist || []) + '|' + canEditTask(t);
  if (force || (refs.clKey !== clKey && !refs.checklist.contains(focused))) { refs.clKey = clKey; renderChecklist(id, refs); }
  updateTaskPageState(id);
  // the timeline follows the server version: reload it when a sync brought a newer one, but not while typing
  const typing = focused === refs.title || focused === refs.notes;
  if (!force && !typing && S.online && !pendingFor(id) && t.version > 0 && taskPage.activityVersion !== t.version) loadActivity(id, refs);
}

function updateTaskPageState(id) {
  if (!taskPage || taskPage.id !== id) return;
  const pending = S.outbox.length > 0;
  const el = taskPage.refs.save;
  el.className = 'save-state' + (pending ? ' pending' : '');
  const text = !S.online ? (pending ? 'Offline · will sync' : 'Offline') : pending || S.syncing ? 'Saving…' : 'Saved';
  if (el.dataset.key === text) return;
  el.dataset.key = text;
  clear(el).append(icon(!S.online ? 'cloud-off' : pending || S.syncing ? 'refresh-cw' : 'cloud', 'xs'), text);
}

const ACTIVITY = {
  create: ['plus', 'Created'], done: ['circle-check-big', 'Marked done'], reopen: ['rotate-ccw', 'Reopened'], snooze: ['alarm-clock', 'Snoozed'],
  unsnooze: ['bell', 'Snooze cleared'], delete: ['trash-2', 'Deleted'], undelete: ['rotate-ccw', 'Restored'], update: ['pencil', 'Edited'],
  repeat_done: ['circle-check-big', 'Done'], repeat_skip: ['repeat', 'Missed'], repeat_undo: ['rotate-ccw', 'Done undone'],
  image_add: ['image', 'Added a photo'], image_remove: ['image', 'Removed a photo'], handover: ['user', 'Handed over'],
};
function activityText(a) {
  const d = a.details || {};
  const when = (iso) => fmtDateTime(Date.parse(iso), nowMs());
  if (a.action === 'handover' && d.to) return `Handed over to ${firstName(personLite(d.to).name)}`;
  if (a.action === 'repeat_done') return d.next ? `Done for ${when(d.occurrence)} · next ${when(d.next)}` : `Done for ${when(d.occurrence)}`;
  if (a.action === 'repeat_skip') return `Missed ${when(d.missed)} · moved to ${when(d.next)}`;
  if (a.action === 'repeat_undo') return `Done undone · back to ${when(d.occurrence)}`;
  if (a.action === 'done' && d.fromRepeat) return `Done (repeating task, ${when(d.occurrence)})`;
  if (a.action === 'update' && d.changes && d.changes.repeat && (d.fields || []).length === 1) return d.changes.repeat.to ? `Repeats: ${repeatLabel(d.changes.repeat.to)}` : 'Stopped repeating';
  if (a.action === 'update' && d.assignees && (d.fields || []).length === 1) {
    const names = (ids) => ids.map((i) => firstName(personLite(i).name)).join(', ');
    return [d.assignees.added.length && `Added ${names(d.assignees.added)}`, d.assignees.removed.length && `Removed ${names(d.assignees.removed)}`].filter(Boolean).join(' · ');
  }
  if (a.action === 'update' && d.changes && d.changes.private && (d.fields || []).length === 1) return d.changes.private.to ? 'Made private' : 'Made public';
  if (a.action === 'update') return `Edited ${(d.fields || []).map((f) => (f === 'assignees' ? 'people' : f)).join(', ') || 'task'}`;
  if (a.action === 'snooze' && d.changes && d.changes.snoozedUntil && d.changes.snoozedUntil.to) {
    return `Snoozed until ${fmtDateTime(Date.parse(d.changes.snoozedUntil.to), nowMs())}`;
  }
  return (ACTIVITY[a.action] || [null, a.action])[1];
}
async function loadActivity(id, refs) {
  if (taskPage && taskPage.id === id) taskPage.activityVersion = S.tasks.get(id)?.version;
  const msg = (text) => clear(refs.activity).append(h('li', { class: 'muted' }, text));
  if (!S.online || S.tasks.get(id)?.version === 0) { msg('Activity is available when online.'); return; }
  try {
    const list = await api('GET', `/api/app/tasks/${encodeURIComponent(id)}/activity`);
    if (!taskPage || taskPage.id !== id) return;
    clear(refs.activity);
    if (!list.length) msg('No activity yet.');
    for (const a of list) {
      refs.activity.append(h('li', {}, h('span', { class: 'tl-icon' }, icon((ACTIVITY[a.action] || ['info'])[0])),
        h('span', { class: 'li-body' }, h('span', {}, activityText(a)), h('span', { class: 'small muted' }, `${a.actor} · ${fmtDateTime(Date.parse(a.at), nowMs())}`),
          a.details && (a.details.source || a.details.requestedBy) && sourceTag(a.details.source, a.details.requestedBy))));
    }
  } catch {
    msg('Activity is available when online.');
  }
}

// ---------- admin ----------
/** After a profile change (photo): reload the people list so every avatar updates. */
async function refreshOwners() {
  try { S.owners = await api('GET', '/api/app/owners'); persist({ owners: { replace: S.owners } }); view.shellKey = null; renderAll(false); } catch { /* next sync */ }
}
function ctxForAdmin() { return { h, clear, icon, api, toast, openSheet, sheetHead, listItem, S, avatar, refreshOwners }; }
function renderNudges(r) {
  clear(view.detail);
  view.content.className = 'content page';
  renderNudgeSettingsPage(ctxForAdmin(), view.content, r.person === S.me.personId ? null : r.person);
}

function renderAdmin(r) {
  clear(view.detail);
  view.content.className = 'content page';
  if (!isAdmin()) {
    clear(view.content).append(h('div', { class: 'empty' }, h('div', { class: 'icon-wrap' }, icon('lock', 'xl')), h('h2', {}, 'Admins only'),
      h('p', {}, 'Ask an admin if you need access to settings.'), h('a', { class: 'btn tonal', href: '#/' }, 'Back to tasks')));
    return;
  }
  // the admin area works online only; nothing it does goes through the outbox
  renderAdminPage(ctxForAdmin(), view.content, r.tab);
}

// ---------- service worker ----------
function registerWorker() {
  if (!('serviceWorker' in navigator)) return;
  let reloading = false;
  const hadController = !!navigator.serviceWorker.controller; // first install claims the page: that must not reload it
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (hadController && !reloading) { reloading = true; location.reload(); } });
  // A new version applies itself: right away when nothing is being edited, otherwise as soon as the app goes to the
  // background. Unsynced changes are safe: they live in the on-device outbox and sync after the reload.
  const busy = () => !!closeSheet || /^(INPUT|TEXTAREA|SELECT)$/.test((document.activeElement || {}).tagName || '');
  let offered = false;
  const offer = (worker) => {
    if (offered) return;
    offered = true;
    const apply = () => worker.postMessage({ type: 'SKIP_WAITING' });
    if (!busy()) { apply(); return; }
    toast('A new version of Pushup Nudge is ready', { timeout: 0, action: { label: 'Refresh', fn: apply } });
    document.addEventListener('visibilitychange', () => { if (document.hidden) apply(); });
  };
  navigator.serviceWorker.register('/sw.js').then((reg) => {
    if (reg.waiting && navigator.serviceWorker.controller) offer(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const w = reg.installing;
      if (!w) return;
      w.addEventListener('statechange', () => { if (w.state === 'installed' && navigator.serviceWorker.controller) offer(w); });
    });
    document.addEventListener('visibilitychange', () => { if (!document.hidden) reg.update().catch(() => {}); });
    setInterval(() => { if (!document.hidden) reg.update().catch(() => {}); }, 30 * 60_000); // also while left open
  }).catch(() => {});
}

// ---------- one active tab ----------
// Two tabs would each own an outbox and push it; one tab at a time holds the 'nudge-active' lock for its life.
let activeHeld = false;
function claimActive() {
  if (!navigator.locks || activeHeld) return Promise.resolve(true);
  return new Promise((resolve) => {
    navigator.locks.request('nudge-active', { ifAvailable: true }, (lock) => {
      if (!lock) { resolve(false); return undefined; }
      activeHeld = true;
      resolve(true);
      return new Promise(() => {}); // held until the page goes away (or another tab takes it)
    }).catch(() => { activeHeld = false; goInactive(); }); // stolen by "Use here" in another tab
  });
}

function goInactive() {
  S.active = false;
  S.me = null; // nothing in this tab may render or edit again until it reloads as the active one
  S.epoch += 1;
  clearTimeout(syncTimer);
  clear($sheetRoot);
  closeSheet = null;
  setBackgroundInert(false);
  view.app = null;
  clear($app).append(h('main', { class: 'login-page' }, h('div', { class: 'login-card center' },
    h('div', { class: 'brand' }, h('div', { class: 'logo' }, icon('bell')), h('h1', {}, 'Pushup Nudge')),
    h('h2', { class: 'title-l' }, 'Nudge is open in another tab'),
    h('p', { class: 'muted' }, 'To keep your changes safe, Nudge runs in one tab at a time.'),
    h('button', { type: 'button', class: 'btn big block', id: 'use-here', onclick: () => {
      navigator.locks.request('nudge-active', { steal: true }, () => { location.reload(); return new Promise(() => {}); }).catch(() => {});
    } }, 'Use here'))));
}

// Keeps sheets and the FAB above the on-screen keyboard where the layout viewport does not shrink (iOS Safari).
function trackKeyboard() {
  const vv = window.visualViewport;
  if (!vv) return;
  const update = () => {
    const kb = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
    document.documentElement.style.setProperty('--kb', kb + 'px');
    document.documentElement.classList.toggle('kb-open', kb > 80);
  };
  vv.addEventListener('resize', update);
  vv.addEventListener('scroll', update);
  update();
}

// ---------- boot ----------
/**
 * Connecting an AI app (MCP connector): the consent page at /oauth/authorize sends a person who is not signed in
 * here with ?next=/oauth/authorize?...; once the server confirms the session, they go straight back to it.
 * Only that path is accepted, so this cannot be used to send people elsewhere.
 */
function pendingNext() {
  let next = null;
  try {
    const q = new URLSearchParams(location.search).get('next');
    if (q !== null) {
      if (q.startsWith('/oauth/authorize?')) sessionStorage.setItem('nudge.next', q);
      history.replaceState(null, '', '/' + location.hash);
    }
    next = sessionStorage.getItem('nudge.next');
  } catch { /* storage unavailable */ }
  return next && next.startsWith('/oauth/authorize?') ? next : null;
}
async function continueToNext(next) {
  try { await api('GET', '/api/me'); } catch { return false; } // not signed in (or offline): sign in first
  try { sessionStorage.removeItem('nudge.next'); } catch { /* storage unavailable */ }
  location.replace(next);
  return true;
}

async function boot() {
  const next = pendingNext();
  if (next && (await continueToNext(next))) return;
  if (next) { await spriteReady; renderSignIn(); hideSplash(); return; }
  splashProgress(25);
  await spriteReady;
  splashProgress(40);
  if (!(await claimActive())) { goInactive(); hideSplash(); return; }
  let cachedMe;
  try {
    S.tasks = new Map((await idb.getAll('tasks')).map((t) => [t.id, t]));
    S.owners = await idb.getAll('owners');
    S.outbox = (await idb.getAll('outbox')).sort((a, b) => a.seq - b.seq);
    for (const k of ['lastSync', 'me', 'nudgeTarget', 'team', 'groups']) { const v = await idb.getMeta(k); if (v !== undefined) S.meta[k] = v; }
    cachedMe = S.meta.me;
    splashProgress(70);
  } catch {
    S.storageOk = false;
    toast('Offline storage is unavailable; changes will not survive a reload.', { kind: 'error' });
  }
  if (cachedMe) {
    // offline-first: open straight from the device, then confirm the session with the server in the background
    await startApp(cachedMe);
    api('GET', '/api/me').then(async (fresh) => {
      if (fresh.email !== cachedMe.email) { await wipeLocal(); location.reload(); return; } // someone else signed in here
      if (JSON.stringify(fresh) !== JSON.stringify(S.me)) { S.me = fresh; S.meta.me = fresh; persist({ meta: { me: fresh } }); view.shellKey = null; renderAll(false); }
    }).catch((e) => { if (e.status === 401) signedOut('Your session has ended. Please sign in again.'); }); // offline: carry on
    return;
  }
  let me;
  try {
    me = await api('GET', '/api/me');
  } catch (e) {
    if (e.status === 401 || e.network) { renderSignIn(e.network ? 'You are offline. Connect to the internet to sign in.' : undefined); hideSplash(); return; }
    throw e;
  }
  await startApp(me);
}

async function startApp(me) {
  const cachedMe = S.meta.me;
  if (cachedMe && cachedMe.email !== me.email) {
    // a different person signed in: nothing of the previous user's data (or unsent edits) may carry over
    await wipeLocal();
    S.tasks = new Map(); S.owners = []; S.outbox = []; S.meta = {};
  }
  S.me = me;
  S.meta.me = me;
  persist({ meta: { me } });
  S.loaded = S.meta.lastSync !== undefined;
  chooseOwner();
  view.app = null;
  splashProgress(90);
  renderAll(false);
  hideSplash();
  startSyncLoop();
}

const spriteReady = loadIconSprite();
registerWorker();
trackKeyboard();
boot().catch((e) => {
  console.error('boot failed', e);
  clear($app).append(h('p', { class: 'boot' }, 'Something went wrong starting Nudge. Reload to try again.'));
  hideSplash();
});
