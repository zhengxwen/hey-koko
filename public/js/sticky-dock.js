// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Xiuwen Zheng

// Sticky notes — the UI: the dock docked right of the chat (grid column 4, like the
// highlights panel, squeezing the chat instead of covering it), the receipts a reply
// leaves in its bubble, the history/diff dialog, and "save this reply to a note".
// Data and protocol live in sticky.js / sticky-protocol.js.

import { getActiveTab, getTab, switchTab } from './tabs.js';
import { saveTabs } from './settings.js';
import { t, getUILanguage } from './i18n.js';
import { markdownToHtml, addBlockCopyButtons, highlightCodeBlocks, renderMermaidDiagrams, setBlockNoteHandler } from './markdown.js';
import { escapeHtml, formatTimestamp } from './utils.js';
import { openInlineEditor } from './inline-editor.js';
import * as S from './sticky.js';
import { lineDiff } from './sticky-protocol.js';

let deps = { renderChat: () => {}, saveChat: () => saveTabs(), retryReply: () => {} };
export function setStickyDockDeps(d) { Object.assign(deps, d); }

const OPEN_KEY = "heykoko-sticky-dock";
const WIDTH_KEY = "heykoko-sticky-dock-w";
const MIN_W = 260, MAX_W = 900, DEFAULT_W = 380;

let shell = null, dock = null, toggleBtn = null, toggleBadge = null;
let els = {};
let wantOpen = localStorage.getItem(OPEN_KEY) === "1";   // the user's last explicit choice
let emptyOpen = false;          // opened on a tab with no notes (resets on tab switch)
let editor = null;              // { id, finish } while a note is being edited
let pendingText = new Map();    // id -> text just committed, shown until the write lands
let conflict = null;            // { id, text } after a save that lost a race
let lastSig = "";
const seenRev = new Map();      // id -> rev last shown in the dock (for the ● dot)
let live = null;                // { id, tag, body, writing } — a reply is writing this note now

const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
function btn(cls, label, title, onClick) {
  const b = el("button", `stickyBtn ${cls || ""}`.trim(), label);
  b.type = "button";
  if (title) { b.title = title; b.setAttribute("aria-label", title); }
  if (onClick) b.addEventListener("click", (e) => { e.stopPropagation(); onClick(e); });
  return b;
}
const titleOf = (n) => (n && n.title) || t("sticky_untitled");

function ago(ts) {
  if (!ts) return "";
  const s = Math.round((Date.now() - ts) / 1000);
  const lang = getUILanguage();
  try {
    const rtf = new Intl.RelativeTimeFormat(lang === "en" ? "en" : lang === "zh-Hant" ? "zh-TW" : "zh-CN", { numeric: "auto" });
    if (s < 45) return rtf.format(0, "second");
    if (s < 3600) return rtf.format(-Math.round(s / 60), "minute");
    if (s < 86400) return rtf.format(-Math.round(s / 3600), "hour");
    if (s < 86400 * 30) return rtf.format(-Math.round(s / 86400), "day");
  } catch { /* old engine */ }
  return formatTimestamp(ts);
}
function whoOf(rec) {
  const a = rec.lastActor || rec.actor;
  if (a === "model") return rec.lastModel || rec.model || "AI";
  if (a === "restore") return t("sticky_byRestore");
  if (a === "revert") return t("sticky_byRevert");
  if (a === "import") return t("sticky_byImport");
  return t("sticky_byYou");
}

// ── Open / close ────────────────────────────────────────────────────────────────

const isOpen = () => !!shell?.classList.contains("stickyOpen");

function setOpen(on, { remember = true } = {}) {
  if (!shell) return;
  if (on) shell.classList.remove("hlOpen");   // one right-hand panel at a time
  shell.classList.toggle("stickyOpen", on);
  if (remember) { wantOpen = on; localStorage.setItem(OPEN_KEY, on ? "1" : "0"); }
  toggleBtn?.classList.toggle("isOn", on);
  toggleBtn?.setAttribute("aria-pressed", on ? "true" : "false");
}

export function openStickyDock(id) {
  const tab = getActiveTab();
  if (id && tab) { tab.stickyOpen = id; saveTabs(); }
  if (!S.tabStickyIds(tab).length) emptyOpen = true;
  setOpen(true);
  render(true);
}
export function closeStickyDock() { emptyOpen = false; setOpen(false); }

// ── Rendering ───────────────────────────────────────────────────────────────────

// Called at the end of every renderChat: cheap unless the active tab, its notes or the
// language changed. Never re-renders the body under an open editor.
export function syncStickyDock() {
  if (!dock) return;
  const tab = getActiveTab();
  const ids = S.tabStickyIds(tab);
  const sig = `${tab?.id}|${ids.join(",")}|${tab?.stickyOpen || ""}|${getUILanguage()}`;
  if (sig === lastSig) return;
  const tabChanged = !lastSig.startsWith(`${tab?.id}|`);
  lastSig = sig;
  if (tabChanged) {
    emptyOpen = false;
    if (editor) editor.finish("save");
    conflict = null;
    // Follow the user's last choice where there is something to show; a tab without
    // notes keeps the dock out of the way (the 🗒️ button opens it there too).
    setOpen(wantOpen && ids.length > 0, { remember: false });
    toggleBtn?.classList.toggle("isOn", isOpen());
  }
  render();
  if (ids.some((id) => !S.getSticky(id))) S.fetchStickies(ids).catch(() => {});
}

