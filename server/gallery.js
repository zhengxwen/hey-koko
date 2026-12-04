// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Xiuwen Zheng

// The gallery: every generated (and, later, uploaded) media file lands on disk under
// ~/.hey-koko/gallery/ with an append-only ledger, instead of living only as base64
// inside a browser IndexedDB record. A video costs tens of GPU-minutes; it must not
// die with a cleared browser store.
//
// Layout:
//   gallery/2026-08/20260806-143012_wan22-t2v_s123456789.mp4   ← the artifact
//   gallery/2026-08/.20260806-143012_wan22-t2v_s123456789.mp4.jpg  ← thumbnail (derived)
//   gallery/index.jsonl                                        ← the ledger
//
// The ledger is JSON Lines, append-only: one JSON object per line, deletes appended as
// tombstones. A torn write costs at most the last line (skipped on load) instead of the
// whole index — the same failure mode that made the IndexedDB "one big record" design
// lose everything. Thumbnails are a derived cache: never in the ledger, deletable at
// will, regenerated on demand.
//
// IDs are the gallery-relative path ("2026-08/<name>.mp4"). One key, never two, so the
// ledger and the filesystem cannot drift apart.
//
// Sealed media (encryption.md §4.3) — what an encrypted chat generates or attaches:
//   gallery/sealed/2026-11/<random>.<ext>      the file, sealed (vault-crypto format)
//   gallery/sealed/2026-11/.<random>.<ext>.jpg  its thumbnails, sealed too
// Its ledger line carries only { path, ts, kind, sealed, bytes, enc }: the prompt, model,
// seed, names, description, folder and rating are inside `enc` (sealed JSON). While the
// vault is locked — or for a caller without an unlocked session — a sealed item is
// counted, never listed, and its bytes are refused with 423. Served bytes are no-store.
//
// Chat-owned items — a picture or clip a conversation has taken for itself (the 📎 on a
// bubble): the entry carries `ownerTab`, and from then on it is that chat's, not the
// gallery's. See "chat-owned items" below.
//   gallery/chat/2026-11/<same name as the original>   a chat's own COPY (sealed/chat/… when sealed)
// Claiming a file nothing else uses moves nothing: the entry is relabelled where it is.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");
const config = require("./config");
const { sendJson, readBody } = require("./utils");
const { findTool } = require("./find-tool");
const vault = require("./vault");
const vc = require("./vault-crypto");

const GALLERY_DIR = path.join(config.DATA_DIR, "gallery");
const SEALED_ROOT = "sealed";
const isSealedId = (id) => String(id || "").startsWith(`${SEALED_ROOT}/`);
const mediaCtx = (id) => `media:${id}`;
const metaCtx = (id) => `media-meta:${id}`;
const thumbCtx = (id, variant) => `media-thumb:${id}:${variant || ""}`;
const INDEX_FILE = path.join(GALLERY_DIR, "index.jsonl");

const MIME_EXT = {
  "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif",
  "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov",
  "audio/mpeg": "mp3", "audio/wav": "wav", "audio/flac": "flac",
  "model/gltf-binary": "glb",
};
const EXT_MIME = Object.fromEntries(Object.entries(MIME_EXT).map(([m, e]) => [e, m]));

// ---------------------------------------------------------------- ledger state

let entries = null;          // Map<id, entry> — live entries, tombstones applied
let hashIndex = null;        // Map<contentHash, id> — upload dedup
let folders = null;          // Map<fid, {fid, name, ts}> — virtual folders (metadata only)
let tombstoneCount = 0;
// Decrypted views of sealed entries (id → entry). Only while the vault is unlocked.
const sealedCache = new Map();
// Former plain id → the sealed id it became (sealExisting). Read out of the sealed
// metadata, so it exists only while unlocked — the old name says when, with which model
// and from which file, and leaving it in the clear would undo half of the encryption.
let forwardMap = null;
vault.onLock(() => { sealedCache.clear(); forwardMap = null; });

// What an entry IS, for anyone allowed to see it: the ledger record itself, or — for a
// sealed one — its decrypted metadata. null when it cannot be read right now.
function view(rec) {
  if (!rec) return null;
  if (!rec.sealed) return rec;
  if (!vault.isUnlocked()) return null;
  let v = sealedCache.get(rec.path);
  if (!v) {
    try {
      const plain = JSON.parse(vault.openBuffer(Buffer.from(rec.enc, "base64"), metaCtx(rec.path)).toString("utf8"));
      v = { ...plain, path: rec.path, sealed: true, ts: rec.ts, kind: rec.kind, bytes: rec.bytes };
    } catch (e) {
      console.warn(`[gallery] sealed entry ${rec.path} unreadable: ${e.message}`);
      return null;
    }
    sealedCache.set(rec.path, v);
  }
  return v;
}

// A sealed entry's ledger line from its full (plain) metadata.
function sealRecord(plain) {
  const { path: id, ts, kind, bytes } = plain;
  const inner = { ...plain };
  for (const k of ["path", "ts", "kind", "bytes", "sealed", "sealedHash", "deduped"]) delete inner[k];
  const rec = { path: id, ts, kind, sealed: true, bytes, enc: vault.sealBuffer(JSON.stringify(inner), metaCtx(id)).toString("base64") };
  if (plain.sealedHash) rec.sealedHash = plain.sealedHash;
  return rec;
}

// Change one entry the ledger way (append a fresh full record, later line wins). For a
// sealed entry the change is made on its decrypted view and sealed again — so it needs
// the vault unlocked (throws 423 otherwise).
function updateEntry(id, fn) {
  load();
  const cur = entries.get(id);
  if (!cur) return null;
  if (!cur.sealed) {
    const next = fn({ ...cur });
    entries.set(id, next);
    append(next);
    return next;
  }
  const plain = view(cur);
  if (!plain) throw Object.assign(new Error("vault locked"), { status: 423, locked: true });
  const nextPlain = fn({ ...plain });
  const rec = { ...sealRecord(nextPlain), ...(cur.sealedHash ? { sealedHash: cur.sealedHash } : {}) };
  entries.set(id, rec);
  sealedCache.set(id, nextPlain);
  append(rec);
  return nextPlain;
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

// Replay index.jsonl into memory. Unparseable lines are skipped, not fatal: a torn
// final line from a hard kill must not take the whole gallery down with it.
function load() {
  if (entries) return;
  entries = new Map();
  hashIndex = new Map();
  folders = new Map();
  tombstoneCount = 0;
  let raw = "";
  try { raw = fs.readFileSync(INDEX_FILE, "utf8"); } catch { return; }
  let bad = 0;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { bad++; continue; }
    if (rec.op === "delete") {
      const gone = entries.get(rec.path);
      if (gone?.contentHash) hashIndex.delete(gone.contentHash);
      if (gone?.sealedHash) hashIndex.delete(gone.sealedHash);
      entries.delete(rec.path);
      tombstoneCount++;
    } else if (rec.op === "folder") {
      // Virtual folder: fid is the stable identity, the name is just its label.
      // A rename is the same fid appended with a new name — later line wins.
      if (rec.fid) folders.set(rec.fid, { fid: rec.fid, name: rec.name || "", ts: rec.ts });
    } else if (rec.op === "folder-delete") {
      if (rec.fid) folders.delete(rec.fid);
    } else if (rec.path) {
      entries.set(rec.path, rec);
      // A chat-owned item is nobody's dedup target (see claimForChat). Its line can come
      // AFTER the one that indexed it, so the mapping is taken back, not just skipped.
      // (A sealed one's owner is inside `enc`; recordSealed checks it on a hit instead.)
      if (rec.contentHash) {
        if (!rec.ownerTab) hashIndex.set(rec.contentHash, rec.path);
        else if (hashIndex.get(rec.contentHash) === rec.path) hashIndex.delete(rec.contentHash);
      }
      if (rec.sealedHash) hashIndex.set(rec.sealedHash, rec.path);
    }
  }
  if (bad) console.warn(`[gallery] skipped ${bad} unparseable ledger line(s)`);
  console.log(`[gallery] ${entries.size} item(s) loaded from ledger`);
}

function append(rec) {
  ensureDir(GALLERY_DIR);
  fs.appendFileSync(INDEX_FILE, JSON.stringify(rec) + "\n");
}

// ---------------------------------------------------------------- naming

function two(n) { return String(n).padStart(2, "0"); }

function monthOf(d) { return `${d.getFullYear()}-${two(d.getMonth() + 1)}`; }

