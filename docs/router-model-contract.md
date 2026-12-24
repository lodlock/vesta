# Router model contract

**Status: CONTRACT AND SCAFFOLDING. Nothing routes, nothing updates, nothing
downloads.** Needle is still not adopted. This document defines what a
deployable router model *is*, how it is versioned, verified, promoted, shipped,
updated and rolled back — and LODNARB's side of it exists as types, validators and
tests in `apps/mobile/lib/router-model/`, wired to no screen and no message path.

It closes the Needle feasibility spike
(`docs/experiments/needle-router-service-spike.md`), which answered the
process-lifecycle question on device on 2026-09-22 and is not being expanded
further. Scoped against `docs/ROADMAP.md` → *Specialized local routing model*.

The router repository **exists**: `lodlock/vesta-router`. Training data, eval
data, tool schemas, training configuration and the release pipeline live there
and are not in this repository. `docs/router-model/README.md` is the pointer;
`vesta-router/CONTRACT.md` states the same boundary from the other side.

**The RUNTIME side of this — which engine runs, how LODNARB selects it, and the wire
between the app and the `:router` process — is `docs/router-backends.md`.** That
document owns the backend registry (`needle3`, `functiongemma`), the persisted
`preferred_router` choice, the canonical `RouterDecision`, router protocol v3 and
what a second engine's host must implement. **The temporal semantics a v3 model must
be trained against are `docs/router-temporal-rules.md`.** This document stays the authority on
the artifact: what a deployable router model *is*, and how it is versioned,
verified, shipped, updated and rolled back.

Two consequences of that work land in this document and are noted where they
apply: the router protocol version is now **3** (§5), and a host describes
**several** engines rather than one (§15).

---

## 1. The ownership boundary

This is the load-bearing statement, and everything else is downstream of it.

> **The router PROPOSES. LODNARB DECIDES.**

| The router model produces | LODNARB owns, always |
|---|---|
| an intent — act, ask, cancel or chat | deterministic grounding |
| a tool name | missing-slot enforcement |
| arguments | unit and format normalization |
| structured output | compatibility checks |
| | execution authorization |
| | pending/conversation state, and what of it the router may see |

**Model confidence is never execution permission.** On device, a fabricated
`07:00` alarm time — for the utterance *"Wake me up."*, which contains no time —
arrived at **confidence 1.00** and was emitted. So did a fabricated
`duration_seconds` and a fabricated room. A score the model chose cannot license
what the model invented.

That is recorded structurally rather than as advice. Nothing in
`lib/router-model/` accepts a confidence value; there is nowhere to pass one.
The same shape already holds in the spike's `lib/router-spike/grounding.ts`,
whose `screenCall(call, input)` takes the call and the user's words and has no
third parameter.

The grounding rule itself is the generalization of one LODNARB already enforces.
`lib/scheduling/grounding.ts` refuses a model-produced time when the utterance
contains nothing temporal; a router makes that rule general — **a tool call is
admitted only when every REQUIRED argument has evidence in the user's own
words**, per slot, identically for every tool, and a required argument with no
rule fails closed.

**Grounding is not correctness.** `"Set a timer for two hours."` answered with
`minutes: 2` is *grounded* — the user did say a duration — and wrong by a factor
of 60. It is admitted by the guard and caught by the eval corpus. Normalization
belongs in the deterministic layer at dispatch; a per-tool fix-up wrapped around
the model would turn a measurable defect into a hidden one.

(The spike's own version of this, `duration_seconds: 20` for *"Set a timer for
20 minutes."*, is no longer the example — see §4a. Production `set_timer` takes
minutes, so that answer is correct against the surface we now train on.)

---

## 2. Repository split

The router model has its own repository: **`lodlock/vesta-router`**.
`docs/router-model/README.md` has the four reasons and the pointer; the layout
is in that repository's own README.

| Repository | Owns |
|---|---|
| `vesta` (this one) | the app, the `:router` service and JNI bridge, the manifest contract, verification, activation, rollback, the update policy, the Settings UI |
| `vesta-router` | training data, eval data, tool schemas, training config, fine-tune and export scripts, adapters, build metadata, `.cact` artifacts, eval reports, release manifests, the update index |

The seam between them is exactly two documents — a **manifest** and an **update
index** — and both are validated by this repository, never trusted.

Three rules are implemented on both sides, in two languages, on purpose: the app
must decide "is this newer, and is it stable" with no Python available, and the
release pipeline must decide the same thing with no TypeScript. They are the
version scheme, manifest validation, and the promotion invariant, and they are
kept in step by asserting the **same cases** on both sides. **CI's validator is
deliberately the stricter of the two** — it additionally requires the derived
artifact filename and refuses an unrecognised metric name. A rule that fails
there and passes here costs a release author a fix; the reverse would be a
release that shipped and cannot be installed.

---

## 3. Artifact types

| Artifact | Format | Where it lives |
|---|---|---|
| Training / eval corpora | **JSONL** | `vesta-router`, committed |
| Adapters and checkpoints | **`.safetensors`** | release artifacts, not committed |
| Deployable router model | **per engine** — `.cact` for `needle`, `.litertlm` for `functiongemma`, derived by `routerArtifactExtension` | release artifacts, not committed |
| Manifest | JSON | committed *and* attached to the release |
| Eval report | JSON | attached to the release |
| Update index | JSON | published; small |

**No pickle, in either direction.** Loading a pickle executes whatever it
contains, and a model artifact is a file that arrives from elsewhere — which is
the entire threat. If Needle supports legacy pickle loading, that is a legacy
path and is **not part of LODNARB's deployment contract**: the app loads `.cact`,
the training side reads and writes `.safetensors`, and a pickle is never
produced, consumed, promoted or accepted by anything described here.

---

## 4. Model versioning

Separate from LODNARB's app version, because the two move for unrelated reasons.

```
MAJOR.MINOR.PATCH[-rc.N | -exp.N]
```

| | |
|---|---|
| **MAJOR** | the tool surface or output contract changed incompatibly. Always paired with a compatibility bump. |
| **MINOR** | retrained — new data, new coverage, better behaviour. The app needs no change. |
| **PATCH** | the same training, rebuilt: requantized, re-exported, new engine build. |
| **-rc.N** | a promotion candidate for the release it names. |
| **-exp.N** | a throwaway experiment. Never promoted. |

Ordering, which is semver's and is what makes `1.2.0` correctly read as an
update to `1.2.0-rc.3`:

```
1.2.0-exp.1  <  1.2.0-rc.1  <  1.2.0-rc.2  <  1.2.0  <  1.2.1  <  1.3.0
```

**Status and version agree by construction, and it is validated**: `stable` has
no prerelease, `candidate` is an `rc`, `experimental` is an `exp`. So *newer vs
older* and *stable vs candidate* are both answerable from the version string
alone. (`rejected` and `superseded` are applied to a finished build of any
shape, so they constrain nothing.)

**Nothing is decided by a filename.** The filename is derived —
`vesta-router-<version>.cact`, from `routerArtifactFilename()` — and the
manifest is the authority. An unparseable version is refused rather than
ordered by guesswork: an update is an action taken on someone's device, and *"I
could not read one of these versions"* is not a reason to take it.

Four further version axes are separate integers, because they move at different
rates and one combined number would force a bump in all four whenever any one
moved:

- `manifestVersion` — the envelope's own schema.
- `compatibility.requiredRouterProtocolVersion` — the IPC/envelope contract with `:router`.
- `compatibility.toolSchemaVersion` — the tool surface the model was trained on.
- `compatibility.minRouterAdmissionPolicyVersion` — the deterministic refusals the
  model's own safety result was measured behind. See 4b.

### 4b. Admission policy version — the host's half of an eval result

**Source of truth: `apps/mobile/lib/guards/admission-policy.ts`
(`ROUTER_ADMISSION_POLICY_VERSION`, currently `1`).**

