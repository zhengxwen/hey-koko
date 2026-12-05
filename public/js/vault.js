// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Xiuwen Zheng

// Encrypted chats in the browser (plan: encryption.md §4.1). The key never comes here:
// the server seals and opens (server/vault*.js); this module decides WHAT goes where.
//
// An encrypted tab is `tab.vault = true`. IndexedDB only ever holds its stub (settings.js
// vaultStub); the conversation is PUT to /api/vault/tabs/<id> and read back after an
// unlock. While locked the tab is "sealed": in state.tabs with its id and nothing else,
// so every module that walks state.tabs simply sees an empty chat.
//
// Locking (🔐 menu, idle, screen lock/sleep via the app shell, another device) ends
// with every encrypted tab sealed: unsaved edits are flushed first — the server accepts
// a write for a short grace window after a lock — and whatever still could not be saved
// is held in memory and written after the next unlock, never dropped.

import { dom, state } from './state.js';
import { t } from './i18n.js';
import { escapeHtml } from './utils.js';
import { serializeTab, saveTabs, saveTabsNow, setVaultSaveHook, syncPersonaEditable } from './settings.js';
import { getActiveTab, renderTabs, switchTab, createTab, updateLockedState, normalizeLoadedTab,
         forgetTabAttachments, isSealedTab, clearSelectedImage, clearSelectedFile, clearSelectedVideo,
         clearSelectedAudio } from './tabs.js';
import { resolvePersonaText } from './presets.js';

export { isSealedTab };

const MIN_PASSPHRASE = 8;
const TOUCH_EVERY_MS = 30 * 1000;
const SAVE_DEBOUNCE_MS = 600;
const IDLE_CHOICES = [5, 15, 30, 60, 240];

const deps = { renderChat: null };
export function setVaultDeps(d) { Object.assign(deps, d); }
const rerender = () => { try { deps.renderChat?.(); } catch (e) { console.error("[vault] render failed:", e); } };

export const vaultState = { known: false, configured: false, unlocked: false, idleMinutes: 15 };

// Edits that could not be saved before a lock (tabId → serialized tab). Written back
// after the next unlock.
const unsaved = new Map();
// Results of background jobs that finished while their tab was sealed (tabId → [{msgId, msg}]).
const heldPlacements = new Map();

// ---------------------------------------------------------------- server calls

async function call(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    cache: "no-store",
  });
  let data = null;
  try { data = await res.json(); } catch { /* empty body */ }
  return { status: res.status, ok: res.ok, data: data || {} };
}

async function refreshStatus() {
  const r = await call("GET", "/api/vault/status").catch(() => null);
  vaultState.serverOld = !!(r && serverTooOld(r));
  if (vaultState.serverOld) refreshButton();
  if (!r || !r.ok) return vaultState;
  vaultState.known = true;
  vaultState.configured = !!r.data.configured;
  vaultState.idleMinutes = r.data.idleMinutes || vaultState.idleMinutes;
  const was = vaultState.unlocked;
  vaultState.unlocked = !!r.data.unlocked;
  if (was && !vaultState.unlocked) await onLocked("status");
  else if (!was && vaultState.unlocked) await afterUnlock();
  refreshButton();
  return vaultState;
}

// ---------------------------------------------------------------- tab content

function applyComposer(tab) {
  if (tab !== getActiveTab()) return;
  if (tab.personality) {
    dom.personalitySelect.value = tab.personality;
    dom.persona.value = tab.persona || resolvePersonaText(tab.personality);
    syncPersonaEditable();
  }
  dom.messageInput.value = tab.draft || "";
}

// Placeholders whose job is gone can't be resolved any more (restoreBgJobsOnLoad prunes
// them for open tabs; a sealed tab missed that pass).
function pruneOrphanPlaceholders(tab) {
  const live = new Set((state.bgJobs || []).map((j) => j.msgId));
  tab.messages = tab.messages.filter((m) => !(m && m.bgPlaceholder && !live.has(m.id)));
}

function fillTab(tab, content, rev) {
  for (const k of Object.keys(tab)) if (k !== "id" && k !== "vault") delete tab[k];
  Object.assign(tab, content, { id: tab.id, vault: true });
  if (!Array.isArray(tab.messages)) tab.messages = [];
  normalizeLoadedTab(tab);
  tab._vaultLoaded = true;
  tab._vaultRev = rev;
  tab._vaultSaved = JSON.stringify(serializeTab(tab));
}

function sealTab(tab) {
  if (tab._vaultLoaded) {
    const ser = serializeTab(tab);
    if (JSON.stringify(ser) !== tab._vaultSaved) unsaved.set(tab.id, { content: ser, rev: tab._vaultRev || 0 });
  }
  for (const k of Object.keys(tab)) if (k !== "id" && k !== "vault") delete tab[k];
  tab.title = "";
  tab.messages = [];
  tab.tags = [];
  forgetTabAttachments(tab.id);
}

