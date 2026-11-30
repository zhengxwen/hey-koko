// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Xiuwen Zheng

// Sticky notes that belong to ONE conversation: kept in this browser's IndexedDB (next
// to the conversation itself), never written to ~/.hey-koko/stickies/, never offered to
// another chat. This is the default kind; "Save to disk" turns one into a shared note.
//
// It answers the same requests as server/stickies.js — `handle(method, url, body)`
// returns { status, ok, data } shaped exactly like the server's JSON — so sticky.js only
// routes by id ("l…" here, "s…" there) and everything above it (the dock, the tag
// protocol, receipts, undo, diff, history) works the same for both kinds.
//
// Same rules as the server: every revision keeps the whole text, a write names the
// revision it was based on (baseRev) and gets 409 + the current note when that is no
// longer the head, deletes are soft. Each read-check-write runs in ONE IndexedDB
// transaction, so two windows writing the same note cannot interleave.
//
// A separate database (not a new store in the tabs database): adding a store would mean
// a version upgrade of the database every chat lives in, and an upgrade that another
// open window blocks makes the app offer to wipe it.

const DB_NAME = "hey-koko-stickies";
const DB_VERSION = 1;
const STORE = "notes";
const OPEN_TIMEOUT_MS = 5000;
export const LOCAL_ID_RE = /^l[0-9a-f]{8}$/;
export const isLocalStickyId = (id) => LOCAL_ID_RE.test(String(id || ""));
const MAX_CONTENT = 4 * 1024 * 1024;
const MAX_TITLE = 120;
const ACTORS = new Set(["user", "model", "restore", "revert", "import"]);

let dbPromise = null;
function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, arg) => { if (!settled) { settled = true; fn(arg); } };
    let req;
    try { req = indexedDB.open(DB_NAME, DB_VERSION); } catch (e) { finish(reject, e); return; }
    const timer = setTimeout(() => finish(reject, new Error("sticky notes database open timed out")), OPEN_TIMEOUT_MS);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "id" }).createIndex("tabId", "tabId");
    };
    req.onsuccess = (e) => {
      clearTimeout(timer);
      const db = e.target.result;
      // A later version opened elsewhere: step aside instead of blocking it.
      db.onversionchange = () => { db.close(); dbPromise = null; };
      finish(resolve, db);
    };
    req.onerror = (e) => { clearTimeout(timer); finish(reject, e.target.error); };
    req.onblocked = () => { clearTimeout(timer); finish(reject, new Error("sticky notes database blocked")); };
  });
  dbPromise.catch(() => { dbPromise = null; });
  return dbPromise;
}

function done(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error("transaction aborted"));
  });
}

async function getRecord(id) {
  const db = await openDB();
  const tx = db.transaction(STORE, "readonly");
  const req = tx.objectStore(STORE).get(id);
  await done(tx);
  return req.result || null;
}

// Read, decide, write — one transaction. `fn(rec)` is synchronous and returns
// { put?: record, del?: true, result }.
async function update(id, fn) {
  const db = await openDB();
  const tx = db.transaction(STORE, "readwrite");
  const store = tx.objectStore(STORE);
  let out = {};
  const req = store.get(id);
  req.onsuccess = () => {
    out = fn(req.result || null) || {};
    if (out.put) store.put(out.put);
    else if (out.del) store.delete(id);
  };
  await done(tx);
  return out.result;
}

async function recordsOfTab(tabId) {
  const db = await openDB();
  const tx = db.transaction(STORE, "readonly");
  const req = tx.objectStore(STORE).index("tabId").getAll(tabId);
  await done(tx);
  return req.result || [];
}

// ── Other windows of this browser ───────────────────────────────────────────────
// The server's change events cover shared notes; local ones are announced here.
const channel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("hk-stickies-local") : null;
const announce = (id, rev, kind) => { try { channel?.postMessage({ id, rev, kind }); } catch { /* closed */ } };
export function onLocalStickyChange(fn) {
  if (channel) channel.addEventListener("message", (e) => fn(e.data || {}));
}

// ── Records ─────────────────────────────────────────────────────────────────────

const head = (rec) => rec.revs[rec.revs.length - 1] || { rev: 0, ts: rec.createdAt || 0, actor: "user", content: "" };
const byteLen = (s) => new TextEncoder().encode(s || "").length;