function stampOf(d) {
  return `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-` +
         `${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
}

// Filesystem-safe, still readable. CJK and other non-ASCII stay (APFS/ext4/NTFS all
// take them); only path-hostile characters go.
function sanitize(s, max) {
  // Also strips # & % — those are path-legal but would have to survive a URL
  // round-trip to /api/gallery/file/<id>, and % in particular risks double-decoding.
  return String(s || "")
    .replace(/[/\\:*?"<>|#&%\x00-\x1f]/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, max);
}

// The model segment of a generated file's name. This is the canonical id
// ("wan2.2-14b-i2v"), NOT the filename that ran: the id is already lowercase, already
// free of the quantisation token, and stays put when another build is downloaded — so
// the gallery folder sorts and groups by model instead of by build. The exact file and
// its tier are still on the ledger line (model / precisionUsed).
// ":" separates a mode and is not legal in a filename, so it becomes "-".
function shortModel(modelId, model) {
  const base = String(modelId || model || "model")
    .replace(/\.(safetensors|ckpt|gguf|pt|sft)$/i, "")
    .replace(/:/g, "-");
  return sanitize(base.toLowerCase().replace(/_/g, "-"), 32) || "model";
}

function extFor(mime, kind) {
  if (MIME_EXT[mime]) return MIME_EXT[mime];
  const guess = String(mime || "").split("/")[1];
  if (guess && /^[a-z0-9]{2,5}$/.test(guess)) return guess;
  return kind === "video" ? "mp4" : kind === "mesh" ? "glb" : "png";
}

// Same-second collisions get -b, -c, … then a random tail. Uniqueness is on the FULL
// filename, which is also what the thumbnail name (".<filename>.jpg") keys off.
function uniquePath(dirAbs, rel, base, ext) {
  for (let i = 0; i < 26; i++) {
    const name = i === 0 ? `${base}.${ext}` : `${base}-${String.fromCharCode(97 + i)}.${ext}`;
    if (!fs.existsSync(path.join(dirAbs, name))) return { name, id: `${rel}/${name}` };
  }
  const name = `${base}-${crypto.randomBytes(3).toString("hex")}.${ext}`;
  return { name, id: `${rel}/${name}` };
}

// ---------------------------------------------------------------- write

// Record one artifact: write the file, append the ledger line, return the entry.
// `meta.ts` may back-date the record (history migration) — the file's mtime is set to
// match so Finder's time order agrees with the filename.
function record({ kind, mime, b64, buffer, meta = {} }) {
  load();
  const buf = buffer || Buffer.from(String(b64 || "").replace(/^data:[^,]+,/, ""), "base64");
  if (!buf.length) throw new Error("empty media buffer");

  const source = meta.source === "upload" ? "upload" : "generated";
  const wantDedup = meta.dedup !== undefined ? !!meta.dedup : source === "upload";
  // Attached in a chat that owns these exact bytes already — its own picture dragged back
  // into its composer as the next reference image: that IS the chat's file. Filing it
  // again would put a copy back in the gallery the user just took it out of.
  if (wantDedup && meta.tab) {
    const own = ownedTwin(buf, String(meta.tab), !!meta.sealed);
    if (own) return { ...own, deduped: true };
  }
  if (meta.sealed) return recordSealed({ kind, mime, buf, meta, source });

  // Content dedup, for every path that registers media we did not just render: the same
  // reference image gets dragged in over and over, and history migration re-imports the
  // same bytes from every message that copied them. Live renders skip it — their pixels
  // are unique by construction, and hashing a multi-hundred-MB video is not free.
  let contentHash;
  if (wantDedup) {
    contentHash = crypto.createHash("sha256").update(buf).digest("hex");
    const hit = hashIndex.get(contentHash);
    if (hit && entries.has(hit) && !entries.get(hit).ownerTab && fs.existsSync(path.join(GALLERY_DIR, hit))) {
      return { ...entries.get(hit), deduped: true };
    }
  }

  const when = meta.ts ? new Date(meta.ts) : new Date();
  const rel = monthOf(when);
  const dirAbs = path.join(GALLERY_DIR, rel);
  ensureDir(dirAbs);

  const ext = extFor(mime, kind);
  const stamp = stampOf(when);
  let base;
  if (source === "upload") {
    const stem = sanitize(String(meta.originalName || "").replace(/\.[^.]+$/, ""), 40);
    base = `${stamp}_upload${stem ? `_${stem}` : ""}`;
  } else {
    const seedPart = meta.seed !== undefined && meta.seed !== null ? `_s${meta.seed}` : "";
    const idxPart = meta.batchIndex ? `_${meta.batchIndex + 1}` : "";
    base = `${stamp}_${shortModel(meta.modelId, meta.model)}${seedPart}${idxPart}`;
  }

  const { name, id } = uniquePath(dirAbs, rel, base, ext);
  const abs = path.join(dirAbs, name);
  const tmp = `${abs}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, abs);
  if (meta.ts) { try { fs.utimesSync(abs, when, when); } catch { /* cosmetic only */ } }

  const entry = {
    path: id,
    ts: when.getTime(),
    kind: kind || "image",
    source,
    mime: mime || EXT_MIME[ext] || "application/octet-stream",
    bytes: buf.length,
    ...describedBy(meta),
    contentHash,
  };
  for (const k of Object.keys(entry)) if (entry[k] === undefined) delete entry[k];

  entries.set(id, entry);
  if (contentHash) hashIndex.set(contentHash, id);
  append(entry);
  return entry;
}

// The descriptive half of an entry — what a render or upload says about itself. Shared by
// plain and sealed records (a sealed one keeps all of it inside `enc`).
function describedBy(meta) {
  return {
    model: meta.model,          // the exact file that ran — for reproduction / forensics
    modelId: meta.modelId,      // canonical identity — what the UI groups and filters by
    prompt: meta.prompt,
    // The caption the image model ACTUALLY received, when an in-graph upsampler rewrote the
    // prompt (FLUX 3 Klein). `prompt` stays what the user typed.
    expandedPrompt: meta.expandedPrompt,
    negative: meta.negative,
    seed: meta.seed,
    width: meta.width,
    height: meta.height,
    fps: meta.fps,
    length: meta.length,
    // Audio has no pixels, so its "size" is its DURATION. Kept as its own field rather
    // than folded into `length`, which counts video FRAMES.
    seconds: meta.seconds,
    precisionUsed: meta.precisionUsed,
    params: meta.params,
    conversationId: meta.conversationId,
    msgId: meta.msgId,
    batchIndex: meta.batchIndex,
    originalName: meta.originalName,
    partial: meta.partial,          // salvaged prefix of an interrupted render
    migrated: meta.migrated,        // came from the one-time history migration, not a fresh render
    fromArchive: meta.fromArchive,  // which archive it was pulled out of, when migrated
  };
}

// An encrypted chat's media. Writing needs only the vault's public key (a render can
// finish after the auto-lock). The name is random: nothing about the content, the model
// or the time is in it. Upload dedup uses a keyed hash, and only while unlocked — a bare
// sha256 in the ledger would let anyone confirm "this exact picture is in here".
//
// Encrypted files start out HIDDEN (🙈): unlocking is for the chat that made them, not
// a reason for them to turn up on the gallery's grid and filmstrip in front of whoever
// is looking at the screen. 👁 Unhide puts one back like any hidden file.
function recordSealed({ kind, mime, buf, meta, source }) {
  const wantDedup = meta.dedup !== undefined ? !!meta.dedup : source === "upload";
  let sealedHash;
  if (wantDedup && vault.isUnlocked()) {
    sealedHash = sealedHashOf(buf);
    const hit = hashIndex.get(sealedHash);
    if (hit && entries.has(hit) && fs.existsSync(path.join(GALLERY_DIR, hit))) {
      const v = view(entries.get(hit));
      if (v && !v.ownerTab) return withPlainTwin({ ...v, deduped: true }, buf, source);
    }
  }
  const when = meta.ts ? new Date(meta.ts) : new Date();
  const plain = writeSealedItem(buf, {
    ts: when.getTime(), kind: kind || "image", source, mime,
    ...describedBy(meta), hidden: true,
  }, extFor(mime, kind), sealedHash);
  return withPlainTwin(plain, buf, source);
}

// A sealed drop whose bytes are ALSO filed in the clear: the caller is told (plainTwin),
// because encrypting one copy while the other sits next to it in plain text protects
// nothing. Only uploads carry a content hash, so only an uploaded twin is found.
function withPlainTwin(entry, buf, source) {
  if (source !== "upload") return entry;
  const twin = hashIndex.get(crypto.createHash("sha256").update(buf).digest("hex"));
  return twin && entries.get(twin) && !entries.get(twin).sealed ? { ...entry, plainTwin: twin } : entry;
}

// The one place a sealed item is created. `fields` is its full plain metadata (without
// path/bytes, which are decided here); the name is random, so nothing about the content,
// the model or the time is in it. `at` ({ rel, name }) files it elsewhere under a given
// (already random) name instead — a chat's own copy keeps the name the chat knows it by.
function writeSealedItem(buf, fields, ext, sealedHash, at) {
  const when = new Date(fields.ts || Date.now());
  const rel = at?.rel || `${SEALED_ROOT}/${monthOf(when)}`;
  const dirAbs = path.join(GALLERY_DIR, rel);
  ensureDir(dirAbs);
  let name = at?.name && !fs.existsSync(path.join(dirAbs, at.name)) ? at.name : null;
  while (!name || fs.existsSync(path.join(dirAbs, name))) name = `${crypto.randomBytes(8).toString("hex")}.${ext}`;
  const id = `${rel}/${name}`;
  vault.writeSealed(path.join(dirAbs, name), buf, mediaCtx(id), { keepPrev: false });
  const plain = {
    ...fields, path: id, ts: when.getTime(), kind: fields.kind || "image",
    mime: fields.mime || EXT_MIME[ext] || "application/octet-stream",
    bytes: buf.length, sealed: true,
  };
  for (const k of Object.keys(plain)) if (plain[k] === undefined) delete plain[k];
  const rec = sealRecord(plain);
  if (sealedHash) { rec.sealedHash = sealedHash; hashIndex.set(sealedHash, id); }
  entries.set(id, rec);
  if (vault.isUnlocked()) sealedCache.set(id, plain);
  append(rec);
  return plain;
}

// The keyed content hash sealed items dedup on. Needs the vault unlocked.
function sealedHashOf(buf) {
  const key = vault.derivedKey("gallery-dedup");
  try { return "h" + crypto.createHmac("sha256", key).update(buf).digest("hex"); }
  finally { key.fill(0); }
}

// Encrypt an item that is already filed in the clear (plan §4.3 "加密已有作品"): seal a
// copy, carry every field across (prompt, rating, folder, description …) inside the
// sealed metadata, seal the thumbnails that already exist, then delete the plain file
// and its thumbnails. Returns the sealed id, or null when the item already was one.
// Callers then repoint the references (rewriteArchiveRefs here, the browser for its
// tabs) and compact the ledger, which is what takes the plain metadata off disk.
//
// The sealed copy starts hidden, as every encrypted file does (see recordSealed).
//
// When the same bytes are already sealed (dropped into an encrypted chat earlier), that
// item is reused rather than doubled, hidden or not as the user left it. Either way the
// old id is remembered — inside the sealed metadata — so a reference nobody could repoint
// (another browser's tabs) still resolves while unlocked.
function sealExisting(id) {
  load();
  const cur = entries.get(id);
  if (!cur) throw Object.assign(new Error("not in gallery"), { status: 404 });
  if (cur.sealed) return null;
  if (!vault.isUnlocked()) throw Object.assign(new Error("vault locked"), { status: 423, locked: true });
  const abs = absPathOf(id);
  if (!abs || !fs.existsSync(abs)) throw Object.assign(new Error("file missing"), { status: 404 });
  const buf = fs.readFileSync(abs);
  const sealedHash = sealedHashOf(buf);
  const hit = hashIndex.get(sealedHash);
  let to;
  if (hit && entries.get(hit)?.sealed && fs.existsSync(path.join(GALLERY_DIR, hit))) {
    to = hit;
    updateEntry(hit, (p) => ({ ...p, formerIds: [...new Set([...(p.formerIds || []), id])] }));
  } else {
    const fields = { ...cur, formerIds: [id], hidden: true };
    for (const k of ["path", "bytes", "sealed", "sealedHash", "contentHash", "deduped", "enc"]) delete fields[k];
    const ext = path.extname(abs).slice(1).toLowerCase() || extFor(cur.mime, cur.kind);
    to = writeSealedItem(buf, fields, ext, sealedHash).path;
    // Thumbnails that exist are sealed across rather than re-rendered: some of them were
    // made by a browser (no ffmpeg here, or a 3D model) and cannot be made again on demand.
    for (const variant of ["", ...Object.keys(THUMB_VARIANTS)]) {
      const from = thumbPathOf(id, variant);
      const dest = thumbPathOf(to, variant);
      if (!from || !dest || !fs.existsSync(from)) continue;
      try { vault.writeSealed(dest, fs.readFileSync(from), thumbCtx(to, variant), { keepPrev: false }); }
      catch (e) { console.warn(`[gallery] thumbnail of ${id} not carried over: ${e.message}`); }
    }
  }
  remove([id]);
  if (forwardMap) forwardMap.set(id, to);
  return to;
}

// Where a former plain id lives now (see sealExisting). Only while unlocked.
function forwardOf(id) {
  if (!vault.isUnlocked()) return null;
  load();
  if (!forwardMap) {
    forwardMap = new Map();
    for (const rec of entries.values()) {
      if (!rec.sealed) continue;
      for (const f of view(rec)?.formerIds || []) forwardMap.set(f, rec.path);
    }
  }
  const to = forwardMap.get(id);
  return to && entries.has(to) ? to : null;
}