function applyHeld(tab) {
  const held = heldPlacements.get(tab.id);
  if (!held) return false;
  heldPlacements.delete(tab.id);
  for (const { msgId, msg } of held) {
    const i = tab.messages.findIndex((m) => m && m.id === msgId);
    if (i >= 0) tab.messages[i] = msg; else tab.messages.push(msg);
  }
  return true;
}

/** Read every sealed tab back from the server. */
async function loadVaultTabs() {
  const sealed = state.tabs.filter(isSealedTab);
  if (!sealed.length) return;
  const ids = sealed.map((tb) => encodeURIComponent(tb.id)).join(",");
  const r = await call("GET", `/api/vault/tabs?ids=${ids}`);
  if (r.status === 423) { await onLocked("server"); return; }
  if (!r.ok) { console.warn("[vault] load failed:", r.data.error); return; }
  let changed = false;
  for (const rec of r.data.tabs || []) {
    const tab = state.tabs.find((tb) => tb.id === rec.id);
    if (!tab || !isSealedTab(tab)) continue;
    fillTab(tab, rec.tab, rec.rev);
    changed = true;
  }
  // A stub without a sealed copy: created and closed before its first save, or deleted
  // from another device. It is an empty encrypted chat from here on.
  for (const id of r.data.missing || []) {
    const tab = state.tabs.find((tb) => tb.id === id);
    if (tab && isSealedTab(tab)) { fillTab(tab, { title: t("tab_newChat"), messages: [] }, 0); changed = true; }
  }
  for (const b of r.data.broken || []) console.error(`[vault] encrypted chat ${b.id} could not be opened: ${b.error}`);
  for (const tab of state.tabs) {
    if (!tab.vault || !tab._vaultLoaded) continue;
    const u = unsaved.get(tab.id);
    if (u) {
      unsaved.delete(tab.id);
      const rev = tab._vaultRev;
      fillTab(tab, u.content, rev);
      tab._vaultSaved = "";   // newer than what the server holds → save it
    }
    pruneOrphanPlaceholders(tab);
    applyHeld(tab);
  }
  if (changed) {
    const active = getActiveTab();
    if (active?.vault) applyComposer(active);
    renderTabs();
    updateLockedState();
    rerender();
    saveTabs();   // writes back anything newer (unsaved / held results)
  }
}

// ---------------------------------------------------------------- saving

let saveTimer = null;
const chains = new Map();   // tabId → tail promise (one PUT per tab at a time)

function scheduleSave() {
  if (!state.tabs.some((tb) => tb.vault && tb._vaultLoaded)) return;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { saveTimer = null; flushSaves().catch(() => {}); }, SAVE_DEBOUNCE_MS);
}

/** Save every changed encrypted tab now. Resolves when all PUTs have settled. */
export function flushSaves() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  return Promise.all(state.tabs.filter((tb) => tb.vault && tb._vaultLoaded).map(saveTab));
}

function saveTab(tab) {
  const prev = chains.get(tab.id) || Promise.resolve();
  const next = prev.then(() => putTab(tab)).catch((e) => {
    console.error("[vault] save failed:", e);
    showSaveError(e.message || String(e));
  });
  chains.set(tab.id, next);
  return next;
}

let lastSaveError = "";
function showSaveError(msg) {
  // One alert per distinct failure, not one per keystroke-triggered retry.
  if (msg === lastSaveError) return;
  lastSaveError = msg;
  alert(t("vault_saveFailed", { msg }));
}

async function putTab(tab, { force = false } = {}) {
  if (!tab.vault || !tab._vaultLoaded) return;
  const content = serializeTab(tab);
  const json = JSON.stringify(content);
  if (!force && json === tab._vaultSaved) return;
  const r = await call("PUT", `/api/vault/tabs/${encodeURIComponent(tab.id)}`, { baseRev: tab._vaultRev || 0, tab: content });
  if (r.ok) {
    tab._vaultRev = r.data.rev;
    tab._vaultSaved = json;
    lastSaveError = "";
    return;
  }
  if (r.status === 409) { await resolveConflict(tab, r.data.rev); return; }
  if (r.status === 423) {
    // Locked and past the grace window: hold the edit, ask for the unlock.
    unsaved.set(tab.id, { content, rev: tab._vaultRev || 0 });
    window.dispatchEvent(new CustomEvent("hk-vault-unlock-request"));
    return;
  }
  throw new Error(r.data.error || `HTTP ${r.status}`);
}

