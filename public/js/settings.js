// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Xiuwen Zheng

// Settings persistence
import { dom, state } from './state.js';
import { SETTINGS_KEY } from './constants.js';
import { getActiveTab, refreshTabTimes } from './tabs.js';
import { dbSaveTabs } from './db.js';
import { t } from './i18n.js';
// Circular at module level (presets.js imports back from here) — fine, both sides
// only call the other's functions at runtime, same as the settings↔tabs pair.
import { isCustomPresetId, resolvePersonaText, renderPersonalityOptions, DEFAULT_PERSONALITY } from './presets.js';

// "Her personality" is only editable for a custom personality — the "new custom"
// sentinel ("temp") or a saved custom preset ("cp_…"). Built-ins are read-only.
export function syncPersonaEditable() {
  const v = dom.personalitySelect.value;
  const isSaved = isCustomPresetId(v);   // an existing named preset
  const isCustom = v === "temp" || isSaved;
  dom.persona.readOnly = !isCustom;
  dom.persona.classList.toggle("isReadonly", !isCustom);
  // Rename/Delete only act on a saved custom preset — disable them otherwise
  // (built-ins, or the unsaved "new custom" slot). Save-as is always available.
  if (dom.presetRename) dom.presetRename.disabled = !isSaved;
  if (dom.presetDelete) dom.presetDelete.disabled = !isSaved;
}

