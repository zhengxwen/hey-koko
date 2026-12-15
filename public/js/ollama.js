// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Xiuwen Zheng

// Ollama URL management and model loading
import { dom, state } from './state.js';
import { SETTINGS_KEY } from './constants.js';
import { t } from './i18n.js';
import { refreshTrackLabel } from './track-paint.js';
import { refreshBoxLabel } from './box-paint.js';
import { saveCurrentSettings } from './settings.js';
import { getBgWorkers, setBgWorkerStatus, MULTI_WORKERS_ENABLED } from './bg-jobs.js';
import { updateCloudBadge } from './avatar.js';
import { refreshModelMaxContext } from './context-meter.js';
import { initCamPicker, syncCamPicker } from './cam-picker.js';

// "http://127.0.0.1:11434" + "localhost" -> "127.0.0.1:11434 (localhost)".
// The hostname (reverse-DNS, from the server) is only appended when present.
function formatUrl(url, hostname) {
  const display = (url || "").replace(/^https?:\/\//, "");
  return hostname ? `${display} (${hostname})` : display;
}

// Pull the bare address back out of a urlDisplay element, dropping any
// " (hostname)" suffix that formatUrl appended, for use as an actual URL.
export function urlFromDisplay(el) {
  return (el?.textContent || "").replace(/\s*\(.*\)\s*$/, "").trim();
}

// Last server-side endpoint URLs this page has seen — lets the return-to-
// foreground refresh detect changes made from ANOTHER page/machine (the
// config is server-global but each page's dropdowns are load-time snapshots).
let knownUrls = null;

function updateUrlDisplay(data) {
  const { url, imageUrl, comfyUrl, hostname, imageHostname, comfyHostname } = data;
  knownUrls = { url, imageUrl: imageUrl || url, comfyUrl };
  dom.llmUrlDisplay.textContent = formatUrl(url, hostname);
  dom.imageUrlDisplay.textContent = formatUrl(imageUrl || url, imageHostname || (imageUrl ? "" : hostname));
  if (dom.comfyUrlDisplay) {
    dom.comfyUrlDisplay.textContent = formatUrl(comfyUrl || "http://127.0.0.1:8188", comfyHostname);
  }
}

function editOllamaUrl(type) {
  const displayEl =
    type === "comfy" ? dom.comfyUrlDisplay : type === "image" ? dom.imageUrlDisplay : dom.llmUrlDisplay;
  // Strip any " (hostname)" suffix so the prompt offers just the editable address.
  const currentUrl = displayEl.textContent.replace(/\s*\(.*\)\s*$/, "");
  const labels = { comfy: "ComfyUI", image: t("label_imageModel"), llm: "LLM" };
  const defaultHint = type === "comfy" ? "127.0.0.1:8188" : "127.0.0.1:11434";
  const newUrl = prompt(t("oll_editUrlPrompt", { label: labels[type] || "LLM", hint: defaultHint }), currentUrl);
  if (newUrl === null) return;
  fetch("/api/set-ollama-url", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type, url: newUrl })
  }).then(r => r.json()).then(data => {
    displayEl.textContent = formatUrl(data.url, data.hostname);
    if (knownUrls) knownUrls[type === "comfy" ? "comfyUrl" : type === "image" ? "imageUrl" : "url"] = data.url;
    if (type === "comfy") {
      loadComfyModels().catch(() => {});
    } else if (type === "image") {
      loadImageModels().catch(() => {});
    } else {
      reloadLlmModelLists();
    }
  }).catch(() => {});
}

// Everything fed by the LLM endpoint: chat models (forced — a dead endpoint
// must be visible), embedding models, and the context meter for the new pick.
function reloadLlmModelLists() {
  loadModels({ force: true })
    .then(() => refreshModelMaxContext(dom.modelSelect.value))
    .catch(() => {});
  loadEmbedModels().catch(() => {});
}

// Embedding and image models live in their own dropdowns — keep them out of the LLM list.
const NON_LLM_RE = /embed|z-image|flux/i;
// Decision models (Ollama System One, e.g. nimble) only answer /v1/systemone typed
// questions; their tags carry a "decision" capability rather than a telltale name.
const isDecisionModel = (m) => Array.isArray(m.capabilities) && m.capabilities.includes("decision");

// ⚙ "Allow online models" (More options). Off — the default, and what a fresh profile
// gets — means chat is local-only as far as the UI is concerned: no cloud model reaches
// the LLM dropdown or the browse dialog, whether it came from a provider config or from
// an earlier ad-hoc pick still sitting in localStorage. Nothing is disabled server-side;
// a configured provider simply stays invisible until this is ticked.
export function cloudModelsAllowed() {
  return !!dom.allowCloudModels?.checked;
}

// force: rebuild the dropdown even when no models come back (URL just changed —
// a dead endpoint must show as "none detected", not silently keep the old
// machine's list). The default keeps the lenient page-load behavior (Ollama
// may simply not be up yet).
// ---- "browse all models" picker -------------------------------------------
// The provider config's `models[]` curates the dropdown; these are the user's
// ad-hoc picks from the browse dialog, remembered in the browser only. The server
// still routes them (a slashed provider/model id resolves to OpenRouter), so no
// config file is ever rewritten.
export const BROWSE_MODELS_VALUE = "__browseAll__";
const EXTRA_MODELS_KEY = "hk_extra_models";

function loadExtraModels() {
  try { const a = JSON.parse(localStorage.getItem(EXTRA_MODELS_KEY) || "[]"); return Array.isArray(a) ? a : []; }
  catch { return []; }
}
function saveExtraModel(name) {
  const list = loadExtraModels();
  if (!list.includes(name)) { list.push(name); localStorage.setItem(EXTRA_MODELS_KEY, JSON.stringify(list)); }
}
// Last entry of the model dropdown: an ACTION, not a model (main.js reverts the
// selection and opens the dialog when it's chosen).
function appendBrowseOption() {
  const opt = document.createElement("option");
  opt.value = BROWSE_MODELS_VALUE;
  opt.textContent = "🔍 " + t("model_browseAll");
  dom.modelSelect.appendChild(opt);
}

// Re-label the dynamically-added browse option after a language switch (the
// option is created in JS, so applyI18n's static-DOM pass never touches it —
// same reason relocalizeComfyModels exists). Network-free; leaves the <select>
// value untouched. Also fixes the embed dropdown's browse-less placeholder.
export function relocalizeBrowseOption() {
  const opt = dom.modelSelect?.querySelector(`option[value="${BROWSE_MODELS_VALUE}"]`);
  if (opt) opt.textContent = "🔍 " + t("model_browseAll");
  // The "no model detected" line is built in JS too, and it is the ONLY thing on
  // screen when there is nothing to pick — leaving it in the old language until the
  // next poll would be the most visible untranslated string in the app.
  const none = dom.modelSelect?.querySelector('option[data-empty="1"]');
  if (none) none.textContent = t("model_none");
  // The optgroup labels are localized ("自建端点", "在线") and built in JS, so applyI18n's
  // static-DOM pass never sees them — repaint from the cached list. Model NAMES are not
  // translatable, so only the group headers actually change.
  if (_lastModelList) paintModelOptions(_lastModelList);
}

// Models bucketed by WHERE THEY RUN, as optgroups: this machine's Ollama first, then
// anything self-hosted on your own network, then one group per online vendor. The group
// label is what makes the source visible — macOS draws the open popup itself and renders
// optgroup labels, but not per-option tooltips. The host is the honest half of the label:
// `kind:"openai"` only means "configured in openai.json", which may be DeepSeek or a vLLM
// two rooms away.
function groupModelsBySource(listed) {
  const groups = new Map();   // label -> { rank, items } — insertion order within a rank
  for (const m of listed) {
    // Dropdown rows flag cloud entries, not local ones. A cloud row with no host at all
    // is an ad-hoc pick remembered in localStorage, routed by model id alone.
    const isOllama = !m.cloud;
    const rank = isOllama ? 0 : m.lan ? 1 : 2;
    const label = `${isOllama ? "💻" : m.lan ? "🏠" : "☁️"} ${sourceLabel(m, isOllama)}`;
    if (!groups.has(label)) groups.set(label, { rank, items: [] });
    groups.get(label).items.push(m);
  }
  // Array sort is stable, so same-rank groups keep the order they first appeared in.
  return [...groups.entries()].sort((a, b) => a[1].rank - b[1].rank);
}

// Last list painted into the dropdown, kept so a UI-language switch can rebuild the
// optgroup labels without a network round-trip (same reason _lastComfyData exists).
let _lastModelList = null;

// Build the dropdown's options. Separate from loadModels so a language switch can
// repaint without re-polling; the caller owns the selection (this only preserves it).
function paintModelOptions(listed) {
  const keep = dom.modelSelect.value;
  dom.modelSelect.innerHTML = "";
  for (const [label, g] of groupModelsBySource(listed)) {
    const group = document.createElement("optgroup");
    group.label = label;
    for (const m of g.items) {
      const option = document.createElement("option");
      option.value = m.name;  // raw name — this is what /api/chat receives
      // The symbol stays on the option too: the CLOSED control shows only the selected
      // option's text, so without it the kind cue would vanish with the popup.
      option.textContent = (m.cloud ? (m.lan ? "🏠 " : "☁️ ") : "💻 ") + m.name;
      option.dataset.model = "1";               // a real model, as opposed to a placeholder
      if (m.cloud) option.dataset.cloud = "1";  // lets the send-status pill badge cloud requests
      if (m.lan) option.dataset.lan = "1";      // …but it is not "online" — see updateCloudBadge
      group.appendChild(option);
    }
    dom.modelSelect.appendChild(group);
  }
  appendBrowseOption();   // last entry, outside every group — opens the full-catalog picker
  if (keep) dom.modelSelect.value = keep;
}

export async function loadModels({ force = false } = {}) {
  const response = await fetch("/api/models");
  const data = await response.json();
  // The "all models" entry lists locally-installed models too, and doubles as the
  // way to pick up a newly pulled Ollama model — so it is useful to pure-local users
  // as well and is always offered. (data.cloudConfigured is still reported by the
  // server; nothing gates on it here any more.)
  // Keep the objects (not just names) so we can badge cloud vs local models.
  const entries = (data.models || [])
    .filter((m) => m.name && !NON_LLM_RE.test(m.name) && !isDecisionModel(m));
  // Merge the user's ad-hoc picks (absent from the provider allowlist).
  const known = new Set(entries.map((m) => m.name));
  for (const name of loadExtraModels()) if (!known.has(name)) entries.push({ name, model: name, cloud: true });
  // Online models are opt-in — filtered here, at the one place the dropdown is built,
  // so every caller (startup, an endpoint change, the browse dialog's reload) obeys it.
  // `lan` models are exempt: a llama.cpp/vLLM server on your own machine or LAN talks
  // through the cloud code path but is not online — nothing leaves the house.
  const listed = cloudModelsAllowed() ? entries : entries.filter((m) => !m.cloud || m.lan);

  if (listed.length === 0) {
    // A poll that comes back empty must not blow away a list that is already up — one
    // failed refresh is not "the models are gone". But on the first load there is
    // nothing to protect, and bailing out here used to leave the markup's placeholder
    // standing, so the empty state was never shown. Keep only a list we built.
    const hasRealOptions = [...dom.modelSelect.options].some((o) => o.dataset.model === "1");
    if (!force && hasRealOptions) return;
    dom.modelSelect.innerHTML = "";
    _lastModelList = null;   // nothing to repaint on a language switch but the placeholder
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = t("model_none");
    opt.dataset.empty = "1";                  // so a language switch can re-label it
    opt.disabled = true;
    opt.selected = true;
    dom.modelSelect.appendChild(opt);
    appendBrowseOption();   // the picker can still surface a freshly pulled local model
    updateCloudBadge();
    return;
  }

  const names = listed.map((m) => m.name);
  const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}");
  const current = saved.model || dom.modelSelect.value;
  _lastModelList = listed;
  paintModelOptions(listed);

  if (current && names.includes(current)) {
    dom.modelSelect.value = current;
  } else {
    const preferred = names.find((n) => /gemma|qwen/i.test(n));
    dom.modelSelect.value = preferred || names[0];
  }

  updateCloudBadge();  // reflect whether the (re)selected model is cloud
}

// Friendly source label per endpoint host. `provider:"openai"` only means "came from
// openai.json", which may be any OpenAI-compatible endpoint — so label by HOST and fall
// back to the bare host for anything unrecognized (a relay, a local server…).
const PROVIDER_LABELS = {
  "openrouter.ai": "OpenRouter",
  "api.anthropic.com": "Claude",
  "api.openai.com": "OpenAI",
  "api.deepseek.com": "DeepSeek",
  "api.x.ai": "xAI",
  "dashscope.aliyuncs.com": "Qwen",
  "dashscope-intl.aliyuncs.com": "Qwen",
  "api.moonshot.cn": "Kimi",
  "api.groq.com": "Groq",
  "api.mistral.ai": "Mistral",
};
// Where a model runs, in words — shared by the dropdown's optgroup headers and the
// browse dialog's source chip so both name a node the same way. Local models name their
// endpoint too: with several Ollama boxes on the network, "Local" does not say WHICH,
// and that is exactly what you need to know when two of them serve the same model name.
// `isOllama` is passed in because the two callers carry different shapes: the dropdown
// marks cloud entries with `cloud:true`, the browse dialog marks local ones with
// `local:true`, and neither sets the other's flag.
function sourceLabel(m, isOllama) {
  const host = String(m.host || "").replace(/^www\./, "");
  if (isOllama) return host ? `Ollama · ${host}` : "Ollama";
  if (m.lan) return host ? `${t("model_srcSelfHosted")} · ${host}` : t("model_srcSelfHosted");
  return PROVIDER_LABELS[host] || host
    || (m.provider === "openrouter" ? "OpenRouter" : m.provider === "claude" ? "Claude"
        : m.provider === "openai" ? "OpenAI" : t("model_srcCloud"));
}

function providerLabel(m) {
  return sourceLabel(m, !!m.local);   // browse rows flag Ollama models with local:true
}

// Full-catalog model picker: every model installed locally in Ollama PLUS every
// online chat model from the configured cloud providers (ignoring the curated
// allowlist), searchable. Picking one selects it in the dropdown (cloud ids are also
// remembered in localStorage). Ollama is re-queried on each open, so this is also how
// a newly pulled local model gets into the list.
export async function openModelBrowser() {
  const overlay = document.createElement("div");
  overlay.className = "zoteroImportOverlay";   // reuse the modal chrome
  overlay.innerHTML = `
    <div class="zoteroImportDialog modelBrowserDialog" role="dialog" aria-modal="true">
      <div class="zoteroImportHead">
        <span class="zoteroImportTitle">🔍 ${t("mb_title")}</span>
        <button type="button" class="zoteroImportClose" title="${t("mb_close")}">✕</button>
      </div>
      <div class="modelBrowserBar">
        <input type="text" id="mbSearch" class="modelBrowserSearch" placeholder="${t("mb_search")}" />
        <span class="modelBrowserCount" id="mbCount"></span>
      </div>
      <div class="zoteroImportBody modelBrowserBody"><div class="modelBrowserList" id="mbList"></div></div>
    </div>`;
  document.body.appendChild(overlay);

  const close = () => { document.removeEventListener("keydown", onEsc); overlay.remove(); };
  const onEsc = (e) => { if (e.key === "Escape") close(); };
  overlay.querySelector(".zoteroImportClose").addEventListener("click", close);
  overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
  document.addEventListener("keydown", onEsc);

  const listEl = overlay.querySelector("#mbList");
  const countEl = overlay.querySelector("#mbCount");
  const searchEl = overlay.querySelector("#mbSearch");
  listEl.textContent = t("mb_loading");

  let all = [];
  try {
    const r = await fetch("/api/models/all");
    const d = await r.json();
    if (d.error) throw new Error(d.error);
    // Cloud catalogues are already filtered to chat models server-side; the local
    // list is raw `ollama list`, so apply the same non-LLM filter the dropdown uses
    // — otherwise an embedding model is offered here and breaks chat when picked.
    all = (d.models || []).filter((m) => !(m.local && NON_LLM_RE.test(m.id)));
    // With online models off, this dialog is a local-model picker (still worth having:
    // it is how a freshly pulled Ollama model gets into the dropdown). Offering cloud
    // rows here would hand back a model the dropdown then refuses to list.
    if (!cloudModelsAllowed()) all = all.filter((m) => m.local || m.lan);
  } catch (e) {
    listEl.textContent = t("mb_failed", { error: (e && e.message) || "?" });
    return;
  }
  // That one request re-queried every endpoint — Ollama, the clouds, and the
  // OpenAI-compatible server named in local-openai.json — and the server dropped its
  // discovery cache for each one that answered. Rebuild the dropdown from the same
  // fresh truth, so 🔍 and the dropdown cannot disagree about what a self-hosted
  // endpoint is serving. Runs even when the list came back empty: an endpoint that
  // now serves nothing should leave the dropdown too.
  reloadLlmModelLists();
  if (!all.length) { listEl.textContent = t("mb_empty"); return; }

  const render = () => {
    const q = searchEl.value.trim().toLowerCase();
    const shown = q
      ? all.filter((m) => m.id.toLowerCase().includes(q) || (m.name || "").toLowerCase().includes(q)
                       || providerLabel(m).toLowerCase().includes(q))   // searchable by source too
      : all;
    listEl.textContent = "";
    countEl.textContent = t("mb_count", { shown: shown.length, total: all.length });
    if (!shown.length) { listEl.textContent = t("mb_none"); return; }
    for (const m of shown) {
      // Built with DOM APIs, not innerHTML: ids/descriptions come from an external
      // API, so they go through textContent and can never inject markup.
      const row = document.createElement("div");
      row.className = "modelBrowserRow";
      const main = document.createElement("div");
      main.className = "modelBrowserMain";
      // id line: [source chip] provider/model-id
      const id = document.createElement("div");
      id.className = "modelBrowserId";
      const chip = document.createElement("span");
      chip.className = "modelBrowserSrc";
      chip.textContent = providerLabel(m);
      id.appendChild(chip);
      id.appendChild(document.createTextNode(m.id));
      const meta = document.createElement("div");
      meta.className = "modelBrowserMeta";
      const bits = [];
      // Ollama reports size on disk; cloud catalogues report context length + price.
      if (m.sizeBytes) bits.push(`${(m.sizeBytes / 1e9).toFixed(1)} GB`);
      if (m.contextLength) bits.push(t("mb_ctx", { n: Math.round(m.contextLength / 1000) }));
      if (m.pricing) {
        const pIn = parseFloat(m.pricing.prompt) || 0;
        const pOut = parseFloat(m.pricing.completion) || 0;
        if (!pIn && !pOut) bits.push(t("mb_free"));
        else {
          if (pIn) bits.push(t("mb_priceIn", { p: (pIn * 1e6).toFixed(2) }));   // per-token → per-million
          if (pOut) bits.push(t("mb_priceOut", { p: (pOut * 1e6).toFixed(2) }));
        }
      }
      meta.textContent = bits.join(" · ");
      main.appendChild(id);
      main.appendChild(meta);
      const use = document.createElement("button");
      use.type = "button";
      use.className = "zoteroImportGo modelBrowserUse";
      use.textContent = t("mb_use");
      use.addEventListener("click", async () => {
        // Only cloud ids need remembering: they are absent from the provider
        // allowlist, so without this they'd vanish from the dropdown on reload. A
        // locally-installed model is already in /api/models — persisting it would
        // just add a stale entry that outlives `ollama rm`.
        if (!m.local) saveExtraModel(m.id);
        await loadModels({ force: true });
        dom.modelSelect.value = m.id;
        dom.modelSelect.dispatchEvent(new Event("change"));   // context meter + settings save
        close();
      });
      row.appendChild(main);
      row.appendChild(use);
      listEl.appendChild(row);
    }
  };
  searchEl.addEventListener("input", render);
  render();
  searchEl.focus();
}

// Show the image generation options (size/timeout) whenever EITHER an Ollama
// image model or a ComfyUI model is available to generate with.
export function updateImageGenOptions() {
  const ollamaImage = dom.imageModelSelect.value;
  const hasModel = !!(ollamaImage || (dom.comfyModelSelect && dom.comfyModelSelect.value));
  dom.imageGenOptions.style.display = hasModel ? "" : "none";
  // An Ollama image model wins over the ComfyUI picker (shouldUseComfy). The two used
  // to sit one above the other, which made that obvious; the Ollama one now lives in
  // the LLM ⚙, so say it where the picker is — otherwise picking a ComfyUI model just
  // quietly does nothing. Note loadImageModels AUTO-SELECTS one on a fresh install, so
  // this can be true without the user ever having chosen it.
  if (dom.comfyOverriddenWarn) {
    dom.comfyOverriddenWarn.hidden = !ollamaImage;
    dom.comfyOverriddenWarn.textContent = ollamaImage ? t("comfy_overriddenByOllama", { model: ollamaImage }) : "";
  }
}