function activeId(tab) {
  const ids = S.tabStickyIds(tab);
  return ids.includes(tab?.stickyOpen) ? tab.stickyOpen : ids[0] || null;
}

function render(force = false) {
  if (!dock) return;
  const tab = getActiveTab();
  const ids = S.tabStickyIds(tab);
  // Badge on the composer toggle.
  if (toggleBadge) { toggleBadge.hidden = !ids.length; toggleBadge.textContent = String(ids.length); }
  if (!isOpen() && !force) return;

  els.title.textContent = t("sticky_dockTitle");
  els.addBtn.title = t("sticky_new");
  els.closeBtn.title = t("sticky_close");
  renderChips(tab, ids);
  const id = activeId(tab);
  if (!id) { renderEmpty(); return; }
  if (editor && editor.id === id) { renderBar(tab, id); return; }   // keep the editor alive
  renderBar(tab, id);
  renderBanner(id);
  renderBody(id);
}

function renderChips(tab, ids) {
  const box = els.chips;
  box.innerHTML = "";
  box.hidden = !ids.length;
  const active = activeId(tab);
  for (const id of ids) {
    const n = S.getSticky(id);
    const chip = btn("stickyChip" + (id === active ? " isActive" : "") + (n?.missing || n?.deleted ? " isGone" : ""),
      "", n && !n.missing ? titleOf(n) : id);
    chip.textContent = n && !n.missing ? titleOf(n) : "…";
    const unseen = n && !n.missing && n.lastActor === "model" && seenRev.has(id) && (seenRev.get(id) < n.rev);
    if (unseen && id !== active) chip.appendChild(el("span", "stickyDot", "●"));
    if (S.isStickyMuted(tab, id)) {
      chip.classList.add("isMuted");
      chip.title = `${chip.title} — ${t("sticky_mutedChip")}`;
      chip.appendChild(el("span", "stickyMutedTag", "🙈"));
    }
    // A chat's own note is the default and carries no mark; one saved to disk does.
    if (!S.isOwnSticky(id)) {
      chip.classList.add("isShared");
      chip.title = `${chip.title} — ${t("sticky_sharedChip")}`;
      chip.appendChild(el("span", "stickySharedTag", "💾"));
    }
    chip.addEventListener("click", () => { tab.stickyOpen = id; saveTabs(); render(); });
    chip.addEventListener("dblclick", () => startRename(id, chip));
    box.appendChild(chip);
  }
}

function renderEmpty() {
  els.bar.hidden = true;
  els.banner.hidden = true;
  const body = els.body;
  body.innerHTML = "";
  body.appendChild(el("p", "stickyEmpty", t("sticky_emptyTab")));
  const row = el("div", "stickyEmptyActions");
  row.appendChild(btn("stickyPrimary", t("sticky_new"), null, () => newNote()));
  row.appendChild(btn("", t("sticky_attachExisting"), null, () => toggleAddMenu(true)));
  body.appendChild(row);
}

function renderBar(tab, id) {
  const n = S.getSticky(id);
  const bar = els.bar;
  bar.hidden = false;
  bar.innerHTML = "";
  if (!n || n.missing) { bar.appendChild(el("span", "stickyMeta", n?.missing ? t("sticky_missing") : "…")); return; }
  const meta = el("span", "stickyMeta", t("sticky_metaBy", { rev: n.rev, who: whoOf(n), when: ago(n.updatedAt) }));
  meta.title = formatTimestamp(n.updatedAt);
  bar.appendChild(meta);
  const tools = el("span", "stickyTools");
  tools.appendChild(btn("", "✎", t("sticky_edit"), () => startEdit(id)));
  tools.appendChild(btn("", "🕘", t("sticky_history"), () => openHistory(id)));
  tools.appendChild(btn("", "📋", t("sticky_copy"), (e) => copyText(n.content || "", e.currentTarget)));
  const lock = btn(n.aiWritable === false ? "isOn" : "", n.aiWritable === false ? "🔒" : "🔓",
    t(n.aiWritable === false ? "sticky_lockOn" : "sticky_lockOff"),
    () => S.patchSticky(id, { aiWritable: n.aiWritable === false }).catch(() => {}));
  tools.appendChild(lock);
  const muted = S.isStickyMuted(tab, id);
  tools.appendChild(btn(muted ? "isOn" : "", muted ? "🙈" : "👁", t(muted ? "sticky_muteOff" : "sticky_muteOn"),
    () => S.setStickyMuted(tab, id, !muted)));
  tools.appendChild(btn("", "⋯", t("sticky_more"), (e) => openMoreMenu(id, e.currentTarget)));
  bar.appendChild(tools);
}

