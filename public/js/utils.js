// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Xiuwen Zheng

// Pure utility functions
import { t } from './i18n.js';
import { state } from './state.js';

// Short unique id for messages / background jobs. crypto.randomUUID where
// available, else a timestamp+random fallback (older WebKit in the wrapper).
export function genId() {
  if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

// ---- gallery media references ---------------------------------------------
// A media slot on a message (generatedVideos[i], generatedImages[i], …) holds EITHER
// raw base64 — how everything used to be stored, and how old conversations, old
// archives and imported JSON still look — OR a same-origin gallery URL once the file
// itself lives in ~/.hey-koko/gallery (server/gallery.js). Keeping both in the same
// slot is what let the switch happen without touching the persistence allowlist, the
// field migrations, the per-index delete splices or the empty-bubble sweeper.
// Every renderer goes through mediaSrc(); anything that needs the actual bytes back
// (outgoing requests, exports) goes through mediaBase64().
//
// THE RULE: a slot carries bytes only while the file is not in the gallery. Once it is
// on disk the slot becomes a reference and the bytes are dropped, so a picture is stored
// once — in ~/.hey-koko/gallery — instead of twice (there AND base64-inflated inside
// IndexedDB). Anything that files media is therefore expected to swap the slot, not to
// stamp an id beside it.
//
// Two prefixes, because a slot can point at the artifact or at its 360px thumbnail
// (displayImages / generatedThumbnails, which used to be inline data: URLs). Both are
// references — isMediaRef and galleryIdOf accept either, so a thumbnail slot inlines on
// export and resolves on demand exactly like a full-size one.
export const GALLERY_PREFIX = "/api/gallery/file/";
export const GALLERY_THUMB_PREFIX = "/api/gallery/thumb/";

export function isMediaRef(v) {
  return typeof v === "string" && (v.startsWith(GALLERY_PREFIX) || v.startsWith(GALLERY_THUMB_PREFIX));
}

// Per-segment encoding: ids carry a "2026-08/" prefix that must stay a real path
// separator, while the filename may hold CJK or spaces.
function refUrl(prefix, id) {
  return prefix + String(id).split("/").map(encodeURIComponent).join("/");
}

export function galleryUrl(id) { return refUrl(GALLERY_PREFIX, id); }
// `variant` asks the server for a smaller rendition of the same thumbnail (?s=strip).
// It is a rendering detail, not part of the identity — a URL carrying one is something
// to put in an <img>, never something to store in a message.
export function galleryThumbUrl(id, variant) {
  return refUrl(GALLERY_THUMB_PREFIX, id) + (variant ? `?s=${encodeURIComponent(variant)}` : "");
}

export function galleryIdOf(v) {
  if (!isMediaRef(v)) return null;
  const prefix = v.startsWith(GALLERY_PREFIX) ? GALLERY_PREFIX : GALLERY_THUMB_PREFIX;
  // Drop any query string before decoding: the id is the path, and a rendition hint that
  // leaked into a stored slot must not become part of the file's identity.
  return decodeURIComponent(v.slice(prefix.length).split("?")[0]);
}

// THE display name of a piece of media: its gallery filename, without the "2026-08/"
// month folder. One name everywhere — the manifest the model reads, the download
// button, the lightbox caption — because the alternative (the user's original filename)
// is neither unique nor stable: the same picture re-attached from the gallery arrived
// under a different name than when it was first dropped, so a prompt saying "the bird in
// heroine.png" could stop resolving halfway through a conversation. The gallery name is
// globally unique by construction (timestamp + source + collision suffix) and it is the
// name the file actually has on disk, so every surface agrees. Longer, but it is mostly
// machines reading it. Returns "" for media that never made it into the gallery.
export function galleryName(idOrRef) {
  const id = isMediaRef(idOrRef) ? galleryIdOf(idOrRef) : (idOrRef || "");
  return String(id).split("/").pop() || "";
}

// File media into the gallery and return the id it was given. Everything the app
// generates is already filed server-side; a photo or clip the user brings in is media
// too, and it used to exist nowhere but inside the conversation.
//
// The bytes go up raw (not base64-in-JSON) and the server dedups on content hash, so the
// same picture attached repeatedly costs one file — which is also what makes the id a
// stable identity for it. Best-effort by design: this must never be able to stop an
// attachment from being staged, so every failure comes back as null and the caller keeps
// the bytes inline.
export async function fileIntoGallery(b64, mime, name, dims) {
  try {
    if (!b64) return null;
    const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    // Pixel dimensions ride along when the caller knows them. Only the browser does:
    // it has already decoded the picture to make a thumbnail, whereas the server would
    // have to parse image headers itself. Without this an UPLOADED reference shows no
    // size anywhere — the ledger only ever learned width/height from a render.
    const headers = { "Content-Type": mime || "application/octet-stream",
                      "X-Gallery-Name": encodeURIComponent(name || "") };
    // Attached in an encrypted chat (the composer belongs to the active tab): filed sealed.
    if (state.tabs?.find((tb) => tb.id === state.activeTabId)?.vault) headers["X-Gallery-Sealed"] = "1";
    // …and in which chat: one of that chat's OWN files (📎) dragged back in as a reference
    // is that same file, not a new one for the gallery (server: ownedTwin).
    if (state.activeTabId) headers["X-Gallery-Tab"] = encodeURIComponent(state.activeTabId);
    if (dims && dims.width && dims.height) {
      headers["X-Gallery-Width"] = String(dims.width);
      headers["X-Gallery-Height"] = String(dims.height);
    }
    const r = await fetch("/api/gallery/upload", { method: "POST", headers, body: bin });
    const j = await r.json().catch(() => null);
    if (j && j.id && !j.deduped) {
      window.dispatchEvent(new CustomEvent("hk-media-added", { detail: { ids: [j.id] } }));
    }
    return (j && j.id) || null;
  } catch (e) {
    console.warn("[gallery] could not file the attachment:", e.message);
    return null;
  }
}

// Staged images carry only their base64, and it may have been converted since the file
// was picked (JPEG re-encode, EXIF bake-in) — so trust the bytes over the caller's
// label, or the gallery ends up with .jpg files that are really PNGs.
export function sniffImageMime(b64, fallback) {
  if (b64.startsWith("/9j/")) return "image/jpeg";
  if (b64.startsWith("iVBOR")) return "image/png";
  if (b64.startsWith("UklGR")) return "image/webp";
  if (b64.startsWith("R0lGOD")) return "image/gif";
  return fallback;
}

// ---- filing a whole conversation's inline media ----------------------------
// Every media slot a message can carry, paired with the thumbnail that previews it and
// the parallel arrays holding each slot's name and mime. Used to sweep media OUT of a
// conversation and onto disk: archiving does it to the tab on its way out, and importing
// a JSON export does it to what it just parsed. Those two are the only callers — the
// gallery's manual ♻️ sweep was removed once they covered every way media arrives.
export const MEDIA_SLOT_GROUPS = [
  { full: "contextImages",   thumb: "displayImages",            names: "imageNames",          mimes: null,         fallback: "image/jpeg" },
  { full: "generatedImages", thumb: "generatedThumbnails",      names: "generatedImageNames", mimes: null,         fallback: "image/png" },
  { full: "generatedVideos", thumb: "generatedVideoThumbnails", names: "videoNames",          mimes: "videoMimes", fallback: "video/mp4" },
  { full: "generatedMeshes", thumb: null,                       names: "meshNames",           mimes: "meshMimes",  fallback: "model/gltf-binary" },
];
// generatedAudio is the one scalar slot (a single speech track per bubble).
const AUDIO_GROUP = { full: "generatedAudio", scalar: true, fallback: "audio/wav" };

// Some bubbles carry a picture as a PREVIEW and nothing else: a YouTube cover and the
// pictures on a fetched page are stored as their 480px thumbnail, with the full-size
// left on the site it came from. Deliberately NOT part of MEDIA_SLOT_GROUPS — a sweep
// must never file previews as artifacts in their own right — but when the user asks for
// one by name, the preview is the picture this machine has, so it is what gets filed.
const THUMB_ONLY_GROUPS = [
  { full: "generatedThumbnails", thumb: null, names: "generatedImageNames", mimes: null, fallback: "image/jpeg" },
];

// A slot holding actual bytes — raw base64 or a data: URL. http stays put (someone
// else's file), blob: is a transient object URL, and a gallery reference is already done.
// The length floor keeps a stray short string from being treated as media.
export function isInlineBytes(v) {
  return typeof v === "string" && v.length > 64 && !isMediaRef(v)
    && !v.startsWith("http") && !v.startsWith("blob:");
}

export const rawBytesOf = (v) => (v.startsWith("data:") ? v.slice(v.indexOf(",") + 1) : v);
export const estInlineBytes = (v) => Math.round(rawBytesOf(v).length * 3 / 4);

// Every slot in these messages that still carries its bytes.
export function inlineMediaSlots(messages) {
  const out = [];
  for (const msg of messages || []) {
    if (!msg) continue;
    for (const g of MEDIA_SLOT_GROUPS) {
      const arr = msg[g.full];
      if (!Array.isArray(arr)) continue;
      arr.forEach((v, i) => { if (isInlineBytes(v)) out.push({ msg, g, i, v }); });
    }
    if (isInlineBytes(msg.generatedAudio)) out.push({ msg, g: AUDIO_GROUP, i: -1, v: msg.generatedAudio });
  }
  return out;
}

function slotMime({ msg, g, i, v }) {
  if (g.scalar) return msg.audioMime || g.fallback;
  if (g.mimes && Array.isArray(msg[g.mimes]) && msg[g.mimes][i]) return msg[g.mimes][i];
  // Images: trust the bytes, not the field's nominal type (same reason as an upload).
  if (!g.mimes) return sniffImageMime(rawBytesOf(v), g.fallback);
  return g.fallback;
}

function slotName({ msg, g, i }) {
  if (g.scalar) return msg.audioName || "";
  return (g.names && Array.isArray(msg[g.names]) && msg[g.names][i]) || "";
}

async function fileSlot(slot) {
  const id = await fileIntoGallery(rawBytesOf(slot.v), slotMime(slot), slotName(slot));
  if (!id) return null;
  const { msg, g, i } = slot;
  if (g.scalar) msg[g.full] = galleryUrl(id);
  else msg[g.full][i] = galleryUrl(id);
  // Hand over the preview this bubble already had, then point at it. Without this the
  // server would fall back to serving the full-size file as its own "thumbnail".
  if (g.thumb && Array.isArray(msg[g.thumb]) && msg[g.thumb][i]) {
    cacheGalleryThumb(id, msg[g.thumb][i]);
    msg[g.thumb][i] = galleryThumbUrl(id);
  }
  return id;
}

// One slot, filed on purpose — the 📥 button in the corner of a picture that arrived
// with a document (an email's inline images, a PDF's page renders, the pictures on a
// fetched page, a YouTube cover). Those are deliberately left inline, so this is the ONLY
// way they reach the gallery. `fullField` may name a thumbnail-only slot for a bubble
// that holds nothing else. Rewrites the slot in place and returns the id, or null when
// it was not inline bytes to begin with (already a reference, or someone else's URL).
export async function fileMediaSlot(msg, fullField, i) {
  const g = [...MEDIA_SLOT_GROUPS, ...THUMB_ONLY_GROUPS].find((x) => x.full === fullField);
  if (!g || !msg || !Array.isArray(msg[g.full])) return null;
  const v = msg[g.full][i];
  if (!isInlineBytes(v)) return null;
  return fileSlot({ msg, g, i, v });
}

// File every inline slot in these messages and rewrite it as a reference, IN PLACE.
// Returns { filed, failed, freed } in bytes-no-longer-duplicated.
//
// The server dedups on a content hash, so this is safe to run over and over and over the
// same pictures: importing a conversation that was exported from this machine files
// nothing new and lands on the very same ids it had before. That is also why an
// attachment shared by three conversations costs one file, not three.
//
// Uploads run one at a time on purpose — a video-heavy conversation would otherwise fire
// dozens of concurrent multi-hundred-megabyte requests at the local server.
export async function fileInlineMedia(messages, onProgress) {
  const slots = inlineMediaSlots(messages);
  let filed = 0, failed = 0, freed = 0;
  for (const slot of slots) {
    if (onProgress) onProgress(filed + failed, slots.length);
    const id = await fileSlot(slot);
    if (!id) { failed++; continue; }
    freed += estInlineBytes(slot.v);
    filed++;
  }
  // A thumbnail whose artifact was ALREADY a reference (filed at send time, preview left
  // inline) never appears in the scan above — catch those in one pass at the end.
  freed += linkInlineThumbs(messages);
  return { filed, failed, freed };
}

// The thumbnail half of the sweep above, on its own: for a slot whose full-size artifact
// is already a gallery reference, hand the server the preview this bubble is carrying and
// point at it instead. Adds NOTHING new to the gallery — the artifact is already filed —
// so it is safe on paths that must not file media (archiving). Returns bytes freed.
export function linkInlineThumbs(messages) {
  let freed = 0;
  for (const msg of messages || []) {
    if (!msg) continue;
    for (const g of MEDIA_SLOT_GROUPS) {
      if (!g.thumb || !Array.isArray(msg[g.full]) || !Array.isArray(msg[g.thumb])) continue;
      msg[g.full].forEach((full, i) => {
        const thumb = msg[g.thumb][i];
        if (!isMediaRef(full) || !isInlineBytes(thumb)) return;
        cacheGalleryThumb(galleryIdOf(full), thumb);
        msg[g.thumb][i] = galleryThumbUrl(galleryIdOf(full));
        freed += estInlineBytes(thumb);
      });
    }
  }
  return freed;
}

// Hand the server a thumbnail the browser already made. /api/gallery/thumb generates its
// own with ffmpeg, and falls back to serving the full-size image when there is none —
// correct, but it means a bubble showing a "thumbnail" would pull the whole picture.
// Posting the preview we were going to throw away costs one request and makes the
// fallback unnecessary. Fire-and-forget: a failure only means the fallback stays.
export function cacheGalleryThumb(id, dataUrl) {
  if (!id || typeof dataUrl !== "string" || !dataUrl.startsWith("data:")) return;
  try {
    fetch("/api/gallery/thumb", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, jpeg: dataUrl }),
    }).catch(() => {});
  } catch { /* no network, no thumbnail — the fallback covers it */ }
}

