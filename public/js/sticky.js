// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Xiuwen Zheng

// Sticky notes — the data side: a cache of the notes, which tab has which attached, what
// the model is shown each turn, and what happens to a reply that carries sticky tags.
// Three kinds share one interface: a conversation's own notes (the default) live in this
// browser's IndexedDB (sticky-local.js, ids "l…"); an ENCRYPTED conversation's own notes
// are sealed on the server (server/stickies.js vault store, ids "v…", encryption.md §4.2);
// notes saved to disk (server/stickies.js, ids "s…") can be attached to several chats.
// `api()` routes by id, so nothing above it cares which kind a note is. An encrypted chat
// only ever holds "v…" notes: its own notes become "v…" when it is encrypted, and a shared
// note attached to it is attached as an encrypted copy. The dock UI lives in sticky-dock.js; the tag grammar in
// sticky-protocol.js. Plan: ~/.hey-koko/plans/sticky-notes.md.

import { state } from './state.js';
import { getPrompt } from './i18n.js';
import { saveTabs } from './settings.js';
import * as local from './sticky-local.js';
import {
  parseStickyText, opsOf, outsideText, parseEdits, applyEditGroup, isPlaceholderBody,
  compactForStorage, streamDisplay, claimsChange, diffStats, hasStickyTags, lineDiff, estimateTokens,
  normalizeDsmlSticky,
} from './sticky-protocol.js';

// id -> { id, title, rev, content, aiWritable, deleted, updatedAt, lastActor, lastModel, revs }
// A note the server no longer has is cached as { id, missing: true }.
const cache = new Map();
// Every write goes through one chain; a refresh waits for it, so a turn that is about
// to be built never reads a note while our own write to it is still in flight.
let chain = Promise.resolve();
const enqueue = (fn) => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };

export const STICKY_EVENT = "hk-sticky-changed";
const emit = (id) => window.dispatchEvent(new CustomEvent(STICKY_EVENT, { detail: { id } }));

export const getSticky = (id) => cache.get(id) || null;
export const tabStickyIds = (tab) => (Array.isArray(tab?.stickyIds) ? tab.stickyIds : []);
const tabOf = (tabOrId) => (typeof tabOrId === "string" ? state.tabs.find((t) => t.id === tabOrId) : tabOrId) || null;
// The attached notes that exist and are not deleted, in chip order.
export const liveStickies = (tab) => tabStickyIds(tab).map((id) => cache.get(id)).filter((n) => n && !n.missing && !n.deleted);
// Notes attached "for me only" — shown in the dock, never sent to the model.
export const tabMuted = (tab) => (Array.isArray(tab?.stickyMuted) ? tab.stickyMuted : []);
export const isStickyMuted = (tab, id) => tabMuted(tab).includes(id);
// What the model is actually given: live and not muted.
export const sentStickies = (tab) => liveStickies(tab).filter((n) => !isStickyMuted(tab, n.id));

export const isLocalSticky = local.isLocalStickyId;
export const isVaultSticky = (id) => /^v[0-9a-f]{8}$/.test(String(id || ""));
// "This chat's own note" — either kind (no 💾 mark, closes with the chat).
export const isOwnSticky = (id) => isLocalSticky(id) || isVaultSticky(id);
const LOCAL_URL_RE = /^\/api\/stickies\/l[0-9a-f]{8}(\/|\?|$)/;
const VAULT_URL_RE = /^\/api\/stickies\/v[0-9a-f]{8}(\/|\?|$)/;
// Body flags for a new note owned by `tabId`'s chat: sealed if that chat is encrypted.
const ownKind = (tabId) => (tabOf(tabId || state.activeTabId)?.vault ? { vault: true } : { local: true });