function renderBanner(id) {
  const b = els.banner;
  b.innerHTML = "";
  const n = S.getSticky(id);
  if (n?.deleted) {
    b.hidden = false;
    b.appendChild(el("span", "", t("sticky_deletedNote")));
    b.appendChild(btn("", t("sticky_restoreDeleted"), null, () => S.patchSticky(id, { deleted: false }).catch(() => {})));
    return;
  }
  if (!conflict || conflict.id !== id) { b.hidden = true; return; }
  b.hidden = false;
  b.appendChild(el("span", "", t("sticky_conflictBanner")));
  const c = conflict;
  b.appendChild(btn("", t("sticky_keepMine"), null, async () => {
    const cur = await S.fetchSticky(id);
    if (!cur) return;
    conflict = null;
    await saveUserText(id, c.text, cur.rev);
  }));
  b.appendChild(btn("", t("sticky_diff"), null, () => openDiff(t("sticky_diffTitle", { title: titleOf(n) }), S.getSticky(id)?.content || "", c.text)));
  b.appendChild(btn("", t("sticky_discardMine"), null, () => { conflict = null; render(); }));
}

function renderBody(id) {
  const body = els.body;
  const n = S.getSticky(id);
  body.innerHTML = "";
  if (!n) { body.appendChild(el("p", "stickyEmpty", "…")); return; }
  if (n.missing) { body.appendChild(el("p", "stickyEmpty", t("sticky_missing"))); return; }
  // While a reply is REWRITING this note, show the text as it arrives (it is written to
  // the note only when the reply finishes); an edit just gets the "editing" pill.
  const liveHere = live && live.id === id;
  const text = liveHere && live.tag === "sticky-write" ? live.body
    : pendingText.has(id) ? pendingText.get(id) : (n.content || "");
  if (liveHere) body.appendChild(el("div", "stickyLivePill", t(live.tag === "sticky-write" ? "sticky_liveWriting" : "sticky_liveEditing")));
  const view = el("div", "markdownBody stickyView" + (liveHere ? " isLive" : ""));
  // ▶ on a block in here tells the receipt which note and version it ran (markdown.js).
  view.dataset.stickyId = id;
  view.dataset.stickyRev = String(n.rev);
  view.dataset.stickyTitle = titleOf(n);
  if (text.trim()) {
    view.innerHTML = markdownToHtml(text);
  } else {
    view.appendChild(el("p", "stickyEmpty", t("sticky_emptyNote")));
  }
  view.addEventListener("dblclick", (e) => {
    if (e.target.closest("button, a, input") || (live && live.id === id)) return;
    startEdit(id);
  });
  body.appendChild(view);
  highlightCodeBlocks(view);
  try { renderMermaidDiagrams(view); } catch { /* mermaid absent */ }
  addBlockCopyButtons(view);   // 📋 on blocks, and ▶ on ```imagine blocks
  // A change the user has not looked at yet: flash once.
  const prev = seenRev.get(id);
  if (prev !== undefined && prev < n.rev && n.lastActor === "model") {
    view.classList.add("stickyFlash");
    setTimeout(() => view.classList.remove("stickyFlash"), 1600);
  }
  seenRev.set(id, n.rev);
}

// ── Editing (the same editor as a chat bubble's) ────────────────────────────────

function startEdit(id) {
  const n = S.getSticky(id);
  if (!n || n.missing || editor) return;
  const view = els.body.querySelector(".stickyView");
  if (!view) return;
  const baseRev = n.rev;
  let write = null;
  const handle = openInlineEditor(view, {
    original: n.content || "",
    className: "stickyEditor",
    autosize: false,
    onCommit: (next) => {
      pendingText.set(id, next);
      write = saveUserText(id, next, baseRev);
      return write;
    },
    onClose: () => {
      editor = null;
      S.setEditorFlusher(id, null);
      render();
    },
  });
  editor = { id, finish: handle.finish };
  // Before a reply's tags touch this note, save what is typed (click-outside rule).
  S.setEditorFlusher(id, () => handle.finish("save") || write);
}

async function saveUserText(id, text, baseRev) {
  try {
    const tab = getActiveTab();
    const w = await S.writeSticky(id, text, { baseRev, actor: "user", tabId: tab?.id || "" });
    if (w.conflict) conflict = { id, text };
  } catch (e) {
    conflict = { id, text };
    console.warn("[sticky] save failed:", e);
  } finally {
    pendingText.delete(id);
    render();
  }
}

function startRename(id, anchor) {
  const n = S.getSticky(id);
  if (!n || n.missing) return;
  const input = el("input", "stickyRename");
  input.value = n.title || "";
  input.placeholder = t("sticky_untitled");
  anchor.replaceWith(input);
  input.focus();
  input.select();
  let done = false;
  const finish = (keep) => {
    if (done) return;
    done = true;
    const v = input.value.trim();
    if (keep && v !== (n.title || "")) S.patchSticky(id, { title: v }).catch(() => {});
    render();
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); finish(true); }
    if (e.key === "Escape") { e.stopPropagation(); finish(false); }
  });
  input.addEventListener("blur", () => finish(true));
}

