// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Xiuwen Zheng

// Client side of the gallery (server/gallery.js): the view over everything the
// machine has ever generated.
//
// Media generated or attached from now on is filed on disk and lives in a message as a
// /api/gallery/file/<id> reference (see utils.js) — one copy, in the gallery. Older
// conversations still carry their pixels inline; those are filed by the paths that
// already touch them — archiving (archive.js), importing a JSON conversation (main.js),
// and scripts/migrate-archives.js for archives already on disk.

import { state, openPanelOverlay, closePanelOverlay, isPanelOverlayOpen } from './state.js';
import { anySealedTab, ensureUnlocked, vaultState } from './vault.js';   // encryption.md
import { t } from './i18n.js';
import { galleryIdOf, galleryThumbUrl, galleryUrl, GALLERY_PREFIX } from './utils.js';
import { saveTabsNow } from './settings.js';
import { switchTab, setCloseTabNote } from './tabs.js';
import { openArchivedChat } from './archive.js';
import { openVideoEditor } from './video-edit.js';
import { toggleBgDrawer } from './bg-jobs.js';

// ---------------------------------------------------------------------------
// The gallery view: everything ever generated, read straight off disk.
// ---------------------------------------------------------------------------

let items = [];            // current page of ledger entries
let selected = null;       // the entry shown in the detail pane
let archiveRefs = {};      // id -> [{archive, title, msgId}] (server side of the graph)
let activeFolder = null;   // folder facet: null = everything, "root" = unfiled, else a fid
let folderList = [];       // [{fid, name, n}] from /api/gallery/stats
const selectedIds = new Set();   // checkbox multi-select, for bulk move (and 🎬 later)
let deps = { renderChat: () => {}, setInput: () => {}, attachMedia: () => {} };

// Drag payload for tiles → folder chips. A custom type, so the existing Files drop
// zone (wireDropZone guards on "Files") and the composer's text/uri-list path both
// stay out of each other's way.
const DRAG_IDS_TYPE = "application/x-hk-gallery-ids";

export function setGalleryDeps(d) { deps = { ...deps, ...d }; }

const el = (id) => document.querySelector(`#${id}`);
const fmtSize = (b) => (!b ? "0 KB" : b >= 1073741824 ? `${(b / 1073741824).toFixed(1)} GB`
  : b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);

function fmtDate(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

// Where a given artifact is used. The live tabs live in this browser, the archives
// live on the server — each side scans what it owns and the two are merged. No
// synchronisation protocol, because neither side has to know about the other's.
// Thumbnail slots are scanned too: a bubble's inline preview can be the only reference
// to a file (galleryIdOf reads either prefix), and deleting out from under it would
// leave a blank box with no warning.
const LIVE_REF_FIELDS = ["generatedImages", "generatedVideos", "generatedMeshes", "generatedAudio",
                         "contextImages", "displayImages",
                         "generatedThumbnails", "generatedVideoThumbnails"];

function liveRefs(id) {
  const hits = [];
  for (const tab of state.tabs || []) {
    for (const msg of tab.messages || []) {
      for (const f of LIVE_REF_FIELDS) {
        const v0 = msg[f];
        const arr = Array.isArray(v0) ? v0 : typeof v0 === "string" ? [v0] : null;
        if (!arr) continue;
        if (arr.some((v) => galleryIdOf(v) === id)) {
          hits.push({ tabId: tab.id, tabTitle: tab.title, msgId: msg.id, timestamp: msg.timestamp,
                      excerpt: (msg.content || "").replace(/\s+/g, " ").slice(0, 60) });
          break;
        }
      }
    }
  }
  return hits;
}

function refsFor(id) {
  return { live: liveRefs(id), archived: archiveRefs[id] || [] };
}

// Scroll a conversation bubble into view and flash it. renderChat stamps data-msg-id
// on every bubble, which is the anchor this relies on.
function jumpToMessage(tabId, msgId) {
  closeGallery();
  if (tabId && tabId !== state.activeTabId) switchTab(tabId);
  deps.renderChat();
  // Give the render a frame, then locate the bubble.
  setTimeout(() => {
    const node = document.querySelector(`[data-msg-id="${CSS.escape(String(msgId))}"]`);
    if (!node) return;
    node.scrollIntoView({ behavior: "smooth", block: "center" });
    node.classList.add("isJumpTarget");
    setTimeout(() => node.classList.remove("isJumpTarget"), 3400);
  }, 120);
}

// The archive half of the same move. An archive has no live bubble to scroll to —
// the message ids in it are runtime-only — so this lands on the conversation's
// read-only preview in the archive panel, which is as deep as the data allows.
function jumpToArchive(filename) {
  closeGallery();
  openArchivedChat(filename);
}

// ★N for a tile, or "" when the file has never been graded. Zero is a score like any
// other and prints as ★0 — the whole point of separating it from unrated is that you
// can SEE the difference at a glance.
const ratingLabel = (r) => (r == null ? "" : `★${r}`);

// Repaint a score wherever it is currently on screen — the grid tile, the filmstrip
// frame, or both — so everything agrees with the detail pane without re-fetching. The
// strip keeps its own cached page (`stripItems`), so that copy is updated too, or the
// next refreshStrip would paint the old score back.
function paintTileRating(id, rating) {
  const setBadge = (node) => {
    if (!node) return;
    node.textContent = ratingLabel(rating);
    node.hidden = rating == null;
  };

  const tile = document.querySelector(`.galleryTile[data-id="${CSS.escape(id)}"]`);
  if (tile) {
    setBadge(tile.querySelector(".galleryRateBadge"));
    const entry = items.find((e) => e.path === id);
    const meta = tile.querySelector(".galleryTileMeta");
    // Only when the entry is still on this page — rebuilding the line from a missing
    // entry would print "NaN" where the date should be.
    if (meta && entry) meta.textContent = metaLineFor({ ...entry, rating });
  }

  const cell = document.querySelector(`.galleryStripCell[data-id="${CSS.escape(id)}"]`);
  if (cell) setBadge(cell.querySelector(".galleryStripRate"));
  const stripEntry = stripItems.find((e) => e.path === id);
  if (stripEntry) { if (rating == null) delete stripEntry.rating; else stripEntry.rating = rating; }
}

// What the file IS, for a tile caption: pixel size, and for a clip its rate and running
// time. The byte size is already on that line, so it is not repeated here. Empty for an
// entry whose specs are still unknown — which is what backfillSpecs then goes and fixes.
function specsLabel(e) {
  const bits = [];
  if (e.width && e.height) bits.push(`${e.width}×${e.height}`);
  // A song has no pixel size — its duration is the spec that answers the same question.
  if (e.kind === "audio" && e.seconds) bits.push(`${e.seconds}s`);
  if (e.kind === "video") {
    if (e.fps) bits.push(`${e.fps}fps`);
    if (e.length) bits.push(e.fps ? `${(e.length / e.fps).toFixed(1)}s` : `${e.length}f`);
  }
  return bits.join(" · ");
}

function metaLineFor(entry) {
  // The canonical id, not the file that ran: it is short, lowercase, and the same string
  // across quantisations, so a list of tiles reads as a list of MODELS. The exact file
  // and its precision are still one click away in the detail pane.
  return [ratingLabel(entry.rating), fmtDate(entry.ts), specsLabel(entry), fmtSize(entry.bytes),
          entry.modelId || entry.model,
          entry.prompt || entry.desc || entry.originalName].filter(Boolean).join(" · ");
}

function tileFor(entry) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "galleryTile";
  btn.dataset.id = entry.path;

  // Drag a tile onto a folder chip to file it. When the dragged tile is part of the
  // current selection the whole selection rides along — that is what a selection is for.
  btn.draggable = true;
  btn.addEventListener("dragstart", (ev) => {
    try {
      const ids = selectedIds.has(entry.path) ? [...selectedIds] : [entry.path];
      ev.dataTransfer.setData(DRAG_IDS_TYPE, JSON.stringify(ids));
      // Keep the composer's drop path working too (main.js: text/uri-list → attach).
      const url = new URL(`/api/gallery/file/${entry.path.split("/").map(encodeURIComponent).join("/")}`, location.href).href;
      ev.dataTransfer.setData("text/uri-list", url);
      ev.dataTransfer.setData("text/plain", url);
      ev.dataTransfer.effectAllowed = "copyMove";
    } catch { /* browser said no */ }
  });

  const img = document.createElement("img");
  img.loading = "lazy";
  img.alt = entry.displayName || entry.prompt || entry.originalName || entry.kind;
  img.src = tileThumbUrl(entry.path);
  // No thumbnail and none makeable (a 3D file, or no ffmpeg for a video): say so
  // rather than showing a broken image.
  img.onerror = () => {
    img.remove();
    const ph = document.createElement("div");
    ph.className = "galleryMissing";
    ph.textContent = entry.kind === "mesh" ? "3D" : entry.kind === "audio" ? "🔊"
      : entry.kind === "video" ? "▶" : t("gal_noPreview");
    btn.prepend(ph);
  };
  btn.appendChild(img);
  // An encrypted chat's item (shown only while unlocked): a 🔐 in the top-left corner.
  if (entry.sealed) {
    const lock = document.createElement("span");
    lock.className = "gallerySealedBadge";
    lock.textContent = "🔐";
    lock.title = t("gal_sealedTip");
    btn.appendChild(lock);
  }
  if (entry.kind !== "image") {
    const badge = document.createElement("span");
    badge.className = "galleryBadge";
    // Duration comes from the ledger (length/fps), never from probing the file.
    badge.textContent = entry.kind === "video"
      ? (entry.length && entry.fps ? `▶ ${(entry.length / entry.fps).toFixed(1)}s` : "▶")
      : entry.kind === "mesh" ? "3D" : entry.kind === "audio" ? "🔊" : entry.kind;
    btn.appendChild(badge);
  }
  // Stitched here rather than generated: a cut looks like any other clip in the grid, and
  // "which of these did I already assemble" is a question the thumbnail cannot answer.
  // Bottom-RIGHT, so it never collides with the duration badge on the left.
  if (entry.modelId === "video-edit") {
    const cut = document.createElement("span");
    cut.className = "galleryBadge galleryCutBadge";
    cut.textContent = "✂️";
    cut.title = t("gal_cutBadge");
    btn.appendChild(cut);
  }
  // Same question, other direction: a still pulled out of a clip is pixel-for-pixel an
  // image and nothing in the picture says where it came from. Same corner — a frame is
  // never a cut, so the two can never both be here.
  if (entry.modelId === "video-frame") {
    const grab = document.createElement("span");
    grab.className = "galleryBadge galleryCutBadge";
    grab.textContent = "📷";
    grab.title = t("gal_frameBadge");
    btn.appendChild(grab);
  }
  // Built for every tile but only shown in list view (CSS). Switching views is then
  // one attribute on the grid — no re-render, no second tile builder.
  const text = document.createElement("span");
  text.className = "galleryTileText";
  // The display name when one is set, else the full ledger id, month folder and all —
  // the tooltip always keeps the on-disk path, since that is what the row is for.
  const name = document.createElement("span");
  name.className = "galleryTileName";
  name.textContent = entry.displayName || entry.path;
  name.title = entry.path;    // the row can be narrower than the path is long
  const meta = document.createElement("span");
  meta.className = "galleryTileMeta";
  meta.textContent = metaLineFor(entry);
  text.append(name, meta);
  btn.appendChild(text);

  // Multi-select checkbox (library.js's checkbox + Set pattern). A span, not an
  // <input>: the tile is a <button> and nested interactive elements are invalid. It
  // stops propagation so ticking never opens the detail pane.
  const check = document.createElement("span");
  check.className = "galleryTileCheck";
  check.setAttribute("role", "checkbox");
  check.setAttribute("aria-checked", selectedIds.has(entry.path) ? "true" : "false");
  check.textContent = selectedIds.has(entry.path) ? "✓" : "";
  if (selectedIds.has(entry.path)) btn.classList.add("isChecked");
  check.addEventListener("click", (ev) => {
    ev.stopPropagation();
    const on = !selectedIds.has(entry.path);
    if (on) selectedIds.add(entry.path); else selectedIds.delete(entry.path);
    check.textContent = on ? "✓" : "";
    check.setAttribute("aria-checked", on ? "true" : "false");
    btn.classList.toggle("isChecked", on);
    updateBulkBar();
  });
  btn.appendChild(check);

  // The score, shown on the picture itself in the grid views (the list row reads it off
  // the meta line above). Built unconditionally and hidden while unrated, so a click in
  // the detail pane can fill it in without rebuilding the tile.
  const rateBadge = document.createElement("span");
  rateBadge.className = "galleryRateBadge";
  rateBadge.textContent = ratingLabel(entry.rating);
  rateBadge.hidden = entry.rating == null;
  btn.appendChild(rateBadge);

  // Same two highlights the filmstrip uses, for the same reason — a drop onto the
  // overlay has to answer "what did that do?" wherever the user was looking.
  if (flashIds.has(entry.path)) btn.classList.add("isNew");
  else if (dupIds.has(entry.path)) btn.classList.add("isDupe");

  btn.addEventListener("click", () => selectItem(entry.path));
  return btn;
}

// Two tile sizes plus a list. Remembered across sessions — a view preference the
// user has to set again every time is not a preference.
const VIEW_KEY = "heykoko-gallery-view";
const VIEWS = ["md", "sm", "list"];
let galleryView = savedView();

