// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Xiuwen Zheng

// Plugins: optional features that live OUTSIDE this repository, one directory each under
// <DATA_DIR>/plugins/<id>/ (usually a symlink into the separate hey-koko-plugins repo).
//
//   plugin.json   manifest — id (= directory name), name, description, permissions, …
//   server.js     optional: CommonJS factory (sdk) => ({ route, dispose })
//   client.js     optional: ES module exporting activate(api), loaded by public/js/plugins.js
//   client.css    optional: injected next to client.js
//   i18n.json     optional: { en: {...}, zh: {...}, "zh-Hant": {...} } UI strings
//
// The ONLY contract a plugin may rely on is the sdk built in makeSdk() here and the api
// built in public/js/plugins.js: plugins never require() hey-koko's internals, so those
// can change freely. Adding sdk fields is always fine; changing a signature means
// updating the plugin repo in step.
//
// Trust: a plugin runs inside this process with everything the server can do — Node has
// no per-module sandbox. The manifest's `permissions` are shown to the user when they
// turn a plugin on; they are a statement, not an enforcement. That is why every plugin
// starts OFF and is enabled one by one in the Plugins dialog (enabled ids are kept in
// <DATA_DIR>/plugins.json).
//
// Isolation is about failures, not privileges: a plugin whose manifest is bad, whose
// require() throws or whose route handler throws is reported (startup log + the
// dialog) and skipped. It never takes the server down.
//
// Remote clients: a plugin's routes and files answer only requests made on THIS machine
// unless its manifest says `"remote": true`. Requests through `tailscale serve` (the iPad)
// or a reverse proxy carry a non-loopback Host header and are refused.

const fs = require("fs");
const path = require("path");
const http = require("http");
const config = require("./config");
const { sendJson, readBody } = require("./utils");
const cdp = require("./cdp");

const PLUGINS_DIR = path.join(config.DATA_DIR, "plugins");
const PLUGIN_DATA_DIR = path.join(config.DATA_DIR, "plugin-data");
const ENABLED_FILE = path.join(config.DATA_DIR, "plugins.json");
const ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
// First path segment after /api/plugins/ that belongs to the core, not to a plugin.
const RESERVED_IDS = new Set(["enable"]);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

// id -> { id, dir, manifest, i18n, enabled, error, server, serverFiles }
const plugins = new Map();

const log = (...a) => console.log("[plugins]", ...a);
const warn = (...a) => console.warn("[plugins]", ...a);

// ---- enabled list ----

function readEnabled() {
  try {
    const j = JSON.parse(fs.readFileSync(ENABLED_FILE, "utf8"));
    return new Set(Array.isArray(j.enabled) ? j.enabled.filter((s) => typeof s === "string") : []);
  } catch { return new Set(); }
}