// ── Menus ───────────────────────────────────────────────────────────────────────

let openMenu = null;
function closeMenus() { openMenu?.remove(); openMenu = null; els.addMenu.hidden = true; }

function popover(anchor, items) {
  closeMenus();
  const m = el("div", "stickyMenu");
  for (const it of items) {
    if (!it) continue;
    const b = btn(`stickyMenuItem ${it.danger ? "isDanger" : ""}`, it.label, null, () => { closeMenus(); it.run(); });
    m.appendChild(b);
  }
  document.body.appendChild(m);
  const r = anchor.getBoundingClientRect();
  const w = m.offsetWidth;
  m.style.top = `${Math.round(r.bottom + 4)}px`;
  m.style.left = `${Math.round(Math.max(8, Math.min(window.innerWidth - w - 8, r.right - w)))}px`;
  openMenu = m;
  return m;
}

function openMoreMenu(id, anchor) {
  const tab = getActiveTab();
  const n = S.getSticky(id);
  const own = S.isOwnSticky(id);
  // An encrypted chat's note stays sealed: no "save to disk" (that file would be plain).
  const sealedNote = S.isVaultSticky(id);
  popover(anchor, [
    { label: t("sticky_rename"), run: () => { const chip = els.chips.querySelector(".stickyChip.isActive"); if (chip) startRename(id, chip); } },
    // This chat's own note: a copy beside it. (A shared note's "own copy" is the
    // conversion below, which keeps the history.)
    own && { label: t("sticky_duplicate"), run: async () => {
      const cur = await S.fetchSticky(id);
      if (!cur) return;
      const copy = await S.createSticky({ title: `${titleOf(cur)} ${t("sticky_copySuffix")}`.trim(), content: cur.content || "", actor: "user", tabId: tab?.id || "" });
      S.attachSticky(tab, copy.id);
    } },
    own && !sealedNote && !n?.deleted && { label: t("sticky_share"), run: async () => {
      try { await S.shareSticky(tab, id); } catch (e) { alert(t("sticky_convertFailed", { error: e.message })); }
      render(true);
    } },
    !own && !n?.deleted && { label: t("sticky_privatize"), run: async () => {
      const others = S.tabsUsing(id).filter((tb) => tb !== tab).length;
      if (!confirm(others ? t("sticky_privatizeCopyConfirm", { title: titleOf(n), n: others }) : t("sticky_privatizeConfirm", { title: titleOf(n) }))) return;
      try { await S.privatizeSticky(tab, id); } catch (e) { alert(t("sticky_convertFailed", { error: e.message })); }
      render(true);
    } },
    // A chat's own note cannot be taken off its chat (no other chat could attach it).
    !own && { label: t("sticky_detach"), run: () => S.detachSticky(tab, id) },
    { label: t("sticky_delete"), danger: true, run: async () => {
      const users = S.tabsUsing(id);
      if (!confirm(own ? t("sticky_deleteOwnConfirm", { title: titleOf(n) }) : t("sticky_deleteConfirm", { title: titleOf(n), n: users.length }))) return;
      await S.patchSticky(id, { deleted: true }).catch(() => {});
      for (const tb of users) S.detachSticky(tb, id);
    } },
  ]);
}

async function newNote(title = "") {
  const tab = getActiveTab();
  if (!tab) return null;
  const n = await S.createSticky({ title, content: "", actor: "user", tabId: tab.id });
  S.attachSticky(tab, n.id);
  emptyOpen = false;
  setOpen(true);
  render(true);
  return n;
}

async function toggleAddMenu(force) {
  const menu = els.addMenu;
  const show = force ?? menu.hidden;
  closeMenus();
  if (!show) return;
  menu.hidden = false;
  menu.innerHTML = "";
  menu.appendChild(btn("stickyPrimary stickyMenuNew", t("sticky_new"), null, () => { closeMenus(); newNote(); }));
  const tools = el("div", "stickyPickTools");
  const search = el("input", "stickySearch");
  search.type = "search";
  search.placeholder = t("sticky_searchPlaceholder");
  // Deleted notes are kept (soft delete): this switch lists them, and picking one
  // restores it and attaches it here.
  let showDeleted = false;
  const delBtn = btn("", `🗑 ${t("sticky_showDeleted")}`, t("sticky_showDeletedTip"), () => {
    showDeleted = !showDeleted;
    delBtn.classList.toggle("isOn", showDeleted);
    fill();
  });
  tools.append(search, delBtn);
  menu.appendChild(tools);
  const list = el("div", "stickyPickList");
  menu.appendChild(list);
  const fill = async () => {
    const tab = getActiveTab();
    const have = new Set(S.tabStickyIds(tab));
    const all = (await S.listStickies(search.value.trim(), { deleted: showDeleted, tabId: tab?.id || "" }))
      .filter((n) => !have.has(n.id) && (!showDeleted || n.deleted));
    list.innerHTML = "";
    if (!all.length) { list.appendChild(el("div", "stickyEmpty", t(showDeleted ? "sticky_noDeleted" : "sticky_noOthers"))); return; }
    for (const n of all.slice(0, 50)) {
      const row = btn(`stickyPickRow ${n.deleted ? "isDeleted" : ""}`.trim(), "", n.deleted ? t("sticky_restoreAttach") : null, async () => {
        closeMenus();
        if (n.deleted) await S.patchSticky(n.id, { deleted: false });
        await S.fetchStickies([n.id]);
        await S.attachStickyToTab(getActiveTab(), n.id);
        setOpen(true);
        render(true);
      });
      row.appendChild(el("span", "stickyPickTitle", `${S.isOwnSticky(n.id) ? "" : "💾 "}${titleOf(n)}`));
      row.appendChild(el("span", "stickyPickMeta", `${n.deleted ? `${t("sticky_deletedTag")} · ` : ""}v${n.rev} · ${ago(n.updatedAt)}`));
      list.appendChild(row);
    }
  };
  let timer = null;
  search.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(fill, 200); });
  search.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.stopPropagation(); closeMenus(); } });
  await fill();
  search.focus();
}