// Another window (or the iPad) saved this chat since we read it.
async function resolveConflict(tab, headRev) {
  if (confirm(t("vault_conflict"))) {
    tab._vaultRev = headRev;
    await putTab(tab, { force: true });
    return;
  }
  const r = await call("GET", `/api/vault/tabs?ids=${encodeURIComponent(tab.id)}`);
  const rec = r.ok && (r.data.tabs || [])[0];
  if (!rec) return;
  fillTab(tab, rec.tab, rec.rev);
  if (tab === getActiveTab()) { applyComposer(tab); rerender(); }
  renderTabs();
}

// ---------------------------------------------------------------- lock / unlock

let events = null;
function startEvents() {
  stopEvents();
  try {
    events = new EventSource("/api/vault/events");
    events.onmessage = (e) => {
      let msg = null;
      try { msg = JSON.parse(e.data); } catch { return; }
      if (msg && msg.locked) { stopEvents(); onLocked(msg.reason || "server"); }
    };
  } catch { events = null; }
}
function stopEvents() { if (events) { try { events.close(); } catch { /* closed */ } events = null; } }

let lastTouch = 0;
function onActivity() {
  if (!vaultState.unlocked) return;
  const now = Date.now();
  if (now - lastTouch < TOUCH_EVERY_MS) return;
  lastTouch = now;
  call("POST", "/api/vault/touch").then((r) => { if (r.ok && r.data.unlocked === false) onLocked("idle"); }).catch(() => {});
}

async function afterUnlock() {
  vaultState.unlocked = true;
  lastTouch = Date.now();
  startEvents();
  refreshButton();
  await loadVaultTabs();
  window.dispatchEvent(new CustomEvent("hk-vault-unlocked"));
}

let locking = null;
/** Seal every encrypted tab in this window. `serverAlready`: the server has locked. */
function onLocked(reason = "server") {
  if (locking) return locking;
  locking = (async () => {
    stopEvents();
    vaultState.unlocked = false;
    const active = getActiveTab();
    const activeOpen = !!(active && active.vault && active._vaultLoaded);
    if (activeOpen) {
      active.draft = dom.messageInput.value;
      // A reply streaming into the chat being sealed: stop it (what arrived is kept). A
      // render keeps going — its result is held (holdPlacement) until the next unlock.
      try { state.currentAbortController?.abort(); } catch { /* done */ }
      await new Promise((r) => setTimeout(r, 80));
    }
    try { await flushSaves(); } catch { /* held in `unsaved` by sealTab below */ }
    for (const tab of state.tabs) if (tab.vault && tab._vaultLoaded) sealTab(tab);
    if (activeOpen) {
      dom.messageInput.value = "";
      clearSelectedImage(); clearSelectedFile(); clearSelectedVideo(); clearSelectedAudio();
    }
    renderTabs();
    updateLockedState();
    rerender();
    refreshButton();
    window.dispatchEvent(new CustomEvent("hk-vault-locked", { detail: { reason } }));
  })().finally(() => { locking = null; });
  return locking;
}

/** 🔐 → Lock now: save first (with a live session), then lock the server. */
export async function lockNow() {
  try { await flushSaves(); } catch { /* sealTab keeps what failed */ }
  await call("POST", "/api/vault/lock").catch(() => {});
  await onLocked("manual");
}

/** Resolve true once the vault is unlocked here (asks for setup or the passphrase). */
export async function ensureUnlocked() {
  if (!vaultState.known) await refreshStatus();
  if (vaultState.unlocked) return true;
  return vaultState.configured ? openUnlockDialog() : openSetupDialog();
}

// ---------------------------------------------------------------- dialogs

function dialogShell(cls, title, bodyHtml, footHtml) {
  const overlay = document.createElement("div");
  overlay.className = `zoteroImportOverlay vaultDlgOverlay ${cls}`;
  overlay.innerHTML = `
    <div class="zoteroImportDialog vaultDlg" role="dialog" aria-modal="true" aria-labelledby="vaultDlgTitle">
      <div class="zoteroImportHead">
        <span class="zoteroImportTitle" id="vaultDlgTitle">🔐 ${escapeHtml(title)}</span>
        <button type="button" class="zoteroImportClose vaultDlgClose" title="${escapeHtml(t("vault_close"))}">✕</button>
      </div>
      <div class="vaultDlgBody">${bodyHtml}</div>
      <div class="zoteroImportFoot vaultDlgFoot">${footHtml}</div>
    </div>`;
  document.body.appendChild(overlay);
  return overlay;
}