// → something an <img>/<video>/<a download> can use directly. Without an explicit
// mime the container is sniffed from the first base64 characters, as the callers this
// replaces all did by hand.
export function mediaSrc(v, mime) {
  if (typeof v !== "string" || !v) return "";
  // NB: the test is the explicit gallery prefix, never a bare leading "/" — a JPEG's
  // base64 starts with "/9j/" and would be mistaken for a URL.
  if (isMediaRef(v) || v.startsWith("data:") || v.startsWith("blob:") || v.startsWith("http")) return v;
  const m = mime || (v.startsWith("/9j/") ? "image/jpeg"
    : v.startsWith("R0lGOD") ? "image/gif"
    : v.startsWith("UklGR") ? "image/webp" : "image/png");
  return `data:${m};base64,${v}`;
}

// → raw base64 (no data: prefix), fetching from the gallery when the slot is a
// reference. Used by the paths that must ship bytes: re-using a clip as the source of
// a new render, /analyze, and self-contained exports.
export async function mediaBase64(v) {
  if (typeof v !== "string" || !v) return v;
  if (v.startsWith("data:")) return v.slice(v.indexOf(",") + 1);
  // Same trap as mediaSrc: "/9j/…" is a JPEG, not a path.
  if (!isMediaRef(v) && !v.startsWith("blob:") && !v.startsWith("http")) return v;
  const res = await fetch(v);
  if (!res.ok) throw new Error(`media fetch failed (${res.status})`);
  const blob = await res.blob();
  return await new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result).slice(String(fr.result).indexOf(",") + 1));
    fr.onerror = () => reject(fr.error);
    fr.readAsDataURL(blob);
  });
}