export function saveCurrentSettings() {
  const currentTab = getActiveTab();
  if (currentTab) {
    currentTab.personality = dom.personalitySelect.value;
    currentTab.persona = dom.persona.value;
  }
  saveTabs();
  localStorage.setItem(
    SETTINGS_KEY,
    JSON.stringify({
      model: dom.modelSelect.value,
      imageModel: dom.imageModelSelect.value,
      comfyModel: dom.comfyModelSelect?.value || "",
      comfyParams: {
        positive: dom.comfyParamPositive?.value || "",
        negative: dom.comfyParamNegative?.value || "",
        sampler: dom.comfyParamSampler?.value || "",
        scheduler: dom.comfyParamScheduler?.value || "",
        steps: dom.comfyParamSteps?.value || "",
        cfg: dom.comfyParamCfg?.value || "",
        guidance: dom.comfyParamGuidance?.value || "",
        imageCfg: dom.comfyParamImageCfg?.value || "",
        denoise: dom.comfyParamDenoise?.value || "",
        precision: dom.comfyParamPrecision?.value || "",
        length: dom.comfyParamLength?.value || "",
        upscaleTarget: dom.comfyParamUpscaleTarget?.value || "",
        restoreModel: dom.comfyParamRestoreModel?.value || "",
        sharpen: dom.comfyParamSharpen?.value || "",
        controlPrep: dom.comfyParamControlPrep?.value || "",
        controlStrength: dom.comfyParamControlStrength?.value || "",
        layerCount: dom.comfyParamLayerCount?.value || "",
        qwen21Rgba: dom.comfyParamQwen21Rgba?.checked || false,
        qwen21RefSize: dom.comfyParamQwen21RefSize?.value || "",
        qwen21Cache: dom.comfyParamQwen21Cache?.value || "",
        qwen21CacheDtype: dom.comfyParamQwen21CacheDtype?.value || "",
        // Defaults ON, so an absent key must read back as true (see the restore side).
        flux3Upsample: dom.comfyParamFlux3Upsample ? dom.comfyParamFlux3Upsample.checked : true,
        h3ImagePe: dom.comfyParamH3ImagePe ? dom.comfyParamH3ImagePe.checked : true,
        sensenovaTurbo: dom.comfyParamSensenovaTurbo ? dom.comfyParamSensenovaTurbo.checked : true,
        sensenovaSelfCorrect: dom.comfyParamSensenovaSelfCorrect ? dom.comfyParamSensenovaSelfCorrect.checked : false,
        sensenovaPe: dom.comfyParamSensenovaPe ? dom.comfyParamSensenovaPe.checked : true,
        ideogramMagic: dom.comfyParamIdeogramMagic ? dom.comfyParamIdeogramMagic.checked : true,
        ideogramSnapback: dom.comfyParamIdeogramSnapback ? dom.comfyParamIdeogramSnapback.checked : true,
        camStrength: dom.comfyParamCamStrength?.value || "",
        // The dial lives in state, not in an input, so persist it from there.
        camAzimuth: state.camAzimuth || "front",
        camElevation: state.camElevation || "eye",
        camDistance: state.camDistance || "medium",
        fps: dom.comfyParamFps?.value || "",
        targetFps: dom.comfyParamTargetFps?.value || "",
        interpMethod: dom.comfyParamInterpMethod?.value || "rife",
        timeout: dom.comfyParamTimeout?.value || "",
        upscaleDenoise: dom.comfyParamUpscaleDenoise?.value || "",
        upscaleModel: dom.comfyParamUpscaleModel?.value || "",
        torchCompile: dom.comfyParamTorchCompile?.checked || false,
        longcatIdentityHold: dom.comfyParamLongcatRefAll ? dom.comfyParamLongcatRefAll.checked : true,
        ttsSpeed: dom.comfyParamTtsSpeed?.value || "",
        longcatAudioScale: dom.comfyParamLongcatAudioScale?.value || "",
        lyrics: dom.comfyParamLyrics?.value || "",
        musicSeconds: dom.comfyParamMusicSeconds?.value || "",
        musicCfg: dom.comfyParamMusicCfg?.value || "",
        musicTiled: dom.comfyParamMusicTiled?.checked || false,
        meshDetail: dom.comfyParamMeshDetail?.value || "",
        shapeTokens: dom.comfyParamShapeTokens?.value || "",
        meshGaussians: dom.comfyParamMeshGaussians?.value || "",
        mogeDetail: dom.comfyParamMogeDetail?.value || "",
        mogeFov: dom.comfyParamMogeFov?.value || "",
        h3TextEncoder: dom.comfyParamH3Clip?.value || "",
        panoModel: dom.comfyParamPanoModel?.value || "",
        panoLora: dom.comfyParamPanoLora?.value || "",
        panoLoraStrength: dom.comfyParamPanoLoraStrength?.value || "",
        panoProj: dom.comfyParamPanoProj?.value || "",
        panoFov: dom.comfyParamPanoFov?.value || "",
        panoOutpaint: dom.comfyParamPanoOutpaint?.value || "",
        panoRefine: dom.comfyParamPanoRefine?.value || "",
        mogeSubjectOnly: dom.comfyParamMogeSubject?.checked || false,
        keepBackground: dom.comfyParamKeepBackground?.checked || false,
        // Defaults ON, so store the raw state — `|| false` would be fine here but
        // the restore side below has to read it as "absent means ticked".
        paintMesh: dom.comfyParamPaintMesh ? dom.comfyParamPaintMesh.checked : true,
        paintQuality: dom.comfyParamPaintQuality?.value || "standard",
        meshTexSize: dom.comfyParamMeshTexSize?.value || "4096",
        videoCodec: dom.comfyParamVideoCodec?.value || "h264",
        videoCrf: dom.comfyParamVideoCrf?.value || "",
        berniniMode: dom.comfyParamBerniniMode?.value || "",
        berniniTask: dom.comfyParamBerniniTask?.value || "",
        easyCache: dom.comfyParamEasyCache?.checked || false,
        h3Lora: dom.comfyParamH3Lora?.value || "",
        h3LoraStrength: dom.comfyParamH3LoraStrength?.value || "",
        h3Upscale: dom.comfyParamH3Upscale?.value || "",
        h3Control: dom.comfyParamH3Control?.value || "",
        solAttn: dom.comfyParamSolAttn?.value || "",
        solTau: dom.comfyParamSolTau?.value || "",
        // Defaults ON (bit-exact + faster + lower peak), so store the raw state —
        // the restore side has to read absent as ticked, like paintMesh above.
        solChunkFF: dom.comfyParamSolChunkFF ? dom.comfyParamSolChunkFF.checked : true,
        h3ChainMode: dom.comfyParamH3ChainMode?.value || "",
        h3ChainAudioXfade: dom.comfyParamH3ChainAudioXfade ? dom.comfyParamH3ChainAudioXfade.checked : true,
        noAudio: dom.comfyParamNoAudio?.checked || false,
        h3RefSize: dom.comfyParamH3RefSize?.value || "",
        h3Keyframes: dom.comfyParamH3Keyframes?.value || "",
        danceStyle: dom.comfyParamDanceStyle?.value || "",
        danceAmplitude: dom.comfyParamDanceAmplitude?.value || "",
        danceDuration: dom.comfyParamDanceDuration?.value || "",
        danceQuality: dom.comfyParamDanceQuality?.checked || false,
        refMaxSize: dom.comfyParamRefMaxSize?.value || "",
        ltxLora: dom.comfyParamLtxLora?.value || "",
        ltxLoraStrength: dom.comfyParamLtxLoraStrength?.value || "",
        krea2Lora: dom.comfyParamKrea2Lora?.value || "",
        krea2LoraStrength: dom.comfyParamKrea2LoraStrength?.value || "",
        phantomImgCfg: dom.comfyParamPhantomImgCfg?.value || "",
        phantomTurbo: dom.comfyParamPhantomTurbo?.checked || false,
        relight: dom.comfyParamRelight?.value || "",
        scailSubject: dom.comfyParamScailSubject?.value || "",
        scailRefSubject: dom.comfyParamScailRefSubject?.value || "",
        scailThreshold: dom.comfyParamScailThreshold?.value || "",
        scailMaxObjects: dom.comfyParamScailMaxObjects?.value || "",
        scailIndices: dom.comfyParamScailIndices?.value || "",
        scailSortBy: dom.comfyParamScailSortBy?.value || "",
        scailRecipe: dom.comfyParamScailRecipe?.value || "",
        scailWindow: dom.comfyParamScailWindow?.value || "",
        scailMemory: dom.comfyParamScailMemory?.value || "",
        poseStrength: dom.comfyParamPoseStrength?.value || "",
        poseStart: dom.comfyParamPoseStart?.value || "",
        poseEnd: dom.comfyParamPoseEnd?.value || "",
      },
      defaultImageSize: dom.defaultImageSize.value,
      requestTimeout: dom.requestTimeoutInput.value,
      userName: dom.userName.value,
      persona: dom.persona.value,
      personality: dom.personalitySelect.value,
      customPresets: state.customPresets || [],
      voiceName: dom.voiceSelect.value,
      autoSpeak: dom.autoSpeakCheckbox.checked,
      speechRate: dom.speechRateInput.value,
      themeMode: state.currentThemeMode,
      themeAccent: state.currentThemeAccent,
      uiLanguage: dom.uiLanguageSelect?.value || "en",
      promptLanguage: dom.promptLanguageSelect?.value || "en",
      allowCloudModels: dom.allowCloudModels?.checked || false,
      thinkEffort: dom.thinkEffort?.value || "",
      showThinking: dom.showThinkingCheckbox?.checked || false,
      sendTime: dom.sendTimeToggle?.checked ?? true,
      tools: dom.toolsToggle?.checked || false,
      recordStats: dom.recordStatsToggle?.checked ?? true,
      showTranslateBtns: dom.showTranslateBtnsToggle?.checked || false,
      disabledTools: state.disabledTools || [],
      numCtx: dom.numCtxSelect?.value || "32768",
      llmMaxImages: dom.llmMaxImages?.value || "",
      llmMaxMessages: dom.llmMaxMessages?.value || "",
      llmTimeout: dom.llmTimeout?.value || "",
      searchEngine: dom.searchEngineSelect?.value === "auto" ? "auto" : "ddg",
      pdfEngine: dom.pdfEngineSelect?.value || "mineru",
      embedModel: dom.embedModelSelect?.value || "qwen3-embedding:8b",
      libraryDistill: dom.libraryDistillToggle?.checked ?? true,
      libraryRerank: dom.libraryRerankToggle?.checked || false,
      libraryAskTopK: dom.libraryAskTopK?.value || "6",
      libraryAskImages: dom.libraryAskImages?.value || "3",
      libraryAskBudget: dom.libraryAskBudget?.value || "",   // "" = auto (from num_ctx)
      dailyGreeting: dom.dailyGreetingToggle?.checked || false,
      dailyGreetingTime: dom.dailyGreetingTime?.value || "09:00",
      idleNudge: dom.idleNudgeToggle?.checked || false,
      idleNudgeMinutes: dom.idleNudgeMinutes?.value || "30",
    })
  );
}