export async function loadImageModels() {
  try {
    const response = await fetch("/api/image-models");
    const data = await response.json();
    const models = data.models || [];
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}");
    const hasSaved = Object.prototype.hasOwnProperty.call(saved, "imageModel");
    const current = hasSaved ? saved.imageModel : "";
    dom.imageModelSelect.innerHTML = "";

    // Off is the FIRST option and therefore the default. This used to auto-select an
    // Ollama image model on a machine that had one pulled — and since an Ollama image
    // model beats the ComfyUI picker (shouldUseComfy), a fresh profile silently
    // generated through Ollama while the ComfyUI model the user picked did nothing.
    // Nothing chooses this path now except the user.
    const emptyOpt = document.createElement("option");
    emptyOpt.value = "";
    emptyOpt.textContent = models.length === 0 ? t("image_model_none") : t("image_model_empty");
    dom.imageModelSelect.appendChild(emptyOpt);

    for (const name of models) {
      const option = document.createElement("option");
      option.value = name;
      option.textContent = name;
      dom.imageModelSelect.appendChild(option);
    }

    // A saved model that is no longer installed also lands on Off rather than on some
    // OTHER Ollama model: quietly generating through a checkpoint the user never chose
    // is the same surprise, one step further removed.
    if (hasSaved && (current === "" || models.includes(current))) {
      dom.imageModelSelect.value = current;
    }
  } catch {
    /* leave placeholder */
  } finally {
    updateImageGenOptions();
  }
}

// Scan the default ComfyUI endpoint and populate the dropdown (single-endpoint path).
export async function loadComfyModels() {
  if (!dom.comfyModelSelect) return;
  let data = { models: [], editModels: [], videoModels: [] };
  try { data = await (await fetch("/api/comfy-models")).json(); } catch { /* leave placeholder */ }
  applyComfyModels(data);
}

// Scan EVERY enabled ComfyUI worker (parallel lanes): record each endpoint's online
// status + per-endpoint model sets (for the scheduler), and populate the dropdown with
// the UNION of models across all machines. Falls back to the single default if no
// workers are configured.
export async function refreshBgWorkers() {
  if (!dom.comfyModelSelect) return;
  // With the multi-worker feature off, ignore any saved workers and always target the
  // single ComfyUI address from settings (plain single-endpoint use).
  const workers = MULTI_WORKERS_ENABLED ? getBgWorkers().filter((w) => w.enabled) : [];
  const targets = workers.length
    ? workers.map((w) => w.url)
    : [urlFromDisplay(dom.comfyUrlDisplay)].filter(Boolean);
  if (!targets.length) { loadComfyModels(); return; }
  // uMesh belongs here for the same reason as the rest: leave a list out of the union and
  // its whole group silently vanishes from the dropdown on the multi-worker path while the
  // single-endpoint path still shows it.
  const uModels = new Map(), uEdit = new Map(), uVideo = new Map(), uMesh = new Map(), uAudio = new Map(), uUpscale = new Map(), uPano = new Map(), uPanoLora = new Map(), uLtxLora = new Map(), uKrea2Lora = new Map(), uH3Clip = new Map(), uH3Lora = new Map();
  // Union of the collapsed-group representatives across lanes — without carrying this
  // through, a multi-precision image model would keep its token in the label on the
  // multi-endpoint path while the single-endpoint path hides it.
  const uCollapsed = new Set();
  // Union of per-model display metadata (market name + capability dots) — same
  // reason as uCollapsed: without it the multi-endpoint path loses the clean
  // labels and dots the single-endpoint path shows.
  const uMeta = {};
  // A job may be scheduled onto ANY enabled lane, so the per-pass frame cap must be safe
  // on the SMALLEST box (sizing for a 128GB Spark then landing on a 32GB card → OOM).
  // Take the MIN VRAM across the online lanes; a lane that doesn't report it is ignored.
  const vrams = [];
  const devices = []; // per-lane GPU info for the picker header
  await Promise.all(targets.map(async (url) => {
    try {
      const d = await (await fetch(`/api/comfy-models?comfyUrl=${encodeURIComponent(url)}`)).json();
      const models = d.models || [], editModels = d.editModels || [], videoModels = d.videoModels || [], meshModels = d.meshModels || [], audioModels = d.audioModels || [];
      for (const n of (d.upscaleModels || [])) if (!uUpscale.has(n)) uUpscale.set(n, n);
      for (const n of (d.panoBases || [])) if (!uPano.has(n)) uPano.set(n, n);
      for (const n of (d.panoLoras || [])) if (!uPanoLora.has(n)) uPanoLora.set(n, n);
      for (const n of (d.ltxLoras || [])) if (!uLtxLora.has(n)) uLtxLora.set(n, n);
      for (const n of (d.krea2Loras || [])) if (!uKrea2Lora.has(n)) uKrea2Lora.set(n, n);
      for (const n of (d.h3TextEncoders || [])) if (!uH3Clip.has(n)) uH3Clip.set(n, n);
      for (const l of (d.h3Loras || [])) if (l && !uH3Lora.has(l.name)) uH3Lora.set(l.name, l);
      const sets = {
        image: new Set(models),
        edit: new Set(editModels.map((m) => m.name)),
        video: new Set(videoModels.map((m) => m.name)),
        videoIn: new Set(videoModels.filter((m) => m.needsVideo).map((m) => m.name)),
        multiImage: new Set(editModels.filter((m) => m.type === "qwen" || m.type === "qwen2511").map((m) => m.name)),
        // Needed by workerHasModel: without it a mesh job matches NO lane and falls back
        // to "any online one", which may well be a box without the 3D weights.
        mesh: new Set(meshModels.map((m) => m.name)),
        // Same reasoning as mesh: a song job must land on a lane that has the weights.
        music: new Set(audioModels.map((m) => m.name)),
      };
      const online = (models.length + editModels.length + videoModels.length + meshModels.length + audioModels.length) > 0;
      setBgWorkerStatus(url, { online, models: sets, hostname: d.hostname || "" });
      for (const n of (d.imageCollapsed || [])) uCollapsed.add(n);
      if (online && typeof d.vramGib === "number" && d.vramGib > 0) vrams.push(d.vramGib);
      if (online && (d.gpuName || d.vramGib)) devices.push({ gpuName: d.gpuName || null, vramGib: (typeof d.vramGib === "number" && d.vramGib > 0) ? d.vramGib : null, hostname: d.hostname || "" });
      // Label/caps are identical across lanes, so first-wins is fine for them — but the
      // installed QUANTISATIONS are per-box (a 32GB card gets int8, a 128GB box also
      // carries bf16). First-wins there let one lane decide what the ⚙ precision menu
      // offers for a model the other lane ships more builds of, so `prec` is UNIONED.
      for (const [k, v] of Object.entries(d.modelMeta || {})) {
        if (!uMeta[k]) { uMeta[k] = { ...v }; continue; }
        if (v.prec) uMeta[k].prec = [...new Set([...(uMeta[k].prec || []), ...v.prec])];
        if (v.precFiles) uMeta[k].precFiles = { ...v.precFiles, ...(uMeta[k].precFiles || {}) };
      }
      for (const n of models) if (!uModels.has(n)) uModels.set(n, n);
      for (const m of editModels) if (!uEdit.has(m.name)) uEdit.set(m.name, m);
      for (const m of videoModels) if (!uVideo.has(m.name)) uVideo.set(m.name, m);
      for (const m of meshModels) if (!uMesh.has(m.name)) uMesh.set(m.name, m);
      for (const m of audioModels) if (!uAudio.has(m.name)) uAudio.set(m.name, m);
    } catch { setBgWorkerStatus(url, { online: false }); }
  }));
  applyComfyModels({ models: [...uModels.values()], imageCollapsed: [...uCollapsed], editModels: [...uEdit.values()], videoModels: [...uVideo.values()], meshModels: [...uMesh.values()], audioModels: [...uAudio.values()], modelMeta: uMeta, upscaleModels: [...uUpscale.values()], panoBases: [...uPano.values()], panoLoras: [...uPanoLora.values()], ltxLoras: [...uLtxLora.values()], krea2Loras: [...uKrea2Lora.values()], h3TextEncoders: [...uH3Clip.values()], h3Loras: [...uH3Lora.values()], vramGib: vrams.length ? Math.min(...vrams) : null, devices });
}

// Populate state.comfy* model Sets + the model dropdown from a {models,editModels,
// videoModels} dataset (a single endpoint or the union across worker lanes).
// Last dataset applied to the dropdown, kept so a UI-language switch can rebuild
// the options (optgroup labels + the i18n image-upscale label + capability dots)
// with the new language — network-free. See relocalizeComfyModels.
let _lastComfyData = null;

// Repopulate the ComfyUI model dropdown from the cached dataset so its localized
// bits (optgroup labels, the "image-upscale" label) follow a UI-language switch.
// No-op until the first real population. Called from the language-change handler.
export function relocalizeComfyModels() {
  if (_lastComfyData) applyComfyModels(_lastComfyData);
}

