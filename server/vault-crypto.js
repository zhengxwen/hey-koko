// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Xiuwen Zheng

// The encrypted file format behind private chats, notes and media (plan: encryption.md).
// Pure functions over Buffers and file descriptors — no keyring, no session, no HTTP.
//
// A sealed file needs only the vault's PUBLIC key to write and its PRIVATE key to read.
// That is the point: a 25-minute render finishes long after the vault auto-locked, and
// the server must still be able to store the result without holding the private key.
//
// Each file is encrypted under its own key, agreed between a fresh ephemeral X25519 key
// and the vault key (ECIES), then split into 64 KiB chunks so a <video> range request
// decrypts only the chunks it touches:
//
//   "HKV1" | version(1) | chunkLog2(1) | reserved(2) | ephemeralPublic(32) | noncePrefix(8)
//   | chunk 0: ciphertext(≤64 KiB) tag(16) | chunk 1 … | last chunk (may be empty)
//
// - File key = HKDF-SHA256(X25519(eph, vault), salt = ephPub‖vaultPub, info = "hkv1:" + context).
//   `context` names what the file IS ("tab:<id>", "media:<id>" …), so a file copied over
//   another one fails to decrypt instead of reading as the wrong thing.
// - Chunk i: AES-256-GCM, nonce = noncePrefix ‖ uint32(i), AAD = header ‖ uint32(i) ‖ last?1:0.
//   Reordered, dropped or truncated chunks all fail authentication.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const MAGIC = Buffer.from("HKV1", "ascii");
const VERSION = 1;
const CHUNK_LOG2 = 16;
const CHUNK = 1 << CHUNK_LOG2;
const TAG = 16;
const HEADER_LEN = 4 + 1 + 1 + 2 + 32 + 8;   // 48

// ---------------------------------------------------------------- X25519 helpers

function b64u(buf) { return Buffer.from(buf).toString("base64url"); }

function publicKeyObject(raw) {
  return crypto.createPublicKey({ key: { kty: "OKP", crv: "X25519", x: b64u(raw) }, format: "jwk" });
}

function privateKeyObject(privRaw, pubRaw) {
  return crypto.createPrivateKey({ key: { kty: "OKP", crv: "X25519", x: b64u(pubRaw), d: b64u(privRaw) }, format: "jwk" });
}

/** A new vault key pair as raw 32-byte Buffers. */
function generateKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("x25519");
  const jwk = privateKey.export({ format: "jwk" });
  return { publicRaw: Buffer.from(jwk.x, "base64url"), privateRaw: Buffer.from(jwk.d, "base64url") };
}

/** The public half of a raw private key (used to check an unwrapped key is the right one). */
function publicFromPrivate(privRaw) {
  // JWK import requires x; derive it through a PKCS#8 DER round trip instead.
  const der = Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), privRaw]);
  const key = crypto.createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  return Buffer.from(crypto.createPublicKey(key).export({ format: "jwk" }).x, "base64url");
}

function deriveFileKey(shared, ephPub, vaultPub, context) {
  return Buffer.from(crypto.hkdfSync("sha256", shared, Buffer.concat([ephPub, vaultPub]), Buffer.from(`hkv1:${context}`, "utf8"), 32));
}

// ---------------------------------------------------------------- header

function buildHeader(ephPub, noncePrefix) {
  const h = Buffer.alloc(HEADER_LEN);
  MAGIC.copy(h, 0);
  h[4] = VERSION;
  h[5] = CHUNK_LOG2;
  ephPub.copy(h, 8);
  noncePrefix.copy(h, 40);
  return h;
}

function parseHeader(h) {
  if (!Buffer.isBuffer(h) || h.length < HEADER_LEN || !h.subarray(0, 4).equals(MAGIC)) {
    throw Object.assign(new Error("not a sealed file"), { code: "EVAULTFORMAT" });
  }
  if (h[4] !== VERSION || h[5] !== CHUNK_LOG2) throw Object.assign(new Error("unsupported sealed file version"), { code: "EVAULTFORMAT" });
  return { header: h.subarray(0, HEADER_LEN), ephPub: h.subarray(8, 40), noncePrefix: h.subarray(40, 48) };
}