// Which rendition a tile should be showing. The list row's picture is 64x44 CSS — 128x88
// on a 2x display — where a 360px thumbnail is several times more than anything reaches
// the screen. The two grid views are the opposite case and must keep the full one: a
// 150px tile is 300x300 device px, which the 360px thumbnail only just covers (and for
// wide pictures does not: 360x203 gets stretched to fill a square tile as it is).
const tileThumbUrl = (id) => galleryThumbUrl(id, galleryView === "list" ? "strip" : "");

function applyView(v) {
  const view = VIEWS.includes(v) ? v : "md";
  galleryView = view;
  const grid = el("galleryGrid");
  if (grid) grid.dataset.view = view;
  // Switching views is still one attribute and no re-render — the pictures are the only
  // thing that has to follow, and swapping a src the browser already has is free.
  for (const img of grid ? grid.querySelectorAll(".galleryTile img") : []) {
    const id = img.closest(".galleryTile")?.dataset.id;
    if (!id) continue;
    const want = tileThumbUrl(id);
    if (img.getAttribute("src") !== want) img.setAttribute("src", want);
  }
  try { localStorage.setItem(VIEW_KEY, view); } catch { /* private mode */ }
  return view;
}

// Normalised here, not just in applyView: a stored view that no longer exists (the
// old "lg") must not be written into the dropdown, or it lands on a blank option.
function savedView() {
  let v;
  try { v = localStorage.getItem(VIEW_KEY); } catch { /* private mode */ }
  return VIEWS.includes(v) ? v : "md";
}

// ---------------------------------------------------------------------------
// Virtual folders. A chip is three things at once: a filter (click), a drop target
// (drag tiles onto it), and — when active — the place its ✎/🗑 live. Folders are
// ledger metadata; nothing on disk moves, so references never break.
// ---------------------------------------------------------------------------

async function moveIds(ids, fid) {
  if (!ids.length) return;
  try {
    const r = await fetch("/api/gallery/move", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids, folder: fid }),
    }).then((x) => x.json());
    if (!r || r.error) throw new Error((r && r.error) || "move failed");
  } catch (e) { console.warn("[gallery] move failed:", e.message); }
  selectedIds.clear();
  updateBulkBar();
  await refresh();
}

// Accept tile drags on a chip. Same hard-won rule as wireDropZone: preventDefault on
// BOTH dragenter and dragover, or a real OS drag never delivers the drop (and a
// synthetic test event does — see the comment there).
function wireChipDrop(chip, fid) {
  const wants = (ev) => ev.dataTransfer?.types.includes(DRAG_IDS_TYPE);
  chip.addEventListener("dragover", (ev) => {
    if (!wants(ev)) return;
    ev.preventDefault();
    ev.dataTransfer.dropEffect = "move";
  });
  chip.addEventListener("dragenter", (ev) => {
    if (!wants(ev)) return;
    ev.preventDefault();
    chip.classList.add("isDropTarget");
  });
  chip.addEventListener("dragleave", () => chip.classList.remove("isDropTarget"));
  chip.addEventListener("drop", (ev) => {
    if (!wants(ev)) return;
    ev.preventDefault();
    ev.stopPropagation();   // keep it away from the overlay's file-drop zone
    chip.classList.remove("isDropTarget");
    let ids = [];
    try { ids = JSON.parse(ev.dataTransfer.getData(DRAG_IDS_TYPE)) || []; } catch { /* not ours */ }
    moveIds(ids, fid);
  });
}

// Rebuilt on every refresh — a handful of chips, and the active state lives here.
function renderFolderChips() {
  const row = el("galleryFolders");
  if (!row) return;
  row.innerHTML = "";

  const chip = (label, key, fid, title) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "galleryFolderChip";
    b.textContent = label;
    if (title) b.title = title;
    b.classList.toggle("isActive", activeFolder === key);
    b.addEventListener("click", () => {
      activeFolder = activeFolder === key ? null : key;
      refresh();
    });
    // "All" is not a place, so it takes no drops; root and real folders do.
    if (key !== null) wireChipDrop(b, fid);
    row.appendChild(b);
    return b;
  };

  chip(t("gal_folderAll"), null);
  chip(`📂 ${t("gal_folderRoot")}`, "root", null, t("gal_folderRootHint"));
  for (const f of folderList) {
    const b = chip(`📁 ${f.name} (${f.n})`, f.fid, f.fid);
    if (activeFolder !== f.fid) continue;
    // Rename / delete only on the active chip — the row stays calm otherwise.
    const edit = document.createElement("button");
    edit.type = "button";
    edit.className = "galleryFolderChip galleryFolderTool";
    edit.textContent = "✎";
    edit.title = t("gal_folderRename");
    edit.addEventListener("click", async () => {
      const name = prompt(t("gal_folderNamePrompt"), f.name);
      if (name == null || !name.trim() || name.trim() === f.name) return;
      await fetch("/api/gallery/folder-rename", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fid: f.fid, name: name.trim() }) });
      refresh();
    });
    const del = document.createElement("button");
    del.type = "button";
    del.className = "galleryFolderChip galleryFolderTool";
    del.textContent = "🗑";
    del.title = t("gal_folderDelete");
    del.addEventListener("click", async () => {
      if (!confirm(t("gal_folderDeleteConfirm", { name: f.name }))) return;
      await fetch("/api/gallery/folder-delete", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fid: f.fid }) });
      activeFolder = null;
      refresh();
    });
    b.after(edit, del);
  }

  const add = document.createElement("button");
  add.type = "button";
  add.className = "galleryFolderChip galleryFolderAdd";
  add.textContent = "＋";
  add.title = t("gal_folderNew");
  add.addEventListener("click", async () => {
    const name = prompt(t("gal_folderNamePrompt"));
    if (name == null || !name.trim()) return;
    // Deliberately NOT auto-activated: a fresh folder is empty, and jumping into it
    // would blank the grid — hiding the very tiles the user wants to drag into it.
    await fetch("/api/gallery/folder", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: name.trim() }) }).catch(() => null);
    refresh();
  });
  row.appendChild(add);
  paintDeleteChip();
}

// 🗑 for the ticked media, at the end of the folder row. It appears ONLY while something
// is ticked: a delete sitting among the folder chips with nothing selected would read as
// "delete this folder", which is the ✎/🗑 pair on the active chip and an entirely
// different thing. The count in the label says what it is aimed at.
function paintDeleteChip() {
  const row = el("galleryFolders");
  if (!row) return;
  row.querySelector(".galleryDeleteSel")?.remove();
  if (!selectedIds.size) return;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "galleryFolderChip galleryDeleteSel";
  btn.textContent = `🗑 ${t("gal_deleteSel", { n: selectedIds.size })}`;
  btn.title = t("gal_deleteSelHint");
  btn.addEventListener("click", deleteSelected);
  row.appendChild(btn);
}

// Deleting several at once. The prompt has to carry what the user cannot see from the
// ticks alone: how much disk it frees, and how many of the files are still referenced by
// a conversation — those bubbles turn into placeholders and no undo brings them back.
async function deleteSelected() {
  const ids = [...selectedIds];
  if (!ids.length) return;
  let bytes = 0, used = 0;
  for (const id of ids) {
    bytes += items.find((e) => e.path === id)?.bytes || 0;
    const r = refsFor(id);
    if (r.live.length + r.archived.length) used++;
  }
  const question = t("gal_confirmDeleteMany", { n: ids.length, size: fmtSize(bytes) })
    + (used ? `\n\n${t("gal_confirmDeleteManyUsed", { n: used })}` : "");
  if (!confirm(question)) return;
  await fetch("/api/gallery/delete", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ids }) });
  selectedIds.clear();
  if (selected && ids.includes(selected.path)) selected = null;
  await refresh();
  await refreshStrip();
}

// Repaint every tile's tick from selectedIds. The clear button could get away with only
// REMOVING marks; inverting has to add them too, and doing it in place beats a refresh()
// round trip that would also lose the grid's scroll position.
function paintTicks() {
  for (const tile of document.querySelectorAll(".galleryTile")) {
    const on = selectedIds.has(tile.dataset.id);
    tile.classList.toggle("isChecked", on);
    const c = tile.querySelector(".galleryTileCheck");
    if (c) { c.textContent = on ? "✓" : ""; c.setAttribute("aria-checked", on ? "true" : "false"); }
  }
}

// The bulk bar under the chips: visible only while something is ticked.
function updateBulkBar() {
  const bar = el("galleryBulkBar");
  // The delete chip lives in the folder row, which is not rebuilt when a tick changes —
  // so it is repainted from here, where every tick already lands.
  paintDeleteChip();
  if (!bar) return;
  bar.hidden = selectedIds.size === 0;
  if (bar.hidden) { bar.innerHTML = ""; return; }
  bar.innerHTML = "";

  const count = document.createElement("span");
  count.className = "hint";
  count.textContent = t("gal_selectedN", { n: selectedIds.size });

  const move = document.createElement("select");
  move.className = "libraryRatingFilter";
  const opt = (v, label) => {
    const o = document.createElement("option");
    o.value = v; o.textContent = label;
    move.appendChild(o);
  };
  opt("", t("gal_moveTo"));
  opt("root", `📂 ${t("gal_folderRoot")}`);
  for (const f of folderList) opt(f.fid, `📁 ${f.name}`);
  move.addEventListener("change", () => {
    if (!move.value) return;
    moveIds([...selectedIds], move.value === "root" ? null : move.value);
  });

  // No ✂️ here: the header carries it now, where it is reachable before anything is
  // ticked. Two buttons for one action, one of them only visible mid-selection, was one
  // too many.
  const clear = document.createElement("button");
  clear.type = "button";
  clear.className = "secondary";
  clear.textContent = t("gal_clearSel");
  clear.addEventListener("click", () => {
    selectedIds.clear();
    paintTicks();
    updateBulkBar();
  });

  // "Everything except these" — the shape of a lot of real jobs (keep the four good
  // takes, bin the rest). Scoped to what the grid is SHOWING: inverting against files
  // that are not on screen would hand 🗑 a set the user never saw. That also means a
  // selection reaching past this page (🧹 can make one) is narrowed to this page by an
  // invert, which is the only reading of "invert" that the screen can back up.
  const invert = document.createElement("button");
  invert.type = "button";
  invert.className = "secondary";
  invert.textContent = t("gal_invertSel");
  invert.title = t("gal_invertSelHint");
  invert.addEventListener("click", () => {
    const flipped = items.filter((e) => !selectedIds.has(e.path)).map((e) => e.path);
    selectedIds.clear();
    for (const id of flipped) selectedIds.add(id);
    paintTicks();
    updateBulkBar();
  });

  // Hiding is usually a verdict on a batch of takes, so it belongs beside Move: tick the
  // duds, hide them all. One request for the lot (handleHide takes a list) rather than N
  // racing each other into the ledger.
  //
  // Unhide when the selection is ALREADY entirely hidden — reachable through the "Hidden
  // only" facet, where a button saying "Hide" would be nonsense. The label is computed
  // from the selection rather than fixed: updateBulkBar runs on every tick, so it always
  // describes what the click will actually do. A file the grid is not showing counts as
  // not-hidden, so a mixed or off-page selection hides rather than silently unhiding.
  const ids = [...selectedIds];
  const allHidden = ids.length > 0 && ids.every((id) => items.find((x) => x.path === id)?.hidden);
  const hide = document.createElement("button");
  hide.type = "button";
  hide.className = "secondary";
  hide.textContent = allHidden ? t("gal_unhideSel") : t("gal_hideSel");
  hide.title = allHidden ? t("gal_unhideSelHint") : t("gal_hideSelHint");
  hide.classList.toggle("isHidden", allHidden);
  hide.addEventListener("click", async () => {
    if (!ids.length) return;
    try {
      await fetch("/api/gallery/hide", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids, hidden: !allHidden }) });
    } catch { return; }
    selectedIds.clear();
    await refresh();
    await refreshStrip();
  });

  // 🔐 for the plain files among the ticked ones. Not shown when every one of them is
  // already sealed — there is nothing for it to do.
  const plainIds = ids.filter((id) => !id.startsWith("sealed/"));
  const seal = document.createElement("button");
  seal.type = "button";
  seal.className = "secondary";
  seal.textContent = t("gal_seal");
  seal.title = t("gal_sealSelHint");
  seal.hidden = !plainIds.length;
  seal.addEventListener("click", () => sealItems(plainIds));

  bar.append(count, move, hide, seal, clear, invert);
}

// ---------------------------------------------------------------------------
// The filmstrip: the last few artifacts, kept beside the conversation.
// ---------------------------------------------------------------------------