function applyComfyModels(data) {
  if (!dom.comfyModelSelect) return;
  _lastComfyData = data;
  try {
    const models = data.models || [];                 // checkpoints (txt2img / img2img)
    const editModels = data.editModels || [];         // instruction-edit models (need a ref image)
    const videoModels = data.videoModels || [];       // text→video / image→video
    const meshModels = data.meshModels || [];         // image→3D model (.glb/.spz output)
    const audioModels = data.audioModels || [];       // text→song (audio-only output)
    // Target box VRAM → Wan Animate per-pass frame cap (see animateSegmentCap). Undefined
    // on the multi-worker path unless the union computed a MIN; treat that as unknown.
    state.comfyVramGib = (typeof data.vramGib === "number" && data.vramGib > 0) ? data.vramGib : null;
    // Detected GPU(s) for the picker's header badge. Multi-worker path passes an explicit
    // `devices` array; the single-endpoint path synthesizes one from gpuName/vramGib.
    state.comfyDevices = Array.isArray(data.devices)
      ? data.devices.filter((d) => d && (d.gpuName || d.vramGib))
      : ((data.gpuName || data.vramGib) ? [{ gpuName: data.gpuName || null, vramGib: (typeof data.vramGib === "number" && data.vramGib > 0) ? data.vramGib : null, hostname: data.hostname || "" }] : []);
    state.comfyVideoModels = new Set(videoModels.map((m) => m.name));
    // 3D mesh models route to generateMesh and get a mesh bubble instead of pixels.
    state.comfyMeshModels = new Set(meshModels.map((m) => m.name));
    // Audio-only models route to generateMusic and get an <audio> player instead.
    // Named comfyMUSICModels deliberately: state.comfyAudioModels already exists and
    // means the opposite kind of thing — VIDEO models whose clip carries a soundtrack.
    state.comfyMusicModels = new Set(audioModels.map((m) => m.name));
    // Texturing needs an add-on on the ComfyUI machine; where it is missing the
    // server just makes a white mesh, so the ⚙ box stays hidden rather than lying.
    state.comfyMeshPaintModels = new Set(meshModels.filter((m) => m.paint).map((m) => m.name));
    // Video models whose ⚙ sampler / scheduler / steps / cfg actually reach the graph.
    // The server decides this (it knows which builders read a preset); the rest hardcode
    // a schedule, so showing the fields for them would promise something that never happens.
    state.comfySamplerTunable = new Set(videoModels.filter((m) => m.samplerTunable).map((m) => m.name));
    // cfg is tracked separately: MiniMax H3 reads sampler/scheduler/steps but guides with
    // a BasicGuider, so it has no guidance scale to receive.
    state.comfyCfgTunable = new Set(videoModels.filter((m) => m.cfgTunable).map((m) => m.name));
    // Models whose output rate is their own (MiniMax H3 is 24 fps by construction) — the
    // field would only re-time finished frames, and on H3 desync its generated audio.
    state.comfyFpsTunable = new Set(videoModels.filter((m) => m.fpsTunable).map((m) => m.name));
    // Per-model frame grid {min,max,step,fps,auto} for the ⚙ length field — see lenInfo
    // in server/comfy.js. Absent for source-sized models (they follow the input clip).
    state.comfyLenInfo = new Map(videoModels.filter((m) => m.lenInfo).map((m) => [m.name, m.lenInfo]));
    // Models with no negative branch in their graph (MiniMax H3): the ⚙ negative box and
    // /imagine's `--neg …` are discarded, so showing the box would invite the user to type
    // a constraint that never arrives.
    state.comfyNegativeTunable = new Set(videoModels.filter((m) => m.negativeTunable).map((m) => m.name));
    // Models whose output can carry a soundtrack, so the ⚙ "silent video" box has
    // something to drop: the ones that GENERATE audio (the 🔊 cap) plus the source-video
    // ones, which carry the input clip's audio through. Anything else would be a no-op.
    state.comfyAudioModels = new Set(videoModels
      .filter((m) => m.needsVideo || ((data.modelMeta?.[m.name]?.caps) || []).includes("audio"))
      .map((m) => m.name));
    // Source-video models (bernini / animate): output fps follows the source video.
    state.comfyVideoInModels = new Set(videoModels.filter((m) => m.needsVideo).map((m) => m.name));
    // Of the video-in models, the ones that ALSO need a speech audio file (InfiniteTalk dubbing).
    state.comfyAudioInModels = new Set(videoModels.filter((m) => m.needsAudio).map((m) => m.name));
    // "Photo speaks" models (InfiniteTalk, LongCat-Avatar): with no audio attached the RAW
    // prompt is the text the server's TTS reads, so it travels apart as speechText.
    state.comfySpeakModels = new Set(videoModels.filter((m) => m.speaks).map((m) => m.name));
    // …of which some (bernini) also run WITHOUT a source video (image→video), where
    // fps/length are the request's own again rather than the source's.
    state.comfyVideoOptionalModels = new Set(videoModels.filter((m) => m.videoOptional).map((m) => m.name));
    // Qwen-Image-Edit accepts 2-3 reference images (multi-image composition).
    // Multi-reference compose: Qwen-Image-Edit-2509, and Bernini subject→image
    // (r2i is inherently multi-ref — "image0 wearing image1 in image2's scene").
    state.comfyMultiImageModels = new Set(editModels.filter((m) => m.type === "qwen" || m.type === "qwen2511" || m.type === "bernini-r2i").map((m) => m.name));
    // Reference-driven models (r2v + subject→image): every staged image gets its own 🖌
    // button, and a mask there is a SUBJECT CUTOUT (keep what is inside), not an inpaint
    // region. Server-decided (refMaskModel) so a new model can't fall out of step.
    state.comfyRefMaskModels = new Set([...videoModels, ...editModels].filter((m) => m.refMask).map((m) => m.name));
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}");
    const current = saved.comfyModel || dom.comfyModelSelect.value;
    // ⚙ "upscale model" manual picker: Auto + each model installed in upscale_models/.
    // Restore the saved choice if it's still present (else fall back to Auto).
    if (dom.comfyParamUpscaleModel) {
      const ups = data.upscaleModels || [];
      const savedUp = (saved.comfyParams && saved.comfyParams.upscaleModel) || "";
      dom.comfyParamUpscaleModel.innerHTML = "";
      const autoOpt = document.createElement("option");
      autoOpt.value = ""; autoOpt.textContent = t("comfy_upscaleModel_auto");
      dom.comfyParamUpscaleModel.appendChild(autoOpt);
      const offOpt = document.createElement("option");
      offOpt.value = "off"; offOpt.textContent = t("comfy_upscaleModel_off");
      dom.comfyParamUpscaleModel.appendChild(offOpt);
      for (const n of ups) {
        const o = document.createElement("option");
        o.value = n; o.textContent = n.replace(/\.(safetensors|ckpt|gguf|pth|sft|bin)$/i, "");
        dom.comfyParamUpscaleModel.appendChild(o);
      }
      dom.comfyParamUpscaleModel.value = (savedUp === "off" || ups.includes(savedUp)) ? savedUp : "";
    }
    // ⚙ "de-artifact model": the 1x RESTORATION models, which live in the same ComfyUI
    // folder but are a different kind of thing (they resize nothing) — the server splits
    // the two lists so neither picker can offer the other's models.
    if (dom.comfyParamRestoreModel) {
      const res = data.restoreModels || [];
      const savedRes = (saved.comfyParams && saved.comfyParams.restoreModel) || "";
      dom.comfyParamRestoreModel.options[0].textContent = t("comfy_restoreModel_auto");
      dom.comfyParamRestoreModel.options[1].textContent = t("comfy_restoreModel_blur");
      for (const o of [...dom.comfyParamRestoreModel.options].slice(2)) o.remove();  // keep Auto + Blur
      for (const n of res) {
        const o = document.createElement("option");
        o.value = n; o.textContent = n.replace(/\.(safetensors|ckpt|gguf|pth|sft|bin)$/i, "");
        dom.comfyParamRestoreModel.appendChild(o);
      }
      dom.comfyParamRestoreModel.value = (savedRes === "off" || res.includes(savedRes)) ? savedRes : "";
    }
    if (dom.comfyParamUpscaleTarget) {
      const labels = ["comfy_upscaleTarget_auto", "comfy_upscaleTarget_1080", "comfy_upscaleTarget_1440", "comfy_upscaleTarget_4k"];
      [...dom.comfyParamUpscaleTarget.options].forEach((o, i) => { if (labels[i]) o.textContent = t(labels[i]); });
    }
    if (dom.comfyParamControlPrep) {
      const labels = ["comfy_controlPrep_canny", "comfy_controlPrep_raw"];
      [...dom.comfyParamControlPrep.options].forEach((o, i) => { if (labels[i]) o.textContent = t(labels[i]); });
    }
    if (dom.comfyParamSharpen) {
      const labels = ["comfy_sharpen_off", "comfy_sharpen_light", "comfy_sharpen_medium", "comfy_sharpen_strong"];
      [...dom.comfyParamSharpen.options].forEach((o, i) => { if (labels[i]) o.textContent = t(labels[i]); });
    }
    // ⚙ "H3 LoRA". Options are rebuilt on every model change (syncH3LoraOptions) because
    // the list is filtered by TASK — so only the raw data is stashed here.
    state.comfyH3Loras = data.h3Loras || [];
    // ⚙ "H3 text encoder": Auto + every Qwen3-VL build installed. Listed by FILENAME
    // rather than by tier — the tier is in the name, and the file is what the user
    // downloaded and can delete, so naming it keeps the menu honest about what is on the
    // box. Server order is already best-tier-first. A saved pick that is gone falls back
    // to Auto rather than requesting a file that would 404 at load time.
    if (dom.comfyParamH3Clip) {
      const encs = data.h3TextEncoders || [];
      const savedEnc = (saved.comfyParams && saved.comfyParams.h3TextEncoder) || "";
      dom.comfyParamH3Clip.innerHTML = "";
      const autoE = document.createElement("option");
      autoE.value = ""; autoE.textContent = t("comfy_h3Clip_auto");
      dom.comfyParamH3Clip.appendChild(autoE);
      for (const n of encs) {
        const o = document.createElement("option");
        o.value = n; o.textContent = n.replace(/\.(safetensors|ckpt|gguf|pth|sft|bin)$/i, "");
        dom.comfyParamH3Clip.appendChild(o);
      }
      dom.comfyParamH3Clip.value = encs.includes(savedEnc) ? savedEnc : "";
      state.comfyH3Encoders = encs.length;
    }
    // ⚙ "panorama base model": Auto + every checkpoint that can drive the recipe.
    // A saved pick that is no longer installed falls back to Auto rather than
    // silently generating with something the user did not choose.
    if (dom.comfyParamPanoModel) {
      const bases = data.panoBases || [];
      const savedPano = (saved.comfyParams && saved.comfyParams.panoModel) || "";
      dom.comfyParamPanoModel.innerHTML = "";
      const autoP = document.createElement("option");
      autoP.value = ""; autoP.textContent = t("comfy_panoModel_auto");
      dom.comfyParamPanoModel.appendChild(autoP);
      for (const n of bases) {
        const o = document.createElement("option");
        o.value = n; o.textContent = n.replace(/\.(safetensors|ckpt|gguf|pth|sft|bin)$/i, "");
        dom.comfyParamPanoModel.appendChild(o);
      }
      dom.comfyParamPanoModel.value = bases.includes(savedPano) ? savedPano : "";
    }
    // ⚙ "panorama LoRA": None + every LoRA that fits an image checkpoint. The row
    // hides itself when this list is empty (updateComfyParamVisibility), so a user
    // with none installed never sees a slot they cannot fill.
    if (dom.comfyParamPanoLora) {
      const pLoras = data.panoLoras || [];
      const savedPanoLora = (saved.comfyParams && saved.comfyParams.panoLora) || "";
      dom.comfyParamPanoLora.innerHTML = "";
      const autoP = document.createElement("option");
      autoP.value = ""; autoP.textContent = t("comfy_panoLora_auto");
      dom.comfyParamPanoLora.appendChild(autoP);
      const noneP = document.createElement("option");
      noneP.value = "off"; noneP.textContent = t("comfy_panoLora_none");
      dom.comfyParamPanoLora.appendChild(noneP);
      for (const n of pLoras) {
        const o = document.createElement("option");
        o.value = n; o.textContent = n.replace(/\.(safetensors|ckpt|gguf|pth|sft|bin)$/i, "");
        dom.comfyParamPanoLora.appendChild(o);
      }
      dom.comfyParamPanoLora.value = (savedPanoLora === "off" || pLoras.includes(savedPanoLora)) ? savedPanoLora : "";
    }
    // ⚙ "LTX LoRA": None + every LTX-family LoRA installed. The per-option baked-in
    // check (Sulphur's LoRA vs the Sulphur checkpoint) is re-run on every model change
    // by updateComfyParamVisibility, so it isn't applied here.
    if (dom.comfyParamLtxLora) {
      state.comfyLtxLoras = data.ltxLoras || [];
      const savedLora = (saved.comfyParams && saved.comfyParams.ltxLora) || "";
      dom.comfyParamLtxLora.innerHTML = "";
      const noneOpt = document.createElement("option");
      noneOpt.value = ""; noneOpt.textContent = t("comfy_ltxLora_none");
      dom.comfyParamLtxLora.appendChild(noneOpt);
      for (const n of state.comfyLtxLoras) {
        const o = document.createElement("option");
        const base = n.replace(/\.(safetensors|ckpt|gguf|pth|sft|bin)$/i, "");
        const hint = ltxLoraHint(n);
        o.value = n; o.textContent = hint ? `${base} — ${hint}` : base;
        dom.comfyParamLtxLora.appendChild(o);
      }
      dom.comfyParamLtxLora.value = state.comfyLtxLoras.includes(savedLora) ? savedLora : "";
    }
    // ⚙ "Krea-2 style LoRA": None + the nine official style LoRAs. Each option carries its
    // TRIGGER WORD, because that word is the whole mechanism — the server appends it to the
    // prompt, and seeing it here is what makes that appending predictable rather than magic.
    if (dom.comfyParamKrea2Lora) {
      state.comfyKrea2Loras = data.krea2Loras || [];
      const savedKrea2 = (saved.comfyParams && saved.comfyParams.krea2Lora) || "";
      dom.comfyParamKrea2Lora.innerHTML = "";
      const noneOpt = document.createElement("option");
      noneOpt.value = ""; noneOpt.textContent = t("comfy_krea2Lora_none");
      dom.comfyParamKrea2Lora.appendChild(noneOpt);
      for (const n of state.comfyKrea2Loras) {
        const o = document.createElement("option");
        const base = n.replace(/\.(safetensors|ckpt|gguf|pth|sft|bin)$/i, "");
        const trigger = krea2LoraTrigger(n);
        o.value = n; o.textContent = trigger ? `${base} — ${trigger}` : base;
        dom.comfyParamKrea2Lora.appendChild(o);
      }
      dom.comfyParamKrea2Lora.value = state.comfyKrea2Loras.includes(savedKrea2) ? savedKrea2 : "";
    }
    const allNames = [...models, ...editModels.map((m) => m.name), ...videoModels.map((m) => m.name), ...meshModels.map((m) => m.name), ...audioModels.map((m) => m.name)];
    dom.comfyModelSelect.innerHTML = "";
    // Capability-dot legend under the dropdown — only meaningful once there are models.

    if (allNames.length === 0) {
      const option = document.createElement("option");
      option.value = "";
      option.dataset.i18n = "comfy_model_none";
      option.textContent = t("comfy_model_none");
      dom.comfyModelSelect.appendChild(option);
    } else {
      // Display without the file extension; the value keeps the full filename
      // (the server matches models by filename). An explicit label wins as-is.
      const stripExt = (n) => n.replace(/\.(safetensors|ckpt|gguf|pth|sft|bin)$/i, "");
      // Mirrors PRECISION_TOKENS in server/comfy.js. Display only — never applied to a
      // value, so a drift here costs a cosmetic token in a label, not a broken model name.
      const stripPrecision = (n) => n
        .replace(/(?:^|[_-])(?:fp8_e4m3fn_scaled|fp8_e4m3fn_fast|fp8_e4m3fn|fp8_e5m2|fp8_scaled|fp8|mxfp8|nvfp4_mxpf8_mix|nvfp4|int8_convrot|int8|fp16|bf16)(?=[_.-]|$)/ig, "")
        .replace(/[_-]{2,}/g, "_").replace(/^[_-]+|[_-]+$/g, "");
      // Per-model metadata from the server: a clean market name + capability tags.
      // The tags render as coloured dots after the label (the ONLY way to get colour
      // into a native <select> — the OS draws options as plain text, so CSS/HTML can't
      // reach them; an emoji is just a character and renders). CAP_LEGEND (i18n) below
      // explains them. Absent meta (older server) → fall back to the label/stripExt.
      const meta = data.modelMeta || {};
      // Per-model list of quantisation tiers actually installed — the ⚙ precision menu
      // greys out the rest. Kept on state because the menu is rebuilt on model change,
      // long after this function has returned.
      state.comfyModelPrec = {};
      // Native max frame per model, for `/imagine --size max`. Only families with a
      // documented number appear here; a missing entry makes the flag refuse.
      state.comfyModelMaxSize = {};
      // tier → filename for the same group, so a label can name the file a run WILL load
      // instead of the group's arbitrary representative (see resolvedModelName).
      state.comfyModelPrecFiles = {};
      // Market name per entry, and per FILE. Two maps because the two callers hold
      // different things: a progress bubble has the dropdown entry, while a done-line has
      // the filename the server actually loaded — which for a collapsed precision group is
      // a different string. Without the second map the done-line would fall back to the
      // raw filename and contradict the bubble that preceded it.
      state.comfyModelLabels = {};
      state.comfyModelFileLabels = {};
      for (const [k, v] of Object.entries(meta)) {
        if (v && v.maxSize) state.comfyModelMaxSize[k] = v.maxSize;   // what `--size max` resolves to
        if (v && v.prec) state.comfyModelPrec[k] = v.prec;
        if (v && v.precFiles) state.comfyModelPrecFiles[k] = v.precFiles;
        if (!v || !v.label) continue;
        state.comfyModelLabels[k] = v.label;
        // The tier is printed whenever the file HAS one, single-build groups included: the
        // question "what precision is this actually running at" is worth answering even
        // when there is no second build to confuse it with. A model with no quantised
        // variants at all (a plain checkpoint) has no tier and gets the bare label.
        state.comfyModelFileLabels[k] = { label: v.label, tier: "" };
        for (const [tier, file] of Object.entries(v.precFiles || {})) {
          state.comfyModelFileLabels[file] = { label: v.label, tier };
        }
      }
      // The coloured circles are input→output MODES and read as a set. "audio" is a
      // different axis — an extra property of the output, not another mode — so it gets
      // a pictograph rather than one more colour in the row.
      const CAP_DOT = { image: "🔵", edit: "🟠", t2v: "🟢", i2v: "🟡", v2v: "🟣", tool: "⚪", audio: "🔊", mesh: "🟤", music: "🎵" };
      const capDots = (name) => {
        const caps = (meta[name] && meta[name].caps) || [];
        const dots = caps.map((c) => CAP_DOT[c] || "").join("");
        return dots ? "  " + dots : "";
      };
      // Readiness map (verified + fully wired) for the warning shown on selection. A
      // model absent from modelMeta is assumed ready (older server / no metadata).
      const readyMap = {};
      const isReady = (name) => !meta[name] || meta[name].ready !== false;
      // The picker needs the same rows the <select> gets, so collect them as they're
      // built rather than re-deriving (and risking a second, drifting source of truth).
      const groups = [];
      const addOption = (parent, name, label, bucket) => {
        const option = document.createElement("option");
        option.value = name;
        // Market name wins; then an explicit label (video/edit sentinels); then a
        // precision-free filename. Capability dots are appended to whichever we land on.
        const base = (meta[name] && meta[name].label) || label || stripExt(name);
        const ready = isReady(name);
        readyMap[name] = ready;
        // Not-ready (unverified / not-yet-wired) models: a ⚠️ text marker — the ONLY
        // cross-platform signal, since macOS draws options itself and ignores an
        // option's colour (same constraint as the capability dots). Still selectable
        // (a warning fires on pick) so it can be tested and then promoted. The colour
        // is a best-effort bonus for platforms that DO honour it.
        option.textContent = (ready ? "" : "⚠️ ") + base + capDots(name);
        // Sort key for the alphabetical pass below: the DISPLAY name only. textContent
        // can't serve — its "⚠️ " prefix would bunch every unverified model together and
        // its capability dots would break ties by colour rather than by name.
        option.dataset.sortKey = base;
        if (!ready) { option.style.color = "#9a9aa2"; option.dataset.unverified = "1"; }
        // Native <select> popups on macOS are drawn by the OS and generally ignore an
        // option's title, so this is a bonus for the platforms that do honour it — the
        // hint line under the dropdown is what actually guarantees the text is readable.
        option.title = comfyModelHint(name);
        parent.appendChild(option);
        // `id` is the model's canonical identity (server/model-names.js) — stable across
        // installed quantisations, unlike `name` (the group's representative filename).
        // It is what `-m/--model` matches and what its popup completes to.
        // `caps` rides along raw (not just as the display dots) so callers can tell a
        // model-free TOOL from a real checkpoint — that is how an empty ComfyUI scan is
        // recognised: the tools are offered unconditionally, the checkpoints are not.
        if (bucket) bucket.push({ name, id: (meta[name] && meta[name].id) || null, label: base, ready, caps: (meta[name] && meta[name].caps) || [], dots: capDots(name).trim(), hint: option.title });
      };
      if (models.length) {
        const group = document.createElement("optgroup");
        group.dataset.i18n = "comfy_image_group";
        group.label = t("comfy_image_group");
        // An image entry standing for several quantisations keeps a real filename as its
        // VALUE (a saved choice must keep resolving, and the server re-applies the ⚙ tier
        // to whatever name it gets) — but showing "…_bf16" on an entry that may well load
        // nvfp4 would be a lie, so the token comes out of the label only.
        const collapsed = new Set(data.imageCollapsed || []);
        const bucket = [];
        for (const name of models) {
          const label = name === "image-upscale" ? t("comfy_imageUpscale_label")
            : collapsed.has(name) ? stripPrecision(stripExt(name))
            : undefined;
          addOption(group, name, label, bucket);
        }
        dom.comfyModelSelect.appendChild(group);
        groups.push({ key: "comfy_image_group", items: bucket });
      }
      if (editModels.length) {
        const group = document.createElement("optgroup");
        group.dataset.i18n = "comfy_edit_group";
        group.label = t("comfy_edit_group");
        const bucket = [];
        for (const m of editModels) addOption(group, m.name, undefined, bucket);
        dom.comfyModelSelect.appendChild(group);
        groups.push({ key: "comfy_edit_group", items: bucket });
      }
      // Split video models: text/image→video generators vs. ones that need a
      // SOURCE VIDEO input (video-edit / pose transfer).
      const videoGen = videoModels.filter((m) => !m.needsVideo);
      const videoIn = videoModels.filter((m) => m.needsVideo);
      if (videoGen.length) {
        const group = document.createElement("optgroup");
        group.dataset.i18n = "comfy_video_group";
        group.label = t("comfy_video_group");
        const bucket = [];
        for (const m of videoGen) addOption(group, m.name, m.label, bucket);
        dom.comfyModelSelect.appendChild(group);
        groups.push({ key: "comfy_video_group", items: bucket });
      }
      if (videoIn.length) {
        const group = document.createElement("optgroup");
        group.dataset.i18n = "comfy_video_input_group";
        group.label = t("comfy_video_input_group");
        const bucket = [];
        for (const m of videoIn) addOption(group, m.name, m.label, bucket);
        dom.comfyModelSelect.appendChild(group);
        groups.push({ key: "comfy_video_input_group", items: bucket });
      }
      if (meshModels.length) {
        const group = document.createElement("optgroup");
        group.dataset.i18n = "comfy_3d_group";
        group.label = t("comfy_3d_group");
        const bucket = [];
        for (const m of meshModels) addOption(group, m.name, m.label, bucket);
        dom.comfyModelSelect.appendChild(group);
        groups.push({ key: "comfy_3d_group", items: bucket });
      }
      if (audioModels.length) {
        const group = document.createElement("optgroup");
        group.dataset.i18n = "comfy_music_group";
        group.label = t("comfy_music_group");
        const bucket = [];
        for (const m of audioModels) addOption(group, m.name, m.label, bucket);
        dom.comfyModelSelect.appendChild(group);
        groups.push({ key: "comfy_music_group", items: bucket });
      }
      // Alphabetical WITHIN each group (the groups themselves keep their fixed order:
      // image → edit → video → video-in → 3D). Sorting here rather than on the server is
      // deliberate — the string being sorted has to be the string on screen, and only the
      // frontend knows it: the localized label for the model-free tools, and whichever of
      // market-name / sentinel-label / stripped-filename won in addOption. Doing it in one
      // place also keeps the native <select> and the 🎛 picker in the same order; they read
      // from the same rows, so they must not be sorted independently.
      // numeric so "Wan 2.2" precedes "Wan 10"; sensitivity "base" so case and accents
      // don't split otherwise-adjacent names.
      const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
      const byName = (a, b) => collator.compare(a, b);
      for (const g of dom.comfyModelSelect.querySelectorAll("optgroup")) {
        [...g.children]
          .sort((a, b) => byName(a.dataset.sortKey || a.textContent, b.dataset.sortKey || b.textContent))
          .forEach((o) => g.appendChild(o)); // appendChild MOVES an existing child
      }
      for (const g of groups) g.items.sort((a, b) => byName(a.label, b.label));
      // Fall back to whatever now sorts first, not to the first name the server sent.
      const firstOption = dom.comfyModelSelect.querySelector("optgroup > option");
      dom.comfyModelSelect.value = allNames.includes(current) ? current : (firstOption ? firstOption.value : allNames[0]);
      // Readiness by model name — updateComfyMultiHint reads this to warn when the
      // selected model is unverified / not fully wired.
      state.comfyModelReady = readyMap;
      // The 4-column picker renders from this; the <select> stays authoritative.
      state.comfyModelGroups = groups.filter((g) => g.items.length);
      // Flat lookup for "/imagine -m <id>": canonical id → the dropdown VALUE to send.
      // Derived from the very rows the picker shows, so the flag can never offer a model
      // the picker doesn't have (or resolve to a stale name). Rows with no id are skipped
      // — an unnamed model can still be picked from the dropdown, just not by flag.
      state.comfyModelIndex = state.comfyModelGroups.flatMap((g) =>
        g.items.filter((it) => it.id).map((it) => ({
          id: it.id, value: it.name, label: it.label, group: g.key, ready: it.ready,
          caps: it.caps, dots: it.dots,
          tiers: state.comfyModelPrec[it.name] || [],
        })));
    }
  } catch {
    /* leave placeholder */
  } finally {
    // In `finally` on purpose: the picker button must also reflect the "no models" /
    // error placeholder, not just a successful rebuild.
    syncComfyModelPickLabel();
    updateImageGenOptions();
    updateComfyMultiHint();
  }
}

// ── "/imagine -m <model>" resolution ─────────────────────────────────────────
// Turns what the user typed into the dropdown VALUE to send. Resolution happens in the
// browser (not the server) because that is where the merged multi-worker model list
// lives and where the background job snapshots its modelOverride — and because a typo
// should be an error BEFORE a job is queued, not after it reaches the GPU.

// Split "id@tier" into its parts. The tier rides OUTSIDE the name on purpose: precision
// is a property of the build, not of the model, so it never became part of the id.
export function splitModelToken(token) {
  const s = String(token || "").trim().toLowerCase();
  const at = s.lastIndexOf("@");
  if (at <= 0) return { id: s, tier: "" };
  return { id: s.slice(0, at), tier: s.slice(at + 1) };
}

// Candidate rows for a partial id — exact first, then prefix, then substring on either
// the id or the display label. Used by both the resolver and the popup, so what the
// popup offers and what the flag accepts can never disagree.
export function matchModels(partial) {
  const idx = state.comfyModelIndex || [];
  const p = String(partial || "").trim().toLowerCase();
  if (!p) return idx.slice();
  const exact = idx.filter((m) => m.id === p);
  if (exact.length) return exact;
  const pre = idx.filter((m) => m.id.startsWith(p));
  const sub = idx.filter((m) => !m.id.startsWith(p) && (m.id.includes(p) || m.label.toLowerCase().includes(p)));
  return [...pre, ...sub];
}

// image-upscale / video-enhance and friends need no diffusion weights, so the server
// offers them even when the checkpoint scan came back empty. A catalogue made up of
// NOTHING but those means no model files were seen — nearly always a ComfyUI that isn't
// reachable (or points at the wrong box), not a user typo. Callers use this to say so
// instead of suggesting "did you mean image-upscale?" for a video model.
// A row with no caps at all (older server, no modelMeta) counts as real: an unknown
// model must never be mistaken for evidence of an empty scan.
export function comfyCatalogueToolsOnly() {
  const idx = state.comfyModelIndex || [];
  if (!idx.length) return false;   // that is "noModels", a different error
  return idx.every((m) => Array.isArray(m.caps) && m.caps.length > 0 && m.caps.every((c) => c === "tool"));
}

// Resolve a "-m" token to { value, tier } or an { error, candidates } explaining why not.
// An ambiguous prefix is NEVER silently narrowed to one model — picking for the user is
// how you render the wrong thing for twenty GPU-minutes.
export function resolveModelToken(token) {
  const { id, tier } = splitModelToken(token);
  if (!id) return { error: "empty" };
  const idx = state.comfyModelIndex || [];
  if (!idx.length) return { error: "noModels" };
  const hits = matchModels(id);
  if (!hits.length) {
    // Nearest few by shared prefix length, so the error can suggest instead of just refusing.
    const near = idx
      .map((m) => ({ m, n: [...m.id].findIndex((c, i) => c !== id[i]) }))
      .sort((a, b) => (b.n < 0 ? 99 : b.n) - (a.n < 0 ? 99 : a.n))
      .slice(0, 4).map((x) => x.m.id);
    return { error: "unknown", id, candidates: near, toolsOnly: comfyCatalogueToolsOnly() };
  }
  if (hits.length > 1 && !hits.some((m) => m.id === id)) {
    return { error: "ambiguous", id, candidates: hits.slice(0, 6).map((m) => m.id) };
  }
  const hit = hits.find((m) => m.id === id) || hits[0];
  if (tier) {
    // Only offer a tier the model actually ships: silently ignoring an impossible one
    // would run at a precision the user did not ask for and never say so.
    if (!hit.tiers.includes(tier)) return { error: "tier", id: hit.id, tier, candidates: hit.tiers };
    return { value: hit.value, id: hit.id, tier };
  }
  return { value: hit.value, id: hit.id, tier: "" };
}

// Mirrors H3_MODEL_RE in server/comfy.js. A community graft of H3 carries the vendor's
// own name, not MiniMax's: 10Eros-Max's files read "10Eros_Max_h3_…". Matching only
// "minimax" here does not misroute anything — it silently DROPS the model out of every
// H3-gated branch, so the ⚙ panel loses its H3 knobs and the hint falls through to the
// generic Stable-Diffusion line. The trailing "h3" requirement keeps TenStrip's separate
// LTX-2.3 10Eros line out of this test — by the brand word, because 10Eros's H3 line
// stopped saying "h3" at v1.0 ("10Eros_Max_8stepTurbo_v1.0_hybrid"): with the old
// "10eros.*h3" this file lost every ⚙ H3 control. Sulphur 3 is in here too — it is an
// H3 finetune whose name says "sulphur", the LTX family word. The "(?!.?image)"
// keeps MiniMax-H3-Image (a separate image model) out, same as the server.
const H3_RE = /minimax.?h3(?!.?image)|10eros(?:.*h3|.?max)|sulphur[-_. ]?3|(?:^|[_-])s3(?=[_.-]|$)/i;
// MiniMax-H3-Image — mirrors H3IMG_RE in server/comfy.js. Display-side only.
const H3IMG_RE = /minimax.?h3.?image/i;
// SenseNova U1.6 — mirrors SENSENOVA_RE in server/comfy.js. Display-side only.
const SENSENOVA_RE = /sense.?nova/i;
// Ideogram 4.6 Dev — mirrors IDEOGRAM_RE in server/comfy.js. Display-side only.
const IDEOGRAM_RE = /ideogram[-_. ]?4[-_. ]?6/i;
// Twin of h3ReadsRefs in server/comfy.js. A 10Eros "hybrid" build fuses ref2va and fl2va
// into one file, so its name carries neither task word — matching only /ref2va/ here hides
// every reference control for exactly the weight that has the most of them. "ref-delta" is
// the same story from a different publisher (the ref2va delta baked onto an fl2va base),
// with the separator spelled either way.
const H3_REF_RE = /ref2va|hybrid|ref[-_]?delta/i;
// Twin of h3RefDeltaTurbo in server/comfy.js. These weights carry SLA block-sparse
// attention in their recipe, and the server drops the ⚙ Sol-Attn preference when it
// applies rather than stacking two sparse backends. Showing the Sol controls for them
// would be three switches that do nothing — the failure mode the user notices only by
// diffing the done-line against what they picked.
const h3RefDeltaTurbo = (n) => /ref[-_]?delta/i.test(n || "") && H3_RE.test(n || "") && /turbo/i.test(n || "");

// Mirrors LTX_MODEL_RE in server/comfy.js — "sulphur" is an LTX-family checkpoint whose
// filename says nothing about LTX, and Sulphur 3 is the reverse: an H3 finetune whose
// name says sulphur, so it is excluded here exactly as on the server. Display-side only
// (auto-defaults / hint / component summary), so a drift here costs a wrong hint, never
// a wrong workflow.
const LTX_RE = /ltx|sulphur(?![-_. ]?3)/;

// Mirrors LORA_BAKED_IN in server/comfy.js: finetunes shipped BOTH as a checkpoint
// and as a LoRA of the same training, which must not be stacked on their own base.
// The server enforces this regardless; here it only greys the option and says why.
const LORA_BAKED_IN_RE = [/sulphur(?![-_. ]?3)/i];

