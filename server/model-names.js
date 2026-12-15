// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Xiuwen Zheng

// One family owns its own naming rule — see the header of server/eros-h3.js for why.
const { EROS_H3_RE, erosH3, erosH3FromId, erosH3Label } = require("./eros-h3");

// SulphurAI numbers its uncensored finetunes by its OWN generation, not by the base
// model's: Sulphur 2 is an LTX-2.3 finetune, Sulphur 3 is a MiniMax H3 one. So the family
// word says nothing about the architecture, and the LTX rules' bare /sulphur/ claims a
// Sulphur-3 checkpoint — giving it the "ltx2-sulphur" id, the "LTX-2 Sulphur" label,
// LTX's 1920x1088 envelope and, in comfy.js, the LTX AV builder. All of it silently: an
// LTX graph validates with any checkpoint in the folder, because the enum check only asks
// whether the filename is in that directory, not what architecture it holds (the same way
// Sulphur 2 itself was first mis-detected). So this rule runs BEFORE every LTX rule, and
// LTX_MODEL_RE excludes it explicitly rather than relying on rule order alone.
//
// Both spellings the line is published under:
//   s3 / s3_raw / s3_ref2va / s3_raw_int8 / s3_w4a8        SulphurAI/Sulphur-3 itself
//   sulphur3-int8-convrot / Sulphur-3_Ref2VA-…             third-party quantisations
// The bare "s3" branch needs a separator or the end after it — that is what keeps it from
// firing inside an unrelated word, and it matched 0 of the 121 model files on the live box.
const SULPHUR3_RE = /sulphur[-_. ]?3|(?:^|[_-])s3(?=[_.-]|$)/i;

// MODEL IDENTITY. One canonical, stable, lowercase id per model — the key the gallery
// records, the `-m/--model` flag accepts, and the picker labels itself from.
//
// Why this module exists at all: everything used to be keyed by the FILENAME of a
// quantisation group's representative, and that representative is chosen by PREC_AUTO_ORDER
// from whatever is installed. Download one more build and the representative moves
// (z_image_turbo_nvfp4 → z_image_turbo_fp8), taking the key with it — a saved dropdown
// choice stops matching and silently falls back to the first option, and gallery rows
// written before and after the download no longer group together. A model's identity must
// not depend on which of its builds happen to be on this disk.
//
// The naming convention:
//   IN   family + version, parameter count, and the WEIGHT-level role (t2v / i2v / edit /
//        turbo / dev / kontext) — anything that means "a different file".
//   OUT  quantisation (fp8 / mxfp8 / nvfp4 / int8 / bf16 / fp16), "pruned", packaging noise
//        (_scaled, _e4m3fn, _convrot, _KJ), the extension. Precision travels as its own
//        field; it is a property of the build, not of the model.
//   ":"  separates a MODE — same weights, different graph (bernini:insert, scail2-14b:animate).
//        "-" separates things that are different weights. So the model behind any id is
//        `id.split(":")[0]`, which is what the gallery groups by.
//
// Parameter counts follow what upstream PUBLISHES, not bytes on disk: Wan 2.2 14B is 14B
// even though its two-expert pair is ~28B on disk, and a "pruned" H3 is the same model at
// the same size (pruning swaps modulation weights for a lookup table). A count that
// upstream does not publish is NOT invented — it appears only when it distinguishes
// (phantom-14b vs phantom-1.3b) or is already part of the published name (ltx2.3-22b).
//
// THE ID IS PRIMARY AND THE LABEL IS DERIVED FROM IT — never the reverse. Labels are
// display strings that get reworded; if ids were derived from them, a copy edit would
// silently re-partition the gallery.