function writeEnabled() {
  const enabled = [...plugins.values()].filter((p) => p.enabled).map((p) => p.id).sort();
  // Ids that are enabled but not installed right now (plugin repo moved, a folder renamed)
  // keep their place, so putting the folder back brings the plugin back on.
  for (const id of readEnabled()) if (!plugins.has(id) && !enabled.includes(id)) enabled.push(id);
  const tmp = `${ENABLED_FILE}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify({ enabled }, null, 2) + "\n");
  fs.renameSync(tmp, ENABLED_FILE);
}

// ---- manifest ----

// A file named by the manifest must sit inside the plugin's own directory.
function ownFile(dir, rel, field) {
  if (rel === undefined) return undefined;
  if (typeof rel !== "string" || !rel || path.isAbsolute(rel)) throw new Error(`"${field}" must be a relative file name`);
  const abs = path.resolve(dir, rel);
  if (!abs.startsWith(dir + path.sep)) throw new Error(`"${field}" points outside the plugin folder`);
  if (!fs.statSync(abs, { throwIfNoEntry: false })?.isFile()) throw new Error(`"${field}": ${rel} not found`);
  return rel;
}

function localized(v, field) {
  if (typeof v === "string" && v.trim()) return { en: v };
  if (v && typeof v === "object" && typeof v.en === "string") return v;
  throw new Error(`"${field}" must be a string or an object with an "en" entry`);
}

function readManifest(dir, id) {
  let m;
  try { m = JSON.parse(fs.readFileSync(path.join(dir, "plugin.json"), "utf8")); }
  catch (e) { throw new Error(e.code === "ENOENT" ? "plugin.json not found" : `plugin.json: ${e.message}`); }
  if (m.id !== id) throw new Error(`plugin.json id "${m.id}" does not match the folder name "${id}"`);
  const perms = m.permissions === undefined ? [] : m.permissions;
  if (!Array.isArray(perms) || perms.some((p) => typeof p !== "string")) throw new Error(`"permissions" must be a list of strings`);
  const out = {
    id,
    name: localized(m.name, "name"),
    description: m.description === undefined ? { en: "" } : localized(m.description, "description"),
    permissions: perms,
    remote: m.remote === true,
    vaultSafe: m.vaultSafe === true,
    server: ownFile(dir, m.server, "server"),
    client: ownFile(dir, m.client, "client"),
    style: ownFile(dir, m.style, "style"),
    i18n: ownFile(dir, m.i18n, "i18n"),
  };
  if (!out.server && !out.client) throw new Error(`plugin.json names neither "server" nor "client"`);
  return out;
}

function readI18n(dir, rel) {
  if (!rel) return {};
  const j = JSON.parse(fs.readFileSync(path.join(dir, rel), "utf8"));
  if (!j || typeof j !== "object" || typeof j.en !== "object") throw new Error(`${rel} needs an "en" object`);
  return j;
}

// The stack frame inside the plugin's own files — the line its author has to look at.
function pluginFrame(err, dir) {
  const line = String(err && err.stack || "").split("\n").find((l) => l.includes(dir));
  return line ? ` (${line.trim().replace(/^at /, "")})` : "";
}

// ---- sdk ----

// Request made on this machine (not through tailscale serve / a reverse proxy).
function isLocalRequest(req) {
  let host = "";
  try { host = new URL(`http://${req.headers.host || ""}`).hostname; } catch { return false; }
  if (!LOOPBACK_HOSTS.has(host)) return false;
  return !req.headers["x-forwarded-for"] && !req.headers["x-forwarded-host"] && !req.headers["tailscale-user-login"];
}

// One chat turn through this server's own /api/chat (the same route the page uses), so a
// plugin talks to whichever backend the model name selects — Ollama, local OpenAI-style
// endpoints, cloud APIs, Claude — with the same message shape everywhere:
//   messages: [{ role: "system"|"user"|"assistant"|"tool", content, images?: [base64],
//                tool_calls?: [...], tool_name? }]   (images only on user turns)
// Resolves { content, thinking, tool_calls, promptTokens, outputTokens, ms }; rejects
// with the backend's error message. Whole replies only (stream:false): a plugin that
// wants token streaming can ask for it later.
function chat({ model, messages, tools, think, thinkEffort, temperature, maxTokens, numCtx, timeout, signal } = {}) {
  if (!model) return Promise.reject(new Error("chat: model is required"));
  const body = {
    model, messages: messages || [], stream: false, showThinking: true,
    ...(Array.isArray(tools) && tools.length ? { tools } : {}),
    ...(think === false ? { think: false } : {}),
    ...(thinkEffort ? { thinkEffort } : {}),
    options: {
      ...(typeof temperature === "number" ? { temperature } : {}),
      ...(maxTokens ? { num_predict: maxTokens } : {}),
      ...(numCtx ? { num_ctx: numCtx } : {}),
    },
    ...(timeout ? { timeout } : {}),
  };
  const t0 = Date.now();
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body));
    const req = http.request({
      host: "127.0.0.1", port: config.PORT, path: "/api/chat", method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": payload.length },
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let data = null;
        try { data = JSON.parse(text); } catch { /* fall through */ }
        if (!data) {
          // A backend may still answer NDJSON; take the last line that parses.
          const lines = text.split("\n").filter((l) => l.trim());
          for (let i = lines.length - 1; i >= 0 && !data; i--) { try { data = JSON.parse(lines[i]); } catch { /* keep looking */ } }
        }
        if (res.statusCode >= 400 || !data || data.error) {
          reject(new Error((data && (data.error || data.detail)) || `chat failed (HTTP ${res.statusCode})`));
          return;
        }
        const m = data.message || {};
        resolve({
          content: m.content || "", thinking: m.thinking || "", tool_calls: Array.isArray(m.tool_calls) ? m.tool_calls : [],
          promptTokens: data.prompt_eval_count || 0, outputTokens: data.eval_count || 0, ms: Date.now() - t0,
        });
      });
    });
    req.on("error", reject);
    req.setTimeout(0);
    if (signal) {
      const abort = () => { const e = new Error("aborted"); e.name = "AbortError"; req.destroy(e); };
      if (signal.aborted) { abort(); return; }
      signal.addEventListener("abort", abort, { once: true });
    }
    req.end(payload);
  });
}

