// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Xiuwen Zheng

// First check on every request. The server only listens on loopback, but a page on any
// other site can still reach it through the visitor's browser:
//   - DNS rebinding: evil.test resolves to 127.0.0.1, so the browser treats our API as
//     same-origin with evil.test. Its Host header still says evil.test — blocked by (1).
//   - CSRF: a cross-site form or no-cors fetch POSTs here. It cannot read the reply, but
//     the write still happens. Its Origin differs from Host — blocked by (2).
// Clients that send no Origin (curl, scripts/imagine.js, the server's own loopback calls)
// are not browsers on someone else's page, so they pass.
//
// HEYKOKO_ALLOWED_HOSTS (comma-separated host names) adds names for a reverse proxy.
// This machine's own tailnet name (what `tailscale serve` hands the iPad) is learned at
// startup by detectTailnetName(), so the iPad path needs no configuration.
// X-Forwarded-Host is deliberately NOT trusted: a rebinding page is same-origin with
// itself, so it may set any custom header it likes.

const { execFile } = require("child_process");

const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "[::1]"];
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const learnedHosts = new Set();

function allowedHostnames() {
  const extra = String(process.env.HEYKOKO_ALLOWED_HOSTS || "")
    .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  return new Set([...LOOPBACK_HOSTS, ...extra, ...learnedHosts]);
}

// Ask the Tailscale CLI for this node's MagicDNS name (e.g. "mac.tail1234.ts.net").
// Best effort: no Tailscale, not logged in, or a slow daemon just means no extra name.
function detectTailnetName() {
  const bins = ["tailscale", "/usr/local/bin/tailscale", "/opt/homebrew/bin/tailscale",
    "/Applications/Tailscale.app/Contents/MacOS/Tailscale"];
  const tryAt = (i) => {
    if (i >= bins.length) return;
    execFile(bins[i], ["status", "--json"], { timeout: 4000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err) { tryAt(i + 1); return; }
      try {
        const name = String(JSON.parse(stdout)?.Self?.DNSName || "").replace(/\.$/, "").toLowerCase();
        if (name) { learnedHosts.add(name); console.log(`[request-guard] tailnet host allowed: ${name}`); }
      } catch { /* not JSON: an old CLI or an error page */ }
    });
  };
  tryAt(0);
}

function parseAuthority(value, scheme = "http") {
  try { return new URL(value.includes("://") ? value : `${scheme}://${value}`); }
  catch { return null; }
}

/** Returns "" when the request may proceed, otherwise the reason to refuse it. */
function refusalReason(req) {
  const hostHeader = req.headers.host;
  // HTTP/1.1 requires Host and every browser sends one, so its absence is never a page
  // in a browser.
  if (!hostHeader) return "";

  const host = parseAuthority(hostHeader);
  if (!host || !allowedHostnames().has(host.hostname)) return "host not allowed";   // (1)

  if (SAFE_METHODS.has(req.method)) return "";
  const originHeader = req.headers.origin;
  if (originHeader === undefined) return "";
  // Same-origin rather than a fixed list: localhost:3000 is a different site from
  // 127.0.0.1:1314, while an SSH-forwarded port is the same site on another number.
  // "null" (sandboxed frames, file://) does not parse, so it is refused here too.
  const origin = parseAuthority(originHeader);
  if (!origin || origin.host !== host.host) return "cross-origin request refused";   // (2)
  return "";
}

module.exports = { refusalReason, detectTailnetName };