function modal(overlay, { onSubmit, firstInput }) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      document.removeEventListener("keydown", onKey, true);
      overlay.remove();
      resolve(v);
    };
    // While the recovery code is on screen the dialog can only be left through "Done".
    const pinned = () => overlay.dataset.pinned === "1";
    const onKey = (e) => {
      if (e.key === "Escape") { e.stopPropagation(); e.preventDefault(); if (!pinned()) finish(false); }
    };
    document.addEventListener("keydown", onKey, true);
    overlay.querySelector(".vaultDlgClose").addEventListener("click", () => finish(false));
    overlay.querySelectorAll("[data-cancel]").forEach((b) => b.addEventListener("click", () => finish(false)));
    overlay.addEventListener("mousedown", (e) => { if (e.target === overlay && !pinned()) finish(false); });
    const form = overlay.querySelector("form");
    if (form) {
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const btn = form.querySelector("button[type=submit]");
        if (btn) btn.disabled = true;
        try {
          const v = await onSubmit(overlay);
          if (v !== undefined) finish(v);
        } finally { if (btn && !done) btn.disabled = false; }
      });
    }
    const first = firstInput && overlay.querySelector(firstInput);
    if (first) setTimeout(() => first.focus(), 0);
  });
}

// 404/405 from a /api/vault route = the page is newer than the server still running (it
// serves page files from disk, but routes only exist after a restart). Say that.
const serverTooOld = (r) => r.status === 404 || r.status === 405;
const failText = (r) => (serverTooOld(r) ? t("vault_errServerOld") : t("vault_errGeneric", { msg: r.data.error || r.status }));
const errBox = (overlay, msg) => { const el = overlay.querySelector(".vaultDlgErr"); if (el) el.textContent = msg || ""; };
const passField = (name, label, auto) => `
  <label class="vaultDlgField"><span>${escapeHtml(label)}</span>
    <input type="password" name="${name}" autocomplete="${auto}" spellcheck="false"></label>`;

export function openSetupDialog() {
  if (document.querySelector(".vaultDlgOverlay")) return Promise.resolve(false);
  const overlay = dialogShell("vaultSetup", t("vault_setupTitle"), `
    <form class="vaultDlgForm" novalidate>
      <p class="vaultDlgText">${escapeHtml(t("vault_setupIntro"))}</p>
      <p class="vaultDlgWarn">${escapeHtml(t("vault_setupWarn"))}</p>
      ${passField("p1", t("vault_passphrase"), "new-password")}
      ${passField("p2", t("vault_passphraseAgain"), "new-password")}
      <p class="vaultDlgHint">${escapeHtml(t("vault_passphraseHint", { n: MIN_PASSPHRASE }))}</p>
      <p class="vaultDlgErr" role="alert"></p>
      <div class="vaultDlgBtns">
        <button type="button" class="secondary" data-cancel>${escapeHtml(t("vault_cancel"))}</button>
        <button type="submit">${escapeHtml(t("vault_create"))}</button>
      </div>
    </form>`, "");
  return modal(overlay, {
    firstInput: "input[name=p1]",
    onSubmit: async (ov) => {
      const p1 = ov.querySelector("input[name=p1]").value;
      const p2 = ov.querySelector("input[name=p2]").value;
      if (p1.normalize("NFC").length < MIN_PASSPHRASE) { errBox(ov, t("vault_errShort", { n: MIN_PASSPHRASE })); return undefined; }
      if (p1 !== p2) { errBox(ov, t("vault_errMismatch")); return undefined; }
      const r = await call("POST", "/api/vault/setup", { passphrase: p1 });
      if (!r.ok) { errBox(ov, failText(r)); return undefined; }
      ov.querySelectorAll("input").forEach((i) => { i.value = ""; });
      vaultState.known = true; vaultState.configured = true;
      await showRecoveryCode(ov, r.data.recoveryCode, t("vault_recoveryTitle"));
      await afterUnlock();
      return true;
    },
  });
}

// Swap the dialog body for the recovery code; resolves when the user confirms they saved it.
function showRecoveryCode(overlay, code, title) {
  overlay.dataset.pinned = "1";
  overlay.querySelector("#vaultDlgTitle").textContent = `🔐 ${title}`;
  overlay.querySelector(".vaultDlgClose").hidden = true;
  overlay.querySelector(".vaultDlgBody").innerHTML = `
    <p class="vaultDlgText">${escapeHtml(t("vault_recoveryIntro"))}</p>
    <div class="vaultRecovery"><code class="vaultRecoveryCode">${escapeHtml(code)}</code>
      <button type="button" class="secondary vaultDlgMini" data-copy>${escapeHtml(t("vault_copy"))}</button></div>
    <label class="checkboxLabel vaultDlgCheck"><input type="checkbox" data-saved> <span>${escapeHtml(t("vault_recoverySaved"))}</span></label>
    <div class="vaultDlgBtns"><button type="button" data-done disabled>${escapeHtml(t("vault_done"))}</button></div>`;
  return new Promise((resolve) => {
    const copy = overlay.querySelector("[data-copy]");
    copy.addEventListener("click", async () => {
      try { await navigator.clipboard.writeText(code); copy.textContent = t("vault_copied"); } catch { /* select manually */ }
    });
    const doneBtn = overlay.querySelector("[data-done]");
    overlay.querySelector("[data-saved]").addEventListener("change", (e) => { doneBtn.disabled = !e.target.checked; });
    doneBtn.addEventListener("click", () => resolve());
  });
}