// Short "what is this and what strength" hint appended to each LoRA option. It goes
// in the VISIBLE label rather than an <option title> because option tooltips are
// unreliable across browsers — and the choice has to be makeable inside the picker.
// Only families we have real evidence for get a hint; anything else stays bare
// rather than inventing guidance for a LoRA we know nothing about.
// The trigger word each Krea-2 style LoRA needs in the prompt. MIRRORS
// KREA2_LORA_TRIGGERS in server/comfy.js — the server is what actually appends it; this
// copy exists only so the dropdown can show what each option will do. Keyed on the
// distinctive part of the filename, so it survives the precision/date suffixes upstream
// may add later. An unknown krea2 LoRA simply shows its bare filename.
const KREA2_TRIGGERS = {
  darkbrush: "monochrome ink wash style",
  dotmatrix: "monochrome stippling style",
  kidsdrawing: "naive expressive sketch style",
  neondrip: "textured abstract style",
  rainywindow: "rainy window style",
  retroanime: "purple retro anime style",
  softwatercolor: "art deco watercolor style",
  sunsetblur: "ethereal motion blur style",
  vintagetarot: "vintage tarot style",
};
function krea2LoraTrigger(name) {
  const b = String(name || "").toLowerCase();
  for (const [key, trigger] of Object.entries(KREA2_TRIGGERS)) if (b.includes(key)) return trigger;
  return null;
}

function ltxLoraHint(name) {
  if (/sulphur(?![-_. ]?3)/i.test(name)) return t("comfy_ltxLora_hint_sulphur");
  if (/distill/i.test(name)) return t("comfy_ltxLora_hint_distill");
  return "";
}

// Disable the options a <select> can't honour for the current model, keeping them
// VISIBLE with the reason appended — removing them reads as "this app doesn't support
// it" and invites hunting for a file that is already installed. The original label is
// stashed on first call so repeated calls restore it instead of stacking annotations.
// A selection that becomes invalid falls back to the "" (auto / none) option — unless
// `resetOnBlock` is false, for the cases where "blocked" is only a best GUESS and the
// server holds the authoritative answer. Blanking a guess is not the safe direction: ""
// is not "leave it alone", it is a different, ACTIVE choice (auto), and the user is
// never told it happened.
function annotateOptions(sel, isBlocked, reasonKey, resetOnBlock = true) {
  if (!sel) return;
  let reset = false;
  for (const o of sel.options) {
    if (!o.dataset.baseLabel) o.dataset.baseLabel = o.textContent;
    const blocked = !!o.value && isBlocked(o.value);   // the "" option is never blocked
    o.disabled = blocked;
    o.textContent = blocked ? `${o.dataset.baseLabel} — ${t(reasonKey)}` : o.dataset.baseLabel;
    if (blocked && sel.value === o.value) reset = true;
  }
  if (reset && resetOnBlock) sel.value = "";
}

// LoRAs already baked into the selected checkpoint (Sulphur ships as both).
function syncLtxLoraOptions(model) {
  annotateOptions(dom.comfyParamLtxLora,
    (v) => LORA_BAKED_IN_RE.some((re) => re.test(model) && re.test(v)),
    "comfy_ltxLora_bakedIn");
}

// ⚙ "H3 LoRA", filtered to the task the SELECTED weight can actually use. A fl2v Turbo
// LoRA on the ref2va weight (or the reverse) loads without error and renders badly, so
// the wrong ones are never offered — the server refuses the mismatch too, covering the
// CLI and any stale saved value. An entry whose task cannot be read off the filename is
// always offered: unknown is not the same as wrong.
const stripLoraExt = (n) => (n || "").replace(/\.(safetensors|ckpt|gguf|pth|sft|bin)$/i, "");
function syncH3LoraOptions(model) {
  const sel = dom.comfyParamH3Lora;
  if (!sel) return;
  const want = H3_REF_RE.test(model) ? "ref2v" : "fl2v";
  // A TURBO checkpoint (10Eros-Max) carries the step distillation in its own weights, so
  // a turbo LoRA on top is the same surgery twice. Drop those from the list rather than
  // leave a choice that only ever renders worse; the server refuses the pair too, for the
  // CLI and for stale saved values. Non-turbo H3 LoRAs stay offered.
  const isTurboWeight = /turbo/i.test(model);
  const list = (state.comfyH3Loras || [])
    .filter((l) => !l.task || l.task === want)
    .filter((l) => !(isTurboWeight && l.turbo));
  const saved = sel.value;
  sel.innerHTML = "";
  const none = document.createElement("option");
  none.value = ""; none.textContent = t("comfy_h3Lora_none");
  sel.appendChild(none);
  for (const l of list) {
    const o = document.createElement("option");
    o.value = l.name;
    // Surface the recipe in the label. Steps and shift are not separate choices from the
    // LoRA, and showing them is what stops the Steps field being set at odds with it.
    const bits = [l.steps ? `${l.steps} steps` : null,
                  l.turbo ? `shift ${l.shiftVideo}/${l.shiftAudio}` : null].filter(Boolean);
    o.textContent = stripLoraExt(l.name) + (bits.length ? `  ·  ${bits.join(" · ")}` : "");
    sel.appendChild(o);
  }
  sel.value = list.some((l) => l.name === saved) ? saved : "";
}

// Quantisation tiers the selected model doesn't ship in. `prec` absent = the server
// couldn't tell (no precision token on any file in the group) — restrict nothing
// rather than grey out everything on a model we know nothing about.
// NEVER resets the selection: this list is a HINT, not the truth. It can be stale (a
// weight downloaded since the last refresh) or partial (multi-lane — the tiers come from
// whichever lane answered, and the job may run on another one that ships more). The
// server re-reads the real file list per job, honours the tier when it is there, and says
// "⚠️ 该模型没有装所选精度" when it isn't — so an over-eager grey-out costs nothing here,
// while blanking the field silently swapped an explicit tier for auto, and auto's
// PREC_AUTO_ORDER starts at fp8 (picking bf16 then quietly produced an fp8 render).
function syncPrecisionOptions(model) {
  const tiers = state.comfyModelPrec && state.comfyModelPrec[model];
  if (!tiers) { annotateOptions(dom.comfyParamPrecision, () => false, "comfy_precision_absent", false); return; }
  annotateOptions(dom.comfyParamPrecision, (v) => !tiers.includes(v), "comfy_precision_absent", false);
}

// The "auto" fps/length the server picks per video model (mirrors videoPreset in
// server/comfy.js). Lets the ⚙ placeholders show the REAL default for the chosen
// model — WAN 14B is 16fps/81f, NOT the generic 24/49.
function videoAutoDefaults(modelName) {
  const m = (modelName || "").toLowerCase();
  // steps/cfg are included only where they DON'T depend on turbo (installed speed
  // LoRAs, which the frontend can't see): the placeholder shows "Auto (N)" when set,
  // else plain "Auto". Mirrors videoPreset in server/comfy.js. WAN 14B is left without
  // steps/cfg on purpose — its schedule flips between turbo (4/cfg1) and full (20/3.5).
  // LTX: steps/cfg are omitted for the same reason as WAN 14B — they flip with the
  // two-stage cascade (fixed sigma tables at cfg 1) vs the single-stage fallback
  // (30 steps / cfg 3), and the frontend can't see whether the distilled LoRA and
  // upscaler are installed. fps DOES differ per finetune: ltx-2.3's templates run
  // 25, Sulphur's run 24.
  // MSR runs its own FIXED distilled recipe (30 fps, 121 frames, an 8-step ManualSigmas
  // table at cfg 1). Unlike the cascade / WAN turbo paths, steps/cfg here never flip with an
  // unseen turbo flag — so surface the real numbers ("Auto (8)" / "Auto (1)") instead of a
  // bare "Auto". (The ⚙ steps/cfg fields are display-only for MSR — the sigma table is fixed —
  // but the value is worth showing.)
  if (m === "ltx-msr") return { fps: 30, length: 121, steps: 8, cfg: 1 };
  // LTX-2.5 sentinels (their names don't match the dotted regex below).
  if (m === "ltx25-union") return { fps: 24, length: 97, cfg: 1 };
  if (m === "ltx25-ingredients") return { fps: 24, length: 121, steps: 8, cfg: 1 };
  if (m === "ltx25-upscale" || m.startsWith("ltx25-fx-")) return { fps: 24, length: 121, steps: 8, cfg: 1 };
  if (m === "ltx25-outpaint" || m === "ltx25-inpaint") return { fps: 24, length: 121, cfg: 1 };
  if (m === "ltx-foley") return { fps: 24, length: 89, steps: 30, cfg: 6 };
  if (m === "ltx-ia2v") return { fps: 24, cfg: 1 }; // length follows the speech
  if (m === "ltx25-track") return { fps: 24, length: 121, steps: 8, cfg: 1 };
  // LTX-2.5 BEFORE the generic LTX test (its filenames match both): 24 fps, 5 s → 121
  // frames, always cfg 1 (distilled transformer). Steps still flip with the unseen
  // two-stage-vs-single-stage choice, so they stay a bare "Auto" like the 2.3 cascade.
  if (/ltx.?2[._]5/.test(m)) return { fps: 24, length: 121, cfg: 1 };
  if (LTX_RE.test(m)) return { fps: /sulphur(?![-_. ]?3)/.test(m) ? 24 : 25, length: 97 };
  if (/hunyuan/.test(m)) return { fps: 24, length: 49, steps: 20, cfg: 6 };
  // Phantom: fixed 50-step / cfg 7.5 (uni_pc) — no distill LoRA, so it never varies.
  if (/phantom/.test(m)) return { fps: 24, length: 81, steps: 50, cfg: 7.5 };
  // Bernini matches none of the rules below (its name carries no "wan"), so without
  // this it fell through to null and the ⚙ showed the generic Auto (24) / Auto (49)
  // rather than the 16 / 81 the server actually uses. (Its steps field is hidden —
  // bernini isn't samplerTunable — so no steps/cfg needed here.)
  if (/bernini/.test(m)) return { fps: 16, length: 81 };
  if (/wan/.test(m)) return /14b/.test(m) ? { fps: 16, length: 81 } : { fps: 24, length: 49, steps: 20, cfg: 5 };
  return null;
}

// What a model is FOR, in one line — "what it does + when to pick it". Unlike
// comfyModelComponents (which describes the wiring), this is the chooser's text: it
// goes under the dropdown and on each option's tooltip. Keyed off the same filename
// ladder, so a model that gains a description here needs no other change.
//
// Order matters exactly as it does below: the sentinels overlap ("scail2_animate"
// contains "animate", "bernini_insert" contains "bernini"), so the MOST specific
// name has to be tested first.
function comfyModelHint(name) {
  const n = (name || "").toLowerCase();
  if (!n) return "";
  // Pipelines that aren't really "models" (sentinels for a whole workflow).
  if (/image-upscale/.test(n)) return t("oll_hint_imageUpscale");
  if (/video-enhance/.test(n)) return t("oll_hint_videoEnhance");
  // 3D chains — hunyuan_3d BEFORE the generic /hunyuan/ (HunyuanVideo) test.
  if (/hunyuan[._-]?3d/.test(n)) return t("oll_hint_hunyuan3d");
  if (/pixal[._-]?3d/.test(n)) return t("oll_hint_pixal3d");
  if (/trellis[._-]?2/.test(n)) return t("oll_hint_trellis2");
  if (n === "triposplat") return t("oll_hint_triposplat");
  if (n === "moge-mesh") return t("oll_hint_mogeMesh");
  if (n === "moge-panorama") return t("oll_hint_mogePano");
  // Video, needs a source clip. scail BEFORE animate — see above.
  if (n === "infinitetalk") return t("oll_hint_infinitetalk");
  if (n === "infinitetalk_speak") return t("oll_hint_infinitetalkSpeak");
  if (n === "longcat_avatar") return t("oll_hint_longcatAvatar");
  if (/scail/.test(n)) return /animate/.test(n) ? t("oll_hint_scail2Animate") : t("oll_hint_scail2Replace");
  if (/animate/.test(n)) return /replace/.test(n) ? t("oll_hint_animateReplace") : t("oll_hint_animateMove");
  // Bernini image tasks BEFORE the generic bernini branch — their sentinels all
  // contain "bernini" and would otherwise get the video-edit hint.
  if (/bernini_image_edit/.test(n)) return t("oll_hint_berniniImgEdit");
  if (/bernini_subject_image/.test(n)) return t("oll_hint_berniniSubjectImg");
  if (/bernini_text_image/.test(n)) return t("oll_hint_berniniT2i");
  if (/bernini/.test(n)) return /insert/.test(n) ? t("oll_hint_berniniInsert") : t("oll_hint_bernini");
  // Video, generates from text/image.
  if (/phantom/.test(n)) return t("oll_hint_phantom");
  if (/vace/.test(n)) return t("oll_hint_vace");
  if (/wan/.test(n)) return /14b/.test(n) || n === "wan2.2_14b" ? t("oll_hint_wan14b") : t("oll_hint_wan5b");
  if (/hunyuan/.test(n)) return t("oll_hint_hunyuan");
  // MiniMax H3 — ref2va first. H3_RE covers the community grafts too (10Eros-Max),
  // which are the same architecture and want the same hint.
  if (H3_RE.test(n)) return H3_REF_RE.test(n) ? t("oll_hint_minimaxH3Ref") : t("oll_hint_minimaxH3");
  // MSR + Union Control before the generic LTX test — both are distinct LTX modes.
  if (n === "ltx-msr") return t("oll_hint_ltxMsr");
  // The 2.5 union has the same contract and behavior as the 2.3 line (only the stack
  // underneath changed), so it shares the hint; ingredients gets its own.
  if (n === "ltx-union" || n === "ltx25-union") return t("oll_hint_ltxUnion");
  if (n === "ltx25-ingredients") return t("oll_hint_ltx25Ingredients");
  if (n === "ltx25-upscale") return t("oll_hint_ltx25Upscale");
  if (n.startsWith("ltx25-fx-")) return t("oll_hint_ltx25Fx");
  if (n === "ltx25-outpaint") return t("oll_hint_ltx25Outpaint");
  if (n === "ltx25-inpaint") return t("oll_hint_ltx25Inpaint");
  if (n === "ltx-foley") return t("oll_hint_ltxFoley");
  if (n === "ltx-ia2v") return t("oll_hint_ltxIa2v");
  if (n === "ltx25-track") return t("oll_hint_ltx25Track");
  if (LTX_RE.test(n)) return t("oll_hint_ltx");
  // Image edit (needs a reference image + an instruction).
  if (/kontext/.test(n)) return t("oll_hint_kontext");
  if (/boogu.*edit/.test(n)) return t("oll_hint_booguEdit");
  if (n === "qwen-control" || n === "qwen-control-2512") return t("oll_hint_qwenControl");
  if (n === "qwen-control-patch") return t("oll_hint_qwenControlPatch");
  if (n === "qwen-control-lora") return t("oll_hint_qwenControlLora");
  if (n === "qwen-inpaint") return t("oll_hint_qwenInpaint");
  if (n === "qwen-layered") return t("oll_hint_qwenLayered");
  if (n === "qwen-relight") return t("oll_hint_qwenRelight");
  if (n === "qwen-angles") return t("oll_hint_qwenAngles");
  if (/qwen.*edit.*2511|qwen.*2511/.test(n)) return t("oll_hint_qwenEdit2511");
  if (/qwen.*edit/.test(n)) return t("oll_hint_qwenEdit");
  if (/omnigen/.test(n)) return t("oll_hint_omnigen");
  if (/pix2pix|ip2p|instruct/.test(n)) return t("oll_hint_pix2pix");
  if (/hidream.?e1/.test(n)) return t("oll_hint_hidreamE1");
  // Image generation.
  if (/hidream.?o1/.test(n)) return t("oll_hint_hidreamO1");
  if (/hidream.?i1/.test(n)) return t("oll_hint_hidreamI1");
  if (/z.?image/.test(n)) return t("oll_hint_zImage");
  if (/boogu/.test(n)) return /turbo/.test(n) ? t("oll_hint_booguTurbo") : t("oll_hint_booguBase");
  if (/qwen.?image.?2[._-]?1(?![0-9]).*turbo/.test(n)) return t("oll_hint_qwen21turbo");
  // 2.1 before the base line: it matches the same pattern and is a different model.
  if (/qwen.?image.?2[._-]?1(?![0-9])/.test(n)) return t("oll_hint_qwen21");
  if (/qwen.?image/.test(n)) return t("oll_hint_qwenImage");
  if (H3IMG_RE.test(n)) return t("oll_hint_h3image");
  if (SENSENOVA_RE.test(n)) return t("oll_hint_sensenova");
  if (IDEOGRAM_RE.test(n)) return t("oll_hint_ideogram");
  // FLUX 3 before the generic /flux/ line (Flux.1), which matches it too.
  if (/flux.?3.*klein.*base/.test(n)) return t("oll_hint_flux3base");
  if (/flux.?3.*klein/.test(n)) return t("oll_hint_flux3");
  if (/flux/.test(n)) return t("oll_hint_flux");
  if (/pony|xl\b|sdxl/.test(n)) return t("oll_hint_sdxl");
  return t("oll_hint_generic");
}

// Mirror the <select>'s current choice onto the picker button. The option's own text
// already carries the ⚠️ marker and capability dots, so reuse it verbatim rather than
// rebuilding the label (one formatting rule, not two).
export function syncComfyModelPickLabel() {
  if (!dom.comfyModelPickLabel || !dom.comfyModelSelect) return;
  const sel = dom.comfyModelSelect.selectedOptions && dom.comfyModelSelect.selectedOptions[0];
  dom.comfyModelPickLabel.textContent = sel ? sel.textContent : t("comfy_model_none");
  if (dom.comfyModelPickBtn) dom.comfyModelPickBtn.title = comfyModelHint(dom.comfyModelSelect.value);
}

// 4-column ComfyUI model picker — one column per model TYPE (image / edit / video /
// video-editing), which is what the flat dropdown had grown too long to convey. Picking
// writes back into the hidden <select> and fires `change`, so every existing reader
// (saved settings, multi-hint, ⚙ visibility, placeholders…) keeps working untouched.
// Classify a video model NAME to an image→video family, for the 🟡 comparison table.
// Classify a video model NAME to a family, for the legend comparison tables. Mirrors the
// capsFor / videoTypeOf grouping in server/comfy.js. Order matters: scail before animate
// (the "scail2_animate" sentinel contains "animate"), and union / msr before the generic
// /ltx/. One classifier serves all three tables (i2v / t2v / v2v); each table's own row
// set decides which of these families it actually lists.
function videoFamilyOf(name) {
  const n = (name || "").toLowerCase();
  if (/infinitetalk/.test(n)) return "infinitetalk";
  if (/longcat/.test(n)) return "longcat";
  if (/scail/.test(n)) return "scail";
  if (/animate/.test(n)) return "animate";
  if (/phantom/.test(n)) return "phantom";
  if (/bernini/.test(n)) return "bernini";
  if (/union/.test(n)) return "ltxunion";            // before the generic /ltx/
  if (/msr/.test(n)) return "ltxmsr";                // before the generic /ltx/
  if (/ia2v/.test(n)) return "ltxia2v";              // before the generic /ltx/
  if (/ltx|sulphur(?![-_. ]?3)/.test(n)) return "ltx";   // Sulphur 3 is H3, not LTX
  if (/hunyuan/.test(n)) return "hunyuan";
  if (/fun.?vace/.test(n)) return "funvace";
  if (/14b/.test(n) || n === "wan2.2_14b") return "wan14b";
  if (/ti2v.*5b/.test(n) || (/wan/.test(n) && /5b/.test(n))) return "wan5b";
  return null;
}

// Classify a txt2img / img2img (🔵) model NAME to a family. `edit` must be excluded
// (those are 🟠), but HiDream-O1 legitimately carries both — here it's the t2i side.
function imageFamilyOf(name) {
  const n = (name || "").toLowerCase();
  if (/bernini/.test(n)) return "berniniT2i";
  if (/hidream.?o1/.test(n)) return "hidreamo1";
  if (/hidream.?i1/.test(n)) return "hidreami1";
  if (/z.?image/.test(n)) return "zimage";
  if (/boogu/.test(n)) return /turbo/.test(n) ? "booguturbo" : "boogubase";
  if (/qwen/.test(n)) return "qwenimage";
  if (/flux.?3.*klein/.test(n)) return "flux3";   // before /flux/, which is Flux.1's row
  if (H3IMG_RE.test(n)) return "h3image";
  if (SENSENOVA_RE.test(n)) return "sensenova";
  if (IDEOGRAM_RE.test(n)) return "ideogram";
  if (/flux/.test(n)) return "flux";
  if (/pony/.test(n)) return "pony";
  return null;
}

// Classify an instruction-edit (🟠) model NAME to a family. Order matters: the *-edit
// variants must beat the base model's token (qwen-edit vs qwen-image, boogu-edit vs boogu).
function editFamilyOf(name) {
  const n = (name || "").toLowerCase();
  if (/kontext/.test(n)) return "kontext";
  if (/qwen.*edit/.test(n)) return "qwenedit";
  if (/boogu.*edit/.test(n)) return "booguedit";
  if (/omnigen/.test(n)) return "omnigen";
  if (/hidream.?e1/.test(n)) return "hidreame1";
  if (/pix2pix|ip2p|instruct/.test(n)) return "ip2p";
  if (/bernini/.test(n)) return "berniniEdit";
  return null;
}

// The families present in the current picker for a given capability dot, using the
// supplied classifier. Only READY, installed models count — an unverified/not-wired one
// (fun_vace, the regressed HiDream-O1, …) is left out so the comparison only lists
// options that actually work.
function familiesPresent(dot, classify) {
  const fams = new Set();
  for (const g of state.comfyModelGroups || []) {
    for (const it of g.items || []) {
      if (!it.ready || !it.dots || !it.dots.includes(dot)) continue;
      const f = classify(it.name);
      if (f) fams.add(f);
    }
  }
  return fams;
}