// Never let a bookkeeping failure break a generation that already succeeded: the user's
// pixels matter more than the ledger line. Returns ids (nulls dropped).
function recordMany(items) {
  const ids = [];
  for (const it of items) {
    try {
      ids.push(record(it).path);
    } catch (err) {
      console.error(`[gallery] record failed: ${err.message}`);
      ids.push(null);
    }
  }
  return ids;
}

// ---------------------------------------------------------------- read

// `canSee` = the caller may read sealed entries (it holds an unlocked session). Server-side
// callers acting for such a request pass true; the default is the server's own state.
function get(id, canSee = vault.isUnlocked()) {
  load();
  const rec = entries.get(id);
  if (!rec) return null;
  if (rec.sealed && !canSee) return null;
  return view(rec);
}

/** Is this id a sealed (encrypted-chat) item? */
function isSealed(id) { return isSealedId(id); }

function absPathOf(id) {
  const abs = path.normalize(path.join(GALLERY_DIR, id));
  // Ledger membership is the real gate (ids are keys, not user input), but normalize
  // and re-check the prefix anyway.
  return abs.startsWith(GALLERY_DIR) ? abs : null;
}

function list({ type, model, source, q, rating, hidden, owned, before, beforePath, limit = 60, folder, canSee = false } = {}) {
  load();
  const needle = String(q || "").toLowerCase();
  let all = [];
  let sealedLocked = 0;
  for (const rec of entries.values()) {
    if (!rec.sealed) { all.push(rec); continue; }
    const v = canSee ? view(rec) : null;
    if (v) all.push(v); else sealedLocked++;
  }
  // A chat's own files are not the gallery's, so "" leaves them out like it leaves out
  // hidden ones. "include" is for 🧹, which has to see a chat-owned file its chat let go
  // of; "only" lists nothing but those.
  if (owned === "only") all = all.filter((e) => !!e.ownerTab);
  else if (owned !== "include") all = all.filter((e) => !e.ownerTab);
  // Hidden is the ONLY facet with a non-empty default: the point of hiding a file is that
  // it stops turning up, so "" excludes rather than "does not filter". "include" shows
  // everything, "only" is how you find what you hid in order to unhide it. Applied first
  // so every other facet counts within the visible set.
  // Encrypted files start hidden, so the default view says how many it is keeping back
  // (sealedHidden) — otherwise unlocking looks as if it did nothing.
  let sealedHidden = 0;
  if (hidden === "only") all = all.filter((e) => !!e.hidden);
  else if (hidden !== "include") {
    all = all.filter((e) => {
      if (!e.hidden) return true;
      if (e.sealed) sealedHidden++;
      return false;
    });
  }
  if (type) all = all.filter((e) => e.kind === type);
  // Folder facet: undefined = everything, "root" = unfiled, else a fid. An entry whose
  // folder was deleted (dangling fid) reads as root everywhere.
  if (folder === "root") all = all.filter((e) => !e.folder || !folders.has(e.folder));
  else if (folder) all = all.filter((e) => e.folder === folder);
  // Named values rather than numbers, because "0" would otherwise be ambiguous between
  // "rated exactly zero" and "rated at least zero" (= rated at all). Note every test is
  // written against `e.rating != null`: `>= 3` on an absent rating is false anyway, but
  // `>= 0` would sweep in every unrated file, which is precisely the confusion this
  // whole field exists to avoid.
  if (rating) {
    if (rating === "unrated") all = all.filter((e) => e.rating == null);
    else if (rating === "rated") all = all.filter((e) => e.rating != null);
    else if (rating === "zero") all = all.filter((e) => e.rating === 0);
    else {
      const min = Number(rating);
      if (Number.isFinite(min)) all = all.filter((e) => e.rating != null && e.rating >= min);
    }
  }
  // Match the canonical id: exact, or a "model:" prefix so asking for "bernini" returns
  // every mode of it. Falls back to the raw filename for anything recorded without an id.
  if (model) {
    const want = String(model).toLowerCase();
    all = all.filter((e) => {
      const id = String(e.modelId || "").toLowerCase();
      if (id) return id === want || id.startsWith(want + ":");
      return (e.model || "").toLowerCase().includes(want);
    });
  }
  if (source) all = all.filter((e) => (e.source || "generated") === source);
  if (needle) all = all.filter((e) => `${e.prompt || ""} ${e.originalName || ""} ${e.desc || ""} ${e.displayName || ""}`.toLowerCase().includes(needle));
  all.sort((a, b) => b.ts - a.ts || (a.path < b.path ? 1 : -1));
  // Cursor: everything that sorts AFTER the given entry. A timestamp alone is not a
  // cursor — a batch render writes several records in the same millisecond, and `ts <`
  // would step straight over the siblings of whichever one ended the previous page.
  // With beforePath the tie is broken exactly the way the sort above breaks it.
  if (before) {
    const bts = Number(before);
    all = beforePath
      ? all.filter((e) => e.ts < bts || (e.ts === bts && e.path < beforePath))
      : all.filter((e) => e.ts < bts);
  }
  const page = all.slice(0, Math.min(500, Math.max(1, Number(limit) || 60)));
  return { items: page, total: all.length, hasMore: all.length > page.length, sealedLocked, sealedHidden };
}

function stats(canSee = false) {
  load();
  let bytes = 0, images = 0, videos = 0, other = 0;
  // Which models are actually represented, for the gallery's model filter. Counted on the
  // MODEL (everything before the ":"), not the mode: five Bernini tasks are one entry in
  // the picker, and the list filter matches by that same prefix. Counting has to happen
  // here rather than in the browser — /list is paged, so a page never sees every model.
  const modelCount = new Map();
  let sealed = 0, owned = 0, ownedBytes = 0;
  for (const rec of entries.values()) {
    const e = rec.sealed ? (canSee ? view(rec) : null) || rec : rec;
    // The chats' own files are not in the gallery's numbers (they are not on its grid).
    if (e.ownerTab) { owned++; ownedBytes += e.bytes || 0; continue; }
    if (rec.sealed) sealed++;
    bytes += e.bytes || 0;
    if (e.kind === "image") images++;
    else if (e.kind === "video") videos++;
    else other++;
    const id = String(e.modelId || "").split(":")[0];
    if (id) modelCount.set(id, (modelCount.get(id) || 0) + 1);
  }
  const models = [...modelCount].map(([id, n]) => ({ id, n })).sort((a, b) => b.n - a.n || a.id.localeCompare(b.id));
  let thumbBytes = 0;
  const walk = (dir) => {
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const d of ents) {
      if (d.isDirectory()) walk(path.join(dir, d.name));
      else if (d.name.startsWith(".") && (d.name.endsWith(".jpg") || d.name.endsWith(".jpg.hkv"))) {
        try { thumbBytes += fs.statSync(path.join(dir, d.name)).size; } catch { /* raced */ }
      }
    }
  };
  walk(GALLERY_DIR);
  // Folder facet with zero-count folders included — an empty folder exists to be filled.
  return { count: entries.size - owned, sealed, bytes, images, videos, other, owned, ownedBytes, thumbBytes, tombstones: tombstoneCount, dir: GALLERY_DIR, models, folders: listFolders(canSee) };
}

// ---------------------------------------------------------------- delete

// The default rendition (360 on the long edge). No suffix, for the same reason it is not
// being renamed: every thumbnail on disk already has this name, including the previews
// the browser uploaded, and a rename would throw all of them away to buy tidiness.
function thumbPathOf(id, variant) {
  const abs = absPathOf(id);
  if (!abs) return null;
  const suffix = variant && THUMB_VARIANTS[variant] ? `.${variant}` : "";
  return path.join(path.dirname(abs), `.${path.basename(abs)}${suffix}.jpg${isSealedId(id) ? ".hkv" : ""}`);
}

// Everything derived from one entry. Deletion walks THIS, not a single hard-coded path —
// the moment there were two renditions, unlinking one of them started leaving the other
// behind forever (nothing else on the server ever removes a derived file).
function derivedPathsOf(id) {
  return [thumbPathOf(id), ...Object.keys(THUMB_VARIANTS).map((v) => thumbPathOf(id, v))].filter(Boolean);
}

function remove(ids) {
  load();
  let removed = 0;
  for (const id of ids || []) {
    if (!entries.has(id)) continue;
    const abs = absPathOf(id);
    if (abs) {
      try { fs.unlinkSync(abs); } catch { /* already gone */ }
      for (const th of derivedPathsOf(id)) { try { fs.unlinkSync(th); } catch { /* none */ } }
    }
    const gone = entries.get(id);
    if (gone?.contentHash) hashIndex.delete(gone.contentHash);
    if (gone?.sealedHash) hashIndex.delete(gone.sealedHash);
    entries.delete(id);
    sealedCache.delete(id);
    append({ op: "delete", path: id, ts: Date.now() });
    tombstoneCount++;
    removed++;
  }
  return { removed };
}

// The one user-editable field. It is deliberately NOT the prompt: the prompt is the
// record of what actually produced the file (and what "Run it again" reloads), so it
// stays read-only, and anything the user wants to write for their own retrieval goes
// here. Both are matched by search.
//
// Written the same way as everything else — append a fresh full record; the later
// line wins at load time, and compact() collapses the history.
function describe(id, desc) {
  const text = String(desc == null ? "" : desc).trim().slice(0, 2000);
  return updateEntry(id, (next) => { if (text) next.desc = text; else delete next.desc; return next; });
}

// Manual score, 0–5 in half steps. UNRATED AND ZERO ARE DIFFERENT THINGS here: no field
// means "not looked at yet", `rating: 0` means "looked at it, it is a reject" — a real
// verdict worth filtering for (and worth deleting in bulk). The library conflates them,
// using 0 as its clear; this one cannot, so clearing is its own value: rating === null.
//
// Written like every other edit — a fresh full record appended to the ledger, later line
// wins. Re-rating the same file a dozen times costs a dozen short lines until compact().
function rate(id, rating) {
  const n = Number(rating);
  return updateEntry(id, (next) => {
    if (rating == null || rating === "" || !Number.isFinite(n)) delete next.rating;
    else next.rating = Math.max(0, Math.min(5, Math.round(n * 2) / 2));
    return next;
  });
}

// Hidden: out of the way without being gone. Same shape as a rating — a metadata-only
// flag written as a fresh full record, the file itself untouched — but it is the one
// field that changes what list() returns by DEFAULT, so it is stored only when true and
// deleted otherwise: an entry carrying `hidden: false` forever would be a lie about ever
// having been hidden, and the filter reads truthiness anyway.
function setHidden(id, hidden) {
  return updateEntry(id, (next) => { if (hidden) next.hidden = true; else delete next.hidden; return next; });
}

// ---------------------------------------------------------------- virtual folders & display names
//
// Both are metadata-only: the on-disk path (= the id, = every URL ever written into a
// conversation or archive) never changes, which is what makes them safe. A folder is a
// ledger op record with a minted fid; entries point at the fid, so renaming a folder
// touches one line and zero entries. Display names never touch the filesystem either,
// so they skip sanitize() — that policy exists for paths, not labels.

