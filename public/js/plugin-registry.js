// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Xiuwen Zheng

// What the enabled plugins contribute to the page: slash commands and message renderers.
// Filled by plugins.js, read by i18n.js (the / popup) and chat.js (dispatch, rendering).
// No imports on purpose — i18n.js is imported by nearly every module, and a registry
// with dependencies would drag them into that graph.

const commands = new Map();    // "/name" -> { pluginId, name, desc: () => string, run }
const renderers = new Map();   // "<pluginId>:<type>" -> (el, data, message, index) => void

// Names the page already handles, with or without a line in the / popup. A plugin may
// not take one of these over.
const RESERVED = new Set(["/0", "/1", "/analyze", "/ask", "/clear", "/compact", "/doc", "/imagine",
  "/memory", "/note", "/remind", "/search", "/skill", "/sticky", "/title", "/tool", "/url", "/voice"]);

export const COMMAND_NAME_RE = /^\/[a-z][a-z0-9-]{1,31}$/;

export function isReservedCommand(name) {
  return RESERVED.has(name);
}

export function addCommand(entry) {
  commands.set(entry.name, entry);
}

export function commandOwner(name) {
  return commands.get(name)?.pluginId || "";
}

export function addRenderer(pluginId, type, fn) {
  renderers.set(`${pluginId}:${type}`, fn);
}

// A plugin turned off: everything it registered goes, its bubbles fall back to text.
export function removePluginEntries(pluginId) {
  for (const [k, c] of commands) if (c.pluginId === pluginId) commands.delete(k);
  for (const k of [...renderers.keys()]) if (k.startsWith(pluginId + ":")) renderers.delete(k);
}

// For the / popup: [{ name, desc }].
export function pluginCommandList() {
  return [...commands.values()].map((c) => {
    let desc = "";
    try { desc = String(c.desc() || ""); } catch { /* a broken description must not break the popup */ }
    return { name: c.name, desc };
  });
}

// "/browse buy milk" → { entry, args: "buy milk" }, or null when no plugin owns the word.
export function findPluginCommand(content) {
  const m = /^(\/[a-z][a-z0-9-]*)(?:\s+([\s\S]*))?$/.exec(String(content || "").trim());
  if (!m) return null;
  const entry = commands.get(m[1]);
  return entry ? { entry, args: (m[2] || "").trim() } : null;
}

export function pluginRendererFor(message) {
  const p = message && message.plugin;
  return (p && renderers.get(`${p.id}:${p.type}`)) || null;
}