// Server-sent events on an open response. The plugin keeps the returned object and
// calls send(); onClose fires when the browser goes away.
function sse(req, res) {
  res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", Connection: "keep-alive" });
  res.write(": ok\n\n");
  const closers = [];
  let open = true;
  const ping = setInterval(() => { if (open) res.write(": ping\n\n"); }, 20000);
  // Node 22: req "close" does not fire after the body was read — watch the response.
  res.on("close", () => { open = false; clearInterval(ping); for (const fn of closers) { try { fn(); } catch { /* ignore */ } } });
  return {
    send(event, data) { if (open) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); },
    close() { if (open) { open = false; clearInterval(ping); res.end(); } },
    onClose(fn) { closers.push(fn); },
    get open() { return open; },
  };
}

function makeSdk(p) {
  const dataDir = path.join(PLUGIN_DATA_DIR, p.id);
  const ensureDataDir = () => { fs.mkdirSync(dataDir, { recursive: true }); return dataDir; };
  const settingsFile = path.join(dataDir, "settings.json");
  return Object.freeze({
    id: p.id,
    dir: p.dir,
    dataDir,
    ensureDataDir,
    log: (...a) => console.log(`[plugin:${p.id}]`, ...a),
    warn: (...a) => console.warn(`[plugin:${p.id}]`, ...a),
    sendJson,
    readBody,
    isLocalRequest,
    sse,
    chat,
    settings: Object.freeze({
      read() { try { return JSON.parse(fs.readFileSync(settingsFile, "utf8")); } catch { return {}; } },
      write(obj) {
        ensureDataDir();
        const tmp = `${settingsFile}.tmp-${process.pid}`;
        fs.writeFileSync(tmp, JSON.stringify(obj || {}, null, 2) + "\n");
        fs.renameSync(tmp, settingsFile);
      },
    }),
    // The co-browsing Chrome's DevTools endpoint (server/cdp.js). Read helpers only;
    // input events are the plugin's own CDP commands.
    cdp: Object.freeze({
      base: () => config.BROWSER_CDP.cdpBase,
      listPageTargets: cdp.listPageTargets,
      evaluate: cdp.cdpEval,
      capture: cdp.cdpCapture,
      launchHint: cdp.LAUNCH_HINT,
    }),
  });
}

// ---- loading ----

// The plugin's own modules currently in require's cache: server.js and whatever it
// required from its folder.
function pluginModules(p) {
  return Object.keys(require.cache).filter((k) => k.startsWith(p.dir + path.sep));
}

function loadServer(p) {
  p.server = null;
  p.serverFiles = null;
  if (!p.manifest.server) return;
  const file = path.join(p.dir, p.manifest.server);
  // A disable-then-enable picks up the files as they are now — server.js and its helpers.
  for (const k of pluginModules(p)) delete require.cache[k];
  const mod = require(file);
  const api = typeof mod === "function" ? mod(makeSdk(p)) : mod;
  if (!api || typeof api !== "object") throw new Error("server.js must export a factory returning an object");
  if (api.route !== undefined && typeof api.route !== "function") throw new Error("route must be a function");
  p.server = api;
  p.serverFiles = new Map(pluginModules(p).map((f) => [f, fs.statSync(f, { throwIfNoEntry: false })?.mtimeMs || 0]));
}