function cleanDisplayName(s) {
  return String(s == null ? "" : s).replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 120);
}

function listFolders(canSee = false) {
  load();
  const count = new Map();
  for (const rec of entries.values()) {
    const e = rec.sealed ? (canSee ? view(rec) : null) : rec;
    if (e && !e.ownerTab && e.folder && folders.has(e.folder)) count.set(e.folder, (count.get(e.folder) || 0) + 1);
  }
  return [...folders.values()]
    .map((f) => ({ fid: f.fid, name: f.name, n: count.get(f.fid) || 0 }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function createFolder(name) {
  load();
  const clean = cleanDisplayName(name);
  if (!clean) return { error: "empty name" };
  for (const f of folders.values()) if (f.name === clean) return { error: "duplicate name", fid: f.fid };
  const fid = `f_${crypto.randomBytes(4).toString("hex")}`;
  const rec = { op: "folder", fid, name: clean, ts: Date.now() };
  folders.set(fid, { fid, name: clean, ts: rec.ts });
  append(rec);
  return { fid, name: clean };
}

function renameFolder(fid, name) {
  load();
  const cur = folders.get(fid);
  if (!cur) return null;
  const clean = cleanDisplayName(name);
  if (!clean) return { error: "empty name" };
  const rec = { op: "folder", fid, name: clean, ts: Date.now() };
  folders.set(fid, { fid, name: clean, ts: rec.ts });
  append(rec);
  return { fid, name: clean };
}

// Deleting a folder never deletes media: its entries drop back to the root. The sweep
// appends de-foldered entry lines so counts stay honest without waiting for a compact.
function deleteFolder(fid) {
  load();
  if (!folders.has(fid)) return null;
  let swept = 0;
  for (const [id, rec] of entries) {
    // A sealed entry's folder is inside its sealed metadata. Locked → it keeps pointing at
    // the deleted fid, which already reads as "no folder" everywhere.
    const e = rec.sealed ? view(rec) : rec;
    if (!e || e.folder !== fid) continue;
    updateEntry(id, (next) => { delete next.folder; return next; });
    swept++;
  }
  folders.delete(fid);
  append({ op: "folder-delete", fid, ts: Date.now() });
  return { swept };
}

// Bulk move. fid === null moves back to the root. Same append-full-record discipline
// as describe()/rate().
function setFolder(ids, fid) {
  load();
  if (fid != null && !folders.has(fid)) return { error: "no such folder" };
  let moved = 0;
  for (const id of ids || []) {
    const cur = entries.get(id) && view(entries.get(id));
    if (!cur) continue;
    if ((cur.folder || null) === (fid || null)) { moved++; continue; }
    updateEntry(id, (next) => { if (fid) next.folder = fid; else delete next.folder; return next; });
    moved++;
  }
  return { moved };
}

function setDisplayName(id, name) {
  const clean = cleanDisplayName(name);
  return updateEntry(id, (next) => { if (clean) next.displayName = clean; else delete next.displayName; return next; });
}

// ---------------------------------------------------------------- backfill

// What an entry SHOULD know about itself. Pixel size for everything; a clip also has a
// frame rate and a length. Anything missing is what backfill goes looking for.
function missingSpecs(e) {
  if (!e) return [];
  // Audio has no pixel size to be missing. Without this, every song stays permanently
  // "incomplete" and backfill re-probes it on every sweep, finding nothing each time.
  if (e.kind === "audio") return e.seconds ? [] : ["seconds"];
  const want = ["width", "height"];
  if (e.kind === "video") want.push("fps", "length");
  return want.filter((k) => !e[k]);
}

// Read a file's real specs with ffprobe. Entries can be missing them for perfectly
// ordinary reasons — an upload from before the browser started measuring, a clip pulled
// out of an old archive by the history migration, a render whose path could not compute
// its own size — and the ledger has no way to invent them. Unlike comfy.js's probeVideo
// this reads the stored file directly: no temp copy, since the file is already on disk.
// Returns {} when ffprobe is absent or the file is unreadable; callers treat that as
// "still unknown", never as an error.
async function probeSpecs(absPath) {
  const bin = findTool("ffprobe");
  if (!bin) return {};
  const out = await new Promise((resolve) => {
    execFile(bin, ["-v", "error", "-select_streams", "v:0",
      // format=duration as well as the video stream's: an AUDIO file has no v:0 at all,
      // so the stream half comes back empty and the container duration is the only
      // thing there is to learn from it.
      "-show_entries", "stream=width,height,r_frame_rate,nb_frames,duration:format=duration",
      "-of", "default=noprint_wrappers=1", absPath],
      { timeout: 20000 }, (err, stdout) => resolve(err ? "" : String(stdout)));
  });
  const kv = {};
  for (const line of out.trim().split("\n")) { const i = line.indexOf("="); if (i > 0) kv[line.slice(0, i)] = line.slice(i + 1); }
  const [num, den] = String(kv.r_frame_rate || "").split("/").map(Number);
  const fps = (num && den) ? num / den : (num || 0);
  const dur = parseFloat(kv.duration || "0");
  // nb_frames is exact when the container carries it; otherwise fps × duration. A still
  // image reports 1 frame at a nominal rate — neither is a fact worth recording.
  const nb = parseInt(kv.nb_frames, 10);
  const specs = {};
  const w = parseInt(kv.width, 10), h = parseInt(kv.height, 10);
  if (w > 0) specs.width = w;
  if (h > 0) specs.height = h;
  if (fps > 0 && dur > 0) {
    specs.fps = Math.round(fps * 100) / 100;
    specs.length = nb > 0 ? nb : Math.round(fps * dur);
  }
  // No video stream → the duration that came back is the container's, i.e. an audio
  // file's playing time. (`kv.duration` holds whichever of the two ffprobe printed
  // last; with no v:0 stream only the format one is printed at all.)
  if (!(w > 0) && dur > 0) specs.seconds = Math.round(dur * 10) / 10;
  return specs;
}

// Fill in an entry's missing specs, recording them so the work is done once. Appends a
// fresh record like every other edit (later line wins). Returns the entry either way —
// unchanged when nothing was missing, or when ffprobe could not tell us anything.
async function backfill(id) {
  load();
  const cur = view(entries.get(id));
  if (!cur) return null;
  const want = missingSpecs(cur);
  if (!want.length) return cur;
  let specs = {};
  try {
    await withPlainFile(id, async (abs) => { if (fs.statSync(abs).isFile()) specs = await probeSpecs(abs); });
  } catch { /* gone → nothing to learn */ }
  const found = want.filter((k) => specs[k]);
  if (!found.length) return cur;
  return updateEntry(id, (next) => { for (const k of found) next[k] = specs[k]; return next; });
}

// Run `fn` on a real file holding the item's bytes. A plain item: the file itself. A
// sealed one: a decrypted copy in the vault's temp area (excluded from backups, swept on
// lock), removed as soon as `fn` settles. Tools like ffmpeg/ffprobe need a seekable file.
async function withPlainFile(id, fn) {
  const abs = absPathOf(id);
  if (!abs) throw new Error("bad id");
  if (!isSealedId(id)) return fn(abs);
  const tmp = path.join(vault.tmpDir(), `${crypto.randomBytes(8).toString("hex")}${path.extname(abs)}`);
  fs.writeFileSync(tmp, vault.readSealed(abs, mediaCtx(id)), { mode: 0o600 });
  try { return await fn(tmp); }
  finally { try { fs.unlinkSync(tmp); } catch { /* already gone */ } }
}

/** The item's bytes (decrypted when sealed). */
function readMedia(id) {
  const abs = absPathOf(id);
  if (!abs) throw new Error("bad id");
  return isSealedId(id) ? vault.readSealed(abs, mediaCtx(id)) : fs.readFileSync(abs);
}

// Rewrite the ledger without tombstones/orphans. The one place a full rewrite is
// allowed — temp file + rename, so a crash mid-compact leaves the old ledger intact.
function compact() {
  load();
  ensureDir(GALLERY_DIR);
  const tmp = `${INDEX_FILE}.tmp-${process.pid}`;
  // Records, not views: a sealed entry is carried over as its sealed line untouched.
  const live = [...entries.values()].filter((e) => {
    const abs = absPathOf(e.path);
    return abs && fs.existsSync(abs);
  });
  // Folder records first: they are op lines, not entries, and would otherwise be
  // silently destroyed by the rewrite — taking every empty folder with them.
  const folderLines = [...folders.values()].map((f) => JSON.stringify({ op: "folder", fid: f.fid, name: f.name, ts: f.ts }));
  const lines = [...folderLines, ...live.map((e) => JSON.stringify(e))];
  fs.writeFileSync(tmp, lines.join("\n") + (lines.length ? "\n" : ""));
  fs.renameSync(tmp, INDEX_FILE);
  const dropped = entries.size - live.length;
  entries = null;   // force reload
  load();
  return { kept: live.length, dropped };
}

// ---------------------------------------------------------------- references

// Which archived conversations reference which artifacts. Note archives do not carry
// message ids (they are runtime-only), so an archive reference is shown but cannot be
// jumped into — only open conversations can. Archives live on the
// server, so this half of the reference graph is ours; the browser scans its own
// conversations for the live half and merges the two.
//
// Rescanning 45 compressed archives on every gallery click is wasteful, so the result
// is cached to disk as an inverted index keyed by each archive's mtime+size. A file
// that has not changed is never decompressed again; a changed or new one is re-read
// and only its entries are replaced. The cache is derived data — delete it and the
// next call rebuilds it.
const REFS_CACHE = path.join(GALLERY_DIR, ".archive-refs.json");
const REF_FIELDS = ["generatedImages", "generatedVideos", "generatedMeshes",
                    "generatedAudio", "contextImages", "displayImages",
                    "generatedThumbnails", "generatedVideoThumbnails"];

// Both prefixes count: a slot can point at the artifact or at its thumbnail (a bubble's
// inline preview), and either one means that archive still uses the file.
const REF_PREFIXES = ["/api/gallery/file/", "/api/gallery/thumb/"];

function idsInMessage(msg) {
  const ids = new Set();
  for (const f of REF_FIELDS) {
    const v = msg[f];
    const arr = Array.isArray(v) ? v : typeof v === "string" ? [v] : [];
    for (const s of arr) {
      if (typeof s !== "string") continue;
      const prefix = REF_PREFIXES.find((p) => s.startsWith(p));
      if (prefix) ids.add(decodeURIComponent(s.slice(prefix.length)));
    }
  }
  return ids;
}

function loadRefsCache() {
  try { return JSON.parse(fs.readFileSync(REFS_CACHE, "utf8")) || {}; } catch { return {}; }
}

// { [id]: [{archive, title, msgId, timestamp}] } across every archive.
function archiveRefs() {
  let archive;
  try { archive = require("./archive"); } catch { return {}; }
  let files = [];
  try { files = archive.scanArchiveFilenames(); } catch { return {}; }

  const cache = loadRefsCache();          // { [filename]: { mtime, size, title, hits: [[id, msgId, ts], …] } }
  const next = {};
  let rescanned = 0;
  for (const filename of files) {
    const abs = path.join(config.ARCHIVES_DIR, filename);
    let st;
    try { st = fs.statSync(abs); } catch { continue; }
    const prev = cache[filename];
    if (prev && prev.mtime === st.mtimeMs && prev.size === st.size) { next[filename] = prev; continue; }
    let data;
    try { data = JSON.parse(archive.readArchiveFile(abs)); } catch { continue; }
    const hits = [];
    for (const msg of data.messages || []) {
      // Normalised to null, not left undefined: these round-trip through the JSON
      // cache, where undefined would come back as null and make the cold and warm
      // paths return differently-shaped objects.
      for (const id of idsInMessage(msg)) hits.push([id, msg.id ?? null, msg.timestamp ?? null]);
    }
    next[filename] = { mtime: st.mtimeMs, size: st.size, title: data.title || filename, hits };
    rescanned++;
  }
  if (rescanned || Object.keys(next).length !== Object.keys(cache).length) {
    try {
      ensureDir(GALLERY_DIR);
      const tmp = `${REFS_CACHE}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(next));
      fs.renameSync(tmp, REFS_CACHE);
    } catch { /* the cache is an optimisation, not a requirement */ }
    if (rescanned) console.log(`[gallery] archive reference index: ${rescanned} of ${files.length} archive(s) re-read`);
  }

  const out = {};
  for (const [filename, rec] of Object.entries(next)) {
    for (const [id, msgId, timestamp] of rec.hits) {
      (out[id] ||= []).push({ archive: filename, title: rec.title, msgId, timestamp });
    }
  }
  return out;
}

// Repoint archived conversations from old ids to new ones ({ old: new }), after
// sealExisting. Only the archives the inverted index says hold an old id are opened.
// The file keeps its mtime — repointing a picture does not make an old conversation
// new — so its entry in the reference cache is dropped by hand instead, or the next
// lookup would trust the stale hits. Returns how many archive files changed.
function rewriteArchiveRefs(map) {
  let archive;
  try { archive = require("./archive"); } catch { return 0; }
  const refs = archiveRefs();
  const files = new Set();
  for (const id of Object.keys(map)) for (const r of refs[id] || []) files.add(r.archive);
  let changed = 0;
  for (const filename of files) {
    const abs = path.join(config.ARCHIVES_DIR, filename);
    try {
      const st = fs.statSync(abs);
      const data = JSON.parse(archive.readArchiveFile(abs));
      let n = 0;
      for (const msg of data.messages || []) n += repointMessage(msg, map);
      if (!n) continue;
      const tmp = `${abs}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, archive.encodeArchive(abs, data));
      fs.utimesSync(tmp, st.atime, st.mtime);
      fs.renameSync(tmp, abs);
      changed++;
    } catch (e) {
      console.warn(`[gallery] could not repoint ${filename}: ${e.message}`);
    }
  }
  if (files.size) {
    const cache = loadRefsCache();
    for (const f of files) delete cache[f];
    try { fs.writeFileSync(REFS_CACHE, JSON.stringify(cache)); } catch { /* derived; rebuilt on demand */ }
  }
  return changed;
}

// Same per-segment encoding as the browser's galleryUrl: the month folder stays a path.
const refUrl = (prefix, id) => prefix + String(id).split("/").map(encodeURIComponent).join("/");

// Rewrite one message's media slots in place. Returns how many values changed.
function repointMessage(msg, map) {
  let n = 0;
  const swap = (s) => {
    if (typeof s !== "string") return s;
    const prefix = REF_PREFIXES.find((p) => s.startsWith(p));
    if (!prefix) return s;
    const q = s.indexOf("?");
    let id;
    try { id = decodeURIComponent(q < 0 ? s.slice(prefix.length) : s.slice(prefix.length, q)); } catch { return s; }
    const to = map[id];
    if (!to) return s;
    n++;
    return refUrl(prefix, to) + (q < 0 ? "" : s.slice(q));
  };
  for (const f of REF_FIELDS) {
    const v = msg[f];
    if (Array.isArray(v)) msg[f] = v.map(swap);
    else if (typeof v === "string") msg[f] = swap(v);
  }
  return n;
}

// ---------------------------------------------------------------- chat-owned items
//
// A conversation can take a picture or clip for itself (the 📎 on a bubble): the entry
// gets `ownerTab` — the tab's id — and from then on it belongs to that chat, not to the
// gallery. It is not listed or counted, upload dedup never hands it to another chat, and
// it is deleted once its chat lets go of it (releaseOwned: the tab closed, or the last
// bubble showing it removed) — unless an archive still holds it.
//
// Claiming moves nothing when the chat is the file's only user: the entry is relabelled
// in place, so every reference keeps working and handing it back is one field. When the
// file is used elsewhere too, the gallery keeps it for them and the chat gets a copy
// (`copiedFrom` names the original), filed under chat/<month>/ with the SAME file name —
// the name is what the model reads in the conversation's manifest, and it must not change
// under a conversation that is still going on.
//
// "Used elsewhere" is the browser's question to answer (the open conversations live
// there) and it says so with `copy`. Archives are checked here, at release.
const CHAT_ROOT = "chat";
const httpError = (status, message, extra) => Object.assign(new Error(message), { status, ...extra });

// Take a dedup mapping back when it points at this entry.
function unindex(rec, id) {
  for (const h of [rec.contentHash, rec.sealedHash]) if (h && hashIndex.get(h) === id) hashIndex.delete(h);
}

function claimForChat(id, tab, { copy = false } = {}) {
  load();
  tab = String(tab || "");
  if (!tab) throw httpError(400, "no tab");
  const rec = entries.get(id);
  if (!rec) throw httpError(404, "not in gallery");
  const cur = view(rec);
  if (!cur) throw httpError(423, "vault locked", { locked: true });
  const abs = absPathOf(id);
  if (!abs || !fs.existsSync(abs)) throw httpError(404, "file missing");
  if (cur.ownerTab === tab) return { id, copied: false, entry: cur };
  if (!copy) {
    const next = updateEntry(id, (n) => { n.ownerTab = tab; return n; });
    unindex(rec, id);
    return { id, copied: false, entry: next };
  }
  // Everything the original says about itself comes along (prompt, rating, description …)
  // except what belongs to the file on disk.
  const fields = { ...cur, ownerTab: tab, copiedFrom: id };
  for (const k of ["path", "bytes", "sealed", "sealedHash", "contentHash", "deduped", "enc", "formerIds"]) delete fields[k];
  const when = new Date(cur.ts || Date.now());
  const ext = path.extname(abs).slice(1);
  let to;
  if (rec.sealed) {
    const rel = `${SEALED_ROOT}/${CHAT_ROOT}/${monthOf(when)}`;
    to = writeSealedItem(readMedia(id), fields, ext.toLowerCase() || extFor(cur.mime, cur.kind), undefined,
                         { rel, name: path.basename(abs) }).path;
  } else {
    const rel = `${CHAT_ROOT}/${monthOf(when)}`;
    const dirAbs = path.join(GALLERY_DIR, rel);
    ensureDir(dirAbs);
    const { name, id: newId } = uniquePath(dirAbs, rel, path.basename(abs, path.extname(abs)), ext || extFor(cur.mime, cur.kind));
    const dest = path.join(dirAbs, name);
    const tmp = `${dest}.tmp-${process.pid}`;
    // A clone where the filesystem can (APFS): a multi-GB clip then costs nothing until
    // one side changes, and neither ever does.
    fs.copyFileSync(abs, tmp, fs.constants.COPYFILE_FICLONE);
    fs.renameSync(tmp, dest);
    try { fs.utimesSync(dest, when, when); } catch { /* cosmetic only */ }
    const entry = { ...fields, path: newId, bytes: fs.statSync(dest).size };
    for (const k of Object.keys(entry)) if (entry[k] === undefined) delete entry[k];
    entries.set(newId, entry);
    append(entry);
    to = newId;
  }
  copyThumbs(id, to);
  return { id: to, copied: true, entry: view(entries.get(to)) };
}

// Thumbnails come across rather than being made again: some were made by a browser (no
// ffmpeg here, or a 3D model) and cannot be made again on demand.
function copyThumbs(from, to) {
  for (const variant of ["", ...Object.keys(THUMB_VARIANTS)]) {
    const src = thumbPathOf(from, variant);
    const dest = thumbPathOf(to, variant);
    if (!src || !dest || !fs.existsSync(src)) continue;
    try {
      if (isSealedId(from)) vault.writeSealed(dest, vault.readSealed(src, thumbCtx(from, variant)), thumbCtx(to, variant), { keepPrev: false });
      else fs.copyFileSync(src, dest);
    } catch (e) { console.warn(`[gallery] thumbnail of ${from} not carried over: ${e.message}`); }
  }
}

// Give a chat's file back to the gallery. A COPY whose original is still in the gallery
// is folded back into it instead — otherwise the grid would show the same picture twice —
// which means repointing: the archives here, the open conversations by the browser from
// the returned map. Returns { id, map } with `id` the file the chat now points at.
function returnToGallery(id) {
  load();
  const rec = entries.get(id);
  if (!rec) throw httpError(404, "not in gallery");
  const cur = view(rec);
  if (!cur) throw httpError(423, "vault locked", { locked: true });
  if (!cur.ownerTab) return { id, map: {} };
  const orig = cur.copiedFrom && entries.get(cur.copiedFrom) ? view(entries.get(cur.copiedFrom)) : null;
  const origAbs = orig && absPathOf(orig.path);
  if (orig && !orig.ownerTab && origAbs && fs.existsSync(origAbs)) {
    const map = { [id]: orig.path };
    rewriteArchiveRefs(map);
    remove([id]);
    return { id: orig.path, map };
  }
  updateEntry(id, (n) => { delete n.ownerTab; delete n.copiedFrom; return n; });
  // A dedup target again — unless another file has taken that place in the meantime.
  for (const h of [rec.contentHash, rec.sealedHash]) if (h && !hashIndex.has(h)) hashIndex.set(h, id);
  return { id, map: {} };
}

// Delete the chat-owned files among `ids` that nothing holds any more. The browser has
// already checked the conversations open in it (only it can), so what is left to check is
// the archives. Anything not chat-owned is left alone whatever the caller says — this is
// not a second delete endpoint. `owner` narrows it to one chat's files, for a browser that
// cannot see every conversation (a locked encrypted one could hold anything).
function releaseOwned(ids, { owner } = {}) {
  load();
  const refs = archiveRefs();
  const gone = [];
  for (const id of new Set((ids || []).map(String))) {
    const rec = entries.get(id);
    const e = rec && view(rec);
    if (!e || !e.ownerTab) continue;
    if (owner && e.ownerTab !== owner) continue;
    if (refs[id]?.length) continue;
    gone.push(id);
  }
  remove(gone);
  return gone;
}

// One chat's own files, each with whether an archive holds it — i.e. what closing the
// chat would delete (the ones no archive holds and no other open chat shows).
function ownedBy(tab, canSee = vault.isUnlocked()) {
  load();
  const out = [];
  for (const rec of entries.values()) {
    const e = rec.sealed ? (canSee ? view(rec) : null) : rec;
    if (e && e.ownerTab === tab) out.push({ id: e.path, kind: e.kind, bytes: e.bytes });
  }
  if (out.length) {
    const refs = archiveRefs();
    for (const o of out) o.archived = !!refs[o.id]?.length;
  }
  return out;
}

// The chat's own file holding exactly these bytes, if it has one. Compared byte for byte
// rather than hashed: a render never had a content hash, and only a same-size file can
// match — which is hardly ever more than one.
function ownedTwin(buf, tab, sealed) {
  for (const rec of entries.values()) {
    if (rec.bytes !== buf.length || !!rec.sealed !== sealed) continue;
    const v = view(rec);
    if (!v || v.ownerTab !== tab) continue;
    try { if (readMedia(rec.path).equals(buf)) return v; } catch { /* file gone */ }
  }
  return null;
}

// ---------------------------------------------------------------- thumbnails

const THUMB_EDGE = 360;
const SCALE_FILTER = `scale='if(gt(iw,ih),${THUMB_EDGE},-2)':'if(gt(iw,ih),-2,${THUMB_EDGE})'`;

// A second, much smaller rendition for the filmstrip, whose frames are 84x64 CSS px
// (.galleryStripCell). Named for its CONSUMER, not its pixel count: which box it has to
// cover will change if that frame is ever resized, but who it is for will not — and a
// name that stays put is a file that gets overwritten instead of orphaned. (Nothing
// sweeps derived files: see derivedPathsOf, which is why a per-size name would leave
// litter forever.)
//
// A BOX, not an edge. The frames use object-fit: cover, so both axes have to be covered
// independently — sizing by the long edge would leave a 9:16 portrait 108px wide inside
// a frame that needs 185, i.e. visibly soft exactly where it is least expected. The box
// below is the frame at its hover size (84x64 scaled by 1.1) on a 2x display, plus a
// little headroom: 92.4x70.4 CSS -> 185x141 device px. Kept at the frame's own 21:16
// so neither axis carries more slack than the other.
const THUMB_VARIANTS = {
  strip: { w: 200, h: 152 },
};
// "Increase to fit, do not crop": scale so the picture covers the box on both axes and
// keep the whole frame. Deliberately NOT a crop — a cropped rendition is no longer a
// thumbnail OF the picture, and the next reader of these files would be misled once.
//
// The min() clamps are load-bearing: covering a 200x152 box means a 3:1 panorama needs
// to be 450 wide, but its source thumbnail is only 360 — without the clamp the "small"
// rendition would be an UPSCALE, larger and blurrier than the thing it replaces. Clamped,
// such a picture simply comes out at its source size and saves nothing, which is the
// honest answer: an extreme aspect ratio has no slack left at 360.
const coverFilter = (box) => {
  const wide = `gt(a,${box.w}/${box.h})`;
  return `scale='if(${wide},-2,min(iw,${box.w}))':'if(${wide},min(ih,${box.h}),-2)'`;
};

// This rendition is resampled twice (source -> 360 -> here), and softness compounds. Two
// cheap corrections, measured on a synthetic edge chart and a photo-like image with the
// variance of the Laplacian (the standard focus metric):
//   lanczos over swscale's default bicubic .......... 1.14x / 1.22x sharper, free
//   plus a mild unsharp .............................. 2.05x / 2.50x, nothing clipped
// A stronger unsharp (5:5:1.2) reaches 3.9x/5.1x but starts pinning pixels at pure
// black/white — visible haloing around edges — so 0.6 it is. Luma only (the trailing 0):
// sharpening chroma at this size buys nothing and colours the fringes.
// For reference, a single resample straight from the original scores 1.29x, which the
// unsharp already beats — that is why this still derives from the 360px thumbnail
// instead of re-decoding a video frame to save the intermediate step.
const SHARPEN = "unsharp=3:3:0.6:3:3:0";
const SWS_FLAGS = ["-sws_flags", "lanczos+accurate_rnd"];

function runFfmpeg(bin, args) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: 60000 }, (err) => resolve(!err));
  });
}