let unlockOpen = null;
export function openUnlockDialog() {
  if (unlockOpen) return unlockOpen;
  if (document.querySelector(".vaultDlgOverlay")) return Promise.resolve(false);
  let useRecovery = false;
  const overlay = dialogShell("vaultUnlock", t("vault_unlockTitle"), `
    <form class="vaultDlgForm" novalidate>
      <label class="vaultDlgField"><span data-lbl>${escapeHtml(t("vault_passphrase"))}</span>
        <input type="password" name="secret" autocomplete="current-password" spellcheck="false"></label>
      <button type="button" class="vaultDlgLink" data-mode>${escapeHtml(t("vault_useRecovery"))}</button>
      <p class="vaultDlgErr" role="alert"></p>
      <div class="vaultDlgBtns">
        <button type="button" class="secondary" data-cancel>${escapeHtml(t("vault_cancel"))}</button>
        <button type="submit">${escapeHtml(t("vault_unlockBtn"))}</button>
      </div>
    </form>`, "");
  const input = overlay.querySelector("input[name=secret]");
  overlay.querySelector("[data-mode]").addEventListener("click", (e) => {
    useRecovery = !useRecovery;
    e.target.textContent = t(useRecovery ? "vault_usePassphrase" : "vault_useRecovery");
    overlay.querySelector("[data-lbl]").textContent = t(useRecovery ? "vault_recoveryCode" : "vault_passphrase");
    input.type = useRecovery ? "text" : "password";
    input.autocomplete = useRecovery ? "off" : "current-password";
    input.value = "";
    errBox(overlay, "");
    input.focus();
  });
  unlockOpen = modal(overlay, {
    firstInput: "input[name=secret]",
    onSubmit: async (ov) => {
      const secret = input.value;
      if (!secret) return undefined;
      const r = await call("POST", "/api/vault/unlock", useRecovery ? { recoveryCode: secret } : { passphrase: secret });
      if (r.status === 429) { errBox(ov, t("vault_errRetry", { s: Math.ceil((r.data.retryAfterMs || 0) / 1000) })); return undefined; }
      if (r.status === 401) { input.value = ""; errBox(ov, t(useRecovery ? "vault_errWrongRecovery" : "vault_errWrong")); return undefined; }
      if (!r.ok) { errBox(ov, failText(r)); return undefined; }
      input.value = "";
      await afterUnlock();
      return true;
    },
  }).finally(() => { unlockOpen = null; });
  return unlockOpen;
}

function openPassphraseDialog() {
  if (document.querySelector(".vaultDlgOverlay")) return;
  const overlay = dialogShell("vaultChange", t("vault_changeTitle"), `
    <form class="vaultDlgForm" novalidate>
      ${passField("cur", t("vault_current"), "current-password")}
      ${passField("p1", t("vault_new"), "new-password")}
      ${passField("p2", t("vault_newAgain"), "new-password")}
      <p class="vaultDlgHint">${escapeHtml(t("vault_passphraseHint", { n: MIN_PASSPHRASE }))}</p>
      <p class="vaultDlgErr" role="alert"></p>
      <div class="vaultDlgBtns">
        <button type="button" class="secondary" data-cancel>${escapeHtml(t("vault_cancel"))}</button>
        <button type="submit">${escapeHtml(t("vault_save"))}</button>
      </div>
    </form>`, "");
  modal(overlay, {
    firstInput: "input[name=cur]",
    onSubmit: async (ov) => {
      const cur = ov.querySelector("input[name=cur]").value;
      const p1 = ov.querySelector("input[name=p1]").value;
      const p2 = ov.querySelector("input[name=p2]").value;
      if (p1.normalize("NFC").length < MIN_PASSPHRASE) { errBox(ov, t("vault_errShort", { n: MIN_PASSPHRASE })); return undefined; }
      if (p1 !== p2) { errBox(ov, t("vault_errMismatch")); return undefined; }
      const r = await call("POST", "/api/vault/passphrase", { current: cur, next: p1 });
      if (r.status === 401) { errBox(ov, t("vault_errWrong")); return undefined; }
      if (r.status === 423) { errBox(ov, t("vault_needUnlock")); return undefined; }
      if (!r.ok) { errBox(ov, failText(r)); return undefined; }
      ov.querySelector(".vaultDlgBody").innerHTML = `<p class="vaultDlgText">${escapeHtml(t("vault_changed"))}</p>
        <div class="vaultDlgBtns"><button type="button" data-cancel>${escapeHtml(t("vault_done"))}</button></div>`;
      ov.querySelector("[data-cancel]").addEventListener("click", () => ov.querySelector(".vaultDlgClose").click());
      return undefined;
    },
  });
}