const STRIP_KEY = "heykoko-gallery-strip";
// A page, not a ceiling: scrolling to the end of the row asks for the next one. The
// upper bound exists because every loaded frame is a decoded bitmap held in memory, and
// a strip nobody scrolls back through should not grow without limit.
const STRIP_PAGE = 40;
const STRIP_MAX = 480;
let stripItems = [];            // what is on the row now, oldest page last
let stripCursor = null;         // {ts, path} of the last SERVER item, for the next page
let stripHasMore = false;
let stripKey = "";              // the filter the loaded pages belong to; a change resets paging
let stripLoading = false;
let flashIds = new Set();     // ids to highlight on the next strip render
let stripSealedHidden = 0;     // encrypted files the strip's query kept back (they start hidden)
// Dropping a file that is already filed adds nothing, so "nothing happened" is exactly
// what the screen would otherwise show. These ids get their own highlight — the answer
// to "did that work?" is the file itself, pointed at.
let dupIds = new Set();
// Entries for ids that must be shown whether or not the current page or the current
// filter would have included them: a duplicate deep in the ledger, or a render that
// landed while the gallery is filtered to something else.
const pinEntries = new Map();
let pinnedCount = 0;            // how many the last render had to prepend
// ONE timer, started by the event that lit something up — never by a render. Renders
// come from everywhere (a finished job, opening the overlay, a rating), and letting each
// one queue its own countdown had two faces of the same bug: the oldest timer went off
// moments after a fresh drop and stole its highlight, while a busy strip kept pushing the
// deadline back so a ring could sit there indefinitely.
let highlightTimer = null;
const HIGHLIGHT_MS = 4000;
function armHighlightClear() {
  clearTimeout(highlightTimer);
  highlightTimer = setTimeout(clearDropHighlights, HIGHLIGHT_MS);
}

const stripOpen = () => { try { return localStorage.getItem(STRIP_KEY) !== "0"; } catch { return true; } };

function setStripOpen(open) {
  const strip = el("galleryStrip");
  if (strip) strip.classList.toggle("isCollapsed", !open);
  // The switch is outside the strip (in the composer), so it has to carry the state.
  el("galleryStripToggle")?.classList.toggle("isOn", !!open);
  el("galleryStripToggle")?.setAttribute("aria-pressed", open ? "true" : "false");
  try { localStorage.setItem(STRIP_KEY, open ? "1" : "0"); } catch { /* private mode */ }
  if (open) refreshStrip();
}

// Filmstrip tooltip. A hovering user is asking "what IS this frame" — the specs answer
// that in a glance, the prompt does not (and a full video prompt fills the screen, which
// is why it comes last and clipped). Format is the extension, not the MIME type: it is
// what the file is actually called. A clip's duration is derived (frames ÷ fps) because
// that is the number in the head, while frames+fps is what the ledger records.
const TOOLTIP_PROMPT_MAX = 140;

function specLine(e) {
  const bits = [];
  const ext = (e.path.split(".").pop() || "").toUpperCase();
  if (e.width && e.height) bits.push(`${e.width}×${e.height}`);
  if (e.kind === "audio" && e.seconds) bits.push(`${e.seconds}s`);
  if (ext) bits.push(ext);
  if (e.kind === "video") {
    if (e.fps) bits.push(`${e.fps}fps`);
    // length is frames; show seconds too, since that is how the clip is discussed.
    if (e.length) bits.push(e.fps ? `${e.length}f · ${(e.length / e.fps).toFixed(1)}s` : `${e.length}f`);
  }
  if (e.bytes) bits.push(fmtSize(e.bytes));
  return bits.join(" · ");
}

function tooltipFor(entry) {
  // Filename first: it is this frame's identity, and it is the SAME name the chat calls
  // the picture by (imageNames → the manifest the model reads), so a tooltip is how you
  // match "image 2" in a draft prompt to the thumbnail in front of you. The month folder
  // is dropped — it is the same for everything on screen. A display name leads when set,
  // with the real filename kept right behind it.
  const base = entry.path.split("/").pop();
  const lines = [entry.displayName ? `${entry.displayName} · ${base}` : base, specLine(entry)];
  const model = entry.modelId || entry.model;
  if (model) lines.push(model);
  // The upload's own filename is already inside the gallery name, so only a prompt or a
  // description earns the last line.
  const text = entry.prompt || entry.desc || "";
  if (text) {
    const clipped = text.length > TOOLTIP_PROMPT_MAX
      ? `${text.slice(0, TOOLTIP_PROMPT_MAX).trimEnd()}…` : text;
    lines.push(clipped);
  }
  return lines.filter(Boolean).join("\n") || entry.path;
}

// Exposed for the test suite: the formatter is pure, so it can be checked against
// synthetic ledger entries instead of starting a render to produce a real one.
export const __tooltipFor = tooltipFor;

function stripTile(entry) {
  const url = `/api/gallery/file/${entry.path.split("/").map(encodeURIComponent).join("/")}`;
  const cell = document.createElement("div");
  cell.className = "galleryStripCell";
  cell.dataset.id = entry.path;

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "galleryStripThumb";
  btn.title = `${t("gal_useAsRef")}\n${tooltipFor(entry)}`;
  const img = document.createElement("img");
  img.loading = "lazy";
  // alt is read aloud and shown when the thumbnail fails — the subject, not the specs.
  img.alt = entry.displayName || entry.prompt || entry.originalName || entry.kind;
  // The strip rendition: ~10KB and ~90KB of decoded bitmap per frame instead of ~50KB
  // and ~390KB. That ratio is what lets the row page on and on without the tab growing
  // heavier every time the user scrolls back through it.
  img.src = galleryThumbUrl(entry.path, "strip");
  img.onerror = () => { img.remove(); btn.textContent = entry.kind === "video" ? "▶" : entry.kind === "audio" ? "🔊" : "3D"; };
  btn.appendChild(img);
  // Clicking a frame ATTACHES it to the next message. The strip sits under the composer
  // and the overwhelmingly common thing to want from a picture there is to use it, so
  // that is what the big target does; opening the gallery moved to the 🔍 corner button.
  btn.addEventListener("click", () => {
    deps.attachMedia(url, entry.path.split("/").pop());
    // The confirmation has to land on the FRAME now — the corner button that used to
    // flash ✓ is a 🔍 that does something else entirely.
    cell.classList.add("isAttached");
    setTimeout(() => cell.classList.remove("isAttached"), 1200);
  });

  // The composer already accepts a dropped image URL (main.js: text/uri-list →
  // imageUrlToFile → selectFile), so dragging a frame there needs no new plumbing —
  // only the right payload.
  cell.draggable = true;
  cell.addEventListener("dragstart", (ev) => {
    try {
      ev.dataTransfer.setData("text/uri-list", new URL(url, location.href).href);
      ev.dataTransfer.setData("text/plain", new URL(url, location.href).href);
      ev.dataTransfer.effectAllowed = "copy";
    } catch { /* browser said no */ }
  });

  // The corner button is now the way INTO the gallery, on this item. `reveal`: the grid
  // opens wherever it opens, so the tile has to come find the eye rather than the other
  // way round.
  const peek = document.createElement("button");
  peek.type = "button";
  peek.className = "galleryStripAdd";
  peek.textContent = "🔍";
  peek.title = t("gal_stripPeek");
  peek.addEventListener("click", (ev) => {
    ev.stopPropagation();
    openGallery().then(() => selectItem(entry.path, { reveal: true }));
  });

  cell.append(btn, peek);
  if (entry.kind !== "image") {
    const badge = document.createElement("span");
    badge.className = "galleryBadge";
    badge.textContent = entry.kind === "video" ? "▶" : entry.kind === "audio" ? "🔊" : "3D";
    // A cut is marked here too, INSIDE the kind pill and right after ▶ — a 84px frame has
    // no room for a second floating badge, and riding in the same pill means the mark can
    // never drift away from the play mark it belongs beside.
    if (entry.modelId === "video-edit") {
      const cut = document.createElement("span");
      cut.className = "galleryStripCutMark";
      cut.textContent = "✂️";
      badge.appendChild(cut);
      badge.title = t("gal_cutBadge");
    }
    btn.appendChild(badge);
  }
  // The score, opposite corner from the kind badge. Inside the thumb, so it rides the
  // hover zoom with the picture instead of sitting still while the frame grows.
  // Built for every frame and hidden while unrated, so rating one from the detail pane
  // fills it in without rebuilding the strip.
  const rateBadge = document.createElement("span");
  rateBadge.className = "galleryStripRate";
  rateBadge.textContent = ratingLabel(entry.rating);
  rateBadge.hidden = entry.rating == null;
  btn.appendChild(rateBadge);
  cell.dataset.sig = stripSig(entry);
  paintStripHighlight(cell);
  return cell;
}

// Everything a frame draws that can change without the file changing. The diff rebuilds
// a cell only when this moves, so a refresh normally touches no DOM at all — which is
// what keeps the row's scroll position (and its decoded bitmaps) through a refresh.
function stripSig(e) {
  return [e.rating ?? "", e.displayName || "", e.width || "", e.height || "", e.fps || "",
          e.length || "", e.bytes || "", e.modelId || "", (e.prompt || e.desc || "").length].join("|");
}

// Drop two copies of the same picture in one go and the second one dedups against the
// first: that file is new, not a duplicate of something you already had. New wins.
function paintStripHighlight(cell) {
  const id = cell.dataset.id;
  cell.classList.toggle("isNew", flashIds.has(id));
  cell.classList.toggle("isDupe", !flashIds.has(id) && dupIds.has(id));
}

// One timer takes the highlights off both views, because one drop can light up both.
function clearDropHighlights() {
  clearTimeout(highlightTimer);
  highlightTimer = null;
  flashIds.clear();
  dupIds.clear();
  pinEntries.clear();
  document.querySelectorAll(".galleryTile.isNew, .galleryTile.isDupe, .galleryStripCell.isNew, .galleryStripCell.isDupe")
    .forEach((n) => n.classList.remove("isNew", "isDupe"));
  // A pinned frame sits out of date order (or outside the filter entirely), so it cannot
  // just quietly lose its ring and stay — once it has been seen, put the strip back the
  // way the gallery's filter has it.
  if (pinnedCount) { pinnedCount = 0; refreshStrip(); }
}

// Ids that have to appear whatever the page and the filter say: a duplicate matched deep
// in the ledger, or a render that landed while the gallery is filtered to something else
// ("where did my picture go?" is not an acceptable answer to finishing a render). Their
// entries come free with a dedup upload; anything else is fetched by id.
async function pinsToShow() {
  const wanted = [...new Set([...flashIds, ...dupIds])];
  if (!wanted.length) return [];
  const have = new Set(stripItems.map((e) => e.path));
  const missing = wanted.filter((id) => !have.has(id));
  await Promise.all(missing.filter((id) => !pinEntries.has(id)).map(async (id) => {
    try {
      const r = await fetch(`/api/gallery/entry?id=${encodeURIComponent(id)}`);
      const e = r.ok ? await r.json() : null;
      if (e && e.path) pinEntries.set(id, e);
    } catch { /* it will simply not be pinned */ }
  }));
  // Except an encrypted file that is hidden (they start that way): a render in an
  // encrypted chat already shows in its bubble, and popping it onto the strip would undo
  // the very point of hiding it. Shown only when the filter itself lets hidden files in.
  const showHidden = !!currentFilter().hidden;
  return missing.map((id) => pinEntries.get(id))
    .filter((e) => e && (showHidden || !(e.sealed && e.hidden)))
    .sort((a, b) => b.ts - a.ts);
}

// Re-read the strip. Keeps whatever depth the user has already scrolled to, so a finished
// render does not throw them back to the first page.
async function refreshStrip() {
  const row = el("galleryStripRow");
  if (!row || !stripOpen()) return;
  const f = currentFilter();
  const sameFilter = filterKey(f) === stripKey;
  const depth = sameFilter ? Math.min(Math.max(stripItems.length, STRIP_PAGE), STRIP_MAX) : STRIP_PAGE;
  await loadStripPage(f, { reset: true, limit: depth });
  // A new filter is a new question — start it at the beginning. Leaving the old offset
  // in place also means the browser clamps it to the end of the shorter list, which the
  // scroll handler reads as "they want more" and pages in the rest immediately.
  if (!sameFilter) row.scrollLeft = 0;
  await paintStrip();
}

// One page of the gallery's current filter. `reset` starts over at the newest; otherwise
// it continues from the cursor, which is the last SERVER item — not the last displayed
// one, since the source facet is filtered here and would otherwise skip ahead.
async function loadStripPage(f, { reset, limit = STRIP_PAGE } = {}) {
  if (stripLoading) return;
  stripLoading = true;
  try {
    const params = filterParams(f, { limit: String(limit) });
    if (!reset && stripCursor) {
      params.set("before", String(stripCursor.ts));
      params.set("beforePath", stripCursor.path);
    }
    let r;
    try { r = await fetch(`/api/gallery/list?${params}`).then((x) => x.json()); }
    catch { return; }
    const raw = r.items || [];
    const last = raw[raw.length - 1];
    if (reset) { stripCursor = null; stripSealedHidden = r.sealedHidden || 0; }
    if (last) stripCursor = { ts: last.ts, path: last.path };
    const page = applySourceFilter(raw, f.source);
    stripItems = reset ? page : [...stripItems, ...page];
    stripKey = filterKey(f);
    stripHasMore = !!r.hasMore && stripItems.length < STRIP_MAX;
  } finally { stripLoading = false; }
}