function saveChatMessage(message) {
  const stored = { role: message.role };
  if (message.timestamp) stored.timestamp = message.timestamp;
  if (message.genMs) stored.genMs = message.genMs;
  // Why a reply stopped early ("timeout" / "length"). Kept so the "this was cut off"
  // note survives a reload — a half answer must not come back looking whole.
  if (message.cutOff) stored.cutOff = message.cutOff;
  if (message.failInfo) stored.failInfo = message.failInfo;
  // Prefill / decode speeds — measured once, so they have to be kept or the badge
  // would vanish on reload (and there is no way to re-measure a past reply).
  if (message.perf) stored.perf = message.perf;
  if (message.replyModel) stored.replyModel = message.replyModel;
  stored.content = message.content;
  if (message.folded) stored.folded = true;
  // "Show less" — a reading state, but a persisted one: a wall of text you have
  // finished with should not come back full height every time the app opens.
  if (message.clamped) stored.clamped = true;
  if (message.dispatched) stored.dispatched = true;   // ▶ receipt — lets the next press replace it

  if (message.locked) stored.locked = true;
  // Uploaded-image fields: displayImages (thumbnails, shown in the bubble) and
  // contextImages (full-res, what's actually sent to the model). See migrateImageFields.
  // Either may hold a gallery reference rather than bytes — which, for a bubble with
  // four photos on it, is the difference between a ~20MB record and a ~200 byte one.
  if (message.displayImages) stored.displayImages = message.displayImages;
  if (message.contextImages) stored.contextImages = message.contextImages;
  // Original upload filenames — injected into the model prompt so the user can refer to
  // an image by name (buildMessages). Persist so it survives reload / resend.
  if (message.imageNames) stored.imageNames = message.imageNames;
  // Inpaint mask (painted on the first image): persist it so the bubble 🖌 can
  // reload/edit it after a refresh and a resend regenerates with it. Without this
  // the mask lives only in memory and vanishes on reload.
  if (message.mask) stored.mask = message.mask;
  // Per-image painted regions (the 🖌 button writes these; msg.mask is the older
  // single-mask slot). Sparse — holes mean "no mask on that image".
  if (message.imageMasks?.some(Boolean)) stored.imageMasks = message.imageMasks;
  if (message.generatedThumbnails && message.generatedThumbnails.length > 0) {
    stored.generatedThumbnails = message.generatedThumbnails;
  }
  if (message.generatedImages && message.generatedImages.length > 0) {
    stored.generatedImages = message.generatedImages;
  }
  if (message.generatedImageNames && message.generatedImageNames.length > 0) {
    stored.generatedImageNames = message.generatedImageNames;
  }
  if (message.generatedVideos && message.generatedVideos.length > 0) {
    stored.generatedVideos = message.generatedVideos;
    // Per-clip metadata as parallel arrays (batch video-edit) → resend reconstructs
    // each clip. The scalar videoMime/videoName/… are gone; legacy ones are folded
    // into these arrays on load (migrateVideoFields).
    if (message.videoMimes) stored.videoMimes = message.videoMimes;
    if (message.videoNames) stored.videoNames = message.videoNames;
    if (message.videoWidths) stored.videoWidths = message.videoWidths;
    if (message.videoHeights) stored.videoHeights = message.videoHeights;
  }
  if (message.generatedVideoThumbnails && message.generatedVideoThumbnails.length > 0) {
    stored.generatedVideoThumbnails = message.generatedVideoThumbnails;
  }
  if (message.generatedAudio) {
    stored.generatedAudio = message.generatedAudio;
    stored.audioMime = message.audioMime || "audio/aac";
  }
  // Generated 3D models (.glb/.spz) — three parallel arrays, persisted together.
  if (message.generatedMeshes && message.generatedMeshes.length > 0) {
    stored.generatedMeshes = message.generatedMeshes;
    if (message.meshMimes) stored.meshMimes = message.meshMimes;
    if (message.meshNames) stored.meshNames = message.meshNames;
    if (message.meshView) stored.meshView = message.meshView;
  }
  if (message.isCompactSummary) stored.isCompactSummary = true;
  if (message.isFilePreview) stored.isFilePreview = true;
  if (message.translation) stored.translation = message.translation;
  // Older versions of an edited bubble (the 🕘 history) — text only, so it stays
  // small; without this an edit's undo path would die on reload.
  if (message.editHistory?.length) stored.editHistory = message.editHistory;
  // Library-doc chunk bubbles ("import to chat" special tab) carry block metadata
  // so the tab can be written back to the library on archive.
  if (message.isLibraryBlock) {
    stored.isLibraryBlock = true;
    stored.libraryKind = message.libraryKind || "text";
    if (message.librarySection) stored.librarySection = message.librarySection;
    if (message.imageMime) stored.imageMime = message.imageMime;
  }
  // User text highlights / annotations (content-anchored display decorations).
  if (message.highlights && message.highlights.length) stored.highlights = message.highlights;
  if (message.thinking) stored.thinking = message.thinking;
  if (message.autoProcess) stored.autoProcess = message.autoProcess;   // /ask -a search-process trace
  if (message.toolSteps && message.toolSteps.length) stored.toolSteps = message.toolSteps;
  // Sticky notes: what this reply's tags did (receipts), and the "said it edited but
  // didn't" flag. The notes' text itself lives on disk (server/stickies.js).
  if (message.stickyOps?.length) stored.stickyOps = message.stickyOps;
  if (message.stickyClaim) stored.stickyClaim = true;
  if (message.fromSticky) stored.fromSticky = message.fromSticky;   // ▶ ran from this note/version
  // A plugin's bubble (plugins.js): its data, and the id the plugin updates it by.
  if (message.plugin) {
    stored.plugin = message.plugin;
    if (message.id) stored.id = message.id;
  }
  // A background-job placeholder must survive a reload as a placeholder (not a blank
  // bubble): persist its id (the job's reattach anchor) + the placeholder fields so
  // restoreBgJobsOnLoad can re-link the job and renderChat re-renders the placeholder.
  if (message.bgPlaceholder) {
    stored.bgPlaceholder = true;
    if (message.id) stored.id = message.id;
    if (message.jobId) stored.jobId = message.jobId;
    if (message.kind) stored.kind = message.kind;
    if (message.label) stored.label = message.label;
    if (message.status) stored.status = message.status;
  }
  return stored;
}