function openRecoveryDialog() {
  if (document.querySelector(".vaultDlgOverlay")) return;
  const overlay = dialogShell("vaultRecoveryNew", t("vault_recoveryNewTitle"), `
    <form class="vaultDlgForm" novalidate>
      <p class="vaultDlgText">${escapeHtml(t("vault_recoveryNewIntro"))}</p>
      ${passField("cur", t("vault_passphrase"), "current-password")}
      <p class="vaultDlgErr" role="alert"></p>
      <div class="vaultDlgBtns">
        <button type="button" class="secondary" data-cancel>${escapeHtml(t("vault_cancel"))}</button>
        <button type="submit">${escapeHtml(t("vault_generate"))}</button>
      </div>
    </form>`, "");
  modal(overlay, {
    firstInput: "input[name=cur]",
    onSubmit: async (ov) => {
      const r = await call("POST", "/api/vault/recovery", { current: ov.querySelector("input[name=cur]").value });
      if (r.status === 401) { errBox(ov, t("vault_errWrong")); return undefined; }
      if (r.status === 423) { errBox(ov, t("vault_needUnlock")); return undefined; }
      if (!r.ok) { errBox(ov, failText(r)); return undefined; }
      await showRecoveryCode(ov, r.data.recoveryCode, t("vault_recoveryNewTitle"));
      return true;
    },
  });
}

// ---------------------------------------------------------------- tab actions

export async function newEncryptedChat() {
  if (!(await ensureUnlocked())) return null;
  const tab = createTab(`${t("tab_newChat")} ${state.tabs.length + 1}`, [], dom.personalitySelect.value);
  tab.vault = true;
  tab._vaultLoaded = true;
  tab._vaultRev = 0;
  tab._vaultSaved = "";
  state.tabs.unshift(tab);
  switchTab(tab.id);   // saves: IndexedDB gets the stub, the server the sealed chat
  return tab;
}

export async function encryptTab(tab = getActiveTab()) {
  if (!tab || tab.vault) return false;
  if (!(await ensureUnlocked())) return false;
  if (!confirm(t("vault_encryptConfirm", { title: tab.title }))) return false;
  if (tab === getActiveTab()) tab.draft = dom.messageInput.value;
  tab.vault = true;
  tab._vaultLoaded = true;
  tab._vaultRev = 0;
  tab._vaultSaved = "";
  try {
    await putTab(tab);
  } catch (e) {
    console.error("[vault] encrypt failed:", e);
  }
  if (!tab._vaultRev) {
    // Not stored encrypted → keep it a plain tab rather than lose it.
    tab.vault = false;
    delete tab._vaultLoaded; delete tab._vaultRev; delete tab._vaultSaved;
    alert(t("vault_saveFailed", { msg: "" }));
    return false;
  }
  await saveTabsNow();   // IndexedDB: the plain copy becomes a stub
  window.dispatchEvent(new CustomEvent("hk-tab-encrypted", { detail: { tabId: tab.id } }));
  renderTabs();
  return true;
}

export async function decryptTab(tab = getActiveTab()) {
  if (!tab || !tab.vault) return false;
  if (isSealedTab(tab) && !(await ensureUnlocked())) return false;
  if (isSealedTab(tab)) return false;
  if (!confirm(t("vault_decryptConfirm", { title: tab.title }))) return false;
  await flushSaves();
  tab.vault = false;
  delete tab._vaultLoaded; delete tab._vaultRev; delete tab._vaultSaved;
  await saveTabsNow();
  await call("DELETE", `/api/vault/tabs/${encodeURIComponent(tab.id)}`).catch(() => {});
  window.dispatchEvent(new CustomEvent("hk-tab-decrypted", { detail: { tabId: tab.id } }));
  renderTabs();
  return true;
}

// ---------------------------------------------------------------- hooks for other modules

/**
 * A background job finished for a sealed tab (bg-jobs place()). Keep the bubble in memory
 * and put it in place after the next unlock. Returns true when it was held.
 */
export function holdPlacement(tabId, msgId, msg) {
  const tab = state.tabs.find((tb) => tb.id === tabId);
  if (!isSealedTab(tab)) return false;
  const list = heldPlacements.get(tabId) || [];
  list.push({ msgId, msg });
  heldPlacements.set(tabId, list);
  return true;
}

/** True while any encrypted tab's content is unknown here (it could reference anything). */
export const anySealedTab = () => state.tabs.some(isSealedTab);

/** Is this gallery URL an encrypted item? (The path says so; nothing else is needed.) */
export const isSealedMediaUrl = (url) => /\/api\/gallery\/(?:file|thumb)\/sealed\//.test(String(url || ""));