// ── Quantisation variants ────────────────────────────────────────────────────
// The same weights ship as sibling files differing ONLY by a quantisation token
// (wan2.2_bernini_r_high_noise_{fp8_scaled,mxfp8}.safetensors). Strip the token and
// two files that are the same model collapse to one "base"; the ⚙ precision
// preference then picks which sibling to actually load.
//
// Tokens are matched longest-first so fp8_e4m3fn_scaled doesn't degrade to "fp8"
// and leave "_e4m3fn_scaled" glued to the base. NOTE the HF filename
// wan2.1_14B_SCAIL_2_nvfp4_mxpf8_mix has "mxPF8" — a typo upstream, not mxfp8; it's
// an nvfp4 file and must not be matched by the mxfp8 rule.
//
// This list is RECOGNITION, not the ⚙ menu (which is the <option> set in index.html).
// int8 stays here despite not being offerable: an installed int8 build must still be
// recognised as a variant so it collapses into its model's single dropdown entry
// instead of showing up as a separate model.
// fp8mixed (Sulphur's naming) sits BEFORE the bare fp8 alternative — alternation takes
// the first match, so "fp8|fp8mixed" would match "fp8" and then fail the [_.-]|$
// lookahead on the trailing "mixed", leaving the file unclassified.
// "comfy[-_]int8[-_]convrot" covers the LTX-2.5 spelling (hyphens, plus a "comfy-"
// packaging prefix: ltx-2.5-…-comfy-int8-convrot). Without it only the bare "int8"
// would match, leaving "-comfy…-convrot" glued to the base — so the int8 build would
// not collapse with its nvfp4/bf16 siblings and would show as a second model.
// w4a8 (4-bit weights, 8-bit activations) is the aggressive end of the ladder and the one
// the community quantisers now reach for: TenStrip ships "…_beta5_w4a8_14gb_optimized"
// beside the int8 build, and both beta_6 community quants are w4a8 too. Listed here so
// those collapse into their beta's ONE picker row instead of standing up a second,
// identically labelled one — the split this comment block warns about, one token later.
const PRECISION_TOKENS = "fp8_e4m3fn_scaled|fp8_e4m3fn_fast|fp8_e4m3fn|fp8_e5m2|fp8_scaled|fp8mixed|fp8_mixed|fp8|mxfp8|nvfp4_mxpf8_mix|nvfp4|comfy[-_]int8[-_]convrot|int8[-_]convrot|int8[-_]?hq|int8|w4a8[-_]convrot|w4a8|fp16|bf16|pruned";
// "pruned" is an OPTIONAL PREFIX on the quantisation token — and, when it stands alone,
// a token in its own right. MiniMax H3 ships the same tier both ways
// (…_pruned_int8_convrot, …_pruned_fp8_scaled, community …_pruned_nvfp4): pruning only
// replaces the modulation weights (~40% of the parameters) with an equivalent lookup
// table, so it is the same model at the same precision. Treating it as a prefix is what
// makes every H3 variant collapse to one base.
// The standalone spelling is 10Eros's: beta_6 ships "…_beta6_bf16" (61.7 GiB),
// "…_beta6_pruned" (37.5 GiB) and "…_beta6_int8" (20.2 GiB), where the middle one is the
// pruned BF16 build with no tier word at all. Left out of the token list it keeps
// "pruned" in its precision base and stands up a SECOND row carrying the same id and the
// same label as the bf16 one — two picker rows nothing can tell apart, which is the whole
// failure this collapsing exists to prevent. It is last in the alternation so the
// prefixed forms still match their real tier first.
// "int8HQ" is beta_7's spelling, glued on with no separator. The token list is matched
// with a `(?=[_.-]|$)` lookahead — that lookahead is what stops "int8" matching inside an
// unrelated word — so a bare "int8" alternative sees the "H" and fails, the file carries
// no recognised tier, and it lands on its own base beside its sibling. Spelled out here
// rather than loosening the lookahead for everyone.
const PRECISION_RE = new RegExp(`(?:^|[_-])(?:pruned_)?(${PRECISION_TOKENS})(?=[_.-]|$)`, "i");
// A 10Eros H3 UNET with NO precision word at all is the vendor's pruned 16-bit build. Not
// a guess: every file in the line that omits the word is the same 37.46 GiB
// (…_TURBO-hybrid_beta5, …_hybrid_beta5, …_8stepTURBO_beta7 — byte-for-byte the size of
// beta_6's explicit "…_beta6_pruned"), while the quantised ones always say so. Without
// this the beta_7 pair cannot both be reached: the bare 37 GiB file would carry no tier,
// so "auto" would take the int8HQ sibling and NO ⚙ precision setting could ask for the
// other one — a downloaded weight with no way to select it.
// The set is TenStrip's 10Eros H3 line and only it, which is not a question this module
// answers any more: that family renames itself often enough to have its own rule, in
// server/eros-h3.js, and EROS_H3_RE is the sentinel it publishes.
// Sulphur 3 is the second such line, for the same reason and with the same sizes: its
// tier-less files (s3, s3_raw, s3_ref2va) are 37.46 GiB each — byte-for-byte the pruned
// bf16 build — while every quantisation says so in the name (s3_raw_int8, s3_w4a8,
// sulphur3-int8-convrot).
const PRECISION_RE_G = new RegExp(`(?:^|[_-])(?:pruned_)?(?:${PRECISION_TOKENS})(?=[_.-]|$)`, "ig");

function precisionOf(name) {
  const m = PRECISION_RE.exec(name || "");
  if (!m) return EROS_H3_RE.test(name || "") || SULPHUR3_RE.test(name || "") ? "bf16" : null;
  const tok = m[1].toLowerCase();
  if (tok.startsWith("nvfp4")) return "nvfp4";
  if (tok === "mxfp8") return "mxfp8";
  if (tok.startsWith("fp8")) return "fp8";
  if (tok.includes("int8")) return "int8"; // includes, not startsWith — "pruned_int8_convrot"
  if (tok.startsWith("w4a8")) return "w4a8"; // before the 16-bit tail, which is the fallthrough
  // A bare "pruned" names no tier because it IS the 16-bit build (10Eros beta_6: 37.5 GiB
  // pruned beside 61.7 GiB bf16 — the same weights with the modulation table swapped in).
  // Reported as bf16 so it collapses onto its sibling instead of inventing a tier the ⚙
  // menu does not offer.
  if (tok === "pruned") return "bf16";
  // bf16 and fp16 are SEPARATE tiers even though both are unquantised 16-bit. They were
  // folded together while the distinction looked cosmetic, and that made "@bf16" an
  // invalid token for a file literally named …_bf16.safetensors — the one spelling that
  // is nearly universal on ComfyUI (fp16 is the rare one). They are also not
  // interchangeable at load time: a file only exists under one of the two names.
  if (tok === "bf16") return "bf16";
  return "fp16";
}