// ── Dialogs: diff, proposal, history ────────────────────────────────────────────

function modal(title, cls = "") {
  const back = el("div", "scanModalBackdrop stickyModalBack");
  const box = el("div", `scanModal stickyModal ${cls}`.trim());
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-modal", "true");
  const head = el("div", "scanModalHeader");
  head.appendChild(el("h3", "scanModalTitle", title));
  const x = btn("stickyIconBtn stickyModalClose", "×", t("sticky_close"), () => close());
  head.appendChild(x);
  box.appendChild(head);
  const body = el("div", "stickyModalBody");
  box.appendChild(body);
  back.appendChild(box);
  document.body.appendChild(back);
  const onKey = (e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } };
  document.addEventListener("keydown", onKey, true);
  back.addEventListener("mousedown", (e) => { if (e.target === back) close(); });
  function close() { document.removeEventListener("keydown", onKey, true); back.remove(); }
  return { box, body, close };
}

// The diff as lines, with long unchanged runs folded to "… N".
export function renderDiff(a, b) {
  const wrap = el("div", "stickyDiff");
  const d = lineDiff(a, b);
  if (!d.some((x) => x.t !== " ")) { wrap.appendChild(el("div", "stickyEmpty", t("sticky_noChanges"))); return wrap; }
  const CTX = 3;
  const keep = d.map((x, i) => x.t !== " " || d.slice(Math.max(0, i - CTX), i + CTX + 1).some((y) => y.t !== " "));
  for (let i = 0; i < d.length; i++) {
    if (!keep[i]) {
      let j = i;
      while (j < d.length && !keep[j]) j++;
      wrap.appendChild(el("div", "stickyDiffFold", `… ${j - i}`));
      i = j - 1;
      continue;
    }
    const x = d[i];
    const line = el("div", `stickyDiffLine ${x.t === "+" ? "isAdd" : x.t === "-" ? "isDel" : ""}`.trim());
    line.appendChild(el("span", "stickyDiffSign", x.t === " " ? " " : x.t));
    line.appendChild(el("span", "stickyDiffText", x.line || " "));
    wrap.appendChild(line);
  }
  return wrap;
}

function openDiff(title, a, b) {
  const m = modal(title, "stickyDiffModal");
  m.body.appendChild(renderDiff(a, b));
}

function openProposal(op) {
  const m = modal(t("sticky_proposalTitle", { title: op.title || S.getSticky(op.id)?.title || op.id || "" }), "stickyDiffModal");
  const pre = el("pre", "stickyProposal");
  pre.textContent = op.proposal || "";
  m.body.appendChild(pre);
}