// Build the thumbnail for one item, if we can. Videos grab a frame at 0.5s (0s for
// very short clips); images are just scaled — one tool, both media types.
async function makeThumb(id) {
  const entry = get(id);
  const abs = absPathOf(id);
  const out = thumbPathOf(id);
  if (!entry || !abs || !out || !fs.existsSync(abs)) return false;
  if (entry.kind === "mesh" || entry.kind === "audio") return false;   // nothing to draw
  const bin = findTool("ffmpeg");
  if (!bin) return false;
  const sealed = isSealedId(id);
  // A sealed item's thumbnail is rendered in the vault's temp area and sealed into place.
  const tmp = sealed ? path.join(vault.tmpDir(), `${crypto.randomBytes(8).toString("hex")}.jpg`) : `${out}.tmp-${process.pid}.jpg`;
  const common = ["-frames:v", "1", "-vf", SCALE_FILTER, "-q:v", "5", "-y", tmp];
  let ok = false;
  try {
    ok = await withPlainFile(id, async (src) => {
      let r = entry.kind === "video"
        ? await runFfmpeg(bin, ["-ss", "0.5", "-i", src, ...common])
        : await runFfmpeg(bin, ["-i", src, ...common]);
      if (!r && entry.kind === "video") r = await runFfmpeg(bin, ["-i", src, ...common]);  // clip shorter than 0.5s
      return r;
    });
  } catch { ok = false; }
  if (!ok) { try { fs.unlinkSync(tmp); } catch {} return false; }
  try {
    if (sealed) { vault.writeSealed(out, fs.readFileSync(tmp), thumbCtx(id, ""), { keepPrev: false }); fs.unlinkSync(tmp); }
    else fs.renameSync(tmp, out);
  } catch { try { fs.unlinkSync(tmp); } catch {} return false; }
  return true;
}

