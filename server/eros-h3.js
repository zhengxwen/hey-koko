// TenStrip's 10Eros-Max H3 line — ONE rule for the whole family, in one file.
//
// Why it gets its own file when no other weight does: this is the only family in the app
// whose FILENAMES are rewritten faster than its weights change, and every fact the app
// derives from one of those names used to be derived by a regex of its own, somewhere
// else. Four of them have now been broken by a rename, each silently:
//
//   1. the name carries no "minimax" at all      → the weights never reached the dropdown
//   2. the hybrid builds name no task ("TURBO-hybrid_beta5")
//                                                → read as fl2va, references ignored
//   3. beta_6 dropped "hybrid" too ("8stepTURBO_beta6")
//                                                → same again, on the one build the card
//                                                  calls "mostly-reference"
//   4. v1.0 dropped "h3" ("10Eros_Max_8stepTurbo_v1.0_hybrid")
//                                                → not recognised as H3 at all: wrong
//                                                  builder, junk id, no precision tier
//
// (The official fused line had the same class of bug one spelling at a time — "refdelta"
// vs "Ref-Delta" — which is why H3_REFDELTA_RE in comfy.js is deliberately loose.)
//
// So the grammar below is the single place that reads a 10Eros filename, and the single
// place that knows what each generation's model card asks for. A new build needs an entry
// here and nothing else; a build that renames itself again breaks ONE test file.
//
// What the line actually publishes (TenStrip/10Eros-Max, 2026-11-28):
//   10Eros_Max_h3_ref2va_beta2_pruned                    partitioned, the only one
//   10Eros_Max_h3_TURBO-hybrid_beta5[_int8|_w4a8_…]      hybrid, "TURBO" + task-less
//   10Eros_Max_h3_8stepTURBO_beta6_{bf16,pruned,int8}    hybrid, step count in the name
//   10Eros_Max_FastH3_VSAgates_UNSTABLE_beta6-int8_HQ    the author's own ⚠ build
//   10Eros_Max_h3_8stepTURBO_beta7[_int8HQ]              hybrid, no tier word at all
//   10Eros_Max_h3_8stepTURBO_beta7_fix1[-native_int8_…]  a RE-CUT of beta7, not a patch
//   10Eros_Max_h3_raw_beta7_int8                         undistilled cut → 20 steps
//   10Eros_Max_8stepTurbo_v1.0_hybrid[-int8_HQ]          the generation after the betas
//   10Eros_Max_8stepTurbo_v1.0_ref2va_orthfix[_int8]     ref2va partition + the orth fix
//   10Eros_Max_8stepTurbo_v1.0_ref2va-native_int8_…_HQ   the same merge WITHOUT that fix
//   10Eros_Max_raw_v1.0_ref2va                           undistilled, "for use with pika"

// The family sentinel. It has to tell this line from TenStrip's OTHER 10Eros line — the
// LTX-2.3 one ("10Eros_v1.4_DMD_int8_convrot"), which must keep falling through to the
// LTX rules — and it can no longer do that by asking for "h3", because v1.0 stopped
// saying it. The brand word is what survives: the H3 builds are all "10Eros_Max_…"
// (repo 10Eros-Max), the LTX ones are bare "10Eros_v…" (repo LTX2.3-10Eros).
const EROS_H3_RE = /10eros(?:.*h3|.?max)/i;

// Sampler per GENERATION, each entry from that generation's own card. This was a
// threshold ("<= beta_4 → euler") until beta_7 went BACK to euler: a threshold encodes
// "newer means the newer sampler", which the cards never said, and it also quietly moved
// beta_2 — whose TURBO card says "multires/simple 6 steps, er_sde/simple 6 steps" — onto
// euler. A table says only what is written down:
//   beta_2  res_multistep  "For TURBO model use multires/simple 6 steps"
//   beta_3/4 euler         "use euler/simple 6-8 steps on all modes" (the card now calls
//                          both corrupted test versions)
//   beta_5  res_multistep  "res_multistep/simple 6-8 steps (my go-to for best motion)"
//   beta_6  res_multistep  the same go-to; the card now says to avoid beta_6 entirely
//   beta_7  euler          "for optimal quality Euler/Simple or Er_sde/SGM_uniform are
//                          reliable" — euler/simple is the one it names first and the one
//                          whose scheduler the H3 preset already runs
//   v1.0    lcm            "Samples LCM/simple, 8-12 steps", from v1.0's own paragraph.
//                          The card ALSO carries a generic line ("12/3 shift, 8 step
//                          Euler/Simple or Er/SGM to start with on '8stepTurbo'
//                          versions") that covers every 8-step build in the line, betas
//                          included; where the two overlap, the sentence written about
//                          this weight wins, and "to start with" is not a recommendation.
// Keyed by generation, not by beta number, because v1.0 has no beta. A generation nobody
// has carded yet keeps the family default instead of inheriting whichever neighbour
// happens to sit next to it in a comparison.
const EROS_SAMPLER = {
  beta2: "res_multistep", beta3: "euler", beta4: "euler",
  beta5: "res_multistep", beta6: "res_multistep", beta7: "euler",
  v1: "lcm",
};