function chunkNonce(prefix, i) {
  const n = Buffer.alloc(12);
  prefix.copy(n, 0);
  n.writeUInt32BE(i, 8);
  return n;
}

function chunkAad(header, i, last) {
  const a = Buffer.alloc(HEADER_LEN + 5);
  header.copy(a, 0);
  a.writeUInt32BE(i, HEADER_LEN);
  a[HEADER_LEN + 4] = last ? 1 : 0;
  return a;
}

/** Number of chunks a plaintext of `n` bytes occupies (an empty file still has one). */
function chunkCount(n) { return Math.max(1, Math.ceil(n / CHUNK)); }

/** Total sealed size for a plaintext of `n` bytes. */
function sealedSize(n) { return HEADER_LEN + n + chunkCount(n) * TAG; }

/** Plaintext size of a sealed file of `total` bytes (throws on an impossible size). */
function plainSize(total) {
  const body = total - HEADER_LEN;
  if (body < TAG) throw Object.assign(new Error("sealed file truncated"), { code: "EVAULTFORMAT" });
  const n = Math.ceil(body / (CHUNK + TAG));
  const plain = body - n * TAG;
  if (plain < 0 || chunkCount(plain) !== n) throw Object.assign(new Error("sealed file truncated"), { code: "EVAULTFORMAT" });
  return plain;
}

// ---------------------------------------------------------------- seal / open

/**
 * Encrypt `plain` for the vault public key. Returns { sealed, fileKey } — the caller may
 * use fileKey to verify what it wrote; it must not keep it.
 */
function seal(plain, vaultPubRaw, context) {
  const plainBuf = Buffer.isBuffer(plain) ? plain : Buffer.from(String(plain), "utf8");
  const eph = crypto.generateKeyPairSync("x25519");
  const ephPub = Buffer.from(eph.publicKey.export({ format: "jwk" }).x, "base64url");
  const shared = crypto.diffieHellman({ privateKey: eph.privateKey, publicKey: publicKeyObject(vaultPubRaw) });
  const fileKey = deriveFileKey(shared, ephPub, vaultPubRaw, context);
  shared.fill(0);
  const noncePrefix = crypto.randomBytes(8);
  const header = buildHeader(ephPub, noncePrefix);
  const n = chunkCount(plainBuf.length);
  const out = Buffer.allocUnsafe(sealedSize(plainBuf.length));
  header.copy(out, 0);
  let w = HEADER_LEN;
  for (let i = 0; i < n; i++) {
    const last = i === n - 1;
    const part = plainBuf.subarray(i * CHUNK, Math.min(plainBuf.length, (i + 1) * CHUNK));
    const c = crypto.createCipheriv("aes-256-gcm", fileKey, chunkNonce(noncePrefix, i));
    c.setAAD(chunkAad(header, i, last));
    const ct = c.update(part);
    c.final();
    ct.copy(out, w); w += ct.length;
    c.getAuthTag().copy(out, w); w += TAG;
  }
  return { sealed: out, fileKey };
}

/** The per-file key, from the header and the vault private key. */
function fileKeyFor(header, vaultPrivRaw, vaultPubRaw, context) {
  const { ephPub } = parseHeader(header);
  const shared = crypto.diffieHellman({ privateKey: privateKeyObject(vaultPrivRaw, vaultPubRaw), publicKey: publicKeyObject(ephPub) });
  const key = deriveFileKey(shared, ephPub, vaultPubRaw, context);
  shared.fill(0);
  return key;
}

function decryptChunk(fileKey, parsed, i, last, ctAndTag) {
  if (ctAndTag.length < TAG) throw Object.assign(new Error("sealed file truncated"), { code: "EVAULTFORMAT" });
  const d = crypto.createDecipheriv("aes-256-gcm", fileKey, chunkNonce(parsed.noncePrefix, i));
  d.setAAD(chunkAad(parsed.header, i, last));
  d.setAuthTag(ctAndTag.subarray(ctAndTag.length - TAG));
  const pt = d.update(ctAndTag.subarray(0, ctAndTag.length - TAG));
  try { d.final(); } catch { throw Object.assign(new Error("sealed file failed authentication"), { code: "EVAULTAUTH" }); }
  return pt;
}

