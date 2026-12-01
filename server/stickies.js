// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Xiuwen Zheng

// Sticky notes saved to disk: Markdown documents that live beside the conversation
// instead of inside it. A chat tab only records which notes it has attached
// (tab.stickyIds); these notes are here, on disk, so several tabs can share one and every
// change is kept. (A chat's own notes — the default — never come here: they live in the
// browser's IndexedDB, public/js/sticky-local.js, until the user saves one to disk.)
//
// Layout:
//   stickies/<id>/meta.json       { id, title, createdAt, aiWritable, deleted }
//   stickies/<id>/history.jsonl   one JSON line per revision, FULL content each time
//
// Every revision stores the whole text rather than a diff: notes are a few KB, so a few
// hundred revisions are a few MB, and a broken line costs that one revision instead of
// every revision after it. Diffs are computed for display. The ledger is append-only;
// a torn last line (hard kill mid-write) is skipped on load.
//
// Concurrency is optimistic: a write names the revision it was based on (baseRev) and
// is refused with 409 + the current note when that is no longer the head. All the
// protocol logic (which edit applies where, conflicts with the model's view) lives in
// the browser; this module is storage with a lock.
//
// Encrypted notes (plan: encryption.md §4.2) are the same store over sealed files:
//   vault/stickies/<id>/meta.hkv      sealed meta (incl. the owning tab)
//   vault/stickies/<id>/history.hkl   one base64 sealed revision per line, append-only
// ids "v…", routes /api/vault/stickies…, every request needs an unlocked session.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const config = require("./config");
const { sendJson, readBody } = require("./utils");
const vault = require("./vault");

const MAX_CONTENT = 4 * 1024 * 1024;   // one note's text; a sanity bound, not a quota
const MAX_TITLE = 120;
const ACTORS = new Set(["user", "model", "restore", "revert", "import"]);

// Open /api/stickies/events streams: every other window (another browser, the iPad)
// hears about a change the moment it lands instead of on its next focus. Shared by both
// stores — an event carries only an id and a revision number.
const listeners = new Set();
function broadcast(entry, kind) {
  const line = `data: ${JSON.stringify({ id: entry.meta.id, rev: entry.head.rev, kind })}\n\n`;
  for (const res of listeners) { try { res.write(line); } catch { listeners.delete(res); } }
}

function writeJsonAtomic(file, obj) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}

// Each line of a ledger, parsed; unparseable lines are skipped, not fatal.
function parseLedger(raw, decode) {
  const out = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(decode(line));
      if (Number.isInteger(rec.rev) && typeof rec.content === "string") out.push(rec);
    } catch { /* torn, corrupt, or (sealed) unauthentic line */ }
  }
  return out;
}

// ---------------------------------------------------------------- storage backends

function plainBackend(dir) {
  const noteDir = (id) => path.join(dir, id);
  const metaFile = (id) => path.join(noteDir(id), "meta.json");
  const historyFile = (id) => path.join(noteDir(id), "history.jsonl");
  return {
    dir,
    noteDir,
    readMeta(id) { try { return JSON.parse(fs.readFileSync(metaFile(id), "utf8")); } catch { return null; } },
    writeMeta(id, meta) { writeJsonAtomic(metaFile(id), meta); },
    readHistory(id) {
      let raw = "";
      try { raw = fs.readFileSync(historyFile(id), "utf8"); } catch { return []; }
      return parseLedger(raw, (l) => l);
    },
    append(id, rec) { fs.appendFileSync(historyFile(id), JSON.stringify(rec) + "\n"); },
    writeHistory(id, recs) { fs.writeFileSync(historyFile(id), recs.map((r) => JSON.stringify(r)).join("\n") + "\n"); },
  };
}