// A smaller rendition, downscaled from the default thumbnail rather than from the source:
// re-deriving from a video would mean seeking and decoding a frame all over again, and
// the 360px picture already on disk holds every pixel this needs.
async function makeThumbVariant(id, variant) {
  const box = THUMB_VARIANTS[variant];
  const srcThumb = thumbPathOf(id);
  const out = thumbPathOf(id, variant);
  if (!box || !srcThumb || !out) return false;
  if (!fs.existsSync(srcThumb) && !(await makeThumb(id))) return false;
  const bin = findTool("ffmpeg");
  if (!bin) return false;
  const sealed = isSealedId(id);
  const scratch = sealed ? path.join(vault.tmpDir(), crypto.randomBytes(8).toString("hex")) : null;
  const src = sealed ? `${scratch}-src.jpg` : srcThumb;
  const tmp = sealed ? `${scratch}-out.jpg` : `${out}.tmp-${process.pid}.jpg`;
  try {
    if (sealed) fs.writeFileSync(src, vault.readSealed(srcThumb, thumbCtx(id, "")), { mode: 0o600 });
    const run = (vf) => runFfmpeg(bin, ["-i", src, "-frames:v", "1", "-vf", vf, ...SWS_FLAGS, "-q:v", "5", "-y", tmp]);
    // A cut-down ffmpeg build may not carry `unsharp`. A soft thumbnail beats no thumbnail,
    // so a failed chain is retried with the scaling alone rather than giving up.
    let ok = await run(`${coverFilter(box)},${SHARPEN}`);
    if (!ok) ok = await run(coverFilter(box));
    if (!ok) return false;
    if (sealed) vault.writeSealed(out, fs.readFileSync(tmp), thumbCtx(id, variant), { keepPrev: false });
    else fs.renameSync(tmp, out);
    return true;
  } catch { return false; }
  finally {
    for (const f of sealed ? [src, tmp] : []) { try { fs.unlinkSync(f); } catch { /* none */ } }
    if (!sealed) { try { fs.unlinkSync(tmp); } catch { /* renamed */ } }
  }
}

// ---------------------------------------------------------------- HTTP handlers

function idFromUrl(url, prefix) {
  const raw = decodeURIComponent(url.split("?")[0]).slice(prefix.length);
  return raw.replace(/^\/+/, "");
}

// A request touching sealed items needs an unlocked session. Answers 423 and returns
// true when it must stop here.
function deniedSealed(req, res, ids) {
  if (!(ids || []).some(isSealedId) || vault.sessionOf(req)) return false;
  sendJson(res, 423, { error: "vault locked", locked: true });
  return true;
}

function handleList(req, res) {
  try {
    const u = new URL(req.url, "http://127.0.0.1");
    res.setHeader("Cache-Control", "no-store");
    sendJson(res, 200, list({
      canSee: !!vault.sessionOf(req),
      type: u.searchParams.get("type") || undefined,
      model: u.searchParams.get("model") || undefined,
      source: u.searchParams.get("source") || undefined,
      q: u.searchParams.get("q") || undefined,
      rating: u.searchParams.get("rating") || undefined,
      hidden: u.searchParams.get("hidden") || undefined,
      owned: u.searchParams.get("owned") || undefined,
      before: u.searchParams.get("before") || undefined,
      beforePath: u.searchParams.get("beforePath") || undefined,
      limit: u.searchParams.get("limit") || undefined,
      folder: u.searchParams.get("folder") || undefined,
    }));
  } catch (e) { sendJson(res, 500, { error: e.message }); }
}

// One entry by id. The list endpoint pages and filters, so it cannot answer "give me
// exactly this one" — which is what a client needs to show a file that is off the page
// it is displaying, or outside the filter it is displaying.
function handleEntry(req, res) {
  try {
    const u = new URL(req.url, "http://127.0.0.1");
    const id = u.searchParams.get("id") || "";
    if (deniedSealed(req, res, [id])) return;
    let e = get(id, true);
    if (!e && vault.sessionOf(req)) { const to = forwardOf(id); if (to) e = get(to, true); }
    if (!e) { sendJson(res, 404, { error: "not in gallery" }); return; }
    if (e.sealed) res.setHeader("Cache-Control", "no-store");
    sendJson(res, 200, e);
  } catch (e) { sendJson(res, 500, { error: e.message }); }
}

// A former plain id that has been encrypted since (sealExisting): send the caller to where
// it lives now. Only a session that can read the sealed item learns that it exists —
// anyone else gets the ordinary 404.
function forwarded(req, res, prefix, id) {
  if (!vault.sessionOf(req)) return false;
  const to = forwardOf(id);
  if (!to) return false;
  const q = req.url.indexOf("?");
  res.writeHead(307, { Location: refUrl(prefix, to) + (q < 0 ? "" : req.url.slice(q)), "Cache-Control": "no-store" });
  res.end();
  return true;
}