/** Decrypt a whole sealed buffer with a known file key. */
function openWithKey(sealed, fileKey) {
  const parsed = parseHeader(sealed);
  const plain = plainSize(sealed.length);
  const n = chunkCount(plain);
  const out = Buffer.allocUnsafe(plain);
  let r = HEADER_LEN, w = 0;
  for (let i = 0; i < n; i++) {
    const last = i === n - 1;
    const len = (last ? plain - i * CHUNK : CHUNK) + TAG;
    const pt = decryptChunk(fileKey, parsed, i, last, sealed.subarray(r, r + len));
    pt.copy(out, w); w += pt.length; r += len;
  }
  return out;
}

/** Decrypt a whole sealed buffer with the vault private key. */
function open(sealed, vaultPrivRaw, vaultPubRaw, context) {
  const key = fileKeyFor(sealed, vaultPrivRaw, vaultPubRaw, context);
  try { return openWithKey(sealed, key); } finally { key.fill(0); }
}

// ---------------------------------------------------------------- files

/**
 * Seal `plain` to `file` atomically: temp file beside it → read back and verify → keep the
 * previous version as `<file>.prev` → rename into place. A failed verify leaves the old
 * file untouched.
 */
function writeSealedFile(file, plain, vaultPubRaw, context, { keepPrev = true } = {}) {
  const { sealed, fileKey } = seal(plain, vaultPubRaw, context);
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, sealed);
    const back = openWithKey(fs.readFileSync(tmp), fileKey);
    const want = Buffer.isBuffer(plain) ? plain : Buffer.from(String(plain), "utf8");
    if (!back.equals(want)) throw new Error("sealed write did not verify");
    if (keepPrev && fs.existsSync(file)) { try { fs.renameSync(file, `${file}.prev`); } catch { /* best effort */ } }
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
    throw e;
  } finally {
    fileKey.fill(0);
  }
  return sealedSize((Buffer.isBuffer(plain) ? plain : Buffer.from(String(plain), "utf8")).length);
}

function readSealedFile(file, vaultPrivRaw, vaultPubRaw, context) {
  return open(fs.readFileSync(file), vaultPrivRaw, vaultPubRaw, context);
}

/**
 * Random access into a sealed file: decrypt plaintext bytes [start, end] (inclusive).
 * Reads only the chunks the range touches. `fileKey` from fileKeyFor().
 */
function readRange(fd, totalSealed, fileKey, parsed, start, end) {
  const plain = plainSize(totalSealed);
  if (start < 0 || end >= plain || start > end) throw new RangeError("range outside file");
  const n = chunkCount(plain);
  const first = Math.floor(start / CHUNK), lastIdx = Math.floor(end / CHUNK);
  const parts = [];
  for (let i = first; i <= lastIdx; i++) {
    const isLast = i === n - 1;
    const ptLen = isLast ? plain - i * CHUNK : CHUNK;
    const buf = Buffer.allocUnsafe(ptLen + TAG);
    const off = HEADER_LEN + i * (CHUNK + TAG);
    const got = fs.readSync(fd, buf, 0, buf.length, off);
    const pt = decryptChunk(fileKey, parsed, i, isLast, buf.subarray(0, got));
    const from = i === first ? start - i * CHUNK : 0;
    const to = i === lastIdx ? end - i * CHUNK + 1 : pt.length;
    parts.push(pt.subarray(from, to));
  }
  return Buffer.concat(parts);
}

/** Cheap check: does this file start like a sealed file? */
function looksSealed(file) {
  try {
    const fd = fs.openSync(file, "r");
    try { const b = Buffer.alloc(4); fs.readSync(fd, b, 0, 4, 0); return b.equals(MAGIC); }
    finally { fs.closeSync(fd); }
  } catch { return false; }
}

module.exports = {
  MAGIC, HEADER_LEN, CHUNK, TAG,
  generateKeyPair, publicFromPrivate,
  seal, open, openWithKey, fileKeyFor, parseHeader,
  writeSealedFile, readSealedFile, readRange,
  sealedSize, plainSize, chunkCount, looksSealed,
};