// The same shape server/stickies.js publicNote() returns.
function publicNote(rec, withContent = true) {
  const h = head(rec);
  const out = {
    id: rec.id,
    title: rec.title || "",
    aiWritable: rec.aiWritable !== false,
    deleted: !!rec.deleted,
    createdAt: rec.createdAt || 0,
    rev: h.rev,
    updatedAt: h.ts || rec.createdAt || 0,
    lastActor: h.actor || "user",
    lastModel: h.model || "",
    size: byteLen(h.content),
    revs: rec.revs.length,
  };
  if (withContent) out.content = h.content || "";
  return out;
}

const cleanTitle = (s) => String(s ?? "").replace(/[\r\n\t]+/g, " ").trim().slice(0, MAX_TITLE);

function provenance(body) {
  const p = { actor: ACTORS.has(body.actor) ? body.actor : "user" };
  for (const k of ["model", "tabId", "msgId"]) if (typeof body[k] === "string" && body[k]) p[k] = body[k].slice(0, 200);
  if (typeof body.summary === "string" && body.summary.trim()) p.summary = body.summary.trim().slice(0, 200);
  if (Number.isInteger(body.fromRev)) p.fromRev = body.fromRev;
  return p;
}

const randomId = () => "l" + [...crypto.getRandomValues(new Uint8Array(4))].map((b) => b.toString(16).padStart(2, "0")).join("");

const reply = (status, data) => ({ status, ok: status >= 200 && status < 300, data });
const tooBig = (s) => typeof s === "string" && s.length > MAX_CONTENT;

// A fresh note owned by `tabId`, its history either one first revision or an imported ledger.
async function insert(rec) {
  for (;;) {
    const id = randomId();
    const ok = await update(id, (cur) => (cur ? { result: false } : { put: { ...rec, id }, result: true }));
    if (ok) return { ...rec, id };
  }
}

// ── Requests (the server's routes) ──────────────────────────────────────────────

export async function handle(method, url, body = {}) {
  try { return await route(method, url, body || {}); }
  catch (e) { return reply(e.status || 500, { error: e.message || String(e) }); }
}