async function openHistory(id) {
  const n = await S.fetchSticky(id);
  if (!n) return;
  const m = modal(t("sticky_histTitle", { title: titleOf(n) }), "stickyHistModal");
  const cols = el("div", "stickyHistCols");
  const list = el("div", "stickyHistList");
  const pane = el("div", "stickyHistPane");
  cols.append(list, pane);
  m.body.appendChild(cols);
  const revs = await S.stickyHistory(id);
  const cacheRev = new Map();
  const getRev = async (r) => {
    if (r <= 0) return { content: "" };
    if (!cacheRev.has(r)) cacheRev.set(r, await S.stickyRev(id, r));
    return cacheRev.get(r) || { content: "" };
  };
  let selected = null;
  const show = async (rec, vsCurrent = false) => {
    selected = rec;
    list.querySelectorAll(".stickyHistRow").forEach((r) => r.classList.toggle("isSelected", +r.dataset.rev === rec.rev));
    pane.innerHTML = "";
    const head = el("div", "stickyHistPaneHead");
    head.appendChild(el("span", "stickyHistPaneTitle", vsCurrent ? t("sticky_histVsCurrent") : t("sticky_histChanges")));
    const actions = el("span", "stickyTools");
    if (rec.rev !== n.rev) {
      actions.appendChild(btn("", vsCurrent ? t("sticky_histChanges") : t("sticky_histVsCurrent"), null, () => show(rec, !vsCurrent)));
      actions.appendChild(btn("stickyPrimary", t("sticky_histRestore"), null, async () => {
        const cur = await S.fetchSticky(id);
        await S.restoreSticky(id, rec.rev, { actor: "restore", baseRev: cur?.rev, tabId: getActiveTab()?.id || "" });
        m.close();
        render();
      }));
    }
    const src = findSourceReply(id, rec);
    if (src) actions.appendChild(btn("", t("sticky_histSource"), null, () => { m.close(); jumpTo(src); }));
    head.appendChild(actions);
    pane.appendChild(head);
    const cur = await getRev(rec.rev);
    const other = vsCurrent ? { content: S.getSticky(id)?.content || "" } : await getRev(rec.rev - 1);
    pane.appendChild(vsCurrent ? renderDiff(cur.content, other.content) : renderDiff(other.content, cur.content));
  };
  for (const r of revs) {
    const row = btn("stickyHistRow", "", null, () => show(r));
    row.dataset.rev = String(r.rev);
    const top = el("div", "stickyHistTop");
    top.appendChild(el("b", "", `v${r.rev}`));
    top.appendChild(el("span", "", whoOf(r)));
    if (r.rev === n.rev) top.appendChild(el("span", "stickyHistTag", t("sticky_histCurrent")));
    top.appendChild(el("span", "stickyHistWhen", ago(r.ts)));
    row.appendChild(top);
    const sub = r.summary || (r.fromRev ? t("sticky_histRestoredFrom", { rev: r.fromRev }) : "");
    if (sub) row.appendChild(el("div", "stickyHistSub", sub));
    row.title = formatTimestamp(r.ts);
    list.appendChild(row);
  }
  if (revs[0]) show(revs[0]);
}

// The bubble whose reply produced revision `rec` of note `id`, if its tab is open.
function findSourceReply(id, rec) {
  if (rec.actor !== "model" || !rec.tabId) return null;
  const tab = getTab(rec.tabId);
  if (!tab) return null;
  const index = tab.messages.findIndex((m) => (m.stickyOps || []).some((o) => o.id === id && o.toRev === rec.rev));
  return index >= 0 ? { tabId: tab.id, index } : null;
}
function jumpTo({ tabId, index }) {
  if (getActiveTab()?.id !== tabId) switchTab(tabId);
  requestAnimationFrame(() => {
    const target = document.querySelector(`#messages [data-msg-index="${index}"]`);
    const scroller = document.querySelector("#messages");
    if (!target || !scroller) return;
    // Not scrollIntoView: it scrolls every scrollable ancestor (see gallery notes).
    scroller.scrollTo({ top: Math.max(0, target.offsetTop - scroller.clientHeight / 3), behavior: "smooth" });
    target.classList.add("stickyJump");
    setTimeout(() => target.classList.remove("stickyJump"), 1600);
  });
}

async function copyText(text, button) {
  try { await navigator.clipboard.writeText(text); } catch {
    const ta = el("textarea");
    ta.value = text;
    ta.style.cssText = "position:fixed;top:-9999px";
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); } catch {}
    ta.remove();
  }
  if (button) { const was = button.textContent; button.textContent = "✓"; setTimeout(() => { button.textContent = was; }, 1100); }
}

// ── Receipts in a reply bubble ──────────────────────────────────────────────────

export function renderStickyReceipts(item, msg, index) {
  const ops = msg.stickyOps || [];
  if (!ops.length && !msg.stickyClaim) return;
  const box = el("div", "stickyReceipts");
  for (const op of ops) box.appendChild(receiptRow(op, msg, index));
  if (msg.stickyClaim) {
    const row = el("div", "stickyReceipt isWarn");
    row.appendChild(el("span", "stickyRcptText", `⚠️ ${t("sticky_claim")}`));
    row.appendChild(btn("stickyRcptBtn", t("sticky_retry"), null, () => deps.retryReply(index)));
    box.appendChild(row);
  }
  const body = item.querySelector(":scope > .markdownBody");
  if (body) item.insertBefore(box, body);
  else item.appendChild(box);
  if (!body) item.classList.add("stickyOnly");
}