// Filename minus its quantisation token + extension — the identity a set of
// precision variants share.
function precisionBase(name) {
  return String(name || "")
    .replace(/\.(safetensors|ckpt|gguf|pth|sft|bin)$/i, "")
    .replace(PRECISION_RE_G, "")
    .replace(/[_-]{2,}/g, "_")
    .replace(/^[_-]+|[_-]+$/g, "")
    .toLowerCase();
}

// Swap `name` for its sibling at the preferred precision. PER-FILE best effort: a
// tier the sibling doesn't ship in keeps the name unchanged rather than failing —
// which is what lets a half-quantised MoE pair (mxfp8 high + fp8 low) load instead
// of 404 while only one twin has been re-quantised.
function pickPrecision(all, name, pref) {
  if (!name || !pref || pref === "auto") return name;
  if (precisionOf(name) === pref) return name;
  const base = precisionBase(name);
  return (all || []).find((n) => precisionBase(n) === base && precisionOf(n) === pref) || name;
}

// Which build to load when a model ships several and the user expressed NO ⚙
// preference. fp8 stays first so every model that has an fp8 build behaves exactly as
// it did before this order existed; the rest only decides the cases that previously
// had no rule at all and fell through to whatever disk order happened to be — which
// is how a model shipping int8 + bf16 ended up defaulting to the unquantised 21 GB
// file. Quantised beats unquantised, and nvfp4 sits last of the quantised tiers
// because the most aggressive one should be asked for, not handed out by default.
// bf16 sits ahead of fp16: when a model ships both unquantised builds, bf16 is the one
// upstream trains and publishes in, and fp16 is usually a converted afterthought.
// w4a8 sits LAST: it is the lossiest tier on the ladder and nobody has measured what it
// costs these weights, so "auto" must never reach for it while another build is on disk.
// bestTier still falls back to it when it is the only thing installed.
const PREC_AUTO_ORDER = ["fp8", "mxfp8", "int8", "nvfp4", "bf16", "fp16", "w4a8"];
function bestTier(list, nameOf = (x) => x) {
  const arr = list || [];
  for (const tier of PREC_AUTO_ORDER) {
    const hit = arr.find((x) => precisionOf(nameOf(x)) === tier);
    if (hit) return hit;
  }
  return arr[0] || null;   // nothing carries a recognisable token — keep disk order
}

// ── The id table ─────────────────────────────────────────────────────────────

// Sentinels are dropdown values that name no file on disk — a merged two-expert entry,
// or one graph MODE of a shared set of weights. They are already stable strings, so they
// are mapped rather than renamed: comfy.js dispatches on these exact literals (and has
// been bitten before by one sentinel's substring matching another's), so they must not
// move. Historically they were also spelled three different ways (wan2.2_14B, ltx-msr,
// bernini) — the id is where that becomes consistent.
const SENTINEL_IDS = {
  "wan2.2_14B": "wan2.2-14b",
  bernini: "bernini:i2v",
  bernini_insert: "bernini:insert",
  bernini_image_edit: "bernini:edit",
  bernini_subject_image: "bernini:subject",
  bernini_text_image: "bernini:t2i",
  panorama_360_text: "panorama-360",
  wan_animate_replace: "wan-animate-14b:replace",
  scail2_animate: "scail2-14b:animate",
  "ltx-msr": "ltx2.3-22b:msr",
  "ltx-union": "ltx2.3-22b:union",
  "ltx25-union": "ltx2.5-22b:union",
  "ltx25-ingredients": "ltx2.5-22b:ingredients",
  "ltx25-upscale": "ltx2.5-22b:upscale",
  "ltx25-outpaint": "ltx2.5-22b:outpaint",
  "ltx25-inpaint": "ltx2.5-22b:inpaint",
  "ltx-foley": "ltx2.3-22b:foley",
  "ltx-ia2v": "ltx2.3-22b:ia2v",
  "ltx25-track": "ltx2.5-22b:track",
  infinitetalk: "infinitetalk:dub",
  infinitetalk_speak: "infinitetalk:speak",
  longcat_avatar: "longcat-avatar-1.5:speak",
  "video-enhance": "video-enhance",
  "image-upscale": "image-upscale",
  triposplat: "triposplat",
  "moge-mesh": "moge2:mesh",
  "moge-panorama": "moge2:panorama",
  // Krea-2's style-reference route is the SAME turbo weights plus the ostris
  // style-reference LoRA and a different graph (TextEncodeQwenImageEditPlus +
  // SamplerCustomAdvanced), so it is a MODE — ":" — not a separate model.
  krea2_style_ref: "krea2-turbo:style-ref",
  // The Qwen-Image control / decomposition routes: the same base weights driven through a
  // different control mechanism, so each is a MODE of qwen-image — except Fun Union, which
  // only runs on the 2512 base, and Relight, which is a LoRA on the 2509 edit weights.
  "qwen-control": "qwen-image:control",
  "qwen-control-patch": "qwen-image:control-patch",
  "qwen-control-lora": "qwen-image:control-lora",
  "qwen-control-2512": "qwen-image-2512:control",
  "qwen-inpaint": "qwen-image:inpaint",
  "qwen-layered": "qwen-image:layered",
  "qwen-relight": "qwen-image-edit:relight",
  "qwen-angles": "qwen-image-edit:angles",
};