// Keyed diff, not innerHTML = "". A rebuild would reset the row's scroll position on
// every unrelated refresh — unbearable once the strip is something you scroll back
// through — and would re-decode every visible thumbnail while it was at it.
async function paintStrip() {
  const row = el("galleryStripRow");
  if (!row) return;
  const f = currentFilter();
  const pins = await pinsToShow();
  pinnedCount = pins.length;
  const shown = pins.length ? [...pins, ...stripItems] : stripItems;

  const existing = new Map();
  for (const node of [...row.children]) {
    if (node.dataset && node.dataset.id) existing.set(node.dataset.id, node);
    else node.remove();      // the empty-state paragraph
  }
  let at = row.firstChild;
  for (const e of shown) {
    let cell = existing.get(e.path);
    if (cell && cell.dataset.sig !== stripSig(e)) {
      const fresh = stripTile(e);
      // The insertion point itself may be the cell being replaced: it must follow, or the
      // next insertBefore aims at a node that has just left the row.
      if (at === cell) at = fresh;
      cell.replaceWith(fresh);
      cell = fresh;
    }
    else if (!cell) cell = stripTile(e);
    else paintStripHighlight(cell);
    existing.delete(e.path);
    if (at === cell) at = cell.nextSibling;
    else row.insertBefore(cell, at);
  }
  for (const gone of existing.values()) gone.remove();

  renderStripFilterChip(f);

  if (!shown.length) {
    const empty = document.createElement("p");
    empty.className = "galleryStripEmpty";
    // "Nothing matches the filter", "this folder is empty" and "nothing exists yet" are
    // three different things to be told — the same distinction the grid makes. A blank
    // bar, which is what this used to be, reads as broken in all three.
    const onlyFolder = f.folder && !(f.q || f.type || f.source || f.model || f.rating);
    empty.textContent = onlyFolder ? t("gal_folderEmpty")
      : filterIsOn(f) ? t("gal_noneMatch")
      : stripSealedHidden ? t("gal_emptySealedHidden", { n: stripSealedHidden })
      : t("gal_stripEmpty");
    row.appendChild(empty);
    return;
  }

  if (flashIds.size || dupIds.size) {
    const first = row.querySelector(".galleryStripCell.isNew, .galleryStripCell.isDupe");
    // Scroll the row itself, NOT element.scrollIntoView(): that walks up and scrolls
    // every scrollable ancestor, and .chatArea is overflow:hidden — it accepts a
    // programmatic scroll, shifts the whole panel sideways, and has no scrollbar to
    // put it back. Only a reload undoes it.
    if (first) row.scrollTo({ left: Math.max(0, first.offsetLeft - row.offsetLeft - 8), behavior: "smooth" });
  }
  // A page that does not fill the row leaves nothing to scroll, and scrolling is what
  // asks for the next one — so ask here instead. Happens whenever the source facet
  // (filtered in the browser) throws most of a page away.
  if (stripHasMore && row.scrollWidth <= row.clientWidth + 4) void loadMoreStrip();
}

async function loadMoreStrip() {
  if (stripLoading || !stripHasMore) return;
  await loadStripPage(currentFilter(), { reset: false });
  await paintStrip();
}

// Infinite scroll: ask for the next page two screens before the end, so the frames are
// there by the time the user reaches them.
function onStripScroll() {
  const row = el("galleryStripRow");
  if (!row || !stripHasMore || stripLoading) return;
  if (row.scrollLeft + row.clientWidth < row.scrollWidth - row.clientWidth * 2) return;
  void loadMoreStrip();
}

// The strip shows the gallery's filter, which is defined in a panel that is usually shut
// — so the strip has to say when it is showing a subset. Without this a filtered strip is
// indistinguishable from lost media.
function renderStripFilterChip(f) {
  const strip = el("galleryStrip");
  if (!strip) return;
  const old = strip.querySelector(".galleryStripFilter");
  if (!filterIsOn(f)) { old?.remove(); return; }

  // Read the labels off the controls themselves, so each facet is described in whatever
  // language the gallery is already using.
  const pick = (id) => { const s = el(id); return s && s.value ? s.selectedOptions[0]?.textContent.trim() : ""; };
  const folderName = f.folder === "root" ? t("gal_folderRoot")
    : folderList.find((x) => x.fid === f.folder)?.name || "";
  const bits = [f.q ? `“${f.q}”` : "", pick("galleryTypeFilter"), pick("galleryRatingFilter"),
                pick("galleryHiddenFilter"),
                pick("gallerySourceFilter"), f.model, folderName].filter(Boolean);
  const label = `🔎 ${bits.join(" · ")}`;
  if (old && old.dataset.label === label) return;
  old?.remove();

  const chip = document.createElement("button");
  chip.type = "button";
  chip.className = "galleryStripFilter";
  chip.dataset.label = label;
  chip.textContent = `${label} ✕`;
  chip.title = t("gal_stripFilterHint");
  chip.addEventListener("click", () => {
    for (const id of ["gallerySearch", "galleryTypeFilter", "gallerySourceFilter",
                      "galleryModelFilter", "galleryRatingFilter", "galleryHiddenFilter"]) {
      const node = el(id);
      if (node) node.value = "";
    }
    activeFolder = null;
    refresh();
  });
  strip.insertBefore(chip, strip.firstChild);
}

// ---------------------------------------------------------------------------
// Dropping files in. Bytes go up raw (POST /api/gallery/upload) rather than as
// base64 in JSON: a dropped clip can be hundreds of megabytes.
// ---------------------------------------------------------------------------

const isMediaFile = (f) => /^(image|video|audio)\//i.test(f.type || "") || /\.(glb|gltf)$/i.test(f.name || "");

// A transient pill over the filmstrip — the strip's answer to the overlay's footer.
// Anchored to the strip rather than dropped into the row, which scrolls sideways and
// would carry the message off screen.
function stripNote(text) {
  const strip = el("galleryStrip");
  if (!strip || !text) return;
  strip.querySelector(".galleryStripNote")?.remove();
  const pill = document.createElement("div");
  pill.className = "galleryStripNote";
  pill.textContent = text;
  strip.appendChild(pill);
  setTimeout(() => pill.remove(), 5000);
}

// Say something in the totals line and put it back afterwards. The gallery's way of
// answering an action — a modal would be worse than most of these questions deserve (and
// an alert() in a headless run freezes the page outright).
function flashStats(line, ms = 5000) {
  const note = el("galleryStats");
  if (!note || !line) return;
  const was = note.textContent;
  note.textContent = line;
  setTimeout(() => { if (note.textContent === line) note.textContent = was; }, ms);
}

// `sealed`: the files were dropped on the 🔐 half — they are filed encrypted (the same
// header an attachment in an encrypted chat carries). That needs the vault unlocked, so
// the file shows up and duplicates are recognised.
async function uploadFiles(files, { sealed = false } = {}) {
  const all = [...files];
  if (!all.length) return;
  if (sealed && !(await ensureUnlocked())) return;
  // Drop a folder's worth of stuff and some of it will not be media. Those are
  // counted and reported, not turned into a modal — a stray .txt is not an error
  // worth blocking the drop for.
  const list = all.filter(isMediaFile);
  const plainTwins = new Set();
  // Each drop answers for itself. Carrying the last one's marks forward would show a file
  // dropped twice in quick succession as still-new instead of "you already have this" —
  // the highlight has to describe THIS drop.
  clearDropHighlights();
  let added = 0, deduped = 0;
  const failed = [];
  for (const f of list) {
    try {
      const r = await fetch("/api/gallery/upload", {
        method: "POST",
        headers: { "Content-Type": f.type || "application/octet-stream",
                   "X-Gallery-Name": encodeURIComponent(f.name || ""),
                   ...(sealed ? { "X-Gallery-Sealed": "1" } : {}) },
        body: f,
      });
      const j = await r.json().catch(() => null);
      if (j?.plainTwin) plainTwins.add(j.plainTwin);
      if (r.ok && j && j.id) {
        if (j.deduped) {
          deduped++;
          // Keep the ledger entry: the match may be older than anything on screen, and
          // the strip has no other way to fetch a single arbitrary id.
          dupIds.add(j.id);
          if (j.entry) pinEntries.set(j.id, j.entry);
        } else { added++; flashIds.add(j.id); }
      }
      else failed.push(`${f.name}: ${(j && j.error) || r.status}`);
    } catch (e) { failed.push(`${f.name}: ${e.message}`); }
  }
  if (added || deduped) armHighlightClear();
  await refresh();     // …which refreshes the strip too

  const skipped = all.length - list.length;
  const parts = [];
  // "added 0" only when it is the whole story — otherwise the count that matters leads.
  if (added || !(deduped || skipped || failed.length)) parts.push(t(sealed && added ? "gal_dropAddedSealed" : "gal_dropAdded", { n: added }));
  if (deduped) parts.push(t("gal_dropDuplicate", { n: deduped }));
  if (skipped) parts.push(t("gal_dropSkipped", { n: skipped }));
  if (failed.length) parts.push(t("gal_dropFailed", { n: failed.length }));
  const line = parts.join(" · ");

  flashStats(line);
  // That footer lives inside the overlay. A drop onto the filmstrip with the overlay
  // shut would report into a box nobody can see, so the strip gets the same line.
  if (!el("galleryOverlay")?.classList.contains("isOpen")) stripNote(line);
  if (failed.length) console.warn("[gallery] upload failed:\n" + failed.join("\n"));
  // Encrypting a file while the same bytes stay filed in the clear protects nothing:
  // offer to encrypt that copy too. It folds into the encrypted one just dropped.
  if (plainTwins.size) await sealItems([...plainTwins], { intro: t("gal_dropPlainTwin", { n: plainTwins.size }) });
}

// Both the gallery overlay and the filmstrip take drops. Wired with one function so
// the two cannot drift apart.
//
// Once encryption is set up the zone splits in two: the left half files plainly, the
// right half (🔐) files encrypted. A choice made at the drop, rather than a switch
// somewhere that is easy to forget is on — or off.
const sealZoneOn = () => !!vaultState.configured;
const onSealedHalf = (node, ev) => {
  const r = node.getBoundingClientRect();
  return sealZoneOn() && ev.clientX > r.left + r.width / 2;
};

function wireDropZone(node) {
  if (!node) return;
  let depth = 0;   // dragenter/leave fire for every child; count instead of guessing
  node.addEventListener("dragover", (ev) => {
    if (!ev.dataTransfer?.types.includes("Files")) return;
    ev.preventDefault();
    ev.dataTransfer.dropEffect = "copy";
    node.classList.toggle("isDropSealed", onSealedHalf(node, ev));
  });
  node.addEventListener("dragenter", (ev) => {
    if (!ev.dataTransfer?.types.includes("Files")) return;
    // preventDefault here as well as on dragover: a dragenter that is not cancelled
    // leaves this element a non-target, and a real OS drag then never delivers a
    // dragover or drop at all. (A synthetic DragEvent does, which is exactly how
    // this shipped broken while its test passed.)
    ev.preventDefault();
    depth++;
    // Read at drag time so a language switch needs no re-wiring; CSS shows it
    // through content: attr(data-drophint).
    const split = sealZoneOn();
    node.dataset.drophint = t(split ? "gal_dropHintPlain" : "gal_dropHint");
    node.dataset.drophintSealed = t("gal_dropHintSealed");
    node.classList.toggle("hasSealZone", split);
    node.classList.add("isDropTarget");
  });
  node.addEventListener("dragleave", () => {
    if (--depth <= 0) { depth = 0; node.classList.remove("isDropTarget", "isDropSealed"); }
  });
  node.addEventListener("drop", (ev) => {
    if (!ev.dataTransfer?.types.includes("Files")) return;
    ev.preventDefault();
    depth = 0;
    const sealed = onSealedHalf(node, ev);
    node.classList.remove("isDropTarget", "isDropSealed");
    // Copied out now: the unlock dialog may come first, and the drop's FileList is not
    // guaranteed to outlive the event.
    uploadFiles([...ev.dataTransfer.files], { sealed });
  });
}

// Something new landed in the gallery: a finished render (image-gen.js storedSlots)
// or a file the user attached (main.js fileIntoGallery).
function onMediaAdded(ids) {
  const list = (ids || []).filter(Boolean);
  if (!list.length) return;
  flashIds = new Set(list);
  armHighlightClear();
  refreshStrip();
}

// Say it on the button itself: swap the label, pulse, put it back. Re-entrant clicks
// are ignored so the original label cannot be lost.
function flashLabel(btn, text, ms = 1400) {
  if (!btn || btn.dataset.flashing) return;
  const original = btn.textContent;
  btn.dataset.flashing = "1";
  btn.textContent = text;
  btn.classList.add("isFlash");
  setTimeout(() => {
    btn.textContent = original;
    btn.classList.remove("isFlash");
    delete btn.dataset.flashing;
  }, ms);
}