function sealedBackend(dir) {
  const noteDir = (id) => path.join(dir, id);
  const metaFile = (id) => path.join(noteDir(id), "meta.hkv");
  const historyFile = (id) => path.join(noteDir(id), "history.hkl");
  const metaCtx = (id) => `sticky-meta:${id}`;
  const revCtx = (id) => `sticky-rev:${id}`;
  const sealLine = (id, rec) => vault.sealBuffer(JSON.stringify(rec), revCtx(id)).toString("base64");
  return {
    dir,
    noteDir,
    readMeta(id) {
      if (!fs.existsSync(metaFile(id))) return null;
      return JSON.parse(vault.readSealed(metaFile(id), metaCtx(id)).toString("utf8"));   // 423 when locked
    },
    writeMeta(id, meta) { vault.writeSealed(metaFile(id), JSON.stringify(meta), metaCtx(id), { keepPrev: false }); },
    readHistory(id) {
      let raw = "";
      try { raw = fs.readFileSync(historyFile(id), "utf8"); } catch { return []; }
      return parseLedger(raw, (l) => vault.openBuffer(Buffer.from(l, "base64"), revCtx(id)).toString("utf8"));
    },
    append(id, rec) { fs.appendFileSync(historyFile(id), sealLine(id, rec) + "\n"); },
    writeHistory(id, recs) { fs.writeFileSync(historyFile(id), recs.map((r) => sealLine(id, r)).join("\n") + "\n"); },
  };
}

// ---------------------------------------------------------------- one store