async function route(method, url, body) {
  const u = new URL(url, "http://x");
  const parts = u.pathname.split("/").filter(Boolean);   // ["api","stickies",id?,sub?,n?]
  const id = parts[2];
  const sub = parts[3];

  if (!id && method === "POST") {
    if (tooBig(body.content)) return reply(413, { error: "content too large" });
    const now = Date.now();
    const rec = await insert({
      tabId: String(body.tabId || ""), title: cleanTitle(body.title), createdAt: now,
      aiWritable: body.aiWritable !== false, deleted: false,
      revs: [{ rev: 1, ts: now, ...provenance(body), content: typeof body.content === "string" ? body.content : "" }],
    });
    announce(rec.id, 1, "write");
    return reply(200, { note: publicNote(rec) });
  }

  // POST /api/stickies/import → always a NEW note owned by body.tabId (an exported or
  // archived chat brought back twice is two chats, each with its own copy).
  if (id === "import" && method === "POST") {
    const revs = (Array.isArray(body.revs) ? body.revs : [])
      .filter((r) => r && Number.isInteger(r.rev) && r.rev > 0 && typeof r.content === "string")
      .sort((a, b) => a.rev - b.rev);
    if (!revs.length) return reply(400, { error: "revs required" });
    for (let i = 1; i < revs.length; i++) if (revs[i].rev <= revs[i - 1].rev) return reply(400, { error: "revs must increase" });
    if (revs.some((r) => tooBig(r.content))) return reply(413, { error: "content too large" });
    const rec = await insert({
      tabId: String(body.tabId || ""), title: cleanTitle(body.title), createdAt: revs[0].ts || Date.now(),
      aiWritable: body.aiWritable !== false, deleted: false,
      revs: revs.map((r) => ({ rev: r.rev, ts: Number.isFinite(r.ts) ? r.ts : Date.now(), ...provenance(r), content: r.content })),
    });
    announce(rec.id, head(rec).rev, "write");
    return reply(200, { note: publicNote(rec), reused: false });
  }

  if (!isLocalStickyId(id)) return reply(400, { error: "bad id" });

  if (method === "GET") {
    const rec = await getRecord(id);
    if (!rec) return reply(404, { error: "not found" });
    if (!sub) return reply(200, { note: publicNote(rec) });
    if (sub === "history") return reply(200, { revs: rec.revs.map(({ content, ...r }) => ({ ...r, size: byteLen(content) })).reverse() });
    if (sub === "export") { const { content, ...meta } = publicNote(rec); return reply(200, { note: meta, revs: rec.revs }); }
    if (sub === "rev") {
      const r = rec.revs.find((x) => x.rev === Number(parts[4]));
      return r ? reply(200, { rev: r }) : reply(404, { error: "not found" });
    }
    return reply(404, { error: "not found" });
  }

  // DELETE /api/stickies/:id → gone for good (its conversation was closed, or it moved to disk).
  if (!sub && method === "DELETE") {
    await update(id, (rec) => (rec ? { del: true } : {}));
    announce(id, 0, "purge");
    return reply(200, { ok: true });
  }

  const mutate = async (fn) => {
    const r = await update(id, (rec) => {
      if (!rec) return { result: { status: 404 } };
      const before = head(rec).rev;
      const res = fn(rec) || {};
      if (res.error) return { result: { status: res.status || 400, error: res.error } };
      if (res.conflict) return { result: { status: 409, note: publicNote(rec) } };
      const changed = res.next || null;
      const next = changed || rec;
      return { ...(changed ? { put: next } : {}), result: { status: 200, note: publicNote(next), unchanged: !!res.unchanged, kind: head(next).rev !== before ? "write" : res.meta ? "meta" : "" } };
    });
    if (r.status === 404) return reply(404, { error: "not found" });
    if (r.status === 409) return reply(409, { error: "conflict", note: r.note });
    if (r.error) return reply(r.status, { error: r.error });
    if (r.kind) announce(id, r.note.rev, r.kind);
    return reply(200, { note: r.note, ...(r.unchanged ? { unchanged: true } : {}) });
  };
  const append = (rec, content, prov) => ({ ...rec, revs: [...rec.revs, { rev: head(rec).rev + 1, ts: Date.now(), ...prov, content }] });

  if (!sub && method === "PUT") return mutate((rec) => {
    if (typeof body.content !== "string") return { error: "content required" };
    if (tooBig(body.content)) return { error: "content too large", status: 413 };
    if (!Number.isInteger(body.baseRev)) return { error: "baseRev required" };
    if (body.baseRev !== head(rec).rev) return { conflict: true };
    if (body.content === head(rec).content) return { unchanged: true };
    return { next: append(rec, body.content, provenance(body)) };
  });

  if (!sub && method === "PATCH") return mutate((rec) => {
    const next = { ...rec };
    if (body.title !== undefined) next.title = cleanTitle(body.title);
    if (body.aiWritable !== undefined) next.aiWritable = !!body.aiWritable;
    if (body.deleted !== undefined) next.deleted = !!body.deleted;
    return { next, meta: true };
  });

  if (sub === "restore" && method === "POST") return mutate((rec) => {
    const rev = Number(body.rev);
    const old = rec.revs.find((r) => r.rev === rev);
    if (!old) return { error: "no such revision", status: 404 };
    if (Number.isInteger(body.baseRev) && body.baseRev !== head(rec).rev) return { conflict: true };
    if (old.content === head(rec).content) return { unchanged: true };
    const actor = body.actor === "revert" ? "revert" : "restore";
    return { next: append(rec, old.content, provenance({ ...body, actor, fromRev: rev })) };
  });

  return reply(405, { error: "method not allowed" });
}

// ── Local-only helpers ──────────────────────────────────────────────────────────

// Several notes at once, like GET /api/stickies?ids= → { notes, missing }.
export async function getMany(ids) {
  const notes = [], missing = [];
  for (const id of ids) {
    const rec = await getRecord(id).catch(() => null);
    if (rec) notes.push(publicNote(rec)); else missing.push(id);
  }
  return { notes, missing };
}

// The notes a conversation owns (incl. deleted ones), without content.
export async function notesOfTab(tabId, { deleted = null } = {}) {
  const recs = await recordsOfTab(String(tabId || "")).catch(() => []);
  return recs.filter((r) => deleted === null || !!r.deleted === deleted).map((r) => publicNote(r, false));
}

// The conversation is gone: so are its notes.
export async function dropTab(tabId) {
  const recs = await recordsOfTab(String(tabId || "")).catch(() => []);
  for (const r of recs) await handle("DELETE", `/api/stickies/${r.id}`);
  return recs.length;
}