// navigator.clipboard exists only in a secure context — over http on a LAN address
// (not localhost) it is undefined, which is exactly when a silent no-op is most
// confusing. Fall back to the old selection trick, and report honestly if both fail.
async function copyText(s) {
  try {
    await navigator.clipboard.writeText(s);
    return true;
  } catch { /* fall through */ }
  try {
    const ta = document.createElement("textarea");
    ta.value = s;
    ta.style.cssText = "position:fixed;top:0;left:0;opacity:0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch { return false; }
}

// ★ rating for the selected artifact. Half-star capable like the library's, but with one
// deliberate difference: THREE states, not two.
//
//   unrated  — never looked at. No field in the ledger.
//   0        — looked at, it is a reject. A real score, filterable, printed as ★0.
//   0.5–5    — a grade.
//
// The library uses 0 as its clear, which makes "bad" unsayable; a gallery is a pile of
// renders where "this one is a dud" is the single most common verdict, so it gets its
// own button. Clearing therefore needs its own affordance too — the ✕, plus the usual
// click-the-current-value shortcut, which always clears rather than dropping to zero (an
// ambiguous ★1 → 0 would make the two states impossible to tell apart by feel).
function rateWidget(e, onChange) {
  const row = document.createElement("div");
  row.className = "galleryRateRow";

  const zero = document.createElement("button");
  zero.type = "button";
  zero.className = "rateZeroBtn";
  zero.textContent = "0";
  zero.title = t("gal_rateZeroHint");

  // The same star strip the library's preview title uses (.libDocStarRow / .libDocStar):
  // one control, one set of rules, so a fix to either lands in both.
  const stars = document.createElement("span");
  stars.className = "libDocStarRow";
  stars.title = t("gal_rateHint");

  const clear = document.createElement("button");
  clear.type = "button";
  clear.className = "rateClearBtn";
  clear.textContent = "✕";
  clear.title = t("gal_rateClearHint");

  const label = document.createElement("span");
  label.className = "hint galleryRateLabel";

  const paint = () => {
    const r = e.rating;
    [...stars.children].forEach((s, idx) => {
      const frac = Math.max(0, Math.min(1, (r ?? 0) - idx));
      s.querySelector(".libDocStarFill").style.width = `${frac * 100}%`;
    });
    zero.classList.toggle("isOn", r === 0);
    clear.hidden = r == null;
    label.textContent = r == null ? t("gal_rateUnrated") : t("gal_rateValue", { n: r });
  };

  // `next` is a number to score, or null to un-score. Everything here is written with
  // == null / ?? rather than truthiness, because 0 is a value.
  const send = async (next) => {
    try {
      const r = await fetch("/api/gallery/rate", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: e.path, rating: next }),
      }).then((x) => x.json());
      if (!r || r.error) throw new Error((r && r.error) || "rate failed");
      e.rating = r.rating ?? null;      // `e` is the live object inside `items`
      paint();
      paintTileRating(e.path, e.rating);
      if (onChange) onChange(e.rating);
      // Anyone else showing this file's score — a ★ on a chat bubble's picture — repaints
      // from this. A DOM event rather than a registry: the listeners come and go with
      // every renderChat, and none of them is this module's business.
      document.dispatchEvent(new CustomEvent("hk-gallery-rating", { detail: { id: e.path, rating: e.rating } }));
      // A rating filter is on and this file may no longer belong in the list — re-run it
      // rather than leaving a row that contradicts the filter above it.
      if (el("galleryRatingFilter")?.value || el("galleryHiddenFilter")?.value) refresh();
    } catch {
      label.textContent = t("gal_rateFailed");
    }
  };

  zero.addEventListener("click", () => send(e.rating === 0 ? null : 0));
  clear.addEventListener("click", () => send(null));
  for (let i = 1; i <= 5; i++) {
    const s = document.createElement("span");
    s.className = "libDocStar";
    s.textContent = "★";
    const fill = document.createElement("span");
    fill.className = "libDocStarFill";
    fill.textContent = "★";
    s.appendChild(fill);
    s.addEventListener("click", (ev) => {
      const val = ev.offsetX < s.offsetWidth / 2 ? i - 0.5 : i;
      send(e.rating === val ? null : val);
    });
    stars.appendChild(s);
  }

  paint();
  row.append(zero, stars, clear, label);
  return row;
}

// The bubble ★ (chat.js) builds the SAME control this panel uses, on the same entry
// object, so a score set from a picture in the conversation and one set here are one
// act with one set of rules (three states, half stars, click-to-clear).
export function galleryRateWidget(entry, onChange) {
  return rateWidget(entry, onChange);
}

// Ledger entries by id, cached for the session. Two bubbles showing the same file share
// one object, so rating it in one place is already rated in the other; a miss (deleted,
// or never filed) is cached as null so a bubble full of pre-gallery pictures does not
// re-ask on every render.
const entryCache = new Map();
export async function galleryEntryCached(id) {
  if (entryCache.has(id)) return entryCache.get(id);
  let entry = null;
  try {
    const r = await fetch(`/api/gallery/entry?id=${encodeURIComponent(id)}`);
    entry = r.ok ? await r.json() : null;
  } catch { entry = null; }
  entryCache.set(id, entry);
  return entry;
}

// The served path of a ledger entry, and the name the viewers caption it with. Inlined
// in three places before the detail pane needed to build a whole list of them.
const fileUrl = (id) => `/api/gallery/file/${id.split("/").map(encodeURIComponent).join("/")}`;
const fileLabel = (entry) => entry.displayName || entry.originalName || entry.path.split("/").pop();

function renderDetail() {
  const pane = el("galleryDetail");
  if (!pane) return;
  if (!selected) { pane.hidden = true; pane.innerHTML = ""; return; }
  const e = selected;
  const url = fileUrl(e.path);
  pane.hidden = false;
  pane.innerHTML = "";

  if (e.kind !== "mesh") {   // a .glb has nothing to show without the viewer
    const tag = e.kind === "video" ? "video" : e.kind === "audio" ? "audio" : "img";
    const media = document.createElement(tag);
    media.src = url;
    if (tag !== "img") { media.controls = true; media.preload = "metadata"; }
    // A video that has not been played shows a blank rectangle until its first frame
    // is decoded. The gallery already keeps a frame grab for the grid — use it here
    // too, so the pane looks like the thumbnail the user just clicked.
    if (tag === "video") {
      media.poster = galleryThumbUrl(e.path);
    }
    // The pane is a narrow column; anything worth keeping is worth seeing full size.
    // Stills and clips get the SAME ⛶ in the same corner — a magnifier cursor on one and
    // a button on the other is two things to learn for one idea — and it opens ONE run
    // over both kinds, in grid order, so ‹ › does not stop dead at the first video.
    if (tag === "img" || tag === "video") {
      const wrap = document.createElement("div");
      wrap.className = "galleryDetailMedia";
      wrap.appendChild(media);
      const fs = document.createElement("button");
      fs.type = "button";
      fs.className = "videoFullscreenBtn";
      fs.textContent = "⛶";
      fs.title = t("btn_fullscreenVideo");
      fs.setAttribute("aria-label", t("btn_fullscreenVideo"));
      fs.addEventListener("click", (ev) => {
        ev.stopPropagation();
        if (!state.openMediaViewer) return;
        // The viewer takes over the screen, but this little preview keeps playing behind
        // it — two soundtracks at once, and a clip that has silently run to the end by
        // the time you close the viewer. Stop it here; the viewer is the one playing now.
        if (tag === "video") { try { media.pause(); } catch { /* not playable anyway */ } }
        const run = items
          .filter((x) => x.kind === "image" || x.kind === "video")
          .map((x) => ({ kind: x.kind, src: fileUrl(x.path), poster: galleryThumbUrl(x.path), name: fileLabel(x), id: x.path }));
        const at = run.findIndex((m) => m.src === url);
        state.openMediaViewer(run.length ? run : [{ kind: e.kind, src: url, name: fileLabel(e), id: e.path }],
                              at >= 0 ? at : 0,
                              // Browsing ‹ › in the viewer IS browsing the gallery: come back
                              // to the file you ended on, not the one you went in on. Only when
                              // it actually moved — re-selecting the same tile would scroll and
                              // pulse it for nothing.
                              (last) => { if (last.id && last.id !== e.path) selectItem(last.id, { reveal: true }); });
      });
      wrap.appendChild(fs);
      pane.appendChild(wrap);
    } else {
      pane.appendChild(media);
    }
  }

  pane.appendChild(rateWidget(e));

  // The display name: rename without touching the disk. Same commit discipline as the
  // description below — change saves, Escape restores, the label spells the rule out.
  const nameLabel = document.createElement("p");
  // Its own class (.galleryNameHead), not .galleryDescHead — the description's label
  // is targeted by that class elsewhere and this one must not shadow it.
  nameLabel.className = "hint galleryNameHead";
  nameLabel.textContent = t("gal_name");
  const nameInput = document.createElement("input");
  nameInput.type = "text";
  nameInput.className = "galleryRenameInput";
  nameInput.value = e.displayName || "";
  nameInput.placeholder = t("gal_namePlaceholder");
  nameInput.addEventListener("change", async () => {
    const text = nameInput.value.trim();
    if (text === (e.displayName || "")) return;
    try {
      const r = await fetch("/api/gallery/rename", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: e.path, name: text }) }).then((x) => x.json());
      if (r && r.ok) {
        if (r.displayName) e.displayName = r.displayName; else delete e.displayName;   // `e` is the live object in `items`
        nameLabel.textContent = `${t("gal_name")} · ${t("gal_descSaved")}`;
        setTimeout(() => { nameLabel.textContent = t("gal_name"); }, 1800);
        // Repaint the copies already on screen without a refetch.
        const tile = document.querySelector(`.galleryTile[data-id="${CSS.escape(e.path)}"]`);
        const nameEl = tile?.querySelector(".galleryTileName");
        if (nameEl) nameEl.textContent = e.displayName || e.path;
        const cell = document.querySelector(`.galleryStripCell[data-id="${CSS.escape(e.path)}"] .galleryStripThumb`);
        if (cell) cell.title = tooltipFor(e);
      }
    } catch { /* the box keeps the text; the next blur retries */ }
  });
  nameInput.addEventListener("keydown", (ev) => {
    if (ev.key !== "Escape") return;
    nameInput.value = e.displayName || "";
    nameInput.blur();
    ev.stopPropagation();
    ev.preventDefault();
  });
  nameInput.addEventListener("focus", () => { nameLabel.textContent = `${t("gal_name")} · ${t("gal_descHint")}`; });
  nameInput.addEventListener("blur", () => {
    if (nameLabel.textContent.includes(t("gal_descHint"))) nameLabel.textContent = t("gal_name");
  });
  pane.append(nameLabel, nameInput);

  // The prompt is provenance — what actually produced this file, and what "Run it
  // again" reloads — so it is shown as-is and not editable.
  if (e.prompt) {
    const p = document.createElement("p");
    p.className = "galleryDetailPrompt";
    p.textContent = e.prompt;
    pane.appendChild(p);
  }

  // The description is the editable half: whatever the user wants to be able to find
  // this by later. Search matches it alongside the prompt and the original filename.
  const descLabel = document.createElement("p");
  // Its own class, not .galleryRefsHead: same look, but the reference groups below
  // are counted by that selector.
  descLabel.className = "hint galleryDescHead";
  descLabel.textContent = t("gal_desc");
  const desc = document.createElement("textarea");
  desc.className = "galleryDesc";
  desc.rows = 2;
  desc.value = e.desc || "";
  desc.placeholder = t("gal_descPlaceholder");
  // Saved on blur rather than per keystroke: every save appends a ledger line, and
  // one line per character typed would be absurd. Escape throws the edit away
  // (same as the tab-title rename in main.js). While it has focus the label spells
  // both of those out — an invisible commit rule is a trap.
  desc.addEventListener("change", async () => {
    const text = desc.value.trim();
    if (text === (e.desc || "")) return;
    try {
      const r = await fetch("/api/gallery/describe", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: e.path, desc: text }) }).then((x) => x.json());
      if (r && r.ok) {
        e.desc = r.desc;                                  // `e` is the live object in `items`
        descLabel.textContent = `${t("gal_desc")} · ${t("gal_descSaved")}`;
        setTimeout(() => { descLabel.textContent = t("gal_desc"); }, 1800);
      }
    } catch { /* the box keeps the text; the next blur retries */ }
  });
  desc.addEventListener("keydown", (ev) => {
    if (ev.key !== "Escape") return;
    // Put the saved text back BEFORE blurring: restoring the value the field had at
    // focus is also what stops the browser from firing `change` on the way out.
    desc.value = e.desc || "";
    desc.blur();
    // Nothing else in the gallery listens for Escape, but the document does (it stops
    // speech) — this key press was about this box.
    ev.stopPropagation();
    ev.preventDefault();
  });
  desc.addEventListener("focus", () => {
    descLabel.textContent = `${t("gal_desc")} · ${t("gal_descHint")}`;
  });
  desc.addEventListener("blur", () => {
    // Leave a "saved" flash alone; only clear the hint we put up on focus.
    if (descLabel.textContent.includes(t("gal_descHint"))) descLabel.textContent = t("gal_desc");
  });
  pane.append(descLabel, desc);

  const dl = document.createElement("dl");
  const rows = [
    // Both, because they answer different questions: the id is what to type after -m,
    // the filename is what to reproduce with.
    [t("gal_fModel"), e.modelId || e.model],
    [t("gal_fModelFile"), e.modelId && e.model && e.model !== e.modelId ? e.model : ""],
    [t("gal_fSeed"), e.seed],
    [t("gal_fSize"), e.width && e.height ? `${e.width}×${e.height}` : ""],
    // Frames are what the ledger stores and what a render is configured in; seconds are
    // what the clip is actually discussed in. Show both rather than making anyone divide.
    [t("gal_fLength"), e.kind === "video" && e.length
      ? `${e.length}f${e.fps ? ` @${e.fps}fps · ${(e.length / e.fps).toFixed(1)}s` : ""}`
      : e.kind === "audio" && e.seconds ? `${e.seconds}s` : ""],
    [t("gal_fPrecision"), e.precisionUsed],
    [t("gal_fWhen"), fmtDate(e.ts)],
    [t("gal_fBytes"), fmtSize(e.bytes)],
    [t("gal_fFolder"), e.folder ? (folderList.find((f) => f.fid === e.folder)?.name || "") : ""],
    [t("gal_fFile"), e.path],
  ];
  for (const [k, v] of rows) {
    if (v === undefined || v === null || v === "") continue;
    const dt = document.createElement("dt"); dt.textContent = k;
    const dd = document.createElement("dd"); dd.textContent = String(v);
    dl.append(dt, dd);
  }
  pane.appendChild(dl);

  const actions = document.createElement("div");
  actions.className = "galleryActions";
  const act = (label, fn, title) => {
    const b = document.createElement("button");
    b.type = "button"; b.className = "secondary"; b.textContent = label;
    if (title) b.title = title;
    b.addEventListener("click", fn);
    actions.appendChild(b);
    return b;
  };
  // Send it back into the conversation as an attachment — the point of having the
  // gallery open next to the chat at all. Closes the overlay so the composer is there.
  if (e.kind !== "mesh") act(t("gal_useAsRef"), () => {
    deps.attachMedia(url, e.path.split("/").pop());
    closeGallery();
  }, t("gal_useAsRefHint"));
  // Copying puts nothing on screen, so the button has to say it happened — and say
  // it plainly when it did not.
  if (e.prompt) {
    const copyBtn = act(t("gal_copyPrompt"), async () => {
      flashLabel(copyBtn, (await copyText(e.prompt)) ? t("gal_copied") : t("gal_copyFailed"));
    });
  }
  // Re-run fills the composer and stops: a render costs real GPU minutes, so the
  // user presses Enter, not us.
  if (e.prompt) act(t("gal_rerun"), () => {
    const seedFlag = e.seed !== undefined && e.seed !== null ? ` --seed ${e.seed}` : "";
    deps.setInput(`/imagine ${e.prompt}${seedFlag}`);
    closeGallery();
  }, t("gal_rerunHint"));
  // ✂️ — trim/stitch this clip (and any others picked in the editor's lane later).
  if (e.kind === "video") act(`✂️ ${t("vedit_open")}`, () => openVideoEditor([e.path]), t("vedit_openHint"));
  // Hidden: out of the way, not gone. A file you do not want to see again but will not
  // delete — a bad take you might still want the seed of — has nowhere else to go: a ★0
  // still fills the grid, and a folder still shows in the folder row. It belongs with
  // the other verdicts on the file, not floating on its own above the metadata.
  const hideBtn = act(e.hidden ? t("gal_unhide") : t("gal_hide"), async () => {
    const want = !e.hidden;
    try {
      const r = await fetch("/api/gallery/hide", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: e.path, hidden: want }) }).then((x) => x.json());
      if (!r || !r.ok) return;
      if (want) e.hidden = true; else delete e.hidden;   // `e` is the live object in `items`
      hideBtn.textContent = e.hidden ? t("gal_unhide") : t("gal_hide");
      hideBtn.title = e.hidden ? t("gal_unhideHint") : t("gal_hideHint");
      hideBtn.classList.toggle("isHidden", !!e.hidden);
      // Under the default filter the file has just left the answer, so the grid and the
      // strip must be re-asked rather than repainted in place.
      await refresh();
      await refreshStrip();
    } catch { /* the button keeps its label; the next click retries */ }
  }, e.hidden ? t("gal_unhideHint") : t("gal_hideHint"));
  hideBtn.classList.add("galleryHideBtn");
  hideBtn.classList.toggle("isHidden", !!e.hidden);

  // 🔐 — encrypt a file that is filed in the clear. Offered even before encryption is set
  // up: the click walks through the setup first (ensureUnlocked).
  if (!e.sealed) act(t("gal_seal"), () => sealItems([e.path]), t("gal_sealHint"));
  // A sealed file in Finder is ciphertext — no "show in folder" for it.
  if (!e.sealed) act(t("gal_reveal"), async () => {
    await fetch("/api/gallery/reveal", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: e.path }) });
  });
  act(t("gal_delete"), () => deleteItem(e));
  // Last: it is an <a download>, not a button, and the odd one out belongs at the end.
  const dl2 = document.createElement("a");
  dl2.className = "secondary"; dl2.href = url; dl2.download = e.path.split("/").pop();
  dl2.textContent = t("gal_download");
  dl2.style.cssText = "font-size:12px;display:inline-flex;align-items:center;padding:4px 10px;text-decoration:none";
  actions.appendChild(dl2);
  pane.appendChild(actions);

  // Where it is used. Open conversations and archives are two different places, so
  // they are listed separately instead of being added up into a single meaningless
  // count. Both are clickable; they land in different places (a live bubble vs. the
  // archive panel's preview).
  const refs = refsFor(e.path);
  const group = (labelKey, list, render) => {
    const h = document.createElement("p");
    h.className = "hint galleryRefsHead";
    h.textContent = t(labelKey, { n: list.length });
    pane.appendChild(h);
    const ul = document.createElement("ul");
    ul.className = "galleryRefs";
    if (!list.length) {
      const li = document.createElement("li");
      li.className = "galleryRefStatic";
      li.textContent = t("gal_none");
      ul.appendChild(li);
    } else for (const r of list) ul.appendChild(render(r));
    pane.appendChild(ul);
  };

  group("gal_refsTabs", refs.live, (r) => {
    const li = document.createElement("li");
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = `💬 ${r.tabTitle || t("gal_untitledChat")}${r.excerpt ? ` · ${r.excerpt}` : ""}`;
    b.title = t("gal_jumpHint");
    b.addEventListener("click", () => jumpToMessage(r.tabId, r.msgId));
    li.appendChild(b);
    return li;
  });
  group("gal_refsArchives", refs.archived, (r) => {
    const li = document.createElement("li");
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = `🗄️ ${r.title || r.archive}`;
    b.title = t("gal_jumpArchiveHint", { file: r.archive });
    b.addEventListener("click", () => jumpToArchive(r.archive));
    li.appendChild(b);
    return li;
  });
  if (e.conversationId && !refs.live.length && !refs.archived.length) {
    const p = document.createElement("p");
    p.className = "hint";
    p.textContent = t("gal_sourceGone");
    pane.appendChild(p);
  }
}