let _saveTimer = null;

// Runtime-only bookkeeping of an encrypted tab (js/vault.js) — never persisted anywhere.
const VAULT_RUNTIME_KEYS = ["_vaultLoaded", "_vaultRev", "_vaultSaved"];

/** One tab as it is stored: the whole conversation, runtime fields dropped. */
export function serializeTab(tab) {
  const out = {
    ...tab,
    messages: tab.messages.map(saveChatMessage),
    tags: tab.tags || [],
    personality: tab.personality || DEFAULT_PERSONALITY,
    persona: tab.persona || resolvePersonaText(tab.personality),
  };
  for (const k of VAULT_RUNTIME_KEYS) delete out[k];
  return out;
}

// An encrypted tab reaches IndexedDB only as a stub — its id, the flag, nothing it says.
// The conversation itself is sealed on the server (js/vault.js → /api/vault/tabs).
function vaultStub(tab) {
  return { id: tab.id, vault: true, title: "", messages: [], tags: [], personality: DEFAULT_PERSONALITY, persona: "" };
}

function _serializeTabs() {
  return state.tabs.map((tab) => (tab.vault ? vaultStub(tab) : serializeTab(tab)));
}

// js/vault.js registers here: every save of the tab list also schedules the encrypted
// tabs' own (server-side) save. A hook rather than an import, to keep vault.js out of
// this module's import graph.
let _vaultSaveHook = null;
export function setVaultSaveHook(fn) { _vaultSaveHook = fn; }

export function saveTabs() {
  refreshTabTimes();
  if (_saveTimer) clearTimeout(_saveTimer);
  _saveTimer = setTimeout(() => {
    _saveTimer = null;
    dbSaveTabs(_serializeTabs(), state.activeTabId).catch((err) => {
      console.error("[saveTabs] IndexedDB write failed:", err);
    });
  }, 300);
  if (_vaultSaveHook) _vaultSaveHook();
}

// Persist immediately and RETURN the promise so the caller can await + catch a
// failure (e.g. QuotaExceededError after importing a huge, video-heavy chat) —
// unlike the debounced saveTabs, which fires later and swallows the error. Cancels
// any pending debounced write so the two don't race.
export function saveTabsNow() {
  refreshTabTimes();
  if (_saveTimer) { clearTimeout(_saveTimer); _saveTimer = null; }
  if (_vaultSaveHook) _vaultSaveHook();
  return dbSaveTabs(_serializeTabs(), state.activeTabId);
}

export function saveChat() {
  saveTabs();
}

// The En / Ch buttons on every bubble are hidden by CSS unless body carries
// .showTranslateBtns — toggling needs no re-render of the chat.
export function applyTranslateBtnsVisibility() {
  document.body.classList.toggle("showTranslateBtns", !!dom.showTranslateBtnsToggle?.checked);
}