// POST JSON and parse the response as JSON, via text so a NON-JSON body gives a clear
// error instead of the browser's cryptic "did not match the expected pattern". The
// usual cause: a newly-added route whose server wasn't restarted → serveStatic returns
// a 404 "Not found" (plain text).
export async function postJson(url, body, signal = null) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body || {}),
    signal,
  });
  const text = await res.text();
  try { return text ? JSON.parse(text) : {}; }
  catch {
    throw new Error(res.ok ? t("util_nonJsonResponse") : t("util_requestFailedRestart", { status: res.status }));
  }
}

// Build a chat message, guaranteeing a stable `id`. Use at message-construction
// sites that the background-jobs queue needs to locate later (placeholders +
// their results). Spreads the caller's fields over the generated id so an
// explicit id wins.
export function newMsg(obj) {
  return { id: genId(), ...obj };
}

export function escapeHtml(str) {
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

// Strip markdown emphasis (**bold**, *italic*, __x__) from a plain-text LABEL such as a section
// heading. A `## **X**` heading (source HTML wrapped the <h2> text in <strong>) keeps literal **
// markers in its section field; those render verbatim where the label is shown as plain text.
// New imports are cleaned server-side (splitIntoBlocks); this also cleans already-imported docs.
export function stripHeadingEmphasis(s) {
  return String(s == null ? "" : s)
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/__(.+?)__/g, "$1")
    .replace(/\*([^*\n]+?)\*/g, "$1")
    .replace(/^[\s*_]+|[\s*_]+$/g, "")
    .trim();
}

