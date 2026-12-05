// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Xiuwen Zheng

// Encrypted chat tabs (plan: encryption.md §4.1). The browser keeps only a stub of an
// encrypted tab in IndexedDB ({ id, vault: true }); the conversation itself is here:
//
//   vault/tabs/<tabId>.hkv        sealed JSON { id, rev, updatedAt, tab }
//   vault/tabs/<tabId>.hkv.prev   the version before the last write
//
// Writes are optimistic like sticky notes: PUT names the revision it was based on and
// gets 409 + the current revision when that is no longer the head (two windows, or the
// Mac and the iPad, editing one chat). Writing needs only the vault public key, so a
// save that lands just after an auto-lock is still kept (vault.requireWriter).

const fs = require("fs");
const path = require("path");
const { sendJson, readBody } = require("./utils");
const vault = require("./vault");

const DIR = path.join(vault.VAULT_DIR, "tabs");
const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

const revs = new Map();      // tabId -> head revision (not secret; kept across locks)
const queues = new Map();    // tabId -> promise chain: one write at a time per tab

function serial(id, fn) {
  const prev = queues.get(id) || Promise.resolve();
  const next = prev.then(fn, fn);
  queues.set(id, next.catch(() => {}));
  return next;
}

const fileOf = (id) => path.join(DIR, `${id}.hkv`);
const contextOf = (id) => `tab:${id}`;

function readTab(id) {
  const rec = JSON.parse(vault.readSealed(fileOf(id), contextOf(id)).toString("utf8"));
  if (rec.id !== id) throw new Error("tab file does not match its name");
  revs.set(id, rec.rev);
  return rec;
}

/** Current head revision: cached, or read from the file (needs the unlock), 0 if none. */
function headRev(id) {
  if (revs.has(id)) return revs.get(id);
  if (!fs.existsSync(fileOf(id))) { revs.set(id, 0); return 0; }
  return readTab(id).rev;   // throws 423 when locked
}

function noStore(res) { res.setHeader("Cache-Control", "no-store"); }

function fail(res, e) {
  sendJson(res, e.status || (e instanceof SyntaxError ? 400 : 500), { error: e.message || String(e), ...(e.locked ? { locked: true } : {}) });
}

/** Routes under /api/vault/tabs. Returns true when handled. */
function handle(req, res) {
  const url = new URL(req.url, "http://x");
  const parts = url.pathname.split("/").filter(Boolean);   // ["api","vault","tabs",id?]
  if (parts[0] !== "api" || parts[1] !== "vault" || parts[2] !== "tabs") return false;
  const id = parts[3];
  noStore(res);

  if (!id && req.method === "GET") {
    if (!vault.requireSession(req, res)) return true;
    const ids = url.searchParams.get("ids");
    if (ids !== null) {
      const tabs = [], missing = [], broken = [];
      for (const w of ids.split(",").map((s) => s.trim()).filter(Boolean).slice(0, 500)) {
        if (!ID_RE.test(w) || !fs.existsSync(fileOf(w))) { missing.push(w); continue; }
        try { const r = readTab(w); tabs.push({ id: w, rev: r.rev, updatedAt: r.updatedAt, tab: r.tab }); }
        catch (e) { if (e.locked) { fail(res, e); return true; } broken.push({ id: w, error: e.message }); }
      }
      sendJson(res, 200, { tabs, missing, broken });
      return true;
    }
    let names = [];
    try { names = fs.readdirSync(DIR); } catch { /* none yet */ }
    const list = names.filter((n) => n.endsWith(".hkv")).map((n) => {
      const st = fs.statSync(path.join(DIR, n));
      return { id: n.slice(0, -4), bytes: st.size, mtime: st.mtimeMs };
    });
    sendJson(res, 200, { tabs: list });
    return true;
  }

  if (!id || !ID_RE.test(id)) { sendJson(res, 400, { error: "bad id" }); return true; }

  if (req.method === "PUT") {
    if (!vault.requireWriter(req, res)) return true;
    readBody(req)
      .then((body) => serial(id, () => {
        if (!body.tab || typeof body.tab !== "object" || body.tab.id !== id) throw Object.assign(new Error("tab with matching id required"), { status: 400 });
        if (!Number.isInteger(body.baseRev)) throw Object.assign(new Error("baseRev required"), { status: 400 });
        const head = headRev(id);
        if (body.baseRev !== head) { sendJson(res, 409, { error: "conflict", rev: head }); return; }
        const rec = { id, rev: head + 1, updatedAt: Date.now(), tab: body.tab };
        vault.writeSealed(fileOf(id), JSON.stringify(rec), contextOf(id));
        revs.set(id, rec.rev);
        sendJson(res, 200, { rev: rec.rev, updatedAt: rec.updatedAt });
      }))
      .catch((e) => fail(res, e));
    return true;
  }

  if (req.method === "DELETE") {
    if (!vault.requireSession(req, res)) return true;
    serial(id, () => {
      for (const f of [fileOf(id), `${fileOf(id)}.prev`]) { try { fs.unlinkSync(f); } catch { /* absent */ } }
      revs.delete(id);
      sendJson(res, 200, { ok: true });
    }).catch((e) => fail(res, e));
    return true;
  }

  sendJson(res, 405, { error: "method not allowed" });
  return true;
}

module.exports = { handle };