export function loadSavedSettings() {
  const savedSettings = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}");
  if (savedSettings.model) dom.modelSelect.value = savedSettings.model;
  if (savedSettings.imageModel) dom.imageModelSelect.value = savedSettings.imageModel;
  if (savedSettings.comfyModel && dom.comfyModelSelect) dom.comfyModelSelect.value = savedSettings.comfyModel;
  if (savedSettings.comfyParams) {
    const cp = savedSettings.comfyParams;
    if (dom.comfyParamPositive) dom.comfyParamPositive.value = cp.positive || "";
    if (dom.comfyParamNegative) dom.comfyParamNegative.value = cp.negative || "";
    if (dom.comfyParamSampler) dom.comfyParamSampler.value = cp.sampler || "";
    if (dom.comfyParamScheduler) dom.comfyParamScheduler.value = cp.scheduler || "";
    if (dom.comfyParamSteps) dom.comfyParamSteps.value = cp.steps || "";
    if (dom.comfyParamCfg) dom.comfyParamCfg.value = cp.cfg || "";
    if (dom.comfyParamGuidance) dom.comfyParamGuidance.value = cp.guidance || "";
    if (dom.comfyParamImageCfg) dom.comfyParamImageCfg.value = cp.imageCfg || "";
    if (dom.comfyParamDenoise) dom.comfyParamDenoise.value = cp.denoise || "";
    if (dom.comfyParamPrecision) dom.comfyParamPrecision.value = cp.precision || "";
    if (dom.comfyParamLength) dom.comfyParamLength.value = cp.length || "";
    if (dom.comfyParamUpscaleTarget) dom.comfyParamUpscaleTarget.value = cp.upscaleTarget || "";
    if (dom.comfyParamFps) dom.comfyParamFps.value = cp.fps || "";
    if (dom.comfyParamTimeout) dom.comfyParamTimeout.value = cp.timeout || "";
    if (dom.comfyParamUpscaleDenoise) dom.comfyParamUpscaleDenoise.value = cp.upscaleDenoise || "";
    if (dom.comfyParamTargetFps) dom.comfyParamTargetFps.value = cp.targetFps || "";
    if (dom.comfyParamInterpMethod) dom.comfyParamInterpMethod.value = cp.interpMethod || "rife";
    if (dom.comfyParamSharpen) dom.comfyParamSharpen.value = cp.sharpen || "";
    if (dom.comfyParamControlPrep) dom.comfyParamControlPrep.value = cp.controlPrep || "canny";
    if (dom.comfyParamControlStrength) dom.comfyParamControlStrength.value = cp.controlStrength || "";
    if (dom.comfyParamLayerCount) dom.comfyParamLayerCount.value = cp.layerCount || "";
    if (dom.comfyParamQwen21Rgba) dom.comfyParamQwen21Rgba.checked = !!cp.qwen21Rgba;
    if (dom.comfyParamQwen21RefSize) dom.comfyParamQwen21RefSize.value = cp.qwen21RefSize || "";
    if (dom.comfyParamQwen21Cache) dom.comfyParamQwen21Cache.value = cp.qwen21Cache || "";
    if (dom.comfyParamQwen21CacheDtype) dom.comfyParamQwen21CacheDtype.value = cp.qwen21CacheDtype || "";
    if (dom.comfyParamFlux3Upsample) dom.comfyParamFlux3Upsample.checked = cp.flux3Upsample !== false;
    if (dom.comfyParamH3ImagePe) dom.comfyParamH3ImagePe.checked = cp.h3ImagePe !== false;
    if (dom.comfyParamSensenovaTurbo) dom.comfyParamSensenovaTurbo.checked = cp.sensenovaTurbo !== false;
    if (dom.comfyParamSensenovaSelfCorrect) dom.comfyParamSensenovaSelfCorrect.checked = cp.sensenovaSelfCorrect === true;
    if (dom.comfyParamSensenovaPe) dom.comfyParamSensenovaPe.checked = cp.sensenovaPe !== false;
    if (dom.comfyParamIdeogramMagic) dom.comfyParamIdeogramMagic.checked = cp.ideogramMagic !== false;
    if (dom.comfyParamIdeogramSnapback) dom.comfyParamIdeogramSnapback.checked = cp.ideogramSnapback !== false;
    if (dom.comfyParamCamStrength) dom.comfyParamCamStrength.value = cp.camStrength || "";
    state.camAzimuth = cp.camAzimuth || "front";
    state.camElevation = cp.camElevation || "eye";
    state.camDistance = cp.camDistance || "medium";
    // Best-effort — applyComfyModels re-applies this once the option list has loaded.
    if (dom.comfyParamUpscaleModel && cp.upscaleModel) dom.comfyParamUpscaleModel.value = cp.upscaleModel;
    if (dom.comfyParamTorchCompile) dom.comfyParamTorchCompile.checked = !!cp.torchCompile;
    // Default ON. Stored under a new key: the opt-in build saved `longcatRefAll: false` on
    // every settings save, which would otherwise pin it off.
    if (dom.comfyParamLongcatRefAll) dom.comfyParamLongcatRefAll.checked = cp.longcatIdentityHold !== false;
    if (dom.comfyParamTtsSpeed) dom.comfyParamTtsSpeed.value = cp.ttsSpeed || "";
    if (dom.comfyParamLongcatAudioScale) dom.comfyParamLongcatAudioScale.value = cp.longcatAudioScale || "";
    if (dom.comfyParamLyrics) dom.comfyParamLyrics.value = cp.lyrics || "";
    if (dom.comfyParamMusicSeconds) dom.comfyParamMusicSeconds.value = cp.musicSeconds || "";
    if (dom.comfyParamMusicCfg) dom.comfyParamMusicCfg.value = cp.musicCfg || "";
    if (dom.comfyParamMusicTiled) dom.comfyParamMusicTiled.checked = !!cp.musicTiled;
    if (dom.comfyParamMeshDetail) dom.comfyParamMeshDetail.value = cp.meshDetail || "";
    if (dom.comfyParamShapeTokens) dom.comfyParamShapeTokens.value = cp.shapeTokens || "";
    if (dom.comfyParamMeshGaussians) dom.comfyParamMeshGaussians.value = cp.meshGaussians || "";
    if (dom.comfyParamMogeDetail) dom.comfyParamMogeDetail.value = cp.mogeDetail || "";
    if (dom.comfyParamMogeFov) dom.comfyParamMogeFov.value = cp.mogeFov || "";
    if (dom.comfyParamPanoRefine) dom.comfyParamPanoRefine.value = cp.panoRefine || "";
    if (dom.comfyParamPanoProj) dom.comfyParamPanoProj.value = cp.panoProj || "";
    if (dom.comfyParamPanoLoraStrength) dom.comfyParamPanoLoraStrength.value = cp.panoLoraStrength || "";
    // the LoRA select is repopulated from the server list; ollama.js restores its value
    if (dom.comfyParamPanoFov) dom.comfyParamPanoFov.value = cp.panoFov || "";
    if (dom.comfyParamPanoOutpaint) dom.comfyParamPanoOutpaint.value = cp.panoOutpaint || "";
    // the select is repopulated from the server list; ollama.js restores its value
    if (dom.comfyParamMogeSubject) dom.comfyParamMogeSubject.checked = !!cp.mogeSubjectOnly;
    if (dom.comfyParamKeepBackground) dom.comfyParamKeepBackground.checked = !!cp.keepBackground;
    // Ticked by default: settings saved before this box existed have no key at all,
    // and !! would silently turn texturing off for everyone who had ever saved once.
    if (dom.comfyParamPaintMesh) dom.comfyParamPaintMesh.checked = cp.paintMesh !== false;
    if (dom.comfyParamPaintQuality) dom.comfyParamPaintQuality.value = cp.paintQuality || "standard";
    if (dom.comfyParamMeshTexSize) dom.comfyParamMeshTexSize.value = cp.meshTexSize || "4096";
    if (dom.comfyParamVideoCodec) dom.comfyParamVideoCodec.value = cp.videoCodec || "h264";
    if (dom.comfyParamVideoCrf) dom.comfyParamVideoCrf.value = cp.videoCrf || "";
    // berniniMode replaced the two separate checkboxes — fall back to the old keys so
    // a saved quality/lightx2v choice survives the upgrade.
    if (dom.comfyParamBerniniMode) dom.comfyParamBerniniMode.value = cp.berniniMode || (cp.berniniLightx2v ? "lightx2v" : cp.berniniQuality ? "quality" : "");
    if (dom.comfyParamBerniniTask) dom.comfyParamBerniniTask.value = cp.berniniTask || "";
    if (dom.comfyParamEasyCache) dom.comfyParamEasyCache.checked = !!cp.easyCache;
    if (dom.comfyParamH3LoraStrength) dom.comfyParamH3LoraStrength.value = cp.h3LoraStrength || "";
    if (dom.comfyParamH3Upscale) dom.comfyParamH3Upscale.value = cp.h3Upscale || "";
    if (dom.comfyParamH3Control) dom.comfyParamH3Control.value = cp.h3Control || "";
    if (dom.comfyParamSolAttn) dom.comfyParamSolAttn.value = cp.solAttn || "";
    if (dom.comfyParamSolTau) dom.comfyParamSolTau.value = cp.solTau || "";
    if (dom.comfyParamSolChunkFF) dom.comfyParamSolChunkFF.checked = cp.solChunkFF !== false;
    if (dom.comfyParamH3ChainMode) dom.comfyParamH3ChainMode.value = cp.h3ChainMode || "";
    if (dom.comfyParamH3ChainAudioXfade) dom.comfyParamH3ChainAudioXfade.checked = cp.h3ChainAudioXfade !== false;
    if (dom.comfyParamNoAudio) dom.comfyParamNoAudio.checked = !!cp.noAudio;
    if (dom.comfyParamH3RefSize) dom.comfyParamH3RefSize.value = cp.h3RefSize || "";
    if (dom.comfyParamH3Keyframes) dom.comfyParamH3Keyframes.value = cp.h3Keyframes || "";
    if (dom.comfyParamDanceStyle) dom.comfyParamDanceStyle.value = cp.danceStyle || "";
    if (dom.comfyParamDanceAmplitude) dom.comfyParamDanceAmplitude.value = cp.danceAmplitude || "";
    if (dom.comfyParamDanceDuration) dom.comfyParamDanceDuration.value = cp.danceDuration || "";
    if (dom.comfyParamDanceQuality) dom.comfyParamDanceQuality.checked = !!cp.danceQuality;
    if (dom.comfyParamRefMaxSize) dom.comfyParamRefMaxSize.value = cp.refMaxSize || "";
    // ltxLora is best-effort too — applyComfyModels re-applies it once loras have loaded.
    if (dom.comfyParamLtxLora && cp.ltxLora) dom.comfyParamLtxLora.value = cp.ltxLora;
    if (dom.comfyParamLtxLoraStrength) dom.comfyParamLtxLoraStrength.value = cp.ltxLoraStrength || "";
    // Same guard as the LTX slot: only assign a saved LoRA when there IS one, so this
    // doesn't blank a selection the model list has already restored.
    if (dom.comfyParamKrea2Lora && cp.krea2Lora) dom.comfyParamKrea2Lora.value = cp.krea2Lora;
    if (dom.comfyParamKrea2LoraStrength) dom.comfyParamKrea2LoraStrength.value = cp.krea2LoraStrength || "";
    if (dom.comfyParamPhantomImgCfg) dom.comfyParamPhantomImgCfg.value = cp.phantomImgCfg || "";
    if (dom.comfyParamPhantomTurbo) dom.comfyParamPhantomTurbo.checked = !!cp.phantomTurbo;
    if (dom.comfyParamRelight) dom.comfyParamRelight.value = cp.relight || "";
    if (dom.comfyParamScailSubject) dom.comfyParamScailSubject.value = cp.scailSubject || "";
    if (dom.comfyParamScailRefSubject) dom.comfyParamScailRefSubject.value = cp.scailRefSubject || "";
    if (dom.comfyParamScailThreshold) dom.comfyParamScailThreshold.value = cp.scailThreshold || "";
    if (dom.comfyParamScailMaxObjects) dom.comfyParamScailMaxObjects.value = cp.scailMaxObjects || "";
    if (dom.comfyParamScailIndices) dom.comfyParamScailIndices.value = cp.scailIndices || "";
    if (dom.comfyParamScailSortBy) dom.comfyParamScailSortBy.value = cp.scailSortBy || "";
    if (dom.comfyParamScailRecipe) dom.comfyParamScailRecipe.value = cp.scailRecipe || "";
    if (dom.comfyParamScailWindow) dom.comfyParamScailWindow.value = cp.scailWindow || "";
    // "" is the default (both optimisations), so an absent key correctly lands there
    // rather than on the path that OOMs on long clips.
    if (dom.comfyParamScailMemory) dom.comfyParamScailMemory.value = cp.scailMemory || "";
    if (dom.comfyParamPoseStrength) dom.comfyParamPoseStrength.value = cp.poseStrength || "";
    if (dom.comfyParamPoseStart) dom.comfyParamPoseStart.value = cp.poseStart || "";
    if (dom.comfyParamPoseEnd) dom.comfyParamPoseEnd.value = cp.poseEnd || "";
  }
  if (savedSettings.defaultImageSize) {
    // A size saved before the list was trimmed (the old Portrait/Landscape/Wide/Tall
    // entries) matches no option, which leaves the <select> showing BLANK — assigning an
    // absent value sets selectedIndex to -1 rather than falling back. Land on Auto so the
    // control always reads as something.
    dom.defaultImageSize.value = savedSettings.defaultImageSize;
    if (dom.defaultImageSize.selectedIndex < 0) dom.defaultImageSize.value = "auto";
  }
  if (savedSettings.requestTimeout) {
    dom.requestTimeoutInput.value = savedSettings.requestTimeout;
    dom.requestTimeoutValue.textContent = savedSettings.requestTimeout;
  }
  if (savedSettings.userName) dom.userName.value = savedSettings.userName;
  if (savedSettings.voiceName) dom.voiceSelect.value = savedSettings.voiceName;
  if (savedSettings.autoSpeak) dom.autoSpeakCheckbox.checked = true;
  if (savedSettings.speechRate) {
    dom.speechRateInput.value = savedSettings.speechRate;
    dom.speechRateValue.textContent = savedSettings.speechRate;
  }
  if (Array.isArray(savedSettings.customPresets)) state.customPresets = savedSettings.customPresets;
  // savedSettings.personality is applied at the END of this function — the dropdown
  // must be rebuilt (with custom presets AND the restored UI language) first, or a
  // "cp_…"/non-static value silently fails against the initial empty <select>.
  if (savedSettings.persona) {
    const savedPersona = savedSettings.persona;
    // Only apply Chinese suffix normalization if persona is in Chinese
    if (/[\u4e00-\u9fff]/.test(savedPersona)) {
      dom.persona.value = savedPersona.includes("加油打气") ? savedPersona : `${savedPersona}，加油打气。`;
    } else {
      dom.persona.value = savedPersona;
    }
  }
  // Language settings
  if (savedSettings.uiLanguage && dom.uiLanguageSelect) dom.uiLanguageSelect.value = savedSettings.uiLanguage;
  if (savedSettings.promptLanguage && dom.promptLanguageSelect) dom.promptLanguageSelect.value = savedSettings.promptLanguage;
  // Thinking
  // Cloud chat backends stay out of the model dropdown unless this was turned on —
  // absent (a fresh profile) means off.
  if (dom.allowCloudModels) dom.allowCloudModels.checked = !!savedSettings.allowCloudModels;
  if (savedSettings.showThinking && dom.showThinkingCheckbox) dom.showThinkingCheckbox.checked = true;
  if (dom.thinkEffort) dom.thinkEffort.value = savedSettings.thinkEffort || "";
  // Sending time info defaults to ON; respect an explicit saved off-choice.
  if (dom.sendTimeToggle) dom.sendTimeToggle.checked = savedSettings.sendTime !== undefined ? !!savedSettings.sendTime : true;
  // Tool calling defaults to ON; respect an explicit saved off-choice.
  if (dom.toolsToggle) dom.toolsToggle.checked = savedSettings.tools !== undefined ? !!savedSettings.tools : true;
  // Defaults ON: the badge was there before the switch existed, and a fresh install
  // showing nothing would look like the feature is broken.
  if (dom.recordStatsToggle) dom.recordStatsToggle.checked = savedSettings.recordStats !== undefined ? !!savedSettings.recordStats : true;
  // The bubble's En / Ch translate buttons default to hidden — absent means off.
  if (dom.showTranslateBtnsToggle) dom.showTranslateBtnsToggle.checked = !!savedSettings.showTranslateBtns;
  applyTranslateBtnsVisibility();
  // Per-tool opt-outs (tools dialog). Profiles saved before the dialog only had the
  // library / co-browsing sub-toggles — carry an explicit off-choice over.
  // The co-browsing tools were once named list_browser_tabs / read_browser_page.
  const RENAMED_TOOLS = { list_browser_tabs: "list_chrome_tabs", read_browser_page: "read_chrome_page" };
  if (Array.isArray(savedSettings.disabledTools)) state.disabledTools = savedSettings.disabledTools.map((n) => RENAMED_TOOLS[n] || n);
  else {
    state.disabledTools = [];
    if (savedSettings.libraryTool === false) state.disabledTools.push("search_library");
    if (savedSettings.browserTool === false) state.disabledTools.push("list_chrome_tabs", "read_chrome_page");
  }
  // Context window
  if (savedSettings.numCtx && dom.numCtxSelect) dom.numCtxSelect.value = savedSettings.numCtx;
  // Optional LLM caps — empty string means "no limit" and is the default.
  if (dom.llmMaxImages) dom.llmMaxImages.value = savedSettings.llmMaxImages ?? "";
  if (dom.llmMaxMessages) dom.llmMaxMessages.value = savedSettings.llmMaxMessages ?? "";
  // Empty means the built-in 120s, not "no limit" like the two caps above.
  if (dom.llmTimeout) dom.llmTimeout.value = savedSettings.llmTimeout ?? "";
  // Web search defaults to DuckDuckGo only — Exa is an explicit opt-in (privacy).
  if (dom.searchEngineSelect) dom.searchEngineSelect.value = savedSettings.searchEngine === "auto" ? "auto" : "ddg";
  if (savedSettings.pdfEngine && dom.pdfEngineSelect) dom.pdfEngineSelect.value = savedSettings.pdfEngine;
  // Embedding model selection is applied by loadEmbedModels (after options load).
  // Library distill card defaults to ON; respect an explicit saved off-choice.
  if (dom.libraryDistillToggle) dom.libraryDistillToggle.checked = savedSettings.libraryDistill !== undefined ? !!savedSettings.libraryDistill : true;
  // Retrieval rerank defaults to OFF (an extra LLM call per /ask).
  if (dom.libraryRerankToggle) dom.libraryRerankToggle.checked = !!savedSettings.libraryRerank;
  // /ask ⚙ parameters (top-K / attached images / full-read budget)
  if (savedSettings.libraryAskTopK && dom.libraryAskTopK) dom.libraryAskTopK.value = savedSettings.libraryAskTopK;
  if (savedSettings.libraryAskImages !== undefined && dom.libraryAskImages) dom.libraryAskImages.value = savedSettings.libraryAskImages;
  if (savedSettings.libraryAskBudget !== undefined && dom.libraryAskBudget) dom.libraryAskBudget.value = savedSettings.libraryAskBudget;
  // Proactive messages
  if (savedSettings.dailyGreeting && dom.dailyGreetingToggle) dom.dailyGreetingToggle.checked = true;
  if (savedSettings.dailyGreetingTime && dom.dailyGreetingTime) dom.dailyGreetingTime.value = savedSettings.dailyGreetingTime;
  if (savedSettings.idleNudge && dom.idleNudgeToggle) dom.idleNudgeToggle.checked = true;
  if (savedSettings.idleNudgeMinutes && dom.idleNudgeMinutes) dom.idleNudgeMinutes.value = savedSettings.idleNudgeMinutes;
  // The personality dropdown is dynamic (built-ins + custom presets, labels follow
  // the UI language) — build it only now that customPresets and uiLanguage are both
  // restored, then apply the saved selection so its option actually exists.
  renderPersonalityOptions();
  if (savedSettings.personality) dom.personalitySelect.value = savedSettings.personality;
  // Fresh install: resolve the factory persona from the presets instead of shipping a
  // copy of it in the HTML. One source of truth, and it comes out in the UI language —
  // the hardcoded textarea default was English even for a Chinese install.
  if (!savedSettings.persona) dom.persona.value = resolvePersonaText(dom.personalitySelect.value);
}

