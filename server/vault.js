// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Xiuwen Zheng

// The vault: one key for every encrypted chat, note and media file (plan: encryption.md).
//
//   vault/keyring.json   public key + the private key wrapped once per unlock method
//                        ("slot": passphrase, recovery code). Changing the passphrase
//                        rewraps one slot; no data file is touched.
//   vault/settings.json  { idleMinutes }
//   vault/tmp/           short-lived plaintext for tools that need a real file (ffmpeg);
//                        excluded from Time Machine, emptied on start and on lock.
//
// Unlocking puts the private key in this process's memory and gives the browser an
// HttpOnly, SameSite=Strict cookie. Each device unlocks for itself and idles out on its
// own; the key is dropped when the last session is gone, or at once on an explicit lock
// (the 🔐 button, screen lock, sleep). Writing never needs the private key (sealed files,
// see vault-crypto.js), and a session that just lost its unlock keeps write access for a
// short grace window so a reply that was still being saved is not lost.
//
// Server strings are English (the server is i18n-free; the browser maps states to labels).

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");
const config = require("./config");
const { sendJson, readBody } = require("./utils");
const vc = require("./vault-crypto");

const VAULT_DIR = path.join(config.DATA_DIR, "vault");
const KEYRING_FILE = path.join(VAULT_DIR, "keyring.json");
const SETTINGS_FILE = path.join(VAULT_DIR, "settings.json");
const TMP_DIR = path.join(VAULT_DIR, "tmp");

const COOKIE = "hk_vault";
const GRACE_MS = 60 * 1000;
const MIN_PASSPHRASE = 8;
const DEFAULT_IDLE_MIN = 15;
// scrypt cost. Tests may lower it (HEYKOKO_VAULT_KDF_N); the value used is stored in the
// slot, so a vault always opens with the parameters it was created with.
const KDF_N = Number(process.env.HEYKOKO_VAULT_KDF_N) || 2 ** 17;
const RECOVERY_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";   // Crockford base32

let keyring = null;            // parsed keyring.json (cached)
let privRaw = null;            // Buffer while unlocked
let pubRaw = null;
const sessions = new Map();    // token -> { created, lastActivity, streams:Set<res> }
const grace = new Map();       // token -> until (ms) — write-only after losing the unlock
let failures = 0;
let nextAttemptAt = 0;
const lockListeners = new Set();

// ---------------------------------------------------------------- storage

function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true }); }

function writeJsonAtomic(file, obj) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}

function loadKeyring() {
  if (keyring) return keyring;
  try {
    const k = JSON.parse(fs.readFileSync(KEYRING_FILE, "utf8"));
    if (k && typeof k.publicKey === "string" && Array.isArray(k.slots)) {
      keyring = k;
      pubRaw = Buffer.from(k.publicKey, "base64");
    }
  } catch { /* not set up */ }
  return keyring;
}

function isConfigured() { return !!loadKeyring(); }
function isUnlocked() { return !!privRaw; }
function publicKey() { loadKeyring(); return pubRaw; }

function settings() {
  try {
    const s = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8"));
    const idle = Number(s.idleMinutes);
    return { idleMinutes: Number.isFinite(idle) && idle >= 1 && idle <= 24 * 60 ? idle : DEFAULT_IDLE_MIN };
  } catch { return { idleMinutes: DEFAULT_IDLE_MIN }; }
}

// ---------------------------------------------------------------- temp area

function excludeFromBackup(dir) {
  if (process.platform !== "darwin") return;
  execFile("tmutil", ["addexclusion", dir], { timeout: 5000 }, () => { /* best effort */ });
}

/** Directory for short-lived plaintext copies. Created on demand. */
function tmpDir() {
  if (!fs.existsSync(TMP_DIR)) { ensureDir(TMP_DIR); excludeFromBackup(TMP_DIR); }
  return TMP_DIR;
}

function sweepTmp() {
  let names = [];
  try { names = fs.readdirSync(TMP_DIR); } catch { return; }
  for (const n of names) { try { fs.rmSync(path.join(TMP_DIR, n), { recursive: true, force: true }); } catch { /* in use */ } }
}

// ---------------------------------------------------------------- key slots