function receiptRow(op, msg, index) {
  const ok = op.status === "applied" || op.status === "unchanged";
  const row = el("div", `stickyReceipt ${ok ? "" : "isWarn"}`.trim());
  const name = op.title || S.getSticky(op.id)?.title || "";
  const link = btn("stickyRcptName", `${ok ? "🗒️" : "⚠️"} «${name || t("sticky_untitled")}»`, null, () => {
    const tab = getActiveTab();
    if (op.id && !S.tabStickyIds(tab).includes(op.id)) return;
    openStickyDock(op.id);
  });
  row.appendChild(link);
  const say = (s) => row.appendChild(el("span", "stickyRcptText", s));
  const act = (label, fn) => row.appendChild(btn("stickyRcptBtn", label, null, fn));
  const tabId = getActiveTab()?.id;

  if (op.status === "applied") {
    say(op.op === "new" ? t("sticky_rcptNew") : t("sticky_rcptRevs", { from: op.fromRev, to: op.toRev }));
    if (op.added || op.removed) row.appendChild(el("span", "stickyRcptStats", `+${op.added || 0} −${op.removed || 0}`));
    if (op.undone) { say(`· ${t("sticky_undone")}`); return row; }
    act(t("sticky_diff"), async () => {
      const [a, b] = await Promise.all([op.fromRev ? S.stickyRev(op.id, op.fromRev) : { content: "" }, S.stickyRev(op.id, op.toRev)]);
      openDiff(t("sticky_diffTitle", { title: name }), a?.content || "", b?.content || "");
    });
    if (op.op !== "new") act(t("sticky_undo"), async () => {
      const cur = await S.fetchSticky(op.id);
      if (!cur || cur.missing) return;
      if (cur.rev !== op.toRev && !confirm(t("sticky_undoLater", { n: cur.rev - op.toRev, rev: op.fromRev }))) return;
      const r = await S.undoStickyOp(op, tabId);
      if (!r?.error) { op.undone = true; deps.saveChat(); deps.renderChat(); }
    });
    return row;
  }
  if (op.status === "unchanged") { say(t("sticky_rcptUnchanged")); return row; }
  if (op.status === "conflict") {
    if (op.resolved) { say(op.resolved === "ai" ? t("sticky_useAi") : t("sticky_keepCurrent")); return row; }
    say(t("sticky_rcptConflict"));
    act(t("sticky_diff"), async () => {
      const cur = await S.fetchSticky(op.id);
      openDiff(t("sticky_diffTitle", { title: name }), cur?.content || "", op.proposal || "");
    });
    act(t("sticky_useAi"), async () => {
      const r = await S.acceptStickyProposal(op, tabId, msg.replyModel);
      if (r && !r.conflict && !r.error) { op.resolved = "ai"; deps.saveChat(); deps.renderChat(); }
    });
    act(t("sticky_keepCurrent"), () => { op.resolved = "kept"; delete op.proposal; deps.saveChat(); deps.renderChat(); });
    return row;
  }
  say(op.status === "incomplete" ? t("sticky_rcptIncomplete")
    : op.status === "aborted" ? t("sticky_rcptAborted")
    : t(`sticky_fail_${op.error || "server"}`));
  if (op.proposal) act(t("sticky_showProposal"), () => openProposal(op));
  return row;
}

// ── "Save this reply to a note" (for a model that didn't use the tags) ──────────

export function openSaveToNoteMenu(anchor, index) {
  const tab = getActiveTab();
  const msg = tab?.messages?.[index];
  if (!msg) return;
  openSaveTextMenu(anchor, S.stickyDisplayText(msg.content || "").trim());
}

