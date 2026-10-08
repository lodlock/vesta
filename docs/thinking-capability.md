# Thinking / reasoning capability detection

**Current.** How Vesta decides whether an installed model has a distinct
thinking/reasoning channel, what evidence that decision is allowed to rest on,
and what it deliberately does not claim.

This feature **changes no generation behaviour.** Nothing here enables or
disables thinking, selects a model, orders a fallback lane, or alters the
request pipeline. `enableThinking` is still set in exactly two places and by
exactly the same rules as before (the assist surface passes `false`, memory
extraction passes `false`, chat leaves it undefined). What this adds is a
truthful answer to "does this model reason?", available **before** the model is
run wherever the artifact says so, and surfaced where a user chooses a model.

---

## 1. Metadata sources audited

| Source | Available to the app? | What it establishes |
|---|---|---|
| **GGUF embedded chat template** (`tokenizer.chat_template`, and `tokenizer.chat_template.<name>` variants) | **Yes, pre-run.** `loadLlamaModelInfo(path)` → llama.cpp's `lm_gguf_init_from_file`, which reads header + metadata KV and allocates no tensor data. Every KV key comes back verbatim as a string. Already called by `validateGguf` on every import and every completed download — the answer was being read and discarded | The strongest evidence there is: model-authored, exact, and about the bytes on disk |
| **GGUF tokenizer vocabulary** (`tokenizer.ggml.tokens`) | **No.** llama.rn's `loadLlamaModelInfo` passes a skip list — `tokens`, `token_type`, `merges`, `scores` — so the vocabulary cannot be scanned for a `<think>` special token before a load | Nothing. Stated here so nobody assumes a token scan happens |
| **QAIRT bundle `tokenizer_config.json`** | **Yes, pre-run.** A bundle keeps its tokenizer beside the weights; the HuggingFace `chat_template` lives in `tokenizer_config.json`, which `npu-bundle.ts` already treats as the file that makes the chat template work (its absence is a named warning). Small JSON; the multi-GB shards are never touched | Same strength as a GGUF template, for the one lane that embeds none |
| **QAIRT bundle `metadata.json` / graph metadata** | Readable, but says nothing about reasoning. Context length comes from here and cannot be configured; there is no reasoning field | Nothing |
| **Curated catalog** (`CURATED_THINKING` in `lib/models/catalog.ts`) | **Yes, static and offline.** Keyed by `hfRepo`, lowercased, for the repos Vesta itself ships | Authoritative about a *repo*. Below the artifact's own template, which describes a *file* |
| **`InstalledModel.chatTemplate`** | Exists on the row and is an **override** the user/importer may supply. Written by nothing today (`finalizeModel` COALESCEs a null into it) | Nothing yet. If a path ever starts writing it, it is a template and `analyzeChatTemplate` reads it the same way |
| **HuggingFace repo metadata** (`config.json`, the repo's own `tokenizer_config.json`, model-card fields) | **Not available, and deliberately not added.** `hf-client.ts` fetches the `.gguf` tree and an LFS oid, nothing else | Would cost an outbound request for an answer the downloaded GGUF already carries — and carries *better*, because the embedded template belongs to the exact file on disk rather than to whatever the repo's main branch says today. There is no `repo-metadata` evidence source for that reason, not by omission |
| **A successful generation's own output** | **Yes, post-run.** A matched, non-empty reasoning block in text a real turn produced | Runtime-confirmed, scoped to one artifact on one device |
| **The artifact's file name** | Yes | **Nothing.** Carried as `weak: true` and never decides a state. See §5 |

---

## 2. Capability state model

Four states (`ThinkingCapability` in `lib/models/thinking-capability.ts`):

| State | Means | Badge |
|---|---|---|
| `CONFIRMED_THINKING` | The chat format expresses a reasoning channel with no switch to turn it off, **or** a real generation produced one | **Thinking** |
| `OPTIONAL_THINKING` | The chat format carries a reasoning channel *and* a variable that enables or disables it. The Qwen3 hybrid shape, and the state in which Vesta's own `enableThinking` is meaningful | **Thinking optional** |
| `CONFIRMED_NON_THINKING` | A chat template **was read** and expresses no reasoning channel at all | none |
| `UNKNOWN` | Nothing readable said either way | none |

**The naming was kept as specified.** The four names map cleanly onto what the
evidence can actually distinguish, and the one nuance worth stating is a
limitation rather than a missing state:

> `CONFIRMED_NON_THINKING` means *this model has no dedicated thinking mode in
> the format Vesta drives it with.* It is **not** a promise that the weights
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
- `curated-metadata` — Vesta's own catalog, for a repo Vesta ships
- `observed-generation` — a real reasoning block, on this device, for this artifact
- `filename-heuristic` — the file name. Always `weak`, decides nothing

---

## 3. Detection precedence

Highest first. Each step exists because the one below it can be wrong in a way
this one is not.

1. **A structural POSITIVE** — the artifact's own chat template expressing a
   reasoning channel. Model-authored, exact, about the bytes on disk.
   A **switch outranks a marker**: a template carrying both is the hybrid shape
   and resolves to `OPTIONAL_THINKING`. Reporting Qwen3's template as always-on
   would make Vesta's own `enableThinking: false` look like it was fighting the
   model.
2. **A runtime OBSERVATION.** It outranks a structural *negative*, because a
   negative is an inference from absence while an observation is a thing that
   happened. It never downgrades a positive: seeing reasoning on a model whose
   template says `OPTIONAL` leaves it `OPTIONAL`, which is what it is.
3. **CURATED metadata** — authoritative, but about a repo rather than a file.
4. **A structural NEGATIVE** — a template that was read and carries nothing.
5. Nothing → `UNKNOWN`. A weak item never enters this list at all.

**Disagreement is recorded, never dropped.** When a step that did not decide
contradicts the state, `ThinkingCapabilityReport.conflict` names both sources
and says which one decided. The two cases that actually arise are a curated
claim contradicted by the artifact's own template, and a template saying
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

A marker whose only occurrences are a template **stripping** reasoning out of
prior assistant turns still counts as `CONFIRMED_THINKING` when there is no
switch: a template only strips what its model emits.

---

## 4. Pre-run vs only-after-runtime

**Knowable before the model is ever loaded:**

- `llama_cpp` and `geniex_llama_cpp` GGUFs — the embedded chat template, read
  through `loadLlamaModelInfo`. No context, no weights in RAM, no generation.
- `qualcomm_npu` bundles — `chat_template` in the neighbouring
  `tokenizer_config.json`.
- Curated knowledge for a repo Vesta ships.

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

**Migration 12.**

### `models.thinking_capability` — the pre-run record

A JSON `ThinkingStructuralRecord` (`v`, `scopeKey`, `derivedAt`, `evidence[]`,
`probeError`). Re-derivable at any time, so it is on the row.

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

- **Badge** (`components/ThinkingBadge.tsx`): rendered **only** for
  `CONFIRMED_THINKING` ("Thinking") and `OPTIONAL_THINKING`
  ("Thinking optional") — the set is the exported `BADGED_CAPABILITIES`, and the
  component reads the *resolved capability*, never the evidence items, so a weak
  file-name hint cannot put a badge on screen by any route.
  - "No thinking mode" on every ordinary instruct model is noise, and the
    phrasing reads as a shortcoming rather than as a fact about a chat template.
  - A badge on `UNKNOWN` would be a claim about a model nothing has examined.
- **Detail line** (`describeThinkingCapability`): shown for **all four** states,
  because it is the place with room for the qualifier that makes "No thinking
  mode" and "unknown" honest. It names the state, the evidence source, the exact
  detail (which GGUF key, which file, which switch or marker), and any conflict.
  An `UNKNOWN` with a probe error says what the error was.
- **Where**: the Models screen's curated card and installed row (under
  `Provenance`), and the Fallback profile screen's Selected / Recommended /
  candidate rows.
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

The report hangs off the **option**, not off `FallbackSelection`:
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

## 10. Files

| File | What it is |
|---|---|
| `lib/models/thinking-capability.ts` | **Pure.** The states, the provenance vocabulary, template analysis, the marker/switch lists, the observation predicate, the scope key, the record envelope and the precedence. No imports, no clock, no I/O — asserted |
| `lib/models/thinking-probe.ts` | The readers: GGUF metadata (injected, defaulting to `validateGguf`) and a bundle's `tokenizer_config.json` |
| `lib/models/thinking-observed.ts` | The one producer of a runtime observation, and its five refusals |
| `lib/storage/thinking-evidence-store.ts` | The `thinking_evidence` table |
| `lib/models/catalog.ts` → `CURATED_THINKING` | Vesta's own per-repo knowledge |
| `components/ThinkingBadge.tsx` | The badge, for two states only |
| `lib/models/__tests__/thinking-capability.test.ts` | The core and the probe |
| `lib/models/__tests__/thinking-observed.test.ts` | The recorder, including the physical Qwen3 1.7B turn |
| `lib/models/__tests__/thinking-fallback.test.ts` | Ranking unchanged; no scope leakage |
| `components/__tests__/ThinkingBadge.test.tsx` | Badges render only from the supported states |
