// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Xiuwen Zheng

// Plugins dialog: one switch per installed plugin, opened from the settings panel's
// "Plugins…" button. Every switch takes effect at once (no OK/Cancel), like the tools
// dialog whose modal chrome it reuses.
import { dom } from './state.js';
import { t } from './i18n.js';
import { escapeHtml } from './utils.js';
import { pluginListing, refreshPluginListing, setPluginEnabled, pluginLabel, pluginPageError } from './plugins.js';

// Permission names the dialog can put into words; anything else is shown as written.
const KNOWN_PERMS = new Set(["llm", "browser-control", "screenshots", "files", "network"]);
const permText = (p) => (KNOWN_PERMS.has(p) ? t("perm_" + p) : p);

export function refreshPluginsConfigBtn() {
  if (!dom.pluginsConfigBtn) return;
  const list = pluginListing().plugins || [];
  dom.pluginsConfigBtn.textContent = t("btn_pluginsConfig", { on: list.filter((p) => p.enabled).length, total: list.length });
}

export async function openPluginsDialog() {
  if (document.querySelector(".pluginsDlgOverlay")) return;
  await refreshPluginListing();
  const overlay = document.createElement("div");
  overlay.className = "zoteroImportOverlay toolsDlgOverlay pluginsDlgOverlay";
  overlay.innerHTML = `
    <div class="zoteroImportDialog toolsDlg pluginsDlg" role="dialog" aria-modal="true" aria-labelledby="pluginsDlgTitle">
      <div class="zoteroImportHead">
        <span class="zoteroImportTitle" id="pluginsDlgTitle">🧩 ${escapeHtml(t("pluginsDlg_title"))}</span>
        <button type="button" class="zoteroImportClose" title="${escapeHtml(t("toolsDlg_close"))}">✕</button>
      </div>
      <div class="toolsDlgBody" id="pluginsDlgBody"></div>
      <div class="zoteroImportFoot"><span class="zoteroImportStatus pluginsDlgTrust">${escapeHtml(t("pluginsDlg_trust"))}</span></div>
    </div>`;
  document.body.appendChild(overlay);
  const body = overlay.querySelector("#pluginsDlgBody");

  const render = () => {
    const { plugins = [], dir = "", local = true } = pluginListing();
    if (!plugins.length) {
      body.innerHTML = `<p class="pluginsDlgEmpty">${escapeHtml(t("pluginsDlg_empty"))}<br><code>${escapeHtml(dir)}</code></p>`;
      return;
    }
    body.innerHTML = plugins.map((p) => {
      const notes = [];
      const err = p.error || (p.enabled ? pluginPageError(p.id) : "");
      if (err) notes.push(`<span class="pluginsDlgError">${escapeHtml(t("pluginsDlg_error", { msg: err }))}</span>`);
      if (p.restartNeeded) notes.push(`<span class="pluginsDlgWarn">${escapeHtml(t("pluginsDlg_restart"))}</span>`);
      if (!local && !p.remote) notes.push(`<span class="pluginsDlgWarn">${escapeHtml(t("pluginsDlg_localOnly"))}</span>`);
      const perms = p.permissions.length ? `<span class="toolsDlgRowDesc">${escapeHtml(t("pluginsDlg_perms", { list: p.permissions.map(permText).join(", ") }))}</span>` : "";
      const desc = pluginLabel(p, "description");
      return `
        <label class="checkboxLabel isMultiline toolsDlgRow">
          <input type="checkbox" data-plugin="${escapeHtml(p.id)}" ${p.enabled ? "checked" : ""} ${local ? "" : "disabled"}>
          <span class="toolsDlgRowText">
            <span class="toolsDlgRowName">${escapeHtml(pluginLabel(p))}<code>${escapeHtml(p.id)}</code></span>
            ${desc ? `<span class="toolsDlgRowDesc">${escapeHtml(desc)}</span>` : ""}
            ${perms}
            ${notes.join("")}
          </span>
        </label>`;
    }).join("");
    for (const cb of body.querySelectorAll("input[data-plugin]")) {
      cb.addEventListener("change", async () => {
        cb.disabled = true;
        try { await setPluginEnabled(cb.dataset.plugin, cb.checked); }
        catch (e) { alert(t("pluginsDlg_error", { msg: e.message })); await refreshPluginListing(); }
        render();
        refreshPluginsConfigBtn();
      });
    }
  };

  const close = () => { overlay.remove(); document.removeEventListener("keydown", onKey); dom.pluginsConfigBtn?.focus(); };
  const onKey = (e) => { if (e.key === "Escape") close(); };
  document.addEventListener("keydown", onKey);
  overlay.querySelector(".zoteroImportClose").addEventListener("click", close);
  overlay.addEventListener("mousedown", (e) => { if (e.target === overlay) close(); });
  render();
  overlay.querySelector(".zoteroImportClose").focus();
}