// Filename → id, matched against the PRECISION-STRIPPED base. Stripping first is what
// makes the id independent of which builds are installed. Ordered: a more specific
// pattern must precede the family it belongs to (kontext before flux, hunyuan3d before
// the hunyuan video rule, phantom-14b before phantom).
//
// These must cover the RESOLVED filenames too, not just what the dropdown lists — the
// gallery records what actually ran, and a sentinel has become a real filename by then.
const FILE_ID_RULES = [
  // FLUX 3 Image Klein: the distilled checkpoint and "-base-" are DIFFERENT WEIGHTS (a flow
  // map at 16 steps vs the undistilled model at 50), so two ids — base first, since the
  // plain rule matches it too. No parameter count: BFL's name for it carries none.
  [/flux.?3.*klein.*base/, "flux3-klein-base"],
  [/flux.?3.*klein/, "flux3-klein"],
  [/flux.*kontext/, "flux1-kontext"],
  [/flux1?.?dev/, "flux1-dev"],
  [/pony/, "pony-v6-xl"],
  [/hidream.?i1/, "hidream-i1"],
  [/hidream.?o1/, "hidream-o1"],
  // SenseNova U1.6 — SenseTime's unified model. The version is part of the id: U1.5 is a
  // different set of weights (the same nodes run it), and its LoRAs do not fit U1.6.
  [/sense.?nova.?u1.?6/, "sensenova-u1.6"],
  // Ideogram 4.6 Dev — the open build of Ideogram 4.6 ("dev", Ideogram's own word for it;
  // the hosted 4.6 is a different service). The version is part of the id: Ideogram 4 (v4)
  // is a different open model with its own recipe (20 steps with CFG).
  [/ideogram.?4.?6/, "ideogram-4.6-dev"],
  [/hidream.?e1/, "hidream-e1.1"],
  [/z.?image.?turbo/, "zimage-turbo"],
  // Krea-2 ships two open checkpoints of the same 12B DiT: `raw` (the pretrained
  // base, for finetuning / LoRA training) and `turbo` (8-step distilled). Different
  // weights, so different ids — and `raw` must be tested first or the bare /krea2/
  // rule below would claim it for the turbo id.
  [/krea2.*raw/, "krea2-raw"],
  [/krea2/, "krea2-turbo"],
  [/boogu.*edit/, "boogu-edit"],
  [/boogu.*base/, "boogu-base"],
  [/boogu.*turbo/, "boogu-turbo"],
  [/qwen.?image.?edit.*2511|qwen.*2511.*edit/, "qwen-image-edit-2511"],
  [/qwen.?image.?edit/, "qwen-image-edit"],
  [/qwen.?image.*2512|qwen.*2512/, "qwen-image-2512"],
  // 2.1 is a separate architecture, not a build of the original — it must never fold into
  // the "qwen-image" id, or the precision menu would present it as that model's bf16
  // variant. Ahead of the bare /qwen.?image/ rule, which would otherwise claim it.
  // The 8-step distilled build is DIFFERENT WEIGHTS, not a quantisation of the base one —
  // without its own rule it folds into "qwen-image-2.1" and the menu presents it as that
  // model's bf16/int8 variant (the same mistake boogu-base/boogu-turbo avoid by having two
  // ids). Ahead of the plain 2.1 rule, which matches it too.
  [/qwen.?image.?2[._-]?1(?![0-9]).*turbo|turbo.*qwen.?image.?2[._-]?1(?![0-9])/, "qwen-image-2.1-turbo"],
  [/qwen.?image.?2[._-]?1(?![0-9])/, "qwen-image-2.1"],
  [/qwen.?image/, "qwen-image"],
  [/omnigen/, "omnigen2"],
  [/pix2pix|instruct.?pix/, "instruct-pix2pix"],
  // Sulphur 3 BEFORE the Sulphur rule below, which matches its filenames too — see
  // SULPHUR3_RE for why one family word covers two architectures. One rule, three ids,
  // because these are three different weight FILES rather than three quantisations of
  // one: `s3_raw` is the same merge WITHOUT the RL LoRA and is the only variant with an
  // official int8, so folding it into `s3`'s id would make the ⚙ precision menu offer
  // "int8" on the recommended weight and silently load the other one — the mistake
  // krea2-raw/krea2-turbo and boogu-base/boogu-turbo have their own ids to avoid. The
  // task segment follows the stock H3 ids; ref2va wins over "raw" because the task is
  // what decides the builder's inputs. Named "minimax-h3-…" so the H3 prefix rules
  // (1376x768 in MAX_SIZE, the h3-prompt-writing skill) pick it up without an edit:
  // the finetune changes no tensor shape, so H3's envelope is its envelope.
  [SULPHUR3_RE, (b) => `minimax-h3-sulphur3${/ref2va/.test(b) ? "-r2v" : /(?:^|[_-])raw/.test(b) ? "-raw" : "-t2v"}`],
  [/sulphur/, "ltx2-sulphur"],
  [/ltx.?2[._]?5/, "ltx2.5-22b"],
  [/ltx/, "ltx2.3-22b"],
  // Music 3 BEFORE the H3 rules. They do not collide today (/minimax.?h3/ cannot match
  // "minimax_music3" — the ".?" would have to swallow "_mu"), but the two are one
  // vendor prefix apart and a looser H3 pattern later would silently claim the song
  // model. The DiT is the only file that reaches an id: its text encoder and audio VAE
  // are companions resolved off disk, never dropdown entries.
  [/minimax.?music.?3/, "minimax-music3"],
  // ACE Music v1 Flash. The generic fallback already yields this id for Comfy-Org's
  // "ace_music_v1_flash_int8_convrot"; the rule pins it for the other spellings the
  // upstream repo and its quantisers use ("ACE-Music-V1-Flash", "acemusic_v1_flash").
  [/ace.?music.?v?1.?flash/, "ace-music-v1-flash"],
  // MiniMax-H3-Image BEFORE every H3 video rule: "minimax_h3_image_pruned_int8_convrot"
  // matches the bare /minimax.?h3/ below and would take the "minimax-h3-t2v" id — the same
  // id and the same precision as the stock fl2va int8 weight, so the two would fold into
  // one picker row and the precision menu could hand the video graph an image DiT.
  // The h3-prompt-writing skill lists this id under excludeModels: its "minimax-h3"
  // prefix would otherwise inject the VIDEO prompt guide for an image model.
  [/minimax.?h3.?image/, "minimax-h3-image"],
  // Ref-Delta BEFORE the task-word rules: these builds carry the ref2va capability as a
  // rank-1024 SVD of the reference delta baked onto the fl2va base, so the filename says
  // "refdelta" / "Ref-Delta" and never "ref2va" — left to the rules below they take the
  // t2v id and /imagine -m plus /skill both treat a reference model as text-only.
  //
  // NO TASK SEGMENT, deliberately. The "-t2v" / "-r2v" in the stock ids marks a real
  // restriction: MiniMax ships fl2va and ref2va as two mutually exclusive partitions and
  // you load one of them. A fused build has no such choice — it runs text-, image-,
  // first/last-frame- and reference-to-video from one file — so tagging it "-r2v" names
  // a third of what it does and reads as "the r2v variant of". The absence of the segment
  // IS the statement. `/skill` picks their guide off the build suffix after the colon,
  // never off a task word.
  [/minimax.?h3(?=.*ref[-_]?delta)(?=.*turbo)/, "minimax-h3:fused-turbo"],
  [/minimax.?h3(?=.*ref[-_]?delta)/, "minimax-h3:refdelta"],
  [/minimax.?h3.*ref2va/, "minimax-h3-r2v"],
  [/minimax.?h3/, "minimax-h3-t2v"],
  // 10Eros-Max — TenStrip's community graft onto H3 (donor character from LTX 2.3 /
  // Wan 2.2 / Krea 2 grafted into H3's attention layers). Same architecture and the same
  // builder, so it is NOT a precision variant of the stock weight and gets ids of its
  // own. TURBO is step-distilled into the checkpoint, which changes the sampling recipe
  // (6 steps vs 20) — that is a different model to run, hence a separate id.
  // Hybrid FIRST: its filename contains "turbo" but neither task word, so the ref2va /
  // fl2va rules below cannot see it and it would fall through to the t2v id. Like the
  // Ref-Delta builds above it carries no task segment — it fuses both partitions and runs
  // every mode, so there is no task to name.
  //
  // The beta number IS part of the identity. TenStrip rebuilds the merge between betas
  // (beta_5 "is built with a different normalization technique… 7 different concept-
  // grouped grafts") and ships each one under its own filename, so two betas side by side
  // are two different models — a single fixed id put beta_4 and beta_5 on one id with one
  // label: two indistinguishable picker rows, an `-m` that matched both and refused, and
  // one gallery group for both. Derived from the filename so the next beta needs no edit.
  // TURBO vs non-TURBO also splits: beta_5 ships both, and they sample differently.
  // ONE rule for the whole line, because the vendor's spelling keeps moving while the
  // identity does not. "TURBO-hybrid_beta5" became "8stepTURBO_beta6" became
  // "FastH3_VSAgates_UNSTABLE_beta6-int8_HQ", and all three run every mode; only beta_2
  // is genuinely partitioned, and it says so ("…_ref2va_beta2", "…_fl2va_beta2"). So the
  // task segment is used ONLY when the filename names a partition, and the build suffix
  // after the colon states CAPABILITY rather than whatever the file is called this month.
  // A build with no task word is all-mode → ":hybrid", which is also the token /skill's
  // manifest modeRules and the H3 model note match on.
  // 10Eros-Max — TenStrip's community graft onto H3 (donor character from LTX 2.3 /
  // Wan 2.2 / Krea 2 grafted into H3's attention layers). Same architecture and the same
  // builder, so it is NOT a precision variant of the stock weight and gets ids of its
  // own; TURBO is step-distilled into the checkpoint, which changes the sampling recipe,
  // so that splits too. All of it — the generation, the partition, the build, the re-cuts
  // — is read by the family's own rule, because its filenames move faster than its
  // weights and four sentinels have already been broken by that. One rule, one file.
  [EROS_H3_RE, (b) => erosH3(b).id],
  [/phantom.*14b/, "phantom-14b"],
  [/phantom/, "phantom-1.3b"],
  [/hunyuan[._-]?3d/, "hunyuan3d-2.1"],
  [/hunyuan/, "hunyuanvideo"],
  [/pixal[._-]?3d.*multi.?view/, "pixal3d:multiview"],
  [/pixal[._-]?3d/, "pixal3d"],
  [/trellis[._-]?2/, "trellis2"],
  [/dancer/, "wan-dancer-14b"],
  [/fun.?vace/, "wan2.2-funvace-14b"],
  [/ti2v.*5b/, "wan2.2-5b-ti2v"],
  // Bernini publishes no parameter count, so none is invented — it is the only model in
  // its family. Its MODE comes from the sentinel; the bare weights default to i2v.
  [/bernini/, "bernini:i2v"],
  [/animate/, "wan-animate-14b:move"],
  [/scail/, "scail2-14b:replace"],
  // The two-expert 14B pair, whose files carry the role the merged sentinel hides.
  [/wan2.2.*i2v.*14b|wan2.2.*14b.*i2v/, "wan2.2-14b-i2v"],
  [/wan2.2.*t2v.*14b|wan2.2.*14b.*t2v/, "wan2.2-14b-t2v"],
];