// One request. A conversation's own note (and creating/importing one: `local: true` in
// the body) is answered from IndexedDB; an encrypted chat's own note (`vault: true`) by
// the server's sealed store; everything else by the server's shared store.
async function api(method, url, body) {
  if (VAULT_URL_RE.test(url) || (body?.vault && (url === "/api/stickies" || url === "/api/stickies/import"))) {
    const { vault: _, local: __, ...rest } = body || {};
    return serverApi(method, url.replace(/^\/api\/stickies/, "/api/vault/stickies"), body !== undefined ? rest : undefined);
  }
  if (LOCAL_URL_RE.test(url) || (body?.local && (url === "/api/stickies" || url === "/api/stickies/import"))) {
    const { local: _, ...rest } = body || {};
    return local.handle(method, url, rest);
  }
  return serverApi(method, url, body);
}
async function serverApi(method, url, body) {
  const res = await fetch(url, {
    method, headers: { "Content-Type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  let data = null;
  try { data = await res.json(); } catch { /* empty body */ }
  return { status: res.status, ok: res.ok, data: data || {} };
}

function remember(note) {
  if (!note?.id) return null;
  const prev = cache.get(note.id);
  cache.set(note.id, note);
  if (!prev || prev.rev !== note.rev || prev.title !== note.title || prev.aiWritable !== note.aiWritable
      || prev.deleted !== note.deleted || prev.missing) emit(note.id);
  return note;
}

export async function fetchStickies(ids) {
  const want = [...new Set(ids.filter(Boolean))];
  if (!want.length) return [];
  const mine = want.filter(isLocalSticky), sealed = want.filter(isVaultSticky), shared = want.filter((id) => !isOwnSticky(id));
  const got = { notes: [], missing: [] };
  if (mine.length) { const r = await local.getMany(mine); got.notes.push(...r.notes); got.missing.push(...r.missing); }
  // Locked (423): leave those out entirely — not "missing", just not readable right now.
  if (sealed.length) {
    const r = await serverApi("GET", `/api/vault/stickies?ids=${encodeURIComponent(sealed.join(","))}`);
    if (r.ok) { got.notes.push(...(r.data.notes || [])); got.missing.push(...(r.data.missing || [])); }
  }
  if (shared.length) {
    const r = await serverApi("GET", `/api/stickies?ids=${encodeURIComponent(shared.join(","))}`);
    if (r.ok) { got.notes.push(...(r.data.notes || [])); got.missing.push(...(r.data.missing || [])); }
  }
  for (const n of got.notes) remember(n);
  for (const id of got.missing) {
    if (!cache.get(id)?.missing) { cache.set(id, { id, missing: true }); emit(id); }
  }
  return got.notes;
}

// Bring the tab's attached notes up to date. Awaited right before a turn is built
// (buildMessages is synchronous and reads only this cache).
export async function refreshTabStickies(tabOrId) {
  const tab = tabOf(tabOrId);
  const ids = tabStickyIds(tab);
  if (!ids.length) return;
  await chain;
  try {
    await fetchStickies(ids);
    // A note changed since the model last saw it: fetch the text it saw, so the turn
    // can show the model what changed (stickyContextBlock is synchronous).
    const seen = tab?.stickySeenByModel || {};
    await Promise.all(sentStickies(tab).filter((n) => Number.isInteger(seen[n.id]) && seen[n.id] < n.rev && seen[n.id] > 0)
      .map(async (n) => {
        const key = `${n.id}@${seen[n.id]}`;
        if (!revText.has(key)) { const r = await stickyRev(n.id, seen[n.id]); if (r) revText.set(key, r.content || ""); }
      }));
  } catch (e) { console.warn("[sticky] refresh failed:", e); }
}
// "<id>@<rev>" → that revision's text (revisions never change, so this never goes stale).
const revText = new Map();

export async function fetchSticky(id) {
  const r = await api("GET", `/api/stickies/${id}`);
  if (r.status === 404) { cache.set(id, { id, missing: true }); emit(id); return null; }
  return r.ok ? remember(r.data.note) : cache.get(id) || null;
}

// A new note belongs to its conversation (IndexedDB) unless `shared` asks for one on disk.
export function createSticky({ title = "", content = "", actor = "user", shared = false, ...prov } = {}) {
  return enqueue(async () => {
    const r = await api("POST", "/api/stickies", { title, content, actor, ...prov, ...(shared ? {} : ownKind(prov.tabId)) });
    if (!r.ok) throw new Error(r.data.error || `HTTP ${r.status}`);
    return remember(r.data.note);
  });
}

// Write a whole new text. → { note, conflict?, unchanged? }; a conflict carries the
// current note (whoever wrote in between wins; the caller decides what to do).
export function writeSticky(id, content, { baseRev, actor = "user", ...prov } = {}) {
  return enqueue(() => writeNow(id, content, { baseRev, actor, ...prov }));
}
async function writeNow(id, content, { baseRev, actor, ...prov }) {
  const r = await api("PUT", `/api/stickies/${id}`, { content, baseRev, actor, ...prov });
  if (r.status === 409) return { conflict: true, note: remember(r.data.note) };
  if (!r.ok) throw new Error(r.data.error || `HTTP ${r.status}`);
  return { note: remember(r.data.note), unchanged: !!r.data.unchanged };
}

export function restoreSticky(id, rev, { actor = "restore", baseRev, ...prov } = {}) {
  return enqueue(async () => {
    const r = await api("POST", `/api/stickies/${id}/restore`, { rev, actor, baseRev, ...prov });
    if (r.status === 409) return { conflict: true, note: remember(r.data.note) };
    if (!r.ok) throw new Error(r.data.error || `HTTP ${r.status}`);
    return { note: remember(r.data.note), unchanged: !!r.data.unchanged };
  });
}

export function patchSticky(id, patch) {
  return enqueue(async () => {
    const r = await api("PATCH", `/api/stickies/${id}`, patch);
    if (!r.ok) throw new Error(r.data.error || `HTTP ${r.status}`);
    return remember(r.data.note);
  });
}

export async function stickyHistory(id) {
  const r = await api("GET", `/api/stickies/${id}/history`);
  return r.ok ? r.data.revs || [] : [];
}
export async function stickyRev(id, n) {
  const r = await api("GET", `/api/stickies/${id}/rev/${n}`);
  return r.ok ? r.data.rev : null;
}
// The notes on disk (any chat may attach those). With `deleted`, also this chat's own
// deleted notes, so they can be brought back; another chat's own notes are never listed.
export async function listStickies(q = "", { deleted = false, tabId = "" } = {}) {
  const qs = new URLSearchParams();
  if (q) qs.set("q", q);
  if (deleted) qs.set("deleted", "1");
  const r = await serverApi("GET", `/api/stickies${qs.toString() ? `?${qs}` : ""}`);
  const out = r.ok ? r.data.notes || [] : [];
  if (deleted && tabId) {
    const needle = q.trim().toLowerCase();
    const own = tabOf(tabId)?.vault
      ? ((await serverApi("GET", `/api/vault/stickies?deleted=1&tabId=${encodeURIComponent(tabId)}`)).data.notes || []).filter((n) => n.deleted)
      : await local.notesOfTab(tabId, { deleted: true });
    out.unshift(...own.filter((n) => !needle || (n.title || "").toLowerCase().includes(needle)));
  }
  return out;
}

// ── Which tab has which ─────────────────────────────────────────────────────────

// Attach from the picker: an encrypted chat gets a sealed copy of a shared note (the
// model could otherwise write the chat's secrets into a plain file other chats read).
export async function attachStickyToTab(tab, id, opts) {
  if (tab?.vault && !isVaultSticky(id)) {
    const copy = await enqueue(() => copyAcross(id, "vault", tab.id));
    attachSticky(tab, copy.id, opts);
    return copy.id;
  }
  attachSticky(tab, id, opts);
  return id;
}

export function attachSticky(tab, id, { open = true } = {}) {
  if (!tab || !id) return;
  const ids = tabStickyIds(tab);
  if (!ids.includes(id)) tab.stickyIds = [...ids, id];
  if (open) tab.stickyOpen = id;
  saveTabs();
  emit(id);
}

export function detachSticky(tab, id) {
  if (!tab) return;
  tab.stickyIds = tabStickyIds(tab).filter((x) => x !== id);
  if (tab.stickyOpen === id) tab.stickyOpen = tab.stickyIds[0] || null;
  if (!tab.stickyIds.length) delete tab.stickyIds;
  if (isStickyMuted(tab, id)) setStickyMuted(tab, id, false, { quiet: true });
  saveTabs();
  emit(id);
}

export function setStickyMuted(tab, id, muted, { quiet = false } = {}) {
  if (!tab || !id) return;
  const rest = tabMuted(tab).filter((x) => x !== id);
  tab.stickyMuted = muted ? [...rest, id] : rest;
  if (!tab.stickyMuted.length) delete tab.stickyMuted;
  saveTabs();
  if (!quiet) emit(id);
}

// Tabs (open in this page) that have a note attached.
export const tabsUsing = (id) => state.tabs.filter((t) => tabStickyIds(t).includes(id));

// ── What the model is shown ─────────────────────────────────────────────────────

// The rules ride in the system prompt, and only while the tab has notes attached: the
// system prompt then stays byte-identical turn after turn.
// With no note in the model's view (removed, or hidden 🙈) the rules and notes drop out,
// but the history still shows it editing notes with real tags, and it carries on: a
// made-up id, a made-up "original" to find, and "done" in the reply (DeepSeek-V4.1 after
// its note was deleted; receipt "not applied — no such note in this chat"). So that
// state gets one line of its own saying there is nothing to edit now.
export function stickySystemRules(tab) {
  if (sentStickies(tab).length) return `\n\n${getPrompt("stickyRules")}`;
  return wroteStickies(tab) ? `\n\n${getPrompt("stickyNoneRule")}` : "";
}
const wroteStickies = (tab) => (tab?.messages || []).some((m) => m.role === "assistant" && (m.stickyOps?.length || hasStickyTags(m.content)));

const attr = (s) => String(s ?? "").replace(/["\r\n]+/g, " ").trim();

// The notes' CURRENT text, prepended to the newest user turn (never the system prompt:
// a note that changes there would invalidate the whole prefix cache every turn).
// `failures` = what went wrong with the previous reply's tags, so the model can redo it.
export function stickyContextBlock(tab, failures = []) {
  const notes = sentStickies(tab);
  if (tab) { tab.ctxStickyCount = notes.length; tab.ctxStickyTokens = 0; }
  if (!notes.length) return "";
  const seen = tab?.stickySeenByModel || {};
  const body = notes.map((n) =>
    `<sticky-note id="${n.id}" title="${attr(n.title)}" rev="${n.rev}" ai="${n.aiWritable === false ? "readonly" : "writable"}">\n${n.content || ""}\n</sticky-note>${changedNote(n, seen[n.id])}`).join("\n");
  const fail = failures.map((f) => getPrompt("stickyFailNote", attr(f.title || cache.get(f.id)?.title || f.id || ""), getPrompt(`stickyFail_${f.error || f.status}`))).join("\n");
  const block = `${getPrompt("stickyHeader")}\n${body}\n${getPrompt("stickyFooter")}${fail ? `\n${fail}` : ""}`;
  if (tab) tab.ctxStickyTokens = estimateTokens(block) + estimateTokens(getPrompt("stickyRules"));
  return block;
}

// A note changed outside the model's own replies (the user typed, undid, restored, or
// another chat edited it) since the model last saw it: say so, with the changed lines,
// so the next edit builds on those changes instead of quietly undoing them.
const CHANGE_LINES = 40;
function changedNote(n, seenRev) {
  if (!Number.isInteger(seenRev) || seenRev >= n.rev) return "";
  const old = revText.get(`${n.id}@${seenRev}`);
  let diff = "";
  if (old !== undefined) {
    const lines = lineDiff(old, n.content || "").filter((d) => d.t !== " ").map((d) => `${d.t} ${d.line}`);
    diff = lines.slice(0, CHANGE_LINES).join("\n") + (lines.length > CHANGE_LINES ? `\n${getPrompt("stickyChangedMore", lines.length - CHANGE_LINES)}` : "");
  }
  return `\n${getPrompt("stickyChangedNote", attr(n.title || n.id), seenRev, n.rev, diff)}`;
}

// After a reply: the revisions the model has now seen — what it was shown, plus what
// it wrote itself. A later change past these is "changed outside your replies".
function noteSeenByModel(tab, seen, results) {
  if (!tab) return;
  const out = { ...(tab.stickySeenByModel || {}) };
  for (const [id, rev] of Object.entries(seen || {})) out[id] = rev;
  for (const r of results || []) if (r?.id && Number.isInteger(r.toRev) && (r.status === "applied" || r.status === "unchanged")) out[r.id] = r.toRev;
  // Forget notes no longer attached.
  const ids = new Set(tabStickyIds(tab));
  for (const id of Object.keys(out)) if (!ids.has(id)) delete out[id];
  tab.stickySeenByModel = out;
}

// The revisions the model is about to see — a rewrite is checked against these.
export function stickySeen(tab) {
  const out = {};
  for (const n of sentStickies(tab)) out[n.id] = n.rev;
  return out;
}

// The previous reply's sticky ops that did not land, for stickyContextBlock.
export function failedOps(msg) {
  // A Stop is the user's own decision — nothing to tell the model about.
  return (msg?.stickyOps || []).filter((o) => !["applied", "unchanged", "aborted"].includes(o.status) && !o.resolved);
}

// ── Displaying a reply ──────────────────────────────────────────────────────────

const titleFor = (seg) => (seg.tag === "sticky-new" ? seg.attrs.title : cache.get(seg.attrs.id)?.title) || seg.attrs.id || "";

// For a reply still streaming: tags become one-line markers. As a side effect the
// op being written right now is announced (LIVE_EVENT) so the dock can show the note
// filling in as the model types it.
export const LIVE_EVENT = "hk-sticky-live";
let liveKey = "";
export function stickyStreamDisplay(text, labels) {
  // DeepSeek's own call syntax for a note edit shows as the edit, not as markup.
  text = normalizeDsmlSticky(text);
  if (!text || !/<s/.test(text)) return text;
  const segs = parseStickyText(text);
  const last = [...segs].reverse().find((sg) => sg.kind === "op" && sg.tag !== "sticky-note");
  if (last) {
    const key = `${last.tag}|${last.attrs.id || ""}|${last.body.length}|${!!last.incomplete}`;
    if (key !== liveKey) {
      liveKey = key;
      window.dispatchEvent(new CustomEvent(LIVE_EVENT, { detail: {
        id: last.attrs.id || null, tag: last.tag, body: last.body, writing: !!last.incomplete } }));
    }
  }
  return streamDisplay(text, (seg) => labels(seg, titleFor(seg)));
}
// The reply is over (applied, stopped, or failed): no op is being written any more.
export function endStickyLive() {
  if (!liveKey) return;
  liveKey = "";
  window.dispatchEvent(new CustomEvent(LIVE_EVENT, { detail: { end: true } }));
}

// For a stored reply: the words around the tags (receipts are rendered separately).
export function stickyDisplayText(text) {
  return hasStickyTags(text) ? outsideText(parseStickyText(text)) : text;
}

// ── Applying a reply ────────────────────────────────────────────────────────────

// An open note editor registers how to close-and-save itself. Before a reply's tags
// touch that note, the editor is saved first — the same "click outside = save" rule —
// so the user's words land as their own revision and the model's edit applies on top.
const editorFlushers = new Map();   // id -> () => Promise|undefined
export const setEditorFlusher = (id, fn) => { if (fn) editorFlushers.set(id, fn); else editorFlushers.delete(id); };

const PROPOSAL_MAX = 50000;
const cap = (s) => (s.length > PROPOSAL_MAX ? s.slice(0, PROPOSAL_MAX) : s);
const firstHeading = (s) => (String(s).match(/^\s*#{1,6}\s+(.+)$/m)?.[1] || "").trim().slice(0, 60);

// Turn a finished reply's tags into note revisions. Returns what to store on the reply:
// { content, stickyOps, stickyClaim }. `ctx`: { seen, model, aborted, cutOff }.
// A Stop or a cut-off writes NOTHING — a rewrite half written would truncate the note.
export async function applyStickyReply(tabOrId, raw, ctx = {}) {
  endStickyLive();
  const tab = tabOf(tabOrId);
  // DeepSeek writes the tags as its own tool calls when tools are on — read those too.
  const text = normalizeDsmlSticky(String(raw || ""));
  const segs = parseStickyText(text);
  const ops = opsOf(segs);
  if (!ops.length) {
    if (!ctx.aborted) noteSeenByModel(tab, ctx.seen, []);
    // A reply the backend cut off (error, length, timeout) was stopped before it could
    // write its tags; its fail note says so, and "I'll write it in:" is no claim then.
    const claim = !!tab && !ctx.cutOff && sentStickies(tab).length > 0 && claimsChange(outsideText(segs));
    return { content: text, stickyOps: null, stickyClaim: claim };
  }
  const summary = outsideText(segs).replace(/\s+/g, " ").slice(0, 80);
  const prov = { model: ctx.model || "", tabId: tab?.id || "", summary };
  // Stop writes nothing at all (the user called it off). A reply that was merely cut
  // short (length / timeout) still applies the tags it CLOSED; an unclosed one never.
  const halt = ctx.aborted ? "aborted" : "";
  // Only the notes the model was shown can be edited (a muted one was never in its view).
  const allowed = new Set(sentStickies(tab).map((n) => n.id));
  const results = new Array(ops.length).fill(null);

  const willTouch = halt ? [] : [...new Set(ops.map((o) => o.attrs.id).filter((id) => id && allowed.has(id)))];
  for (const id of willTouch) {
    try { await editorFlushers.get(id)?.(); } catch { /* the editor reports its own failure */ }
  }

  await enqueue(async () => {
    // Fresh heads for every note the ops touch.
    const touched = [...new Set(ops.map((o) => o.attrs.id).filter((id) => id && allowed.has(id)))];
    if (touched.length) await fetchStickies(touched);
    const done = new Set();   // edit groups already handled (by note id)

    for (const [i, op] of ops.entries()) {
      const id = op.attrs.id || null;
      const base = { id, op: op.tag.replace("sticky-", "") };
      if (halt || op.incomplete) { results[i] = { ...base, status: halt || "incomplete", proposal: cap(op.body) }; continue; }

      if (op.tag === "sticky-new") {
        if (isPlaceholderBody(op.body)) { results[i] = { ...base, status: "failed", error: "placeholder" }; continue; }
        try {
          const title = (op.attrs.title || firstHeading(op.body) || "").slice(0, 120);
          const note = await (async () => {
            const r = await api("POST", "/api/stickies", { title, content: op.body, actor: "model", ...prov, ...ownKind(tab?.id) });
            if (!r.ok) throw new Error(r.data.error || `HTTP ${r.status}`);
            return remember(r.data.note);
          })();
          if (tab) attachSticky(tab, note.id);
          results[i] = { ...base, id: note.id, title: note.title, status: "applied", fromRev: 0, toRev: note.rev, added: op.body.split("\n").length, removed: 0 };
        } catch (e) { results[i] = { ...base, status: "failed", error: "server", proposal: cap(op.body) }; }
        continue;
      }

      const note = id ? cache.get(id) : null;
      const title = note?.title || "";
      if (!id || !allowed.has(id) || !note || note.missing) { results[i] = { ...base, title, status: "failed", error: "unknown_id", proposal: cap(op.body) }; continue; }
      if (note.deleted) { results[i] = { ...base, title, status: "failed", error: "deleted", proposal: cap(op.body) }; continue; }
      if (note.aiWritable === false) { results[i] = { ...base, title, status: "failed", error: "readonly", proposal: cap(op.body) }; continue; }

      if (op.tag === "sticky-write") {
        if (isPlaceholderBody(op.body)) { results[i] = { ...base, title, status: "failed", error: "placeholder" }; continue; }
        const seen = ctx.seen?.[id];
        if (seen !== undefined && seen !== note.rev) {
          // Someone (the user, another tab) changed it while the model was writing from
          // an older copy: never overwrite that silently.
          results[i] = { ...base, title, status: "conflict", baseRev: note.rev, seenRev: seen, proposal: cap(op.body) };
          continue;
        }
        const before = note.content || "";
        const w = await writeNow(id, op.body, { baseRev: note.rev, actor: "model", ...prov });
        if (w.conflict) { results[i] = { ...base, title, status: "conflict", baseRev: w.note?.rev, seenRev: note.rev, proposal: cap(op.body) }; continue; }
        results[i] = { ...base, title, status: w.unchanged ? "unchanged" : "applied", fromRev: note.rev, toRev: w.note.rev, ...diffStats(before, op.body) };
        continue;
      }

      // sticky-edit: every edit op of this reply on this note, as one all-or-nothing group.
      if (done.has(id)) { results[i] = { ...base, title, status: "grouped" }; continue; }
      done.add(id);
      const group = ops.filter((o) => o.tag === "sticky-edit" && !o.incomplete && o.attrs.id === id);
      const pairs = group.flatMap((o) => parseEdits(o.body));
      const proposal = cap(group.map((o) => o.body).join("\n"));
      let attempt = 0, res = null;
      while (attempt++ < 2) {
        const head = cache.get(id);
        const g = applyEditGroup(head.content || "", pairs);
        if (!g.ok) { res = { ...base, title, status: "failed", error: g.error, proposal }; break; }
        const w = await writeNow(id, g.content, { baseRev: head.rev, actor: "model", ...prov });
        if (w.conflict) continue;   // a write slipped in; the edit re-anchors on the new head
        res = { ...base, title, status: w.unchanged ? "unchanged" : "applied", fromRev: head.rev, toRev: w.note.rev,
                ...(ctx.seen?.[id] !== undefined && ctx.seen[id] !== head.rev ? { rebased: true } : {}),
                ...diffStats(head.content || "", g.content) };
        break;
      }
      results[i] = res || { ...base, title, status: "conflict", proposal };
    }
  });

  noteSeenByModel(tab, ctx.seen, results);

  // Stored form: tags kept (that is what keeps the model using them), bodies of
  // rewrites/new notes elided — their text is in the ledger.
  const content = compactForStorage(segs, (k) => {
    const r = results[k];
    return r?.status === "applied" || r?.status === "unchanged" ? getPrompt("stickyElided", r.toRev) : getPrompt("stickyNotWritten");
  });
  return { content, stickyOps: results.filter((r) => r && r.status !== "grouped"), stickyClaim: false };
}

// 🔄 on a turn whose reply edited notes: put each note back where the reply found it, if
// nothing has touched it since (otherwise leave it — later work is not ours to undo).
export async function revertStickyOps(msg, tabId) {
  const ops = (msg?.stickyOps || []).filter((o) => o.status === "applied" && o.id && Number.isInteger(o.toRev));
  if (!ops.length) return;
  await enqueue(async () => {
    await fetchStickies(ops.map((o) => o.id));
    for (const o of ops) {
      const n = cache.get(o.id);
      if (!n || n.missing || n.rev !== o.toRev) continue;
      if (o.op === "new") continue;   // a note the reply created stays (it may be attached elsewhere by now)
      const r = await api("POST", `/api/stickies/${o.id}/restore`, { rev: o.fromRev, actor: "revert", baseRev: o.toRev, tabId: tabId || "" });
      if (r.ok || r.status === 409) remember(r.data.note);
      // The reply that made this change is being replaced: the revert is not news to
      // the model (it will see the restored text as current).
      const tab = tabOf(tabId);
      if (r.ok && tab?.stickySeenByModel) tab.stickySeenByModel[o.id] = r.data.note.rev;
    }
  });
}

// Undo one receipt: back to the revision the reply started from (as a new revision).
export async function undoStickyOp(op, tabId) {
  const n = await fetchSticky(op.id);
  if (!n) return { error: "missing" };
  const r = await restoreSticky(op.id, op.fromRev, { actor: "revert", baseRev: n.rev, tabId: tabId || "" });
  return r;
}

// Resolve a conflict in favour of the model's text (the user saw the diff and chose it).
export async function acceptStickyProposal(op, tabId, model) {
  const n = await fetchSticky(op.id);
  if (!n) return { error: "missing" };
  const before = n.content || "";
  const w = await writeSticky(op.id, op.proposal || "", { baseRev: n.rev, actor: "model", model: model || "", tabId: tabId || "" });
  if (w.conflict) return w;
  Object.assign(op, { status: "applied", fromRev: n.rev, toRev: w.note.rev, ...diffStats(before, op.proposal || "") });
  delete op.proposal;
  // It is the model's own text now in place — not a change it needs telling about.
  const tab = tabOf(tabId);
  if (tab?.stickySeenByModel) tab.stickySeenByModel[op.id] = w.note.rev;
  return w;
}

// ── Other windows ───────────────────────────────────────────────────────────────

// Server-sent change events (server/stickies.js): another browser window or the iPad
// wrote a note → refetch it if this page has it. Our own writes arrive too and are
// skipped (the cache already holds that revision).
let events = null;
export function connectStickyEvents() {
  if (events) return;
  // Another window of this browser changed one of this chat's own notes.
  local.onLocalStickyChange((ev) => {
    const have = cache.get(ev.id);
    if (!have) return;
    if (ev.kind === "purge" || ev.kind === "meta" || have.missing || have.rev !== ev.rev) fetchStickies([ev.id]).catch(() => {});
  });
  if (typeof EventSource === "undefined") { events = true; return; }
  let opened = false;
  events = new EventSource("/api/stickies/events");
  events.onmessage = (e) => {
    let ev;
    try { ev = JSON.parse(e.data); } catch { return; }
    const have = cache.get(ev.id);
    if (!have) return;
    if (ev.kind === "meta" || have.missing || have.rev !== ev.rev) fetchStickies([ev.id]).catch(() => {});
  };
  // After a reconnect (server restart, laptop sleep) changes may have been missed.
  events.onopen = () => {
    if (opened) fetchStickies([...cache.keys()]).catch(() => {});
    opened = true;
  };
}

// ── Export / import with a conversation ─────────────────────────────────────────

// The attached notes with their whole ledgers, for a self-contained JSON export.
export async function exportStickies(ids) {
  const out = [];
  for (const id of ids || []) {
    const r = await api("GET", `/api/stickies/${id}/export`);
    // An encrypted chat's own note exports as a chat's own note: it comes back as one.
    if (r.ok) out.push({ id, title: r.data.note.title, aiWritable: r.data.note.aiWritable, ...(isOwnSticky(id) ? { local: true } : {}), revs: r.data.revs });
  }
  return out;
}

// The current text of each note, for Markdown/PDF exports (a reader needs the notes —
// the bubbles only say what changed).
export async function stickyNotesForExport(tab) {
  const ids = tabStickyIds(tab);
  if (!ids.length) return [];
  await fetchStickies(ids);
  return ids.map((id) => cache.get(id)).filter((n) => n && !n.missing);
}

// Recreate an exported (or archived) conversation's notes here, for the tab `tabId`.
// Returns Map(oldId → id here). A conversation's own note always comes back as a new
// note of that tab; a shared one already on disk is reused, a diverged copy gets a new id.
export async function importStickies(list, { tabId = "" } = {}) {
  const map = new Map();
  for (const n of list || []) {
    if (!n?.id || !Array.isArray(n.revs)) continue;
    const r = await api("POST", "/api/stickies/import", n.local
      ? { local: true, tabId, title: n.title, aiWritable: n.aiWritable, revs: n.revs }
      : { id: n.id, title: n.title, aiWritable: n.aiWritable, revs: n.revs });
    if (r.ok) { remember(r.data.note); map.set(n.id, r.data.note.id); }
  }
  return map;
}

// Point a tab at other note ids: its list, open/muted/seen state, the /skill map, and its
// messages — receipts, ▶ provenance and the tags the model wrote (the model reads those
// back as history, so they must name the note it will be shown). Copy-on-write: a
// forked tab's messages may still share these objects with the original's.
export function remapStickyIds(tab, map) {
  if (!tab || !map?.size) return;
  const to = (id) => map.get(id) || id;
  if (Array.isArray(tab.stickyIds)) tab.stickyIds = [...new Set(tab.stickyIds.map(to))];
  if (tab.stickyOpen) tab.stickyOpen = to(tab.stickyOpen);
  if (Array.isArray(tab.stickyMuted)) tab.stickyMuted = tab.stickyMuted.map(to);
  if (tab.stickySeenByModel) tab.stickySeenByModel = Object.fromEntries(Object.entries(tab.stickySeenByModel).map(([k, v]) => [to(k), v]));
  if (tab.stickySkill) tab.stickySkill = Object.fromEntries(Object.entries(tab.stickySkill).map(([k, v]) => [k, to(v)]));
  for (const m of tab.messages || []) {
    if (Array.isArray(m.stickyOps) && m.stickyOps.some((o) => map.has(o.id))) m.stickyOps = m.stickyOps.map((o) => (map.has(o.id) ? { ...o, id: to(o.id) } : o));
    if (m.fromSticky?.id && map.has(m.fromSticky.id)) m.fromSticky = { ...m.fromSticky, id: to(m.fromSticky.id) };
    if (typeof m.content === "string" && m.content.includes('id="')) {
      let c = m.content;
      for (const [from, dest] of map) c = c.split(`id="${from}"`).join(`id="${dest}"`);
      m.content = c;
    }
  }
}

// ── A conversation's own notes vs notes on disk ─────────────────────────────────

// Copy one note with its whole history into a new note of kind "local" | "vault" | "shared".
async function copyAcross(id, kind, tabId) {
  const ex = await api("GET", `/api/stickies/${id}/export`);
  if (!ex.ok) throw new Error(ex.data.error || `HTTP ${ex.status}`);
  const body = { title: ex.data.note.title, aiWritable: ex.data.note.aiWritable, revs: ex.data.revs };
  const r = await api("POST", "/api/stickies/import", kind === "shared" ? body : { ...body, [kind]: true, tabId });
  if (!r.ok) throw new Error(r.data.error || `HTTP ${r.status}`);
  return remember(r.data.note);
}

// "Save to disk": this chat's note becomes a shared note (same history, a new id), so
// other chats can attach it. The IndexedDB copy is removed.
export function shareSticky(tab, id) {
  return enqueue(async () => {
    const note = await copyAcross(id, "shared");
    const map = new Map([[id, note.id]]);
    for (const tb of tabsUsing(id)) remapStickyIds(tb, map);
    if (tab && !tabsUsing(note.id).includes(tab)) remapStickyIds(tab, map);
    await api("DELETE", `/api/stickies/${id}`);
    cache.set(id, { id, missing: true });
    saveTabs();
    emit(id); emit(note.id);
    return note;
  });
}

// "Make it this chat's own": a shared note becomes this chat's note (same history, a new
// id). When no other open chat uses the note, the file on disk is deleted for good;
// otherwise those chats keep the shared one and this chat gets its own copy.
// → { note, purged, others }
export function privatizeSticky(tab, id) {
  return enqueue(async () => {
    const note = await copyAcross(id, tab?.vault ? "vault" : "local", tab?.id || "");
    remapStickyIds(tab, new Map([[id, note.id]]));
    const others = tabsUsing(id).filter((tb) => tb !== tab).length;
    let purged = false;
    if (!others) {
      const d = await serverApi("DELETE", `/api/stickies/${id}`);
      purged = d.ok;
      if (purged) cache.set(id, { id, missing: true });
    }
    saveTabs();
    emit(id); emit(note.id);
    return { note, purged, others };
  });
}

// A forked chat gets its own copies of the original's own notes (shared ones stay shared).
export async function forkTabStickies(src, dst) {
  const map = new Map();
  for (const id of tabStickyIds(src)) {
    if (!isOwnSticky(id)) continue;
    try { map.set(id, (await copyAcross(id, isVaultSticky(id) ? "vault" : "local", dst.id)).id); } catch (e) { console.warn("[sticky] fork copy failed:", e); }
  }
  remapStickyIds(dst, map);
}

// A chat closed (or archived and cleared): its own notes go with it. Shared notes stay.
export async function dropTabStickies(tabId) {
  await chain;
  return local.dropTab(tabId).catch(() => 0);
}
window.addEventListener("hk-tab-closed", (e) => {
  if (!e.detail?.tabId) return;
  dropTabStickies(e.detail.tabId);
  if (e.detail.vault) serverApi("POST", "/api/vault/stickies/drop", { tabId: e.detail.tabId }).catch(() => {});
});

// ── Encrypting / decrypting a chat moves its notes along (js/vault.js events) ────

// toVault: its own notes ("l…") become sealed ones, and a shared note it uses becomes a
// sealed copy for this chat (other chats keep the shared one). Back: "v…" → "l…".
async function moveTabStickies(tabId, toVault) {
  const tab = tabOf(tabId);
  if (!tab) return;
  const map = new Map();
  await enqueue(async () => {
    for (const id of tabStickyIds(tab)) {
      const from = isVaultSticky(id) ? "vault" : isLocalSticky(id) ? "local" : "shared";
      if (toVault ? from === "vault" : from !== "vault") continue;
      try {
        const note = await copyAcross(id, toVault ? "vault" : "local", tab.id);
        map.set(id, note.id);
        if (from !== "shared") { await api("DELETE", `/api/stickies/${id}`); cache.set(id, { id, missing: true }); }
      } catch (e) { console.warn("[sticky] could not move a note along:", e); }
    }
  });
  if (!map.size) return;
  remapStickyIds(tab, map);
  saveTabs();
  for (const [a, b] of map) { emit(a); emit(b); }
}
window.addEventListener("hk-tab-encrypted", (e) => { if (e.detail?.tabId) moveTabStickies(e.detail.tabId, true); });
window.addEventListener("hk-tab-decrypted", (e) => { if (e.detail?.tabId) moveTabStickies(e.detail.tabId, false); });
// Locked: decrypted notes leave this page's memory too.
window.addEventListener("hk-vault-locked", () => {
  for (const id of [...cache.keys()]) if (isVaultSticky(id)) { cache.delete(id); emit(id); }
  for (const k of [...revText.keys()]) if (isVaultSticky(k.split("@")[0])) revText.delete(k);
});

// ── /skill: the prompt workshop's draft lives in a note ─────────────────────────

// The note a /skill guide drafts into: one per guided model per tab (reused when the
// same model's guide is loaded again, so a re-/skill keeps the draft). Guides that a new
// one supersedes are folded out of context by /skill; their notes are muted to match —
// the same "out of the model's view, one click to bring back" — so the model is never
// shown two drafts for two models and asked to keep one of them current.
export async function ensureSkillSticky(tab, modelId, retiredModels, title) {
  if (!tab || !modelId) return null;
  const map = { ...(tab.stickySkill || {}) };
  for (const m of retiredModels || []) {
    if (m && m !== modelId && map[m] && tabStickyIds(tab).includes(map[m])) setStickyMuted(tab, map[m], true, { quiet: true });
  }
  let note = map[modelId] ? await fetchSticky(map[modelId]) : null;
  if (!note || note.missing || note.deleted) note = await createSticky({ title, content: "", actor: "user", tabId: tab.id });
  map[modelId] = note.id;
  tab.stickySkill = map;
  attachSticky(tab, note.id);
  if (isStickyMuted(tab, note.id)) setStickyMuted(tab, note.id, false);
  return note;
}
