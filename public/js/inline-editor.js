// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Xiuwen Zheng

// "Double-click the text, edit it in place" — one editor, shared by chat bubbles and
// sticky notes so the two can never drift apart in how they feel.
//
// Four ways out, one per intention:
//   Enter          mode "send": save (a chat bubble may also re-ask — that is the
//                  caller's business; see onCommit). An unchanged Enter just closes.
//   Ctrl/Cmd+Enter mode "save": save the wording and stop there.
//   Escape         mode "cancel": throw the edit away, leave the text as it was.
//   click outside  mode "save". Clicking elsewhere is not a decision to discard what
//                  you typed — it is the least destructive reading.
// Shift+Enter is a newline. The text is trimmed; empty or unchanged is not an edit.
//
// openInlineEditor(textEl, opts) swaps `textEl` for a textarea and returns
// { input, finish(mode) } — `finish` lets a caller close the editor itself (e.g. save
// it before something else writes the same document). Options:
//   original     the text to edit
//   className    the textarea's class (default "editMessageInput")
//   width        fixed pixel width (bubbles keep the text's width)
//   autosize     grow with the content up to half the viewport (default true)
//   onCommit(newText, mode)   called once, only when the text changed and was kept;
//                             the caller re-renders (the textarea is still in place)
//   onClose(mode, changed)    called once after every exit
export function openInlineEditor(textEl, opts = {}) {
  const original = opts.original ?? "";
  const input = document.createElement("textarea");
  input.className = opts.className || "editMessageInput";
  if (opts.width) input.style.width = opts.width + "px";
  input.value = original;
  input.rows = Math.max(2, original.split("\n").length);
  textEl.replaceWith(input);
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
  // Grow the box to show the whole text (wrapped lines included), capped at half the
  // viewport so long texts scroll within the textarea instead of taking over the screen.
  if (opts.autosize !== false) {
    const autosizeInput = () => {
      input.style.height = "auto";
      input.style.height = Math.min(input.scrollHeight + 2, Math.round(window.innerHeight * 0.5)) + "px";
    };
    autosizeInput();
    input.addEventListener("input", autosizeInput);
  }
  // Removing the textarea fires `blur`, whose handler calls finish again — and the
  // second call would try to replace a node that is no longer in the document (which
  // throws, and swallowed what came after). One shot per editor.
  let closed = false;
  let result;
  function finish(mode) {            // "send" | "save" | "cancel"
    if (closed) return result;
    closed = true;
    const next = input.value.trim();
    const changed = !!next && next !== original;
    if (mode !== "cancel" && changed) result = opts.onCommit?.(next, mode);
    else if (input.isConnected) input.replaceWith(textEl);
    opts.onClose?.(mode, mode !== "cancel" && changed);
    return result;
  }
  input.addEventListener("keydown", (e) => {
    // Shift+Enter stays a newline. Cmd is Ctrl's twin here, as it is everywhere else
    // in this app (see the library's Cmd/Ctrl+Enter import).
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      finish(e.ctrlKey || e.metaKey ? "save" : "send");
    }
    if (e.key === "Escape") { e.stopPropagation(); finish("cancel"); }
  });
  input.addEventListener("blur", () => finish("save"));
  return { input, finish };
}