// Display label per id. Derived FROM the id, so rewording one never moves any data.
// An id with no entry falls back to the id itself, which is already readable.
const ID_LABELS = {
  "wan2.2-14b": "Wan 2.2 14B",
  "wan2.2-14b-t2v": "Wan 2.2 14B (t2v)",
  "wan2.2-14b-i2v": "Wan 2.2 14B (i2v)",
  "wan2.2-5b-ti2v": "Wan 2.2 TI2V 5B",
  "wan2.2-funvace-14b": "Wan 2.2 Fun-VACE 14B",
  "wan-dancer-14b": "Wan Dancer 14B (music → dance)",
  "wan-animate-14b:move": "Wan Animate 14B (move)",
  "wan-animate-14b:replace": "Wan Animate 14B (replace)",
  "scail2-14b:animate": "SCAIL-2 14B (animate)",
  "scail2-14b:replace": "SCAIL-2 14B (replace)",
  "bernini:i2v": "Bernini (i2v / video edit)",
  "bernini:insert": "Bernini (insert image)",
  "bernini:edit": "Bernini (image edit / relight)",
  "bernini:subject": "Bernini (subject → image)",
  "bernini:t2i": "Bernini (text → image)",
  "phantom-14b": "Phantom-Wan 14B",
  "phantom-1.3b": "Phantom-Wan 1.3B",
  "minimax-music3": "MiniMax Music 3 (text → song)",
  "ace-music-v1-flash": "ACE Music v1 Flash (text → song)",
  "minimax-h3-image": "MiniMax H3 Image",
  "minimax-h3-t2v": "MiniMax H3 (t2v / i2v)",
  "minimax-h3-r2v": "MiniMax H3 (r2v)",
  "minimax-h3:refdelta": "MiniMax H3 Ref-Delta Fused (all modes)",
  "minimax-h3:fused-turbo": "MiniMax H3 Fused Turbo (all modes)",
  // Spelled "Sulphur 3", never bare "Sulphur": the LTX-2 label below is the other one.
  "minimax-h3-sulphur3-t2v": "MiniMax H3 Sulphur 3 (t2v / i2v)",
  "minimax-h3-sulphur3-r2v": "MiniMax H3 Sulphur 3 (r2v)",
  "minimax-h3-sulphur3-raw": "MiniMax H3 Sulphur 3 raw (t2v / i2v)",
  "10eros-max-h3-t2v": "10Eros-Max H3 (t2v / i2v)",
  "10eros-max-h3-r2v": "10Eros-Max H3 (r2v)",
  "10eros-max-h3-t2v:turbo": "10Eros-Max H3 TURBO (t2v / i2v)",
  "10eros-max-h3-r2v:turbo": "10Eros-Max H3 TURBO (r2v)",
  "ltx2.3-22b": "LTX-2.3 22B",
  "ltx2.5-22b": "LTX-2.5 22B",
  "ltx2.5-22b:union": "LTX-2.5 22B Union",
  "ltx2.5-22b:ingredients": "LTX-2.5 22B Ingredients",
  "ltx2.5-22b:upscale": "LTX-2.5 22B Pixel Upscale ×2",
  "ltx2.5-22b:outpaint": "LTX-2.5 22B Outpaint",
  "ltx2.5-22b:inpaint": "LTX-2.5 22B Inpaint",
  "ltx2.3-22b:foley": "LTX-2.3 22B Foley (video → sound)",
  "ltx2.3-22b:ia2v": "LTX-2.3 22B (photo speaks)",
  "ltx2.5-22b:track": "LTX-2.5 22B Motion Track",
  "ltx2.3-22b:msr": "LTX-2.3 22B MSR",
  "ltx2.3-22b:union": "LTX-2.3 22B Union",
  // Architecture first, then the finetune's own generation — the shape "MiniMax H3
  // Sulphur 3" uses, so the picker cannot read as one model with a version suffix.
  "ltx2-sulphur": "LTX-2.3 Sulphur 2",
  hunyuanvideo: "HunyuanVideo",
  "hunyuan3d-2.1": "Hunyuan3D 2.1",
  pixal3d: "Pixal3D",
  "pixal3d:multiview": "Pixal3D (multi-view)",
  trellis2: "TRELLIS.2",
  "infinitetalk:dub": "InfiniteTalk (dub / lip-sync)",
  "infinitetalk:speak": "InfiniteTalk (photo speaks)",
  "longcat-avatar-1.5:speak": "LongCat-Video-Avatar 1.5 (photo speaks)",
  "flux1-dev": "Flux.1 dev",
  "flux1-kontext": "Flux.1 Kontext",
  "flux3-klein": "FLUX 3 Klein",
  "flux3-klein-base": "FLUX 3 Klein Base",
  "pony-v6-xl": "Pony Diffusion V6 XL",
  "hidream-i1": "HiDream-I1",
  "hidream-o1": "HiDream-O1",
  "sensenova-u1.6": "SenseNova U1.6",
  "ideogram-4.6-dev": "Ideogram 4.6 Dev",
  "hidream-e1.1": "HiDream-E1.1",
  "zimage-turbo": "Z-Image Turbo",
  "krea2-turbo": "Krea-2 Turbo",
  "krea2-raw": "Krea-2 Raw",
  "krea2-turbo:style-ref": "Krea-2 Turbo (style reference)",
  "boogu-base": "Boogu (base)",
  "boogu-turbo": "Boogu (turbo)",
  "boogu-edit": "Boogu Edit",
  "qwen-image": "Qwen-Image",
  "qwen-image-2.1": "Qwen-Image-2.1",
  "qwen-image-2.1-turbo": "Qwen-Image-2.1 Turbo (8-step)",
  "qwen-image-edit": "Qwen-Image-Edit 2509",
  "qwen-image-edit-2511": "Qwen-Image-Edit 2511",
  "qwen-image-2512": "Qwen-Image 2512",
  "qwen-image:control": "Qwen-Image ControlNet (InstantX Union)",
  "qwen-image:control-patch": "Qwen-Image ControlNet (DiffSynth patch)",
  "qwen-image:control-lora": "Qwen-Image ControlNet (DiffSynth union LoRA)",
  "qwen-image-2512:control": "Qwen-Image 2512 ControlNet (Fun Union)",
  "qwen-image:inpaint": "Qwen-Image Inpainting (InstantX)",
  "qwen-image:layered": "Qwen-Image Layered",
  "qwen-image-edit:relight": "Qwen-Image-Edit Relight",
  "qwen-image-edit:angles": "Qwen-Image-Edit 3D Camera (96 angles)",
  omnigen2: "OmniGen2",
  "instruct-pix2pix": "Instruct-Pix2Pix",
  triposplat: "TripoSplat (image → 3D splat)",
  "moge2:mesh": "MoGe-2 (photo → 3D scene)",
  "moge2:panorama": "MoGe-2 (360° panorama → 3D scene)",
  "panorama-360": "360° panorama (text or photo → equirect)",
  "video-enhance": "Video interpolate + upscale",
  "image-upscale": "Image upscale",
};