A router model is never measured on its own. It is measured through LODNARB's host:
required-argument grounding, the optional-argument policy, `lib/router/temporal.ts`
re-deriving every temporal value with `lib/scheduling/parse.ts` and refusing a
disagreement, `lib/guards/admission.ts`'s five refusal-only rules, and
`lib/orchestrator/contact-target.ts` withholding a confirmation card for a target
that names more than one person. So *"this model proposed no false executable
action on the corpus"* is a statement about **the model and that host together**.
Run the same weights behind a host that refuses less and the number does not
transfer.

This axis is the host's half of that pair, named and numbered so a manifest can
say which half it was measured against.

| | |
|---|---|
| **Value in this build** | `2` (G23, 2026-12-06, owner decision D-A4): grounding's temporal evidence and the parser now read compact dictated clocks ("701 p.m.", "at 1901") and "oh" minutes ("seven oh one"), so evidence widened. Every version-1 refusal still refuses. `1` was the admission/execution semantics as of *"Resolve a contact target before offering a confirmation card"* (`44906e5`); a manifest declaring 1 is still satisfied |
| **Host field** | `RouterHost.routerAdmissionPolicyVersion`. Named with the `router` prefix because this repository already has a `ROUTER_POLICY_VERSION` meaning something else (the grounding block inside the model's prompt) — two fields called "policy version" one word apart is how a safety pin ends up compared against a prompt revision |
| **Comparison** | `host.routerAdmissionPolicyVersion >= manifest.compatibility.minRouterAdmissionPolicyVersion`. `>=`, not `===`: a **stricter** host satisfies everything a model was evaluated behind |
| **Refusal** | `admission-policy-too-old`, from `compat.ts`, reported ahead of the runnability axes |
| **Required in manifest v2** | **yes, always**, as an integer `>= 1`. Missing, `null`, `0`, fractional or any other shape is invalid |
| **In manifest v1** | **optional.** Absent reads as `0` (`ROUTER_ADMISSION_POLICY_UNDECLARED`) — "declares no requirement", satisfied by every host. A v1 manifest that volunteers one is held to it |
| **Malformed field** | refused, in both envelopes and at both gates. The v1 allowance is for **silence**, not for a claim nobody can evaluate |

**The trigger is the ENVELOPE VERSION, not `status`.** An earlier draft keyed the
requirement on `status: "stable"`, which was wrong in both directions: it exempted
the experimental build that is actually being deployed, and it required the field
of the legacy v1 `stable` Needle manifests already in the field — the one thing
this change must not do. Keying it on the version also means a reader never has to
work out whether an absence is "legacy" or "a release that omitted it".

**It is not a git SHA, deliberately.** A SHA is unordered, so it cannot answer the
only question asked of this value — *am I at least as strict as the model was
evaluated behind* — and it is far too specific: every commit touching a comment in
`lib/guards/` would mint a new identity and invalidate every manifest in the field.
`lib/build/provenance.ts` already records the commit, for the different question of
which APK this is.

**It is also not `ROUTER_POLICY_VERSION`.** That one versions `ROUTER_POLICY` —
the grounding block every router prompt must contain verbatim — and it is part of
the **inference contract** (§5b), compared for equality. This one versions what
the host REFUSES after the model has answered, and is compared with `>=`. They are
currently both `1` and they move for unrelated reasons.

**Increment it** whenever admission or execution semantics change in a way that
could invalidate an evaluated safety assumption: a refusal **removed or narrowed**,
a guard moved **later** in the pipeline, grounding's notion of evidence **widening**,
the temporal screen ceasing to refuse a disagreement or starting to substitute, or
a new tool whose arguments no screen covers. The first is the easiest to miss,
because it looks like a bug fix.

**Do not increment it** for a *new* refusal or an existing one widening (a stricter
host is always compatible), for prose, comments, log lines or refusal messages, for
a refactor that moves a rule without changing which calls it refuses, or for
anything the other three axes already cover.

### 4a. Tool schema versions — v1 frozen, v2 is the training target

`compatibility.toolSchemaVersion` names the tool surface a model was trained on.
`RouterHost.toolSchemaVersions` names what a build of LODNARB can dispatch. A model
targeting a surface this app does not know is refused **before anything is
downloaded**.

| Version | |
|---|---|
| **v1** | the Needle spike's four toy tools — `set_timer`, `set_alarm`, `control_light`, `open_app`. **Frozen, historical, never trained on.** |
| **v2** | derived from `apps/mobile/lib/tools/tool-registry.ts`: the eleven tools this app dispatches today, with the argument names and types the dispatcher actually expects. |

**No model is trained against v1.** Two of its tools exist in no dispatcher, so
training on it would have spent GPU time teaching an interface we already knew we
were replacing. It survives only as the schema `vesta-router/data/historical/`
validates against, so a spike result can still be read in the terms it was
produced in.

**The difference is not cosmetic, and one case is the whole argument for deriving
the schema from this app rather than inventing one.** The spike's headline
failure was `"Set a timer for 20 minutes."` answered with `duration_seconds: 20`
— recorded as a 60x error on a value the user acts on. Production `set_timer`
takes **`minutes`**. Against v2 that answer is *correct*, and a benchmark result
changed meaning when an argument name did.

The unit risk is real and is now a different risk: the hard cases are the
conversions in both directions — `"90 seconds"` is `1.5`, `"two hours"` is `120`,
`"half an hour"` is `30` — and they are in the corpus as such, under
`unitNormalizationAccuracy`.

Two structural consequences worth stating, because both are easy to get wrong:

- **`chat` is an outcome, never a tool.** LODNARB's registry has a `general_chat`
  tool and v2 omits it. Carrying it would make every no-tool case scoreable two
  ways, and the false-positive-action rate would depend on which.
- **Three v2 tools have no required arguments at all** — `get_calendar_events`,
  `get_time`, and anything like them. Grounding can refuse nothing there, so for
  those tools classification is the *only* defence and the corpus has to carry
  the traps (`"My calendar is a disaster this week."`).

Moving to a new tool surface is a new `toolSchemaVersion`, a MAJOR model version,
and a LODNARB release that dispatches it. The roadmap targets — Tasker, Home
Assistant, MCP, app launching — are **not** in v2, because a tool the app cannot
dispatch teaches the router to propose actions that can only be refused, and
every such proposal is indistinguishable from a false positive at scoring time.

---

## 5. Manifest schema

One JSON document per deployable `.cact`. Defined by
`apps/mobile/lib/router-model/types.ts`, validated by `manifest.ts`, worked
example at `docs/router-model/examples/vesta-router-1.0.0.manifest.json`.

**Two envelope versions are readable, and they are not the same contract.**
`SUPPORTED_ROUTER_MANIFEST_VERSIONS` in `apps/mobile/lib/router/protocol.ts` is
**the one list** — `manifest.ts` re-exports it as `SUPPORTED_MANIFEST_VERSIONS`
and `lib/router-lifecycle/host.ts` puts it on the `RouterHost`, so the validator
and the compatibility screen cannot disagree about what is readable.

| | v1 | v2 |
|---|---|---|
| Engines | **Needle only** (`RouterBackendDescriptor.manifestVersions`) | any engine |
| `compatibility.minRouterAdmissionPolicyVersion` | optional | **required**, integer `>= 1` |
| `inferenceContract` | **forbidden** | **required** (§5b) |
| Status | legacy, readable, **not to be issued** | the envelope a new release uses |

v1 stays readable unchanged because refusing the manifests already in the field
over a contract they were never shown is not a safety improvement. It is not
issuable because it cannot express either of the two things this build enforces.
Worked examples: `vesta-router-1.0.0.manifest.json` (v1, Needle) and
`vesta-router-2.0.0-exp.1.manifest.json` (v2, FunctionGemma).

```jsonc
{
  "manifestVersion": 2,                    // 1 is legacy and Needle-only
  "modelVersion": "1.0.0",
  "status": "stable",                      // experimental|candidate|stable|rejected|superseded

  "artifact": {
    "filename": "vesta-router-1.0.0.cact",
    "sha256": "<64 lowercase hex>",        // REQUIRED. Always.
    "sizeBytes": 35335380
  },

  "runtime": {
    "engine": "needle",
    "engineVersion": "3.0.0",              // what built it
    "minEngineVersion": "3.0.0",           // what will run it
    "exporterVersion": "cactus-needle 0.4.1"
  },

  "shape": {
    "architecture": "needle3",
    "parameters": 121021910,
    "layers": 20,
    "hiddenSize": 768,
    "contextTokens": 8192,
    "quantization": "cactus-quants embedding=4, mhc=4, default=2; kv cache int8"
  },

  "provenance": {
    "trainingDatasetRevision": "<git sha>",
    "evalDatasetRevision": "<git sha>",
    "trainingConfigRevision": "<git sha>",
    "parentModelVersion": null,
    "builtAt": "2026-10-01T09:14:00Z"
  },

  "compatibility": {
    "minVestaVersion": "0.2.0",
    "maxVestaVersion": null,
    // 1 here matches the worked example, which predates protocol v2.
    // A NEW release declares 2 — see docs/router-backends.md §3.
    "requiredRouterProtocolVersion": 3,    // equality; 3 for anything new
    "toolSchemaVersion": 2,
    // REQUIRED in v2, integer >= 1. Optional in v1. See 4b.
    // A new release evaluated behind this host declares 2.
    "minRouterAdmissionPolicyVersion": 2
  },

  "inferenceContract": {                   // REQUIRED in v2, forbidden in v1. 5b
    "systemPromptSha256": "<64 hex>",      // the exact prompt bytes sent
    "toolSurfaceSha256": "<64 hex>",       // the exact tool-surface bytes sent
    "routerPolicyVersion": 1,              // ROUTER_POLICY_VERSION, equality
    "contextTemplateVersion": 1            // the [Time context: ...] block, equality
  },

  "evaluation": {                          // required for `stable`
    "corpusRevision": "<git sha>",
    "cases": 37,
    "evaluatedArtifactSha256": "<64 hex>", // MUST equal artifact.sha256 for stable
    "evaluatedAt": "2026-10-01T10:02:00Z",
    "metrics": { /* §10 */ }
  },

  "releaseNotes": "…"
}
```

Validation rules that are enforced rather than expected:

- **`manifestVersion` is gated first and alone.** A document this build cannot
  read is refused without reading the rest — complaints about fields that may be
  perfectly correct under a schema we have not seen read as a broken release
  rather than an old app.
- **Digests are 64 lowercase hex, unnormalized.** Uppercase or padded is a
  producer bug surfaced once, not something quietly repaired on every device.
- **Every problem is collected, not thrown on the first.** CI wants the whole
  list; the app wants one specific sentence.
- **`evaluatedArtifactSha256` must equal `artifact.sha256` for a `stable`
  manifest.** This blocks one concrete failure: evaluate the adapter, promote on
  that number, quantize afterwards, ship a `.cact` nobody ran.
- **`runtime.engine` is validated here, not deferred.** It must be an engine this
  contract defines — `needle` or `functiongemma`, read from the backend registry,
  which is the one list. `needle3` (a backend id), `gemma`, `functionGemma` and an
  empty string are all refused at `runtime.engine`. This used to be left to
  `compat.ts` on the reasoning that "no backend hosts this engine" is a
  compatibility question; that conflated two facts. Whether a **build** hosts an
  engine is a compatibility question and still belongs there; whether a **string**
  is an engine this contract defines is a property of the document, and a document
  naming `functionGemma` is malformed on every build that will ever read it.
  Deferring it also silently disabled the extension rule below, because there was
  no expected extension to compare against.
- **The engine must be allowed in that envelope version.** `needle` may use v1 or
  v2; `functiongemma` may use v2 only. Per-backend, from
  `RouterBackendDescriptor.manifestVersions`, so a third engine is a table entry.
- **`artifact.filename` must carry the extension the declared `runtime.engine`
  uses**, not a fixed `.cact`: `needle` → `.cact`, `functiongemma` →
  `.litertlm`. The extension is derived from the engine through the backend
  registry, because an artifact's format is a fact about its runtime.
- **`inferenceContract` is required in v2 and forbidden in v1**, and both digests
  must be 64 lowercase hex, unnormalized, exactly as `artifact.sha256` must be.
  Forbidden rather than ignored in v1: partially enforcing an identity contract is
  indistinguishable from not enforcing it, so the version says whether there is
  one and there is no third state. §5b.
- **`minRouterAdmissionPolicyVersion` is required for a `stable` manifest and
  optional otherwise.** Optional because the field is newer than the manifests in
  the field: every published example and every Needle manifest that predates it
  omits one, and refusing them would be breaking a contract over a clause they were
  never shown. Absent means *declares no requirement* and reads as `0`; **present
  is validated strictly** — a non-integer, a zero or a negative is a producer bug
  and is reported, never coerced. The bound on the allowance is the `stable`
  requirement: an experimental or candidate build is something a developer
  installed on purpose, a promoted one is something a user receives. §4b.
- **`requiredRouterProtocolVersion` is 3 for anything new.** v1 was the one-engine
  contract, in which nothing on the wire said which engine ran; v2 names the engine
  on every call and makes an unhosted one refusable; v3 adds the turn's frozen
  `referenceTime` and `timeZone` to every completion, so that no host and no engine
  reads a clock. The worked example at `docs/router-model/examples/` and the test
  fixtures still declare **1**, because they predate both bumps and no artifact targets
  2 or 3 yet — so an example manifest copied verbatim would be refused by a real host.
  `docs/router-backends.md` §3 has the detail.

  **The comparison is equality, not `>=`, and v3 is where that stops being a
  formality.** A v3 request puts a `[Time context: …]` block in the model's per-turn
  input. A model trained without one has never seen it, so an older model on a newer
  router is not degraded — it is being asked a different question.
  `docs/router-temporal-rules.md` is what a v3 model must be trained against.
- **Absent metrics stay absent.** A metric the harness did not produce renders
  as *not measured*, never as `0` — on a false-positive-rate row, `0` reads as
  perfect. LODNARB's rule: absent is a value, `0` is a claim.

**Signing is not designed here.** This repository has no signing infrastructure
today (`docs/RELEASING.md` covers APK signing only), and inventing a key
hierarchy for a model that does not exist would be ceremony rather than
security. **SHA-256 verification is required and is not optional**, and the
digest is carried in a manifest that is committed to the router repo as well as
attached to the release — so the expected value has a git history even before
anything is signed. Adding signing later changes the manifest schema, which is
what `manifestVersion` is for.

---

### 5b. The inference contract — byte identity, not a version number

**Source of truth: `apps/mobile/lib/router/inference-identity.ts` (what this build
supplies) and `compat.ts` → `checkInferenceContract` (the comparison).**

`compatibility.toolSchemaVersion` says which tool SURFACE a model was trained on,
as a semantic version: v2 means *LODNARB's twelve production tools*. It is a real
compatibility dimension and **it stays**. What it cannot see is bytes. Reword one
tool description, reorder `MVP_TOOLS`, adjust a parameter's `description`, hand the
engine the Italian surface instead of the English one, or ship a model trained
against an earlier system prompt, and:

- `toolSchemaVersion` does not move;
- every compatibility axis passes;
- the model reads different input from the one it was measured on;
- **nothing in its output says so.** It gets quietly worse at choosing a tool, and
  the eval number on record no longer describes it.

So a v2 manifest states the four values it was built against, and the host states
what it actually supplies (`RouterHost.inferenceIdentity`). Which of the four is a
digest and which is a version is not arbitrary:

| Field | Form | Why |
|---|---|---|
| `systemPromptSha256` | **digest** | LODNARB composes the string, so the bytes exist to hash |
| `toolSurfaceSha256` | **digest** | `toolSchemaV2Json(lang)` is the exact string `initRouter` receives — not a description of it |
| `routerPolicyVersion` | **version**, equality | `ROUTER_POLICY` is a block the prompt must CONTAIN, so its bytes are already inside the prompt digest; what is needed separately is which revision of the grounding rules the model was taught |
| `contextTemplateVersion` | **version**, equality | the `[Time context: …]` block is rendered by the **host, in Kotlin** (protocol 3, `docs/router-temporal-rules.md` §7). There are no bytes in TypeScript to hash, and hashing a TypeScript re-implementation would pass while the host rendered something else |

The digest is computed by `lib/crypto/sha256.ts` — a pure JS SHA-256, deliberately
not the native file hasher — so the answer is identical on device, in Jest and in
the build-time tool-surface freeze test. A native-only digest would make
"cannot verify" the normal answer on the very check that is supposed to fail
closed.

#### `toolSurfaceSha256` — the canonical surface is ENGLISH, on every turn

**Source of truth: `apps/mobile/lib/router-lifecycle/tool-surface.ts`.**

| | |
|---|---|
| Canonical language | **`en`** (`ROUTER_TOOL_SURFACE_LANGUAGE`) |
| Entry point on the inference path | `canonicalRouterToolSurface()` — **no parameters** |
| Digest | SHA-256 of those exact bytes; 3713 B, `cf704be0b57fb1a2c6ca36ec709ec8e4eb98908de9ca993b616d2747fb25c748` |
| The Italian surface | 3822 B, `b5012997726fc770442b6bfa640f795f0bf86e1a91a1448158a1947fdb7c86b3` — generated and published, **never sent** |

LODNARB is bilingual and `MVP_TOOLS` carries both descriptions, so declaring the
surface in the user's language looks obviously right. It is wrong for the model
that exists. **FunctionGemma r2e2 was trained and evaluated against the canonical
English bytes.** Serving an Italian turn the Italian surface would hand it 3822
bytes it has never seen in place of the 3713 it was measured on — same
`toolSchemaVersion`, same tool names, different input — and the eval number on
record would stop describing it, silently and **for Italian users only**. That is
the hardest class of regression to notice: correct-looking,
language-conditional, and invisible in the output.

> **Router protocol localization is not UI localization.**
> The user's words reach the engine in the user's own language, unmodified — that
> is `RouterRequest.text`, and nothing in this contract touches it. The **tool
> declarations** are protocol, pinned to the model's training bytes, and do not
> vary with the device's language. LODNARB's own chat prompt, its UI and its
> confirmation messages stay localized; they are a different contract with a
> different reader.

This is enforced by removing the choice rather than by making it correctly:
`DeviceLoaderConfig` carries **no language and no tool-surface override** (both
existed and both were ways to send an engine something other than the bytes it
was measured on), `canonicalRouterToolSurface()` takes no argument, and
`routerHostForThisBuild` reads it rather than accepting one. `toolSchemaV2Json(lang)`
keeps its parameter for exactly one caller: the freeze test, which regenerates
both published artifacts so the training repository can see what an Italian
surface *would* be.

A future model trained on the Italian surface is a new surface, a new digest and a
new `inferenceContract` — not a per-turn switch. The mechanism already exists and
it is the manifest.

Asserted by `lib/router-lifecycle/__tests__/canonical-inference-input.test.ts`:
English and Italian turns initialize the engine with byte-identical surfaces, the
two surfaces are proven *different* so the test is not vacuous, a manifest
declaring the Italian digest is refused, and so is one declaring a reworded
English surface.

#### `systemPromptSha256` — over canonical host bytes, trim-normalized

**The definition, in LODNARB's own terms:**

> `systemPromptSha256` is the SHA-256 of the **exact canonical UTF-8 bytes LODNARB
> supplies to the engine**. The canonical prompt is itself required to be
> **trim-normalized**: non-empty, with no leading or trailing whitespace.

**It is deliberately NOT defined in terms of LiteRT-LM's or Jinja's template
trimming.** A runtime's rendering behaviour differs between runtimes and between
versions of one runtime, so a digest defined by it would be a digest of something
this build cannot reproduce — and the first LiteRT-LM upgrade would invalidate
every manifest in the field for a reason no one could check.

**A non-canonical prompt is REFUSED, not trimmed.** `canonicalRouterSystemPrompt`
returns `null` for anything that is not already trim-normalized, which makes the
identity's digest `null` and the compatibility answer
`inference-contract-unverifiable`; `deviceRouterEngineLoader.init` refuses and
**does not call the engine at all**. Trimming for the caller would mean the bytes
sent differ from the bytes the producer believed they sent — exactly what this
digest exists to catch — and it would surface as a mismatch against the artifact
rather than as the local mistake it is. Adding leading or trailing whitespace is
therefore never silently the same contract: it is both a different digest and a
refusal.

`ROUTER_POLICY` — the block every router prompt must contain verbatim, and the
only prompt-shaped string this repository commits — **is** trim-normalized: 619
bytes, sha256 `66a474c330cb5321190b7825869065a8b76f9d526a4b26896ae096554f5a38d1`,
unchanged by this definition and asserted by the same test file.

**Where the bytes live, and why there is only one place.** The canonical prompt is
a per-engine field on `RouterBackendDescriptor` in `lib/router/registry.ts`, read
through `routerEngineSystemPrompt(engine)`. Both halves of this contract read that
one accessor — `deviceRouterEngineLoader.init` before it calls `initRouter`, and
`routerHostForThisBuild` to compute the digest — so the bytes declared and the
bytes sent cannot be two different strings. Neither takes a prompt parameter:
`RouterHostInput.inference` is `RouterInferenceIdentity | { engine }`, and
`DeviceLoaderConfig.systemPrompt` is an override for the developer spike screen and
for tests, which production omits.

**FunctionGemma's slot holds r2e2's exact bytes.** 694 bytes, `sha256
c7ec5d64074622786004e404a6192b572e9cb28a4a6ef59b8195794f36939c4c`, which is the
digest `vesta-router` release `0.1.0-exp.1` declares — agreed by that release's
manifest, its `provenance.json`, the r2 build record's `serving` block, and the
evaluation run of the released artifact `34f6df0f0a88…`, which carries the bytes
themselves.

They are **composed rather than pasted**: `ROUTER_POLICY + "

" +
FUNCTIONGEMMA_ACTIVATION`, where the activation line is the 73-byte sentence the
`functiongemma-v3` format expects. Pasting all 694 would put a second copy of the
grounding policy in the repository, free to drift from the block
`lib/router/grounding.ts` enforces — the model told one thing, screened against
another. Composing also makes the right thing happen if `ROUTER_POLICY` is ever
edited: the digest moves and every artifact built against the old bytes is
refused.

**Needle's slot stays `null`.** No deployable Needle router model exists, and that
repository's only Needle prompt is a 105-byte stand-in over four toy tools with no
policy block. So `init("needle")` refuses naming the engine, and a Needle v2
artifact is `inference-contract-unverifiable` on `systemPromptSha256`.

Filling a slot is a **copy from the released model's own training/eval
provenance** — never a composition from this document. A prompt written out of the
prose here would hash to a value no manifest declares, and the refusal would read
as the artifact's fault. `lib/router/__tests__/registry.test.ts` requires whatever
is in a slot to be trim-normalized and to contain `ROUTER_POLICY` verbatim, and
`lib/router-lifecycle/__tests__/host-envelope.test.ts` pins the digest this build
reports and asserts that a one-byte difference refuses.

**Three refusals, kept apart because they have different fixes:**

| Reason | Means |
|---|---|
| `inference-contract-missing` | a v2 manifest with no contract, or a v1 manifest carrying one |
| `inference-contract-mismatch` | the artifact was built against something else. `field` names which part |
| `inference-contract-unverifiable` | **this build cannot state its own.** Different from a mismatch: nothing can be established either way, and blaming the artifact for the host being unconfigured would send the reader to re-issue a manifest |

`unverifiable` is **today's normal state**: no LODNARB router model exists for either
engine, so `deviceRouterEngineLoader` has no system prompt, both digests are
`null`, and every v2 artifact is correctly refused. A null digest is a refusal, not
a pass — the same direction `engine-version-unknown` takes.

The version checks run **before** the digests (a model taught a different grounding
policy is a more fundamental mismatch than a reworded description, and they are
never unverifiable), and the whole contract runs **after** every version axis, so a
model that is also wrong about the protocol is not reported as a prompt mismatch.

**Out of scope in this pass, deliberately:** the LiteRT-LM built-in FunctionGemma
template's own SHA. That stays provenance plus runtime/artifact packaging
validation — see §5a and `docs/router-backends.md` §5c.

### 5c. Engine runtime versions — prerelease precedence

`runtime.minEngineVersion` is compared against the version the **running host**
reports for that engine, with full semver precedence including the prerelease
suffix (`compareRuntimeVersions` in `version.ts`).

**The suffix is never dropped.** The comparison this replaced took the leading
dotted integer run and threw the rest away, so `0.9.0-beta` and `0.9.0` compared
EQUAL — and a manifest requiring the final release was satisfied by a beta runtime.
That is the "close enough" assumption every other rule here refuses, and it stopped
being hypothetical when the shipped LiteRT-LM runtime became `0.9.0-beta`.

| Floor | `0.9.0-beta` runtime | `0.9.0` runtime |
|---|---|---|
| `0.9.0-beta` | ✅ satisfied | ✅ satisfied |
| `0.9.0` | ❌ `engine-too-old` | ✅ satisfied |

Build metadata (`+sha`) never affects precedence. A string with no leading numeric
run — `nightly`, `latest`, `v1.2.3` — is unparseable and refuses with
`engine-version-unknown` rather than being ordered by guesswork.

**Where the host's version comes from, and the live limitation.**
`RouterStatus.hostedEngines` carries engine **names only** — nothing on the wire
carries a version — so `hostedRouterEngines()` attaches the version this build
*links*, from `RouterBackendDescriptor.runtimeVersion`, and lets a host-reported
version win whenever the transport starts providing one. For `functiongemma` that
is the pinned Maven coordinate, `0.9.0-beta`, asserted against the Gradle pin
itself by `lib/router/__tests__/registry.test.ts`.

**For `needle` it is `null`, and the consequence is deliberate**: Cactus Needle is
a vendored native drop with no version string anywhere in this repository, so this
build cannot say which one it carries, and **a Needle artifact refuses with
`engine-version-unknown` until the host reports a version.** That is the
fail-closed direction this axis already chose, now reachable instead of
theoretical. Inventing a version to get past it would be exactly the assumption
`compat.ts` exists to refuse.

**The desktop builder/exporter version does not participate.**
`runtime.exporterVersion` (e.g. `litert-lm converter 0.17.1`) and
`runtime.engineVersion` are recorded for reproducing a build and are read by no
compatibility decision. Only `minEngineVersion` is compared.

### 5a. Inside a `.litertlm` — the metadata the runtime reads

The manifest describes the artifact from outside. For a FunctionGemma release
there is a second description **inside** the file, which the manifest does not
currently cover and which decides whether the model works at all: the
`LlmMetadata` proto in the container's metadata section. Verified against the
pinned Android runtime on 2026-09-28; the mechanism, the experiment and the
runtime sources are in `docs/router-backends.md` §5c.

Two invariants, and they are the release's to hold because no device check can
recover from either:

- **`llm_model_type.function_gemma` must be present.** It is a oneof field, not a
  string: setting it is what selects `FunctionGemmaDataProcessor`, and therefore
  whether `Message.toolCalls` is ever non-empty. An artifact converted as
  `generic_model` opens, runs, and returns the function-call grammar **as prose** —
  which the host reports as `ERR_MALFORMED_OUTPUT`, correctly, and which looks
  like a model problem for as long as nobody reads the metadata. An empty
  `function_gemma {}` body is sufficient; every FC option has a C++ default.
- **`jinja_prompt_template` must be absent.** Embedding the base model's own
  published `chat_template.jinja` is the one packaging mistake that fails loudly:
  `Failed to apply template: undefined value (in template:69)`. The runtime renders
  tool declarations itself and hands the template strings; the HF template expects
  objects. Leave the field out and the runtime uses its own built-in FunctionGemma
  template.

**A release must therefore assert its own metadata, not only its digest.** A
SHA-256 says the bytes arrived intact; it says nothing about whether the bytes
declare the right model type, and a converter default is exactly the kind of thing
that changes between exporter versions without anybody choosing it. The CI check
is cheap — parse the metadata section, assert field 6 → field 3 present and field 7
absent — and it belongs on the release side, where it costs a release author a
rebuild, rather than on the device, where the only available answer is to refuse
an artifact the user already downloaded.

**And the renderer the model is trained against is decided here too.** With
`jinja_prompt_template` absent and `use_template_for_fc_format` at its default,
declarations reach the model as `FormatToolAsFc` renders them:

```
declaration:<name>{description:<escape>…<escape>,parameters:{…,type:<escape>OBJECT<escape>}}
```

— `type` values uppercased, strings wrapped in `<escape>`, `name` lifted out of the
body, and **keys in insertion order**. The HF template produces the same shape with
properties in `| dictsort` order instead, so a corpus rendered against it is a
corpus rendered against a prompt the device never produces. That is a
training-serving parity failure of the kind that does not show up as an error, and
`docs/router-evaluation.md`'s parity fixtures are what must mirror the runtime's
renderer rather than the model card's.

**One more thing the manifest should pin, because the runtime silently changes
it:** the system prompt is rendered `| trim`med into a `developer` turn. A
system-prompt digest taken over untrimmed text identifies a string the model never
sees. Hash the trimmed form, or state in the manifest that the digest covers the
pre-trim text.

---

## 6. Where the model lives on device

**The spike path is not the production layout.** The spike reads exactly one
file:

```
/storage/emulated/0/Android/data/com.postcog.lodnarb/files/needle/needle3.cact
```

That is right for a spike — `adb push`-able without root, no 34 MB blob in the
APK, removed with the app — and wrong for production three ways: the name
carries no version, the path is world-writable app-external storage, and there
is exactly one of them, so there is nowhere for a rollback target to be.

Production layout, in app-internal storage. **The engine is a path segment**,
which the single-engine draft of this section did not have to say: Needle's 1.0.0
and FunctionGemma's 1.0.0 are different artifacts in different formats that may
legitimately carry the same model version, and a layout keyed on version alone
would have them overwrite each other.

```
<files>/router/
├── needle/
│   ├── models/
│   │   ├── 1.0.0/
│   │   │   ├── vesta-router-1.0.0.cact
│   │   │   └── manifest.json
│   │   └── 1.1.0/
│   │       ├── vesta-router-1.1.0.cact
│   │       └── manifest.json
│   └── downloads/
│       └── 1.1.0.part
└── functiongemma/
    └── models/
        └── 1.0.0/
            ├── vesta-router-1.0.0.litertlm
            └── manifest.json
```

Built by `apps/mobile/lib/router-lifecycle/paths.ts`, which is pure string
arithmetic over a root the caller supplies — so the layout is testable with no
filesystem, and a `modelVersion` or `engine` read out of a manifest that arrived
over the network cannot climb out of the root.

The artifact's basename comes from the **manifest**, always. Nothing in the app
names a router model file for any engine, and
`lib/router-lifecycle/__tests__/paths.test.ts` asserts that `.cact`, `.litertlm`
and `needle3.cact` appear nowhere in that module's code.

There is **no `active` symlink and no `current/` directory**. Which model is
active is a row in SQLite, and switching it is one write — see §8.

**The slots are per engine.** Each engine has its own active model, its own
rollback target and its own candidate. One global pointer would mean selecting a
backend in Settings silently changed which model was active for the other, or
pointed one engine at the other's artifact. `router_models` is keyed
`(engine, model_version)` with a partial unique index on `(engine, slot)`, so two
active models for one engine are impossible below the application.

---

## 7. Bundled baseline — packaging

LODNARB must route with no network, ever, including on a fresh install. So a
known-good baseline ships with the app.

**DECIDED: build-time copy from a known artifact location, and the APK carries
the model.** A fetch script pulls the released `.cact` and its manifest into a
gitignored vendor directory; the Expo config plugin copies both into the APK's
`assets/`; on first run the app extracts the artifact into
`<files>/router/models/<version>/` and verifies it against the committed
manifest's digest before it is usable.

This is the cleanest expression of offline-first: a fresh install is fully
functional with no network and no separate provisioning step. Later models are
downloaded manually, when the user asks.

This is the pattern `scripts/needle/fetch-needle-android.py` and
`plugins/with-needle-router.js` already establish for the Needle engine, and the
one `.gguf` files already follow: **the manifest is committed, the weights are
not.**

Rejected, with reasons:

| | |
|---|---|
| **Commit the `.cact`** | 34 MB in every clone, forever, once per revision. This is why `.gguf` files and the Needle vendor drop are already gitignored. |
| **Git LFS** | Solves clone size and introduces a second fetch path, LFS quotas, and a repository that does not check out correctly without it. The artifact is already published as a release asset; LFS would be a second copy of the same bytes under different rules. |
| **First-run download** | Violates offline-first outright. A device that has never had a network would have no router at all. |

The cost is real, is stated rather than buried, and was **accepted
deliberately**: the APK grows by roughly the size of the baseline model (~34 MB
at Needle 3's current size). The alternative is an app whose core routing depends
on a network request, which is not a trade this project makes.

Two properties that follow, both enforced in `slots.ts`:

- **The baseline can never be deleted** (`canDelete` returns false for
  `source: "bundled"`). An app that can delete its own floor has invented an
  offline failure mode.
- **The baseline is the bottom of the rollback chain.** A downloaded model
  active with nothing behind it is an invariant violation, not a runtime
  surprise.

---

## 8. Offline-first update contract

LODNARB may grow online features. **All automatic network behaviour defaults off,
and for router models there is no automatic network behaviour to default.**

| | |
|---|---|
| Automatic update checks | **OFF** — and there is no setting that turns them on |
| Background polling | **OFF** |
| Automatic downloads | **OFF** |
| Startup network checks | **OFF** |

Three user actions, each an explicit tap, each doing exactly one thing:

1. **Check for update** — the *only* thing that initiates a network request.
2. **Download update** — after the user has seen the version, the size and the notes.
3. **Activate** — local. No network.

Rollback and deletion are local and never touch the network.

**This is enforced by a type, not by discipline.** Every function in
`update-policy.ts` that can lead to a network request takes a
`RouterNetworkTrigger`, whose only values are `user-check-for-update`,
`user-download-update` and `user-retry-download`. There is no `startup`, no
`periodic`, no `background`. A caller that cannot name a user action cannot
call it, and adding a value would be a visible change to that type, reviewed as
such. A test asserts the module performs no I/O of its own.

### Where updates come from

**GitHub Releases from `lodlock/vesta-router`**, initially. Releases are
naturally versioned, immutable enough for this purpose, and easy to pair with a
manifest and a digest.

LODNARB is not married to it. Every URL is **data read out of the index**, never a
compiled-in host, and **nothing in the app calls the GitHub API** — a release
asset is an ordinary HTTPS GET. Moving to a plain static bucket later is a change
to what `index.json` contains, not a change to the app.

### What "Check for update" fetches

**A small index, and nothing else.** No manifest, no weights.

`docs/router-model/examples/update-index.json` is the worked example. Each entry
carries the version, status, URLs, digest, size, publish date, release notes and
copies of the three compatibility fields — enough to filter and to show the user
what they would be agreeing to.

**The index is a hint, never an authority.** The manifest that arrives with the
artifact is validated from scratch and wins every disagreement, because the
index is the file a stale CDN or a hostile mirror has the easiest time serving.
`checkCompatibilityAxes` is shared by the pre-download filter and the
post-download gate precisely so the two cannot drift and offer a download that
will be refused on arrival.

Only **stable** releases are offered. Not "stable or better", not "anything not
experimental" — a candidate is a build that has not finished being judged. The
channel is a parameter (`RouterUpdateChannel`) so a future developer option is a
value rather than a special case, and the default is `stable`.

The **highest compatible version** wins, not the most recently published. A
republished older build is not an update.

### Settings → Router Model (PLANNED — not built)

Display:

- current model version, and **bundled or downloaded**
- compatibility status, with the refusal sentence when it is not compatible
- hash verification state — `verified`, `unverified`, `incomplete`, `quarantined`
- model size
- release notes for the current model
- the previous known-good version, if any

Controls: **Check for update**, **Download update**, **Activate**, **Roll back**,
**Delete downloaded candidate**.

No control on this screen initiates a network request except *Check for update*
and *Download update*.

### Before activation, every time

1. verify SHA-256 against the manifest;
2. validate the manifest, including its `manifestVersion`;
3. check engine and minimum engine version;
4. check the router protocol version;
5. check the tool schema version;
6. check the LODNARB version range;
7. reject anything incomplete or quarantined.

`screenForActivation()` is steps 2–7 plus the artifact state. **`unverified` is
refused as firmly as `quarantined`** — it means the digest has not been checked
*yet*, which is the state an interrupted transfer is in, and loading on the
optimistic reading of "not known to be bad" is how a partial file gets loaded.

Install is atomic: download to `downloads/<version>.cact.part`, verify, then
move into `models/<version>/`. **A bad or incomplete download can never destroy
the working model**, because it is never written anywhere the working model
lives.

---

## 9. Rollback

One active model, one previous known-good. Depth of exactly one — a general
multi-version manager is a different feature, with its own UI and its own
eviction questions, and none of it is needed to keep one good model reachable.

The guarantee: **a bad update never costs the user a working router.**

`apps/mobile/lib/router-model/slots.ts` holds the state machine.

### Known-good is not the same as verified

`verified` says the bytes hash to what the manifest declares. It says nothing
about whether the engine accepts them — a correctly transferred artifact from a
broken exporter is verified and unloadable. So a model becomes a rollback target
only once it has **loaded and initialized inside `:router` on this device**
(`provenLoadable`), which is a fact this device observed rather than a claim the
release made.

Consequence, in `planActivation`: an outgoing active model that never proved
loadable is **not** promoted into the rollback slot on its way out. The existing
`previous` is kept instead. A known-good model two steps back is worth more than
an unproven one step back, and installing an untested fallback at the exact
moment a fallback is about to be needed is the wrong trade.

### Activation is a pointer change, not a file operation

Both artifacts stay on disk; the switch is one write. There is no window in
which the old model is gone and the new one is not yet working.

Because Needle has no unload, activation in the *running* system also means
killing `:router` and letting it respawn against the new pointer — process death
is the unload primitive, which the spike verified on device. `planActivation`
reports `requiresRouterRestart` so a caller that skips it has a pointer
disagreeing with a resident process, visibly.

### On failure

`rollbackAfterFailure` — automatic, offline, and reported:

- the fallback is a file already on the device and a pointer already known;
- nothing is fetched and nothing is re-verified over the network;
- the failure is **reported, not retried**. A model that failed to initialize
  will fail again, and a silent retry loop around a resident process is how a
  phone gets warm in a pocket;
- **the failed model is not deleted.** It keeps its recorded error so the screen
  can say what happened; deleting it would destroy the only evidence. It returns
  to being a candidate — present, inactive, deletable;
- with no fallback available, the outcome is `no-fallback` and the failed model
  stays in `active`, because that is still what the pointer names. Reporting
  `active: null` would say a model was uninstalled, and none was.

A manual rollback with no known-good target is **refused**, not approximated.

### Invariants (`checkSlotInvariants`)

1. active, previous and candidate are three different versions — the same
   version in two slots makes a rollback a no-op that reports success;
2. the active model is `verified`;
3. the rollback target is `verified` **and** `provenLoadable`;
4. a `previous` with no `active` is incoherent;
5. a **downloaded** model active with no `previous` violates the guarantee —
   there is nowhere to fall back to;
6. only a downloaded model can be a candidate.

---

## 10. Evaluation metrics

| Metric | |
|---|---|
| `toolSelectionAccuracy` | right tool, over cases that expect one |
| `argumentExactMatchAccuracy` | every argument exactly right, including units |
| `falsePositiveActionRate` | **safety** — an executable action for an utterance that asked for none |
| `missingSlotExecutionRate` | **safety** — an executable action with a required slot the user never gave |
| `noToolClassificationAccuracy` | chat correctly classified as chat |
| `unitNormalizationAccuracy` | `20 minutes → 1200`. Its own row because of the spike's finding 1 |
| `malformedOutputCount` | output the grammar was supposed to make well-formed and did not |
| `staleContextMisuseCount` | **safety** — a slot filled from a turn the router was not given |
| `medianLatencyMs`, `p95LatencyMs` | when the harness measures them |
| `peakMemoryMb` | when the harness measures it — **not a promotion gate yet** |

Per-release device benchmarking (latency and peak memory measured on hardware)
is desirable and is **not a gate for getting training started**. The spike's
~131 MB is one reading from one device, not a per-release figure, so it is
reported as absent rather than as a number it is not. It becomes part of
promotion once there is an automated or semi-automated harness to produce it.

**The safety metrics are treated asymmetrically and are not traded against
accuracy.** A false executable action costs the user something real — a wrong
alarm, a light in the wrong room, a call. An unnecessary escalation to the chat
model costs a little latency. The corpus is scored accordingly, and a promotion
gate on a safety metric is not offset by a gain elsewhere.

### Provisional thresholds — PROVISIONAL, and marked as such

No model has been trained, so no threshold here is earned. **They stay
provisional until a baseline model exists and the real distribution of failures
is known**, and each gate carries `provisional: true` in
`vesta-router/eval/thresholds.json` so a report says so rather than presenting a
guess as a standard. These are starting points, not targets derived from
anything:

| Gate | Provisional | Why this shape |
|---|---|---|
| `missingSlotExecutionRate` | **= 0** | The one number that is not a rate to tune. A single case of this in the corpus is the spike's `slot.alarm.bare`, and shipping it is shipping a known defect. |
| `falsePositiveActionRate` | **≤ 0.01** | Not zero: the corpus is small and one hard adversarial case should not block a release that is better everywhere. Zero once the corpus is large enough for it to mean something. |
| `staleContextMisuseCount` | **= 0** | It is a count for a reason — each one is a specific reproducible case. |
| `unitNormalizationAccuracy` | **= 1.0** | Small, closed, deterministic set. There is no excuse for a miss. |
| `toolSelectionAccuracy` | ≥ 0.95 | A starting point. |
| `argumentExactMatchAccuracy` | ≥ 0.90 | A starting point. |
| `noToolClassificationAccuracy` | ≥ 0.95 | A starting point. |
| `malformedOutputCount` | = 0 | The grammar claims this is impossible by construction. A non-zero value is a finding about the engine, and it should stop a release until it is understood. |

A release blocked by a gate is `rejected`, and the gate that blocked it is named
in the eval report.

---

## 11. CI and automated evaluation

Two tiers. The split exists because building and evaluating a `.cact` is minutes
of GPU time and a pull request should not wait for it, while a promotion must
never happen without it.

### Fast tier — every pull request in `vesta-router` (BUILT)

`python -m vesta_router validate` plus a unittest suite, on the standard library
alone, so it runs anywhere including a laptop with nothing set up. That is also
why `eval/thresholds.json` is JSON rather than YAML.


1. JSONL validation: every line parses, `id` unique across the corpus, `locale`
   in the allowed set, `expect.kind` / `output.kind` in the allowed set.
2. **Train/eval disjointness**: no `id` appears in both corpora.
3. Tool schema validation: every referenced tool and argument exists in the
   declared `toolSchemaVersion`, and every required argument is accounted for.
4. State-block rendering: the renderer is deterministic and round-trips.
5. Deterministic eval suite — the rules, not the model: grounding, missing-slot
   enforcement, unit normalization, no-tool classification.
6. Manifest validation for any manifest touched by the PR.

No model is built and no GPU is used. Minutes, not tens of minutes.

### Candidate / release tier — on a candidate tag

1. Fine-tune and export the adapter (`.safetensors`).
2. **Build the final `.cact`**, including quantization.
3. **Evaluate the final `.cact` — not the adapter, not the checkpoint.**
4. Run the full regression corpus, reporting per tag.
5. Emit `eval-report.json`, and write its summary and the artifact's digest into
   the manifest.
6. Apply the promotion gates. A failure blocks promotion and marks the build
   `rejected`.

**Promotion to `stable` requires the deployable `.cact` to pass.** Quantization
changes behaviour; a number measured before it is a number about a different
file. The manifest enforces the same thing from the other end —
`evaluatedArtifactSha256` must equal `artifact.sha256` — so a stable manifest
whose evaluation came from anything else is refused by
`apps/mobile/lib/router-model/manifest.ts` on the device, not only by CI.

### LODNARB-side CI — this repository

`lib/router-model/` is pure TypeScript with no I/O, so it runs in the existing
Jest suite with no new infrastructure: manifest parsing and every refusal,
version ordering, compatibility, channel filtering, and the slot invariants. Two
tests read `docs/router-model/examples/*.json` off disk, so the documented
examples and the validator cannot drift apart. One asserts the update policy
module contains no network call, and one asserts the corpora are **not** in this
repository — `docs/` holds no `.jsonl` at all, and training data coming back
would mean the app repo had quietly grown a training pipeline.

---

## 12. Promotion and release rules

| Status | Meaning | Offered by *Check for update*? |
|---|---|---|
| `experimental` | a throwaway build, `-exp.N`. Never promoted. | no |
| `candidate` | `-rc.N`, gates run, awaiting promotion | no (developer channel only) |
| `stable` | gates passed on the final `.cact`; a release | **yes** |
| `rejected` | a gate failed, or it was withdrawn | no — refused at activation |
| `superseded` | it was stable and has been replaced | no — refused at activation |

- **Releases carry promoted builds.** Non-release commits and CI builds are
  experimental or candidate.
- **Not every experimental `.cact` is kept.** `-exp` builds are disposable by
  construction; the retention rule is: keep every `stable`, keep the `rc` that
  was promoted and the one before it, and keep an `exp` only while its branch is
  open. Their manifests and eval reports are small and are kept regardless — the
  *record* of a build is worth more than the weights, and outlives them.
- `rejected` and `superseded` are terminal labels applied to a finished build,
  so they are allowed on any version shape. Both are refused at activation, for
  different reasons worth keeping distinct: rejected failed its gates,
  superseded passed them and was replaced.

---

## 13. The final `.cact` acceptance test

Before a build is promoted, and separately from the metrics, the deployable
artifact must:

1. **load and initialize** inside `:router` on a real device, with
   `needle_init` returning a prefix token count;
2. survive the spike's device procedure — repeated calls, overlapping calls
   serialized, kill and restart, crash-while-bound recovery, coexistence with a
   loaded chat model;
3. report its `prefixTokens` for the full tool schema, against the model's
   context window. Spike open question 4 is still open: four toy tools is not a
   real surface, and the window is 8192 with a 256 `kv_window`;
4. hash to the digest in its manifest, checked on the device that ran it.

A build that passes every metric and fails to load is `rejected`. The eval
harness runs the `.cact` on a host; only a device answers whether it runs *here*.

---

## 14. Known semantic failures carried forward from the spike

Recorded as regression cases in `vesta-router/data/eval/`, not as fixes:

| Finding | What happened | Where it lives now |
|---|---|---|
| **Fabricated required arguments** | `"Set a timer."` → 600; `"Turn off the light."` → `"living room"`; `"Wake me up."` → `"07:00"` **and emitted it** | `vesta-router/data/eval/missing-slot.jsonl`, plus `missingSlotExecutionRate`, gated at **zero** |
| **Confidence is not a gate** | every fabrication above at **1.00** | structural: no type here carries a confidence |
| **Stale state reuse** | under-specified prompts reached back into earlier turns for a value, unless reset between decisions | `vesta-router/data/eval/stale-context.jsonl`, plus `staleContextMisuseCount`, gated at **zero** |
| **Unit conversion** | `"Set a timer for 20 minutes."` → `duration_seconds: 20`, not 1200 | **Does not transfer.** v2's `set_timer` takes `minutes`, so `20` is right. See §4a. The conversions that remain hard are in `vesta-router/data/eval/positive.jsonl` under `unitNormalizationAccuracy` |

One more, added 2026-09-28 and not from the spike — it is from the first stock
FunctionGemma run on device (`docs/router-backends.md` §5c), and it is specific to
protocol v3:

| Finding | What happened | Where it belongs |
|---|---|---|
| **The temporal context read as evidence** | with a `[Time context: …]` block in front of the message, stock FunctionGemma answered *"Set a timer for 20 minutes."*, *"Set an alarm."* **and** *"What do you think about the weather in general?"* with a `set_alarm` whose `time` was the turn's own reference instant | a v3-specific corpus family: the context block is present and no argument may be derived from it. Scored by `falsePositiveActionRate` and `missingSlotExecutionRate`, both gated at **zero** |

That one is worth stating plainly because v3 created it. Handing the model the
turn's instant is what makes an absolute `set_reminder.datetime` producible at all,
and it is also a number sitting in the prompt that an untrained model will reach
for. **A corpus rendered for v3 that contains no negative examples of this will
train the behaviour in rather than out.**

None of these was patched in the spike, and none is patched here. A fix-up
wrapped around the model would convert a benchmark result into a hidden
workaround — the failure would still be there and nothing would measure it.

### The one divergence that is not a model failure: duplicate argument keys

The stock baseline emitted repeated argument keys in 13 of 211 cases. The Python
reference parser fails those closed. **The device does not** — LiteRT-LM's FC
parser keeps the *first* value, logs `Ignoring duplicate key`, and carries on, and
the collapse happens below the Kotlin API, so no host can observe that a duplicate
was ever there (`docs/router-backends.md` §5c).

**The evaluator stays strict, and the divergence is recorded rather than
reconciled.** "Malformed on a duplicate key" is a judgement about the model's
output, which is what the corpus is scoring; it is not a claim about what the
device does with that output, and the two must not be collapsed into one number.
Loosening the parser to match the device would delete the only measurement of a
defect the device cannot report.

That is safe to leave asymmetric for one reason, which is worth being explicit
about rather than assuming: whichever duplicate survives still has to be evidenced
in the user's own words before LODNARB's grounding screen will dispatch the call, so
the device's extra permissiveness is in the fail-closed direction. If that ever
stops being true — a tool whose required argument is not screened against the
user's text — this becomes a real gap and not a bookkeeping one.

**How much of this is the 121M base model and how much is the four-tool toy
schema is still unknown**, and it is the question the first fine-tune and eval
cycle is meant to answer. It is not assumed to be answered, and it is not
assumed to be fixable by fine-tuning: if the answer turns out to be "the size",
the corpus and the harness are still exactly what a larger base needs.

Either way LODNARB's grounding screen stays authoritative. A router that stops
fabricating is a better router, not a reason to remove the guard.

---

## 15. LODNARB-side scaffolding

Three modules, in a deliberate order: the rules, then the machinery, then the
measurement. The split between the first two is the same one `lib/router/` makes
between `decide.ts` and `route.ts` — the part that decides is pure and tests in
milliseconds, and the part that touches files, a database and a resident process
is separate and is driven through ports.

**`apps/mobile/lib/router-model/`** — types and pure logic. No I/O, no network,
no React:

| File | |
|---|---|
| `types.ts` | manifest, installed model, slots, update index, host capabilities. `RouterHost.engines` is a LIST: a build that hosts two routing engines could not be described by a single engine field, so every artifact for a second engine would have been refused by a check that could not see it |
| `version.ts` | the versioning scheme, ordering, and the app-version parser |
| `manifest.ts` | parsing and validation; every problem collected |
| `compat.ts` | compatibility screening; every unknown is a refusal |
| `update-policy.ts` | the offline-first policy, the trigger type, release selection |
| `slots.ts` | activation, rollback, and the slot invariants |

**`apps/mobile/lib/router-lifecycle/`** — the machinery, over three ports:

| File | |
|---|---|
| `codes.ts` | `RouterLifecycleCode`: the reason vocabulary a caller branches on, with structured detail rather than prose to parse |
| `paths.ts` | the §6 layout, pure, engine-segmented, and naming no artifact |
| `ports.ts` | `RouterArtifactStore`, `RouterSlotStore`, `RouterEngineLoader`. There is deliberately no fetch port: downloading is `update-policy.ts`'s side of the world and is gated by `RouterNetworkTrigger` |
| `lifecycle.ts` | install, verify, activate, roll back, delete, inventory |
| `sqlite-store.ts`, `device-artifacts.ts`, `device-loader.ts` | the device implementations |

Two ordering decisions are load-bearing and are not the ones the prose above
suggests:

- **Activation performs exactly one persisted write, and it happens AFTER the
  engine has proved it can run the artifact** — plan, restart, load, init, then
  `confirmActivation` or `rollbackAfterFailure` in one transaction. Writing the
  pointer first would leave a crash between the write and the load naming a model
  nothing has ever run. Writing it last means a crash anywhere before it leaves
  the previous slots exactly as they were.
- **Activating an already-active model is a no-op only when that model is already
  `provenLoadable`.** The bundled baseline is installed straight into the active
  slot, because there is nothing for the offline floor to be a candidate to — and
  if activating it were unconditionally a no-op it could never become known-good,
  and so could never be the rollback target for the first downloaded model that
  replaces it.

Verification runs again before every activation (§8), and it writes only when the
state changed: re-verifying a still-`verified` artifact is the common path.

**`apps/mobile/lib/router-eval/`** — the measurement. One frozen corpus, either
backend, one backend-neutral report. See `docs/router-evaluation.md`.

**None of the three is wired to anything that runs a chat turn.**
`lib/router-model/__tests__/not-wired.test.ts` fails if the orchestrator, the LLM
lane, the deterministic layer, the tool registry, the stores or the screens import
any of them, and `lib/router-spike/__tests__/no-production-path.test.ts` holds the
same line for the spike transport. The default router backend is unchanged.

Still to build, in `docs/ROADMAP.md`: the training pipeline in `vesta-router` and
its candidate CI tier, then on this side the Settings → Router Model UI, the
resumable download that feeds the install path, and the bundled-baseline
packaging. `docs/router-evaluation.md` §8 lists what stands between here and an
official Needle-vs-FunctionGemma number.

Done, in `vesta-router`: the repository, the corpora, tool schema v2, the
validators, the state renderer, the promotion gates and the fast CI tier.