// Encrypted media shown somewhere the vault does not cover — a plain chat it was used in
// before it was encrypted, an archive preview. Locking has to take it off the screen
// too, and a re-render alone does not: the browser may paint the same URL again from
// its in-memory image cache without asking the server. So while locked, every <img> /
// <video> pointing at a sealed item loses its source (kept aside in data-sealed-src) and
// says what it is; an observer does the same to anything rendered later. The next
// unlock puts the sources back. A request that does go out while locked gets a 423,
// which the error listener turns into the same placeholder.
const SEALED_ATTRS = ["src", "poster"];
let lockObserver = null;

function hideSealedMedia(node) {
  if (!(node instanceof HTMLImageElement || node instanceof HTMLVideoElement)) return;
  let hit = false;
  for (const a of SEALED_ATTRS) {
    const v = node.getAttribute(a);
    if (!isSealedMediaUrl(v)) continue;
    node.dataset[a === "src" ? "sealedSrc" : "sealedPoster"] = v;
    node.removeAttribute(a);
    hit = true;
  }
  if (!hit) return;
  if (node instanceof HTMLVideoElement) { try { node.pause(); node.load(); } catch { /* detached */ } }
  node.classList.add("hkSealedMedia");
  node.title = t("vault_mediaLocked");
  if (node instanceof HTMLImageElement) node.alt = node.title;
}

function sweep(root) {
  if (root.nodeType !== 1) return;
  hideSealedMedia(root);
  for (const n of root.querySelectorAll("img, video")) hideSealedMedia(n);
}

function hideWhileLocked() {
  sweep(document.body);
  if (lockObserver) return;
  lockObserver = new MutationObserver((records) => {
    for (const r of records) {
      if (r.type === "attributes") hideSealedMedia(r.target);
      else for (const n of r.addedNodes) sweep(n);
    }
  });
  lockObserver.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: SEALED_ATTRS });
}

function showAfterUnlock() {
  lockObserver?.disconnect();
  lockObserver = null;
  for (const node of document.querySelectorAll(".hkSealedMedia")) {
    node.classList.remove("hkSealedMedia");
    node.removeAttribute("title");
    if (node.dataset.sealedPoster) { node.setAttribute("poster", node.dataset.sealedPoster); delete node.dataset.sealedPoster; }
    // Setting src again, even unchanged, loads it again (the 423 case).
    const src = node.dataset.sealedSrc || node.getAttribute("src");
    delete node.dataset.sealedSrc;
    if (src) node.setAttribute("src", src);
  }
}

function markLockedMedia() {
  document.addEventListener("error", (ev) => {
    const node = ev.target;
    if (!(node instanceof HTMLImageElement) || vaultState.unlocked || !isSealedMediaUrl(node.getAttribute("src"))) return;
    node.classList.add("hkSealedMedia");
    node.alt = node.title = t("vault_mediaLocked");
  }, true);
  window.addEventListener("hk-vault-locked", hideWhileLocked);
  window.addEventListener("hk-vault-unlocked", showAfterUnlock);
}

// The chat area of a sealed tab.
export function renderSealedChat(container) {
  const wrap = document.createElement("div");
  wrap.className = "vaultSealed";
  wrap.innerHTML = `
    <div class="vaultSealedIcon" aria-hidden="true">🔐</div>
    <div class="vaultSealedHead">${escapeHtml(t("vault_lockedHeading"))}</div>
    <p class="vaultSealedBody">${escapeHtml(t("vault_lockedBody"))}</p>
    <button type="button" class="vaultSealedBtn">${escapeHtml(t("vault_unlockBtn"))}</button>`;
  wrap.querySelector(".vaultSealedBtn").addEventListener("click", () => { ensureUnlocked(); });
  container.appendChild(wrap);
}

// ---------------------------------------------------------------- 🔐 button + menu

let btn = null;
function refreshButton() {
  if (!btn) return;
  const tip = vaultState.serverOld ? t("vault_errServerOld")
    : !vaultState.configured ? t("vault_btnSetup") : vaultState.unlocked ? t("vault_btnUnlocked") : t("vault_btnLocked");
  btn.title = tip;
  btn.setAttribute("aria-label", tip);
  btn.querySelector(".vaultBtnIcon").textContent = vaultState.unlocked ? "🔓" : "🔐";
  btn.classList.toggle("isUnlocked", vaultState.unlocked);
}

function closeMenu() { document.querySelector(".vaultMenu")?.remove(); }