function scryptKey(secret, kdf) {
  return new Promise((resolve, reject) => {
    const maxmem = 128 * kdf.N * kdf.r * 2;
    crypto.scrypt(secret, Buffer.from(kdf.salt, "base64"), 32, { N: kdf.N, r: kdf.r, p: kdf.p, maxmem }, (e, k) => (e ? reject(e) : resolve(k)));
  });
}

function slotAad(type, pubB64) { return Buffer.from(`hey-koko vault slot|${type}|${pubB64}`, "utf8"); }

async function makeSlot(type, secret, priv, pubB64) {
  const kdf = { name: "scrypt", N: KDF_N, r: 8, p: 1, salt: crypto.randomBytes(16).toString("base64") };
  const kek = await scryptKey(secret, kdf);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", kek, iv);
  c.setAAD(slotAad(type, pubB64));
  const ct = Buffer.concat([c.update(priv), c.final()]);
  kek.fill(0);
  return { type, kdf, iv: iv.toString("base64"), ct: ct.toString("base64"), tag: c.getAuthTag().toString("base64"), createdAt: Date.now() };
}

/** Unwrap a slot; null when the secret is wrong. */
async function openSlot(slot, secret, pubB64) {
  const kek = await scryptKey(secret, slot.kdf);
  try {
    const d = crypto.createDecipheriv("aes-256-gcm", kek, Buffer.from(slot.iv, "base64"));
    d.setAAD(slotAad(slot.type, pubB64));
    d.setAuthTag(Buffer.from(slot.tag, "base64"));
    const priv = Buffer.concat([d.update(Buffer.from(slot.ct, "base64")), d.final()]);
    if (!vc.publicFromPrivate(priv).equals(Buffer.from(pubB64, "base64"))) { priv.fill(0); return null; }
    return priv;
  } catch { return null; }
  finally { kek.fill(0); }
}

function normPassphrase(p) { return String(p ?? "").normalize("NFC"); }