// New note / append / replace with `text` — for a whole reply or one code block.
export function openSaveTextMenu(anchor, text) {
  const tab = getActiveTab();
  if (!tab || !text) return;
  // Title: the text's first heading, else its first line (a code block: its first code
  // line), shortened.
  const lines = text.split("\n").filter((l) => l.trim() && !/^\s*```/.test(l));
  const title = (text.match(/^\s*#{1,6}\s+(.+)$/m)?.[1] || lines[0] || "")
    .replace(/[*_`#>]/g, "").trim().slice(0, 40);
  const items = [{ label: t("sticky_saveNew"), run: async () => {
    const n = await S.createSticky({ title, content: text, actor: "user", tabId: tab.id });
    S.attachSticky(tab, n.id);
    setOpen(true);
    render(true);
  } }];
  for (const n of S.liveStickies(tab)) {
    items.push({ label: t("sticky_saveAppend", { title: titleOf(n) }), run: async () => {
      const cur = await S.fetchSticky(n.id);
      if (!cur) return;
      await S.writeSticky(n.id, `${(cur.content || "").replace(/\s+$/, "")}${cur.content ? "\n\n" : ""}${text}`, { baseRev: cur.rev, actor: "user", tabId: tab.id });
      openStickyDock(n.id);
    } });
    items.push({ label: t("sticky_saveReplace", { title: titleOf(n) }), run: async () => {
      const cur = await S.fetchSticky(n.id);
      if (!cur) return;
      await S.writeSticky(n.id, text, { baseRev: cur.rev, actor: "user", tabId: tab.id });
      openStickyDock(n.id);
    } });
  }
  popover(anchor, items);
}

// ── /sticky [title] ─────────────────────────────────────────────────────────────

export async function handleStickyCommand(arg) {
  const tab = getActiveTab();
  if (!tab) return;
  const title = String(arg || "").trim();
  if (title || !S.tabStickyIds(tab).length) { await newNote(title); return; }
  openStickyDock();
}

// Stream labels for sticky.js's marker text.
export function stickyStreamLabel(seg, title) {
  const name = title || t("sticky_untitled");
  if (!seg.incomplete) return t("sticky_streamDone", { title: name });
  if (seg.tag === "sticky-edit") return t("sticky_streamEditing", { title: name });
  return t(seg.tag === "sticky-new" ? "sticky_streamNew" : "sticky_streamWriting", { title: name, n: seg.body.length });
}

// ── Init ────────────────────────────────────────────────────────────────────────

export function initStickyDock() {
  shell = document.querySelector(".shell");
  if (!shell) return;
  dock = el("aside", "stickyDock");
  dock.id = "stickyDock";
  dock.setAttribute("aria-label", t("sticky_dockTitle"));
  const resizer = el("div", "stickyResizer");
  resizer.title = t("sticky_resize");
  const head = el("div", "stickyHead");
  const title = el("span", "stickyTitle", t("sticky_dockTitle"));
  const addBtn = btn("stickyIconBtn stickyAddBtn", "＋", t("sticky_new"), () => toggleAddMenu());
  const closeBtn = btn("stickyIconBtn stickyCloseBtn", "×", t("sticky_close"), () => closeStickyDock());
  head.append(title, addBtn, closeBtn);
  const addMenu = el("div", "stickyAddMenu");
  addMenu.hidden = true;
  addMenu.addEventListener("click", (e) => e.stopPropagation());
  const chips = el("div", "stickyChips");
  const bar = el("div", "stickyBar");
  const banner = el("div", "stickyBanner");
  banner.hidden = true;
  const body = el("div", "stickyBody");
  dock.append(resizer, head, addMenu, chips, bar, banner, body);
  shell.appendChild(dock);
  els = { title, addBtn, closeBtn, addMenu, chips, bar, banner, body };

  // Width: drag the left edge; remembered across sessions.
  const applyW = (w) => shell.style.setProperty("--sticky-w", `${Math.max(MIN_W, Math.min(MAX_W, w))}px`);
  applyW(Number(localStorage.getItem(WIDTH_KEY)) || DEFAULT_W);
  resizer.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    resizer.setPointerCapture(e.pointerId);
    const startX = e.clientX, startW = dock.getBoundingClientRect().width;
    document.body.classList.add("isResizingPanel");
    const move = (ev) => applyW(startW + (startX - ev.clientX));
    const up = () => {
      resizer.removeEventListener("pointermove", move);
      resizer.removeEventListener("pointerup", up);
      document.body.classList.remove("isResizingPanel");
      localStorage.setItem(WIDTH_KEY, String(Math.round(dock.getBoundingClientRect().width)));
    };
    resizer.addEventListener("pointermove", move);
    resizer.addEventListener("pointerup", up);
  });

  // The composer toggle, beside 🎨 and ✏️.
  const floats = document.querySelector(".composerFloatBtns");
  if (floats) {
    toggleBtn = el("button", "composerFloatBtn stickyToggle", "🗒️");
    toggleBtn.type = "button";
    toggleBtn.id = "stickyToggle";
    toggleBtn.title = t("sticky_toggle");
    toggleBtn.setAttribute("aria-pressed", "false");
    toggleBadge = el("span", "stickyToggleBadge");
    toggleBadge.hidden = true;
    toggleBtn.appendChild(toggleBadge);
    toggleBtn.addEventListener("click", () => (isOpen() ? closeStickyDock() : openStickyDock()));
    floats.appendChild(toggleBtn);
  }

  document.addEventListener("click", (e) => {
    if (openMenu && !openMenu.contains(e.target)) closeMenus();
    if (!els.addMenu.hidden && !els.addMenu.contains(e.target) && !e.target.closest(".stickyAddBtn, .stickyEmptyActions")) closeMenus();
  });
  // A reply writing a note: follow it live (sticky.js announces each streamed op).
  window.addEventListener(S.LIVE_EVENT, (e) => {
    const d = e.detail || {};
    if (d.end) { if (live) { live = null; render(); } return; }
    const tab = getActiveTab();
    if (!d.id || !S.tabStickyIds(tab).includes(d.id) || (d.tag !== "sticky-write" && d.tag !== "sticky-edit")) return;
    const first = !live || live.id !== d.id;
    live = d;
    if (!isOpen() || (editor && editor.id === d.id)) return;
    // Bring the note being written to the front (once, not on every token).
    if (first && activeId(tab) !== d.id) { tab.stickyOpen = d.id; renderChips(tab, S.tabStickyIds(tab)); renderBar(tab, d.id); }
    renderBody(d.id);
  });
  window.addEventListener(S.STICKY_EVENT, (e) => {
    const id = e.detail?.id;
    const tab = getActiveTab();
    if (!id || !S.tabStickyIds(tab).includes(id)) { render(); return; }
    // A reply just created a note for this tab: show it.
    if (!isOpen() && S.getSticky(id)?.lastActor === "model" && S.getSticky(id)?.revs === 1) { setOpen(true); }
    render();
  });
  S.connectStickyEvents();
  setBlockNoteHandler(({ text, anchor }) => openSaveTextMenu(anchor, text));
  window.addEventListener("focus", () => {
    const ids = S.tabStickyIds(getActiveTab());
    if (ids.length && isOpen()) S.fetchStickies(ids).catch(() => {});
  });
  syncStickyDock();
}

export function relocalizeStickyDock() {
  if (!dock) return;
  dock.setAttribute("aria-label", t("sticky_dockTitle"));
  if (toggleBtn) toggleBtn.title = t("sticky_toggle");
  lastSig = "";
  syncStickyDock();
}