function handleFile(req, res) {
  const id = idFromUrl(req.url, "/api/gallery/file/");
  if (deniedSealed(req, res, [id])) return;
  const entry = get(id, true);
  const abs = entry && absPathOf(id);
  if (!entry || !abs || !fs.existsSync(abs)) {
    if (!entry && forwarded(req, res, "/api/gallery/file/", id)) return;
    sendJson(res, 404, { error: "not in gallery" });
    return;
  }
  if (entry.sealed) { serveSealed(req, res, abs, entry, mediaCtx(id)); return; }
  const total = fs.statSync(abs).size;
  const headers = {
    "Content-Type": entry.mime || "application/octet-stream",
    // Content at a given id never changes (a re-render mints a new id), so caching is
    // safe and worth a lot for video. Deliberately NOT "immutable"/a year: deleting
    // from the gallery has to actually stop showing the artifact, so a reload
    // revalidates and a day at most papers over it.
    "Cache-Control": "public, max-age=86400",
    // Without this, <video> cannot seek past what it has buffered: a scrub over a
    // multi-hundred-MB clip would re-download from byte 0 every time.
    "Accept-Ranges": "bytes",
  };
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers?.range || ""));
  if (m && (m[1] || m[2])) {
    // bytes=a-b, bytes=a- (open-ended), bytes=-n (suffix: last n bytes).
    let start = m[1] ? parseInt(m[1], 10) : total - parseInt(m[2], 10);
    let end = m[1] && m[2] ? parseInt(m[2], 10) : total - 1;
    if (start < 0) start = 0;
    if (end > total - 1) end = total - 1;
    if (start > end || start >= total) {
      res.writeHead(416, { "Content-Range": `bytes */${total}` });
      res.end();
      return;
    }
    res.writeHead(206, {
      ...headers,
      "Content-Range": `bytes ${start}-${end}/${total}`,
      "Content-Length": end - start + 1,
    });
    fs.createReadStream(abs, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, { ...headers, "Content-Length": total });
  fs.createReadStream(abs).pipe(res);
}

// A sealed file, decrypted on the way out. Ranges are honoured on the PLAIN bytes and
// only the 64 KiB chunks a range touches are decrypted, so scrubbing a long clip costs
// what it costs for a plain one. Never cached: not by the browser, not anywhere.
async function serveSealed(req, res, abs, entry, ctx) {
  let fd = null, key = null;
  try {
    fd = fs.openSync(abs, "r");
    const sealedTotal = fs.fstatSync(fd).size;
    const header = Buffer.alloc(vc.HEADER_LEN);
    fs.readSync(fd, header, 0, vc.HEADER_LEN, 0);
    const parsed = vc.parseHeader(header);
    key = vault.fileKeyFor(header, ctx);
    const total = vc.plainSize(sealedTotal);
    const headers = { "Content-Type": entry.mime || "application/octet-stream", "Cache-Control": "no-store", "Accept-Ranges": "bytes" };
    let start = 0, end = total - 1, status = 200;
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers?.range || ""));
    if (m && (m[1] || m[2])) {
      start = m[1] ? parseInt(m[1], 10) : total - parseInt(m[2], 10);
      end = m[1] && m[2] ? parseInt(m[2], 10) : total - 1;
      if (start < 0) start = 0;
      if (end > total - 1) end = total - 1;
      if (start > end || start >= total) { res.writeHead(416, { "Content-Range": `bytes */${total}` }); res.end(); return; }
      status = 206;
      headers["Content-Range"] = `bytes ${start}-${end}/${total}`;
    }
    headers["Content-Length"] = total === 0 ? 0 : end - start + 1;
    res.writeHead(status, headers);
    if (total === 0) { res.end(); return; }
    let closed = false;
    res.on("close", () => { closed = true; });
    for (let pos = start; pos <= end && !closed;) {
      const chunkEnd = Math.min(end, (Math.floor(pos / vc.CHUNK) + 1) * vc.CHUNK - 1);
      const buf = vc.readRange(fd, sealedTotal, key, parsed, pos, chunkEnd);
      pos = chunkEnd + 1;
      if (!res.write(buf)) await new Promise((r) => { res.once("drain", r); res.once("close", r); });
    }
    res.end();
  } catch (e) {
    if (!res.headersSent) sendJson(res, e.status || 500, { error: e.message, ...(e.locked ? { locked: true } : {}) });
    else res.destroy();
  } finally {
    if (key) key.fill(0);
    if (fd != null) { try { fs.closeSync(fd); } catch { /* closed */ } }
  }
}

// Thumbnail contract, uniform for every media type so the grid is just <img>:
//   cached thumb → it; else generate (ffmpeg) → it; else an image → the original;
//   else 404, which tells the browser to make one and POST it back.
async function handleThumb(req, res) {
  const id = idFromUrl(req.url, "/api/gallery/thumb/");
  if (deniedSealed(req, res, [id])) return;
  const entry = get(id, true);
  if (!entry) {
    if (!forwarded(req, res, "/api/gallery/thumb/", id)) sendJson(res, 404, { error: "not in gallery" });
    return;
  }
  // ?s=<variant> asks for a smaller rendition. An ALLOWLIST, not a size: honouring
  // arbitrary dimensions would turn this into an open resampling service, one that fills
  // the gallery with derived files nothing ever deletes.
  const want = new URL(req.url, "http://127.0.0.1").searchParams.get("s") || "";
  const variant = THUMB_VARIANTS[want] ? want : "";
  let th = thumbPathOf(id, variant);
  if (variant && th && !fs.existsSync(th)) {
    try { await makeThumbVariant(id, variant); } catch { /* fall through */ }
    // No ffmpeg, or it failed: serve the full-size thumbnail rather than nothing. Note
    // the fallback is the OTHER THUMBNAIL — never the original media, which is how this
    // route once "saved" bandwidth by shipping whole pictures.
    if (!fs.existsSync(th)) th = thumbPathOf(id);
  }
  if (th && !fs.existsSync(th)) { try { await makeThumb(id); } catch { /* fall through */ } }
  if (th && fs.existsSync(th) && entry.sealed) {
    let jpg;
    try { jpg = vault.readSealed(th, thumbCtx(id, th === thumbPathOf(id) ? "" : variant)); }
    catch (e) { sendJson(res, e.status || 500, { error: e.message }); return; }
    res.writeHead(200, { "Content-Type": "image/jpeg", "Content-Length": jpg.length, "Cache-Control": "no-store" });
    res.end(jpg);
    return;
  }
  if (th && fs.existsSync(th)) {
    res.writeHead(200, {
      "Content-Type": "image/jpeg",
      "Content-Length": fs.statSync(th).size,
      "Cache-Control": "public, max-age=604800",
    });
    fs.createReadStream(th).pipe(res);
    return;
  }
  if (entry.kind === "image") { handleFile({ url: `/api/gallery/file/${encodeURIComponent(id)}`, headers: req.headers }, res); return; }
  sendJson(res, 404, { error: "no thumbnail" });
}