// Last-resort id for a file no rule claims: its precision-stripped base, slugified.
// Still stable across installed builds (that is what the stripping buys) and still
// lowercase — just not pretty. A model that shows up here wants a FILE_ID_RULES entry.
// A model's NATIVE MAXIMUM output size, landscape — the largest frame these weights
// were actually trained to produce. NOT a VRAM ceiling and not a hard clamp: it is the
// point past which the model stops adding detail and starts repeating itself, which is
// what `/imagine --size max` asks for. Matched by canonical-id PREFIX so a family's
// variants (minimax-h3-t2v / -r2v, ltx2.3-22b:msr / :union) inherit one number.
//
// A model with no entry here has no size we can defend, and `--size max` REFUSES rather
// than guessing — an invented ceiling would quietly cap or blow up a render. Adding one
// is a single line, but the number has to come from the model card or a measured run,
// not from what looks plausible.
const ID_MAX_SIZE = [
  // Not minimax-h3-image: a separate image model whose envelope (4-20 MP per the official
  // ComfyUI templates) is nothing like the video model's.
  [/^minimax-h3(?!-image)/, "1376x768"],
  // MiniMax-H3-Image's model card: "It generates images of about 16 megapixels at every
  // aspect ratio, from 4096x4096 (1:1) to 6272x2688 (21:9)" and "generally gives the best
  // results at around 16 MP" (working range about 4-20 MP).
  [/^minimax-h3-image/, "4096x4096"],
  // The graft changes no tensor shape — verified by diffing all 532 shared tensors against
  // the stock checkpoint (0 mismatches) — so its native envelope is H3's.
  [/^10eros-max-h3/, "1376x768"],
  [/^ltx2\.3-22b|^ltx2-sulphur/, "1920x1088"],
  // Qwen-Image-2.1's model card publishes a table of native resolutions, all about 4 MP;
  // 1:1 is the square one. Its widest entry is 2752x1536 (16:9), so a --size max at a
  // non-square aspect is still inside what the card documents.
  // Both builds publish the same resolution table (the turbo card repeats it verbatim).
  [/^qwen-image-2\.1/, "2048x2048"],
  // FLUX 3 Klein: BFL's reference pipeline caps an output canvas at 4 MiB of pixels
  // (MATCH_MAX_PIXELS = 4 * 1024 * 1024, "native 4K" in their launch post) and the
  // workflows they ship default to 4.0 MP — the square of that is 2048².
  [/^flux3-klein/, "2048x2048"],
  // SenseNova U1.6: SenseTime's pixel budgets run 1m to 16m (1024² each, 4m the default —
  // sensenova_u1/utils/resolutions.py), and the canvas node stops at 4096 a side.
  [/^sensenova/, "4096x4096"],
  // Ideogram 4.6 Dev (docs/inference.md): "up to 4K (at most 4096×4096 pixels in total)".
  [/^ideogram-4\.6/, "4096x4096"],
];