export function formatTimestamp(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

// The same clock for tight spots (the small line on a chat tab): no seconds, and the
// year only when it is not this one — "12-13 14:35", "2025-12-13".
export function formatTimestampShort(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, "0");
  const day = `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  if (d.getFullYear() !== new Date().getFullYear()) return `${d.getFullYear()}-${day}`;
  return `${day} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// Download/caption filename for a piece of media: the owning message's timestamp +
// kind (+ index when the message holds several), e.g. "20260620-130910-image.png".
// A given `name` (e.g. an uploaded file's own name) wins, kept with its extension.
export function timestampStamp(ts) {
  const d = ts ? new Date(ts) : new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export function mediaFilename(name, ts, kind, ext, idx, count) {
  if (name) return /\.[a-z0-9]+$/i.test(name) ? name : `${name}.${ext}`;
  const suffix = count > 1 ? `-${idx + 1}` : "";
  return `${timestampStamp(ts)}-${kind}${suffix}.${ext}`;
}

export function formatDuration(ms) {
  if (!ms || ms < 0) return "";
  if (ms < 1000) return `${ms}ms`;
  const secs = ms / 1000;
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const m = Math.floor(secs / 60);
  const s = Math.round(secs % 60);
  return `${m}m ${s}s`;
}

export function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => resolve(reader.result));
    reader.addEventListener("error", () => reject(reader.error));
    reader.readAsDataURL(file);
  });
}