// file → everything the app needs to know, or null when it is not one of these weights.
function erosH3(file) {
  if (!EROS_H3_RE.test(file || "")) return null;
  const b = String(file).toLowerCase().replace(/\.safetensors$/, "");
  // GENERATION. The beta number is part of the identity — TenStrip rebuilds the merge
  // between betas and ships each under its own filename, so two betas on one box are two
  // models — and v1.0 continues that numbering under a different name ("Betas were all
  // testing integrations and lora merges"), so it is read the same way. Beta first: a
  // name carrying both would be a beta cut OF that version, not a new generation.
  const beta = Number((b.match(/beta[-_]?(\d+)/) || [])[1] || 0);
  const ver = beta ? "" : (b.match(/(?:^|[_-])v(\d+(?:\.\d+)?)/) || [])[1] || "";
  const gen = beta ? `beta${beta}` : ver ? `v${ver}` : "";
  // TASK. Used ONLY when the filename names a partition. The hybrids fuse both and run
  // every mode, so there is no task to name — and reading "no task word" as fl2va is
  // what dropped beta_6's reference pipeline. Every build in the line is all-mode except
  // beta_2 and the v1.0 ref2va cuts, and those say so.
  const task = /ref2va/.test(b) ? "r2v" : /fl2va/.test(b) ? "t2v" : "";
  // BUILD. States capability rather than whatever the file is called this month:
  // "TURBO-hybrid_beta5" became "8stepTURBO_beta6" became "FastH3_VSAgates_UNSTABLE", and
  // all three run every mode. The Fastv2 class is step-distilled without saying "turbo".
  const turbo = /turbo|fast.?h3|fastv2|vsa.?gates/.test(b);
  const unstable = /unstable|vsa.?gates/.test(b);
  // Two kinds of RE-CUT, both of which would otherwise share a row with the build they
  // were cut from — one id, one label, two picker rows nothing can tell apart:
  //   orthfix  the v1.0 ref2va ships with and without the orthogonalisation patch
  //            (metadata: "B25-49 mlp.fc1/fc2 orthogonalized vs Sulphur-3")
  //   fix<N>   "beta_7 'fix' versions use a more complete Omni adaln projection and pdd
  //            heads and final layer… but it will be different", and the flicker beta_7
  //            is known for is gone in it. Numbered because the author iterates.
  const orth = /orth.?fix/.test(b);
  const fix = (b.match(/(?:^|[_-])fix[-_]?(\d+)/) || [])[1] || "";
  const build = unstable ? "hybrid-vsa-unstable"
    : [task ? "" : "hybrid", orth ? "orthfix" : "", fix ? `fix${fix}` : "", turbo ? "turbo" : ""]
      .filter(Boolean).join("-");
  return {
    gen, beta, ver, task, build, turbo, unstable, orthfix: orth, fix,
    // A hybrid takes references AND runs text→video from the one file.
    allModes: !task,
    // Picker order: newest generation on top. A versioned build outranks every beta,
    // because v1.0 is where the line went after beta_7.
    sort: ver ? 1000 + Number(ver) : beta,
    // The key EROS_SAMPLER and any future per-generation table is read with.
    genKey: beta ? `beta${beta}` : ver ? `v${Math.floor(Number(ver))}` : "",
    id: `10eros-max-h3${gen ? `-${gen}` : ""}${task ? `-${task}` : ""}${build ? `:${build}` : ""}`,
  };
}

// id → the same shape, for the places that only have the id: a gallery row stores the id,
// not the filename it came from, and the picker labels from the id.
const EROS_ID_RE = /^10eros-max-h3(?:-(beta\d+|v[\d.]+))?(?:-(r2v|t2v))?(?::([a-z0-9-]+))?$/;
function erosH3FromId(id) {
  const m = EROS_ID_RE.exec(String(id || ""));
  if (!m) return null;
  const [, gen = "", task = "", build = ""] = m;
  return { gen, task, build, allModes: /^hybrid/.test(build) };
}

// The one label implementation for the family. With several generations installed this
// text is the only thing telling the rows apart, so it spells out the generation, the
// step class, the re-cut and the ⚠ on the author's own unstable build.
function erosH3Label(d) {
  if (!d) return "";
  const out = ["10Eros-Max H3"];
  if (d.gen) out.push(d.gen);
  if (/turbo/.test(d.build)) out.push("TURBO");
  if (/vsa-unstable/.test(d.build)) out.push("VSA ⚠ unstable");
  if (/orthfix/.test(d.build)) out.push("orthfix");
  const fix = /(?:^|-)fix(\d+)/.exec(d.build);
  if (fix) out.push(`fix${fix[1]}`);
  out.push(/^hybrid/.test(d.build) ? "hybrid (all modes)"
    : d.task === "r2v" ? "(r2v)" : "(t2v / i2v)");
  return out.join(" ");
}

// "" when the weight is not one of these, so the caller keeps its own default.
function erosH3Sampler(file) {
  const d = erosH3(file);
  return (d && EROS_SAMPLER[d.genKey]) || "";
}

module.exports = { EROS_H3_RE, erosH3, erosH3FromId, erosH3Label, erosH3Sampler };