function maxSizeForId(id) {
  const s = String(id || "");
  for (const [re, size] of ID_MAX_SIZE) if (re.test(s)) return size;
  return null;
}

function slugify(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");
}

// The canonical id for a dropdown value or a resolved filename. Always lowercase.
function canonicalModelId(name) {
  const n = String(name || "").trim();
  if (!n) return null;
  if (Object.prototype.hasOwnProperty.call(SENTINEL_IDS, n)) return SENTINEL_IDS[n];
  // The LTX-2.5 effect sentinels are a family ("ltx25-fx-<effect>"): one graph, one
  // IC-LoRA per effect, so the effect rides the MODE part of the id.
  if (n.startsWith("ltx25-fx-")) return "ltx2.5-22b:fx-" + n.slice(9);
  const base = precisionBase(n);
  for (const [re, id] of FILE_ID_RULES) if (re.test(base)) return typeof id === "function" ? id(base) : id;
  return slugify(base) || null;
}

// The id the GALLERY should record for a run: the user picked `requested` (a dropdown
// value, possibly a sentinel) and the server ran `resolved` (a real file).
//
// Neither alone is right. A sentinel carries the MODE, which the file cannot (both Wan
// Animate modes load the same UNET; all five Bernini tasks share one MoE pair) — so a
// mode-bearing sentinel wins. But the merged "wan2.2_14B" entry hides the opposite
// case: it resolves to a t2v or an i2v file depending on whether an image was attached,
// and only the resolved name knows which. Hence: keep the sentinel when it names a mode,
// otherwise prefer the more specific id the resolved file gives.
function galleryModelId(requested, resolved) {
  const reqId = canonicalModelId(requested);
  if (reqId && reqId.includes(":")) return reqId;
  return canonicalModelId(resolved) || reqId;
}

// Display name for an id (or for a raw name, via its id).
function labelForId(id) {
  if (ID_LABELS[id]) return ID_LABELS[id];
  // 10Eros builds: the id is built from the filename by the family's rule, so the label
  // is built from the id by the same rule. This is the text the model picker shows.
  const eros = erosH3FromId(id);
  if (eros) return erosH3Label(eros);
  if (String(id || "").startsWith("ltx2.5-22b:fx-")) {
    const fx = id.slice(14).replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
    return `LTX-2.5 22B ${fx}`;
  }
  return id || "";
}

module.exports = {
  maxSizeForId,
  SULPHUR3_RE,
  PRECISION_RE_G, PREC_AUTO_ORDER,
  precisionOf, precisionBase, pickPrecision, bestTier,
  canonicalModelId, galleryModelId, labelForId,
};