// Any of the loaded server files changed on disk since it was loaded.
function serverChanged(p) {
  if (!p.serverFiles) return false;
  for (const [f, mtime] of p.serverFiles) {
    if ((fs.statSync(f, { throwIfNoEntry: false })?.mtimeMs || 0) !== mtime) return true;
  }
  return false;
}

function unloadServer(p) {
  const s = p.server;
  p.server = null;
  if (s && typeof s.dispose === "function") {
    try { s.dispose(); } catch (e) { warn(`${p.id}: dispose failed: ${e.message}`); }
  }
}

function scan() {
  let names = [];
  try { names = fs.readdirSync(PLUGINS_DIR); }
  catch (e) {
    // No folder = no plugins, silently. A dangling symlink (the plugin repo moved) is
    // worth a word: it is exactly the "why did my plugin disappear" case.
    if (e.code === "ENOENT" && fs.lstatSync(PLUGINS_DIR, { throwIfNoEntry: false })) warn(`${PLUGINS_DIR} is a broken link — no plugins loaded`);
    else if (e.code !== "ENOENT") warn(`${PLUGINS_DIR}: ${e.message}`);
    return;
  }
  const enabled = readEnabled();
  for (const id of names.sort()) {
    if (id.startsWith(".")) continue;
    const dir = path.join(PLUGINS_DIR, id);
    if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
    const p = { id, dir: fs.realpathSync(dir), manifest: null, i18n: {}, enabled: enabled.has(id), error: "", server: null, serverFiles: null };
    plugins.set(id, p);
    try {
      if (!ID_RE.test(id) || RESERVED_IDS.has(id)) throw new Error(`"${id}" is not a valid plugin id (lowercase letters, digits, dashes)`);
      p.manifest = readManifest(p.dir, id);
      p.i18n = readI18n(p.dir, p.manifest.i18n);
    } catch (e) { p.error = e.message; }
  }
}

function init() {
  try {
    scan();
    let on = 0;
    for (const p of plugins.values()) {
      if (p.error) { warn(`${p.id}: ${p.error} — skipped`); continue; }
      if (!p.enabled) continue;
      try { loadServer(p); on++; }
      catch (e) { p.error = `${e.message}${pluginFrame(e, p.dir)}`; warn(`${p.id}: failed to load: ${p.error}`); }
    }
    if (plugins.size) log(`${plugins.size} installed, ${on} on (${PLUGINS_DIR})`);
  } catch (e) { warn(`loading failed (${e.message}) — continuing without plugins`); }
}

function disposeAll() {
  for (const p of plugins.values()) if (p.server) unloadServer(p);
}

// ---- HTTP ----

function fileMtime(p, rel) {
  if (!rel) return 0;
  return fs.statSync(path.join(p.dir, rel), { throwIfNoEntry: false })?.mtimeMs || 0;
}

function describe(p, local) {
  const m = p.manifest || {};
  return {
    id: p.id,
    name: m.name || { en: p.id },
    description: m.description || { en: "" },
    permissions: m.permissions || [],
    remote: !!m.remote,
    vaultSafe: !!m.vaultSafe,
    enabled: p.enabled,
    error: p.error || "",
    // Off-machine page and a local-only plugin: listed, but the page must not load it.
    available: !p.error && (local || !!m.remote),
    client: m.client ? `/plugins/${p.id}/${m.client}?v=${Math.round(fileMtime(p, m.client))}` : "",
    style: m.style ? `/plugins/${p.id}/${m.style}?v=${Math.round(fileMtime(p, m.style))}` : "",
    hasServer: !!m.server,
    // Server code changed on disk after it was loaded: the page may already run the new
    // client.js against the old server code — say so instead of misbehaving quietly.
    restartNeeded: !!(p.enabled && p.server && serverChanged(p)),
    i18n: p.i18n || {},
  };
}

// GET /api/plugins → { dir, plugins: [...] }
function handleList(req, res) {
  const local = isLocalRequest(req);
  sendJson(res, 200, { dir: PLUGINS_DIR, local, plugins: [...plugins.values()].map((p) => describe(p, local)) });
}