function createStore({ base, idPrefix, backend, guard = null, owned = false }) {
  const ID_RE = new RegExp(`^${idPrefix}[0-9a-f]{8}$`);
  const DIR = backend.dir;
  const noteDir = backend.noteDir;

  // id -> { meta, head, revs }  (head = last revision record incl. content; revs = count)
  const cache = new Map();
  let scanned = false;
  // id -> promise chain, so two writes to one note never interleave.
  const queues = new Map();

  function serial(id, fn) {
    const prev = queues.get(id) || Promise.resolve();
    const next = prev.then(fn, fn);
    queues.set(id, next.catch(() => {}));
    return next;
  }

  const readHistory = (id) => backend.readHistory(id);

  function forget() { cache.clear(); scanned = false; }

  function load(id) {
    if (!ID_RE.test(id)) return null;
    if (cache.has(id)) return cache.get(id);
    const meta = backend.readMeta(id);
    if (!meta) return null;
    const revs = readHistory(id);
    const head = revs[revs.length - 1] || { rev: 0, ts: meta.createdAt || 0, actor: "user", content: "" };
    const entry = { meta: { ...meta, id }, head, revs: revs.length };
    cache.set(id, entry);
    return entry;
  }

  function scanAll() {
    if (scanned) return;
    scanned = true;
    let names = [];
    try { names = fs.readdirSync(DIR); } catch { return; }
    for (const n of names) if (ID_RE.test(n)) load(n);
  }

  // What the browser sees. `content` is left out of listings.
  function publicNote(entry, withContent = true) {
    const { meta, head } = entry;
    const out = {
      id: meta.id,
      title: meta.title || "",
      aiWritable: meta.aiWritable !== false,
      deleted: !!meta.deleted,
      createdAt: meta.createdAt || 0,
      rev: head.rev,
      updatedAt: head.ts || meta.createdAt || 0,
      lastActor: head.actor || "user",
      lastModel: head.model || "",
      size: Buffer.byteLength(head.content || "", "utf8"),
      revs: entry.revs,
    };
    if (withContent) out.content = head.content || "";
    return out;
  }

  function cleanTitle(s) {
    return String(s ?? "").replace(/[\r\n\t]+/g, " ").trim().slice(0, MAX_TITLE);
  }

  // Provenance carried on a revision: who wrote it and from where. All optional.
  function provenance(body) {
    const actor = ACTORS.has(body.actor) ? body.actor : "user";
    const p = { actor };
    for (const k of ["model", "tabId", "msgId"]) {
      if (typeof body[k] === "string" && body[k]) p[k] = body[k].slice(0, 200);
    }
    if (typeof body.summary === "string" && body.summary.trim()) p.summary = body.summary.trim().slice(0, 200);
    if (Number.isInteger(body.fromRev)) p.fromRev = body.fromRev;   // restore/revert: which revision came back
    return p;
  }

  function appendRevision(entry, content, prov) {
    const rec = { rev: entry.head.rev + 1, ts: Date.now(), ...prov, content };
    backend.append(entry.meta.id, rec);
    entry.head = rec;
    entry.revs += 1;
    return rec;
  }

  function newId() {
    for (;;) {
      const id = idPrefix + crypto.randomBytes(4).toString("hex");
      if (!fs.existsSync(noteDir(id))) return id;
    }
  }

  // ---------------------------------------------------------------- operations

  function createNote(body) {
    const content = typeof body.content === "string" ? body.content : "";
    if (content.length > MAX_CONTENT) throw Object.assign(new Error("content too large"), { status: 413 });
    const id = newId();
    fs.mkdirSync(noteDir(id), { recursive: true });
    const meta = { id, title: cleanTitle(body.title), createdAt: Date.now(), aiWritable: body.aiWritable !== false, deleted: false, ...owner(body) };
    backend.writeMeta(id, meta);
    const entry = { meta, head: { rev: 0, ts: meta.createdAt, actor: "user", content: "" }, revs: 0 };
    cache.set(id, entry);
    appendRevision(entry, content, provenance(body));
    return entry;
  }

  function writeNote(entry, body) {
    if (typeof body.content !== "string") throw Object.assign(new Error("content required"), { status: 400 });
    if (body.content.length > MAX_CONTENT) throw Object.assign(new Error("content too large"), { status: 413 });
    if (!Number.isInteger(body.baseRev)) throw Object.assign(new Error("baseRev required"), { status: 400 });
    if (body.baseRev !== entry.head.rev) return { conflict: true };
    if (body.content === entry.head.content) return { unchanged: true };
    appendRevision(entry, body.content, provenance(body));
    return {};
  }

  function restoreNote(entry, body) {
    const rev = Number(body.rev);
    const old = readHistory(entry.meta.id).find((r) => r.rev === rev);
    if (!old) throw Object.assign(new Error("no such revision"), { status: 404 });
    if (Number.isInteger(body.baseRev) && body.baseRev !== entry.head.rev) return { conflict: true };
    if (old.content === entry.head.content) return { unchanged: true };
    const actor = body.actor === "revert" ? "revert" : "restore";
    appendRevision(entry, old.content, provenance({ ...body, actor, fromRev: rev }));
    return {};
  }

  // A note carried in from an exported conversation, with its whole ledger so the
  // receipts in the imported bubbles (v4 → v5, Diff, Undo) still point at real revisions.
  // Same id already here with the same current text → it IS this note: reuse it. Same id
  // with different text (diverged elsewhere) → a new id with the imported ledger; the
  // caller remaps. Unknown id → recreated under that id.
  function importNote(body) {
    const revs = Array.isArray(body.revs) ? body.revs.filter((r) => r && Number.isInteger(r.rev) && r.rev > 0 && typeof r.content === "string") : [];
    if (!revs.length) throw Object.assign(new Error("revs required"), { status: 400 });
    revs.sort((a, b) => a.rev - b.rev);
    for (let i = 1; i < revs.length; i++) if (revs[i].rev <= revs[i - 1].rev) throw Object.assign(new Error("revs must increase"), { status: 400 });
    if (revs.some((r) => r.content.length > MAX_CONTENT)) throw Object.assign(new Error("content too large"), { status: 413 });
    const wanted = typeof body.id === "string" && ID_RE.test(body.id) ? body.id : null;
    const existing = wanted ? load(wanted) : null;
    if (existing && existing.head.content === revs[revs.length - 1].content) return { entry: existing, reused: true };
    const id = wanted && !existing ? wanted : newId();
    fs.mkdirSync(noteDir(id), { recursive: true });
    const meta = { id, title: cleanTitle(body.title), createdAt: revs[0].ts || Date.now(), aiWritable: body.aiWritable !== false, deleted: false, ...owner(body) };
    backend.writeMeta(id, meta);
    backend.writeHistory(id, revs.map((r) => ({ rev: r.rev, ts: Number.isFinite(r.ts) ? r.ts : Date.now(), ...provenance(r), content: r.content })));
    cache.delete(id);
    return { entry: load(id), reused: false };
  }

  function patchMeta(entry, body) {
    const meta = { ...entry.meta };
    if (body.title !== undefined) meta.title = cleanTitle(body.title);
    if (body.aiWritable !== undefined) meta.aiWritable = !!body.aiWritable;
    if (body.deleted !== undefined) meta.deleted = !!body.deleted;
    backend.writeMeta(meta.id, meta);
    entry.meta = meta;
  }

  // An encrypted note belongs to one encrypted chat (closing the chat deletes it, and its
  // deleted-notes list is per chat); a shared note on disk belongs to nobody.
  function owner(body) {
    return owned && typeof body.tabId === "string" && body.tabId ? { tabId: body.tabId.slice(0, 120) } : {};
  }

  // ---------------------------------------------------------------- HTTP

  function fail(res, e) {
    sendJson(res, e.status || (e instanceof SyntaxError ? 400 : 500), { error: e.message || String(e) });
  }

  // Routes under `base` (/api/stickies, /api/vault/stickies). Returns true when handled.
  function handle(req, res) {
    const url = new URL(req.url, "http://x");
    const all = url.pathname.split("/").filter(Boolean);
    if (all.length < base.length || base.some((p, i) => all[i] !== p)) return false;
    const parts = ["api", "stickies", ...all.slice(base.length)];   // ["api","stickies",id?,sub?,n?]
    const id = parts[2];
    const sub = parts[3];
    if (guard) {
      if (id === "events") { sendJson(res, 404, { error: "use /api/stickies/events" }); return true; }
      if (!guard(req, res)) return true;
      res.setHeader("Cache-Control", "no-store");
    }
    try { return route(req, res, url, parts, id, sub); }
    catch (e) { fail(res, e); return true; }
  }

  function route(req, res, url, parts, id, sub) {

    // GET /api/stickies?ids=a,b  → those notes with content (missing ids are listed apart)
    // GET /api/stickies          → every note, without content, newest first
    if (!id && req.method === "GET") {
      const ids = url.searchParams.get("ids");
      if (ids !== null) {
        const want = ids.split(",").map((s) => s.trim()).filter(Boolean).slice(0, 200);
        const notes = [], missing = [];
        for (const w of want) {
          const e = load(w);
          if (e) notes.push(publicNote(e)); else missing.push(w);
        }
        sendJson(res, 200, { notes, missing });
        return true;
      }
      scanAll();
      const withDeleted = url.searchParams.get("deleted") === "1";
      const q = (url.searchParams.get("q") || "").trim().toLowerCase();
      const ownerTab = owned ? url.searchParams.get("tabId") : null;
      const notes = [...cache.values()]
        .filter((e) => withDeleted || !e.meta.deleted)
        .filter((e) => !ownerTab || e.meta.tabId === ownerTab)
        .filter((e) => !q || (e.meta.title || "").toLowerCase().includes(q) || (e.head.content || "").toLowerCase().includes(q))
        .map((e) => publicNote(e, false))
        .sort((a, b) => b.updatedAt - a.updatedAt);
      sendJson(res, 200, { notes });
      return true;
    }

    // GET /api/stickies/events → SSE: {id, rev, kind} for every change, from any window.
    if (id === "events" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache", Connection: "keep-alive" });
      res.write("retry: 3000\n\n");
      listeners.add(res);
      const ka = setInterval(() => { try { res.write(": ka\n\n"); } catch {} }, 25000);
      // On `res`, not `req`: see the Node req-close note in the project memory.
      res.on("close", () => { clearInterval(ka); listeners.delete(res); });
      return true;
    }

    // POST …/drop {tabId} → every note of that (encrypted) chat removed for good.
    if (id === "drop" && req.method === "POST" && owned) {
      readBody(req)
        .then((body) => {
          scanAll();
          let n = 0;
          for (const e of [...cache.values()]) {
            if (!body.tabId || e.meta.tabId !== body.tabId) continue;
            broadcast(e, "purge");
            fs.rmSync(noteDir(e.meta.id), { recursive: true, force: true });
            cache.delete(e.meta.id);
            n++;
          }
          sendJson(res, 200, { ok: true, dropped: n });
        })
        .catch((e) => fail(res, e));
      return true;
    }

    // POST /api/stickies/import → { note, reused } (see importNote)
    if (id === "import" && req.method === "POST") {
      readBody(req)
        .then((body) => {
          const r = importNote(body);
          if (!r.reused) broadcast(r.entry, "write");
          sendJson(res, 200, { note: publicNote(r.entry), reused: r.reused });
        })
        .catch((e) => fail(res, e));
      return true;
    }

    if (!id && req.method === "POST") {
      readBody(req)
        .then((body) => { const e = createNote(body); broadcast(e, "write"); sendJson(res, 200, { note: publicNote(e) }); })
        .catch((e) => fail(res, e));
      return true;
    }

    if (!id || !ID_RE.test(id)) { sendJson(res, 400, { error: "bad id" }); return true; }

    if (!sub && req.method === "GET") {
      const e = load(id);
      if (!e) sendJson(res, 404, { error: "not found" });
      else sendJson(res, 200, { note: publicNote(e) });
      return true;
    }

    // GET /api/stickies/:id/history → revisions newest first, without content
    if (sub === "history" && req.method === "GET") {
      const e = load(id);
      if (!e) { sendJson(res, 404, { error: "not found" }); return true; }
      const revs = readHistory(id).map(({ content, ...r }) => ({ ...r, size: Buffer.byteLength(content, "utf8") })).reverse();
      sendJson(res, 200, { revs });
      return true;
    }

    // GET /api/stickies/:id/export → the note and its whole ledger (content included)
    if (sub === "export" && req.method === "GET") {
      const e = load(id);
      if (!e) { sendJson(res, 404, { error: "not found" }); return true; }
      const { content, ...meta } = publicNote(e);
      sendJson(res, 200, { note: meta, revs: readHistory(id) });
      return true;
    }

    // GET /api/stickies/:id/rev/:n → one revision with content
    if (sub === "rev" && req.method === "GET") {
      const n = Number(parts[4]);
      const rec = load(id) && readHistory(id).find((r) => r.rev === n);
      if (!rec) sendJson(res, 404, { error: "not found" });
      else sendJson(res, 200, { rev: rec });
      return true;
    }

    const mutate = (fn) => {
      readBody(req)
        .then((body) => serial(id, () => {
          const e = load(id);
          if (!e) { sendJson(res, 404, { error: "not found" }); return; }
          const before = e.head.rev;
          const r = fn(e, body) || {};
          if (r.conflict) { sendJson(res, 409, { error: "conflict", note: publicNote(e) }); return; }
          if (e.head.rev !== before) broadcast(e, "write");
          else if (r.meta) broadcast(e, "meta");
          sendJson(res, 200, { note: publicNote(e), ...(r.unchanged ? { unchanged: true } : {}) });
        }))
        .catch((e) => fail(res, e));
      return true;
    };

    // DELETE /api/stickies/:id → removed from disk for good (it became one chat's own note,
    // kept in that browser). The soft delete (PATCH deleted) is what the dock's Delete does.
    if (!sub && req.method === "DELETE") {
      serial(id, () => {
        const e = load(id);
        if (!e) { sendJson(res, 404, { error: "not found" }); return; }
        broadcast(e, "purge");
        fs.rmSync(noteDir(id), { recursive: true, force: true });
        cache.delete(id);
        sendJson(res, 200, { ok: true });
      }).catch((e) => fail(res, e));
      return true;
    }

    if (!sub && req.method === "PUT") return mutate(writeNote);
    if (!sub && req.method === "PATCH") return mutate((e, body) => { patchMeta(e, body); return { meta: true }; });
    if (sub === "restore" && req.method === "POST") return mutate(restoreNote);

    sendJson(res, 405, { error: "method not allowed" });
    return true;
  }

  return { handle, forget };
}

const plain = createStore({ base: ["api", "stickies"], idPrefix: "s", backend: plainBackend(path.join(config.DATA_DIR, "stickies")) });
const sealed = createStore({
  base: ["api", "vault", "stickies"], idPrefix: "v", owned: true,
  backend: sealedBackend(path.join(vault.VAULT_DIR, "stickies")),
  guard: (req, res) => vault.requireSession(req, res),
});
vault.onLock(() => sealed.forget());   // decrypted notes leave memory with the key

module.exports = { handle: plain.handle, vaultHandle: sealed.handle };
