// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Xiuwen Zheng

// The sticky-note tag protocol, as pure functions (no DOM, no network) so the browser
// and the test scripts run the same code. A model edits a note by writing tags:
//
//   <sticky-write id="s1a2b3c4">whole new text</sticky-write>        rewrite
//   <sticky-edit id="s1a2b3c4"><find>…</find><replace>…</replace></sticky-edit>
//   <sticky-new title="…">text</sticky-new>                           new note
//
// <sticky-note id=… rev=…> is what WE inject to show a note; it is read-only. A rewrite
// has its own tag so a model quoting a note back cannot be mistaken for one.
// The choices here were measured on real local models (plan: sticky-notes.md §12).

const OP_TAGS = ["sticky-write", "sticky-edit", "sticky-new", "sticky-note"];

export function parseAttrs(s) {
  const out = {};
  const re = /([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|“([^”]*)”|「([^」]*)」|([^\s>]+))/g;
  let m;
  while ((m = re.exec(s || ""))) out[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? m[5] ?? m[6] ?? "";
  return out;
}

// Body of a tag: drop the single newline right after the opening tag and right before
// the closing one, nothing else (the note's own blank lines and fences are content).
const trimBody = (s) => s.replace(/^\r?\n/, "").replace(/\r?\n$/, "");

// Split a reply into the op tags it contains (in order) and the text around them.
// Each segment keeps its source span so the stored reply can be rebuilt with bodies
// elided. An opening tag without its closing tag is `incomplete` (the stream stopped)
// and runs to the end of the text. The closing tag tolerates `</sticky_edit>` and
// stray spaces (gemma4:12b).
export function parseStickyText(text) {
  const src = String(text || "");
  const segs = [];   // { kind: "text", text } | { kind: "op", tag, attrs, body, incomplete, raw }
  const open = new RegExp(`<(${OP_TAGS.join("|")})\\b([^>]*)>`, "g");
  let pos = 0, m;
  while ((m = open.exec(src))) {
    const tag = m[1];
    // A tag NAMED in prose is not a tag: "I put it in with `<sticky-write>`" (qwen3.8
    // does this) would otherwise open an op that swallows the reply up to some later
    // closing tag, or runs to the end as "unfinished". Skip a tag written inside inline
    // code (a backtick right before it), and a mid-line write/edit/note tag that carries
    // no id — a real op always names its note, and almost always starts its own line.
    const lineStart = /(^|\n)[ \t]*$/.test(src.slice(Math.max(0, m.index - 200), m.index));
    const attrs0 = parseAttrs(m[2]);
    if (src[m.index - 1] === "`" || (!lineStart && tag !== "sticky-new" && !attrs0.id)) continue;
    const closeRe = new RegExp(`</\\s*${tag.replace("-", "[-_]")}\\s*>`, "g");
    closeRe.lastIndex = open.lastIndex;
    const cm = closeRe.exec(src);
    if (m.index > pos) segs.push({ kind: "text", text: src.slice(pos, m.index) });
    const attrs = attrs0;
    if (!cm) {
      segs.push({ kind: "op", tag, attrs, openTag: m[0], body: trimBody(src.slice(open.lastIndex)), incomplete: true, raw: src.slice(m.index) });
      pos = src.length;
      break;
    }
    const body = trimBody(src.slice(open.lastIndex, cm.index));
    // The id as a child element instead of an attribute — `<sticky-edit">\n<id>l1a2b3c4</id>`
    // (DeepSeek-V4.1, the second edit of a reply that began in its tool-call syntax).
    // Taken as the id, and the op stored in the regular form so the history shows that.
    const idEl = !attrs.id && tag !== "sticky-new" && tag !== "sticky-note" ? body.match(/^\s*<id>\s*([\w-]+)\s*<\/id>[ \t]*\r?\n?/) : null;
    if (idEl) {
      const fixed = body.slice(idEl[0].length), openTag = `<${tag} id="${idEl[1]}">`;
      segs.push({ kind: "op", tag, attrs: { ...attrs, id: idEl[1] }, openTag, body: fixed, raw: `${openTag}\n${fixed}\n</${tag}>` });
    } else {
      segs.push({ kind: "op", tag, attrs, openTag: m[0], body, raw: src.slice(m.index, cm.index + cm[0].length) });
    }
    pos = cm.index + cm[0].length;
    open.lastIndex = pos;
  }
  if (pos < src.length) segs.push({ kind: "text", text: src.slice(pos) });
  return segs;
}

// ── DeepSeek's tool-call syntax ─────────────────────────────────────────────────
// With tools offered, DeepSeek-V4.1 writes note edits as ITS OWN tool calls (DSML), and
// usually slides back into our tags half way through:
//   <｜DSML｜ calls>
//   <｜DSML｜ invoke name="sticky-edit">
//   <｜DSML｜ parameter name="id" string="true">l1a2b3c4</｜DSML｜ parameter>
//   <｜DSML｜ parameter name="find" string="true">--second 10s</find>
//   <replace>--second 8s</replace>
//   </sticky-edit>
// Measured on a self-hosted V4.1: 5 of 6 edits came out like this with tools on, none of
// 4 with tools off, and the server hands them over as plain text (sticky-edit is not a
// tool it was offered), so nothing applied and the bubble showed the markup. The rule
// "tags are not a tool call" did not stop it. Each sticky invoke is rewritten here into
// the tag it means, so it applies (or fails with a receipt) like any other op. Parser
// tolerance only: the notes still have no tool-call path. Other DSML is left alone.
const DSML = "[｜|]\\s*DSML\\s*[｜|]\\s*";
const DSML_INVOKE = new RegExp(`<\\s*${DSML}invoke\\s+name\\s*=\\s*"sticky[-_](edit|write|new)"\\s*>`, "g");
const DSML_INVOKE_END = new RegExp(`</\\s*${DSML}invoke\\s*>|</\\s*sticky[-_](?:edit|write|new)\\s*>|<\\s*${DSML}invoke\\b|</\\s*${DSML}calls\\s*>`, "g");
const DSML_FIELD = new RegExp(
  `<\\s*(?:${DSML})?parameter\\s+name\\s*=\\s*"([\\w-]+)"[^>]*>` +            // a parameter opens
  `|<(find|replace|content|body|title)\\s*>` +                                  // one of our fields opens
  `|</\\s*(?:${DSML})?parameter\\s*>|</\\s*(?:find|replace|content|body|title)\\s*>`, "g");  // either closes
const DSML_CALLS_OPEN_BEFORE = new RegExp(`<\\s*${DSML}calls\\s*>\\s*$`);
const DSML_LEFTOVER_AFTER = new RegExp(`^(?:\\s*</\\s*(?:${DSML}(?:parameter|invoke|calls)|sticky[-_](?:edit|write|new))\\s*>)+`);

function dsmlInvokeToTag(kind, inner) {
  const fields = [];
  let cur = null, loose = "", pos = 0, m;
  DSML_FIELD.lastIndex = 0;
  while ((m = DSML_FIELD.exec(inner))) {
    const text = inner.slice(pos, m.index);
    if (cur) cur.value += text; else loose += text;
    pos = DSML_FIELD.lastIndex;
    if (m[1] || m[2]) { if (cur) fields.push(cur); cur = { name: (m[1] || m[2]).toLowerCase(), value: "" }; }
    else if (cur) { fields.push(cur); cur = null; }
  }
  const rest = inner.slice(pos);
  if (cur) { cur.value += rest; fields.push(cur); } else loose += rest;
  const get = (n) => fields.find((f) => f.name === n)?.value;
  const attr = (s) => String(s || "").replace(/"/g, "'").trim();
  const id = attr(get("id"));
  const idAttr = id ? ` id="${id}"` : "";
  if (kind === "edit") {
    const finds = fields.filter((f) => f.name === "find"), reps = fields.filter((f) => f.name === "replace");
    const pairs = finds.slice(0, reps.length).map((f, i) => `<find>${f.value}</find>\n<replace>${reps[i].value}</replace>`);
    return `<sticky-edit${idAttr}>\n${pairs.join("\n")}\n</sticky-edit>`;
  }
  // A text parameter is taken as written; text loose between the tags loses the blank
  // lines around it (the invoke's own line breaks).
  const param = get("content") ?? get("body") ?? get("text");
  const body = param !== undefined ? trimBody(param) : loose.replace(/^\s*\n/, "").replace(/\n\s*$/, "");
  const text = body.trim() ? body : "";
  return kind === "new"
    ? `<sticky-new title="${attr(get("title"))}">\n${text}\n</sticky-new>`
    : `<sticky-write${idAttr}>\n${text}\n</sticky-write>`;
}

export function normalizeDsmlSticky(text) {
  const src = String(text ?? "");
  if (!/DSML/.test(src)) return src;
  let out = "", pos = 0, m;
  DSML_INVOKE.lastIndex = 0;
  while ((m = DSML_INVOKE.exec(src))) {
    let before = src.slice(pos, m.index);
    before = before.replace(DSML_CALLS_OPEN_BEFORE, "");
    DSML_INVOKE_END.lastIndex = DSML_INVOKE.lastIndex;
    const e = DSML_INVOKE_END.exec(src);
    const innerEnd = e ? e.index : src.length;
    // Stop AT the next invoke (it is the next call), past any closer.
    let after = !e ? src.length : e[0].startsWith("</") ? innerEnd + e[0].length : innerEnd;
    const lead = DSML_LEFTOVER_AFTER.exec(src.slice(after));
    if (lead) after += lead[0].length;
    const tag = dsmlInvokeToTag(m[1], src.slice(DSML_INVOKE.lastIndex, innerEnd));
    out += before + (before && !/\n\s*$/.test(before) ? "\n" : "") + tag;
    pos = after;
    DSML_INVOKE.lastIndex = after;
  }
  return pos ? out + src.slice(pos) : src;
}

// The ops a reply carries (sticky-note is display only, never an op).
export const opsOf = (segs) => segs.filter((s) => s.kind === "op" && s.tag !== "sticky-note");
export const hasStickyTags = (text) => /<sticky-(write|edit|new|note)\b/.test(String(text || ""));

// The words a reader should see for a stored reply (export, translation, library…):
// tags out, a quoted note's text kept.
export const visibleText = (text) => (hasStickyTags(text) ? outsideText(parseStickyText(text)) : String(text ?? ""));

// The same rough token count buildMessages budgets with (CJK ≈ 1/char, else 4 chars).
export function estimateTokens(s) {
  s = String(s || "");
  const cjk = (s.match(/[\u2E80-\uFFFD]/g) || []).length;
  return Math.ceil(cjk + (s.length - cjk) / 4);
}

// A model that wrapped a tag in a ``` fence anyway leaves an empty fence behind.
const EMPTY_FENCE = /```[\w-]*[ \t]*\r?\n\s*```/g;

// The words around the tags: what the bubble shows. A quoted <sticky-note> keeps its
// body as plain text (the model was showing it to the user, not editing).
export function outsideText(segs) {
  return segs.map((s) => s.kind === "text" ? s.text : (s.tag === "sticky-note" ? `\n${s.body}\n` : "\n"))
    .join("").replace(EMPTY_FENCE, "").replace(/\n{3,}/g, "\n\n").trim();
}

function countOcc(hay, needle) {
  if (!needle) return 0;
  let n = 0, i = 0;
  while ((i = hay.indexOf(needle, i)) >= 0) { n++; i += needle.length; }
  return n;
}

export function parseEdits(body) {
  const pairs = [];
  const re = /<find>([\s\S]*?)<\/find>\s*<replace>([\s\S]*?)<\/replace>/g;
  let m;
  while ((m = re.exec(body))) pairs.push({ find: m[1], replace: m[2] });
  return pairs;
}

// The ways a find may be read: exact; without the newlines models add around it;
// trimmed. Whitespace is ALL we forgive — see applyEditGroup.
const variants = (p) => [
  [p.find, p.replace],
  [p.find.replace(/^\r?\n+|\r?\n+$/g, ""), p.replace.replace(/^\r?\n+|\r?\n+$/g, "")],
  [p.find.trim(), p.replace.trim()],
];

function applyOne(content, p) {
  for (const [f, r] of variants(p)) {
    const n = countOcc(content, f);
    if (n === 1) return { ok: true, content: content.replace(f, () => r) };
    if (n > 1) return { ok: false, error: "ambiguous" };
  }
  return { ok: false, error: "not_found" };
}

// All find/replace pairs a reply aimed at ONE note, applied all-or-nothing. Sequential
// first (each find against what the previous pair left). Models often write every find
// against the ORIGINAL instead (gemma4:12b: "timeout=10", then the whole line holding
// it), so the fallback anchors every find in the original: a region nested inside a
// LATER, larger one is dropped (the larger edit restates it); partial overlap fails.
// No fuzzy matching beyond whitespace: a find the model misremembered comes with a
// replace carrying the same mistake (gemma4:26b dropped quotes), so a fuzzy hit would
// write a silent bug into the note. A clean failure lets the model redo it.
export function applyEditGroup(content, pairs) {
  if (!pairs.length) return { ok: false, error: "no_pairs" };
  let c = content, seq = true;
  for (const p of pairs) {
    const e = applyOne(c, p);
    if (!e.ok) { seq = false; break; }
    c = e.content;
  }
  if (seq) return { ok: true, content: c };
  const regions = [];
  for (const [i, p] of pairs.entries()) {
    let hit = null;
    for (const [f, r] of variants(p)) {
      const n = countOcc(content, f);
      if (n === 1) { const at = content.indexOf(f); hit = { i, start: at, end: at + f.length, replace: r }; break; }
      if (n > 1) return { ok: false, error: "ambiguous" };
    }
    if (!hit) return { ok: false, error: "not_found" };
    regions.push(hit);
  }
  const kept = regions.filter((a) => !regions.some((b) => b !== a && b.i > a.i && b.start <= a.start && b.end >= a.end));
  kept.sort((a, b) => a.start - b.start);
  for (let k = 1; k < kept.length; k++) if (kept[k].start < kept[k - 1].end) return { ok: false, error: "overlap" };
  let out = content;
  for (const r of [...kept].reverse()) out = out.slice(0, r.start) + r.replace + out.slice(r.end);
  return { ok: true, content: out };
}

// A rewrite whose body is the history placeholder (or empty) must never replace a note:
// the model copied what it saw in the history instead of writing the text.
export const PLACEHOLDER_RE = /^\s*\[[^\n]*(已写入|已寫入|没有写入|沒有寫入|written to|not written)[^\n]*\]\s*$/i;
export const isPlaceholderBody = (body) => !String(body || "").trim() || PLACEHOLDER_RE.test(body);

// The reply as it is STORED (and sent back as history): every tag kept — a history of
// real tags is what keeps models using them (P0: a receipt line instead made qwen3.8 and
// inkling narrate edits they never made) — but a rewrite's/new note's body replaced by
// `placeholder(i)`, since the full text already lives in the note's ledger.
export function compactForStorage(segs, placeholder) {
  // `k` counts the same ops opsOf() returns (a quoted <sticky-note> is not one).
  let i = 0;
  return segs.map((s) => {
    if (s.kind === "text" || s.tag === "sticky-note") return s.kind === "text" ? s.text : s.raw;
    const k = i++;
    const elide = s.tag === "sticky-write" || s.tag === "sticky-new" || s.incomplete;
    return elide ? `${s.openTag}\n${placeholder(k, s)}\n</${s.tag}>` : s.raw;
  }).join("");
}

// While a reply streams: the tags become one-line markers so the bubble never flashes
// a whole note. `label(seg)` returns the marker text for a (possibly incomplete) op.
export function streamDisplay(text, label) {
  const segs = parseStickyText(text);
  if (!segs.some((s) => s.kind === "op")) {
    // A tag only partly typed at the very end ("<stick") — hide the fragment.
    return String(text || "").replace(/<s(t(i(c(k(y(-[a-z]*)?)?)?)?)?)?$/, "");
  }
  return segs.map((s) => s.kind === "text" ? s.text
    : (s.tag === "sticky-note" ? `\n${s.body}\n` : `\n\n*${label(s)}*\n\n`)).join("");
}

// A reply with no ops that still says it changed something: the model narrated an edit
// it never made. Excludes the honest "it is read-only / I can't".
const CLAIM_RE = /(已(?!有|知|是)经?(把|将|在|为你|帮你)?.{0,30}(改|换|加|添加|删|更新|调整|替换|写入|写进|翻译|新建|创建|建好|写好|放到|放进)|改好了|更新好了|(写进|写入|写到|存进|存到|放进|放到|记到)了?便签|便签(已经?|都)?(更新|改好|写好)|已(?!有|知|是)經?(把|將|在|為你|幫你)?.{0,30}(改|換|加|添加|刪|更新|調整|替換|寫入|寫進|翻譯|新建|建立|建好|寫好|放到|放進)|(寫進|寫入|寫到|存進|存到|放進|放到|記到)了?便籤|便籤(已經?|都)?(更新|改好|寫好)|I(?:'ve| have) (?:updated|changed|added|replaced|rewritten|edited|created|written)|(?:has|have) been (?:updated|changed|added|created)|(?:put|wrote|written|saved|added|placed) (?:it |this |that |the (?:new |first |updated )?(?:draft|prompt|version) )?(?:in|into|to) the (?:sticky )?note|(?:draft|prompt|version) is (?:now )?in the (?:sticky )?note|(草稿|提示词|正文|新版|这版)((已经?|都)(写好|改好|更新好|放好|放进去|写进去)|(写好|改好|更新好|放好|放进去|写进去)了)|(放在|写在|存在)了?便签|(草稿|提示詞|正文|新版|這版)((已經?|都)(寫好|改好|更新好|放好|放進去|寫進去)|(寫好|改好|更新好|放好|放進去|寫進去)了)|(放在|寫在|存在)了?便籤)/i;
const HONEST_RE = /(只读|唯讀|只讀|read-?only|无法修改|無法修改|不能修改|不能改)/i;
// A promise or a question is not a claim: "没问题的话我就直接写进便签了" (qwen3.8, asking
// before drafting), "Once you confirm I'll put it in the note". Judged per clause, so
// "已改好，要不要再加点鸟叫？" still counts for its first clause. "已有" (existing) is not
// "已" (done): "里面没有任何已有草稿可改" (inkling-2-mini, on an empty note) is no claim.
// Colons and dashes split clauses too: "没有其他缺口：草稿写好了，放在便签里了" (inkling,
// which wrote the draft in its hidden thinking) is a claim despite the "没有" before it.
const NOT_DONE_RE = /(没有|沒有|还没|還沒|尚未|我会|我會|(写好|改好|定好|寫好)后|如果|的话|要是|若是|假如|之后|以后|等你|确认后|就会|会把|会帮|我就|就把|就直接|就按|将会|打算|准备|可以把|可以帮|要不要|吗|？|\?|\bif\b|\bwill\b|'ll\b|\bwould\b|\bcan\b|\bonce\b|\bshall\b)/i;
export function claimsChange(outside) {
  const s = String(outside || "");
  if (HONEST_RE.test(s)) return false;
  return s.split(/[。！？!?\n，,；;：:]+|——/).some((c) => CLAIM_RE.test(c) && !NOT_DONE_RE.test(c));
}

// ── Line diff (Myers, O((N+M)·D)) ─────────────────────────────────────────────────
// Returns [{ t: " " | "-" | "+", line }]. Common prefix/suffix are peeled first; a diff
// whose edit distance exceeds `maxD` degrades to "all removed, all added" rather than
// spending seconds on two unrelated texts.
export function lineDiff(a, b, maxD = 2000) {
  const A = String(a ?? "").split("\n"), B = String(b ?? "").split("\n");
  let pre = 0;
  while (pre < A.length && pre < B.length && A[pre] === B[pre]) pre++;
  let suf = 0;
  while (suf < A.length - pre && suf < B.length - pre && A[A.length - 1 - suf] === B[B.length - 1 - suf]) suf++;
  const a2 = A.slice(pre, A.length - suf), b2 = B.slice(pre, B.length - suf);
  const head = A.slice(0, pre).map((line) => ({ t: " ", line }));
  const tail = A.slice(A.length - suf).map((line) => ({ t: " ", line }));
  const mid = myers(a2, b2, maxD) || [...a2.map((line) => ({ t: "-", line })), ...b2.map((line) => ({ t: "+", line }))];
  return [...head, ...mid, ...tail];
}

function myers(a, b, maxD) {
  const n = a.length, m = b.length, max = n + m;
  if (!n) return b.map((line) => ({ t: "+", line }));
  if (!m) return a.map((line) => ({ t: "-", line }));
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  // trace[d] = the slice of v covering k ∈ [-d-1, d+1] as it stood when round d began —
  // all backtracking ever reads, and O(D²) memory instead of O(D·(N+M)).
  const trace = [];
  for (let d = 0; d <= Math.min(max, maxD); d++) {
    trace.push(v.slice(off - d - 1, off + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = (k === -d || (k !== d && v[off + k - 1] < v[off + k + 1])) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[off + k] = x;
      if (x >= n && y >= m) return backtrack(trace, a, b, d);
    }
  }
  return null;
}

function backtrack(trace, a, b, dEnd) {
  const out = [];
  let x = a.length, y = b.length;
  for (let d = dEnd; d > 0; d--) {
    const v = trace[d];
    const at = (k) => v[k + d + 1];
    const k = x - y;
    const prevK = (k === -d || (k !== d && at(k - 1) < at(k + 1))) ? k + 1 : k - 1;
    const px = at(prevK), py = px - prevK;
    while (x > px && y > py) { out.push({ t: " ", line: a[x - 1] }); x--; y--; }
    if (x === px) { out.push({ t: "+", line: b[y - 1] }); y--; }
    else { out.push({ t: "-", line: a[x - 1] }); x--; }
  }
  while (x > 0 && y > 0) { out.push({ t: " ", line: a[x - 1] }); x--; y--; }
  return out.reverse();
}

export function diffStats(a, b) {
  let added = 0, removed = 0;
  for (const d of lineDiff(a, b)) { if (d.t === "+") added++; else if (d.t === "-") removed++; }
  return { added, removed };
}