// Downscale an image to a JPEG thumbnail capped at `maxSize` px on its long edge.
// Uploaded-image previews (displayImages) use the 360 default; grid thumbnails for
// generated/fetched images (generatedThumbnails) pass 480 so they stay crisp at the
// ~240px display slot on retina (@2x) displays.
export function makePreview(dataUrl, maxSize = 360) {
  return new Promise((resolve) => {
    const image = new Image();
    image.addEventListener("load", () => {
      const canvas = document.createElement("canvas");
      const scale = Math.min(1, maxSize / Math.max(image.width, image.height));
      canvas.width = Math.max(1, Math.round(image.width * scale));
      canvas.height = Math.max(1, Math.round(image.height * scale));
      const context = canvas.getContext("2d");
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      resolve(canvas.toDataURL("image/jpeg", 0.82));
    });
    image.addEventListener("error", () => resolve(dataUrl));
    image.src = dataUrl;
  });
}

export function convertToJpeg(dataUrl) {
  return new Promise((resolve) => {
    const image = new Image();
    image.addEventListener("load", () => {
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext("2d");
      context.drawImage(image, 0, 0);
      resolve(canvas.toDataURL("image/jpeg", 0.92));
    });
    image.addEventListener("error", () => resolve(dataUrl));
    image.src = dataUrl;
  });
}

