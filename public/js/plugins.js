// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Xiuwen Zheng

// The page half of the plugin system (server half: server/plugins.js). Loads each
// enabled plugin's client.js and hands it the api built in makeApi() — the only thing a
// plugin's page code may rely on. What plugins register lives in plugin-registry.js.
//
// A plugin's chat bubbles are ordinary messages with an extra field:
//   { id, role: "assistant", content, plugin: { id, type, data } }
// `content` must always read well on its own: it is what shows when the plugin is off
// or missing, and what exports and archives carry. The plugin's renderer, when present,
// draws the bubble from `data` instead.
import { dom, state } from './state.js';
import { t, getUILanguage } from './i18n.js';
import { genId, escapeHtml } from './utils.js';
import { markdownToHtml } from './markdown.js';
import { addCommand, addRenderer, removePluginEntries, pluginRendererFor, isReservedCommand,
         commandOwner, COMMAND_NAME_RE } from './plugin-registry.js';

let deps = { renderChat: () => {}, saveChat: () => {}, getTab: () => null };
export function setPluginDeps(d) { deps = { ...deps, ...d }; }

let listing = { dir: "", local: true, plugins: [] };
const active = new Map();      // id -> { info, mod }
const loadErrors = new Map();  // id -> message (page-side failures; the server reports its own)

export function pluginListing() { return listing; }
export function pluginPageError(id) { return loadErrors.get(id) || ""; }

// A plugin's own strings: its i18n.json, same fallback chain as t().
function pluginT(info, key, vars) {
  const lang = getUILanguage();
  const table = info.i18n || {};
  let s = table[lang]?.[key];
  if (s === undefined && lang === "zh-Hant") s = table.zh?.[key];
  if (s === undefined) s = table.en?.[key];
  if (s === undefined) return key;
  if (vars) for (const [k, v] of Object.entries(vars)) s = s.replaceAll(`\${${k}}`, v);
  return s;
}

export function pluginLabel(info, field = "name") {
  const v = info[field] || {};
  const lang = getUILanguage();
  return v[lang] ?? (lang === "zh-Hant" ? v.zh : undefined) ?? v.en ?? info.id;
}

function findMessage(msgId) {
  for (const tab of state.tabs) {
    const index = (tab.messages || []).findIndex((m) => m && m.id === msgId);
    if (index >= 0) return { tab, index, message: tab.messages[index] };
  }
  return null;
}

// Redraw one bubble in place (the whole chat when it isn't on screen as its own node).
function refreshBubble(msgId) {
  const hit = findMessage(msgId);
  if (!hit || hit.tab.id !== state.activeTabId) return;
  const el = document.querySelector(`.message[data-msg-id="${CSS.escape(msgId)}"]`);
  if (!el || !applyPluginRenderer(el, hit.message, hit.index)) deps.renderChat();
}

function makeApi(info) {
  const id = info.id;
  return Object.freeze({
    id,
    t: (key, vars) => pluginT(info, key, vars),
    lang: () => getUILanguage(),
    url: (sub = "") => `/api/plugins/${id}/${sub}`,
    fetch: (sub = "", opts) => fetch(`/api/plugins/${id}/${sub}`, opts),

    // { name: "/browse", desc: "i18n key", run: async (ctx) => {} }
    registerCommand({ name, desc, run }) {
      if (!COMMAND_NAME_RE.test(name || "")) throw new Error(`invalid command name "${name}"`);
      if (isReservedCommand(name)) throw new Error(`${name} is a built-in command`);
      const owner = commandOwner(name);
      if (owner && owner !== id) throw new Error(`${name} is already taken by plugin "${owner}"`);
      if (typeof run !== "function") throw new Error(`${name}: run must be a function`);
      addCommand({ pluginId: id, name, desc: () => pluginT(info, desc || name), run });
    },
    // fn(el, data, message, index): fill `el` (the bubble's body) from message.plugin.data.
    registerRenderer(type, fn) {
      if (typeof fn !== "function") throw new Error("renderer must be a function");
      addRenderer(id, String(type), fn);
    },

    chat: Object.freeze({
      activeTabId: () => state.activeTabId,
      // The model picked in the chat's model dropdown (what an ordinary reply would use).
      currentModel: () => dom.modelSelect?.value || "",
      getTab: (tabId) => deps.getTab(tabId),
      findMessage: (msgId) => {
        const hit = findMessage(msgId);
        return hit ? { tabId: hit.tab.id, index: hit.index, message: hit.message } : null;
      },
      // Adds an assistant bubble owned by this plugin. at = index to insert at (resend),
      // default the end. Returns the stored message (its id is the handle for updates).
      addMessage(tabId, { content = "", type = "default", data = {} } = {}, { at = -1 } = {}) {
        const tab = deps.getTab(tabId);
        if (!tab) return null;
        const msg = { id: genId(), role: "assistant", content: String(content), timestamp: Date.now(), plugin: { id, type: String(type), data } };
        if (at >= 0 && at <= tab.messages.length) tab.messages.splice(at, 0, msg);
        else tab.messages.push(msg);
        deps.saveChat();
        if (tab.id === state.activeTabId) deps.renderChat();
        return msg;
      },
      // patch = { content?, data? } — data is merged shallowly. False when the bubble is
      // gone (deleted, or replaced by a resend): the plugin should stop updating it.
      updateMessage(msgId, patch = {}) {
        const hit = findMessage(msgId);
        if (!hit || hit.message.plugin?.id !== id) return false;
        if (patch.content !== undefined) hit.message.content = String(patch.content);
        if (patch.data) hit.message.plugin.data = { ...(hit.message.plugin.data || {}), ...patch.data };
        deps.saveChat();
        refreshBubble(msgId);
        return true;
      },
    }),

    ui: Object.freeze({ escapeHtml, markdownToHtml }),

    // The co-browsing Chrome (server/cdp.js): start it, or bring it to the front when it
    // already runs. Resolves { ok, already } or { error }.
    browser: Object.freeze({
      launch: () => fetch("/api/browser/launch", { method: "POST" }).then((r) => r.json()).catch((e) => ({ error: e.message })),
    }),
  });
}