// Build one capability's comparison as a real <table> (rows = installed models with that
// dot, columns = the traits that decide the choice). Rows are sorted by model name
// (first letter), so the order doesn't depend on the i18n row order. Null if none.
function buildCompareTable(dot, classify, colsKey, rowsKey) {
  const present = familiesPresent(dot, classify);
  if (!present.size) return null;
  const cols = t(colsKey).split("‖");
  const rows = t(rowsKey).split("\n")
    .map((l) => l.split("‖"))
    .filter((p) => present.has(p[0]))
    .sort((a, b) => a[1].localeCompare(b[1])); // p[1] = display name → alphabetical
  if (!rows.length) return null;
  const table = document.createElement("table");
  table.className = "comfyCapTable";
  const htr = table.createTHead().insertRow();
  for (const c of cols) { const th = document.createElement("th"); th.textContent = c; htr.appendChild(th); }
  const tb = table.createTBody();
  for (const p of rows) {
    const tr = tb.insertRow();
    // p = [familyKey, DisplayName, ...cells]; skip the family key.
    for (let ci = 0; ci < cols.length; ci++) { tr.insertCell().textContent = p[ci + 1] || ""; }
  }
  return table;
}

// Attach a hover comparison card to a legend segment. The card is a fixed-position
// element on <body> (so it escapes the modal's overflow), shown on enter, removed on
// leave; openComfyModelPicker's close() also sweeps any stray card.
function attachCompareTooltip(span, dot, classify, titleKey, colsKey, rowsKey) {
  const table = buildCompareTable(dot, classify, colsKey, rowsKey);
  if (!table) return; // no such models installed → leave the legend item plain
  span.classList.add("hasCapTip");
  let tip = null;
  const show = () => {
    if (tip) return;
    tip = document.createElement("div");
    tip.className = "comfyCapTooltip";
    const title = document.createElement("div");
    title.className = "comfyCapTipTitle";
    title.textContent = t(titleKey);
    tip.append(title, table);
    document.body.appendChild(tip);
    // Prefer above the legend (which sits at the modal's bottom); flip below if cramped.
    const r = span.getBoundingClientRect();
    const tr = tip.getBoundingClientRect();
    const left = Math.min(Math.max(8, r.left), window.innerWidth - tr.width - 8);
    let top = r.top - tr.height - 8;
    if (top < 8) top = Math.min(r.bottom + 8, window.innerHeight - tr.height - 8);
    tip.style.left = `${Math.max(8, left)}px`;
    tip.style.top = `${Math.max(8, top)}px`;
  };
  const hide = () => { if (tip) { tip.remove(); tip = null; } };
  span.addEventListener("mouseenter", show);
  span.addEventListener("mouseleave", hide);
}

export function openComfyModelPicker() {
  const groups = state.comfyModelGroups || [];
  if (!groups.length) return;
  const current = dom.comfyModelSelect ? dom.comfyModelSelect.value : "";
  // Layout for THIS opening only — by category, always. Deliberately not remembered:
  // the categories are how the models are meant to be read, and "by name" is a lookup
  // aid you reach for on the spot, not a mode to get stuck in.
  let flatMode = false;

  const overlay = document.createElement("div");
  overlay.className = "zoteroImportOverlay";   // reuse the modal chrome
  overlay.innerHTML = `
    <div class="zoteroImportDialog comfyPickDialog" role="dialog" aria-modal="true" aria-label="${t("cmp_title")}">
      <div class="zoteroImportHead">
        <span class="zoteroImportTitle">🎛 ${t("cmp_title")}</span>
        <button type="button" class="zoteroImportClose" title="${t("mb_close")}">✕</button>
      </div>
      <div class="modelBrowserBar">
        <input type="text" class="modelBrowserSearch comfyPickSearch" placeholder="${t("cmp_search")}" />
        <button type="button" class="comfyPickModeBtn"></button>
        <span class="modelBrowserCount comfyPickCount"></span>
        <div class="comfyPickGpu"></div>
      </div>
      <div class="zoteroImportBody comfyPickBody"><div class="comfyPickCols"></div></div>
      <div class="comfyPickLegend"></div>
    </div>`;
  document.body.appendChild(overlay);

  const close = () => {
    document.removeEventListener("keydown", onEsc);
    document.querySelectorAll(".comfyCapTooltip").forEach((el) => el.remove()); // any open hover card
    overlay.remove();
  };
  const onEsc = (e) => { if (e.key === "Escape") close(); };
  // Detected GPU badge — "🖥 NVIDIA GeForce RTX 5090 · 31.8 GB" per online endpoint. The
  // VRAM shown is what drives the Wan Animate segment cap (see animateSegmentCap).
  const gpuEl = overlay.querySelector(".comfyPickGpu");
  const devs = (state.comfyDevices || []).filter((d) => d && (d.gpuName || d.vramGib));
  if (devs.length) {
    gpuEl.textContent = "";
    devs.forEach((d, i) => {
      const chip = document.createElement("span");
      chip.className = "comfyPickGpuChip";
      const vram = (typeof d.vramGib === "number" && d.vramGib > 0)
        ? ` · ${d.vramGib.toFixed(d.vramGib < 100 ? 1 : 0)} GB` : "";
      chip.textContent = `🖥 ${d.gpuName || t("comfy_gpu_unknown")}${vram}`;
      if (d.hostname) chip.title = d.hostname;
      gpuEl.appendChild(chip);
      if (i < devs.length - 1) gpuEl.appendChild(document.createTextNode("  "));
    });
  } else {
    gpuEl.style.display = "none"; // nothing detected (offline / no CUDA) → don't show an empty row
  }
  overlay.querySelector(".zoteroImportClose").addEventListener("click", close);
  overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
  document.addEventListener("keydown", onEsc);
  // Legend: split the "·"-joined caps into individual spans so the image→video (🟡)
  // one can carry a rich hover comparison of the i2v models actually installed.
  const legendEl = overlay.querySelector(".comfyPickLegend");
  legendEl.textContent = "";
  const legendSegs = t("comfy_caps_legend").split(" · ");
  legendSegs.forEach((seg, i) => {
    const span = document.createElement("span");
    span.className = "comfyCapLegendItem";
    span.textContent = seg;
    if (seg.includes("🔵")) attachCompareTooltip(span, "🔵", imageFamilyOf, "comfy_img_cmpTitle", "comfy_img_cmpCols", "comfy_img_cmpRows");
    else if (seg.includes("🟠")) attachCompareTooltip(span, "🟠", editFamilyOf, "comfy_edit_cmpTitle", "comfy_edit_cmpCols", "comfy_edit_cmpRows");
    else if (seg.includes("🟡")) attachCompareTooltip(span, "🟡", videoFamilyOf, "comfy_i2v_cmpTitle", "comfy_i2v_cmpCols", "comfy_i2v_cmpRows");
    else if (seg.includes("🟢")) attachCompareTooltip(span, "🟢", videoFamilyOf, "comfy_t2v_cmpTitle", "comfy_t2v_cmpCols", "comfy_t2v_cmpRows");
    else if (seg.includes("🟣")) attachCompareTooltip(span, "🟣", videoFamilyOf, "comfy_v2v_cmpTitle", "comfy_v2v_cmpCols", "comfy_v2v_cmpRows");
    legendEl.appendChild(span);
    if (i < legendSegs.length - 1) legendEl.appendChild(document.createTextNode(" · "));
  });

  const colsEl = overlay.querySelector(".comfyPickCols");
  const countEl = overlay.querySelector(".comfyPickCount");
  const searchEl = overlay.querySelector(".comfyPickSearch");
  const modeBtn = overlay.querySelector(".comfyPickModeBtn");

  const pick = (name) => {
    if (!dom.comfyModelSelect) return;
    dom.comfyModelSelect.value = name;
    // The <select> is authoritative; everything downstream listens for its change.
    dom.comfyModelSelect.dispatchEvent(new Event("change", { bubbles: true }));
    syncComfyModelPickLabel();
    close();
  };

  // One model row. Identical in both layouts — only where the rows are placed differs.
  // DOM APIs, not innerHTML: these labels come from model FILENAMES on disk.
  const makeRow = (it) => {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "comfyPickRow" + (it.name === current ? " isCurrent" : "") + (it.ready ? "" : " isUnverified");
    row.title = it.hint || "";
    const nameEl = document.createElement("span");
    nameEl.className = "comfyPickName";
    nameEl.textContent = (it.ready ? "" : "⚠️ ") + it.label;
    row.appendChild(nameEl);
    if (it.dots) {
      const dotsEl = document.createElement("span");
      dotsEl.className = "comfyPickDots";
      dotsEl.textContent = it.dots;
      row.appendChild(dotsEl);
    }
    row.addEventListener("click", () => pick(it.name));
    return row;
  };

  const matches = (it, q) => !q || it.label.toLowerCase().includes(q) || it.name.toLowerCase().includes(q);

  // BY CATEGORY — one column per group, in the fixed group order (image → edit →
  // video → video-in → 3D), each column already sorted by name.
  const renderGrouped = (q) => {
    let shown = 0, total = 0;
    for (const g of groups) {
      total += g.items.length;
      const items = g.items.filter((it) => matches(it, q));
      shown += items.length;
      const col = document.createElement("div");
      col.className = "comfyPickCol";
      const head = document.createElement("div");
      head.className = "comfyPickColHead";
      head.textContent = t(g.key);
      col.appendChild(head);
      if (!items.length) {
        const none = document.createElement("div");
        none.className = "comfyPickNone";
        none.textContent = q ? t("cmp_noMatch") : "—";
        col.appendChild(none);
      }
      for (const it of items) col.appendChild(makeRow(it));
      colsEl.appendChild(col);
    }
    return { shown, total };
  };

  // BY NAME — every model in one A→Z list, category boundaries dropped. The groups are
  // disjoint (each model lands in exactly one bucket in loadComfyModels), so flattening
  // can't duplicate a row and the totals stay comparable between the two modes. The
  // columns here are CSS multicol, so the list reads DOWN each column and continues at
  // the top of the next — the order a phone book has, not a spreadsheet's.
  const renderFlat = (q) => {
    const all = groups.flatMap((g) => g.items);
    // Same collator as the per-group sort (numeric so "Wan 2.2" precedes "Wan 10").
    const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
    const items = all.filter((it) => matches(it, q)).sort((a, b) => collator.compare(a.label, b.label));
    const list = document.createElement("div");
    list.className = "comfyPickFlat";
    if (!items.length) {
      const none = document.createElement("div");
      none.className = "comfyPickNone";
      none.textContent = t("cmp_noMatch");
      list.appendChild(none);
    }
    for (const it of items) list.appendChild(makeRow(it));
    colsEl.appendChild(list);
    return { shown: items.length, total: all.length };
  };

  const render = () => {
    const q = searchEl.value.trim().toLowerCase();
    colsEl.textContent = "";
    colsEl.classList.toggle("isFlat", flatMode);
    // The button names the layout it switches TO, so it reads as an action.
    modeBtn.textContent = flatMode ? t("cmp_modeGroup") : t("cmp_modeFlat");
    modeBtn.title = flatMode ? t("cmp_modeGroupTip") : t("cmp_modeFlatTip");
    const { shown, total } = flatMode ? renderFlat(q) : renderGrouped(q);
    countEl.textContent = t("mb_count", { shown, total });
  };
  render();
  searchEl.addEventListener("input", render);
  modeBtn.addEventListener("click", () => {
    flatMode = !flatMode;
    render();
    searchEl.focus();   // keep typing where it was; the button is a detour, not a target
  });
  searchEl.focus();
}

// The key ComfyUI workflow components hey-koko wires for a model — inferred from
// its filename (mirrors the build functions in server/comfy.js). Shown in the ⚙
// panel so the user can see the pipeline a model actually runs.
function comfyModelComponents(name) {
  const n = (name || "").toLowerCase();
  // Video
  if (/image-upscale/.test(n)) return t("oll_comp_imageUpscale");
  if (/video-enhance/.test(n)) return t("oll_comp_videoEnhance");
  // 3D — ahead of the /hunyuan/ video line below, which would call Hunyuan3D HunyuanVideo,
  // and of the generic checkpoint line the rest would otherwise fall through to.
  if (/pixal[._-]?3d|trellis[._-]?2/.test(n)) {
    const pixal = /pixal/.test(n);
    return `${pixal ? "Pixal3D (keeps the photo's camera view)" : "TRELLIS.2"} · UNETLoader · CLIPVision DINOv3 ViT-L · BiRefNet cut-out`
      + `${pixal ? " · MoGe-2 → camera FOV · Pixal3DConditioning" : " · Trellis2Conditioning"}`
      + " · KSampler ×4 (structure → shape → 1536 upsample → texture) · RemeshMesh → DecimateMesh 700k → UnwrapMesh → PBR bake · SaveGLB";
  }
  if (/hunyuan[._-]?3d/.test(n)) return "Hunyuan3D 2.1 · ImageOnlyCheckpointLoader · BiRefNet cut-out · Hunyuan3Dv2Conditioning · KSampler · VAEDecodeHunyuan3D → VoxelToMesh · SaveGLB · optional PBR paint (Hy3D21 multi-view bake)";
  if (n === "triposplat") return "TripoSplat · UNETLoader · CLIPVision DINOv3 ViT-H · TripoSplatConditioning · KSampler · VAEDecodeTripoSplat → SplatToMesh · SaveGLB";
  if (/^moge/.test(n)) return "MoGe-2 · MoGeInference → MoGePointMapToMesh · SaveGLB";
  // Songs — ahead of the generic checkpoint line at the bottom, which would describe
  // Flash (a checkpoint) as CLIPTextEncode → KSampler, and Music 3 the same way.
  if (/ace.?music.?v?1.?flash/.test(n)) return "ACE Music v1 Flash · CheckpointLoaderSimple (planner/composer LM + DiT + decoder in one file) · AceMusicFlashGenerateABC (YAML plan + ABC score) → TextEncodeAceMusicFlash (music tokens) · KSampler ab3/simple, 15 steps, cfg 1 · VAEDecodeAudio · 48 kHz stereo, up to 600 s";
  if (/minimax.?music.?3/.test(n)) return "MiniMax Music 3 · UNETLoader · CLIP minimax_music3_text_encoder(minimax) · VAE minimax_music3_dav · MiniMaxMusic3TextEncode (LM writes the acoustic tokens) · KSampler euler/simple, 30 steps, cfg 1.7 · 44.1 kHz stereo, up to 360 s";
  // scail BEFORE animate: the "scail-2 (animate)" sentinel is literally
  // "scail2_animate", so a bare /animate/ test claimed it ran Wan Animate's pipeline.
  if (/scail/.test(n)) return "SCAIL-2 (character animation) · UNETLoader + lightx2v + DPO LoRA · SAM3 open-vocabulary subject tracking (no DWPose) · WanSCAILToVideo · reference_image batch + mask, paired by batch index";
  if (/animate/.test(n)) return "Wan Animate (pose transfer) · UNETLoader + lightx2v + relight LoRA · ModelSamplingSD3 · LoadVideo→DWPose(pose+face) · WanAnimateToVideo · segment length adapts to resolution (≤640: 241f · 720p: 161f · 1080p: 65f) — a longer source is generated in chunks with continue_motion for seamless joins, then merged";
  if (/phantom/.test(n)) return "Phantom (subject→video) · UNETLoader · CLIP umt5(wan) · VAE wan_2.1 · ModelSamplingSD3 · WanPhantomSubjectToVideo (reference subjects, no driving video) · DualCFGGuider(regular: g_text + g_img) · SamplerCustomAdvanced (uni_pc)";
  if (/bernini/.test(n)) return "WAN2.2 MoE · UNETLoader ×2 · CLIP umt5(wan) · VAE wan_2.1 · BerniniConditioning · SamplerCustom ×2 · v2v: LoadVideo→GetVideoComponents (keeps source fps + audio) · attach a video to edit it (v2v), + images as reference views (rv2v), or images alone → image-to-video · turbo: LightX2V distill LoRA";
  if (/wan/.test(n)) return /14b/.test(n) || n === "wan2.2_14b"
    ? "WAN2.2 14B MoE · UNETLoader ×2 · CLIP umt5 · VAE wan_2.1 · WanImageToVideo · KSamplerAdvanced ×2 · turbo: LightX2V 4-step LoRA"
    : "WAN2.2 5B · UNETLoader · CLIP umt5 · VAE wan_2.2 · WanImageToVideo · KSampler";
  if (/hunyuan/.test(n)) return "HunyuanVideo · UNETLoader · CLIP clip_l + llava · VAE hunyuan · KSampler";
  if (n === "ltx-msr") return "LTX-2.3 MSR · UNETLoader(distilled) + ckpt VAE · LTXICLoRALoader · LiconMSR · LTXAddVideoICLoRAGuide · PromptRelayEncode · LTX2_NAG (+audio)";
  if (n === "ltx-union") return "LTX-2.3 Union Control · CheckpointLoader(distilled) · LoraLoaderModelOnly(union-control IC-LoRA) → GetICLoRAParameters · LoadVideo→GetVideoComponents→MoGe depth · LTXVImgToVideoInplace(ref frame) · LTXVAddGuide(depth + iclora_parameters) · KSampler 8-step (+audio)";
  if (n === "ltx25-upscale") return "LTX-2.5 Pixel Upscale ×2 · UNETLoader(distilled) + LTXICLoRALoader(pixel-spatial-upscaler) · source clip as half-size reference → 2× re-render · source audio frozen · 8-step single-stage";
  if (n.startsWith("ltx25-fx-")) return "LTX-2.5 effect IC-LoRA · UNETLoader(distilled) + LTXICLoRALoader(effect) · source clip as reference → re-render at its own size · source audio frozen · 8-step single-stage";
  if (n === "ltx25-outpaint") return "LTX-2.5 Outpaint · in-outpainting IC-LoRA · source fitted into the target canvas, padding = mask · two-stage: 8-step half-size → pixel blend → ×2 re-encode → 2-step refine · source audio frozen";
  if (n === "ltx25-inpaint") return "LTX-2.5 Inpaint · in-outpainting IC-LoRA · SAM2 tracks the 🎯 object → dilated mask · two-stage: 8-step half-size → pixel blend → ×2 re-encode → 2-step refine · source audio frozen";
  if (n === "ltx25-track") return "LTX-2.5 Motion Track · UNETLoader(distilled) + LTXICLoRALoader(motion-track) · --track trajectories → LTXVDrawTracks dot video → LTXAddVideoICLoRAGuide · optional start still (0.7) · 8-step single-stage (+audio)";
  if (n === "ltx-ia2v") return "LTX-2.3 ia2v · CheckpointLoader(dev) + distilled LoRA 0.5 · speech → LTXVAudioVAEEncode, frozen by SetLatentNoiseMask(0) · photo → LTXVImgToVideoInplace 0.7/1.0 · two-stage: 8-step half-size → latent ×2 → 3-step refine";
  if (n === "ltx-foley") return "LTX-2.3 Foley V2A · CheckpointLoader(dev) + foley LoRA · video latent frozen, audio denoised (LTXVSetAudioVideoMaskByTime) · MultimodalGuider cfg 6 / STG block 29 · 30 steps";
  if (n === "ltx25-union") return "LTX-2.5 Union Control · UNETLoader(distilled) + LTXICLoRALoader(union-control) · LoadVideo→MoGe depth · LTXAddVideoICLoRAGuide · two-stage: 8-step at depth size → latent ×2 → 3-step refine (+audio)";
  if (n === "ltx25-ingredients") return "LTX-2.5 Ingredients · UNETLoader(distilled) + LTXICLoRALoader(ingredients) · references stitched into one sheet → LTXAddVideoICLoRAGuide (sheet on every frame) · 8-step single-stage (+audio)";
  if (/ltx.?2[._]5/.test(n)) return "LTX-2.5 · UNETLoader(distilled) · CLIP gemma4-12b(ltxv) · video+audio VAE · LTXVDualCFGGuider · two-stage: 8-step half-size → latent ×2 → 3-step refine (+audio)";
  if (LTX_RE.test(n)) return "LTX-2 · CheckpointLoader · LTXAVTextEncoder(gemma) · LTXVConditioning · KSampler (+audio)";
  // Edit
  if (/kontext/.test(n)) return "FLUX Kontext · UNETLoader · DualCLIP(t5+clip_l) · VAE ae · ReferenceLatent · FluxGuidance · KSampler";
  if (/boogu.*edit/.test(n)) return "boogu edit · UNETLoader · CLIP qwen3vl(boogu) · VAE flux1 · TextEncodeBooguEdit · ModelSamplingAuraFlow · KSampler";
  if (/qwen.*edit/.test(n)) return "Qwen-Image-Edit · UNETLoader · CLIP qwen2.5-vl(qwen_image) · VAE qwen_image · TextEncodeQwenImageEdit · KSampler";
  if (/omnigen/.test(n)) return "OmniGen2 · UNETLoader · CLIP qwen2.5-vl(omnigen2) · VAE ae · KSampler";
  if (/pix2pix|ip2p|instruct/.test(n)) return "InstructPix2Pix · CheckpointLoader · InstructPixToPixConditioning · DualCFGGuider · SamplerCustomAdvanced";
  if (/hidream.?e1/.test(n)) return "HiDream-E1 · UNETLoader · QuadrupleCLIPLoader · VAE ae · ModelSamplingSD3 · VAEEncode · KSampler";
  // txt2img
  if (/hidream.?i1/.test(n)) return "HiDream-I1 · UNETLoader · QuadrupleCLIPLoader · VAE ae · ModelSamplingSD3 · KSampler";
  // The distilled build, ahead of the 2.1 line that matches it too.
  if (/qwen.?image.?2[._-]?1(?![0-9]).*turbo/.test(n)) return "Qwen-Image-2.1 Turbo · UNETLoader · CLIP qwen3-vl-8b(qwen_image) · VAE qwen_image_2.1 (RGBA) · TextEncodeQwenImage21 (up to 10 references, <image1>…) · KSampler 8-step euler/linear_quadratic at cfg 1 (distilled — do not raise cfg)";
  // Qwen-Image-2.1 — a different architecture under the same family name, and it edits from
  // this same entry when pictures are attached. Ahead of the base line below, which would
  // otherwise claim it and describe the wrong encoder, VAE and schedule.
  if (/qwen.?image.?2[._-]?1(?![0-9])/.test(n)) return "Qwen-Image-2.1 · UNETLoader · CLIP qwen3-vl-8b(qwen_image) · VAE qwen_image_2.1 (RGBA) · TextEncodeQwenImage21 (up to 10 references, <image1>…) · KSampler 25-step, no shift node · text→image at cfg 1; with images attached it EDITS at cfg 2.5 (cfg 1 barely applies an edit)";
  // Qwen-Image BASE. Must stay in the txt2img block, AFTER the /qwen.*edit/ line above —
  // the edit variant matches this pattern too, and describing it as a plain txt2img chain
  // would drop the whole TextEncodeQwenImageEdit half of what it runs.
  if (/qwen.?image/.test(n)) return "Qwen-Image · UNETLoader · CLIP qwen2.5-vl(qwen_image) · VAE qwen_image · ModelSamplingAuraFlow · KSampler · turbo: Lightning LoRA (8-step / cfg 1) when installed, else 20-step / cfg 4";
  if (n === "krea2_style_ref") return "Krea-2 style reference · UNETLoader · LoraLoaderModelOnly(krea2_style_reference) · CLIP qwen3vl_4b(krea2) · VAE qwen_image · TextEncodeQwenImageEditPlus (1-3 style images) · FluxKontextMultiReferenceLatentMethod · ModelSamplingFlux · CFGGuider · SamplerCustomAdvanced (8-step)";
  if (/krea2/.test(n)) return "Krea-2 Turbo · UNETLoader · CLIP qwen3vl_4b(krea2) · VAE qwen_image · optional style LoRA (trigger word auto-appended) · KSampler (8-step, cfg 1)";
  if (/z.?image/.test(n)) return "Z-Image-Turbo · UNETLoader · CLIP qwen_3_4b(lumina2) · VAE ae · ModelSamplingAuraFlow · KSampler (8-step)";
  // FLUX 3 — ahead of the generic checkpoint line at the bottom, whose /flux/ test would
  // describe it as a Flux.1 checkpoint with FluxGuidance.
  if (H3IMG_RE.test(n)) return "MiniMax H3 Image · UNETLoader · CLIP qwen3vl_32b(minimax) · VAE minimax_h3_image · prompt expander (TextGenerateV2, qwen3.5-9b, MiniMax's PE prompts; separate pass that also picks the aspect ratio) · MiniMaxH3ImageConditioning (pictures = <Picture 1>…) · KSampler 6-step euler/simple, cfg 1 (distilled) · 4 MP default, 16 MP native";
  if (SENSENOVA_RE.test(n)) return "SenseNova U1.6 · CheckpointLoaderSimple (model + text + pixel VAE in one file) · optional 8-step LoRA (Turbo: 8 steps, cfg 1; else 50 steps, cfg 4) · prompt expander (TextGenerateV2, generic qwen3.5-9b, the Comfy-Org templates' system prompts) · HiDreamO1ReferenceImages + SenseNovaConditioning for edits · optional self-correction loop (StartLoop ×5 → SenseNovaConditioning → KSampler → SenseNovaInterleaveDecode) · EmptyHiDreamO1LatentImage, 4 MP default · KSampler euler/simple";
  if (IDEOGRAM_RE.test(n)) return "Ideogram 4.6 Dev · UNETLoader · CLIP qwen3vl_8b(ideogram4) · VAE flux2 · magic prompt (Ideogram46MagicPrompt, the magic-prompt LoRA on the same qwen3vl_8b; writes the JSON caption) · ReferenceMultiLatent keep resolution (edits; output = image 1's size) · Ideogram4Scheduler 12 steps (mu 1.25, std 2.25, alpha 0.25) · BasicGuider (no CFG) · euler · Ideogram46Snapback (edits)";
  if (/flux.?3.*klein.*base/.test(n)) return "FLUX 3 Klein Base · UNETLoader · CLIP qwen3vl_4b(flux3) · VAE flux2 · prompt upsampler (TextGenerate, qwen3.5-9b) · ReferenceMultiLatent (up to 10 references) · ModelSamplingFlux (alpha 16) · KSampler 50-step euler/simple, cfg 4";
  if (/flux.?3.*klein/.test(n)) return "FLUX 3 Klein · UNETLoader · CLIP qwen3vl_4b(flux3) · VAE flux2 · prompt upsampler (TextGenerate, qwen3.5-9b) · ReferenceMultiLatent (up to 10 references) · ModelSamplingFlux (alpha 16) · KSampler 16-step euler/simple, cfg 1 (distilled)";
  if (/boogu/.test(n)) return "boogu · UNETLoader · CLIP qwen3vl(boogu) · VAE flux1 · ModelSamplingAuraFlow · KSampler";
  if (!n) return "";
  return "Checkpoint · CheckpointLoaderSimple · CLIPTextEncode · KSampler" + (/flux/.test(n) ? " · FluxGuidance" : "");
}