// Read the EXIF Orientation tag (1–8) from a JPEG data URL, or 1 if absent/other
// format. Phone photos are stored in a fixed sensor orientation + this tag; a
// browser <img> honours it on display, but the RAW pixels (and their width/height)
// are un-rotated — so a portrait photo uploads as landscape bytes and the server,
// which reads pixel dimensions, sizes the output landscape. We parse the tag to
// decide whether to bake the rotation into the pixels before upload.
function jpegOrientation(dataUrl) {
  const comma = dataUrl.indexOf(",");
  const bin = atob(dataUrl.slice(comma + 1));
  const len = bin.length;
  if (len < 4) return 1;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
  const view = new DataView(bytes.buffer);
  if (view.getUint16(0) !== 0xffd8) return 1; // not a JPEG (SOI)
  let offset = 2;
  while (offset + 4 <= len) {
    const marker = view.getUint16(offset);
    offset += 2;
    if ((marker & 0xff00) !== 0xff00) break; // out of the marker stream
    if (marker === 0xffe1) {                  // APP1 — the EXIF segment
      if (offset + 8 > len || view.getUint32(offset + 2) !== 0x45786966) return 1; // "Exif"
      const tiff = offset + 8;                // TIFF header start (after len[2] + "Exif\0\0"[6])
      const little = view.getUint16(tiff) === 0x4949; // "II" = little-endian
      const g16 = (o) => view.getUint16(o, little);
      const g32 = (o) => view.getUint32(o, little);
      const ifd0 = tiff + g32(tiff + 4);
      if (ifd0 + 2 > len) return 1;
      const count = g16(ifd0);
      for (let i = 0; i < count; i++) {
        const entry = ifd0 + 2 + i * 12;
        if (entry + 10 > len) break;
        if (g16(entry) === 0x0112) return g16(entry + 8) || 1; // Orientation tag
      }
      return 1;
    }
    offset += view.getUint16(offset); // skip this segment by its length
  }
  return 1;
}

// If a JPEG carries a non-upright EXIF Orientation, bake that rotation into the
// pixels and strip the tag, so the uploaded bytes match what the user sees (and
// the server sizes the edit at the right aspect). Upright/other formats pass
// through untouched — no needless recompression. Best-effort: any failure returns
// the original. `createImageBitmap(..., {imageOrientation:'from-image'})` applies
// the EXIF rotation deterministically across browsers.
export async function normalizeOrientation(dataUrl, fileType) {
  if (!/^image\/jpeg$/i.test(fileType || "")) return dataUrl;
  let orient = 1;
  try { orient = jpegOrientation(dataUrl); } catch { return dataUrl; }
  if (orient <= 1) return dataUrl; // already upright → keep the original bytes
  try {
    const blob = await (await fetch(dataUrl)).blob();
    const bmp = await createImageBitmap(blob, { imageOrientation: "from-image" });
    const canvas = document.createElement("canvas");
    canvas.width = bmp.width;   // already the rotated (upright) dimensions
    canvas.height = bmp.height;
    canvas.getContext("2d").drawImage(bmp, 0, 0);
    bmp.close?.();
    return canvas.toDataURL("image/jpeg", 0.92);
  } catch {
    return dataUrl;
  }
}