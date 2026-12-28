# Thinking / reasoning capability detection

**Current.** How LODNARB decides whether an installed model has a distinct
thinking/reasoning channel, what evidence that decision is allowed to rest on,
and what it deliberately does not claim.

Detection **changes no generation behaviour**: nothing here selects a model,
orders a fallback lane, or alters the request pipeline, and model ranking is
asserted unchanged. What it adds is a truthful answer to "does this model
reason?", available **before** the model is run wherever the artifact says so,
and surfaced where a user chooses a model.

One thing now does reach a generation, and only where the user asks for it:
**a per-model ON/OFF choice for a model whose reasoning channel is switchable**
(§10). It is `null` by default, and `null` sends nothing at all — so a user who
never touches it is served exactly the prompt they were served before.

---

## 1. Metadata sources audited

| Source | Available to the app? | What it establishes |
|---|---|---|
| **GGUF embedded chat template** (`tokenizer.chat_template`, and `tokenizer.chat_template.<name>` variants) | **Yes, pre-run.** `loadLlamaModelInfo(path)` → llama.cpp's `lm_gguf_init_from_file`, which reads header + metadata KV and allocates no tensor data. Every KV key comes back verbatim as a string. Already called by `validateGguf` on every import and every completed download — the answer was being read and discarded | The strongest evidence there is: model-authored, exact, and about the bytes on disk |
| **GGUF tokenizer vocabulary** (`tokenizer.ggml.tokens`) | **No.** llama.rn's `loadLlamaModelInfo` passes a skip list — `tokens`, `token_type`, `merges`, `scores` — so the vocabulary cannot be scanned for a `<think>` special token before a load | Nothing. Stated here so nobody assumes a token scan happens |
| **QAIRT bundle `tokenizer_config.json`** | **Yes, pre-run.** A bundle keeps its tokenizer beside the weights; the HuggingFace `chat_template` lives in `tokenizer_config.json`, which `npu-bundle.ts` already treats as the file that makes the chat template work (its absence is a named warning). Small JSON; the multi-GB shards are never touched | Same strength as a GGUF template, for the one lane that embeds none |
| **QAIRT bundle `metadata.json` / graph metadata** | Readable, but says nothing about reasoning. Context length comes from here and cannot be configured; there is no reasoning field | Nothing |
| **A GGUF's own identity metadata** (`general.basename`, `general.name`, `general.base_model.0.name`, `general.base_model.0.repo_url`) | **Yes, pre-run.** Same `loadLlamaModelInfo` read as the template, same call, no second native read | WHICH published model this artifact is, as its converter wrote it. Resolved against `UPSTREAM_VARIANTS` — see §3a. It is what lets a local `.gguf` import with no `hfRepo` be identified exactly |
| **A bundle neighbour's `_name_or_path`** (`tokenizer_config.json`, `config.json`) | **Yes, pre-run, opportunistically.** Read in the same pass as the bundle's template; absence is the normal case and is not an error | The same: which published model the export was made from |
| **Published-variant table** (`UPSTREAM_VARIANTS` in `lib/models/upstream-variants.ts`) | **Yes, static and offline.** Keyed by the exact published model name, with each row's `source` naming the publisher page it was read from | What the PUBLISHER says about that exact variant's reasoning channel. Replaced the old `CURATED_THINKING`, which was keyed by `hfRepo` and therefore could answer for neither a QAIRT bundle (no repo) nor a repacker (repo name ≠ model name) |
| **`InstalledModel.chatTemplate`** | Exists on the row and is an **override** the user/importer may supply. Written by nothing today (`finalizeModel` COALESCEs a null into it) | Nothing yet. If a path ever starts writing it, it is a template and `analyzeChatTemplate` reads it the same way |
| **HuggingFace repo metadata** (`config.json`, the repo's own `tokenizer_config.json`, model-card fields) | **Not available, and deliberately not added.** `hf-client.ts` fetches the `.gguf` tree and an LFS oid, nothing else | Would cost an outbound request for an answer the downloaded GGUF already carries — and carries *better*, because the embedded template belongs to the exact file on disk rather than to whatever the repo's main branch says today. There is no `repo-metadata` evidence source for that reason, not by omission |
| **A successful generation's own output** | **Yes, post-run.** A matched, non-empty reasoning block in text a real turn produced | Runtime-confirmed, scoped to one artifact on one device |
| **The artifact's file name** | Yes | **Nothing.** Carried as `weak: true` and never decides a state. See §5 |

---

## 2. Two layers: capability (evidence) and status (what the user is told)

There are **two** state models and keeping them apart is load-bearing.

`ThinkingCapability` is the **evidence** conclusion about an artifact: what its
chat format expresses, and what its publisher says about the exact variant.
`ThinkingStatus` is the **user-facing** answer, derived per lane, and it adds
the one thing a capability can never state — whether *this build, on this lane*
can actually turn the channel on and off.

### 2a. `ThinkingStatus` — the five meanings, derived and never stored

| Status | Label | Means |
|---|---|---|
| `optional` | **Thinking optional** | LODNARB can actually control reasoning on and off for this artifact on this lane: a switch was read from the artifact, the lane carries it, **and** the lane can show the runtime honoured it. This is the only status with a control on screen |
| `observed` | **Thinking observed** | This exact installed artifact **has** physically emitted reasoning on this device, and LODNARB cannot currently control whether it does |
| `capable` | **Thinking capable** | Artifact or publisher evidence says a reasoning channel is supported; this artifact has not been observed using one here; there is no attested control |
| `none` | **No thinking mode** | Exact variant / artifact / lane evidence says it is non-thinking. See the limitation below |
| `unknown` | **Thinking mode unknown** | Evidence insufficient, ambiguous or conflicting |

Three rules hold over the whole type:

- **Capability is not controllability.** A switch in a template is not a switch
  LODNARB can attest.
- **Observation is not controllability.** Seeing reasoning says the model
  reasons, never that it can be stopped.
- **Absence of observed thinking NEVER proves non-thinking.** `none` comes only
  from positive negative evidence, never from "we have not seen it".

Precedence is `optional` > `observed` > `capable` > `none` > `unknown`.
`optional` outranks `observed` because the definition of `observed` says in so
many words that LODNARB cannot control the channel. `observed` outranks `capable`
because one is a thing that happened and the other is a claim about a model.

**Why this layer exists — the QAIRT case, from device evidence.** A Qwen3
bundle's template carries `enable_thinking`, so the capability is
`OPTIONAL_THINKING`; the lane forwards the flag into GenieX's own
`applyChatTemplate`, so the control is offered; and GenieX renders the template
itself and reports nothing back, so nothing in the build can attest that the
flag did anything (`THINKING_SWITCH_LANES[...].attested === false`). Labelling
that model "Thinking optional" is a claim about LODNARB's control that LODNARB
cannot make. It **has** been seen producing a reasoning block on device — which
is a fact — so it reads **Thinking observed**.

**A control is offered only where control can be ATTESTED, which is why
`applied` exists.** `ThinkingSwitchControl.exposed` (draw the control) and
`.controllable` (make the claim) are the same condition on purpose: a value
being passed into a backend is not enough to present the switch as a reliable
user-facing control, so both GenieX lanes render no switch at all
(`blocked: "control-not-attested"`). The plumbing is preserved and reported
separately as `.applied` — "would a stored preference reach the runtime on
this lane" — which is `true` there, and it must never gate a control or a
label. It has exactly two uses: a preference stored before the control was
withdrawn is still applied by `lib/llm/thinking-mode.ts`, so the summary line
and the diagnostics report say so rather than quietly dropping a choice that is
in effect ("Thinking observed · Thinking off"); and a lane being considered for
attestation needs the plumbing demonstrably intact before it is trusted.

The status is **derived, never stored**: a pure function of the capability
report and the backend id. No column, no migration, nothing that can go stale.
An absent backend is an answer and not a default — with no lane named nothing
can attest a switch, so the status cannot be `optional`.

### 2b. `ThinkingCapability` — the evidence layer

Four states (`ThinkingCapability` in `lib/models/thinking-capability.ts`):

| State | Means | Status it feeds |
|---|---|---|
| `CONFIRMED_THINKING` | The chat format expresses a reasoning channel with no switch to turn it off, **or** a real generation produced one | `observed` if an in-scope observation exists, else `capable` |
| `OPTIONAL_THINKING` | The chat format carries a reasoning channel *and* a variable that enables or disables it. The Qwen3 hybrid shape, and the state in which LODNARB's own `enableThinking` is meaningful | `optional` on an attested lane only, else `observed`/`capable` — and on an unattested lane no control is offered either |
| `CONFIRMED_NON_THINKING` | A chat template **was read** and expresses no reasoning channel at all | `none` |
| `UNKNOWN` | Nothing readable said either way | `unknown` |

**The naming was kept as specified.** The four names map cleanly onto what the
evidence can actually distinguish, and the one nuance worth stating is a
limitation rather than a missing state:

> `CONFIRMED_NON_THINKING` means *this model has no dedicated thinking mode in
> the format LODNARB drives it with.* It is **not** a promise that the weights
> never emit reasoning prose.

That sentence is a single exported constant (`CAPABILITY_LIMITS`) and is
concatenated into the evidence detail, so the UI and this document cannot drift.

**There is deliberately no fifth state for a weak signal.** A file called
`Qwen3-4B-Thinking-2507-Q4_K_M.gguf` is a hint and nothing more — a name is
chosen by whoever uploaded the file, and names are already routinely wrong about
quantization (see `pickSpikeGguf` in `geniex-gguf-import.ts`). A name-only
signal is recorded as an evidence item with `weak: true`, shown in the detail
text, and leaves the state at `UNKNOWN`. A fifth state would have made "we read
the model's own template" and "we read its file name" look alike on screen,
which is exactly what must not happen.

### Evidence provenance

`ThinkingEvidenceSource` — every conclusion carries where it came from:

- `gguf-chat-template` — a `tokenizer.chat_template*` key in the GGUF's metadata
- `tokenizer-config` — `chat_template` in a bundle's `tokenizer_config.json`
- `upstream-variant` — the exact published model this artifact is, plus its
  publisher's own statement about that variant (§3a)
- `observed-generation` — a real reasoning block, on this device, for this artifact
- `filename-heuristic` — the WORD "thinking" in the file name. Always `weak`,
  decides nothing. Not to be confused with identifying a whole published model
  name, which is an identity rather than a hint and arrives as
  `upstream-variant`

---

## 3. Detection precedence

Highest first. Each step exists because the one below it can be wrong in a way
this one is not.

1. **A structural POSITIVE** — the artifact's own chat template, where it either
   carries a reasoning **switch** or **opens** a reasoning channel in its own
   generation prompt. Model-authored, exact, and about what will actually be
   rendered for the bytes on disk, which is why nothing overrides it.
   A **switch outranks a marker**: a template carrying both is the hybrid shape
   and resolves to `OPTIONAL_THINKING`. Reporting Qwen3's template as always-on
   would make LODNARB's own `enableThinking: false` look like it was fighting the
   model.
2. **A runtime OBSERVATION.** It outranks the two steps below it because they
   are claims about a model while this is a thing that happened. It never
   downgrades a positive: seeing reasoning on a model whose template says
   `OPTIONAL` leaves it `OPTIONAL`, which is what it is.
3. **The UPSTREAM VARIANT** — which published model this is, from provenance its
   publisher wrote, plus that publisher's own statement (§3a).
4. **A structural NEGATIVE** — a template that was read and carries no reasoning
   construct at all.
5. Nothing → `UNKNOWN`. A weak item never enters this list at all.

**Disagreement is recorded, never dropped.** When a step that did not decide
contradicts the state, `ThinkingCapabilityReport.conflict` names both sources
and says which one decided. The cases that actually arise are a publisher
statement contradicted by the artifact's own template, and a template saying
non-thinking under a model that was observed reasoning.

### What counts as a reasoning construct in a template

- **Marker pairs** (`THINKING_MARKER_PAIRS`, verbatim, also used to match
  generated text): `<think>`/`</think>`, `<|think|>`/`<|/think|>`,
  `<reasoning>`/`</reasoning>`, `<seed:think>`/`</seed:think>`,
  `◁think▷`/`◁/think▷`, `[THINK]`/`[/THINK]`,
  `<|START_THINKING|>`/`<|END_THINKING|>`
- **Other constructs**: `reasoning_content`, `<|channel|>analysis`
- **Switches**: `enable_thinking`, `enable_reasoning`, `reasoning_effort`,
  `thinking_budget`, `thinking_mode`, `add_thinking`, plus a bare `thinking`
  only where it is *used as a variable* (`if thinking`, `thinking is defined`,
  `thinking == false`). Matching the bare word anywhere would turn the sentence
  "Explain your thinking" inside a template into a capability.

### WHERE a marker appears decides what it means — corrected 2026-10-08

This document used to say:

> A marker whose only occurrences are a template **stripping** reasoning out of
> prior assistant turns still counts as `CONFIRMED_THINKING` when there is no
> switch: a template only strips what its model emits.

**That is false for a repack, and it produced a real misclassification.**
`unsloth/Qwen3-4B-Instruct-2507-GGUF` — the file on the device — embeds the
ORIGINAL Qwen3 hybrid template with its `enable_thinking` branch deleted. Read
out of that file's own GGUF header:

- `{%- if '</think>' in content %}`, `content.split('</think>')`,
  `.split('<think>')` and a `reasoning_content` re-render — all of it inside the
  history loop, for a PRIOR assistant turn;
- a generation prompt that is exactly `{{- '<|im_start|>assistant\n' }}`;
- no `enable_thinking` anywhere.

Qwen's own `Qwen/Qwen3-4B-Instruct-2507` template contains **none** of those
strings, and Qwen publishes `Qwen3-4B-Thinking-2507` as a separate model
precisely because this one does not think. So the markers were inherited
plumbing, and "a template only strips what its model emits" was reasoning about
a template nobody wrote on purpose.

The rule now reads the **generation prompt** — the tail the model continues
from, taken from the last mention of `add_generation_prompt` to the end of the
template (`generationPromptRegion`; a template that never mentions it has no
separable generation prompt and the whole template is used, which preserves the
old reading for a format that does not follow the convention):

| Template | Generation prompt | Verdict |
|---|---|---|
| `Qwen3-4B-Thinking-2507` | `'<|im_start|>assistant\n<think>\n'` | **opens** a channel → `CONFIRMED_THINKING` |
| `Qwen3-0.6B/1.7B/4B/8B` | `'<|im_start|>assistant\n'`, then a CLOSED, EMPTY `<think>\n\n</think>` only when `enable_thinking is false` | a switch → `OPTIONAL_THINKING` (the switch decides before position does) |
| `unsloth/Qwen3-4B-Instruct-2507-GGUF` | `'<|im_start|>assistant\n'` and nothing else | **representational only** → decides nothing |
| `Qwen/Qwen3-4B-Instruct-2507` | `'<|im_start|>assistant\n'`, and no marker anywhere in the file | structural **NEGATIVE** |

Two details that are easy to get backwards:

- **An empty closed pair is not an opened channel.** `<think>\n\n</think>` is
  Qwen3's suppression branch — the template saying *do not think*. Counting it
  as "opens" would invert the one case that proves reasoning was switched off.
- **Representational-only is not a negative either.** It comes back as an
  evidence item with `weak: true` and `representational: true`: recorded, shown
  in the detail line, deciding nothing. Turning it into
  `CONFIRMED_NON_THINKING` would be the mirror of the bug being fixed, because a
  format whose MODEL opens its own channel (gpt-oss harmony's
  `<|channel|>analysis`, emitted in the output rather than in the prompt) looks
  identical from here.

So an uncurated, unidentifiable repack of a non-thinking model now reads as
`UNKNOWN` — no badge, and a detail line that says a reasoning-capable format was
found and established nothing — rather than as "Thinking".

### 3a. Which published model is this? — `upstream-variants.ts`

A chat template says what will be **rendered**. It does not say which published
**variant** the weights are, and the two come apart exactly as above. So
identity is a separate, pure module with a separate table.

`UPSTREAM_VARIANTS` is keyed by the publisher's own model name, lowercased, and
every row was established by reading that repo's `tokenizer_config.json` chat
template (counting markers and switches) and its model card, with `source`
naming the page. Three rules:

1. **Exact variants, never families.** `qwen3-4b-instruct-2507` and
   `qwen3-4b-thinking-2507` are two rows with opposite answers, and
   `qwen3-4b` is a third. Nothing matches "qwen3", "4b" or "2507".
2. **Absence means silence.** A model with no row gets no statement, and falls
   through to its own template — better evidence anyway.
3. **A row states a switch only where the publisher has one**, which is what
   keeps a control from being offered for a format with nothing to carry it.

`resolveUpstreamVariant` tries five routes, strongest first, and the first that
resolves wins:

| Route | Read from | Example |
|---|---|---|
| `repo-pin` | `REPO_VARIANT_PINS`, for the repos LODNARB's own catalog ships | `unsloth/Qwen3-4B-Instruct-2507-GGUF` |
| `artifact-metadata` | the GGUF's `general.*` keys, or a bundle neighbour's `_name_or_path` | `general.base_model.0.repo_url = https://huggingface.co/Qwen/Qwen3-4B-Instruct-2507` |
| `hf-repo` | the repo name, derived rather than pinned | `Qwen/Qwen3-4B-Thinking-2507` |
| `runtime-model-name` | the GenieX model manager's own key | `ai-hub-models/Qwen3-4B-Instruct-2507` |
| `artifact-name` | the artifact's published name, matched WHOLE — `hfFile`, then `filePath`, then `displayName` last, because the first two are written by the exporter and the third is the string closest to a human label | `qwen3_4b_instruct_2507-genie-w4a16-snapdragon_8_elite_gen5` |

How it refuses, which matters more than how it matches:

- **Ambiguity resolves to nothing.** Two metadata keys naming different models,
  or two different variants inside one name, return `null` rather than the
  first one read.
- **A shorter match inside a longer one is subsumed**, so
  `Qwen3-4B-Instruct-2507-Q4_K_M.gguf` identifies one model and not also
  `qwen3-4b`.
- **A match followed by a variant qualifier is refused.** `qwen3-4b` is a
  delimited run inside a hypothetical `Qwen3-4B-Instruct-2508`, so a match whose
  next token is `instruct`, `thinking`, `coder`, … or a four-digit release code
  is rejected. What may follow is everything that describes the FILE — a
  quantization, a runtime (`genie`), a chipset, an extension.
- **Separators are normalised on both sides** (`_`, `.`, whitespace → `-`), so
  `Qwen3-1.7B`, `qwen3_1_7b` and the table's own `qwen3-1.7b` are one model.

**The file-name hint and the name ROUTE are different things.** The heuristic
looks for the word "thinking" and would conclude a property; this looks for the
whole exact name of a published model and concludes an identity, whose
properties are then read from the publisher. The first decides nothing, ever;
the second identifies, and the identification is what carries the authority.

**Identity is resolved on every read, never stored.** The record keeps the raw
`provenance` claims; which variant they name is a question about LODNARB's own
table, and a table that gains a row should change the answer for a model already
installed.

## 4. Pre-run vs only-after-runtime

**Knowable before the model is ever loaded:**

- `llama_cpp` and `geniex_llama_cpp` GGUFs — the embedded chat template, read
  through `loadLlamaModelInfo`. No context, no weights in RAM, no generation.
- `qualcomm_npu` bundles — `chat_template` in the neighbouring
  `tokenizer_config.json`.
- **Which published model the artifact is**, for every lane: a GGUF's own
  `general.*` identity keys (the same read as its template), a bundle
  neighbour's `_name_or_path`, the GenieX manager's key, the repo, or the
  artifact's published name — then `UPSTREAM_VARIANTS` (§3a). This is the only
  pre-run answer available for a QAIRT bundle that embeds no template at all,
  and it does **not** pretend a template was read: the probe error stays on the
  record, and no switch control is offered.

**Only answerable after a real generation:**

- Whether the model *actually* emits a reasoning block in practice. A template
  with a reasoning branch is the author's intent, not a measurement.
- Whether QAIRT's own prompt rendering matches the `tokenizer_config.json` that
  shipped beside it. `docs/BUGS.md` records NPU reasoning output as an open
  audit — a literal opening `<think>` has been seen in assistant text, and
  whether a closing tag arrives consistently is not established.
- Anything about a model whose artifact exposes no template at all.

**Not used, though it exists:** llama.rn reports `model.chatTemplates.jinja.*`
and `thinking_forced_open` from `getFormattedChat`. Both require a loaded
context, and metadata already answers the question without one, so neither is
wired. They are the natural source if a *loaded-model* confirmation is ever
wanted.

---

## 5. Storage

Two halves, two stores, because they fail differently — the same split as
`compute_evidence`, for the same reason.

**Migrations 12 and 13.** 12 added `models.thinking_capability` and the
`thinking_evidence` table; 13 added `models.thinking_preference` (§10).

### `models.thinking_capability` — the pre-run record

A JSON `ThinkingStructuralRecord` (`v`, `scopeKey`, `derivedAt`, `evidence[]`,
`provenance`, `probeError`). Re-derivable at any time, so it is on the row.

**`v` is 2.** The bump added `provenance` — the identity claims the artifact
makes about itself, kept RAW. A version bump is also the backfill: a v1 value
reads as no record, `needsThinkingDerivation` finds no record for the row's
scope, and the next `refresh()` re-derives from the artifact. Nothing migrates
the stored JSON, because the thing it describes is still on disk and is cheaper
to read again than to rewrite blind.

An `upstream-variant` item is **never stored**, for the same reason
`observed-generation` is not: storing it would freeze one build's table into a
row. `parseThinkingRecord` drops both.

- **Written unconditionally**, like `trust`: it is a statement about the bytes
  on disk *now*, so a re-derivation that could read nothing must replace a
  previous answer rather than leave it standing. `null` means "nothing is
  claimed", not "keep what was there".
- `finalizeModel` and `finalizeBundle` **clear it**, so a re-download cannot
  inherit the previous file's answer even if the following write fails.
- It can **never hold an `observed-generation` item**; `parseThinkingRecord`
  strips one, so a hand-edited row cannot smuggle a runtime claim in.
- A malformed value, or one from another record version, reads as **no record** —
  never as an answer.

### `thinking_evidence` — the runtime observation

One row per artifact scope, newest retained. Not re-derivable, so it lives apart
from the registry row where a re-derivation cannot overwrite it.

**Only POSITIVE observations are ever written.** Absence of a thinking block
proves nothing: the assist surface asks for no thinking at all, a model may
simply not have reasoned, and a runtime may drop the closing tag. There is no
row shape that means "did not think", and a reader finding nothing learns only
that nothing has been seen.

### The scope key, and why a reinstall inherits nothing improperly

`thinkingScopeKey(model)` =
`[1, backend, artifact, filePath, sizeBytes, sha256, runtimeModelName, tokenizerPath]`,
and null when the path is empty or the size is not positive.

Deliberately **not** `installationIdentity`, which also includes the display
name, the trust level and `createdAt`: what a chat template says is a fact about
the *file*, so renaming a model or running Verify must not discard a conclusion
that is still exactly true.

- **Replacing** a model changes its path, size or digest → new scope → the old
  conclusion is **ignored**, not merely stale.
- A **byte-identical re-download** keeps the scope, and inheriting there is
  correct: same template, same device.
- The bounded limit, stated rather than papered over: a local GGUF overwritten
  in place by a different model of identical size, on a row with **no digest at
  all** (`trust: "unverified"`, which happens only when hashing was unavailable
  at import), keeps its scope. Every other path records a digest.

### Where the record is written from

| Path | How |
|---|---|
| HuggingFace GGUF download | `thinkingRecordFromGgufInfo` off the metadata `validateGguf` already returned, scoped to the finalized row. No second native read |
| Local `.gguf` import | Same, scoped to the inserted row |
| GenieX GGUF import, QAIRT hub pull, QAIRT local import | Derived on the next `refresh()`, which is also the backfill for every row installed before this field existed and the repair for every row whose bytes changed |

`refresh()`'s steady state costs **nothing, not even an await**: once every
`ready` row carries a record for its current bytes there is nothing to derive.
Derivation runs the rows in sequence, never in parallel, and a per-row failure
is swallowed — that row keeps what it had and the rest of the list renders.
The observation read is a **separate action** (`loadThinkingEvidence`), because
`refresh()` is awaited by the NPU install flow and a diagnostics read must not
sit in front of an install.

---

## 6. Runtime evidence: what is recorded, and the five refusals

`observedThinkingBlock(text)` is deliberately **stricter** than `ChatBubble`'s
display parser, which also renders an orphan closing tag so a truncated stream
still shows an answer:

- a **matched pair** is required — an orphan `</think>` means the open was never
  seen, which is a stream artifact, not an observation;
- the content must be **non-empty after trimming** — Qwen3's template emits a
  literal empty `<think>\n\n</think>` when reasoning is switched *off*, and
  reading that as evidence would make the strongest claim out of the one case
  that proves reasoning was disabled;
- **nothing is inferred from prose** — chain-of-thought phrasing with no marker
  is not a dedicated thinking channel.

`recordThinkingObservation` (`lib/models/thinking-observed.ts`) is the only
producer. It refuses on: no reasoning block; no `modelId` in the turn's metadata
(a bare-path caller — the dev benchmark, GGUF validation, the legacy migration —
has no installation to attribute it to); no registry row; no artifact scope; no
installation identity. It is called fire-and-forget from `chat-store` after the
assistant message is persisted, and swallows its own failures: a message the
user is already reading must never fail to persist because a diagnostics write
could not.

It records the run's **own** instant (`generation.generatedAt`), not the clock at
write time, because the write is asynchronous and may land well after the turn.

---

## 7. UI

- **Badge** (`components/ThinkingBadge.tsx`): rendered **only** for the three
  statuses that are a positive claim — `optional`, `observed`, `capable`. The
  set is the exported `BADGED_STATUSES`, and the component reads the *derived
  status* (capability **and** the lane's ability to attest a switch), never the
  evidence items, so a weak file-name hint cannot put a badge on screen by any
  route. `backend` is an optional prop and its absence is an answer: with no
  lane named the badge cannot say "optional".
  - "No thinking mode" on every ordinary instruct model is noise, and the
    phrasing reads as a shortcoming rather than as a fact about a chat template.
  - A badge on `unknown` would be a claim about a model nothing has examined.
- **Detail line** (`describeThinkingCapability(report, backend?)`): shown for
  **all five** statuses, because it is the place with room for the qualifier
  that makes "No thinking mode" and "unknown" honest. It names the status, the
  evidence source, the exact detail (which GGUF key, which file, which switch or
  marker), the controllability sentence, and any conflict.
- **Diagnostics** → *Recent turns*: the loaded model's status, its meaning, its
  evidence source, whether it is user-controllable, whether a stored
  preference reaches the runtime at all (`applied`, which is wider than the
  control), and whether this exact artifact has been seen reasoning before. Read
  at REPORT time from the registry, never during a turn — resolving it needs
  database work that has no business in the request pipeline.
  An `UNKNOWN` with a probe error says what the error was.
- **Control** (`components/ThinkingSwitch.tsx`): three pills — Model default /
  Thinking on / Thinking off — rendered **only** where
  `thinkingSwitchControl` says the value can reach the model (§10). It renders
  `null` for every other case rather than deciding its own existence: a
  component that can be handed a reason and ignore it is a fake control.
- **Where**: the Models screen's curated card and installed row (under
  `Provenance`), and the Fallback profile screen's Selected / Recommended /
  candidate rows **and its saved Preview**. The Preview used to print a name and
  a lane only, dropping the one decision-relevant property the rows spell out;
  it now carries `thinkingStateSummary` — the state, plus the stored ON/OFF
  choice where that choice is in effect — from the same formatter the rows use,
  so a lane's card and the summary cannot describe one model two ways.
- An **embedding model** renders no thinking line at all. It has no chat format,
  so it has no thinking mode to have or lack.

---

## 8. Fallback planner

`FallbackOption.thinking` carries the full report, and
`PlannerInput.thinkingObservations` carries the observations.

**`planModelExecution` never reads either.** Thinking capability is not a
compatibility or quality axis, and admitting or ranking a lane by it would be a
ranking change nobody asked for. `execution-planner-isolation.test.ts` asserts
the planner files mention neither; `thinking-fallback.test.ts` asserts that the
same input with and without thinking evidence produces identical lanes,
recommendations, order, reasons and primary.

`FallbackOption.thinkingPreference` carries the row's stored choice, for the
same reason and with the same constraint.

Both hang off the **option**, not off `FallbackSelection`:
`sameFallbackSelection` walks every key of `selection.model`, so a new key there
would make every profile saved before this change compare unequal and resolve as
Unavailable.

---

## 9. The physical Qwen3 1.7B observation, and what it is NOT

**Observed:** Qwen3 1.7B on ordinary llama.cpp CPU produced a distinct, visible
Thinking section before its answer.

**What that is:** runtime evidence for *that exact installed artifact* on *that
device* — one `thinking_evidence` row, scoped by
`[backend, artifact, filePath, sizeBytes, sha256, …]`.

**What it is not:**

- not a Qwen3 **family** rule. `unsloth/Qwen3-1.7B-GGUF` and
  `unsloth/Qwen3-4B-Instruct-2507-GGUF` are both "Qwen3" and have opposite
  answers, which is why curated knowledge is a per-repo table and never a name
  match;
- not a claim about a **different quantization or backend** of the same model —
  a different GGUF is a different scope key;
- not a claim about **Qwen3 1.7B on the NPU**, which `docs/BUGS.md` records as
  having a severe reasoning/tool loop and whose reasoning output is an open
  audit. The NPU lane gets its own scope and its own evidence, or none.

Structurally, Qwen3 1.7B's template carries `enable_thinking`, so its state is
`OPTIONAL_THINKING` — and the observation does **not** promote that to
always-on. Seeing reasoning on a switchable model is exactly what `OPTIONAL`
predicts.

---

## 10. The per-model thinking switch

The one part of this feature that reaches a generation. It exists because
`OPTIONAL_THINKING` is a real state with a real consequence: the user can decide
whether a hybrid model reasons, and before this they could not.

### What may be offered, and the four conditions

`thinkingSwitchControl(report, backend)` decides, and **all four** must hold.
Each rules out a control that would lie:

1. **the resolved capability is `OPTIONAL_THINKING`.** A thinking-only model gets
   no fake disable, a non-thinking model no fake enable, and `UNKNOWN` nothing
   at all, because nothing was established. (`blocked: "not-optional"`)
2. **a switch is evidenced in THIS ARTIFACT's own chat template** — an evidence
   item from `gguf-chat-template` or `tokenizer-config` carrying `switchNames`.
   A model that is `OPTIONAL` because its PUBLISHER says so — a QAIRT bundle
   identified by provenance whose own tokenizer config exposed no template — has
   nothing here to carry the value. The identity is still honoured for the
   STATE; it just cannot produce a switch, and offering one would be LODNARB
   pretending it read a template it did not.
   (`blocked: "no-switch-in-artifact"`)
3. **the lane passes the value to the model at all.**
   (`blocked: "backend-cannot-apply"`)
4. **the lane can ATTEST what the runtime did with it.** A value that is
   demonstrably sent but whose effect nothing in the build can observe is not a
   control a user can rely on — it is an unverifiable request. Both GenieX
   lanes are in exactly that position, so neither offers the switch; the lever
   is withheld until it can be verified rather than presented with a caveat.
   (`blocked: "control-not-attested"`, and `applied: true` — the one case where
   the two come apart)

### What each lane actually does with it — `THINKING_SWITCH_LANES`

Every entry is a call that exists in this repository, not a capability claimed
on a runtime's behalf:

| Lane | Applies it? | Attested? | How |
|---|---|---|---|
| `llama_cpp` | yes | **yes** | `llm-engine.generate` passes `enable_thinking` into llama.rn's `completion`, which hands it to `getFormattedChat` and so to the Jinja renderer as the template variable of that name. LODNARB's assist surface has driven it as `false` since that surface existed |
| `geniex_llama_cpp` | yes | **no** | `npuGenerate` forwards `enableThinking` to `LodnarbNpuModule.generate`, which calls GenieX's own `applyChatTemplate(messages, tools, enableThinking, addGenerationPrompt)` — the SDK parameter, read out of the AAR |
| `qualcomm_npu` | yes | **no** | the same native call; one `LlmWrapper` serves both GenieX lanes |
| anything else | **no** | no | there is nothing to pass it to, and no control is offered |

**`attested: false` WITHHOLDS the control, and says why.** The GenieX lanes do
apply the flag — the runtime API takes it — but GenieX renders the template
itself and reports nothing about what it did, and QAIRT's reasoning output is
still an open audit (`docs/BUGS.md`). So no switch is drawn there, and the
detail line under the badge says both halves: *"This lane would send it as
`enable_thinking` — GenieX's own `applyChatTemplate(..., enableThinking, ...)`
— but it renders the template itself and reports nothing back, so LODNARB cannot
confirm the runtime honoured it. No reasoning control is offered here until that
can be verified."*

This is a deliberate narrowing from the first version of this feature, which
offered the control on those lanes on the grounds that the value genuinely is
sent. It is not: a switch presented to the user is a promise that flipping it
changes what the model does, and on an unattested lane nothing in the build can
say that it did. The plumbing is kept whole (`appliesSwitch`, `applied`, the
Kotlin call, the per-turn read) so that attesting a lane is a change to one
table entry and a test, rather than a feature to rebuild. **What must still
never be claimed is that QAIRT honoured it.**

### The three values, and why the default is a third one

`ThinkingPreference` is `"on" | "off" | null`.

- `null` — **the model's own default**, and what every row starts at. LODNARB
  sends **nothing** to the runtime, so the template default stands rather than
  LODNARB's restatement of what it believes that default to be. For Qwen3 that is
  reasoning ON; llama.rn's own fallback for an absent value is also `true`, so
  "unset" and "on" behave identically *today* — which is exactly why they are
  kept apart. A template whose default is off would make them differ, and the
  value sent should be the value the user chose.
- `"on"` → `enable_thinking: true`, `"off"` → `enable_thinking: false`.

A two-state toggle would have to pick one as the initial position, which would
silently make every switchable model LODNARB's choice on first render.

### Where it is stored, and where it is read

- **Stored**: `models.thinking_preference` (migration 13), per installed row.
  Read and written through `lib/storage/thinking-preference-store.ts`, not the
  registry: the generation path asks this question every turn and has no
  business loading the installer's `uuid` / `expo-file-system` dependencies. The
  registry still MAPS the column onto `InstalledModel.thinkingPreference` for
  the UI, and both go through one `parseThinkingPreference`, so an unrecognised
  stored value is "no preference" to a screen and to a turn alike.
- **NOT cleared by `finalizeModel` / `finalizeBundle`**, unlike the derived
  record. That clearing exists because a re-download's bytes may say something
  different about the artifact; a user's decision about a model is not retracted
  by re-downloading it. A stale value is inert: it is only ever applied where a
  switch was actually read from the artifact and the lane carries it. Note the
  one consequence of withdrawing the control from the unattested lanes: a
  preference stored on such a row while the control WAS offered is still sent,
  and can no longer be changed from the Models screen. It is reported rather
  than hidden (`applied`, the summary line, the diagnostics report), and
  clearing it silently would be LODNARB retracting a user's choice on its own.
- **Read** by `lib/llm/thinking-mode.ts`, once per turn, for the **LOADED
  session's** model id (`loadedSession().modelId`) — never for the registry's
  `is_active` row. Those come apart, and reading the wrong one applies one
  model's choice to another model's prompt.

### Precedence at generation time

Since 2026-12-28 a choice for the chat or for all chats stands between steps 1 and 2 below, and a limit
can be set (`docs/CONTEXT-AND-THINKING.md`).

`enableThinkingForTurn({ preference, suppressed })`:

1. `suppressed` → `false`. **LODNARB's own policy wins.** The spoken assist
   surface has no room to think out loud and background memory extraction is not
   a conversation; both passed `false` before there was a preference, and a
   user's "Thinking on" must not turn reasoning on inside them. A suppressed
   surface does not even read the row.
2. otherwise the preference, if there is one.
3. otherwise `undefined` — the key is not sent.

The value is read **once per turn** and reused by every generation in it (the
tool-call pass, a read/query tool's second pass, a malformed-JSON retry). A
second pass under a different setting would be a different prompt prefix
mid-answer — and on the assist surface the followup and retry passes previously
sent nothing at all, so a suppressed first pass could be followed by a thinking
one.

### Applying it: no reload, one re-prefill

`enable_thinking` is a **per-completion** parameter, not a load parameter, so
nothing is unloaded and no session is rebuilt. The next message renders a
different prompt, which costs **one re-prefill** of that conversation; turns
after it are ordinary appends again. On QAIRT the stateful session renders only
the tail after its first turn, so a change affects subsequent tails. The control
says this in words ("Applies to the next message; the model is not reloaded, and
the first turn after a change re-reads the prompt once").

---

## 11. Files

| File | What it is |
|---|---|
| `lib/models/thinking-capability.ts` | **Pure.** The states, the provenance vocabulary, template analysis (including the generation-prompt rule), the marker/switch lists, the observation predicate, the scope key, the record envelope, the precedence, and the switch control + turn decision. No value imports, no clock, no I/O — asserted |
| `lib/models/upstream-variants.ts` | **Pure.** The published-variant table, its repo pins, and the five identity routes with their refusals (§3a) |
| `lib/models/thinking-probe.ts` | The readers: GGUF metadata and identity keys (injected, defaulting to `validateGguf`), and a bundle's `tokenizer_config.json` / `config.json` |
| `lib/models/thinking-observed.ts` | The one producer of a runtime observation, and its five refusals |
| `lib/storage/thinking-evidence-store.ts` | The `thinking_evidence` table |
| `lib/storage/thinking-preference-store.ts` | `models.thinking_preference`, read and written without the installer's dependencies (§10) |
| `lib/llm/thinking-mode.ts` | The per-turn decision: the LOADED session's preference, plus the caller's suppression |
| `components/ThinkingBadge.tsx` | The badge, for the three positive **statuses** only |
| `components/ThinkingSwitch.tsx` | The three-way control, rendered only where the value can reach the model |
| `lib/models/__tests__/thinking-capability.test.ts` | The core, the probe, the misclassification, the control and the turn decision |
| `lib/models/__tests__/upstream-variants.test.ts` | Identity: what resolves, and what must not |
| `lib/models/__tests__/thinking-observed.test.ts` | The recorder, including the physical Qwen3 1.7B turn |
| `lib/models/__tests__/thinking-fallback.test.ts` | Ranking unchanged; no scope leakage; the Preview summary |
| `lib/llm/__tests__/thinking-switch.test.ts` | The value reaching llama.rn and the GenieX bridge, and whose preference it is |
| `lib/storage/__tests__/thinking-preference.test.ts` | Persistence, including NULL as a value |
| `components/__tests__/ThinkingBadge.test.tsx` | Badges render only from the supported statuses, and the same artifact badges differently per lane |
| `lib/models/__tests__/thinking-status.test.ts` | The five statuses, the three device cases, and the three rules (capability ≠ controllability, observation ≠ controllability, absence ≠ negative) |
| `components/__tests__/ThinkingSwitch.test.tsx` | The control renders nothing when it cannot be honoured |