// Specs an entry should have but doesn't. Older items predate the ledger recording
// them — an upload from before the browser measured its pictures, a clip the history
// migration pulled out of an archive — and the ledger cannot invent them.
function specsMissing(e) {
  if (!e) return false;
  // Audio has a duration to learn, but no pixel size — asking for width/height there
  // would make every song permanently "incomplete" and re-ask on every click.
  if (e.kind === "audio") return !e.seconds;
  const want = e.kind === "video" ? ["width", "height", "fps", "length"] : ["width", "height"];
  return e.kind !== "mesh" && want.some((k) => !e[k]);
}

// Ask the server to ffprobe an item whose specs are incomplete, then repaint. Opening
// an item is exactly the right moment: the user is looking at it, the file is local, and
// the answer is recorded so it only ever happens once per item. Asked at most once per
// session per item, so an item ffprobe genuinely cannot read (no ffprobe installed, an
// exotic container) doesn't re-ask on every click.
const probed = new Set();
async function backfillSpecs(entry) {
  if (!entry || probed.has(entry.path) || !specsMissing(entry)) return;
  probed.add(entry.path);
  try {
    const r = await fetch("/api/gallery/probe", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: entry.path }),
    });
    const j = await r.json();
    if (!j || !j.entry) return;
    // Update every copy AND everything already painted from it: the page list, its
    // tile caption, the filmstrip cache and its tooltip, and the open detail pane. Same
    // discipline the ★ rating needs — patch the caches or the next refresh paints the
    // old values back, repaint the DOM or the user has to reopen the gallery to see it.
    const merged = { ...entry, ...j.entry };
    const patch = (arr) => { const i = arr.findIndex((e) => e.path === entry.path); if (i >= 0) arr[i] = { ...arr[i], ...j.entry }; };
    patch(items);
    patch(stripItems);
    const tile = document.querySelector(`.galleryTile[data-id="${CSS.escape(entry.path)}"]`);
    const meta = tile && tile.querySelector(".galleryTileMeta");
    if (meta) meta.textContent = metaLineFor(items.find((e) => e.path === entry.path) || merged);
    const cell = document.querySelector(`.galleryStripCell[data-id="${CSS.escape(entry.path)}"] .galleryStripThumb`);
    if (cell) cell.title = tooltipFor(merged);
    if (selected && selected.path === entry.path) { selected = merged; renderDetail(); }
  } catch { /* offline or no ffprobe — the item simply keeps showing what it knows */ }
}

// `reveal` is for a selection the user did not make by clicking the tile — arriving from
// the filmstrip, say. Then the grid is showing a tile they have never looked at, possibly
// hundreds of rows down: it has to be brought into view and briefly made loud, or the
// gallery just opens somewhere and the answer to "which one?" is a 2px border off screen.
async function selectItem(id, { reveal = false } = {}) {
  selected = items.find((e) => e.path === id) || null;
  // The strip pages deeper than the grid does, and can pin a frame the current filter
  // excludes — so a frame can be real and still not be among `items`. Fetch it by id
  // rather than opening an empty detail pane on a file that plainly exists.
  if (!selected) {
    try {
      const r = await fetch(`/api/gallery/entry?id=${encodeURIComponent(id)}`);
      if (r.ok) selected = await r.json();
    } catch { /* leave it null; renderDetail shows the empty state */ }
  }
  document.querySelectorAll(".galleryTile").forEach((n) => n.classList.toggle("isSelected", n.dataset.id === id));
  renderDetail();
  backfillSpecs(selected);
  if (reveal) revealTile(id);
}

// Bring a tile into view and pulse it. Sets scrollTop on the grid itself rather than
// calling scrollIntoView, which walks up and scrolls every scrollable ancestor — the trap
// documented on the filmstrip.
function revealTile(id) {
  const grid = el("galleryGrid");
  const tile = grid?.querySelector(`.galleryTile[data-id="${CSS.escape(id)}"]`);
  if (!grid || !tile) return;
  // Land it a third of the way down rather than flush at the top: a tile pinned to the
  // very edge reads as "the list starts here", not as "this one".
  const target = tile.offsetTop - grid.offsetTop - Math.round(grid.clientHeight / 3);
  grid.scrollTo({ top: Math.max(0, target), behavior: "smooth" });
  tile.classList.remove("isJumpTo");
  void tile.offsetWidth;          // restart the animation if the same tile is picked twice
  tile.classList.add("isJumpTo");
  setTimeout(() => tile.classList.remove("isJumpTo"), 2200);
}

async function deleteItem(entry) {
  const refs = refsFor(entry.path);
  const n = refs.live.length + refs.archived.length;
  if (!confirm(n ? t("gal_confirmDeleteUsed", { n }) : t("gal_confirmDelete"))) return;
  await fetch("/api/gallery/delete", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ids: [entry.path] }) });
  selected = null;
  selectedIds.delete(entry.path);
  await refresh();
  await refreshStrip();
}

// 🔐 — encrypt files that are filed in the clear (server: sealExisting). The server seals
// a copy, deletes the plain file, repoints the archives and rewrites its ledger; this
// side repoints the conversations open here, which only this browser holds. `intro`
// replaces the opening question when the caller has already said why (a drop whose
// files were also here unencrypted).
export async function sealItems(ids, { intro } = {}) {
  const list = [...new Set(ids || [])].filter((id) => id && !id.startsWith("sealed/"));
  if (!list.length) { flashStats(t("gal_sealNone")); return false; }
  if (!(await ensureUnlocked())) return false;
  await loadArchiveRefs();
  // Where the clear text around it stays clear: unencrypted chats and (always plain) archives.
  const plainTabs = new Set();
  const archives = new Set();
  for (const id of list) {
    const r = refsFor(id);
    for (const hit of r.live) if (!state.tabs.find((tb) => tb.id === hit.tabId)?.vault) plainTabs.add(hit.tabId);
    for (const a of r.archived) archives.add(a.archive);
  }
  const parts = [intro || t("gal_sealConfirm", { n: list.length })];
  if (plainTabs.size || archives.size) parts.push(t("gal_sealConfirmUsed", { tabs: plainTabs.size, archives: archives.size }));
  if (!confirm(parts.join("\n\n"))) return false;

  // A progress line, not a flash: a flash puts back whatever it replaced when it times
  // out, and the result's flash below would then put "Encrypting…" back.
  const note = el("galleryStats");
  const was = note?.textContent ?? "";
  const busy = t("gal_sealing", { n: list.length });
  if (note) note.textContent = busy;
  const unbusy = () => { if (note && note.textContent === busy) note.textContent = was; };
  let out;
  try {
    const r = await fetch("/api/gallery/seal", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids: list }) });
    out = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(out.error || `HTTP ${r.status}`);
  } catch (e) {
    unbusy();
    flashStats(t("gal_sealFailed", { n: list.length }) + ` (${e.message})`, 8000);
    return false;
  }
  unbusy();
  const map = out.map || {};
  const moved = Object.keys(map);
  if (moved.length) {
    repointTabs(map);
    try { await saveTabsNow(); } catch (e) { console.error("[gallery] saving repointed conversations failed:", e); }
    for (const id of moved) { selectedIds.delete(id); entryCache.delete(id); }
    if (selected && map[selected.path]) selected = null;
    deps.renderChat();
  }
  await loadArchiveRefs();
  if (isPanelOverlayOpen("galleryOverlay")) await refresh().catch(() => {});
  await refreshStrip().catch(() => {});
  const failed = (out.failed || []).length;
  flashStats([moved.length ? t("gal_sealDone", { n: moved.length }) : "",
              failed ? t("gal_sealFailed", { n: failed }) : ""].filter(Boolean).join(" · ") || t("gal_sealNone"), 6000);
  if (failed) console.warn("[gallery] not encrypted:", out.failed);
  return moved.length > 0;
}