// Show the "supports multi-image" hint when a multi-reference edit model
// (Qwen-Image-Edit) is selected, update the ⚙ fps/length placeholders to the
// selected video model's real "auto" values, and show its key pipeline components.
export function updateComfyMultiHint() {
  const v = dom.comfyModelSelect?.value;
  if (dom.comfyMultiHint) {
    const isMulti = !!(v && state.comfyMultiImageModels && state.comfyMultiImageModels.has(v));
    dom.comfyMultiHint.hidden = !isMulti;
  }
  const auto = (v && state.comfyVideoModels && state.comfyVideoModels.has(v)) ? videoAutoDefaults(v) : null;
  // Source-video models (bernini / animate): "auto" fps mirrors the source video,
  // not a fixed preset — make that explicit in the placeholder.
  const followsSource = !!(v && state.comfyVideoInModels && state.comfyVideoInModels.has(v));
  // …but bernini also runs source-less (i2v), where its own fps applies — promising
  // "same as source" there names a source that doesn't exist.
  const sourceOptional = !!(v && state.comfyVideoOptionalModels && state.comfyVideoOptionalModels.has(v));
  if (dom.comfyParamFps) {
    dom.comfyParamFps.placeholder = sourceOptional
      ? t("comfy_fps_source_opt", { fps: auto ? auto.fps : 16 })
      : (followsSource ? t("comfy_fps_source") : `Auto (${auto ? auto.fps : 24})`);
  }
  // "auto" length = the FULL source clip for source-driven models: Wan Animate (segmented +
  // merged past the single-pass cap) and LTX Union Control (single-pass, capped ≤241). Other
  // models use a fixed preset length.
  const lengthFollowsSource = !!(v && (/animate/i.test(v) || v === "ltx-union"));
  // The model's real frame grid, straight from the server's preset (no second table to
  // drift). Drives the field's min/max/step AND its tooltip, so the range the user is
  // offered is the range the generator will actually honour — MiniMax H3's 124-362 was
  // being clamped server-side while the field still advertised the generic 5-241/4n+1.
  const lenInfo = (v && state.comfyLenInfo && state.comfyLenInfo.get(v)) || null;
  if (dom.comfyParamLength) {
    const el = dom.comfyParamLength;
    el.placeholder = lengthFollowsSource ? t("comfy_length_source") : `Auto (${lenInfo ? lenInfo.auto : auto ? auto.length : 49})`;
    el.min = lenInfo ? lenInfo.min : 5;
    el.step = lenInfo ? lenInfo.step : 4;
    // No declared ceiling → keep the generic cap rather than removing the guard.
    el.max = lenInfo && lenInfo.max ? lenInfo.max : 241;
    // Frames are only meaningful next to the rate they play at, which is why the seconds
    // are spelled out: "124-362" means nothing until you know it is 5.2-15.1 s at 24 fps.
    const secs = (n) => (n / (lenInfo ? lenInfo.fps : 24)).toFixed(1);
    const tip = !lenInfo ? t("tip_videoLength")
      : lenInfo.max
        ? t("tip_videoLengthRange", { min: lenInfo.min, max: lenInfo.max, smin: secs(lenInfo.min), smax: secs(lenInfo.max), fps: lenInfo.fps, step: lenInfo.step })
        : t("tip_videoLengthGrid", { min: lenInfo.min, fps: lenInfo.fps, step: lenInfo.step });
    el.title = tip;
    if (dom.comfyParamLengthLabel) dom.comfyParamLengthLabel.title = tip;
  }
  // Steps / CFG show the model's real auto value when it's fixed (Phantom 50, LTX 30,
  // …). WAN 14B's flips with turbo, which the frontend can't detect — it keeps a bare
  // "Auto" rather than commit to a number that may be wrong.
  if (dom.comfyParamSteps) dom.comfyParamSteps.placeholder = auto && auto.steps != null ? `Auto (${auto.steps})` : "Auto";
  if (dom.comfyParamCfg) dom.comfyParamCfg.placeholder = auto && auto.cfg != null ? `Auto (${auto.cfg})` : "Auto";
  // "What is this model for" — under the dropdown, and on the closed select's own
  // tooltip. Re-applied to every option here too (rather than only at build time) so a
  // language switch relocalizes them without rebuilding the list.
  const hint = comfyModelHint(v);
  if (dom.comfyModelHint) {
    dom.comfyModelHint.textContent = hint;
    dom.comfyModelHint.hidden = !hint;
  }
  // Unverified / not-fully-wired model selected → prominent warning (the option's
  // ⚠️ marker is easy to miss once the dropdown is closed).
  if (dom.comfyModelWarn) {
    const unverified = !!(v && state.comfyModelReady && state.comfyModelReady[v] === false);
    dom.comfyModelWarn.textContent = unverified ? t("comfy_model_unverified") : "";
    dom.comfyModelWarn.hidden = !unverified;
  }
  if (dom.comfyModelSelect) {
    dom.comfyModelSelect.title = hint;
    for (const o of dom.comfyModelSelect.options) if (o.value) o.title = comfyModelHint(o.value);
  }
  // Keep the picker button showing whatever the <select> currently holds. Called from
  // here so a LANGUAGE SWITCH (which routes through this function) refreshes it too.
  syncComfyModelPickLabel();
  if (dom.comfyModelInfo) {
    const comps = comfyModelComponents(v);
    dom.comfyModelInfo.textContent = comps;
    dom.comfyModelInfo.hidden = !comps;
  }
  updateComfyParamVisibility();
}

// Show only the ⚙ params that apply to the selected ComfyUI model: hide the video-only block
// (length / fps / timeout / frame interpolation) for image models, the Wan-Animate-only knobs (torch.compile /
// relight / pick-person) for non-animate, the upscale knob for non-upscale, and Image-CFG for
// non-image. A pure upscale model shows only its own knob (no sampler / steps / prompt). No comfy
// model selected (Ollama image path) → leave the modal untouched.
// Per-codec default CRF — mirrors VIDEO_CRF_DEFAULT in server/comfy.js so the ⚙ CRF
// placeholder shows the value the server will actually use when the field is left empty.
const VIDEO_CRF_DEFAULT = { h264: 23, h265: 28 };

// Whether THIS browser can play H.265/HEVC in an mp4. Runtime capability, not platform:
// Safari yes; Chrome/Edge yes where the OS/GPU has a hardware HEVC decoder (common on
// recent machines, Mac or Windows); Firefox no. Used to warn before choosing H.265 and
// to decide whether a rendered H.265 clip needs the "download to view" fallback.
export function canPlayHevc() {
  const v = document.createElement("video");
  return !!(v.canPlayType('video/mp4; codecs="hvc1"') || v.canPlayType('video/mp4; codecs="hev1"'));
}

// Show the selected codec's default CRF in the field's placeholder (23 h264 / 28 h265),
// so an empty field visibly means "that codec's default", not "0".
function syncVideoCrfPlaceholder() {
  if (!dom.comfyParamVideoCrf) return;
  const codec = dom.comfyParamVideoCodec?.value === "h265" ? "h265" : "h264";
  dom.comfyParamVideoCrf.placeholder = `default ${VIDEO_CRF_DEFAULT[codec]} (${codec === "h265" ? "H.265" : "H.264"})`;
}

// A wide SCAIL-2 window is a per-GPU gamble, not a flat setting: chained segments live in
// ONE graph and each segment's output stays resident to condition the next, so the budget
// shrinks as the chain advances. On a 32GB card 2x at 736x1280 renders segment 1 and then
// dies in segment 2 with comfy_aimdo's `Fault failed: 2`. Warn instead of clamping — the
// user picked this deliberately, and whether it fits depends on clip length and resolution
// too, neither of which this knob knows. 40GB is the tier above the 5090's 32GB, so it is
// the point where the measured failure stops being the expected outcome.
export function updateScailWindowWarning() {
  const el = dom.comfyParamScailWindowWarn;
  if (!el) return;
  const mult = Number(dom.comfyParamScailWindow?.value || 1);
  const gib = state.comfyVramGib;
  const risky = mult > 1 && typeof gib === "number" && gib > 0 && gib < 40;
  el.textContent = risky ? t("warn_scailWindowVram", { gb: gib.toFixed(0) }) : "";
  el.hidden = !risky;
}

// ── ⚙ Video length: frames, or a duration ─────────────────────────────────────
// The field's unit is FRAMES, because that is what every generator actually takes and
// what its grid is expressed in. But nobody thinks in frames — they think "about ten
// seconds" — and the conversion needs the model's own fps and frame grid to come out
// right, which is exactly what the user doesn't have to hand. So the field also accepts
// a duration ("10s", "1.5s", "90 sec") and converts it here, in place, so the frame
// count it resolved to is visible BEFORE the render rather than inferred from the result.

// The frame grid + rate to convert against. min/step/max are read back off the input,
// where updateComfyMultiHint has already written the selected model's real preset
// values — so there is no second table here to drift out of step with the server's.
function lengthGrid() {
  const el = dom.comfyParamLength;
  const v = dom.comfyModelSelect?.value || "";
  const info = (v && state.comfyLenInfo && state.comfyLenInfo.get(v)) || null;
  // A ⚙ fps override changes what a second IS, but only on models whose rate the field
  // can actually reach — elsewhere the model's own rate is the only true one.
  const tunable = !!(state.comfyFpsTunable && state.comfyFpsTunable.has(v));
  const ovFps = tunable ? Number(dom.comfyParamFps?.value) : NaN;
  const min = Number(el?.min) || 5;
  return {
    min,
    step: Number(el?.step) || 4,
    max: Number(el?.max) || 0,
    // Grid origin, from the server's own preset. Absent (a model with no preset) → the
    // generic grid starts at min, which for those is 5 with step 4 = the 4n+1 rule.
    off: info && info.off != null ? info.off : min,
    fps: (isFinite(ovFps) && ovFps > 0) ? ovFps : (info ? info.fps : 24),
  };
}

// Nearest valid frame count for this model — a direct port of the server's snapLength,
// in the same order (clamp into the trained range, snap onto step·n + off, then push
// back inside if the snap left it), so the number shown here is the number rendered.
function snapFrames(n, g) {
  const hi = g.max || Infinity;
  let out = Math.round((Math.min(hi, Math.max(g.min, n)) - g.off) / g.step) * g.step + g.off;
  if (out < g.min) out += g.step;
  if (out > hi) out -= g.step;
  return out;
}

// Read the field as either a frame count or a duration. Accepts "10s", "10 s", "10sec",
// "10 seconds", the Chinese second-suffixes listed in the pattern below, and a bare
// number (frames). Returns null for anything unparseable — including the empty field,
// which means "Auto" and must be left exactly as it is.
function parseLength(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  const m = /^(\d+(?:\.\d+)?)\s*(s|sec|secs|second|seconds|秒|秒钟|秒鐘)$/i.exec(s);
  if (m) return { seconds: parseFloat(m[1]) };
  const n = /^(\d+(?:\.\d+)?)$/.exec(s);
  return n ? { frames: parseFloat(n[1]) } : null;
}

// Resolve whatever is typed to a snapped frame count and write it back. Runs on commit
// (blur / Enter), never mid-keystroke — rewriting "1" to "5" while someone is still
// typing "10s" would make the field impossible to use.
export function normalizeLengthField() {
  const el = dom.comfyParamLength;
  if (!el) return;
  const parsed = parseLength(el.value);
  if (!parsed) { if (el.value.trim()) el.value = ""; updateLengthHint(); return; }
  const g = lengthGrid();
  const frames = parsed.seconds != null ? parsed.seconds * g.fps : parsed.frames;
  el.value = String(snapFrames(frames, g));
  updateLengthHint();
}

// One grid step up or down — a text field has no spinner, so ↑/↓ are re-implemented on
// the model's REAL grid rather than the fixed 1 a number field would have used. From an
// empty field it starts at that model's own Auto length, so the first press lands
// somewhere sensible instead of at the bottom of the range.
export function stepLengthField(dir) {
  const el = dom.comfyParamLength;
  if (!el) return;
  const g = lengthGrid();
  const cur = parseLength(el.value);
  const info = state.comfyLenInfo?.get(dom.comfyModelSelect?.value || "");
  const from = cur
    ? (cur.seconds != null ? cur.seconds * g.fps : cur.frames)
    : (info ? info.auto : g.min);
  el.value = String(snapFrames(snapFrames(from, g) + (dir > 0 ? g.step : -g.step), g));
  updateLengthHint();
}

// Say what the current frame count is in seconds — the same arithmetic in reverse, so
// a converted duration can be checked against what was asked for, and a hand-typed
// frame count stops being an opaque number.
export function updateLengthHint() {
  const el = dom.comfyParamLengthHint;
  if (!el) return;
  const parsed = parseLength(dom.comfyParamLength?.value);
  const g = lengthGrid();
  if (!parsed) { el.hidden = true; el.textContent = ""; return; }   // empty = Auto; the field's own label carries the hiding
  const frames = parsed.seconds != null ? snapFrames(parsed.seconds * g.fps, g) : parsed.frames;
  el.textContent = t("comfy_lengthHint", { sec: (frames / g.fps).toFixed(1), frames: snapFrames(frames, g), fps: g.fps });
  el.hidden = false;
}