// --- userName history ---
const USERNAME_HISTORY_KEY = "local-ai-companion-username-history";

export function getUserNameHistory() {
  try {
    return JSON.parse(localStorage.getItem(USERNAME_HISTORY_KEY) || "[]");
  } catch { return []; }
}

export function addUserNameToHistory(name) {
  if (!name) return;
  let history = getUserNameHistory();
  // Remove duplicate, then prepend
  history = history.filter(h => h !== name);
  history.unshift(name);
  // Keep max 10
  if (history.length > 10) history.length = 10;
  localStorage.setItem(USERNAME_HISTORY_KEY, JSON.stringify(history));
}

export function removeUserNameFromHistory(name) {
  let history = getUserNameHistory();
  history = history.filter(h => h !== name);
  localStorage.setItem(USERNAME_HISTORY_KEY, JSON.stringify(history));
}

export function renderUserNameDropdown() {
  const history = getUserNameHistory();
  dom.userNameDropdown.innerHTML = "";
  if (history.length === 0) {
    const empty = document.createElement("div");
    empty.className = "userNameHistoryEmpty";
    empty.textContent = t("msg_noHistory");
    dom.userNameDropdown.appendChild(empty);
    return;
  }
  for (const name of history) {
    const item = document.createElement("div");
    item.className = "userNameHistoryItem";
    const label = document.createElement("span");
    label.textContent = name;
    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "deleteHistoryBtn";
    delBtn.textContent = "✕";
    delBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      removeUserNameFromHistory(name);
      renderUserNameDropdown();
    });
    item.appendChild(label);
    item.appendChild(delBtn);
    item.addEventListener("click", () => {
      dom.userName.value = name;
      dom.userNameDropdown.hidden = true;
      saveCurrentSettings();
    });
    dom.userNameDropdown.appendChild(item);
  }
}