// Point every message in the open conversations — or just in `tabs` — at new ids
// ({ old: new }): the sealed ones, a chat's own copy. The same slots the reference scan
// reads; a thumbnail slot stays a thumbnail slot.
function repointTabs(map, tabs = state.tabs) {
  const swap = (v) => {
    const to = map[galleryIdOf(v)];
    if (!to) return v;
    return v.startsWith(GALLERY_PREFIX) ? galleryUrl(to) : galleryThumbUrl(to);
  };
  for (const tab of tabs || []) {
    for (const msg of tab.messages || []) {
      for (const f of LIVE_REF_FIELDS) {
        if (Array.isArray(msg[f])) msg[f] = msg[f].map(swap);
        else if (typeof msg[f] === "string") msg[f] = swap(msg[f]);
      }
    }
  }
}

// 🧹 — the outlet for media kept when a conversation was deleted. Everything the
// reference graph cannot account for gets TICKED, not deleted: the ordinary 🗑 then does
// the deleting, with its own confirmation and its own "N of these are still referenced"
// warning, and with the chance to untick the two you actually wanted. Deleting dozens of
// files on one click, chosen by a graph the user cannot see, was too much to ask on trust.
async function tidy() {
  setFilterMenuOpen(false);
  // A locked encrypted chat's references are unknown here, so "nothing points at it"
  // cannot be told apart from "a sealed chat does". Don't guess.
  if (anySealedTab()) { flashStats(t("vault_cleanupBlocked"), 6000); return; }
  await loadArchiveRefs();
  // hidden=include: a hidden file is still on disk taking space, and "nothing points at
  // it" is exactly the verdict that makes it worth deleting rather than just tucking away.
  // owned=include for the same reason: a chat's own file nothing holds any more (its chat
  // closed while the server was away, or the archive that kept it was deleted since).
  const all = await fetch("/api/gallery/list?limit=500&hidden=include&owned=include").then((r) => r.json()).catch(() => ({ items: [] }));
  let orphans = (all.items || []).filter((e) => {
    const r = refsFor(e.path);
    return !r.live.length && !r.archived.length;
  });
  // Those go back to the gallery first, so they can be seen — and ticked — like any
  // other file. A copy whose original is still there is folded into it instead: there
  // is nothing left of it to tick.
  const strays = orphans.filter((e) => e.ownerTab);
  if (strays.length) {
    const back = await postJson("/api/gallery/unclaim", { ids: strays.map((e) => e.path) }).catch(() => null);
    const folded = new Set(Object.keys(back?.map || {}));
    orphans = orphans.filter((e) => !folded.has(e.path));
    for (const e of strays) entryCache.delete(e.path);
  }
  // Not alert(): it freezes a headless run outright, and this is a status, not a question.
  if (!orphans.length) { flashStats(t("gal_tidyNone")); return; }
  // Clear the facets first. Ticking files the filter is hiding would show a count with
  // nothing under it, and 🗑 would then delete what was never on screen.
  for (const id of MENU_FACETS) { const node = el(id); if (node) node.value = ""; }
  // …including the hidden facet, whose cleared value EXCLUDES. If any orphan is hidden,
  // clearing it would put the ticks back out of sight, which is the exact failure the
  // line above exists to prevent.
  if (orphans.some((e) => e.hidden)) { const h = el("galleryHiddenFilter"); if (h) h.value = "include"; }
  const search = el("gallerySearch");
  if (search) search.value = "";
  activeFolder = null;
  selectedIds.clear();
  for (const e of orphans) selectedIds.add(e.path);
  await refresh();
  const bytes = orphans.reduce((n, e) => n + (e.bytes || 0), 0);
  // The scan reaches 500 entries; the grid draws 200. Say so rather than let a count of
  // 240 sit above 200 visible ticks and look like a bug.
  const offPage = orphans.length - orphans.filter((e) => items.some((x) => x.path === e.path)).length;
  flashStats(t("gal_tidyPicked", { n: orphans.length, size: fmtSize(bytes) })
    + (offPage > 0 ? ` ${t("gal_tidyOffPage", { n: offPage })}` : "")
    + (strays.length ? ` ${t("own_tidyStrays", { n: strays.length })}` : ""), 9000);
}

let archiveRefsLoaded = false;   // "" and {} are both real answers — a flag, not a size check
async function loadArchiveRefs() {
  try {
    const r = await fetch("/api/gallery/refs").then((x) => x.json());
    archiveRefs = (r && r.archives) || {};
  } catch { archiveRefs = {}; }
  archiveRefsLoaded = true;
}

// Who else points at a gallery file, for a caller outside this panel — the × on a
// bubble's picture asks before offering to delete the file itself. The archive half
// is fetched once and then reused for the session, exactly as the panel does it.
export async function galleryRefsFor(id) {
  if (!archiveRefsLoaded) await loadArchiveRefs();
  return refsFor(id);
}

// Delete files from the gallery on behalf of that same caller, and keep whatever is
// on screen in step: the filmstrip always, the grid only when the panel is open (it
// re-reads on open anyway, and refresh() would otherwise fetch two lists into a
// hidden panel on every bubble delete).
export async function deleteGalleryFiles(ids) {
  const list = [...new Set((ids || []).filter(Boolean))];
  if (!list.length) return { ok: false };
  let out = { ok: false };
  try {
    const r = await fetch("/api/gallery/delete", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids: list }) });
    out = await r.json();
  } catch (e) { return { ok: false, error: e.message }; }
  for (const id of list) { selectedIds.delete(id); entryCache.delete(id); }
  if (selected && list.includes(selected.path)) selected = null;
  if (isPanelOverlayOpen("galleryOverlay")) await refresh().catch(() => {});
  await refreshStrip().catch(() => {});
  return { ok: true, ...out };
}

// ---------------------------------------------------------------------------
// A chat's own files (📎 on a bubble's picture or clip). A conversation can take a file
// for itself: it leaves the grid and the strip, and it is deleted when the chat lets go
// of it — the chat closed or cleared, or the last bubble showing it removed — unless an
// archive still holds it. Server: claimForChat / releaseOwned in server/gallery.js.
// ---------------------------------------------------------------------------

async function postJson(url, body) {
  const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const out = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(out.error || `HTTP ${r.status}`), { status: r.status });
  return out;
}

// Every gallery id these messages point at, in any media slot, by either prefix.
function idsInMessages(messages) {
  const ids = new Set();
  for (const msg of messages || []) {
    for (const f of LIVE_REF_FIELDS) {
      const v = msg?.[f];
      const arr = Array.isArray(v) ? v : typeof v === "string" ? [v] : [];
      for (const s of arr) { const id = galleryIdOf(s); if (id) ids.add(id); }
    }
  }
  return ids;
}

// What every open conversation (but `except`) points at — one scan, not one per id.
const liveIdSet = (except) => idsInMessages((state.tabs || []).filter((tb) => tb !== except).flatMap((tb) => tb.messages || []));

// A request that 423s on an encrypted file: unlock, then try once more.
async function withUnlock(fn) {
  try { return await fn(); }
  catch (e) {
    if (e.status !== 423 || !(await ensureUnlocked())) throw e;
    return fn();
  }
}

const refreshViews = async () => {
  if (isPanelOverlayOpen("galleryOverlay")) await refresh().catch(() => {});
  await refreshStrip().catch(() => {});
};

// 📎 on a file in the gallery: `tab` takes it. When nothing but this chat uses it, the
// file itself becomes the chat's and leaves the gallery. When another chat or an archive
// uses it too, those keep the gallery's file and this chat gets a copy of its own — the
// one case that costs disk, so the one case that asks. "This chat" includes the archive
// it was saved to (tab.sourceArchive): that is the same conversation, not someone else.
// Resolves to { id, copied } — `id` is what the chat points at now — or null.
export async function claimForChat(id, tab) {
  if (!id || !tab) return null;
  await loadArchiveRefs();
  const r = refsFor(id);
  const chats = new Set(r.live.filter((h) => h.tabId !== tab.id).map((h) => h.tabId));
  const archives = new Set(r.archived.map((a) => a.archive).filter((a) => a !== tab.sourceArchive));
  const copy = chats.size + archives.size > 0;
  if (copy && !confirm(t("own_confirmCopy", { chats: chats.size, archives: archives.size }))) return null;
  let out;
  try { out = await withUnlock(() => postJson("/api/gallery/claim", { id, tab: tab.id, copy })); }
  catch (e) { alert(t("own_failed", { error: e.message })); return null; }
  if (out.entry) entryCache.set(out.id, out.entry);
  if (out.copied) {
    repointTabs({ [id]: out.id }, [tab]);
    try { await saveTabsNow(); } catch (e) { console.error("[gallery] saving the repointed chat failed:", e); }
  } else {
    selectedIds.delete(id);
    if (selected?.path === id) selected = null;
  }
  await refreshViews();
  return { id: out.id, copied: !!out.copied };
}

// 📎 on a chat's own file: back to the gallery. A copy whose original is still there is
// folded into it, which repoints every open chat (and, server-side, every archive) at
// the original. Resolves to the id the chats point at now, or null.
export async function returnToGallery(id) {
  if (!id) return null;
  let out;
  try { out = await withUnlock(() => postJson("/api/gallery/unclaim", { id })); }
  catch (e) { alert(t("own_failed", { error: e.message })); return null; }
  const to = out.ids?.[0] || id;
  entryCache.delete(id);
  entryCache.delete(to);
  if (Object.keys(out.map || {}).length) {
    repointTabs(out.map);
    try { await saveTabsNow(); } catch (e) { console.error("[gallery] saving the repointed chats failed:", e); }
  }
  // Back on the strip, lit like anything new, so it is plain where it went.
  onMediaAdded([to]);
  if (isPanelOverlayOpen("galleryOverlay")) await refresh().catch(() => {});
  return to;
}

// A chat let go of these files (bubbles removed, the chat closed or cleared). The ones
// that are some chat's own and that no open chat still shows get deleted; the server
// checks the archives and ignores anything that is not chat-owned, so `ids` may be every
// file the chat ever showed. A locked encrypted chat could show anything — then only
// `owner`'s own files are let go of, and nothing at all without an owner.
export async function releaseChatMedia(ids, owner) {
  const live = liveIdSet(null);
  const list = [...new Set(ids || [])].filter((id) => id && !live.has(id));
  if (!list.length) return [];
  const narrow = anySealedTab();
  if (narrow && !owner) return [];
  try {
    const out = await postJson("/api/gallery/release", { ids: list, ...(narrow ? { owner } : {}) });
    for (const id of out.removed || []) entryCache.delete(id);
    return out.removed || [];
  } catch (e) {
    console.warn("[gallery] could not let go of a chat's files:", e.message);
    return [];
  }
}

// One chat's own files that would go with it: none of them archived, none shown by
// another open chat. Quick or nothing — this stands between a click and a question.
async function doomedWith(tab) {
  let items = [];
  try {
    const signal = AbortSignal.timeout ? AbortSignal.timeout(2000) : undefined;
    items = (await fetch(`/api/gallery/owned?tab=${encodeURIComponent(tab.id)}`, { signal }).then((r) => r.json())).items || [];
  } catch { return []; }
  if (!items.length) return [];
  const others = liveIdSet(tab);
  return items.filter((o) => !o.archived && !others.has(o.id));
}

// The words the close / clear question gets for them ("" when there are none).
export async function chatOwnedNote(tab) {
  if (!tab) return "";
  const doomed = await doomedWith(tab);
  return doomed.length ? `\n\n${t("own_closeNote", { n: doomed.length })}` : "";
}

// The chat `tabId` is gone, or emptied: let go of its own files and of everything its
// old messages showed.
export async function releaseTabMedia(tabId, messages) {
  if (!tabId) return [];
  let owned = [];
  try {
    owned = ((await fetch(`/api/gallery/owned?tab=${encodeURIComponent(tabId)}`).then((r) => r.json())).items || []).map((o) => o.id);
  } catch { /* server away: whatever is left is 🧹's */ }
  // Nothing to repaint: none of these were ever on the grid or the strip.
  return releaseChatMedia([...owned, ...idsInMessages(messages)], tabId);
}

// The gallery's filter controls are the single definition of "which media are we talking
// about" — the grid and the filmstrip are two views of the same answer, so both read it
// from here rather than each deciding for itself.
function currentFilter() {
  return {
    q: el("gallerySearch")?.value.trim() || "",
    type: el("galleryTypeFilter")?.value || "",
    source: el("gallerySourceFilter")?.value || "",
    model: el("galleryModelFilter")?.value || "",
    rating: el("galleryRatingFilter")?.value || "",
    hidden: el("galleryHiddenFilter")?.value || "",
    folder: activeFolder || "",
  };
}

const filterIsOn = (f) => !!(f.q || f.type || f.source || f.model || f.rating || f.folder);
const filterKey = (f) => `${f.q} ${f.type} ${f.source} ${f.model} ${f.rating} ${f.folder}`;

// The facets behind the button. The search box and the folder chips are their own
// visible controls, so they are not counted here — this number answers "how much is the
// panel hiding", not "how filtered is the gallery".
const MENU_FACETS = ["galleryTypeFilter", "galleryModelFilter", "gallerySourceFilter",
                     "galleryRatingFilter", "galleryHiddenFilter"];