export function updateComfyParamVisibility() {
  const m = dom.comfyModelSelect?.value || "";
  if (!m) return;
  const upscale = /upscale|video-enhance/i.test(m);   // image-upscale / video-enhance → an upscale-model pipeline (no sampler/prompt)
  const video = !!(state.comfyVideoModels && state.comfyVideoModels.has(m)) || /video-enhance/i.test(m);
  // Wan Animate only — NOT SCAIL-2, whose "animate" mode sentinel also matches
  // /animate/ but shares none of these knobs (no torch.compile toggle, no relight
  // LoRA, and SAM3 picks the subject by text rather than a clicked point).
  const animate = /animate/i.test(m) && !/scail/i.test(m);
  // The 🎯 pick-person point ONLY reaches the graph in Replace mode (buildWanAnimate wires
  // maskPoint inside `if (replace)`); Move has no person to select, so the button is dead
  // there. Gate it on Replace alone so it doesn't imply an effect it can't have.
  const animateReplace = animate && /replace/i.test(m);
  const scail2 = /scail/i.test(m);                     // both SCAIL-2 entries — the real filename and the "animate" sentinel
  const diffusion = !upscale;                          // samples + takes a prompt (everything except the upscale pipelines)
  // 3D mesh models: image-conditioned only (no text encoder in any of these graphs),
  // so the prompt add-ons / guidance / denoise knobs would all silently do nothing.
  // Hunyuan3D is the one with a real KSampler, so it alone keeps the sampler row.
  const mesh = !!(state.comfyMeshModels && state.comfyMeshModels.has(m));
  // Audio-only (MiniMax Music 3, ACE Music v1 Flash): no pixels anywhere, so every size /
  // length / fps / interpolation / codec knob is meaningless — they get their own instead.
  const music = !!(state.comfyMusicModels && state.comfyMusicModels.has(m));
  // Lyrics and length are shared; the LM-stage cfg_scale and the tiled decode exist only
  // in Music 3's graph (Flash's LM has no cfg input, and its decoder already chunks).
  const music3 = music && /minimax.?music.?3/i.test(m);
  // Hunyuan3D and TripoSplat run real KSamplers; MoGe has none (pure estimation).
  const meshSampler = mesh && (/hunyuan[._-]?3d/i.test(m) || m === "triposplat");
  // Hide a field by its <label> (or by a shared wrapper when a pair lives on one
  // .comfyParamRow; the pick-person button has no label, so fall back to the element).
  const setVis = (el, on, sel) => { if (!el) return; const box = sel ? el.closest(sel) : (el.closest("label") || el); if (box) box.hidden = !on; };
  // Wan Dancer (music → dance) — its own genre/amplitude/duration/quality knobs; the
  // generic frame-length and fps fields are hidden for it (duration is picked in
  // SECONDS below, and the recipe's output rate is fixed at 30 fps).
  const dancer = /dancer/i.test(m);
  for (const el of [dom.comfyParamLyrics, dom.comfyParamMusicSeconds]) setVis(el, music);
  setVis(dom.comfyParamMusicCfg, music3);
  setVis(dom.comfyParamMusicTiled, music3, ".comfyParamCheck");
  for (const el of [dom.comfyParamDanceStyle, dom.comfyParamDanceAmplitude, dom.comfyParamDanceDuration]) setVis(el, dancer);
  setVis(dom.comfyParamDanceQuality, dancer, ".comfyParamCheck");
  // Video timing — gen length is diffusion-only (an upscale / VFI keeps the source's own length).
  setVis(dom.comfyParamLength, video && diffusion && !dancer);
  // A model absent from comfyFpsTunable has a fixed rate (older server sends no such
  // flag, so an EMPTY set must not hide the field for everyone — hence the size check).
  const fpsTunable = !state.comfyFpsTunable?.size || state.comfyFpsTunable.has(m);
  // The enhance pipeline is excluded by name as well as by the flag: its ⚙ fps field
  // resamples the SOURCE (duplicated/dropped frames, no interpolation), and the empty-set
  // fallback above — meant for older servers — would otherwise put it back on the one
  // entry where a frame-rate control is most misleading. That set is empty exactly when
  // ComfyUI is unreachable, which is also when the two model-free tools are all that is
  // listed, so this is not a rare path.
  setVis(dom.comfyParamFps, video && !dancer && fpsTunable && !/video-enhance/i.test(m));
  setVis(dom.comfyParamTargetFps, video, ".comfyParamRow");          // frame-interpolation + interpolation-engine row
  // Timeout: mesh renders ride the video timeout policy (Hunyuan3D can take minutes).
  setVis(dom.comfyParamTimeout, video || mesh || music);   // a 5-minute song is a ~20-minute render
  // 3D knobs. meshDetail drives BOTH meshers — Hunyuan3D's voxel octree and
  // SplatToMesh's density grid — and TripoSplat always meshes now, so this is
  // simply "the two mesh models".
  setVis(dom.comfyParamMeshDetail, mesh && (/hunyuan[._-]?3d/i.test(m) || m === "triposplat"));
  // Latent token budget is Hunyuan3D's alone (TripoSplat's decoder has no equivalent).
  setVis(dom.comfyParamShapeTokens, mesh && /hunyuan[._-]?3d/i.test(m));
  const paintable = !!(state.comfyMeshPaintModels && state.comfyMeshPaintModels.has(m));
  setVis(dom.comfyParamPaintMesh, paintable, ".comfyParamCheck");
  // Quality only means something while texturing is actually on.
  setVis(dom.comfyParamPaintQuality, paintable && !!dom.comfyParamPaintMesh?.checked);
  setVis(dom.comfyParamMeshTexSize, mesh && /pixal[._-]?3d|trellis[._-]?2/i.test(m));
  setVis(dom.comfyParamKeepBackground, mesh && /hunyuan[._-]?3d/i.test(m), ".comfyParamCheck");
  setVis(dom.comfyParamMeshGaussians, m === "triposplat");
  setVis(dom.comfyParamMogeDetail, m === "moge-mesh" || m === "moge-panorama");
  setVis(dom.comfyParamMogeFov, m === "moge-mesh");
  setVis(dom.comfyParamPanoRefine, m === "moge-panorama");
  setVis(dom.comfyParamPanoModel, m === "panorama_360_text");
  // The photo-side settings only mean anything once a photo is attached, but the
  // modal is opened before that as often as after, so they stay with the recipe.
  for (const el of [dom.comfyParamPanoProj, dom.comfyParamPanoFov, dom.comfyParamPanoOutpaint]) {
    setVis(el, m === "panorama_360_text");
  }
  // The LoRA slot is only worth showing when there is something to put in it.
  const hasPanoLora = !!(dom.comfyParamPanoLora && dom.comfyParamPanoLora.options.length > 1);
  setVis(dom.comfyParamPanoLora, m === "panorama_360_text" && hasPanoLora);
  setVis(dom.comfyParamPanoLoraStrength, m === "panorama_360_text" && hasPanoLora);
  setVis(dom.comfyParamMogeSubject, m === "moge-mesh", ".comfyParamCheck");
  // Video codec + its CRF: every video model (the tail rewrite is builder-agnostic).
  for (const el of [dom.comfyParamVideoCodec, dom.comfyParamVideoCrf]) setVis(el, video);
  if (video) syncVideoCrfPlaceholder();
  // torch.compile: Wan Animate (both modes), SCAIL-2 and LongCat-Avatar — all chain
  // segments/windows, which is what makes the one-time compile pay off. Relight strength
  // stays Wan-Animate-only (SCAIL-2 has no relight LoRA).
  setVis(dom.comfyParamTorchCompile, animate || scail2 || m === "longcat_avatar");
  setVis(dom.comfyParamLongcatRefAll, m === "longcat_avatar", ".comfyParamCheck");
  setVis(dom.comfyParamTtsSpeed, !!state.comfySpeakModels?.has(m));   // TTS pace for talking-photo models
  setVis(dom.comfyParamLongcatAudioScale, m === "longcat_avatar");
  setVis(dom.comfyParamRelight, animate);
  // Replace only: which person in the source to swap out.
  // Inpaint picks its object the same way Replace does: one 🎯 click on the source.
  setVis(dom.comfyMaskPointBtn, animateReplace || m === "ltx25-inpaint");
  // ✏️ motion tracks — LTX-2.5 Motion Track ONLY; staged tracks die with the model switch
  // (the server would reject them on any other model anyway).
  const isTrack = m === "ltx25-track";
  setVis(dom.comfyTrackBtn, isTrack);
  if (!isTrack && state.pendingTracks) state.pendingTracks = null;
  refreshTrackLabel();
  // 🔲 layout boxes — FLUX 3 Klein (both checkpoints) ONLY; same lifetime rule as tracks.
  const isFlux3 = /flux.?3.*klein/i.test(m);
  setVis(dom.comfyBoxBtn, isFlux3);
  if (!isFlux3 && state.pendingBoxes) state.pendingBoxes = null;
  refreshBoxLabel();
  // Bernini only — turbo is otherwise forced on by the mere presence of the distill
  // LoRA, and ref_max_size is the only knob on how much reference detail survives.
  for (const el of [dom.comfyParamBerniniMode, dom.comfyParamRefMaxSize]) setVis(el, /bernini/i.test(m));
  // Edit-task lines are VIDEO tasks — hide them for the bernini image entries.
  setVis(dom.comfyParamBerniniTask, /bernini/i.test(m) && !/bernini_(image_edit|subject_image|text_image)/i.test(m));
  // EasyCache is only WIRED into the MiniMax H3 builder — showing it elsewhere would be
  // a control that reaches no graph. Gated by name, like the H3 reference-detail knob.
  setVis(dom.comfyParamEasyCache, H3_RE.test(m), ".comfyParamCheck");
  // "Silent video" — only where there is a track to drop (generated or carried through).
  setVis(dom.comfyParamNoAudio, !!(state.comfyAudioModels && state.comfyAudioModels.has(m)), ".comfyParamCheck");
  // MiniMax H3: reference sizing exists only on the reference→video weights (ref2va).
  // The t2v/i2v file (fl2va) has no reference pipeline, so the knob would be inert there.
  setVis(dom.comfyParamH3RefSize, H3_RE.test(m) && H3_REF_RE.test(m));
  // Same gate as reference sizing: only the r2v weight takes a source clip to anchor.
  // Keyframes exist on the reference path precisely BECAUSE that node has no first/last
  // frame inputs — on the t2v weight those are real inputs and this would be redundant.
  setVis(dom.comfyParamH3Keyframes, H3_RE.test(m) && H3_REF_RE.test(m));
  // The H3 text-encoder picker applies to BOTH weights (they share the encoder). Hidden
  // when only one build is installed — a menu whose sole entry equals Auto is noise.
  // MiniMax H3 Image reads prompts through the same encoder, so it gets the picker too.
  setVis(dom.comfyParamH3Clip, (H3_RE.test(m) || H3IMG_RE.test(m)) && (state.comfyH3Encoders || 0) > 1);
  // Sol-Attn: only the H3 builder wires it, same gate as EasyCache. Whether the node pack
  // is actually installed is NOT checked here — with several workers it can be present on
  // one and missing on another, and only the server knows which box a job lands on. It
  // drops the request there and the done-line says it did.
  const h3 = H3_RE.test(m);
  // The LoRA row hides itself when nothing matching is installed, so a box without the
  // files never shows a slot it cannot fill.
  syncH3LoraOptions(m);
  const h3LoraCount = (dom.comfyParamH3Lora?.options.length || 1) - 1;
  setVis(dom.comfyParamH3Lora, h3 && h3LoraCount > 0);
  setVis(dom.comfyParamH3LoraStrength, h3 && h3LoraCount > 0 && !!dom.comfyParamH3Lora?.value);
  // MLP chunking stays: it is a memory patch, not an attention backend, and the server
  // keeps it on under SLA too.
  const h3Sla = h3 && h3RefDeltaTurbo(m);
  setVis(dom.comfyParamH3Upscale, h3);
  // Motion control needs a clip to be driven by, and only the reference weights take one
  // — the same gate as reference sizing and keyframes.
  setVis(dom.comfyParamH3Control, h3 && H3_REF_RE.test(m));
  setVis(dom.comfyParamSolAttn, h3 && !h3Sla);
  setVis(dom.comfyParamSolTau, h3 && !h3Sla && !!dom.comfyParamSolAttn?.value); // tau is meaningless with Sol off
  setVis(dom.comfyParamSolChunkFF, h3, ".comfyParamCheck");
  setVis(dom.comfyParamH3ChainMode, h3);
  // Nothing overlaps across a straight cut, so there is nothing to crossfade.
  setVis(dom.comfyParamH3ChainAudioXfade, h3 && dom.comfyParamH3ChainMode?.value !== "off", ".comfyParamCheck");
  // LTX family only (incl. Sulphur) — the optional LoRA slot. It is the one builder
  // with a user-pickable LoRA; every other model mounts its LoRAs automatically.
  // Union Control is excluded: it mounts its union IC-LoRA automatically, no user slot.
  // LTX-2.5 (incl. its ltx25-* sentinels) is excluded: everything the slot lists was
  // trained on the 2.3 architecture, and the server ignores the field for 2.5 —
  // showing it would be a dead control. The union/ingredients IC-LoRAs mount
  // automatically server-side, same policy as 2.3's MSR/union.
  const ltx = video && LTX_RE.test(m.toLowerCase()) && m.toLowerCase() !== "ltx-union" && m.toLowerCase() !== "ltx-foley" && m.toLowerCase() !== "ltx-ia2v" && !/ltx.?2[._]5|ltx25/.test(m.toLowerCase());
  for (const el of [dom.comfyParamLtxLora, dom.comfyParamLtxLoraStrength]) setVis(el, ltx);
  if (ltx) syncLtxLoraOptions(m);
  // Krea-2 — the style LoRA slot and its strength. The LoRA picker is hidden on the
  // style-reference entry: that route mounts the style-REFERENCE LoRA itself, and two
  // LoRAs on one model would fight over the same style. Its strength field stays, since
  // that route reads it too (it is the one "how hard to push the style" knob).
  const krea2 = /krea2/i.test(m);
  setVis(dom.comfyParamKrea2Lora, krea2 && m !== "krea2_style_ref"
    && !!(dom.comfyParamKrea2Lora && dom.comfyParamKrea2Lora.options.length > 1));
  setVis(dom.comfyParamKrea2LoraStrength, krea2);
  // Phantom only — the image-guidance scale (its second, subject-fidelity CFG), and the
  // step-distill turbo switch. The
  // switch is 14B-only: no 1.3B step-distill LoRA is published, so on 1.3B it would be
  // a control that does nothing.
  setVis(dom.comfyParamPhantomImgCfg, /phantom/i.test(m));
  setVis(dom.comfyParamPhantomTurbo, /phantom/i.test(m) && /14b/i.test(m));
  // SCAIL-2 only — SAM3 open-vocabulary subject + identity ordering + the pose schedule.
  // These are Animate's counterparts to relight/🎯: same intent, different mechanism.
  for (const el of [dom.comfyParamScailSubject, dom.comfyParamScailRefSubject, dom.comfyParamScailThreshold,
                    dom.comfyParamScailMaxObjects, dom.comfyParamScailIndices,
                    dom.comfyParamScailSortBy, dom.comfyParamScailRecipe, dom.comfyParamScailWindow, dom.comfyParamPoseStrength, dom.comfyParamPoseStart,
                    dom.comfyParamPoseEnd]) setVis(el, scail2);
  // Same family, but a checkbox — it needs the .comfyParamCheck box, not its <label>.
  // 长片内存策略:SCAIL-2 与 Wan Animate 共用(两者都有输出侧累积的问题)。
  setVis(dom.comfyParamScailMemory, scail2 || animate);
  updateScailWindowWarning();
  updateLengthHint();   // the grid + fps it reports are per-model
  // Upscale-model pipelines only (image-upscale / video-enhance) — the upscale-denoise % + the upscale-model picker.
  for (const el of [dom.comfyParamUpscaleDenoise, dom.comfyParamUpscaleModel, dom.comfyParamRestoreModel]) setVis(el, upscale);
  // The output target is a VIDEO-upscale control: the image path takes its size from --size.
  setVis(dom.comfyParamUpscaleTarget, /video-enhance/i.test(m));
  // Sharpening is wired into the video-enhance builder only (the image upscale tail has
  // no equivalent node), so it stays with that entry.
  setVis(dom.comfyParamSharpen, /video-enhance/i.test(m));
  // Qwen control routes: what the attachment is, and how hard the control is enforced.
  // Inpainting takes its region from the 🖌 instead of a control map, so it gets the
  // strength knob but not the Canny/raw one.
  const qwenControl = /^qwen-control/.test(m);
  setVis(dom.comfyParamControlPrep, qwenControl);
  setVis(dom.comfyParamControlStrength, qwenControl || m === "qwen-inpaint");
  setVis(dom.comfyParamLayerCount, m === "qwen-layered");
  // Qwen-Image-2.1's four. Gated by FILENAME, like the other per-model knobs: the entry is
  // a real file (both builds fold into one row), not a sentinel, so there is no id to test.
  // The reference-size field is shown with the rest even though it only bites once a
  // picture is attached — the ⚙ modal is opened before attaching as often as after.
  const qwen21 = /qwen.?image.?2[._-]?1(?![0-9])/i.test(m);
  for (const el of [dom.comfyParamQwen21RefSize, dom.comfyParamQwen21Cache, dom.comfyParamQwen21CacheDtype]) setVis(el, qwen21);
  setVis(dom.comfyParamQwen21Rgba, qwen21, ".comfyParamCheck");
  // FLUX 3 Klein's upsampler switch — both checkpoints (distilled and base) run it.
  setVis(dom.comfyParamFlux3Upsample, /flux.?3.*klein/i.test(m), ".comfyParamCheck");
  setVis(dom.comfyParamH3ImagePe, H3IMG_RE.test(m), ".comfyParamCheck");
  // SenseNova U1.6: Turbo (the 8-step LoRA), self-correction and the expander. With Turbo
  // the LoRA's own 8 steps / cfg 1 run (the server pins them), so steps, cfg and the
  // negative prompt — which cfg 1 never reads — only show with it off. The sampler and
  // scheduler are the templates' euler / simple either way.
  const sensenova = SENSENOVA_RE.test(m);
  const snTurbo = sensenova && !!dom.comfyParamSensenovaTurbo?.checked;
  for (const el of [dom.comfyParamSensenovaTurbo, dom.comfyParamSensenovaSelfCorrect, dom.comfyParamSensenovaPe]) setVis(el, sensenova, ".comfyParamCheck");
  // Ideogram 4.6 Dev: magic prompt + snapback. It samples 12 steps on its own scheduler's
  // sigmas with no guidance at all, so of the sampler block only steps reaches its graph —
  // no sampler/scheduler choice, no cfg, no negative prompt.
  const ideogram = IDEOGRAM_RE.test(m);
  for (const el of [dom.comfyParamIdeogramMagic, dom.comfyParamIdeogramSnapback]) setVis(el, ideogram, ".comfyParamCheck");
  // MiniMax H3 Image is distilled to 6 steps with no guidance and no negative prompt (the
  // official server rejects all three, and the server pins them): nothing in the sampler
  // block reaches its graph.
  const h3img = H3IMG_RE.test(m);
  // The 3D camera dial is its own widget, not a labelled field — setVis falls back to
  // the element itself when there is no wrapping <label>.
  setVis(dom.comfyCamPicker, m === "qwen-angles");
  setVis(dom.comfyParamCamStrength, m === "qwen-angles");
  // Image-edit / txt2img only.
  setVis(dom.comfyParamImageCfg, diffusion && !video && !mesh && !music && !h3img && !sensenova && !ideogram);
  // Quantisation preference — diffusion models only (the upscale pipelines load an
  // upscale model, which has no precision variants; the mesh chains ship one file each).
  setVis(dom.comfyParamPrecision, diffusion && !mesh);
  if (diffusion && !mesh) syncPrecisionOptions(m);
  // Prompt add-ons — every diffusion model reads them (an upscale pipeline takes no
  // prompt, and the mesh chains have no text conditioning at all).
  // …except a song: the caption is a STRUCTURED document (Global Metadata / Vocal
  // Details / Arrangement), and silently gluing an add-on line onto the end of it is
  // how a carefully written arrangement section acquires "masterpiece, 8k".
  setVis(dom.comfyParamPositive, diffusion && !mesh && !music);
  // Empty set = a server too old to send the flag; don't hide the box for every video
  // model then (same guard as cfg / fps above).
  const negTunable = !video || !state.comfyNegativeTunable?.size || state.comfyNegativeTunable.has(m);
  // Music 3 has no negative branch either — its negative IS the zeroed positive.
  setVis(dom.comfyParamNegative, diffusion && !mesh && !music && negTunable && !h3img && !snTurbo && !ideogram);
  // Guidance + img2img denoise are IMAGE-only: no video builder accepts either
  // (resolveVideoConfig doesn't even carry them).
  // FLUX 3 Klein reads neither: it has no guidance embedding (the field is Flux.1's
  // FluxGuidance — "Flux only" on the label invites the wrong reading), and it takes
  // pictures as references, never as a VAE-encoded start latent to denoise.
  const flux3m = /flux.?3.*klein/i.test(m);
  for (const el of [dom.comfyParamGuidance, dom.comfyParamDenoise]) setVis(el, diffusion && !video && !mesh && !music && !flux3m && !h3img && !sensenova && !ideogram);
  // Sampler / scheduler / steps / cfg: honoured by every image model, but only by the
  // preset-driven video models. SCAIL-2 / Wan Animate / bernini hardcode a schedule
  // bound to their distill LoRA and ignore these — so hide rather than lie. Of the
  // mesh chains only Hunyuan3D runs a real KSampler.
  const samplerTunable = !video || !!(state.comfySamplerTunable && state.comfySamplerTunable.has(m));
  const shows = ((diffusion && samplerTunable && !mesh) || meshSampler) && !h3img;
  for (const el of [dom.comfyParamSampler, dom.comfyParamScheduler]) setVis(el, shows && !sensenova && !ideogram);
  setVis(dom.comfyParamSteps, shows && !snTurbo);
  // cfg additionally requires the model to actually have a guidance scale (see above).
  // Empty set = a server too old to send the flag; don't hide cfg for every video model
  // then (that happens whenever the page is hard-refreshed before the server restarts).
  const cfgTunable = !video || !state.comfyCfgTunable?.size || state.comfyCfgTunable.has(m);
  // FLUX 3 Klein's DISTILLED checkpoint is a flow map: no guidance at all (the server pins
  // cfg 1 whatever this says). Its base checkpoint guides at cfg 4 and keeps the field.
  const flux3Distilled = /flux.?3.*klein/i.test(m) && !/flux.?3.*klein.*base/i.test(m);
  setVis(dom.comfyParamCfg, shows && cfgTunable && !flux3Distilled && !snTurbo && !ideogram);
}

export async function loadEmbedModels() {
  if (!dom.embedModelSelect) return;
  try {
    const response = await fetch("/api/models");
    const data = await response.json();
    // Only models with "embed" in the name are valid embedding models. Keep the
    // objects (not just names) so we can badge cloud vs local — same ☁️/💻 scheme
    // as the chat picker. The .cloud flag comes from /api/models (injectModels).
    const entries = (data.models || []).filter((m) => m.name && /embed/i.test(m.name));
    const names = entries.map((m) => m.name);
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}");
    const current = saved.embedModel || dom.embedModelSelect.value;
    dom.embedModelSelect.innerHTML = "";

    if (entries.length === 0) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = t("oll_embedModelNone");
      dom.embedModelSelect.appendChild(opt);
      return;
    }
    for (const m of entries) {
      const opt = document.createElement("option");
      opt.value = m.name;  // raw name — sent to the embed endpoints unchanged
      // Same three-way scheme as the chat picker: ☁️ online, 🏠 your own network,
      // 💻 this machine's Ollama.
      opt.textContent = (m.cloud ? (m.lan ? "🏠 " : "☁️ ") : "💻 ") + m.name;
      if (m.cloud) opt.dataset.cloud = "1";
      if (m.lan) opt.dataset.lan = "1";
      dom.embedModelSelect.appendChild(opt);
    }
    if (current && names.includes(current)) {
      dom.embedModelSelect.value = current;
    } else {
      const preferred = names.find((m) => /qwen3-embedding:8b/i.test(m)) || names.find((m) => /qwen3-embedding/i.test(m));
      dom.embedModelSelect.value = preferred || names[0];
    }
  } catch {
    /* leave placeholder */
  }
}