function newRecoveryCode() {
  const bytes = crypto.randomBytes(20);   // 160 bits → 32 base32 characters
  let bits = 0, value = 0, out = "";
  for (const b of bytes) {
    value = (value << 8) | b; bits += 8;
    while (bits >= 5) { out += RECOVERY_ALPHABET[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  return out.match(/.{4}/g).join("-");
}

/** Typed recovery codes forgive case, spaces, dashes and the usual look-alikes. */
function normRecovery(s) {
  return String(s ?? "").toUpperCase().replace(/[^0-9A-Z]/g, "")
    .replace(/[IL]/g, "1").replace(/O/g, "0").replace(/U/g, "V");
}

// ---------------------------------------------------------------- sessions

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function tokenOf(req) { return parseCookies(req)[COOKIE] || ""; }

/** Is this session token (captured earlier, e.g. when an SSE stream opened) still live? */
function tokenLive(tok) { return !!(tok && privRaw && sessions.has(tok)); }

/** The caller's live session token, or "" (also counts as activity). */
function sessionOf(req, { touch = true } = {}) {
  const tok = tokenOf(req);
  const s = tok && privRaw ? sessions.get(tok) : null;
  if (!s) return "";
  if (touch) s.lastActivity = Date.now();
  return tok;
}

function setCookie(req, res, token) {
  const secure = String(req.headers["x-forwarded-proto"] || "").includes("https") ? "; Secure" : "";
  res.setHeader("Set-Cookie", `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict${secure}`);
}

function newSession(req, res) {
  const token = crypto.randomBytes(32).toString("hex");
  sessions.set(token, { created: Date.now(), lastActivity: Date.now(), streams: new Set() });
  grace.delete(token);
  setCookie(req, res, token);
  return token;
}

function notify(session, payload) {
  const line = `data: ${JSON.stringify(payload)}\n\n`;
  for (const r of session.streams) { try { r.write(line); r.end(); } catch { /* gone */ } }
  session.streams.clear();
}

function dropKey(reason) {
  if (!privRaw) return;
  privRaw.fill(0);
  privRaw = null;
  sweepTmp();
  for (const fn of lockListeners) { try { fn(reason); } catch (e) { console.warn("[vault] lock listener failed:", e.message); } }
  console.log(`[vault] locked (${reason})`);
}

function endSession(token, reason) {
  const s = sessions.get(token);
  if (!s) return;
  sessions.delete(token);
  grace.set(token, Date.now() + GRACE_MS);
  notify(s, { locked: true, reason });
}

/** Lock everything: every session ends, the key leaves memory. */
function lockAll(reason = "manual") {
  for (const tok of [...sessions.keys()]) endSession(tok, reason);
  dropKey(reason);
}

function checkIdle() {
  const idleMs = settings().idleMinutes * 60 * 1000;
  const now = Date.now();
  for (const [tok, s] of sessions) if (now - s.lastActivity > idleMs) endSession(tok, "idle");
  for (const [tok, until] of grace) if (until < now) grace.delete(tok);
  if (privRaw && sessions.size === 0) dropKey("idle");
}
setInterval(checkIdle, 15 * 1000).unref();

function onLock(fn) { lockListeners.add(fn); return () => lockListeners.delete(fn); }

// Screen lock and sleep lock the vault at once — whether the page is the app's WebView or
// a browser tab (start.command), so it is watched here rather than in the app shell.
// Only while unlocked: a locked vault costs nothing.
//   - screen lock: macOS sets CGSSessionScreenIsLocked on the console session (ioreg);
//     switching to another user takes the session off the console.
//   - sleep: this timer simply stops; a wake shows up as a long gap between two ticks.
const WATCH_MS = 5000;
let lastWatchTick = Date.now();
function watchScreen() {
  const now = Date.now();
  const gap = now - lastWatchTick;
  lastWatchTick = now;
  if (!privRaw) return;
  if (gap > WATCH_MS + 30 * 1000) { lockAll("sleep"); return; }
  if (process.platform !== "darwin") return;
  execFile("ioreg", ["-n", "Root", "-d1", "-a"], { timeout: 3000, maxBuffer: 4 * 1024 * 1024 }, (err, out) => {
    if (err || !privRaw) return;
    const text = String(out);
    if (/<key>CGSSessionScreenIsLocked<\/key>\s*<true\/>/.test(text)) lockAll("screen-lock");
    else if (/<key>kCGSSessionOnConsoleKey<\/key>\s*<false\/>/.test(text) && !/<key>kCGSSessionOnConsoleKey<\/key>\s*<true\/>/.test(text)) lockAll("user-switch");
  });
}
// HEYKOKO_VAULT_SCREEN_WATCH=0 turns the watch off — for test runs on a Mac whose screen
// may lock while they run (otherwise the suite would be locked out half-way).
if (process.env.HEYKOKO_VAULT_SCREEN_WATCH !== "0") setInterval(watchScreen, WATCH_MS).unref();

// ---------------------------------------------------------------- guards for other modules

/** Respond 423 unless the caller holds a live session. Returns true when allowed. */
function requireSession(req, res) {
  if (sessionOf(req)) return true;
  sendJson(res, 423, { error: "vault locked", locked: true });
  return false;
}

/**
 * Writes only need the public key: allow a live session, or one that lost its unlock
 * less than GRACE_MS ago (its last save may still be in flight).
 */
function requireWriter(req, res) {
  if (sessionOf(req)) return true;
  const tok = tokenOf(req);
  const until = tok ? grace.get(tok) : 0;
  if (until && until >= Date.now() && isConfigured()) return true;
  sendJson(res, 423, { error: "vault locked", locked: true });
  return false;
}

function sealedContext(ctx) {
  if (!isConfigured()) throw Object.assign(new Error("vault not set up"), { status: 409 });
  return ctx;
}

/** Seal plaintext to a file (needs only the public key). */
function writeSealed(file, plain, context, opts) {
  return vc.writeSealedFile(file, plain, publicKey(), sealedContext(context), opts);
}

/** Seal plaintext to a Buffer (needs only the public key). */
function sealBuffer(plain, context) {
  const { sealed, fileKey } = vc.seal(plain, publicKey(), sealedContext(context));
  fileKey.fill(0);
  return sealed;
}

function lockedError() { return Object.assign(new Error("vault locked"), { status: 423, locked: true }); }

function readSealed(file, context) {
  if (!privRaw) throw lockedError();
  return vc.readSealedFile(file, privRaw, publicKey(), context);
}

function openBuffer(sealed, context) {
  if (!privRaw) throw lockedError();
  return vc.open(sealed, privRaw, publicKey(), context);
}

/** Per-file key for random access (readRange). Caller must fill(0) it when done. */
function fileKeyFor(header, context) {
  if (!privRaw) throw lockedError();
  return vc.fileKeyFor(header, privRaw, publicKey(), context);
}

/** A key derived from the vault private key, for keyed hashes (dedup). Unlocked only. */
function derivedKey(label) {
  if (!privRaw) throw lockedError();
  return Buffer.from(crypto.hkdfSync("sha256", privRaw, publicKey(), Buffer.from(`hk-vault-derived:${label}`), 32));
}

// ---------------------------------------------------------------- HTTP

function fail(res, e) {
  const status = e.status || (e instanceof SyntaxError ? 400 : 500);
  sendJson(res, status, { error: e.message || String(e), ...(e.locked ? { locked: true } : {}) });
}

function status(req) {
  const tok = sessionOf(req, { touch: false });
  return {
    configured: isConfigured(),
    unlocked: !!tok,
    idleMinutes: settings().idleMinutes,
    retryAfterMs: Math.max(0, nextAttemptAt - Date.now()),
  };
}

async function handleSetup(req, res) {
  const body = await readBody(req);
  if (isConfigured()) { sendJson(res, 409, { error: "vault already set up" }); return; }
  const pass = normPassphrase(body.passphrase);
  if (pass.length < MIN_PASSPHRASE) { sendJson(res, 400, { error: "passphrase too short", minLength: MIN_PASSPHRASE }); return; }
  const kp = vc.generateKeyPair();
  const pubB64 = kp.publicRaw.toString("base64");
  const recovery = newRecoveryCode();
  const slots = [
    await makeSlot("passphrase", pass, kp.privateRaw, pubB64),
    await makeSlot("recovery", normRecovery(recovery), kp.privateRaw, pubB64),
  ];
  ensureDir(VAULT_DIR);
  writeJsonAtomic(KEYRING_FILE, { format: "hey-koko-vault-keyring", publicKey: pubB64, createdAt: Date.now(), slots });
  keyring = null; loadKeyring();
  privRaw = kp.privateRaw;
  tmpDir();
  newSession(req, res);
  console.log("[vault] created");
  sendJson(res, 200, { ok: true, recoveryCode: recovery, ...status(req) });
}

async function handleUnlock(req, res) {
  const body = await readBody(req);
  const k = loadKeyring();
  if (!k) { sendJson(res, 409, { error: "vault not set up" }); return; }
  const now = Date.now();
  if (now < nextAttemptAt) { sendJson(res, 429, { error: "too many attempts", retryAfterMs: nextAttemptAt - now }); return; }
  const useRecovery = typeof body.recoveryCode === "string" && body.recoveryCode.trim();
  const slot = k.slots.find((s) => s.type === (useRecovery ? "recovery" : "passphrase"));
  const secret = useRecovery ? normRecovery(body.recoveryCode) : normPassphrase(body.passphrase);
  const priv = slot && secret ? await openSlot(slot, secret, k.publicKey) : null;
  if (!priv) {
    failures += 1;
    if (failures >= 5) nextAttemptAt = Date.now() + Math.min(10 * 60 * 1000, 30 * 1000 * 2 ** (failures - 5));
    sendJson(res, 401, { error: "wrong passphrase", retryAfterMs: Math.max(0, nextAttemptAt - Date.now()) });
    return;
  }
  failures = 0; nextAttemptAt = 0;
  if (privRaw) priv.fill(0); else privRaw = priv;
  tmpDir();
  newSession(req, res);
  sendJson(res, 200, { ok: true, ...status(req) });
}

async function handlePassphrase(req, res) {
  const body = await readBody(req);
  if (!requireSession(req, res)) return;
  const k = loadKeyring();
  const slot = k.slots.find((s) => s.type === "passphrase");
  const check = slot ? await openSlot(slot, normPassphrase(body.current), k.publicKey) : null;
  if (!check) { sendJson(res, 401, { error: "wrong passphrase" }); return; }
  check.fill(0);
  const next = normPassphrase(body.next);
  if (next.length < MIN_PASSPHRASE) { sendJson(res, 400, { error: "passphrase too short", minLength: MIN_PASSPHRASE }); return; }
  const fresh = await makeSlot("passphrase", next, privRaw, k.publicKey);
  const slots = k.slots.map((s) => (s.type === "passphrase" ? fresh : s));
  writeJsonAtomic(KEYRING_FILE, { ...k, slots });
  keyring = null; loadKeyring();
  sendJson(res, 200, { ok: true });
}

async function handleRecovery(req, res) {
  const body = await readBody(req);
  if (!requireSession(req, res)) return;
  const k = loadKeyring();
  const slot = k.slots.find((s) => s.type === "passphrase");
  const check = slot ? await openSlot(slot, normPassphrase(body.current), k.publicKey) : null;
  if (!check) { sendJson(res, 401, { error: "wrong passphrase" }); return; }
  check.fill(0);
  const code = newRecoveryCode();
  const fresh = await makeSlot("recovery", normRecovery(code), privRaw, k.publicKey);
  const slots = [...k.slots.filter((s) => s.type !== "recovery"), fresh];
  writeJsonAtomic(KEYRING_FILE, { ...k, slots });
  keyring = null; loadKeyring();
  sendJson(res, 200, { ok: true, recoveryCode: code });
}

async function handleSettings(req, res) {
  const body = await readBody(req);
  if (!requireSession(req, res)) return;
  const idle = Number(body.idleMinutes);
  if (!Number.isFinite(idle) || idle < 1 || idle > 24 * 60) { sendJson(res, 400, { error: "idleMinutes must be 1–1440" }); return; }
  writeJsonAtomic(SETTINGS_FILE, { ...settings(), idleMinutes: Math.round(idle) });
  sendJson(res, 200, { ok: true, ...status(req) });
}

function handleEvents(req, res) {
  res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", Connection: "keep-alive" });
  const tok = sessionOf(req, { touch: false });
  if (!tok) { res.end(`retry: 600000\ndata: ${JSON.stringify({ locked: true })}\n\n`); return; }
  const s = sessions.get(tok);
  res.write("retry: 5000\n\n");
  s.streams.add(res);
  const ka = setInterval(() => { try { res.write(": ka\n\n"); } catch { /* closed */ } }, 25000);
  res.on("close", () => { clearInterval(ka); s.streams.delete(res); });
}

/** Routes under /api/vault/ that this module owns. Returns true when handled. */
function handle(req, res) {
  const url = req.url.split("?")[0];
  const run = (fn) => { Promise.resolve().then(() => fn(req, res)).catch((e) => fail(res, e)); return true; };
  if (req.method === "GET" && url === "/api/vault/status") { res.setHeader("Cache-Control", "no-store"); sendJson(res, 200, status(req)); return true; }
  if (req.method === "POST" && url === "/api/vault/setup") return run(handleSetup);
  if (req.method === "POST" && url === "/api/vault/unlock") return run(handleUnlock);
  if (req.method === "POST" && url === "/api/vault/lock") {
    // No session needed: locking is always safe, and the app shell (screen lock / sleep)
    // calls it without a cookie. Cross-site callers are already stopped by request-guard.
    lockAll(typeof req.headers["x-vault-reason"] === "string" ? req.headers["x-vault-reason"].slice(0, 20) : "manual");
    sendJson(res, 200, { ok: true });
    return true;
  }
  if (req.method === "POST" && url === "/api/vault/touch") {
    sendJson(res, 200, { ok: true, unlocked: !!sessionOf(req) });
    return true;
  }
  if (req.method === "POST" && url === "/api/vault/passphrase") return run(handlePassphrase);
  if (req.method === "POST" && url === "/api/vault/recovery") return run(handleRecovery);
  if (req.method === "POST" && url === "/api/vault/settings") return run(handleSettings);
  if (req.method === "GET" && url === "/api/vault/events") { handleEvents(req, res); return true; }
  return false;
}

sweepTmp();   // nothing in tmp can be in use before the server has started

module.exports = {
  VAULT_DIR, handle,
  isConfigured, isUnlocked, publicKey, sessionOf, requireSession, requireWriter, onLock, lockAll, tokenOf, tokenLive,
  writeSealed, sealBuffer, readSealed, openBuffer, fileKeyFor, derivedKey, tmpDir,
};