function setFilterMenuOpen(open) {
  const menu = el("galleryFilterMenu");
  const btn = el("galleryFilterBtn");
  if (!menu || !btn) return;
  menu.hidden = !open;
  btn.setAttribute("aria-expanded", open ? "true" : "false");
}

const filterMenuOpen = () => !!el("galleryFilterMenu") && !el("galleryFilterMenu").hidden;

// Folded away, four dropdowns reading "All …" are also four dropdowns not reading
// "Videos, ★4+". The count on the button is what keeps a narrowed gallery from looking
// like a gallery that has lost things.
function paintFilterButton() {
  const btn = el("galleryFilterBtn");
  if (!btn) return;
  const n = MENU_FACETS.filter((id) => el(id)?.value).length;
  btn.textContent = n ? `${t("gal_filter")} · ${n}` : t("gal_filter");
  btn.classList.toggle("isOn", n > 0);
  const clear = el("galleryFilterClear");
  if (clear) clear.disabled = !n;
}

function filterParams(f, extra = {}) {
  const params = new URLSearchParams(extra);
  if (f.q) params.set("q", f.q);
  if (f.type) params.set("type", f.type);
  // Server-side for the same reason as the model facet: filtering before the page limit
  // is what makes "show me everything I rated ★4+" a real query rather than a narrowing
  // of whichever 200 came back.
  if (f.rating) params.set("rating", f.rating);
  // Always sent, blank included: blank means EXCLUDE hidden, which is a real instruction
  // and the server's default only by coincidence. Spelling it out keeps the two ends from
  // disagreeing the day the default changes.
  params.set("hidden", f.hidden || "");
  // Server-side (unlike the source filter): the ledger is the only place that knows every
  // entry's model, and filtering before the page limit is what makes it a real filter
  // rather than a narrowing of whatever 200 happened to come back.
  if (f.model) params.set("model", f.model);
  if (f.folder) params.set("folder", f.folder);
  return params;
}

// The source filter is applied here rather than server-side: half the reference graph
// (the open conversations) only exists in this browser, so the server could not answer
// it. Note it runs after the fetch limit, so it narrows a page rather than paging
// through matches.
function applySourceFilter(list, source) {
  if (!source) return list;
  return list.filter((e) => {
    const r = refsFor(e.path);
    return source === "tabs" ? r.live.length > 0 : r.archived.length > 0;
  });
}

async function refresh() {
  const f = currentFilter();
  const params = filterParams(f, { limit: "200" });
  const [list, stats] = await Promise.all([
    fetch(`/api/gallery/list?${params}`).then((r) => r.json()).catch(() => ({ items: [] })),
    fetch("/api/gallery/stats").then((r) => r.json()).catch(() => null),
  ]);
  const all = list.items || [];
  items = applySourceFilter(all, f.source);

  paintFilterButton();
  folderList = (stats && Array.isArray(stats.folders)) ? stats.folders : folderList;
  // The active folder can vanish under us (deleted from another window): fall back
  // to "everything" rather than filtering by a fid that matches nothing forever.
  if (activeFolder && activeFolder !== "root" && !folderList.some((f) => f.fid === activeFolder)) activeFolder = null;
  renderFolderChips();
  updateBulkBar();

  const grid = el("galleryGrid");
  if (grid) {
    grid.innerHTML = "";
    if (!items.length) {
      const empty = document.createElement("p");
      empty.className = "hint";
      // "Nothing matches", "this folder is empty", and "nothing exists" are three
      // different things to be told.
      empty.textContent = all.length ? t("gal_noneMatch")
        : activeFolder ? t("gal_folderEmpty")
        // Not empty, just everything in it encrypted — and encrypted files start hidden.
        : list.sealedHidden ? t("gal_emptySealedHidden", { n: list.sealedHidden })
        : t("gal_empty");
      grid.appendChild(empty);
    }
    for (const e of items) grid.appendChild(tileFor(e));
    // Scroll a just-dropped (or just-recognised) file into view. Set scrollTop on the
    // grid itself rather than calling scrollIntoView, which walks up and scrolls every
    // scrollable ancestor — the same trap the filmstrip documents.
    const hit = grid.querySelector(".galleryTile.isNew, .galleryTile.isDupe");
    if (hit) grid.scrollTo({ top: Math.max(0, hit.offsetTop - grid.offsetTop - 8), behavior: "smooth" });
  }

  // Refill the model facet from the ledger-wide counts. Rebuilt each refresh (a new
  // render adds models) but only when the option set actually changed, so the user's
  // current pick is not dropped mid-interaction.
  const modelSel = el("galleryModelFilter");
  if (modelSel && stats && Array.isArray(stats.models)) {
    const want = ["", ...stats.models.map((m) => m.id)].join("\u0000");
    if (modelSel.dataset.built !== want) {
      const keep = modelSel.value;
      modelSel.innerHTML = "";
      const any = document.createElement("option");
      any.value = ""; any.textContent = t("gal_allModels");
      modelSel.appendChild(any);
      for (const m of stats.models) {
        const o = document.createElement("option");
        // Model ids are the ledger's own words and stay that way — except the editor's
        // own output, which is not a model at all and reads as noise among them.
        o.value = m.id;
        o.textContent = m.id === "video-edit" ? `✂️ ${t("vedit_title")} (${m.n})`
          : m.id === "video-frame" ? `${t("gal_frameModel")} (${m.n})`
          : `${m.id} (${m.n})`;
        modelSel.appendChild(o);
      }
      // A model can vanish from the list (its last file deleted) while it is the active
      // filter — falling back to "all" beats leaving a selection that matches nothing.
      modelSel.value = [...modelSel.options].some((o) => o.value === keep) ? keep : "";
      modelSel.dataset.built = want;
    }
  }

  const statsEl = el("galleryStats");
  if (statsEl && stats) {
    // The stats line describes the whole gallery; say so separately when the view
    // is showing a subset, otherwise the numbers look like they disagree with the grid.
    statsEl.textContent = t("gal_stats", {
      n: stats.count, size: fmtSize(stats.bytes),
      images: stats.images, videos: stats.videos,
      thumbs: fmtSize(stats.thumbBytes),
    }) + (filterIsOn(f) ? ` · ${t("gal_shown", { n: items.length })}` : "")
      // Encrypted chats' items, counted but not listed while locked…
      + (list.sealedLocked ? ` · ${t("gal_sealedLocked", { n: list.sealedLocked })}` : "")
      // …and, unlocked, kept back because encrypted files start hidden.
      + (list.sealedHidden ? ` · ${t("gal_sealedHidden", { n: list.sealedHidden })}` : "");
  }

  if (selected && !items.some((e) => e.path === selected.path)) { selected = null; }
  renderDetail();
  // The filmstrip is the same query in another shape, so it follows every filter change
  // from here. Not awaited: the grid is what the user is looking at while the overlay
  // is open, and the strip only has to be right by the time it is uncovered.
  refreshStrip();
}

// Jump straight from a bubble's picture to its tile: open the panel, clear whatever
// would keep the file off the grid, select it, scroll it into view and pulse it.
//
// Two things can hide a file from its own jump. A HIDDEN file is excluded by the default
// filter, so that facet is switched to "include" (and said out loud — the panel now looks
// filtered and the user did not do it). And the grid draws one page, so a file older than
// 200 renders is simply not on it; searching its own name pulls it in rather than opening
// a detail pane over a grid that does not contain it.
export async function openGalleryAt(id) {
  // Read the entry FRESH: a file hidden from the panel a minute ago would still look
  // visible in the session cache, and the jump would land on an empty grid.
  let entry = null;
  try {
    const r = await fetch(`/api/gallery/entry?id=${encodeURIComponent(id)}`);
    entry = r.ok ? await r.json() : null;
  } catch { /* offline — fall through with the filters cleared */ }
  for (const f of MENU_FACETS) { const node = el(f); if (node) node.value = ""; }
  if (entry?.hidden) { const h = el("galleryHiddenFilter"); if (h) h.value = "include"; }
  const search = el("gallerySearch");
  if (search) search.value = "";
  activeFolder = null;
  await openGallery();
  if (entry && !document.querySelector(`.galleryTile[data-id="${CSS.escape(id)}"]`)) {
    if (search) { search.value = fileLabel(entry); await refresh(); }
  }
  await selectItem(id, { reveal: true });
  if (entry?.hidden) flashStats(t("gal_jumpHidden"));
}

export async function openGallery() {
  const overlay = el("galleryOverlay");
  if (!overlay) return;
  openPanelOverlay("galleryOverlay");
  await loadArchiveRefs();
  await refresh();
}

// Lock: sealed items leave the grid and the strip; unlock: they come back.
for (const ev of ["hk-vault-locked", "hk-vault-unlocked"]) {
  window.addEventListener(ev, () => {
    if (ev === "hk-vault-locked" && selected?.sealed) selected = null;
    if (isPanelOverlayOpen("galleryOverlay")) refresh().catch(() => {});
    refreshStrip().catch(() => {});
  });
}

export function closeGallery() {
  closePanelOverlay("galleryOverlay");
  // Whatever happened in there — imports, deletes, a tidy — the strip is the view
  // that stays on screen, so it re-reads on the way out.
  refreshStrip();
}

export function initGallery() {
  el("galleryBtn")?.addEventListener("click", () => {
    // Second press on the lit button closes the panel and returns to the chat.
    // (The filmstrip's own "open" button below always opens — never toggles.)
    if (isPanelOverlayOpen("galleryOverlay")) closeGallery();
    else openGallery();
  });
  // Click anywhere that is not a tile or the pane itself → close the preview.
  el("galleryOverlay")?.addEventListener("click", (ev) => {
    if (!selected) return;
    if (ev.target.closest(".galleryTile") || ev.target.closest("#galleryDetail")) return;
    selected = null;
    document.querySelectorAll(".galleryTile.isSelected").forEach((n) => n.classList.remove("isSelected"));
    renderDetail();
  });
  el("galleryCloseBtn")?.addEventListener("click", closeGallery);
  // ☰ — the background-task drawer, without leaving the gallery. Reuses the library
  // badge's string rather than adding a second translation of the same sentence.
  const galTasks = el("galleryTasksBtn");
  if (galTasks) {
    galTasks.title = t("lib_taskCountHint");
    galTasks.setAttribute("aria-label", galTasks.title);
    galTasks.addEventListener("click", (ev) => { ev.stopPropagation(); toggleBgDrawer(); });
  }
  el("galleryTidyBtn")?.addEventListener("click", tidy);
  // ✂️ always opens the editor, ticked clips or not: it is a room you can walk into, and
  // once inside its own filmstrip is how clips get added. Any ticked videos come along.
  el("galleryEditBtn")?.addEventListener("click", () => {
    openVideoEditor([...selectedIds].filter((id) => items.find((e) => e.path === id)?.kind === "video"));
  });

  // Filmstrip
  setStripOpen(stripOpen());
  el("galleryStripToggle")?.addEventListener("click", () => setStripOpen(!stripOpen()));
  el("galleryStripOpen")?.addEventListener("click", openGallery);
  // Infinite scroll. passive: this listener never cancels the scroll, and saying so
  // keeps the row's own scrolling off the main thread's critical path.
  el("galleryStripRow")?.addEventListener("scroll", onStripScroll, { passive: true });
  window.addEventListener("hk-media-added", (ev) => onMediaAdded(ev.detail && ev.detail.ids));
  // A chat's own files go with it (📎): said in the close question, done once it is closed.
  setCloseTabNote(chatOwnedNote);
  window.addEventListener("hk-tab-closed", (ev) => {
    const { tabId, tab } = ev.detail || {};
    releaseTabMedia(tabId, tab?.messages);
  });
  wireDropZone(el("galleryOverlay"));
  wireDropZone(el("galleryStrip"));
  refreshStrip();
  el("galleryTypeFilter")?.addEventListener("change", refresh);
  el("galleryModelFilter")?.addEventListener("change", refresh);
  el("galleryRatingFilter")?.addEventListener("change", refresh);
  el("galleryHiddenFilter")?.addEventListener("change", refresh);

  // The filter panel. It stays open while facets are set — narrowing by media type and
  // then by rating is one action in the user's head, and a panel that shut after each
  // pick would make it three.
  el("galleryFilterBtn")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    setFilterMenuOpen(!filterMenuOpen());
  });
  el("galleryFilterMenu")?.addEventListener("click", (ev) => ev.stopPropagation());
  el("galleryFilterClear")?.addEventListener("click", () => {
    for (const id of MENU_FACETS) { const node = el(id); if (node) node.value = ""; }
    refresh();
  });
  document.addEventListener("click", () => { if (filterMenuOpen()) setFilterMenuOpen(false); });
  document.addEventListener("keydown", (ev) => {
    if (ev.key !== "Escape" || !filterMenuOpen()) return;
    setFilterMenuOpen(false);
    // The overlay itself closes on Escape; this press was about the panel in front of it.
    ev.stopPropagation();
  }, true);
  paintFilterButton();
  const viewSel = el("galleryViewFilter");
  if (viewSel) {
    viewSel.value = savedView();
    applyView(viewSel.value);
    viewSel.addEventListener("change", () => applyView(viewSel.value));
  }
  // Re-reads the archive half of the graph first: the answer depends on it, and the
  // server side is a cached index, so asking again is cheap.
  el("gallerySourceFilter")?.addEventListener("change", async () => { await loadArchiveRefs(); await refresh(); });
  let timer = null;
  el("gallerySearch")?.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(refresh, 250);
  });
}