// Browser-generated thumbnail (no ffmpeg on this machine): cache it so every later
// view — and every other client — gets it for free.
async function handlePutThumb(req, res) {
  try {
    const body = await readBody(req);
    const id = String(body.id || "");
    if (deniedSealed(req, res, [id])) return;
    if (!get(id, true)) { sendJson(res, 404, { error: "not in gallery" }); return; }
    const th = thumbPathOf(id);
    const buf = Buffer.from(String(body.jpeg || "").replace(/^data:[^,]+,/, ""), "base64");
    if (!th || !buf.length) { sendJson(res, 400, { error: "bad thumbnail" }); return; }
    if (isSealedId(id)) { vault.writeSealed(th, buf, thumbCtx(id, ""), { keepPrev: false }); sendJson(res, 200, { ok: true }); return; }
    const tmp = `${th}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, th);
    sendJson(res, 200, { ok: true });
  } catch (e) { sendJson(res, 500, { error: e.message }); }
}

async function handleDescribe(req, res) {
  try {
    const body = await readBody(req);
    if (deniedSealed(req, res, [String(body.id || "")])) return;
    const e = describe(String(body.id || ""), body.desc);
    if (!e) { sendJson(res, 404, { error: "not in gallery" }); return; }
    sendJson(res, 200, { ok: true, desc: e.desc || "" });
  } catch (e) { sendJson(res, 500, { error: e.message }); }
}

// { id, rating } — a number 0..5 to score, null to un-score. `?? null` throughout, never
// `|| null`: a rating of 0 is a value, not an absence.
async function handleRate(req, res) {
  try {
    const body = await readBody(req);
    if (deniedSealed(req, res, [String(body.id || "")])) return;
    const e = rate(String(body.id || ""), body.rating);
    if (!e) { sendJson(res, 404, { error: "not in gallery" }); return; }
    sendJson(res, 200, { ok: true, rating: e.rating ?? null });
  } catch (e) { sendJson(res, 500, { error: e.message }); }
}

// { id | ids, hidden } — hide or unhide. Takes a list because hiding is usually a bulk
// verdict on a batch of takes, and one request beats N round trips racing the ledger.
async function handleHide(req, res) {
  try {
    const body = await readBody(req);
    const ids = Array.isArray(body.ids) ? body.ids : [String(body.id || "")];
    if (deniedSealed(req, res, ids)) return;
    const on = !!body.hidden;
    let n = 0;
    for (const id of ids) { if (setHidden(String(id), on)) n++; }
    if (!n) { sendJson(res, 404, { error: "not in gallery" }); return; }
    sendJson(res, 200, { ok: true, hidden: on, n });
  } catch (e) { sendJson(res, 500, { error: e.message }); }
}

// { id, name } — set/clear the display name. Empty name clears back to the basename.
async function handleRename(req, res) {
  try {
    const body = await readBody(req);
    if (deniedSealed(req, res, [String(body.id || "")])) return;
    const e = setDisplayName(String(body.id || ""), body.name);
    if (!e) { sendJson(res, 404, { error: "not in gallery" }); return; }
    sendJson(res, 200, { ok: true, displayName: e.displayName || "" });
  } catch (e) { sendJson(res, 500, { error: e.message }); }
}

// { ids, folder } — bulk move into a folder (fid) or back to the root (null).
async function handleMove(req, res) {
  try {
    const body = await readBody(req);
    if (deniedSealed(req, res, body.ids || [])) return;
    const r = setFolder(body.ids || [], body.folder ?? null);
    if (r.error) { sendJson(res, 400, r); return; }
    sendJson(res, 200, { ok: true, ...r });
  } catch (e) { sendJson(res, 500, { error: e.message }); }
}

async function handleFolderCreate(req, res) {
  try {
    const body = await readBody(req);
    const r = createFolder(body.name);
    if (r.error) { sendJson(res, 400, r); return; }
    sendJson(res, 200, { ok: true, ...r });
  } catch (e) { sendJson(res, 500, { error: e.message }); }
}

async function handleFolderRename(req, res) {
  try {
    const body = await readBody(req);
    const r = renameFolder(String(body.fid || ""), body.name);
    if (!r) { sendJson(res, 404, { error: "no such folder" }); return; }
    if (r.error) { sendJson(res, 400, r); return; }
    sendJson(res, 200, { ok: true, ...r });
  } catch (e) { sendJson(res, 500, { error: e.message }); }
}

async function handleFolderDelete(req, res) {
  try {
    const body = await readBody(req);
    const r = deleteFolder(String(body.fid || ""));
    if (!r) { sendJson(res, 404, { error: "no such folder" }); return; }
    sendJson(res, 200, { ok: true, ...r });
  } catch (e) { sendJson(res, 500, { error: e.message }); }
}

// POST /api/gallery/probe { id } → { ok, entry } with any missing specs filled in.
// Idempotent and cheap when there is nothing to learn (no ffprobe run at all), so the
// UI can simply ask every time it opens an item.
async function handleProbe(req, res) {
  try {
    const body = await readBody(req);
    if (deniedSealed(req, res, [String(body.id || "")])) return;
    const e = await backfill(String(body.id || ""));
    if (!e) { sendJson(res, 404, { error: "not in gallery" }); return; }
    sendJson(res, 200, { ok: true, entry: e });
  } catch (e) { sendJson(res, 500, { error: e.message }); }
}

async function handleDelete(req, res) {
  try {
    const body = await readBody(req);
    if (deniedSealed(req, res, body.ids || [])) return;
    sendJson(res, 200, remove(body.ids || []));
  } catch (e) { sendJson(res, 500, { error: e.message }); }
}

// { ids } — encrypt items already in the gallery. Needs an unlocked session: the result
// must be readable by whoever asked, and the dedup key exists only while unlocked.
// Answers { map: { old: new }, failed: [{ id, error }], archives } — the browser
// repoints its own conversations from `map`; archives are repointed here.
async function handleSeal(req, res) {
  try {
    const body = await readBody(req);
    if (!vault.requireSession(req, res)) return;
    const ids = [...new Set((Array.isArray(body.ids) ? body.ids : []).map(String))];
    const map = {};
    const failed = [];
    for (const id of ids) {
      // One item at a time, yielding in between: a long clip is read, encrypted and
      // written in one go, and a batch of them must not hold every other request up.
      await new Promise((r) => setImmediate(r));
      try { const to = sealExisting(id); if (to) map[id] = to; }
      catch (e) { failed.push({ id, error: e.message }); }
    }
    let archives = 0;
    if (Object.keys(map).length) {
      archives = rewriteArchiveRefs(map);
      // The ledger is append-only: the plain lines (prompt, model, original file name)
      // are still in it until it is rewritten.
      compact();
      // …and the browser may still hold the plain bytes in its HTTP cache (a file is
      // cacheable for a day, a thumbnail for a week).
      res.setHeader("Clear-Site-Data", "\"cache\"");
    }
    sendJson(res, 200, { ok: true, map, failed, archives });
  } catch (e) { sendJson(res, 500, { error: e.message }); }
}

const sendError = (res, e) => sendJson(res, e.status || 500, { error: e.message, ...(e.locked ? { locked: true } : {}) });

// { id, tab, copy } — chat `tab` takes the file for itself; with `copy` it gets a copy of
// its own (the file is used elsewhere too). → { id, copied, entry }, `id` being the
// copy's when there is one.
async function handleClaim(req, res) {
  try {
    const body = await readBody(req);
    const id = String(body.id || "");
    if (deniedSealed(req, res, [id])) return;
    sendJson(res, 200, { ok: true, ...claimForChat(id, body.tab, { copy: !!body.copy }) });
  } catch (e) { sendError(res, e); }
}

// { id | ids } — back to the gallery. → { ids, map }: `ids` are what the chats point at
// now, `map` ({ old: new }) the references the browser has to repoint.
async function handleUnclaim(req, res) {
  try {
    const body = await readBody(req);
    const ids = (Array.isArray(body.ids) ? body.ids : [body.id]).map((x) => String(x || "")).filter(Boolean);
    if (deniedSealed(req, res, ids)) return;
    const map = {};
    const out = [];
    for (const id of ids) {
      const r = returnToGallery(id);
      Object.assign(map, r.map);
      out.push(r.id);
    }
    sendJson(res, 200, { ok: true, ids: out, map });
  } catch (e) { sendError(res, e); }
}

// GET ?tab= — that chat's own files.
function handleOwned(req, res) {
  try {
    const tab = new URL(req.url, "http://127.0.0.1").searchParams.get("tab") || "";
    res.setHeader("Cache-Control", "no-store");
    sendJson(res, 200, { items: tab ? ownedBy(tab, !!vault.sessionOf(req)) : [] });
  } catch (e) { sendError(res, e); }
}

// { ids, owner? } — a chat let go of these (closed, or its bubbles removed): delete the
// chat-owned ones nothing holds any more. Encrypted ones only for an unlocked session;
// without one they are skipped rather than failing the rest. → { removed }
async function handleRelease(req, res) {
  try {
    const body = await readBody(req);
    const see = !!vault.sessionOf(req);
    const ids = (Array.isArray(body.ids) ? body.ids : []).map(String).filter((id) => see || !isSealedId(id));
    const removed = releaseOwned(ids, { owner: body.owner ? String(body.owner) : undefined });
    sendJson(res, 200, { ok: true, removed });
  } catch (e) { sendError(res, e); }
}

function handleStats(req, res) {
  try { sendJson(res, 200, stats(!!vault.sessionOf(req))); } catch (e) { sendJson(res, 500, { error: e.message }); }
}

function handleRefs(req, res) {
  try { sendJson(res, 200, { archives: archiveRefs() }); } catch (e) { sendJson(res, 500, { error: e.message }); }
}

async function handleCompact(req, res) {
  try { sendJson(res, 200, compact()); } catch (e) { sendJson(res, 500, { error: e.message }); }
}

// Show the file in the OS file manager. The gallery is a folder of real files, and
// getting at them is half the point of putting them on disk. The path never comes
// from the request — only the ledger id does, and it has to already exist.
function handleReveal(req, res) {
  readBody(req).then((body) => {
    const id = String(body.id || "");
    // A sealed file in Finder is ciphertext — nothing to show, and the folder is not the point.
    if (isSealedId(id)) { sendJson(res, 403, { error: "encrypted items are not shown in the file manager" }); return; }
    const abs = get(id) && absPathOf(id);
    if (!abs || !fs.existsSync(abs)) { sendJson(res, 404, { error: "not in gallery" }); return; }
    const cmd = process.platform === "darwin" ? ["open", ["-R", abs]]
      : process.platform === "win32" ? ["explorer", [`/select,${abs}`]]
      : ["xdg-open", [path.dirname(abs)]];
    execFile(cmd[0], cmd[1], () => {});
    sendJson(res, 200, { ok: true });
  }).catch((e) => sendJson(res, 500, { error: e.message }));
}

// Files dropped straight onto the gallery. The body is the file itself, not base64
// in JSON: a dropped clip can be hundreds of megabytes, and base64 would inflate it
// by a third and then hand the whole thing to JSON.parse as one string. The metadata
// rides in headers instead.
const MAX_UPLOAD = 2 * 1024 * 1024 * 1024;

function kindForMime(mime, name) {
  const m = String(mime || "").toLowerCase();
  if (m.startsWith("image/")) return "image";
  if (m.startsWith("video/")) return "video";
  if (m.startsWith("audio/")) return "audio";
  if (m === "model/gltf-binary" || /\.(glb|gltf)$/i.test(name || "")) return "mesh";
  return null;
}

async function handleUpload(req, res) {
  try {
    const name = decodeURIComponent(req.headers["x-gallery-name"] || "");
    const mime = String(req.headers["content-type"] || "application/octet-stream").split(";")[0];
    const kind = kindForMime(mime, name);
    if (!kind) { sendJson(res, 415, { error: `not a media file (${mime})` }); return; }

    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > MAX_UPLOAD) { req.destroy(); sendJson(res, 413, { error: "file too large" }); return; }
      chunks.push(c);
    }
    const buffer = Buffer.concat(chunks);
    if (!buffer.length) { sendJson(res, 400, { error: "empty file" }); return; }

    // Dedup is on (record's default for uploads): dropping the same picture twice
    // should land on the file that is already there.
    // Pixel size, measured by the browser (it had already decoded the file). Optional —
    // an upload from a client that doesn't send it is still a perfectly good entry.
    const dim = (h) => { const n = parseInt(req.headers[h], 10); return Number.isFinite(n) && n > 0 ? n : undefined; };
    // Attached in an encrypted chat, or dropped on the gallery's 🔐 half (the page says
    // so): filed sealed.
    const sealed = req.headers["x-gallery-sealed"] === "1";
    // The chat it is attached in: when that chat already owns these bytes, the upload IS
    // that file (record → ownedTwin), not a new one for the gallery.
    let tab;
    try { tab = decodeURIComponent(req.headers["x-gallery-tab"] || "") || undefined; } catch { tab = undefined; }
    const e = record({ kind, mime, buffer, meta: { source: "upload", originalName: name, sealed, tab,
                                                   width: dim("x-gallery-width"), height: dim("x-gallery-height") } });
    // The whole entry rides back, not just the id: on a dedup hit the caller wants to
    // SHOW which file it already had, and that file can be far older than any page it
    // is currently displaying — without this it would have no way to render it.
    const { plainTwin, ...entry } = e;
    sendJson(res, 200, { id: e.path, deduped: !!e.deduped, kind, entry, ...(plainTwin ? { plainTwin } : {}) });
  } catch (err) { sendJson(res, 500, { error: err.message }); }
}

// Register media the server did not generate: dragged-in uploads (P1) and the
// migration of already-existing chat media (P3).
async function handleImport(req, res) {
  try {
    const body = await readBody(req);
    const items = Array.isArray(body.items) ? body.items : [body];
    const out = items.map((it) => {
      try {
        const e = record({
          kind: it.kind || "image",
          mime: it.mime,
          b64: it.b64,
          // Anything arriving through import is a copy of bytes that may already be
          // filed, so dedup unless the caller explicitly opts out.
          meta: { dedup: true, ...(it.meta || {}), source: it.meta?.source || "upload" },
        });
        return { id: e.path, deduped: !!e.deduped };
      } catch (err) {
        return { error: err.message };
      }
    });
    sendJson(res, 200, { items: out });
  } catch (e) { sendJson(res, 500, { error: e.message }); }
}

module.exports = {
  GALLERY_DIR, record, recordMany, get, list, stats, remove, describe, rate, compact, archiveRefs, makeThumb,
  isSealed, readMedia, withPlainFile,
  setDisplayName, setHidden, setFolder, createFolder, renameFolder, deleteFolder, listFolders, absPathOf, probeSpecs,
  handleList, handleEntry, handleFile, handleThumb, handlePutThumb, handleDelete, handleDescribe, handleRate, handleStats,
  handleRefs, handleCompact, handleImport, handleUpload, handleReveal, handleProbe, handleSeal, sealExisting,
  handleClaim, handleUnclaim, handleOwned, handleRelease, claimForChat, returnToGallery, releaseOwned, ownedBy,
  handleRename, handleHide, handleMove, handleFolderCreate, handleFolderRename, handleFolderDelete,
  backfill, missingSpecs,
  _reset() { entries = null; hashIndex = null; folders = null; },   // tests
};