// Modal-driven network scan: results stream in one by one via SSE; choosing one
// (or pressing ESC) closes the connection and abandons any still-running scan.
function initScanModal() {
  const modal = document.querySelector("#scanModal");
  const list = document.querySelector("#scanModalList");
  const empty = document.querySelector("#scanModalEmpty");
  const status = document.querySelector("#scanModalStatus");
  const title = document.querySelector("#scanModalTitle");
  const closeBtn = document.querySelector("#scanModalClose");

  let source = null;          // active EventSource
  let found = new Map();      // url -> its row, for de-duping and for naming it later
  let onSelectFn = null;      // callback for the current scan's selection

  function stopScan() {
    if (source) { source.close(); source = null; }
  }

  function closeModal() {
    stopScan();
    modal.hidden = true;
    document.removeEventListener("keydown", onKeydown);
  }

  function onKeydown(e) {
    if (e.key === "Escape") { e.preventDefault(); closeModal(); }
  }

  function selectUrl(url, kind) {
    stopScan(); // selection made → abandon the rest of the scan
    if (onSelectFn) onSelectFn(url, kind);
    closeModal();
  }

  // The same two icons the model dropdown uses (see buildModelOptions): 💻 a native
  // Ollama, 🏠 an OpenAI-compatible server. One convention, so a machine reads the same
  // in the scan window as it will in the list it ends up in. ComfyUI gets none — that
  // scan has only ever one kind of answer.
  const SCAN_ICON = { ollama: "💻", openai: "🏠" };

  function addResult({ url, kind }) {
    if (found.has(url)) return;
    empty.hidden = true;
    const item = document.createElement("button");
    item.type = "button";
    item.className = "scanResult";
    // Two spans rather than one string: the address is here now, the machine's name
    // arrives in its own event a moment later (see nameResult) and drops into place
    // without rebuilding the row the user may already be reaching for.
    const addr = document.createElement("span");
    const icon = SCAN_ICON[kind] || "";
    addr.textContent = (icon ? `${icon} ` : "") + url.replace(/^https?:\/\//, "");
    const host = document.createElement("span");
    host.className = "scanResultHost";
    item.append(addr, host);
    // An OpenAI-compatible server is picked the same way, but it is NOT the Ollama
    // endpoint — talking Ollama's protocol at llama.cpp would fail — so it is stored as
    // its own backend instead (see the #scanOllama handler). Tagged, because which of
    // the two a row is decides what choosing it does.
    if (kind === "openai") {
      item.title = t("scan_openaiHint");
      const tag = document.createElement("span");
      tag.className = "scanResultHost";
      tag.textContent = ` · ${t("scan_openaiTag")}`;
      item.append(tag);
    }
    item.addEventListener("click", () => selectUrl(url, kind));
    list.appendChild(item);
    found.set(url, host);
  }

  // Reverse-DNS name for an address already on the list — same "(name)" form the
  // endpoint lines under the dropdowns use, so one machine reads the same everywhere.
  function nameResult(url, hostname) {
    const host = found.get(url);
    if (!host || !hostname) return;
    host.textContent = ` (${hostname})`;
  }

  // `streamUrl` is the SSE endpoint to scan; `titleText` labels the modal;
  // `onSelect(url)` runs when the user picks a result.
  function startScan({ streamUrl, titleText, onSelect }) {
    onSelectFn = onSelect;
    found = new Map();
    list.innerHTML = "";
    empty.hidden = true;
    if (title && titleText) title.textContent = titleText;
    status.textContent = t("scan_scanning");
    modal.hidden = false;
    document.addEventListener("keydown", onKeydown);

    source = new EventSource(streamUrl);
    source.onmessage = (e) => {
      let msg;
      try { msg = JSON.parse(e.data); } catch { return; }
      if (msg.type === "found") {
        addResult(msg);
      } else if (msg.type === "host") {
        nameResult(msg.url, msg.hostname);
      } else if (msg.type === "done") {
        stopScan();
        status.textContent = "";
        if (found.size === 0) empty.hidden = false;
      }
    };
    source.onerror = () => {
      // Stream ended or failed; settle the UI.
      stopScan();
      status.textContent = "";
      if (found.size === 0) empty.hidden = false;
    };
  }

  closeBtn.addEventListener("click", closeModal);
  modal.addEventListener("click", (e) => { if (e.target === modal) closeModal(); });

  return { startScan };
}

// Advanced ComfyUI generation parameters (sampler/scheduler/cfg/guidance/steps/
// denoise). Each field is optional — empty means "use the per-model default".
function initComfyParamsModal() {
  const modal = dom.comfyParamsModal;
  // Build the 3D camera dial once. Every pick writes straight to state and saves, the
  // same as any other ⚙ field — there is no separate Apply step in this modal.
  initCamPicker(dom, state, saveCurrentSettings);
  if (!modal) return;
  const fields = [
    dom.comfyParamTtsSpeed,
    dom.comfyParamLongcatAudioScale,
    dom.comfyParamPositive,
    dom.comfyParamNegative,
    dom.comfyParamSampler,
    dom.comfyParamScheduler,
    dom.comfyParamSteps,
    dom.comfyParamCfg,
    dom.comfyParamGuidance,
    dom.comfyParamImageCfg,
    dom.comfyParamDenoise,
    dom.comfyParamPrecision,
    dom.comfyParamLength,
    dom.comfyParamFps,
    dom.comfyParamTimeout,
    dom.comfyParamLyrics,
    dom.comfyParamMusicSeconds,
    dom.comfyParamMusicCfg,
    dom.comfyParamMusicTiled,
    dom.comfyParamMeshDetail,
    dom.comfyParamShapeTokens,
    dom.comfyParamMeshGaussians,
    dom.comfyParamMogeDetail,
    dom.comfyParamMogeFov,
    dom.comfyParamPanoModel,
    dom.comfyParamPanoFov,
    dom.comfyParamPanoOutpaint,
    dom.comfyParamPanoLoraStrength,
    dom.comfyParamPanoRefine,
    dom.comfyParamTargetFps,
    dom.comfyParamUpscaleDenoise,
    dom.comfyParamUpscaleTarget,
    dom.comfyParamRestoreModel,
    dom.comfyParamUpscaleModel,
    dom.comfyParamRelight,
    dom.comfyParamRefMaxSize,
    dom.comfyParamPhantomImgCfg,
    dom.comfyParamVideoCrf,
    dom.comfyParamScailSubject,
    dom.comfyParamScailRefSubject,
    dom.comfyParamScailThreshold,
    dom.comfyParamScailMaxObjects,
    dom.comfyParamScailIndices,
    dom.comfyParamScailSortBy,
    dom.comfyParamScailRecipe,
    dom.comfyParamScailWindow,
    dom.comfyParamScailMemory,
    dom.comfyParamPoseStrength,
    dom.comfyParamPoseStart,
    dom.comfyParamPoseEnd,
    dom.comfyParamKrea2Lora,
    dom.comfyParamKrea2LoraStrength,
  ];

  // Reflect the current Wan Animate Replace target point on the picker button.
  function syncMaskPointLabel() {
    if (!dom.comfyMaskPointLabel) return;
    const p = state.animateMaskPoint;
    dom.comfyMaskPointLabel.textContent = p
      ? t("comfy_maskPoint_set", { x: Math.round(p.x * 100), y: Math.round(p.y * 100) })
      : t("comfy_maskPoint");
  }
  function open() {
    modal.hidden = false;
    syncMaskPointLabel();
    syncCamPicker();          // redraw the dial's selection + read-out (also picks up a language switch)
    updateComfyParamVisibility();   // show only the params the selected model actually uses
    document.addEventListener("keydown", onKeydown);
  }
  function close() {
    // Escape closes without blurring the focused field, so a typed duration would never
    // reach its change handler and "10s" would read back as no value at all.
    normalizeLengthField();
    saveCurrentSettings();
    modal.hidden = true;
    document.removeEventListener("keydown", onKeydown);
  }
  function onKeydown(e) {
    if (e.key === "Escape") { e.preventDefault(); close(); }
  }

  // Closes via the ✕ button or Escape — but NOT backdrop-click, so the user can
  // freely click outside the dialog (e.g. to read the chat) without losing it.
  dom.comfyParamsBtn?.addEventListener("click", open);
  dom.comfyParamsClose?.addEventListener("click", close);

  // Persist on every change so the values survive reloads. The torch.compile toggle
  // is a checkbox (.checked, not .value) so it's handled separately from `fields`.
  for (const el of fields) {
    el?.addEventListener("change", () => saveCurrentSettings());
  }
  dom.comfyParamTorchCompile?.addEventListener("change", () => saveCurrentSettings());
  dom.comfyParamLongcatRefAll?.addEventListener("change", () => saveCurrentSettings());
  // The window-size caution depends on the chosen multiplier, so it has to re-evaluate on
  // change — open() alone would only catch it when the panel is reopened.
  dom.comfyParamScailWindow?.addEventListener("change", updateScailWindowWarning);
  // Length: resolve on COMMIT only (blur / Enter), so a half-typed "10s" is never
  // rewritten out from under the cursor; the hint tracks every keystroke. The re-save
  // is not redundant — the generic `fields` loop above is registered first, so it
  // persists the raw text; this overwrites it with the resolved frame count.
  dom.comfyParamLength?.addEventListener("change", () => { normalizeLengthField(); saveCurrentSettings(); });
  dom.comfyParamLength?.addEventListener("input", updateLengthHint);
  dom.comfyParamLength?.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    e.preventDefault();
    stepLengthField(e.key === "ArrowUp" ? 1 : -1);
    saveCurrentSettings();
  });
  // A ⚙ fps override redefines the second, so the same frame count means a new duration.
  dom.comfyParamFps?.addEventListener("change", updateLengthHint);
  // Checkboxes carry .checked, not .value, so they're outside `fields`. The splat-mesh
  // one also gates the mesh-detail row, so it re-runs visibility on toggle.
  dom.comfyParamKeepBackground?.addEventListener("change", () => saveCurrentSettings());
  dom.comfyParamMogeSubject?.addEventListener("change", () => saveCurrentSettings());
  dom.comfyParamFlux3Upsample?.addEventListener("change", () => saveCurrentSettings());
  dom.comfyParamH3ImagePe?.addEventListener("change", () => saveCurrentSettings());
  // Turbo also decides which sampler fields apply, so it re-runs the visibility pass.
  dom.comfyParamSensenovaTurbo?.addEventListener("change", () => { updateComfyParamVisibility(); saveCurrentSettings(); });
  dom.comfyParamSensenovaSelfCorrect?.addEventListener("change", () => saveCurrentSettings());
  dom.comfyParamSensenovaPe?.addEventListener("change", () => saveCurrentSettings());
  dom.comfyParamIdeogramMagic?.addEventListener("change", () => saveCurrentSettings());
  dom.comfyParamIdeogramSnapback?.addEventListener("change", () => saveCurrentSettings());
  dom.comfyParamPanoRefine?.addEventListener("change", () => saveCurrentSettings());
  dom.comfyParamPanoModel?.addEventListener("change", () => saveCurrentSettings());
  dom.comfyParamPanoProj?.addEventListener("change", () => saveCurrentSettings());
  dom.comfyParamPanoLora?.addEventListener("change", () => saveCurrentSettings());
  // Texturing toggle gates the quality row, so it re-runs visibility too.
  dom.comfyParamPaintMesh?.addEventListener("change", () => { saveCurrentSettings(); updateComfyParamVisibility(); });
  // Sol-Attn on/off gates its own tau row — same reason.
  dom.comfyParamSolAttn?.addEventListener("change", () => { saveCurrentSettings(); updateComfyParamVisibility(); });
  // Picking a LoRA reveals its strength row; clearing it hides it again.
  dom.comfyParamH3Lora?.addEventListener("change", () => { saveCurrentSettings(); updateComfyParamVisibility(); });
  // "Off" chaining leaves nothing to crossfade — the checkbox below it goes with it.
  dom.comfyParamH3ChainMode?.addEventListener("change", () => { saveCurrentSettings(); updateComfyParamVisibility(); });
  // Ultra makes a ~17 MB GLB (measured) that then rides base64 through the response
  // and the conversation store — worth a heads-up before the first slow run, not a
  // surprise afterwards.
  dom.comfyParamPaintQuality?.addEventListener("change", () => {
    if (dom.comfyParamPaintQuality.value === "ultra" && !confirm(t("comfy_paintQuality_confirmUltra"))) {
      dom.comfyParamPaintQuality.value = "fine";
    }
    saveCurrentSettings();
  });
  // Not in `fields`: its default is "4096", not empty, so Reset sets it explicitly.
  dom.comfyParamMeshTexSize?.addEventListener("change", () => saveCurrentSettings());
  dom.comfyParamBerniniMode?.addEventListener("change", () => saveCurrentSettings());
  dom.comfyParamBerniniTask?.addEventListener("change", () => saveCurrentSettings());
  for (const el of [dom.comfyParamDanceStyle, dom.comfyParamDanceAmplitude, dom.comfyParamDanceDuration, dom.comfyParamDanceQuality]) el?.addEventListener("change", () => saveCurrentSettings());
  // Interpolation engine is a <select> (not in `fields`) — default is "rife", so reset
  // restores that rather than an empty value.
  // Interpolation engine is a <select> (not in `fields`) — default is "rife", so reset
  // restores that rather than an empty value.
  dom.comfyParamInterpMethod?.addEventListener("change", () => saveCurrentSettings());
  // Video codec: keep the CRF placeholder showing the selected codec's default, and warn
  // once when H.265 is picked in a browser that can't play it back.
  dom.comfyParamVideoCodec?.addEventListener("change", () => {
    if (dom.comfyParamVideoCodec.value === "h265" && !canPlayHevc() && !confirm(t("comfy_videoCodec_confirmHevc"))) {
      dom.comfyParamVideoCodec.value = "h264"; // declined → back to the universal codec
    }
    syncVideoCrfPlaceholder();
    saveCurrentSettings();
  });

  dom.comfyParamsReset?.addEventListener("click", () => {
    for (const el of fields) if (el) el.value = "";
    if (dom.comfyParamTorchCompile) dom.comfyParamTorchCompile.checked = false;
    if (dom.comfyParamLongcatRefAll) dom.comfyParamLongcatRefAll.checked = true; // default on (1-minute test)
    if (dom.comfyParamBerniniMode) dom.comfyParamBerniniMode.value = "";
    if (dom.comfyParamBerniniTask) dom.comfyParamBerniniTask.value = "";
    if (dom.comfyParamDanceStyle) dom.comfyParamDanceStyle.value = "";
    if (dom.comfyParamDanceAmplitude) dom.comfyParamDanceAmplitude.value = "";
    if (dom.comfyParamDanceDuration) dom.comfyParamDanceDuration.value = "";
    if (dom.comfyParamDanceQuality) dom.comfyParamDanceQuality.checked = false;
    if (dom.comfyParamInterpMethod) dom.comfyParamInterpMethod.value = "rife";
    if (dom.comfyParamVideoCodec) dom.comfyParamVideoCodec.value = "h264"; // default codec, not empty
    if (dom.comfyParamPaintQuality) dom.comfyParamPaintQuality.value = "standard";
    if (dom.comfyParamMeshTexSize) dom.comfyParamMeshTexSize.value = "4096";
    if (dom.comfyParamPaintMesh) dom.comfyParamPaintMesh.checked = true;   // texturing defaults ON
    // H3 / Sol-Attn controls. None of these are in `fields` (that loop only clears
    // text+select values), so without these lines Reset silently left the whole H3
    // half of the panel untouched.
    if (dom.comfyParamH3Lora) dom.comfyParamH3Lora.value = "";
    if (dom.comfyParamH3LoraStrength) dom.comfyParamH3LoraStrength.value = "";
    if (dom.comfyParamSolAttn) dom.comfyParamSolAttn.value = "";
    if (dom.comfyParamSolTau) dom.comfyParamSolTau.value = "";
    if (dom.comfyParamSolChunkFF) dom.comfyParamSolChunkFF.checked = true; // bit-exact, defaults ON
    if (dom.comfyParamFlux3Upsample) dom.comfyParamFlux3Upsample.checked = true; // BFL: always run it
    if (dom.comfyParamH3ImagePe) dom.comfyParamH3ImagePe.checked = true;           // both official templates run it
    if (dom.comfyParamSensenovaTurbo) dom.comfyParamSensenovaTurbo.checked = true;
    if (dom.comfyParamSensenovaSelfCorrect) dom.comfyParamSensenovaSelfCorrect.checked = false;
    if (dom.comfyParamSensenovaPe) dom.comfyParamSensenovaPe.checked = true;       // both official templates run it
    if (dom.comfyParamIdeogramMagic) dom.comfyParamIdeogramMagic.checked = true;   // both official templates run it
    if (dom.comfyParamIdeogramSnapback) dom.comfyParamIdeogramSnapback.checked = true; // Ideogram's CLI default
    if (dom.comfyParamH3ChainMode) dom.comfyParamH3ChainMode.value = "";
    if (dom.comfyParamH3ChainAudioXfade) dom.comfyParamH3ChainAudioXfade.checked = true; // defaults ON
    if (dom.comfyParamEasyCache) dom.comfyParamEasyCache.checked = false;
    if (dom.comfyParamNoAudio) dom.comfyParamNoAudio.checked = false;
    if (dom.comfyParamH3RefSize) dom.comfyParamH3RefSize.value = "";
    if (dom.comfyParamH3Keyframes) dom.comfyParamH3Keyframes.value = "";
    if (dom.comfyParamH3Clip) dom.comfyParamH3Clip.value = "";
    updateComfyParamVisibility();
    syncVideoCrfPlaceholder();
    state.animateMaskPoint = null; // back to auto-centre target
    syncMaskPointLabel();
    state.camAzimuth = "front"; state.camElevation = "eye"; state.camDistance = "medium";
    if (dom.comfyParamCamStrength) dom.comfyParamCamStrength.value = "";
    syncCamPicker();
    saveCurrentSettings();
  });
}

// Return-to-foreground sync: the endpoint URLs live in the server process and
// can be changed from another page/machine at any time — re-fetch them when
// this page comes back to the foreground and reload only the lists whose
// endpoint actually changed (no-op churn on ordinary tab switches).
let urlSyncInflight = null; // focus + visibilitychange fire together — run once

function refreshIfUrlsChanged() {
  if (urlSyncInflight) return urlSyncInflight;
  urlSyncInflight = (async () => {
    let d;
    try {
      d = await fetch("/api/ollama-url").then((r) => r.json());
    } catch {
      return; // server unreachable — nothing to sync
    }
    const prev = knownUrls;
    updateUrlDisplay(d); // also re-records knownUrls
    if (!prev) return;   // initial load hadn't landed yet; init's loaders cover it
    if (prev.url !== d.url) reloadLlmModelLists();
    if ((prev.imageUrl || "") !== (d.imageUrl || d.url)) loadImageModels().catch(() => {});
    if (prev.comfyUrl !== d.comfyUrl) loadComfyModels().catch(() => {});
  })().finally(() => { urlSyncInflight = null; });
  return urlSyncInflight;
}

export function initOllama() {
  fetch("/api/ollama-url").then(r => r.json()).then(d => updateUrlDisplay(d)).catch(() => {});

  initComfyParamsModal();

  // Catches both a hidden tab being revealed and an always-visible window
  // (second monitor / another machine) being clicked back into.
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) refreshIfUrlsChanged();
  });
  window.addEventListener("focus", () => refreshIfUrlsChanged());

  document.querySelector("#editLlmUrl").addEventListener("click", (e) => { e.preventDefault(); editOllamaUrl("llm"); });
  document.querySelector("#editImageUrl").addEventListener("click", (e) => { e.preventDefault(); editOllamaUrl("image"); });
  document.querySelector("#editComfyUrl").addEventListener("click", (e) => { e.preventDefault(); editOllamaUrl("comfy"); });

  const { startScan } = initScanModal();

  document.querySelector("#scanOllama").addEventListener("click", () => startScan({
    streamUrl: "/api/scan-ollama-stream",
    titleText: t("scan_title"),
    onSelect: (url, kind) => {
      // Two kinds of hit, two different settings. An OpenAI-compatible server becomes
      // the local provider (its own config file) and its models join the dropdown badged
      // 🏠; the Ollama endpoint below is untouched, so both can be in use at once.
      if (kind === "openai") {
        fetch("/api/set-openai-url", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url })
        }).then(r => r.json()).then(data => {
          reloadLlmModelLists();
          // Silence here would be indistinguishable from success: the dropdown simply
          // would not grow. Both cases are the user's to fix, so both are said out loud.
          if (data.envOverride) alert(t("scan_openaiEnvOverride"));
          else if (!(data.models || []).length) alert(t("scan_openaiNoModels", { url }));
        }).catch(() => {});
        return;
      }
      fetch("/api/set-ollama-url", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "llm", url })
      }).then(r => r.json()).then(data => {
        dom.llmUrlDisplay.textContent = formatUrl(data.url, data.hostname);
        if (knownUrls) knownUrls.url = data.url;
        reloadLlmModelLists();
        loadImageModels().catch(() => {});
      }).catch(() => {});
    },
  }));

  document.querySelector("#scanComfy").addEventListener("click", () => startScan({
    streamUrl: "/api/scan-comfy-stream",
    titleText: t("scan_comfy_title"),
    onSelect: (url) => {
      fetch("/api/set-ollama-url", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "comfy", url })
      }).then(r => r.json()).then(data => {
        if (dom.comfyUrlDisplay) dom.comfyUrlDisplay.textContent = formatUrl(data.url, data.hostname);
        if (knownUrls) knownUrls.comfyUrl = data.url;
        loadComfyModels().catch(() => {});
      }).catch(() => {});
    },
  }));
}