function openMenu() {
  if (document.querySelector(".vaultMenu")) { closeMenu(); return; }
  const active = getActiveTab();
  const menu = document.createElement("div");
  menu.className = "tagContextMenu vaultMenu";
  const item = (act, label, extra = "") => `<button type="button" class="vaultMenuItem" data-act="${act}" ${extra}>${escapeHtml(label)}</button>`;
  const parts = [`<div class="tagMenuHeader">${escapeHtml(t("vault_menuTitle"))}</div>`];
  if (vaultState.serverOld) parts.push(`<div class="vaultMenuWarn">${escapeHtml(t("vault_errServerOld"))}</div>`);
  parts.push(item("new", "🔐 " + t("vault_menuNew")));
  if (active && !active.vault) parts.push(item("encrypt", t("vault_menuEncrypt")));
  if (active && active.vault) parts.push(item("decrypt", t("vault_menuDecrypt")));
  if (!vaultState.configured) parts.push(item("setup", t("vault_menuSetup")));
  else if (vaultState.unlocked) parts.push(item("lock", t("vault_menuLock")));
  else parts.push(item("unlock", t("vault_menuUnlock")));
  if (vaultState.configured && vaultState.unlocked) {
    parts.push(`<div class="vaultMenuSep"></div>`);
    parts.push(item("passphrase", t("vault_menuPassphrase")));
    parts.push(item("recovery", t("vault_menuRecovery")));
    const opts = IDLE_CHOICES.map((m) => `<option value="${m}" ${m === vaultState.idleMinutes ? "selected" : ""}>${escapeHtml(m >= 60 ? t("vault_hours", { n: m / 60 }) : t("vault_minutes", { n: m }))}</option>`).join("");
    const custom = IDLE_CHOICES.includes(vaultState.idleMinutes) ? "" : `<option value="${vaultState.idleMinutes}" selected>${escapeHtml(t("vault_minutes", { n: vaultState.idleMinutes }))}</option>`;
    parts.push(`<label class="vaultMenuIdle"><span>${escapeHtml(t("vault_menuAutoLock"))}</span><select data-idle>${custom}${opts}</select></label>`);
  }
  menu.innerHTML = parts.join("");
  document.body.appendChild(menu);
  // The button sits just above the composer, so the menu opens upward — and is kept
  // inside the window on the right, where the composer's buttons are.
  const r = btn.getBoundingClientRect();
  const m = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - m.width - 8))}px`;
  menu.style.top = `${Math.max(8, r.top - m.height - 4)}px`;
  menu.addEventListener("mousedown", (e) => e.stopPropagation());
  menu.addEventListener("click", async (e) => {
    const b = e.target.closest("[data-act]");
    if (!b) return;
    closeMenu();
    const act = b.dataset.act;
    if (act === "new") await newEncryptedChat();
    else if (act === "encrypt") await encryptTab();
    else if (act === "decrypt") await decryptTab();
    else if (act === "setup") await openSetupDialog();
    else if (act === "unlock") await openUnlockDialog();
    else if (act === "lock") await lockNow();
    else if (act === "passphrase") openPassphraseDialog();
    else if (act === "recovery") openRecoveryDialog();
  });
  menu.querySelector("[data-idle]")?.addEventListener("change", async (e) => {
    const r = await call("POST", "/api/vault/settings", { idleMinutes: Number(e.target.value) });
    if (r.ok) vaultState.idleMinutes = r.data.idleMinutes;
  });
  setTimeout(() => document.addEventListener("mousedown", closeMenu, { once: true }), 0);
}

export function relocalizeVault() { refreshButton(); }

// ---------------------------------------------------------------- init

export async function initVault() {
  setVaultSaveHook(scheduleSave);
  markLockedMedia();
  // Among the composer's small toggles, right of 🗒️ (sticky notes) — the user's call.
  const floats = document.querySelector(".composerFloatBtns");
  if (floats && !document.querySelector("#vaultBtn")) {
    btn = document.createElement("button");
    btn.id = "vaultBtn";
    btn.type = "button";
    btn.className = "composerFloatBtn vaultBtn";
    btn.innerHTML = `<span class="vaultBtnIcon">🔐</span>`;
    btn.addEventListener("click", (e) => { e.stopPropagation(); openMenu(); });
    const sticky = floats.querySelector("#stickyToggle");
    if (sticky) sticky.after(btn); else floats.appendChild(btn);
  }
  for (const ev of ["pointerdown", "keydown", "wheel", "touchstart"]) document.addEventListener(ev, onActivity, { passive: true, capture: true });
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") refreshStatus(); });
  window.addEventListener("hk-vault-unlock-request", () => { ensureUnlocked(); });
  window.addEventListener("hk-tab-closed", (e) => {
    const { tabId, vault } = e.detail || {};
    if (!vault) return;
    unsaved.delete(tabId);
    heldPlacements.delete(tabId);
    call("DELETE", `/api/vault/tabs/${encodeURIComponent(tabId)}`).catch(() => {});
  });
  refreshButton();
  await refreshStatus();
  // Opened while locked: hide encrypted media before the first render asks for it.
  if (vaultState.configured && !vaultState.unlocked) hideWhileLocked();
}

export const _test = { unsaved, heldPlacements, loadVaultTabs, onLocked, putTab, refreshStatus };