// POST /api/plugins/enable { id, enabled } — takes effect at once on the server side.
async function handleEnable(req, res) {
  if (!isLocalRequest(req)) { sendJson(res, 403, { error: "Plugins can only be turned on or off on this computer." }); return; }
  let body = {};
  try { body = await readBody(req); } catch { sendJson(res, 400, { error: "invalid body" }); return; }
  const p = plugins.get(String(body.id || ""));
  if (!p) { sendJson(res, 404, { error: "no such plugin" }); return; }
  const want = body.enabled === true;
  if (want && p.manifest && !p.enabled) {
    p.enabled = true;
    p.error = "";
    try { loadServer(p); }
    catch (e) { p.error = `${e.message}${pluginFrame(e, p.dir)}`; warn(`${p.id}: failed to load: ${p.error}`); }
  } else if (!want && p.enabled) {
    p.enabled = false;
    unloadServer(p);
    if (p.manifest) p.error = "";   // a load error belongs to the attempt; a manifest error stays
  }
  try { writeEnabled(); } catch (e) { sendJson(res, 500, { error: `could not save ${ENABLED_FILE}: ${e.message}` }); return; }
  sendJson(res, 200, describe(p, true));
}

// Everything under /api/plugins/ and /plugins/. Returns true when the request was handled.
function handle(req, res) {
  const url = req.url.split("?")[0];
  if (url === "/api/plugins" && req.method === "GET") { handleList(req, res); return true; }
  if (url === "/api/plugins/enable" && req.method === "POST") { handleEnable(req, res); return true; }

  const api = url.match(/^\/api\/plugins\/([^/]+)(?:\/(.*))?$/);
  const file = !api && url.match(/^\/plugins\/([^/]+)\/(.+)$/);
  if (!api && !file) return false;
  const p = plugins.get(decodeURIComponent((api || file)[1]));
  if (!p || !p.enabled || p.error || !p.manifest) { sendJson(res, 404, { error: "plugin not available" }); return true; }
  if (!p.manifest.remote && !isLocalRequest(req)) { sendJson(res, 403, { error: "This plugin only works on the computer hey-koko runs on." }); return true; }

  if (file) { servePluginFile(p, file[2], res); return true; }

  if (!p.server || typeof p.server.route !== "function") { sendJson(res, 404, { error: "plugin has no server routes" }); return true; }
  const sub = api[2] || "";
  const fail = (e) => {
    warn(`${p.id}: route ${req.method} /${sub} failed: ${e && e.message}${pluginFrame(e, p.dir)}`);
    if (!res.headersSent) sendJson(res, 500, { error: `plugin error: ${e && e.message}` });
    else { try { res.end(); } catch { /* ignore */ } }
  };
  try {
    Promise.resolve(p.server.route(req, res, sub)).then((handled) => {
      if (handled === false && !res.headersSent) sendJson(res, 404, { error: "not found" });
    }, fail);
  } catch (e) { fail(e); }
  return true;
}

// Only the files the page needs: the client module (and anything it imports), styles,
// assets. Never the manifest's server file, never dotfiles, never outside the folder.
function servePluginFile(p, rel, res) {
  let decoded;
  try { decoded = decodeURIComponent(rel); } catch { sendJson(res, 400, { error: "bad path" }); return; }
  const abs = path.resolve(p.dir, decoded);
  const inside = abs.startsWith(p.dir + path.sep);
  const hidden = decoded.split("/").some((seg) => seg.startsWith("."));
  const isServer = p.manifest.server && abs === path.resolve(p.dir, p.manifest.server);
  if (!inside || hidden || isServer) { sendJson(res, 403, { error: "forbidden" }); return; }
  fs.readFile(abs, (err, data) => {
    if (err) { sendJson(res, 404, { error: "not found" }); return; }
    res.writeHead(200, {
      "Content-Type": config.MIME_TYPES[path.extname(abs).toLowerCase()] || "application/octet-stream",
      "Cache-Control": "no-cache, no-store, must-revalidate",
    });
    res.end(data);
  });
}

module.exports = { init, handle, disposeAll, _internal: { isLocalRequest, readManifest, plugins, PLUGINS_DIR, ENABLED_FILE } };