async function activate(info) {
  try {
    if (info.style && !document.querySelector(`link[data-plugin="${CSS.escape(info.id)}"]`)) {
      const link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = info.style;
      link.dataset.plugin = info.id;
      document.head.appendChild(link);
    }
    const mod = await import(info.client);
    if (typeof mod.activate !== "function") throw new Error("client.js does not export activate(api)");
    await mod.activate(makeApi(info));
    active.set(info.id, { info, mod });
    loadErrors.delete(info.id);
    return true;
  } catch (e) {
    removePluginEntries(info.id);
    loadErrors.set(info.id, e?.message || String(e));
    console.warn(`[plugins] ${info.id}: failed to start in the page:`, e);
    return false;
  }
}

function deactivate(id) {
  const a = active.get(id);
  if (a && typeof a.mod.deactivate === "function") {
    try { a.mod.deactivate(); } catch (e) { console.warn(`[plugins] ${id}: deactivate failed:`, e); }
  }
  removePluginEntries(id);
  document.querySelector(`link[data-plugin="${CSS.escape(id)}"]`)?.remove();
  active.delete(id);
}

const shouldRun = (info) => info.enabled && info.available && !info.error && !!info.client;

export async function refreshPluginListing() {
  try {
    const res = await fetch("/api/plugins");
    if (res.ok) listing = await res.json();
  } catch { /* server unreachable: keep the last listing */ }
  return listing;
}

// Startup: load what is on. Never throws — a plugin must not be able to stop the app.
export async function initPlugins() {
  await refreshPluginListing();
  let any = false;
  for (const info of listing.plugins || []) if (shouldRun(info)) any = (await activate(info)) || any;
  if (any) deps.renderChat();   // bubbles drawn as text before their renderer arrived
}

// The Plugins dialog's switch. Resolves the server's fresh description of the plugin.
export async function setPluginEnabled(id, enabled) {
  const res = await fetch("/api/plugins/enable", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id, enabled }),
  });
  const info = await res.json();
  if (!res.ok) throw new Error(info.error || `HTTP ${res.status}`);
  listing.plugins = (listing.plugins || []).map((p) => (p.id === id ? info : p));
  if (active.has(id)) deactivate(id);
  if (shouldRun(info)) await activate(info);
  deps.renderChat();
  return info;
}

// ---- hooks called by chat.js ----

// Fresh send (no `resend`) or resend of the user bubble at `index`.
//   fresh:  the user bubble is added here, the plugin inserts its output after it.
//   resend: chat.js already dropped the old reply; output goes to index + 1.
export async function runPluginCommand(found, { tabId, content, image = null, resendIndex = -1 }) {
  const tab = deps.getTab(tabId);
  if (!tab) return;
  const info = active.get(found.entry.pluginId)?.info;
  const name = info ? pluginLabel(info) : found.entry.pluginId;
  let userMsg;
  if (resendIndex >= 0) userMsg = tab.messages[resendIndex];
  else {
    userMsg = { id: genId(), role: "user", content, timestamp: Date.now() };
    tab.messages.push(userMsg);
  }
  if (!userMsg.id) userMsg.id = genId();
  const at = tab.messages.indexOf(userMsg) + 1;
  const fail = (text) => {
    tab.messages.splice(Math.min(at, tab.messages.length), 0, { role: "assistant", content: text, timestamp: Date.now() });
    deps.saveChat();
    if (tab.id === state.activeTabId) deps.renderChat();
  };
  deps.saveChat();
  if (tab.id === state.activeTabId) deps.renderChat();
  if (tab.vault && !info?.vaultSafe) { fail(t("plugins_vaultBlocked", { name })); return; }
  try {
    await found.entry.run({ args: found.args, content, tabId: tab.id, userMessageId: userMsg.id, insertAt: at,
                            resend: resendIndex >= 0, image });
  } catch (e) {
    console.warn(`[plugins] ${found.entry.name} failed:`, e);
    fail(`⚠️ ${t("plugins_commandFailed", { name, msg: e?.message || String(e) })}`);
  }
}

// renderChat: let the owning plugin draw the bubble. False (bubble keeps its text) when
// the plugin is off, missing, or its renderer throws.
export function applyPluginRenderer(el, message, index) {
  const fn = pluginRendererFor(message);
  if (!fn) return false;
  const body = el.querySelector(":scope > .markdownBody");
  if (!body) return false;
  try {
    body.innerHTML = "";
    fn(body, message.plugin.data || {}, message, index);
    el.classList.add("pluginBubble");
    return true;
  } catch (e) {
    console.warn(`[plugins] ${message.plugin.id}: renderer failed:`, e);
    body.innerHTML = markdownToHtml(message.content || "");
    return false;
  }
}
