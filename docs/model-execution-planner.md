# Advisory model/backend execution planner

`apps/mobile/lib/models/execution-planner.ts` exports
`planModelExecution(input: PlannerInput): ExecutionPlan`. It is a synchronous,
pure function over snapshots. Its production consumers are the read-only
Diagnostics snapshot adapter and advisory profile composition described below. It writes no registry
or setting, performs no probes or loads, and does not change `selectBackend`,
`routeModel`, activation, chat execution or the local import's “Try anyway”.

## The list of fallbacks (current, 2026-12-28)

This section replaces everything below that speaks of one hop, of four lanes, of a missing hybrid lane
or of BigMoE as no lane.

- **Steps** (`fallback-profile.ts`): GenieX's two lanes where they exist, then NPU only, NPU + CPU, GPU,
  GPU + CPU and CPU. A target is a model, an engine and a unit. `hybrid` means NPU + CPU on `bigmoe`
  and GPU + CPU on `llama_cpp`. What a GGUF can do here comes from `lib/compute/all-ways.ts`,
  whichever engine its entry is on.
- **Recommended order:** the same model in every way except GPU + CPU, then one smaller model in the
  same order: a smaller member of the family, otherwise the largest model with a smaller file.
  Expert models, and NPU modes of a model nobody has tested, are only offered.
- **The user's list** (`mode: "custom"`) has the same two rounds (`custom`, `customThen`). `mode: "off"`
  switches fallbacks off. Older saved lists are read as they are.
- **Going on** (`fallback-executor.ts`, `goOn`): after a failure without any output, of an eligible
  class, the next step behind the failed one runs. NPU only is also tried after NPU + CPU. No target
  runs twice, every step passes `fallbackTransitionDecision`, and `askBeforeFallback` asks each time.
  A stall is still the user's decision.
- **Memory first:** a session must have a receipt. A load that failed must have left nothing
  (`lib/llm/holds-nothing.ts`): the NPU engine's process has ended, or llama.cpp holds no model.
  GenieX cannot prove that, so a failed load there ends the run.
- **A primary that does not load** enters the list under the same proof (`preparation.attempted: true`).
- **Records:** `fallback` is the first step, `further` the ones after it, `recoveryHops` the user's.
- **Unchanged:** a session that a fallback opened is kept for the next messages and gets no automatic
  fallback of its own. The assistant overlay has no fallback, because it shows no output as it comes.
- **Not enough memory** counts as a reason to go on only when more is free than the next file is long.

## Inputs and result

- `installed`: existing `InstalledModel` rows, not catalog/download candidates.
- `requestedModelId`: an installed-row id, or `null` for no request. A missing id is reported explicitly;
  other runnable rows remain `unclassified`, not invented replacements.
- `device`: the existing `DeviceCaps.totalRamMb` hint.
- `npu`: existing `NpuReadiness` build/probe/runtime/chipset/version facts.
- `geniexCompute`: explicit per-row/per-unit capability evidence, with status
  and provenance/refusal text. Absent evidence is unknown. Conflicting reports
  fail conservatively. Supported target units are pinned `npu`, `gpu`, `cpu`;
  hybrid is intentionally not represented as an NPU plan.
- Optional `llamaCpp`: runtime availability/refusal (otherwise LODNARB's bundled
  CPU runtime is considered available, as its existing backend reports).
- Optional `budgets`: caller-supplied backend/unit parameter-size practicality
  limits and explanations. No built-in parameter threshold or universal model
  ladder. These are planning inputs, not settings or compatibility gates.

The result contains the requested identity/found flag, ordered `candidates`,
and ordered `excluded` entries with refusal codes/text and the full candidate.
Every candidate carries installed id/name, logical identity and its source,
artifact, existing backend id, compute target, known parameter size/source,
relationship to the request, relative size, practicality, override requirement
and recorded decision, explanations and a lexicographic ranking vector.
These describe predicted admission/configuration, not successful native load
or attested execution. The planner does not stat files or verify integrity;
those checks remain owned by the existing activation/load paths.

## Candidate boundaries and admission

QAIRT rows produce only QAIRT/NPU plans and use `checkNpuCompatibility` with
installed admission. A refusal is kept with its reason. The planner compares
without and with the row's existing `chipsetOverride` to explain whether the
override is required; it never enables or persists one. SM8850 and SM8850-AD
remain distinct, with no new aliases or compatibility relaxation.

GenieX-owned GGUF rows require their `runtimeModelName`, a ready runtime and
explicit compute evidence. The current probe reports runtime readiness, not a
per-model HTP/GPU support matrix; readiness alone cannot manufacture those
candidates. Unsupported quant/device reports can exclude a unit while allowing
another. Ordinary GGUF rows produce only llama.rn/CPU plans. Backend ownership
is preserved even when another runtime understands the format: no manager
registration is invented, and a refused GenieX row never silently gains a
llama.rn plan. QAIRT and equivalent GGUF must be separate installed rows.

`canActivate` supplies existing ready/primary eligibility. Trust is labelled,
not a new gate. Known larger members of the requested family are excluded from
fallback scope. Other families/unknown relationships remain clearly
`unclassified`; they are not certified weaker or equivalent.

## Ranking

In order, the ranking vector compares:

1. Practical/unknown-cost candidates ahead of known impractical ones. Existing
   `ramFit(minRamMb, totalRamMb)` and supplied per-backend budgets determine this.
   A smaller CPU model can therefore precede an impractical requested CPU model.
   Unknown RAM or unknown size under a size budget remains explicitly unknown.
   Impractical rows are marked and demoted, not made incompatible.
2. Requested installed row, equivalent logical model (alternate artifact/quant
   representation or another equivalent installed row), known smaller member of
   the same family, then unclassified candidates.
3. Descending known parameter size among smaller members of the requested
   family. Parameter count is a relative size proxy, not a quality benchmark.
   No ordering by guessed strength or cross-family quality.
4. QAIRT/NPU, GenieX llama/HTP NPU, GenieX GPU, then CPU. GenieX CPU and llama.rn
   CPU tie on compute preference; stable installed id/backend/unit breaks ties.
5. Codepoint ordering of installed id/backend/unit, independent of locale,
   database enumeration, capability ordering, timestamps or active state.

Model preference/size normally precedes backend preference, while explicit
impracticality precedes both. Later policy composition can use the exposed
evidence, exclusions and ranking without altering registry ownership.

## Logical identity limitations

There is no persisted logical-model id or parameter count on `InstalledModel`.
`planner-identity.ts` reuses the existing `CATALOG.paramsB` for exact HF repo
matches; otherwise it reads one explicit `4B`/`1.7B`-style size token from the
existing repo, runtime key, file or display name. Quant, recorded representation
suffixes and local QAIRT target suffixes are removed from the logical name,
while Instruct, release dates and fine-tune suffixes remain. Export underscores
and display spaces normalize to the same separators. The artifact's target and
runtime cache identity themselves remain unchanged.

This is **name-based equivalence**, not a digest or weights attestation. A repo
basename shared by two publishers, a renamed import, or a truncated local cache
slug can be ambiguous. Source is exposed for diagnostics. Same-sized Base and
Instruct/release variants are not equivalent. Ambiguous MoE active/total size,
E2B-style names and absent size tokens remain unknown; file bytes, quantization
and chipset never become guessed parameter counts.

## Read-only Diagnostics snapshot adapter

`apps/mobile/lib/diagnostics/execution-plan-snapshot.ts` exports:

```ts
gatherModelExecutionSnapshot(readers?: ExecutionPlanReaders): Promise<ModelExecutionSnapshot>
```

With no arguments it reads real current installed rows, device capabilities and
the existing in-memory runtime state. `ExecutionPlanReaders` supplies three narrow
read ports (`installed`, `device`, `runtime`) for focused testing. The returned
snapshot contains `requested` (id/name and `active` or `selected` source), the
exact `input` passed to `planModelExecution`, its unmodified `plan`, full device
and runtime observations, evidence notes and an `unavailableReason`. No timestamp,
locale ordering, random identity or fabricated budgets are added. Snapshot values
are copied so subsequent store/row edits do not rewrite the displayed evidence.
Candidates and exclusions remain in the exact planner order.

### Exact sources and boundaries

| Fact | Read source and interpretation |
|---|---|
| Installed models | `model-registry.listInstalledForDiagnostics()` uses the existing `SELECT` and row mapper over `storage/database.getInitializedDatabase()`. Only `getAllAsync` is exposed. No `getDatabase`, database opening, migrations or legacy backfill. An uninitialized handle or failed SELECT yields an unavailable plan, never a fabricated empty registry. |
| Request | Ready `models.is_active` row, matching the `getActiveModel()` predicate; otherwise an existing non-ready `is_active` row is the selected identity and retains its activation exclusion. There is no separate preferred installed-model setting. `active_model_id` is a write-only recovery breadcrumb and is not read. With no selected row, request and planner requested id are `null`; no model is invented. |
| Device/RAM | `getDeviceCaps()` reads Android `getDeviceInfo()` (total memory, manufacturer/model and raw SoC) and `getFreeBytes()` (filesystem free-space getter). Only `totalRamMb` feeds planner practicality, alongside each installed row's `minRamMb` and existing `ramFit`. Failed DeviceCaps reads preserve unknown RAM. No backend/unit parameter-size budgets exist today; the adapter supplies none. |
| NPU readiness | `useModelStore.getState().npu`: existing `NpuReadiness` build/probe/availability/refusal/version/SoC/chipset-table facts. Diagnostics already establishes this through its pre-existing local readiness step. The adapter itself does not probe, prepare backends, restore compute settings or refresh store/cache state. An unprobed/failed snapshot retains planner refusals. These are process-cached readiness observations, not a new live native test. |
| Backend availability | `backendDiagnostics()` getters. The `llama_cpp` availability/refusal feeds `llamaCpp`; its existing bundled CPU default is preserved if no report exists. Qualcomm readiness feeds its existing gates. Backend availability alone does not certify a particular model/unit. |
| GenieX compute | Successful session observations and SQLite `compute_evidence` rows share exact installation/device/SoC/runtime/mode matching. HTP success additionally requires scoped HTP0 binding without a no-valid-device report. GPU success records the requested GPUOpenCL session; a loaded/pending GPU label alone is insufficient. Matching pinned CPU/HTP loads still supply configuration evidence without confirmation. Hybrid is recorded independently and has no fallback lane. Current scoped compute refusal takes precedence over success history. |
| Activation/runnability | Installed `state` and `role` flow through the planner's existing `canActivate`. Recorded `trust`, `chipsetOverride`, `activationErrors`, `runtimeFault`, `activating` and `unloading` are displayed. Historical activation errors do not become a new permanent incompatibility gate. A current runtime fault is labelled as blocking activation; the unchanged planner does not model runtime-slot cleanup or wait for in-flight operations. |

The adapter performs no activation, loading, inference, downloads, model file
verification/stat, DB mutation or repairs. Its read ports are independent local
reads, not a transaction spanning SQLite and the native runtime. A refresh gives
another advisory snapshot; it does not try any candidate. It does not call
`routeModel`, change ownership, add policy settings or change “Try anyway”.

### Diagnostics presentation

`components/ModelExecutionPlan.tsx` adds **Model execution plan (advisory)** on
every build, independent of the Qualcomm/Hub cards. It has selectable, wrapping
text and no action handlers. It shows the request/source, device and runtime
observations, ordered candidates, and ordered exclusions with refusal code and
reason. Each entry shows name/id, requested/equivalent/weaker/unclassified
relationship, artifact/quant, backend/unit, parameter strength and source,
logical identity/source, practicality/RAM hint, required and recorded override,
original artifact target and manager key, recorded row state/trust and ranking
reason. Original target/cache identities are never replaced by logical names:
Galaxy `SM8850-AD` and generic `SM8850` rows remain visibly distinct.

The “If requested unavailable” line is the same ordered candidate sequence with
that requested row's entries omitted. It does not rerank or execute anything;
the complete original sequence remains visible below it. If there is no request,
other relationships remain unclassified. Empty candidates, unknown compute and
registry read unavailability have explicit text.

`execution-plan-report.ts` supplies the same full text/order to Diagnostics'
shared full report. The clipboard summary contains only request/counts and a
pointer to the complete card/report, keeping installed-model inventories out of
the bounded summary. Existing report delivery remains a separate user action.

## Validation and next step

Focused planner tests cover order, CPU practicality, refusals, unknown strength,
identity preservation and determinism. Isolation tests restrict planner consumers
to the Diagnostics adapter and presentation types and prevent native/storage
runtime imports in the planner. Focused adapter/registry/card tests cover real
row-shaped state, read-only ports/SELECTs, null and selected requests, unknown
HTP/GPU, narrow scoped compute evidence, failures, exact ordering, exclusions,
Galaxy provenance, and deterministic snapshots. TypeScript checks the surface.

Next, review a device's advisory card/full report against its installed rows and
known runtime observations, and design a genuinely per-model/per-unit capability
report plus measured backend practicality inputs. A GPU label or successful
hybrid session is insufficient evidence for those additions. Do not wire automatic
fallback until execution
consent, failures/session cleanup and provenance have their own design. Explicit
canonical logical identity at import/install would improve equivalence without
creating a second installed-model registry.

## User-selectable fallback profile (advisory only)

Settings → Configure Fallback Profile opens `apps/mobile/app/fallback-profile.tsx`.
It reads the existing execution snapshot and writes only `fallback_profile_v1`
in the existing SQLite config table. No chat, activation, backend load, compute
selection or Try anyway caller reads this setting. No automatic fallback runs.

`lib/models/fallback-profile.ts` defines a version-1 profile:

```ts
{
  version: 1,
  mode: "recommended" | "custom",
  custom: { qairt: selection | null, htp: selection | null,
            gpu: selection | null, cpu: selection | null },
  askBeforeFallback: boolean // defaults true; contract defined, execution unwired
}
```

Each selection captures the exact installed UUID, original name, owning backend,
artifact, path, source repository/file, recorded digest/trust, quantization,
target, runtime version, manager key, tokenizer path, bundle file evidence,
recorded chipset override and creation time, plus its pinned compute unit.
There is no logical-name resolution or transfer of an artifact between owners.
QAIRT and HTP have separate rows; different sizes/families can be selected in
each custom lane. CPU may contain either llama.rn CPU or a plausible GenieX CPU
pairing. The UI shows their distinct provenance. There is no hybrid slot.

Custom options reuse planner admission with a null requested ID, so the planner's
stronger-model exclusion relative to the primary does not hide an explicit
custom choice. All state/role, owner/artifact, runtime, strict target/override
and explicit refusal checks remain in force. Recommendation confidence is separate
from Custom selectability. Exactly two planner exclusions may be offered in
Custom, and only because neither is a statement about this device:
`compute-unknown` (nothing has tested this pairing) as Experimental, and
`runtime-unprobed` (nothing has asked the runtime yet this launch) as Pending or,
where exact history exists, Confirmed previously. Every other exclusion remains
unavailable, and neither relaxed code is admitted by the planner or recommended.
The execution planner itself retains its existing positive-evidence admission.
Impractical Custom options remain labelled and are excluded from recommendations.

Each installed model/lane pairing has an explicit capability state:

| State | Meaning | Recommended | Custom |
| --- | --- | --- | --- |
| CONFIRMED | Exact recorded installation successfully generated on this device/runtime/mode, with matching current session or durable evidence. | First confidence tier, subject to existing relationship/practicality policy. | Selectable. |
| SUPPORTED | Authoritative backend structure/admission or matching successful session creation supports the pairing, without exact successful execution here. | Second confidence tier, subject to the same policy. | Selectable. |
| CONFIRMED_PREVIOUSLY | A recorded successful generation for this exact installation, device and mode whose current confirmation is blocked only by a scope field nothing can read yet, or whose scope still matches while the runtime itself is unevaluated this launch. | Never — it is not a current confirmation. | Selectable; shown with the recorded success and the field being awaited. |
| EXPERIMENTAL | Backend can legitimately attempt the pairing; exact model support is untested or uncertain. | Never recommended by default. | Selectable with Experimental / YMMV warning. |
| PENDING | The Qualcomm runtime has not been probed in this process, so the lane has not been evaluated and no execution history for it is readable either. Not a statement about this device. | Never. | Selectable; shown as unevaluated. |
| UNAVAILABLE | Known admission, artifact/owner, registration, runtime-did-not-start or compute refusal. | Never. | Disabled and shown with refusal reason. |

QAIRT retains unchanged strict artifact/runtime/chipset admission, including only
the exact row's previously recorded local import override. Passing admission is
Supported, not Confirmed. Ordinary installed llama.cpp GGUFs are Supported by the
bundled CPU backend without any loaded-session proof; an explicit runtime refusal
still makes them unavailable. The adapter recognizes the production `llama.cpp`
diagnostic ID as well as `llama_cpp`.

Registered GenieX GGUFs require existing runtime readiness. The inspected GenieX
0.6.1 `sdk/src/device.cpp` resolves `npu` to HTP0, `gpu` to GPUOpenCL, and `cpu`
to zero offloaded layers. These are legitimate attempt paths, not a per-model
support matrix. Untested HTP/GPU/GenieX CPU pairings are Experimental. GPU never
becomes Supported or Confirmed merely from a pending/loaded GPU label. Scoped
"no valid devices" or explicit negative compute evidence is Unavailable; unknown
evidence cannot erase a negative. Hybrid has no fallback lane and supplies no
pinned HTP confirmation.

The backend records successful, non-cancelled generation with text and positive
native token count from the loaded session, never the pending selector. Installed
callers carry a detached canonical installation key including recorded byte size,
all prior provenance fields and bundle entries. The native-resolved model path must
match the installed path; the manifest and echoed runtime must declare `llama_cpp`,
and the native echoed compute mode must match the loaded mode. Bare-path or
partial-provenance callers cannot confirm an installed row. HTP also requires
scoped HTP0 binding. Load alone remains configuration evidence. GPU records success
under the requested GPUOpenCL configuration, not operation placement.
`computeAttested` remains false. Files/hashes are not rechecked; undetected external
file modification is outside this recorded-identity claim. No named model or family
is hardcoded as supported.

`ComputeCapability.execution` plus `PlannerInput.geniexEnvironment` remains the
single scoped input to the existing planner/profile confidence logic;
`ComputeCapability.historical` carries a recorded success the current scope does
not contradict and cannot yet confirm, and the planner ignores it for admission.
Durable and session observations both use `compute-evidence.ts` matching rules.
No independent ranker, automatic fallback, activation, QAIRT admission or
Try anyway behavior is added or changed.

### Readiness, observable scope and three-valued comparison — 2026-10-05

Scope comparison answers three things, not two. A field that is **known and
different** is a mismatch and confirmation is never inherited across one. A field
nothing can **read yet** is pending: evidence of neither agreement nor
difference. Everything known and equal is confirmed. `ObservedComputeEnvironment`
therefore carries `string | null` per field and is compared field by field;
the previous all-or-nothing environment check collapsed one unreadable plugin
version into a single "scope incomplete or inconsistent" mismatch, which made
every recorded success read as drift after a restart.

Which fields are readable when is not uniform. The hashed device identity, the
manufacturer/model and Android's `Build.SOC_MODEL` come from the device-info
bridge and need no GenieX. Both GenieX plugin versions — QAIRT's `version` and
`llamaCppVersion` — are unreadable until the one-time native runtime probe has
completed, so a process that has not probed can compare the device half of the
scope and nothing else. The SoC prefers the runtime's own word, falls back to
Android's, and when both are known and disagree no field is treated as
established.

Readiness itself is reported from two sources side by side. `prepareNpuBackend`
caches its result in `npu-ready` and, separately, the awaiting caller writes it
into the model store; the store's initial value is `inBuild/probed/available =
false`, which means "nobody has asked in this process" and not "this device has
no runtime". The read-only `npuReadinessSnapshot()` returns the established
readiness without starting anything, the diagnostics reader prefers it over the
store's copy, and `isNpuBuild()`/`npuProbeHasRun()` are reported beside both so a
disagreement is visible rather than silently pessimistic. `inBuild` — and only
`inBuild` — is reconciled from the native module, because "the bridge was
compiled in" cannot be stale; `probed` and `available` are about this device and
only a completed probe answers them.

The planner distinguishes the two accordingly: `runtime-missing` for a build
without the bridge or a probe that ran and failed, and `runtime-unprobed` for a
bridge that nothing has asked yet. Both still exclude — nothing is admitted on an
unestablished scope — but only the first is a refusal about the device. A cold
start never has to load a model to discover that an exact historical success
exists: the SELECT-only read plus the cached probe is enough, and where the probe
has not run the lane is reported as unevaluated or previously confirmed rather
than ineligible.

Diagnostics prints the scope that decides all of this: durable rows read, both
readiness readings, every scope field with its value and its source, which fields
are not observable yet, and per recorded row whether it is confirmed, pending
(with the awaited fields named) or mismatched (with the differing fields named).

### Measured compute modes on one device — 2026-10-05

One device, one model, reported by the user from a physical build. **Not a
universal rule and not a ranking rule**: nothing in the planner, the profile or
the recording path reads these numbers, and hybrid keeps its own independent
evidence lane.

OnePlus 15 / SM8850, GenieX runtime 2.45, installed ID
`188f5b6f-2579-4321-ad41-e315059beb4c`,
`Qwen3-4B-Instruct-2507-fraQtl-HiFi-Q4_0`:

| Run | Prompt | Generated | TTFT | Prefill | Decode | Session reused |
| --- | --- | --- | --- | --- | --- | --- |
| HTP pinned HTP0, first turn | 1758 | 20 | 1.37 s | 1283 tok/s | 13.4 tok/s | no |
| HTP + CPU hybrid, first turn | 1754 | 48 | 5.49 s | 320 tok/s | 9.79 tok/s | no |
| HTP + CPU hybrid, reused turn | 24 | 25 | 225 ms | 107 tok/s | 6.02 tok/s | yes |
| Adreno GPU (OpenCL), first turn | 1753 | 72 | 7.18 s | 244 tok/s | 18.2 tok/s | no |
| Adreno GPU (OpenCL), reused turn | 26 | 60 | 356 ms | 73.1 tok/s | 17.6 tok/s | yes |
| CPU (GenieX llama.cpp), first turn | 1745 | 20 | 24.2 s | 72.2 tok/s | 13.1 tok/s | no |
| CPU (GenieX llama.cpp), second turn | 1787 | 21 | 24.5 s | 73.1 tok/s | 13 tok/s | no |

On this device and this model, pinned HTP0 prefills far faster than anything else
(1283 tok/s against 320 hybrid, 244 GPU, 72 CPU) while GPU decodes fastest
(18.2 tok/s against 13.4 HTP). Qualcomm documents hybrid as the fast path; this
pairing does not behave that way. No default, ranking rule or recording rule was
changed on the strength of one device, and nothing in the planner reads a
measured number. Each mode's evidence is recorded only under its own scope: HTP
confirms neither GPU nor CPU, GPU confirms neither of the others, and hybrid
confirms no fallback lane at all.

**These are latency observations, not practicality inputs.** See the practicality
note below: the planner has no measured-budget input and none is invented from
these numbers.

### Recording a successful run — path conventions and declined reasons — 2026-10-05

The recorder's artifact comparison is **scheme-insensitive**, via
`sameArtifactPath` in `compute-evidence.ts`. The two sides store the same path by
two deliberate conventions: `genieXImportedRow` records
`genieXModelUri(bundle.modelPath)`, a `file://` URI, because expo-file-system
addresses files by URI and a bare path reads as a missing file to
`getInfoAsync()`; the native side echoes the same path through its own
`stripScheme`, because it uses it on the filesystem. The recorder compared the
two with `!==`, which was true for **every GenieX-managed GGUF**, so every
successful HTP, GPU, CPU and hybrid generation was declined and no row was ever
written. Only a leading `file://` is removed, matching the native side exactly;
no basename comparison, case folding or link resolution, because this comparison
is the attestation that the session was created over this row's artifact.

A recording attempt now returns a **reason** rather than a bare null
(`ComputeEvidenceAttempt`), the backend keeps the last one, and diagnostics
prints it beside the session's two path forms. This is what distinguishes
**"could not record a confirmation"** from **"a row exists and does not match the
current scope"** — previously both looked identical on the profile screen,
because a declined record produced no row, no error and no trace. Every
condition names itself, and a comparison names both values.

A successful run whose scope has an **unreadable field is still declined, and the
field is named.** This is deliberate and is not relaxed: exact version equality
is what keeps confirmation from being inherited across a runtime upgrade, so a
row with a hole in its scope could never be confirmed *or* refuted later — it
would either match nothing forever or have to be matched loosely. Nothing is
fabricated and nothing is stored with a gap; the reason is surfaced instead.

### Practicality is a separate signal, and its inputs are missing — 2026-10-05

`practicality` has exactly two inputs: the installed row's `minRamMb` and a
caller-supplied `budgets` array. A GenieX-imported GGUF supplies neither —
`genieXImportedRow` records no `minRamMb` (the figure comes from the curated
catalog, and an import has no catalog entry), and no caller anywhere constructs
`PlannerInput.budgets`. `ramFit(null, totalRamMb)` is therefore `"unknown"` and
the candidate is `practicality: "unknown"`, which is reported as unknown and
never converted into a guess. Only `"impractical"` withholds a recommendation,
so unknown practicality does not suppress a confirmed lane.

### Where each `minRamMb` figure comes from — audit, 2026-10-08

Two cards for what is, upstream, the same model showed `~4 GB RAM` (the GGUF)
and `~12 GB RAM` (the QAIRT bundle). Both numbers are correct for what they
describe and **neither was changed**; what follows is the provenance, because
the two are not the same quantity and the screen invites them to be compared.

| | GGUF card | QAIRT card |
|---|---|---|
| Value | `4096` MB → `~4 GB RAM` | `12288` MB → `~12 GB RAM` |
| Source | `CATALOG[].minRamMb` in `lib/models/catalog.ts` (`qwen3-4b-instruct-2507`) | `NPU_CATALOG[].minRamMb` in `lib/models/npu-catalog.ts` (`qwen3-4b-instruct-2507-npu-sm8850`) |
| Kind | A **hand-authored constant.** `CatalogModel.minRamMb` is documented as "RAM the device should have to run this comfortably" | A **hand-authored constant**, documented in place: "A 4B w4a16 context bundle is far more demanding than its download size suggests: the weights are resident and the KV cache is preallocated at the context length baked into the bundle" |
| Formula | None. Rendered as `~${Math.round(minRamMb / 1024)} GB RAM` (`app/models.tsx`) | The same expression, in the Qualcomm section of the same screen |
| Measured? | **No.** Nothing on device produces or revises it | **No.** Nothing on device produces or revises it |
| What it is about | A 2.5 GB Q4_K_M file decoded by llama.cpp on the CPU at a 4096-token context LODNARB chooses | A ~3 GB int4 bundle whose weights are resident on the NPU and whose KV cache is preallocated at a context length **baked into the graph**, which LODNARB cannot configure or read back |

**They are backend-specific estimates, not comparable quantities.** The GGUF
figure is a headroom recommendation for a runtime whose context size LODNARB
sets; the QAIRT figure is a conservative floor for an artifact that allocates
its own, at a size LODNARB does not control. The same model name on both cards is
the only thing they share.

**Where the numbers do have teeth**, so the asymmetry is not purely cosmetic:
each is copied onto the installed row at install and is then read by
`ramFit(model.minRamMb, totalRamMb)` for the fit badge and for planner
`practicality`. `ramFit` wants `totalRamMb >= minRamMb * 1.5` for `"ok"`, so on
a 12 GB device the QAIRT row is `"tight"` (12288 ≥ 12288, not ≥ 18432) while
the GGUF row is `"ok"`. That is the conservative direction for an artifact that
cannot fall back to the CPU, and is a deliberate consequence of the authored
figure rather than of a calculation.

**Neither is demonstrably wrong**, so both stand. What would replace them is a
measurement rather than a better guess: the device-resource instrumentation
already named in `docs/ROADMAP.md` (process and native memory, model footprint,
before/after load snapshots) is the only thing that can turn either into a
number with provenance. Until then the right correction is to the *label* — an
authored estimate should not be presented in the same breath as a measured
figure — and not to the value.

**Capability and practicality are not the same claim** and must not be merged:
capability is "this exact pairing executed successfully here", practicality is
"this is a sensible thing to fall back to". A measured
*observed-practicality* signal derived from recorded runs (TTFT, prefill and
decode rates already captured per success) is a plausible future addition and
would be a **third** field beside them, never a substitute for either — a lane
that is confirmed and slow is still confirmed, and a lane that is fast on one
device says nothing about another. PLANNED; nothing reads a measured number today.

### Primary compute modes — 2026-10-05

The per-model primary compute selector offers every alias the existing GenieX
llama.cpp lane accepts: HTP/NPU only, HTP + CPU hybrid, Adreno GPU (OpenCL) and
CPU. All four are validated natively against the SDK's own `ComputeUnitValue`
before `LlmCreateInput` is built; none is a new runtime path. `gpu` and `cpu` were
already understood by the label map, the stored-preference parser and the load
fingerprint, and were simply unreachable from the radio group — so GPU could not
be chosen as a model's primary execution mode and no GPU run could produce
evidence for one. Selection remains per model, remains a request for the next
load through the existing reload lifecycle, and is separate from every
fallback-profile slot. A selectable mode is not a supported mode: a mode becomes
Confirmed only after a successful generation under its own exact scope.

### Durable local compute evidence — 2026-10-04

Migration **11** adds structured SQLite `compute_evidence` rows. The version-1
composite `scope_key` contains, in fixed order: exact installed model ID, canonical
recorded installation key, backend, compute mode, device key, manufacturer/model,
SoC, runtime (`geniex/llama_cpp`), legacy reported version and actual llama plugin
version. Typed columns retain these scope values plus success timestamp (epoch
milliseconds), source (`successful-generation`), binding, context size, native
generated-token count and load binding lines. No prompt or generated content is
stored. The installation key includes ID/name/backend/artifact/path/size, repository
and file, recorded SHA-256 and trust, quantization, target/runtime provenance,
manager/tokenizer keys, override flag, creation timestamp and ordered bundle file
path/digest/size entries. Reinstall with a new ID or creation time and any recorded
artifact/provenance change creates a different scope.

The device key is a locally domain-separated SHA-256 of Android's app/signing-key/
user-scoped Android ID. Manufacturer/model and SoC must match independently. Raw
Android ID is neither stored in evidence nor rendered by diagnostics. This is
entirely offline/local with no telemetry or upload. Unknown device identity,
manufacturer/model, SoC or runtime version cannot confirm. Older native bridges
that lack the new evidence fields preserve Supported/Experimental semantics.

The existing native `version` field actually reports the QAIRT plugin version,
including on a llama load. It is preserved exactly for compatibility and recorded
as an additional drift boundary. The additive `llamaCppVersion` field reads
GenieX's `getPluginVersion("llama_cpp")` after existing SDK initialization. Evidence
requires exact equality of **both** version strings; no normalization, major/minor
range or inheritance from an unknown/new version is permitted. After restart,
diagnostics uses this field from the existing cached startup probe; it initiates
no new probe and never substitutes QAIRT's version for the llama plugin version.
Native additions are source-reviewed only; no native build was run in this task.

Each valid successful observation upserts only its own exact scope, retaining the
latest success timestamp and execution details. Different lanes, devices, runtime
versions and artifact identities keep separate history. HTP cannot confirm GPU;
GPU cannot confirm HTP; hybrid's `hybrid-scheduler` success cannot confirm either
fallback lane. Hybrid remains outside fallback policy. CPU evidence can also be
recorded independently for this backend. No reported physical observation is
preseeded without an actual matching session and complete scope.

The successful-generation writer establishes storage through the existing
database infrastructure. Run metrics are captured before evidence I/O. Storage
failure does not fail the answer; exact transient proof remains usable and the
write error is diagnostic. Reload/unload clears session proof, not SQLite history.
Current matching success yields Confirmed subject to existing admission/refusals.
Related mismatches are historical only. A row whose only unmatched fields are
unreadable is historical too, and is labelled Confirmed previously rather than
being presented as untested or incompatible. Missing/malformed/incomplete
evidence uses existing Supported/Experimental semantics. Explicit current runtime/compute
refusal wins without deleting history; generation errors are displayed separately
and do not blindly erase successful observations.

Profile/diagnostics use SELECT-only reads on an already initialized database:
no initialization, migration, repair, timestamp refresh or evidence write occurs
from reading. The advisory diagnostics card/full report lists durable/session
origin, exact model/backend/mode, timestamp/source, installation provenance,
device model/SoC, both runtime versions, binding and execution details. Scope
mismatches explain historical status; current failures/write errors remain visible.
The device key is not printed. Confidence recommendations retain the existing
Confirmed/Supported ordering and relationship/practicality policy.

Focused tests exercise real on-disk SQLite writes and close/reopen restoration,
transient/durable convergence, lane independence, identity/version/artifact drift,
history retention, malformed observations, storage failures, and zero read-time
writes, alongside existing profile, selection, activation and isolation regressions.
Physical restart acceptance on OnePlus 15 remains a later authorized-build step.

Recommendations prefer Confirmed then Supported, using unchanged planner order
within each confidence tier for the selected primary, skipping unclassified relationships and
known-impractical candidates. No primary means no recommendation. Unknown RAM
practicality is labelled, not converted into a measured latency budget. Missing
lane evidence can leave no recommendation while Experimental choices remain available.
A confirmed HiFi fine-tune is not assumed logically equivalent to the base QAIRT
model: it can be Custom-selectable while its recommendation remains absent. There is no fabricated GPU
evidence or hardcoded model-size ladder.

The read-only preview shows the selected primary and lane choices in QAIRT → HTP
NPU → GPU → CPU order, omitting the identical primary pairing from the fallback
list. This is an advisory profile lane order, not a new executor or a replacement
for the full planner's global candidate ranking. Unknown primary evidence is
explicitly unavailable. Absent recommended lanes show No recommendation; custom
null slots show None. Lane cards separately display Selected, Recommended and
Available choices with always-visible full-name radio rows, capability/reason,
recommendation badge, provenance and practicality. Recommended mode shows the
same choices read-only. None explicitly omits a lane and is distinct from
No recommendation and No available models. Read failures show unavailable
evidence rather than claiming zero installed models. Controls retain 48-point
minimum targets and wrapping text; physical layout/touch acceptance is pending.
Saved choices survive confirmation loss as Experimental where still attemptable.
Removed, provenance-changed or refused choices remain visibly unavailable and
are never silently cleared or replaced.

Controls edit a draft; Save profile writes one validated JSON value. Discard or
leaving without saving drops the draft. Mode changes retain custom slots.
Read/unknown-schema errors disable profile editing rather than overwriting the
stored value; write failures keep the unsaved draft for retry. Snapshot refresh
does not write profile data or modify active models. Recommendations are derived
at read time, never persisted as an invented installed capability registry.
Profile saves write only `fallback_profile_v1`; successful generation independently
writes structured compute evidence. Per-model/global primary GenieX compute
preferences, activation behavior and Try anyway remain separate and unchanged.
The isolated future execution contract explicitly rejects Experimental choices
and still requires positive ordinary CPU availability, even though advisory
Custom selection may use bundled CPU metadata. No production executor/caller
imports that contract.

The isolated contract below defines consent, failures, cleanup requirements and
attempt provenance. Execution still needs trustworthy native cleanup receipts,
fresh-check readers and selected-primary compute provenance. Durable exact-model/
unit/device capability records are implemented above; physical restart acceptance
and native-field delivery remain pending. A saved profile does not manufacture
success evidence. Physical/UI acceptance, measured practicality budgets
and execution-specific tests remain pending.

### Earlier profile UI readiness audit — 2026-10-04

Audited the actual `app/fallback-profile.tsx`, profile/admission/persistence code,
settings navigation and Stack route. This is source/component-test validation,
**not physical screen acceptance**. No APK was built or device operated.

| Concern | Implementation / bounded adjustment |
| --- | --- |
| Long names | Full wrapping Text, no line limit; full name retained in options and preview. Controls have maximum width 100%, shrinking labels and minimum height 48 logical pixels. |
| Dropdown usability | One inline expanding list at a time inside the page ScrollView; complete provenance makes lists tall. Current choice/None now have selected accessibility state and a background marker. Selector hint includes the full choice and unavailable status. |
| Recommended labels | Derived from existing planner order; a recommendation is not the active model or the current custom selection. HiFi fine-tune equivalence is not presumed. |
| None / unavailable saved choice | None is explicit and nullable. Removed, changed or unsupported saved choices remain visible/unavailable, with original provenance; no implicit None or substitution. |
| Provenance / target | Full selectable path, manager key, source, owning backend/artifact, quant, target/runtime, digest/trust and recorded override. SM8850 and SM8850-AD remain distinct. |
| Primary / recommended / custom | Preview now explicitly says the primary lane is planner inferred, not confirmation of currently loaded compute. The snapshot selects a primary registry row; the first admitted requested pairing cannot establish actual active compute. |
| Preview readability | Complete wrapping labels, explicit unavailable rows, separate Primary/If unavailable sections, fixed advisory lane order and unsaved-draft notice. |
| Activation confusion | Existing no-switch explanation retained; added explicit explanation that selecting a lane edits the profile and does not activate a model. |
| Consent visibility | Read-only text now displays the actual saved/draft askBeforeFallback value, labels it reserved, and explains it is not executed. No consent toggle, prompt or runtime interaction added. |

Physical follow-up must check portrait/narrow width and large system text, longest
name/path/digest, many installed options, scroll-to-None/selection/Save, target
provenance copying, selected/Recommended distinction, accessibility announcements,
back navigation/discard, and bottom system-inset reachability. Component tests
cannot establish native text layout, touch/scroll interaction or physical fit.
The reported successful SM8850 HiFi/HTP generation is runtime evidence for that
exact setup; it is not evidence of this screen's usability or arbitrary GPU/HTP
capability. Advanced GGUF tuning remains roadmap-only.

## Fallback execution contract — pure, with exactly one consumer

`lib/models/fallback-execution-contract.ts` exports pure types and decision helpers.
It performs no I/O or candidate ranking. It had **zero production consumers** while
no executor existed; it now has **exactly one**, `lib/llm/fallback-executor.ts`
(see *One-hop fallback executor* below), and the isolation test asserts that list
by exact path rather than by count. Type-only importers — the provenance log, the
dev injection seam, the diagnostics report — are classified separately, because a
module that names `FreshCheck` to describe its own values has acquired the
vocabulary and not the decisions. The contract's own runtime imports remain
restricted to existing pure profile and cleanup helpers.

### Eligible failures and stop conditions

Eligibility permits considering another installed target; it never waives
candidate admission, cleanup, consent or fresh checks. Failure classes must come
from typed backend results with original reason/native code, not error-message
regexes. Unknown classification stops. Use separate infrastructure admission and
policy/guard refusal categories; do not relabel a security refusal as compatibility.

| Failure class | Fallback eligibility |
| --- | --- |
| backend-unavailable | Eligible with confirmed zero output. |
| native-load-failed | Eligible with confirmed zero output and confirmed teardown/no session. |
| compatibility-refused | Eligible for an alternate admitted target; no relaxation of target/owner/artifact/role/trust/runtime rules or invented Try anyway override. |
| resource-exhausted (OOM) | Eligible only after confirmed cleanup plus a positive fresh resource check for the next candidate. Unknown resources block recovery from OOM. |
| compute-unavailable | Eligible for another evidenced model/backend/compute pair; no implicit CPU or hybrid reinterpretation. |
| generation-failed-before-output | Eligible only when zero output is positively known and failed session is cleanly released. |
| generation-failed-after-output | Terminal for this run. |
| user-cancelled | Terminal, including cancellation during load, cleanup, confirmation or fresh checks. |
| malformed-output | Terminal; model-output quality/format repair requires a separate explicit retry UX. |
| request-invalid | Terminal. A deterministic request error — an invalid context, a prompt that does not fit, a chat template that failed over these exact messages, an unsupported option. Another lane is handed the SAME request, so a fallback re-sends it and fails the same way after a teardown and a confirmation nobody gained anything from. |
| policy-guard-refused | Terminal; switching models must not bypass a refusal. No exception defined. |
| unknown | Terminal. |

**Partial-output rule:** any emitted tokens/text, complete output, or unknown
output state prevents fallback regardless of failure class or consent policy.
Count output even if it has not yet been persisted or painted. Preserve a partial
answer and surface its failure; never concatenate a second model's answer or
erase it to pretend the run emitted nothing. A future explicit retry UX would
create a separately attributed answer/run; none exists here. Do not replay
committed tool/action side effects as part of a generation retry.

### Request, attempts and provenance

`FallbackRequest` captures run/conversation/original user-message IDs, the exact
original `ExecutionTarget` (model provenance + owner/backend + pinned compute +
lane), and the profile policy. A future caller must copy/freeze this request;
settings edits during a run affect the next run. Capture the actual requested
compute intent, not the profile preview's inferred primary pairing.

`ExecutionAttempt` records number, exact target, consent required/given, bound
fresh evidence, output state and success or typed failure with original reason/
code and cleanup status. Actual attempts accept only granted/not-required consent;
pending/declined proposals belong to the run outcome, not a loaded attempt.
`FallbackRunRecord` retains all attempts and a pending proposal, final successful
candidate/attempt number, or terminal reason/detail (including a declined proposal).
Admission refusals can be recorded as failures without native load, with explicit
no-session cleanup evidence; skipped None/missing choices must not imply a load.
The types are a diagnostic contract, not a persistent database migration or an
implemented ledger writer. A future writer must validate sequence/outcome consistency.

Example diagnostic rendering from these fields (no renderer wired here):

```text
Requested: Qwen 4B QAIRT/NPU [exact installed ID, target and provenance]
Attempt 1: failed — native-load-failed, LOAD_ERROR, native model load error
           cleanup: confirmed-clean; output: none
Fallback 1 (attempt 2): Qwen 4B HiFi / HTP [different exact installed ID]
                       consent: required, user approved for this run/target
                       result: success
Final: attempt 2, HiFi / HTP
```

No candidate-ranking system is added. Future traversal uses the existing selected
profile's QAIRT → HTP → GPU → CPU slots and existing planner/profile admission;
recommendations come from existing planner order, custom choices remain exact
explicit selections, and None/unavailable choices are skipped with explanations.
Do not silently fill a missing custom slot. Each fallback lane may be attempted
once; each model/backend/compute pair may be attempted once, including the original
request. Maximum is original request plus four lanes, so recommendation drift
cannot create an unbounded retry loop. Exhaustion is terminal. The transition
helper validates a proposed target; it does not choose the next lane.

### Consent semantics

`askBeforeFallback: true` requires confirmation before every switch away from the
original requested execution plan, including backend/compute changes for the same
model. Approval names this run and exact proposed installed provenance/compute
pair; approval of one fallback does not approve the next. Decline terminates.
If provenance or target changes while waiting, the old approval is invalid.
Original requested execution requires no extra fallback confirmation.

`false` permits a future executor to advance automatically through eligible,
selected and freshly admitted fallbacks. It does not bypass partial-output,
cancellation, guard, cleanup, evidence or resource rules. Default stays true.
The read-only settings explanation is the only UI addition; no prompt or execution
reads the policy yet. Pending confirmation must remain cancellable; late approval
cannot revive a cancelled run. The caller must keep the cancellation latch for
the entire run and recheck it after each awaited operation.

### Cleanup and conversation/session isolation

The future executor must share the existing runtime/activation ownership and
single-flight boundary; no overlapping generation, activation, unload or fallback
loads. Stop/join the failed work, release the failed model/backend when a session
was created or could have been created, and positively confirm native ownership
is empty/clean before another load. A pre-load refusal may instead prove no session
was created. Unknown/failed cleanup is terminal; do not open another session.
No dirty KV/session cache or incompatible backend/compute fingerprint may be
reused. Preserve cancellation while joining cleanup; cleanup is not permission
to continue inference after cancellation.

Preserve original conversation/system/user history and message IDs across attempts;
append the user message once, build each model prompt from the same committed
history, and publish only the successful answer. Keep failed attempt diagnostics
outside assistant conversation content. Do not persist fallback as a new preferred
model, mutate artifacts/registry ownership or reuse an unrelated live session.

### Authoritative backend cleanup receipts — 2026-10-08

**The cleanup proof gap above is closed.** `unload()` no longer returns `void` on
any lane; it returns a `BackendCleanupReceipt` whose `released` field is DERIVED
from the native report and cannot be assigned by a caller. `lib/llm/cleanup-receipt.ts`
is the whole of it, and it is a pure leaf (no runtime imports at all — both of its
dependencies are `import type` and are erased), which is what lets the execution
contract read it without acquiring a port.

**What the gap actually was: three silences in a row, each turning a failed native
teardown into an apparent success.**

1. `LodnarbNpuModule.releaseLlm()` caught a failed `destroy()`/`close()`, logged it
   at WARN, and then nulled `llm` **unconditionally**. So `unload()` resolved over
   a wrapper still holding a multi-gigabyte allocation.
2. Both GenieX backends cleared `loadedRef` in a `finally`, so after a native
   failure `getDiagnostics().loaded` and `llm-engine.isLoaded()` were false.
3. `llm-engine.releaseAll()` wrapped each backend unload in `.catch(() => {})`.

Any one of them is sufficient on its own. Together, `releaseNativeSession()` saw a
clean slot and raised no `runtimeFault`.

**Exact meaning of authoritative success** (`deriveCleanup`, in order; a reported
error outranks everything, and a cleared JavaScript reference outranks nothing):

| Condition | Outcome |
|---|---|
| no session was loaded | `nothing-loaded` — **not** a release |
| no native report at all | `unconfirmed` |
| `attempted: false` | `unconfirmed` (its message explains why nothing was tried) |
| `errorCode`/`errorMessage`/any failed step | `failed` |
| `proof: "none"`, or `ownershipEmpty !== true` | `unconfirmed` |
| this process still holds the session's state | `unconfirmed` |
| otherwise | `released` |

`ownershipEmpty` is three-valued for the same reason the compute scope comparison
is: "the holder says it holds nothing" and "the holder could not say" are different
answers. Only a real boolean `true` passes; a string `"true"` or a `1` does not.

**Attestation differs by lane and is labelled, never borrowed.** `native-ownership`
is `LodnarbNpuModule` answering about its own `llm` slot after tearing down — the
holder of the allocation reporting that it is no longer holding it. `runtime-release`
is llama.rn's `LlamaContext.release()` resolving, which is the whole of the evidence
available there because llama.rn exposes no ownership query; weaker, and said so
rather than dressed up as the stronger one. `none` never releases.

**Clearing JS state is recorded and is never sufficient.** `jsStateCleared` is on
the receipt and the diagnostics line carries its own disclaimer, because it is this
process's bookkeeping and says nothing about the runtime's allocation. It is also
*necessary*: a native release with the engine still pointing at the session is
`unconfirmed`, since the engine would keep describing it as loaded.

**A failed teardown now keeps its session.** Kotlin nulls `llm` only when
`destroy()` and `close()` both returned cleanly, and the TypeScript backends clear
their state only on `ownershipEmpty === true`. Three consequences, all intended:
`isLoaded()` is true over resident weights so the existing `runtimeFault` fires; a
**retried** unload reaches the same wrapper, which is the only thing that can still
free it; and the three Kotlin load paths plus `removeBundle` now call
`releaseLlmOrReject`, which refuses with `NPU_CLEANUP_FAILED` rather than assigning
`llm = wrapper` over a wrapper that never let go. The last is this contract's
"Unknown/failed cleanup is terminal" enforced where a session would be created.

**Stale receipts authorize nothing.** `LoadedSessionIdentity.serial` is a
process-wide monotonic counter issued at load and never reused. Every other field
can repeat exactly — same model, same path, same compute unit, same fingerprint,
reloaded after a teardown — so the serial is what separates a receipt for the first
session from the second. `receiptAppliesToSession` compares the serial **and** the
identity fields: a serial match with a disagreeing model or compute unit means the
issuer and the engine disagree about what was loaded, which is not a state to
resolve in favour of either. Serials do not survive a restart, which is why no
receipt is persisted — a durable one would invite comparison against a serial from
a different process, the exact mistake the serial exists to prevent.

**Idempotency, honestly.** Repeating an unload is safe and produces a *weaker*
answer: `nothing-loaded`, with `released: false`. An empty slot is the state left
behind by a successful release **and** by a failed one that dropped its reference,
so it proves neither; if it counted as success, a second call would launder the
first failure into permission to load again. The first receipt remains the proof,
which is why the engine retains a short ledger (`lastCleanupReceipts()`, newest
first, capped at 8).

**Cancellation stays orthogonal.** `cancellation` rides on the receipt and is never
cleared by it. A cancelled attempt can release its resources perfectly, and the
receipt says so — degrading an honest release would lose that fact. The latch is
enforced at the gate instead: `cleanupAuthorization` refuses a cancelled receipt
with "cleanup is not permission to continue".

**The one gate.** `cleanupAuthorization(receipt, required, live)` is the only
reader, so there is one place to change if an explicit unsafe override is ever
defined. **No override exists and none was added**; a test asserts the module
exports no name matching `override|force|unsafe|bypass`. It refuses when anything
is live (a live session is a fact about the present, a receipt a claim about the
past), when no session was named as requiring release, when there is no receipt at
all (a missing receipt is not a clean start), when the receipt is stale, when
cancellation is in force, and when `released` is false.
`attemptCleanupFromReceipt` is the only route to the contract's
`cleanup.status === "confirmed-clean"` for an attempt that created a session; it
maps a reported native error to `failed` and everything merely unprovable to
`unknown`, keeping the two distinguishable.

**The store's fault and a receipt answer different questions, and are printed side
by side rather than merged.** `runtimeFault` is "the runtime is in a state nobody
can describe", which gates activation and delete. A receipt is "was THIS teardown
proved". A release that threw on its way out but did let go raises no fault and
still proves nothing, and neither answer is softened to agree with the other — so
existing unload/reload behaviour is unchanged while the proof becomes available.

**Read-only diagnostics** (`lib/diagnostics/cleanup-report.ts`, rendered inside the
execution-plan card before the candidate order, because a candidate's admission says
nothing about whether the slot it would load into is free) answers: what is loaded
now, what the last receipt was, whether native cleanup succeeded, whether the
receipt was for the exact current session, and — when unconfirmed — why, in the
deriver's own words.

**Fallback execution remains unwired**: nothing in production imports the execution
contract, and a test enforces that.

### Fresh checks before every attempt

After prior work has settled/cleaned and after confirmation has returned, acquire
new observations immediately before each attempt, including the originally
requested attempt. After any intervening wait, repeat the checks. Recheck:

1. Exact row is still installed/ready and its complete saved provenance matches;
   verify relevant payload/tokenizer/bundle/manager registration through its owner.
2. Fresh existing compatibility/admission, runtime readiness and recorded local
   override. Preserve exact targets; no SM8850/SM8850-AD aliases or guard bypass.
3. Positive exact-model/backend/compute evidence (pinned HTP0 for HTP, real GPU
   evidence for GPU, positive CPU runtime evidence). Conflicting/unknown compute
   evidence is a warning when the option is offered, not a refusal of the user's choice. Releasing a matching HTP session can erase current evidence;
   do not recycle the old diagnostic snapshot as proof.
4. Current RAM/practicality and backend resource pressure/budgets where available.
   Known impracticality only keeps an option from being recommended; the user's own choice runs
   (`docs/LIMITS.md`). A fresh refusal of resources still blocks. Unknown
   resource observations remain labelled and may proceed for other eligible
   failures if fresh admission/payload pass; OOM recovery requires positive evidence.
5. Run cancellation, shared execution ownership and clean-session state again
   before native load/generation. If these change, stop/reacquire checks.

`FreshAttemptEvidence` binds observations to run ID, attempt number, exact target,
original requested model ID, check time, planner input, explicit payload/resource/
session results and cancellation latch. `freshAttemptDecision` reuses `buildFallbackChoices`/exact selection
resolution, hence existing planner admission, rather than adding compatibility or
ranking logic. `fallbackTransitionDecision` also enforces eligible preceding
failure, no output, cleanup, finite non-repeating selected targets and exact consent.
These are pure decisions over supplied observations: a timestamp/binding alone
cannot prove freshness or atomicity. The future I/O owner must acquire honest fresh
receipts under its execution lock, not wrap a minutes-old snapshot with a new time.

Fresh-check readers are implemented; see *One-hop fallback executor* below.
GGUF tuning remains blocked on its existing prerequisites.

## One-hop fallback executor — implemented, 2026-10-08

> Superseded where it says "one hop": see "The list of fallbacks" at the top. The gates are the same.

`lib/llm/fallback-executor.ts` is the first real executor and the contract's only
consumer. It is **deliberately one hop**: a primary attempt and at most ONE
fallback. The QAIRT → HTP → GPU → CPU chain is *not* implemented.

### Entry point and shape

The orchestrator's FIRST generation of a turn goes through
`generateWithFallback` (`lib/llm/fallback-ports.ts`), which composes the pure
executor with the device ports. Every other generation in a turn — the
read/query follow-up, the malformed-JSON retry, background extraction — still
calls `generate` directly: both of those are reached only *because* the first
pass produced text, so the partial-output rule forbids a fallback there anyway.

```
runGenerationWithFallback(request, ports)
  capture loaded SESSION (sync) + freeze the profile
  attempt 1 — the caller's own options, through an output OBSERVER
    ├─ resolves → return it. Nothing else runs.
    └─ rejects  → classify (typed only), establish output state
         eligibility      fallbackFailureDecision
         cleanup          ports.cleanup(exact session) → attemptCleanupFromReceipt
         fresh input      ports.plannerInput (re-read; never a cached snapshot)
         ONE target       oneHopFallbackTarget(profile, choices)
         pre-screen       freshAttemptDecision          ← before asking the user
         consent          ports.consent (if askBeforeFallback)
         re-acquire       fresh evidence again, because something was waited on
         THE gate         fallbackTransitionDecision
    attempt 2 — load the pinned target, re-read ITS thinking preference, generate
         succeeds → return it, with a FallbackTurnSummary
         fails    → STOP. No next lane, no recursion.
  any terminal outcome rethrows the PRIMARY error unchanged
```

The one-hop bound is **structural**: there is no loop over attempts in the file.
`FALLBACK_ATTEMPT_LIMIT = 2` is asserted before the fallback attempt and recorded
in the provenance, so a second hop requires replacing the control flow rather
than loosening a counter. The single loop in the module walks PROFILE SLOTS, not
attempts.

### The eligible path, exactly

A fallback is considered only when all of these hold:

1. the primary produced **positively known zero output**;
2. the failure **declared its own class** and that class is eligible;
3. the run's cancellation latch is clear;
4. cleanup of **that exact session serial** returns an authoritative released
   receipt, and `cleanupAuthorization` authorises continuation;
5. one target resolves from the profile's own order;
6. fresh checks pass immediately before the load;
7. the user consents when `askBeforeFallback` is true.

**Output state comes from a token observer and nothing else.** The executor wraps
the caller's `onToken`; a caller that supplies none cannot be observed, so the
state is `unknown`, which the contract treats exactly like partial output. The
consequence is deliberate and is a real limitation: **the spoken assist surface
streams no tokens and therefore never falls back.**

**Failure classification is typed, never a message regex.**
`lib/llm/attempt-failure.ts` classifies a thrown value only when it is an
`AttemptFailureError` carrying `{ kind, reason, nativeCode? }`; everything else
is `unknown`, which is terminal. **All three lanes now throw one**, from native
evidence — a React Native rejection code for the two GenieX lanes, an exact
literal from the pinned runtime's own source for llama.rn, which rejects with a
bare string and carries no code. The tables, the per-lane matrix and what
remains deliberately unclassified are in *Real backend failure classification*
below. The sentence above this paragraph still governs: a classified eligible
failure is the FIRST of three gates, not permission.

**Target selection descends.** `oneHopFallbackTarget` takes the first lane BELOW
the primary's in `FALLBACK_LANES` order that has a selected choice (the custom
slot, or the planner's recommendation). A lane left as None is skipped with its
reason; a lane whose saved choice **no longer resolves** STOPS the search rather
than moving on, because that is target identity drift. A primary already on CPU
has nothing below it and gets no fallback — promoting a failed CPU turn to the
NPU would be an escalation, not a fallback.

**The primary's identity is read from the SESSION**, never from the registry's
`is_active` row: those come apart, and a fallback decided from the registry
would be a decision about a model that did not fail. A session with no registry
row, a row that has since been uninstalled, or a `hybrid` compute unit (which is
not a lane) yields no fallback.

### Consent

`askBeforeFallback: true` parks a proposal on `lib/store/fallback-consent-store.ts`
— its own store, because the question is asked from inside a generation the
orchestrator drives, and the orchestrator cannot import `chat-store`. The chat
screen renders `components/FallbackConsentDialog.tsx`; the dialog names the
failed model and its lane, the primary failure in the backend's own words, the
exact fallback model and lane, the profile's own capability label and reason, the
thinking state, and any warning the label does not imply (a recorded chipset
override, an unconfirmed compute lane). The button says **Try fallback**, not
Continue. Two answers, both terminal for the turn; there is no remembered choice
and no unsafe override.

A surface that cannot draw the dialog **declines immediately** rather than
parking a promise nobody will answer (`requestFallbackConsent(proposal, false)`).
Chat's Stop button calls `cancel()`, which declines a parked confirmation and
latches the run as cancelled, so a late tap cannot revive it.

The pre-consent screen runs `freshAttemptDecision` BEFORE asking, so a
confirmation is never shown for a target LODNARB already knows it will refuse —
the same reasoning as the pre-confirmation contact screen in the orchestrator.
Evidence is then **re-acquired after** the confirmation returns, which is what
"after any intervening wait, repeat the checks" requires; with
`askBeforeFallback: false` there is no wait and one acquisition is used.

### Fresh checks, and what this build can actually observe

- **payload** — `devicePayloadCheck`: the same two questions `runActivation`
  asks. A bundle/GenieX-managed name must still resolve through
  `npuBundleInfo`; a file must exist at its recorded size. A build with no
  Qualcomm bridge answers `unknown` ("nobody to ask"), never `refused`.
- **session ownership** — the engine must report NO loaded session after the
  receipt.
- **resources** — `unknown`, honestly: there is no live backend-pressure,
  budget or thermal reader in this build, and the only resource evidence is the
  planner's RAM practicality, which `freshAttemptDecision` reads off the
  candidate. The contract's consequence is exactly right: `unknown` proceeds for
  an ordinary eligible failure and REFUSES for `resource-exhausted`.
- **cancellation** — a run-scoped latch kept by the executor. The engine's own
  `userStopRequested()` flag is cleared at the start of every generation, so it
  cannot serve as a run latch; it is consulted at each checkpoint and the latch,
  once set, is never cleared.
- **identity/admission/compatibility/compute** — not re-derived here. The target
  must resolve to an eligible `FallbackOption` out of `buildFallbackChoices`
  over a FRESHLY re-read `PlannerInput`, which is the existing planner admission.

### Compute binding

`LlmOptions.computeUnit` is new, and it is the one engine change the executor
needed. The GenieX llama.cpp lane chooses its compute unit per load and
`loadModel` hydrated it from the model's PERSISTED preference — so a fallback
admitted for the GPU lane would have been loaded on whatever that model's stored
preference happened to be, and then labelled with the lane the decision chose.
The pin is read in that lane's branch only (QAIRT's unit is pinned in Kotlin,
llama.rn is the CPU), is absent for every existing caller, and **writes
nothing**: one load, no persisted preference, no `setActiveModel`. Held by
`lib/llm/__tests__/fallback-compute-pinning.test.ts`.

### History and output semantics

There is ONE logical user turn. Both attempts are handed the same `messages`
array — by reference — that the orchestrator built once; the executor appends no
second copy of the user's message, builds no prompt of its own, and has no port
through which it could write an assistant message. A terminal outcome rethrows
the primary error, so `processMessage`'s existing catch produces the same
`{ type: "error" }` it produced before the executor existed, and no assistant
turn is persisted. Only a successful attempt's text ever becomes the turn.

### Thinking preference

The fallback model's own preference is read **after** its session exists, so
`lib/llm/thinking-mode.ts` reads the LOADED row. The primary's resolved
`enableThinking` is dropped, not reused. LODNARB's own suppression (assist,
extraction) is passed through and still wins.

### Provenance

`lib/llm/fallback-attempt-log.ts` holds one process-local
`FallbackExecutionRecord` per run — the original requested model, the primary's
exact id/backend/compute/lane with start, end, output state and failure class,
the cleanup receipt's session serial/outcome/authorisation, whether consent was
required and granted, every fresh-check round with its gate verdict, the
proposed and attempted fallback, the final model, and the terminal reason. It is
**not durable**: it is keyed in part by session serials, which mean nothing
outside the process that issued them.

The per-message half IS persisted, as the small serial-free
`GenerationMetadata.fallback` summary written beside the message the fallback
produced. The chat bubble shows **"Fallback used · primary <model> on <lane>
failed (<class>)"** and the detailed rows add Primary model / Primary lane /
Primary failure / Fallback reason. It names the primary's profile LANE rather
than a backend label, because a failed attempt filed no run record and inventing
a `computeLabel` for it would be a hardware claim about a run that produced no
tokens.

Diagnostics gains **Last fallback execution** (`lib/diagnostics/fallback-report.ts`),
collapsed by default with an `attention` headline for every blocked or failed
outcome. It keeps three answers apart: nothing recorded in this process, the
primary succeeded, and blocked — named by STAGE, so "cleanup unconfirmed" and
"the user declined" never read alike. The compact form is bounded by what
happened rather than by how much a run had to say; the full report keeps every
check.

### Failure injection — a test seam that works in a release APK

`lib/llm/fallback-failure-injection.ts` DECORATES the ports, so the executor
contains no injection logic, no build flag and no test hook — what is exercised
on device is the same code path a real backend failure takes. Four cases:
`fail-before-output` (the success path), `fail-after-output` (a real partial
stream, so the partial-output refusal is reachable), `cleanup-unconfirmed` (the
teardown is SKIPPED, so the primary stays loaded and the device stays usable)
and `cancel-before-fallback`.

**It is not build-type gated.** It used to refuse unless `__DEV__`, which gated
the seam out of release APKs — the only environment where QAIRT, GenieX, native
teardown and model switching behave as they ship, and therefore the only place
this path can actually be validated. Requiring Metro to arm an injected failure
meant the release build's fallback path was never exercised end to end.

**What replaces the build gate is a gate on the ORIGIN of the arm.**
`armFallbackFailureInjection(case, origin)` accepts only
`origin: "user-typed-input"`; `"replayed-content"` — model output, tool output,
restored history, imported conversation content — is refused at the mutation
rather than trusted never to reach it. The recognition rule itself lives in the
pure `lib/llm/fallback-inject-command.ts`, the one production caller.

Reachability is structural as well as declared. `chat-store.submitUserInput` is
the composer's submit handler and the only action that recognizes a slash
command; `sendMessage` recognizes none, so every programmatic caller — a
resend, a replayed conversation, an import, a model- or tool-produced string —
treats the command as prose. `"user-typed-input"` is a true statement at exactly
one call site.

The seam is OFF in every build by default, process-local and never persisted (so
a restart is always disarmed), one-shot, and `off` or a bare `/fallback-inject`
clears it. A mistyped case reports the mistake and leaves the armed slot alone.
Recognition is case-insensitive, because the composer's `autoCapitalize`
default makes `/Fallback-inject` the normal thing an Android keyboard produces
and a release device has no Metro log to explain why nothing happened. It
injects only the four failure SHAPES: no fallback rule is relaxed and nothing is
overridden — eligibility, cleanup authorization, consent and the fresh checks
all run as they do for a real failure. There is no Settings control and no
"break model" button.

**An injected failure is marked, and stays marked after the one-shot disarms.**
`lastConsumedFallbackInjection()` records what a run actually consumed, so
Diagnostics → *Last fallback execution* prints `THIS RUN'S PRIMARY FAILURE WAS
INJECTED: <case>` in the body and `failure was injected: <case>` in the
headline, alongside `TEST FAILURE INJECTION IS ARMED` for a case armed for the
NEXT run. Reporting only the armed slot would have left the release-build case
— where the arm is consumed before anyone opens Diagnostics — reading exactly
like a real backend fault.

**The seam is execution-stage aware.** Every case fails the PRIMARY's
generation, so only a real primary generation can consume it as injected. When
the execution pipeline skips the primary before execution
(`primaryUnavailable`), the executor tells the ports so through the optional
lifecycle notice `notePrimarySkipped`, and the decorator then spends the
one-shot as **not applicable** (`ConsumedFallbackInjection.notApplicable:
primary-skipped-before-execution`) and passes every port through: the fallback
runs exactly as it would unarmed, no primary failure is synthesized, a stall
case primes no synthetic fallback stall, and nothing stays armed for a later
turn. The first fallback generation is never reclassified as the primary merely
because it is the run's first `generate` call. Diagnostics prints
`TEST FAILURE INJECTION / case / result: NOT APPLICABLE / reason: primary was
skipped before execution`, and claims no injected failure, no synthetic stall
and no attempt number for it; the turn-failure bubble treats the run as real.

`/benchmark-prefill` and `/session-clear` stay `__DEV__`-gated: the former
exists to compare the frozen historical prompt builders under `lib/dev/`, which
are deliberately kept out of the release bundle, and neither says anything about
a release build's native behaviour.

What `"user-typed-input"` claims is that a person SUBMITTED the line from the
composer, not that every character was keyed by hand. The widget's
`lodnarb://chat?voice_text=…` deep link is BROWSABLE and can PRE-FILL the
composer; `app/index.tsx` never auto-sends it, so a person still reads the line
and presses send. That is the app's existing posture for all chat content, and
the worst a successful trick achieves is one deliberately failed generation,
announced in the error banner and in Diagnostics, with every fallback rule
still enforced.

### Recommended physical acceptance

On a device with a working primary and a configured fallback lane below it —
**a release APK is the intended environment**:
`/fallback-inject fail-before-output`, send an ordinary message, and expect the
consent dialog, the fallback load, an answer, and "Fallback used" under the
bubble. Then read Diagnostics → *Last fallback execution* for the receipt serial,
every check, and the line saying the failure was injected.
`/fallback-inject cleanup-unconfirmed` should refuse and leave the primary
loaded. `/fallback-inject off` disarms, and so does restarting the app. No model
installation needs to be corrupted.

### Known limitations of this one hop

- No multi-hop chain. A failed fallback is terminal.
- All three lanes now classify their own failures from native evidence — see
  *Real backend failure classification* below. What remains unreachable from a
  real failure is `resource-exhausted`, `compute-unavailable` and
  `user-cancelled`, for the reasons recorded there.
- The assist surface never falls back (it streams no tokens, so output state is
  `unknown`).
- A `hybrid` primary session has no lane and therefore no fallback.
- Resource evidence is `unknown`, so OOM (`resource-exhausted`) can never recover.
- The fallback load does not warm the prefix KV cache, so attempt 2 starts cold.
- The registry's selection is untouched: after a fallback the next turn starts on
  the fallback's session, and the next activation returns to the selected model.

## Real backend failure classification — implemented, 2026-10-10

Until this landed, `attempt-failure.ts` classified a failure only if the
thrower declared a class, and **no lane did**: all three rejected with plain
errors, so in a release build every real generation failure reached the
executor as `unknown` and was terminal. The fallback path existed and was
physically validated, but only through the injection seam.

This closes that gap and relaxes nothing. Eligibility is still the FIRST of
three gates — a classified eligible failure, then positively observed zero
output, then an authoritative cleanup receipt for the exact failed session, in
that order — and this work decides only the first.

### Where classification happens, and what it is allowed to read

`lib/llm/backend-failure-classification.ts` is a pure leaf: evidence in, class
out, no state and no clock. Each lane calls it from its own `catch`, which is
the only layer that knows both the lane and the operation:

| Lane | Call site | Operations classified |
| --- | --- | --- |
| `qualcomm_npu` | `backends/qnn-backend.ts` | `load`, `generate`, `session-reset` |
| `geniex_llama_cpp` | `backends/geniex-llamacpp-backend.ts` | `load`, `generate`, `session-reset` |
| `llama_cpp` | `llm-engine.ts` (`initLlamaClassified`, `completionClassified`) | `load`, `generate` |

`backendAttemptFailure` is **idempotent**, so a failure is classified once, by
the layer that saw the native error, and is never re-decided above it — a reset
failure keeps its `session-reset` operation through the generate `catch`, and
the engine never relabels a GenieX failure as its own lane's.

It is also **message-preserving**: `reason` is the runtime's own sentence,
verbatim. `model-store` renders an activation failure through
`describeGenieXFailure`, which reads `rc=` out of that string, so not one
character may move.

Three evidence sources, declared per row:

- **`native-code`** — a React Native rejection code. Every failure out of
  `LodnarbNpuModule` carries one in `err.code`, each has one or two throw sites,
  and a test asserts every classified code exists in `LodnarbNpuModule.kt`.
- **`pinned-runtime-message`** — EXACT string equality against a literal a
  pinned runtime's own source constructs. This is llama.rn's only option and it
  is not a fallback to regex matching: llama.rn 0.11.4 is JSI, and
  `cpp/jsi/JSIUtils.cpp` rejects with `jsi::String::createFromUtf8(rt,
  e.what())` — a **bare string**, no `Error`, no `code`. Matching is on the
  whole value, never a substring, so the `e.what()` passthrough at
  `RNLlamaJSI.cpp:1018` (an arbitrary prompt-loading error) stays unrecognised
  instead of inheriting a class from a phrase inside it. A test asserts every
  classified literal exists in the pinned sources.
- **`adapter-refusal`** — LODNARB's own pre-flight refusal, before the runtime
  was called. The evidence is that we wrote the throw.

The one place a message is read for a failure that already matched a code is
the `NPU_GENERATE_FAILED` refinement, which uses `npu-errors`' own
`isPromptTooLong` / `isContextLengthExceeded` predicates rather than a second
copy of those sentences. `npu-errors.ts` documents why reading them is sound:
the integer never crosses the bridge, and the strings are a fixed switch in the
SDK's `error.cpp`.

### Recognised, and still terminal

`recognised: true` with `kind: "unknown"` is deliberate, and the distinction it
preserves is the point of the whole evidence record: a code that has exactly
one known meaning which is **not** a licence to tear down a session, versus a
failure nothing in this build understands. Both are terminal; they need
completely different follow-up, and before this they printed identically.

### The backend matrix

Eligibility below is the contract's answer for that class with **confirmed zero
output**; every row is asserted against `fallbackFailureDecision` rather than
written down twice.

#### `qualcomm_npu` and `geniex_llama_cpp` — one code vocabulary

One table, because there is one `LodnarbNpuModule`, one code vocabulary and one
shared `LlmWrapper`. Lane-specific codes name their lane.

| Native code | Op | Class | Eligible | Evidence |
| --- | --- | --- | --- | --- |
| `NPU_UNAVAILABLE` | load | `backend-unavailable` | yes | native-code |
| `NPU_LLAMA_CPP_PLUGIN_MISSING` | load | `backend-unavailable` | yes | native-code |
| `NPU_MODEL_MISSING` | load | `native-load-failed` | yes | native-code |
| `NPU_WRONG_RUNTIME` | load | `compatibility-refused` | yes | native-code |
| `NPU_LOAD_FAILED` | load | `native-load-failed` | yes | native-code |
| `NPU_LLAMA_CPP_LOAD_FAILED` | load | `native-load-failed` | yes | native-code |
| `NPU_CLEANUP_FAILED` | load | `unknown` (recognised) | **no** | native-code |
| `NPU_NOT_LOADED` | generate | `backend-unavailable` | yes | native-code |
| `NPU_TEMPLATE_FAILED` | generate | `request-invalid` | no | native-code |
| `NPU_GENERATE_FAILED` | generate | `generation-failed-before-output` | yes | native-code |
| `NPU_GENERATE_FAILED` + *input prompt too long* | generate | `request-invalid` | no | native-code + SDK sentence |
| `NPU_GENERATE_FAILED` + *context length exceeded* | generate | `generation-failed-after-output` | no | native-code + SDK sentence |
| `NPU_RESET_FAILED` | session-reset | `unknown` (recognised) | **no** | native-code |
| pre-flight refusal | load | `compatibility-refused` | yes | adapter-refusal |
| nothing loaded | generate | `backend-unavailable` | yes | adapter-refusal |
| anything else | any | `unknown` (unrecognised) | no | — |

Why the two recognised-and-terminal rows are terminal rather than eligible:

- `NPU_CLEANUP_FAILED` means `releaseLlmOrReject` refused to create a session
  because the previous one still reports ownership. **Both** Qualcomm lanes
  create sessions through that one wrapper and through that same guard, so a
  fallback load hits it identically while a multi-gigabyte allocation stays
  resident. This is the one code where eligibility would actively make things
  worse.
- `NPU_RESET_FAILED` means the shared session still holds tokens no message
  array accounts for. Generating anywhere on that wrapper would answer from a
  history the prompt does not contain, which is what the reset exists to
  prevent.

`NPU_MODEL_MISSING` is deliberately narrowed to `load`: the same code arriving
from a generate call is a shape this build has no account of, and carrying a
load row's class onto an operation it was never observed on is cheaper to
refuse than to debug later. Model-hub codes (`NPU_PULL_*`, `NPU_IMPORT_*`,
`NPU_BUNDLE_FAILED`, `NPU_REMOVE_FAILED`, `NPU_CHIPSET_*`) are **absent** from
the table: no generation attempt can reach them, and a row for one would be a
claim about a path this module is never on.

#### `llama_cpp` (llama.rn 0.11.4) — exact literals, no codes

| Thrown literal | Op | Class | Eligible | Source line |
| --- | --- | --- | --- | --- |
| `Failed to load model` | load | `native-load-failed` | yes | `RNLlamaJSI.cpp:585` |
| `Context limit reached` | load | `unknown` (recognised) | no | `RNLlamaJSI.cpp:469` |
| `Context not found` | any | `unknown` (recognised) | no | `RNLlamaJSI.cpp:351` |
| `Context was released` | any | `unknown` (recognised) | no | `RNLlamaJSI.cpp:647` |
| `Context is busy` | any | `unknown` (recognised) | no | `RNLlamaJSI.cpp:957` |
| `Completion not initialized` | any | `unknown` (recognised) | no | `RNLlamaJSI.cpp:995` |
| `Failed to initialize sampling` | generate | `unknown` (recognised) | no | `RNLlamaJSI.cpp:1005` |
| `Context is full` | generate | `request-invalid` | no | `RNLlamaJSI.cpp:1023` |
| `Prompt is required` | generate | `request-invalid` | no | `index.ts:811` |
| nothing loaded | generate | `backend-unavailable` | yes | adapter-refusal |
| anything else | any | `unknown` (unrecognised) | no | — |

**This lane's eligible classes are largely unactionable, and that is
structural, not an oversight.** `oneHopFallbackTarget` only ever proposes a
lane strictly BELOW the primary's in the `qairt -> htp -> gpu -> cpu` order, and
`llama_cpp` is always the `cpu` lane. A llama.rn primary therefore has no lane
below it and terminates at `no-target` whatever its failure class. The lane's
classification matters as a **fallback target's** load failure, where it is
provenance rather than a gate, and for the honesty of the record.

### Three classes no real failure produces, and why

- **`resource-exhausted` (OOM).** No lane reports memory pressure, a budget or
  an OOM code. QAIRT and the GenieX llama.cpp plugin both surface a failed
  create as `NPU_LOAD_FAILED` / `NPU_LLAMA_CPP_LOAD_FAILED` with the runtime's
  sentence and no code; llama.rn rejects a failed `initLlama` with the literal
  `"Failed to load model"` whether the file was absent, truncated, an
  incompatible quant or too large for the device. There is no evidence from
  which OOM could be read, and inventing one is the exact mistake
  `npu-errors.ts` refuses for unverified return codes. llama.rn's
  `"Context limit reached"` IS an exact resource signal, and is deliberately
  not relabelled: the shortage is a slot llama.rn allocates, so reaching it
  means LODNARB leaked a context, and loading a second model is not the repair.
  (It would also have been behaviourally worse: `resource-exhausted` is
  eligible, so it would pay for a teardown and a confirmation dialog before
  `fallbackTransitionDecision` refused it for want of positive resource
  evidence, which this build never has.)
- **`compute-unavailable`.** The GenieX llama.cpp lane validates its compute
  alias in Kotlin before the FFI, which makes a bad alias a request error; a
  device that cannot honour an admitted alias reports nothing but the advisory
  device-selection log, which `deviceSelectionReport` is explicit about not
  gating on.
- **`user-cancelled`.** Cancellation does not arrive as a failure at all. Both
  GenieX lanes RESOLVE a cancelled generation (`LodnarbNpuModule.generate` catches
  `CancellationException` and resolves `canceled = true`), and llama.rn's
  `stopCompletion` lets the completion resolve with its stop flags. The executor
  reads that through `result.stoppedByUser` and its own permanent latch, which
  it consults BEFORE eligibility.

### Diagnostics

`FallbackAttemptProvenance.failure` gained an optional `evidence` (observing
backend, operation, source, `recognised`, rationale), and the attempt gained
`eligibility` — the contract's own sentence over (class, output), recorded
during the run rather than re-derived by the screen. *Last fallback execution*
prints, per attempt:

```
  Failure class: generation-failed-before-output
  Failure reason: LLM generate failed: Text generation failed
  Native code: NPU_GENERATE_FAILED
  Observed by: qualcomm_npu during generate
  Evidence: native-code (a table row matched)
  Why this class: <the table row's own sentence>
  Fallback eligible: yes
```

`Evidence:` reads `(NOTHING matched: unrecognised by this build)` for an
unrecognised failure, `injected — SYNTHETIC, no real backend error occurred`
for a shape fixture, and the whole block reads
`Evidence: none — the lane threw a value that declared no class` for a value
nobody wrapped. The clipboard summary carries a one-line `Failure evidence:`
for the same reason: a summary pasted into a report that says only `unknown`
cannot be acted on.

Injected versus real is unchanged and still authoritative: the run-attributed
`ConsumedFallbackInjection` and `consumedInjectionRelation` decide it, and only
`this-run` may say *THIS RUN'S PRIMARY FAILURE WAS INJECTED*.

### The `/fallback-inject` fixtures

The four original SHAPE cases are unchanged in behaviour; they now also carry
`evidence.source: "injected"` and name the lane the session is actually on,
read rather than assumed.

Four EVIDENCE cases were added. Each synthesizes the exact value a real backend
throws — a bridge rejection carrying its `code`, or the bare string llama.rn
rejects with — and hands it to `backendAttemptFailure`, the **same function the
three adapters call**. Nothing in the seam decides or declares a class, and no
table is duplicated: edit the table and these fixtures change with it.

| Case | Synthesized value | Expected verdict |
| --- | --- | --- |
| `native-qairt-generate-failed` | `NPU_GENERATE_FAILED` / *Text generation failed* | eligible -> should reach a fallback |
| `native-qairt-prompt-too-long` | `NPU_GENERATE_FAILED` / *Input prompt too long* | `request-invalid`, terminal |
| `native-llama-context-full` | the bare string `Context is full` | `request-invalid`, terminal |
| `native-unrecognised-code` | a code with no table row | `unknown`, unrecognised, terminal |

Their failure REASON is the runtime's own sentence, verbatim and **unmarked**,
because a fixture whose message was decorated is a fixture the classifier reads
differently from the real thing. "This was injected" is carried by the
run-attributed consumed record, exactly as before.

What they prove on a device, with no model touched: that a real native code
reaches the executor as the class the table says, that the class reaches the
contract, and that the contract's answer reaches the screen. What they do NOT
prove is the hop above them — that each backend's own `catch` is wired to the
classifier — because the decorator sits above the backends. That hop is covered
by `lib/llm/__tests__/backend-failure-wiring.test.ts`, which drives the real
adapters with the native bridges mocked to reject as they do on device.

### Safe physical validation

Nothing here requires corrupting or deleting a model, and nothing requires
Metro. In order, on a release APK:

1. `/fallback-inject native-qairt-generate-failed` -> send an ordinary message.
   Expect: the consent dialog, the fallback load, an answer, *Fallback used*,
   and in Diagnostics -> *Last fallback execution*
   `Evidence: native-code (a table row matched)` with
   `Native code: NPU_GENERATE_FAILED` and `Fallback eligible: yes`.
2. `/fallback-inject native-qairt-prompt-too-long` -> send a message. Expect:
   NO consent dialog, NO teardown, the terminal failure bubble in the thread,
   `Failure class: request-invalid`, `Fallback eligible: no`, and
   `Stage reached: ineligible`.
3. `/fallback-inject native-llama-context-full` -> same shape as (2), with
   `Observed by: llama_cpp during generate` and
   `Evidence: pinned-runtime-message`.
4. `/fallback-inject native-unrecognised-code` -> terminal, and the evidence
   line must read `(NOTHING matched: unrecognised by this build)`.
5. `/fallback-inject off`, then an ordinary turn, to confirm normal generation
   is unaffected.

Naturally reproducible real failures, none destructive:

- **A genuine QAIRT context overflow** — hold one conversation until the prompt
  exceeds the bundle's compiled `max_cl`. The lane resets and retries once with
  the oldest turns trimmed (existing behaviour); if the retry also fails the
  turn surfaces as `request-invalid` with the SDK's own sentence. Reversible:
  start a new conversation.
- **A lane with no runtime** — install a default (non-NPU) build and select a
  GenieX-managed row. Expect `backend-unavailable` from `NPU_UNAVAILABLE` or
  the plugin-missing code, with no Qualcomm binaries involved.
- **A wrong-runtime import** — import a GGUF through the QAIRT entrypoint, or a
  bundle through the llama.cpp one. Expect `NPU_WRONG_RUNTIME` ->
  `compatibility-refused`. Nothing is deleted and the refused session's
  teardown is reported.

**Deliberately NOT in the plan:** renaming, truncating or deleting an installed
artifact to force `NPU_MODEL_MISSING` or llama.rn's `"Failed to load model"`.
Both are covered deterministically by the wiring tests, and the device
equivalent risks a quarantined install for no extra evidence.

## Advanced GGUF Runtime Tuning (planned future work)

LODNARB plans to support per-model, per-execution-lane advanced settings for
llama/GGUF backends. This is a future design, not an implemented settings API,
persistence schema or runtime control surface. The existing advisory fallback
profile does not yet reference an advanced execution profile.

### Planned controls

Every setting defaults to **Auto**, delegating its value to the selected runtime
and LODNARB's applicable defaults rather than promising a fixed numeric value or
forcing a feature on. Explicit choices are planned only where supported:

| Setting | Planned override |
|---|---|
| Seed | Random or fixed seed; Auto remains the default. |
| Context size | Context size override. |
| Eval/prompt batch size | Batch size override. |
| Micro-batch size | Micro-batch size override. |
| mmap | Auto/On/Off. |
| Flash Attention | Auto/On/Off. |
| KV cache placement | Accelerator/offload placement where supported. |
| K-cache quantization | Runtime-supported K-cache type. |
| V-cache quantization | Runtime-supported V-cache type, independent of K-cache. |
| RoPE/context scaling | Runtime-supported scaling controls. |
| Unified KV cache | Enable/disable where applicable, with Auto as default. |
| Estimated memory impact | Future estimated RAM and accelerator-memory impact of the selected profile; show unknown when evidence is unavailable. |

Memory impact is a future informational estimate, not a claimed measurement or
a guarantee that a model will load. Cache quantization controls concern runtime
KV state; they do not requantize model weights.

### Execution profile ownership and capability gating

- Overrides belong to **model + backend/compute execution profile**, not a
  global GGUF preference or the artifact alone. The same installed GGUF may
  have different HTP, GPU and CPU profiles; distinct backend owners remain
  distinct even when they use the same compute unit.
- **QAIRT is separate** from the llama/GGUF tuning surface. It may expose few
  or none of these controls; do not project llama settings onto QAIRT bundles.
- Expose editable controls and allowed values only when the actual selected
  runtime/backend supports them for the model and execution lane. A GGUF file,
  backend name or compute label alone does not establish support. Runtime
  version/build and per-model compute evidence must inform capability gating.
- Preserve unsupported saved values visibly, with their original setting/value
  and an explanation that they are unavailable and unapplied. Do not silently
  discard them, coerce them to another value, reinterpret them for another
  backend or present them as effective settings. Show saved intent separately
  from effective runtime behavior when they differ.
- Supported experimental overrides should warn about uncertainty or possible
  failure rather than unnecessarily block experimentation. Warnings do not
  grant unsupported controls or bypass existing artifact, compatibility and
  execution admission checks.
- Provide explicit **reset-to-Auto** for each setting and for all tuning
  overrides in the selected execution profile. Reset removes the user's
  overrides for that scope, including preserved unsupported values, and lets
  the runtime/default policy resolve settings again.
- **No artifact mutation:** tuning changes execution configuration only. Do not
  rewrite, convert, requantize or transfer model artifacts between owners.
- A future fallback profile should ultimately reference **model + execution
  profile**, not merely a model. That reference must identify backend/compute
  lane and tuning intent so fallback execution cannot silently inherit another
  lane's overrides. This is a future evolution of the advisory version-1
  selections, not a change to their current storage or execution semantics.

### Implementation sequencing

Implement Advanced GGUF Runtime Tuning **only after all three prerequisites**:

1. The fallback profile UI has been physically validated.
2. Fallback execution semantics have been defined, including consent, failure
   classes/stop conditions, cleanup/session handling and attempt provenance.
3. Per-model compute capability evidence has been made durable, scoped to the
   exact model, backend/compute unit, runtime and device, rather than relying
   only on a currently loaded session.

Until then, this remains planned future work. No tuning controls, runtime
application, profile schema changes or artifact changes are introduced here.


## GenieX shared-session state parity — implemented, 2026-10-10

Both GenieX lanes drive ONE native `LlmWrapper`.
`lib/llm/backends/geniex-session-scope.ts` already owned the conversation OWNER
for both; this milestone makes it own everything else about that wrapper, and
makes the two lanes' rules identical where the wrapper's semantics are
identical. It closes `docs/BUGS.md` #44, #45, #46 and #47, and the two defects
the reconstruction turned up (#56, #57).

Nothing in fallback policy, ranking, multi-hop, thinking semantics or the
settings surface changed.

### Why one module owns all of it

The template is the reason. `LodnarbNpuModule.resetSession`'s own comment states
it: `apply_chat_template` is **incremental** — "on a non-first turn it renders
only the messages after the last assistant one, because the KV is assumed to
already hold the prefix. Nothing in GenieX verifies that assumption." So every
question of the form "may this prompt be appended?" is a question about one
shared resource, and any copy of the answer is a second resource that can
disagree with the first. Two copies existed and both are gone.

| Was | Now |
|---|---|
| `QnnBackend.lastScopeDecision` and `GenieXLlamaCppBackend.lastScopeDecision` — two per-instance records of what the ONE wrapper last decided | `recordGenieXScopeDecision` / `genieXScopeLastDecision` on the scope |
| `QnnBackend.lastTurnTrimmed` as the only record that a trim happened, reset to `false` at the top of every generation | `historyTrimmed` + `historyTrimmedMessages` on the scope; `lastTurnTrimmed` keeps its own, narrower meaning |
| two hand-written dirty reasons per lane for the same events | `GENIEX_DIRTY_REASONS`, one table |
| `describeScope` duplicated in one lane; two different diagnostics key sets | `genieXScopeDiagnostics()`, spread into both lanes' `details` |

What deliberately stays OUTSIDE the scope: `loadedSession()` and its serial (a
fact about a native session, not about its contents), `loadedComputeUnit` and
`devices` (facts about a load), `lastTurnTrimmed` (a fact about one turn, which
is what the run record must carry), and `lastProfile` / `lastError` (facts about
one generation on one lane).

### The reset rules, in order

`genieXScopeDecision(lane, conversationId, { requireFullRender })`:

1. **`dirty`** — the session may hold tokens no message array accounts for.
2. **`empty`** — nothing this process put there; the wrapper is on its first
   turn and renders the whole array, which is the state a reset would produce.
   Checked second on purpose: every rule below asks for exactly that state, and
   paying for it twice buys nothing.
3. **`full-render-required`** — the caller declared its array is not a
   continuation of what the session produced (#47).
4. **`lane-changed`** — the other lane's tokens, rendered by the other lane's
   template. What a fallback handoff inside one conversation performs.
5. **`unowned`** — the pass owns no conversation (`null`, `undefined`, `""`).
   Only a non-empty conversation id may reuse (#56).
6. **`conversation-changed`** — a different conversation.
7. **`reuse`** — none of the above. The common answer, and the point of the
   incremental path: a scope that reset every turn would trade a contaminated
   cache for a full re-prefill on every message.

### The dirty rule, one for both lanes

Every event is a member of `GENIEX_DIRTY_REASONS`, marked by whichever lane
observed it:

| Event | Marked by | Reason |
|---|---|---|
| Stop pressed | `stop()`, both lanes, unconditionally | `cancelRequested` |
| the runtime reported `canceled: true` | `generate`, both lanes | `cancelled` |
| a generation threw — anywhere in the body, including the overflow retry | the generation's OUTER catch, both lanes | `generationFailed` |
| a native reset did not confirm | `resetSession()`, both lanes | `resetFailed` |
| a teardown did not confirm release | `unload()`, both lanes | `teardownUnconfirmed` |
| the next prompt replaces output the session still holds | the caller, via `requireFullRender` | `notAContinuation` |

Three properties:

- **A reset failure keeps its own reason.** The generation catch skips the mark
  when the thrown value's evidence says `operation: "session-reset"`
  (`isSessionResetFailure`), because no generation ran to describe. The same
  exception is written identically in both lanes.
- **Marked where observed, cleared in one place.** `clearGenieXScope()` is the
  only thing that clears it, and it runs after a native reset returned, after a
  fresh load, and after a confirmed release. `noteGenieXScopeTurn` used to clear
  it as well and no longer does: in every correct flow the session is already
  known-clean there, and what the clearing also did was erase a mark that landed
  in between. A Stop pressed during the awaited native reset is exactly that
  window — `stopGeneration()` is deliberately outside the engine lock — and the
  generation that followed then took the incremental path over tokens the cancel
  may have left behind.
- **Cleanup that went normally does not dirty anything.** A confirmed reset, a
  confirmed teardown and an ordinary conversation switch all leave
  `dirty: false`, asserted per lane.

### The `requireFullRender` seam (#47)

`GenerateOptions.renderFullHistory` → `BackendGenerateOptions.requireFullRender`
→ the `full-render-required` rule. The flag describes the **array**, never a
backend, which is why llama.rn ignores it: it is handed the whole array on every
call, which is precisely why the cap worked there and nowhere else.

The one caller is the orchestrator's malformed-JSON correction retry, and it
sets the flag from whether `raw.slice(0, 800)` **actually truncated**. An
uncapped retry's array does match what the session holds, so it keeps the cheap
path. A capped one resets, renders the whole corrected array, and keeps its
`conversationId` — so turn ownership survives the reset and the session is still
this conversation's afterwards.

### History trimming — recorded, not reset

After an overflow retry the KV is built from a trimmed history.
`trimHistoryToFit` drops the OLDEST messages and never the final one, so the KV
stays a valid **prefix** of the array LODNARB sends: the array's last assistant
message is the KV's last assistant message, and the incremental render sends
exactly the new turn. Reuse therefore remains CORRECT, and forcing a full
re-render instead would re-send an array already known not to fit, be refused,
and be re-trimmed on every turn at a full re-prefill each time.

So the session continues and the fact is reported: `historyTrimmed` and
`historyTrimmedMessages` on the scope, cumulative, cleared only by a reset, a
load or a confirmed teardown. `lastTurnTrimmed` keeps the different, narrower
question — did THIS turn trim — which is the only one the run record should
carry. `docs/BUGS.md` #12 (the persisted per-message `History trimmed` row) is a
separate entry and is untouched: the `generation_meta` envelope was deliberately
not changed by a session-state milestone.

### Session serial and provenance — unchanged, and truthful

A serial is issued at LOAD and identifies a native session. A conversation reset
creates no new one (`QairtLlm::reset` zeroes `n_past_` on the wrapper that is
already there), so:

- a cleanup receipt still matches the live session by serial;
- the serial-keyed `fallback-session` claim still describes the live session,
  which is correct — a conversation reset does not stop the session having been
  opened by a fallback, and expiring the claim there would make a conversation
  still running on the fallback stop saying so;
- `compute_evidence` is scoped by artifact and written on a successful
  generation, so a reset neither creates nor retracts one.

Asserted per lane: a reset does not change the serial; a new native session gets
a strictly greater one.

### Concurrency — the existing lock is sufficient

`llm-engine`'s `withLock` serializes `generate`, `loadModel`, `unloadModel` and
`resetConversationSession`, so none of these can interleave: a foreground
generation ending while extraction starts, a load or unload during a reset, a
fallback transition while a reset is pending, and two generations claiming the
wrapper at once are all already single-file. No new mechanism was added.

The one path deliberately OUTSIDE the lock is `stopGeneration()`, which must be
able to interrupt the generation holding it. That is what makes the
"`noteGenieXScopeTurn` no longer clears dirty" change load-bearing rather than
tidy: it is the only window in which a dirty mark can land concurrently with the
scope being updated, and the mark now survives it.

### Diagnostics — read-only, one block, both lanes

`genieXScopeDiagnostics()` is spread into both lanes'
`BackendDiagnostics.details` and rendered as a **Shared GenieX session** block
on the probe card: what it holds, the conversation owner, the last scope rule and
whether a reset was performed, whether incremental reuse is allowed right now
(`genieXIncrementalReuse()`, which is the same decision asked of the scope's own
lane and owner, so there is no second definition to drift from), whether the
history has been trimmed and by how much, and the dirty reason when there is
one. The per-pass turn-trace session line carries `dirty`, `dirtyReason`,
`historyTrimmed` and `turnsHeld` beside the rule. The session serial and the
fallback-session claim relation are already on the Current model card.

## Global turn / engine ownership — implemented, 2026-10-11

There is one native engine and four surfaces that drive it. Before this,
"whose work is running" was assembled from whatever each caller happened to
have: `chat-store.isGenerating`, `assist-store.phase === "thinking"`,
`memory-manager.extractionRunning`, `model-store.inFlightActivation`, and a
process-global stop flag in the engine. Five claims about one resource, none of
which could see the others.

`lib/llm/engine-owner.ts` is now the single answer to:

> Which logical turn or surface owns the engine, and is this caller allowed to
> continue, cancel, reset or replace that work?

It closes `docs/BUGS.md` #42, #43, #48, #49 and the two defects the
reconstruction turned up (#58, #59). Nothing in fallback policy, stickiness,
multi-hop, ranking, the sampler or reasoning-history replay changed.

### What a claim is, and why it is not the lock

`llm-engine.withLock` is unchanged and is not replaced. The two answer
different questions:

| | `withLock` | the engine claim |
|---|---|---|
| asks | may these two NATIVE CALLS overlap | whose TURN is this |
| scope | one `generate` / `load` / `unload` / `reset` | a whole logical turn, across several generations, a teardown and a confirmation |
| on contention | QUEUES | REFUSES, naming the holder |
| can answer a cancel | no — the work a cancel is aimed at may not hold the lock yet | yes |

Refusing is the right answer for a second surface's question. The user pressed
the assistant button while a chat answer was streaming; running their question
after the chat's thirty seconds finish is not what they asked for.

### The four surfaces

`chat` (a thread turn, has a conversation id), `assist` (one spoken
invocation, has none by design, and two of them are two owners), `background`
(memory extraction — never to be mistaken for assist, which is the only other
surface with no conversation), and `system` (load, unload, reset, benchmark:
not a turn, present so a maintenance operation cannot look like an idle
engine).

Turn ids are issued from a counter that only increases for the life of the JS
context and are prefixed with their surface — `assist-7-...`. That is what
makes "two assist turns are two owners" true by construction rather than by a
conversation id neither of them has, and it is what makes a stale claim
harmless: it can never match a later turn.

### Where it is acquired, and where it is NOT

`processMessage` takes it at the first thing that needs the engine, inside the
turn's own `try`, and releases it in that `try`'s `finally`. Deliberately not
at the top: the deterministic layers, the router lane and the no-model return
generate nothing, and a spoken "set a 30 second timer" must not be refused
because a chat answer is streaming. The engine is not what that turn needs.

`drainPendingExtractions` takes a `background` claim and REFUSES when anything
else holds it. Refusing costs nothing — the queue is durable, the rows are
neither cleared nor counted as a failed attempt, and the next boundary runs
them. Waiting would be worse than useless: the pass is only safe in a session
about to be discarded, and by the time a foreground turn had finished that is
exactly what the session would no longer be.

`loadModel` / `unloadModel` / `resetConversationSession` take no claim and
still WAIT on the engine lock, which is correct and was already working. What
changed is that a load now refuses over an unconfirmed teardown (#48), and
that a model activation during a parked fallback confirmation invalidates that
confirmation rather than being executed against (below).

### One pre-emption, and only one

A `chat` or `assist` acquisition takes the engine from a `background` owner.
That is already the policy — the orchestrator calls `cancelExtraction()` at the
top of every model route for exactly this reason (ORCH-1) — and without it the
ownership check would turn a documented pre-emption into a refusal the user
reads as a stuck app.

It goes only that way. Background never takes the engine from a turn, and no
two foreground surfaces may ever pre-empt each other: the engine the assist
overlay would be taking is a chat answer somebody is watching stream. A
pre-empted claim is REVOKED, not released, so its own `releaseEngine` is a
no-op and cannot hand the engine away from the turn that took it.

### Cancellation authority

`stopGeneration(authority)` takes a required `CancelAuthority` and signals
nothing when it does not match the live owner. Three ways to not match, and in
all three doing nothing is the answer: another surface's work is running
(cancelling it is the bug), the engine is idle (a flag set now would be read by
the NEXT generation as its own cancellation), or the claim is from a turn that
has ended.

| Caller | Authority | What it used to do |
|---|---|---|
| chat's Stop button | `{ surface: "chat", conversationId }` | cancelled an assist invocation or a background drain |
| assist's Back / `abandonGeneration` | `{ surface: "assist" }` | cancelled the chat's turn whenever assist's own phase was `thinking` (#43) |
| the extraction timeout and `cancelExtraction` | `{ claim }` | cancelled the foreground turn it was queued behind (#58) |
| the fallback run's latch | `stopRequestedBy(owner)` | read `userStopRequested()`, so any surface's Stop latched the run |
| the stall sequence's own cancel | `{ claim }`, cause `"recovery"` | set the same flag the latch read, so the run cancelled itself (#69) |

Two shapes, because the two kinds of caller know different things. A HOLDER
knows its own turn exactly, which is what makes a stale cancel ignorable. The
Stop BUTTON is a user gesture, not a continuation, and holds no claim — it
knows only which surface it is drawn on and which conversation is on screen, so
it says that and the match is made in one place. A chat Stop therefore belongs
to the THREAD it was pressed in: `authorityMatches` requires the conversation
ids to agree when both sides have one, so a turn running in another thread is
not what that gesture meant. It follows that the Stop button must only be drawn
where it can act — `ChatInput` takes a `canStop` (the conversation-scoped
`responding`) separate from `isGenerating` (the process-wide send refusal), and
drawing it from the latter offered, in every other thread, a button the engine
ignored while it still answered that turn's hidden recovery prompt (#71).

**And a cancellation carries whose decision it was.** `stopGeneration(authority,
cause)` records `"user"` or `"recovery"` on the stop request, because not every
cancellation is the user's: the stall sequence has to stop a generation in order
to CONTINUE the same run — to prove the runtime is free before it may tear a
session down or load another lane. `stopRequestedBy` answers for `"user"` only,
and the run latch is its one production reader. A `"recovery"` cause never
downgrades a `"user"` one for the same turn, so a Stop racing the recovery cancel
wins in either order; the flag is never cleared after the fact, which is what
would create the race instead of closing it. Both causes reach the native layer
identically. `stopCauseFor(claim)` reports it; nothing decides on it except that
latch. See #69.

It follows that an UNOWNED generation cannot be cancelled this way. The only
one left is the developer prefill benchmark, which offers no Stop — so there is
no caller to strand, and giving it one would mean giving it a claim rather than
a hole here.

### Awaiting consent

While a fallback confirmation is on screen NOTHING is generating, the primary's
session has been released, and the turn is unmistakably still live. Reporting
that as idle is how a consent granted thirty seconds later executes against a
session something else built in the meantime. So `awaiting-consent` is an owner
STATE, set by the executor through `ports.noteOwnerState` and reported.

The claim is held across the wait, so no other chat message, assist invocation
or background extraction may start. A model activation still can — it is not a
turn, takes no claim, and the engine lock is free while a promise is parked —
and that is the staleness case. After the wait the executor checks both halves
before it loads anything:

* **the turn** — `ports.ownerStillLive()`. A teardown, the app being
  backgrounded or a superseding invocation can end the turn without anyone
  pressing Stop, and then there is nobody to show an answer to and nobody whose
  approval it was.
* **the engine** — nothing should be loaded at that point, so a non-null
  session is positive evidence that something else built one. Both refuse with
  `fresh-check-refused` and the sentence "Send the message again": a stale
  consent fails honestly and requires a fresh turn rather than executing.

The consent store's resolver also carries its `runId` now, so a late tap cannot
settle the next proposal (#59).

**The wait is not followed by `generating`, and that was #63.** The executor
used to set `generating` the moment consent returned, so the two fresh checks,
the transition gate and a multi-gigabyte load were all reported as decoding —
and a turn stranded in the load was indistinguishable from a turn producing
tokens. There is now a fifth state, `loading`, set immediately before
`ports.load`, with `generating` set immediately before `ports.generate`. Each
of the two long waits names itself, and the no-consent path
(`askBeforeFallback` off) is covered by the same two lines rather than by a
transition that only happens when a dialog was shown.

### Every terminal path releases exactly once

`processMessage`'s `finally` covers all of them: a rendered answer, a tool
call, a confirm card, a failure before output, a failure after output, a
cleanup that was not confirmed, a tool-protocol failure, a fallback that
succeeded, a fallback that failed, a cancellation and a throw. In a `finally`
rather than at each return for the same reason the trace is: instrumenting the
returns individually is how a path gets missed, and a missed path here is a
"busy" state nothing can clear for the life of the process (which is what #41
was, in the store).

A release that cannot find its own turn is a no-op. A restart begins with no
owner, whatever model the registry still has selected, because the slot is the
only state and nothing is persisted.

### Every post-primary path RECORDS exactly once, too (#62)

Releasing the engine and recording what happened are different guarantees, and
only the first one held. `FallbackExecutionRecord` was published once, by
`finish`, so two states produced no record at all: a run still in flight, and a
run that stopped without reaching a terminal path. Diagnostics then showed
whichever earlier run had finished last — which on device meant a stranded
fallback was read beside a *primary-succeeded* record from seven minutes
earlier.

Two changes, both inside `fallback-executor.ts`:

* **`stage` is a cursor.** The record is published when the run begins
  (`primary-generating`) and republished as the cursor advances — `cleanup`,
  `fresh-checks`, `consent`, `fresh-checks`, `transition-gate`,
  `fallback-load`, `fallback-generate`. `finish` still overwrites it with the
  stage the run stopped at, so a terminal record reads exactly as before, and
  the slot holds the executor's own object by reference, so there is still ONE
  writer for ONE run. `finishedAt === null` is now a live state, reported by
  `fallbackHeadline` as *in flight — stage: X* and without `attention`.
* **An unexpected throw is recorded with the cursor's stage.** Every refusal
  goes through `terminal()`, which records; a throw from a port or a reader
  that nothing anticipated unwound past all of it. `terminal()` now throws a
  module-private sentinel and a guard around the post-primary sequence records
  a `not-attempted` terminal naming the stage and the thrown message for
  anything else. There is exactly one `throw err`, so the caller still hears
  the PRIMARY failure on every path.

**No timeout was added.** A generic watchdog on the fallback generation would
have made every one of the questions above unanswerable: a deterministic
internal strand and a slow native decode would both have ended in the same
recovered state with the same sentence. The staging is what distinguishes them,
and it costs nothing.

### The trace and the execution log

`beginTurn` takes a surface and keeps one open turn PER surface; every
`noteTurn*` says which surface it is recording against. A surface key rather
than the claim, because an assist turn may legitimately EXIST while a chat turn
generates — it just may not generate. `FallbackExecutionRecord` carries
`surface` and `turnId`, which is what makes the one process slot readable now
that two runs can no longer overlap.

### Diagnostics — read-only, one block

`lib/diagnostics/engine-ownership.ts` composes the claim, the loaded session
and the parked proposal, because the two questions a reader has can only be
answered side by side: can the Stop on screen reach this work, and is that
confirmation still worth anything? One definition, read by both the screen's
**Engine ownership** section and the text report, so the two cannot describe
ownership differently. The headline carries `attention` for a stale
confirmation, because approving one cannot execute and the user has no other
way to find that out.

Two rows exist because nothing else could state them. "Cancellable by" is
asked through the same predicate the cancellation rule uses
(`authorityMatches`), never re-derived — a second predicate there is how a
screen comes to promise a Stop that does nothing. And a turn that owns the
engine with NOTHING loaded is named as such rather than reading as idle: that
is the window a fallback runs in between its cleanup and its load.

### What was deliberately NOT done

No job scheduler and no priority queue. One owner, one documented pre-emption,
and refusal everywhere else. Assist still has no conversation identity of its
own — see #56; giving it one is a product decision about whether a spoken turn
can be followed up, not an ownership fix. #50 (the never-constructed
`cancellation: "cancelled"` receipt field) is untouched: the executor's latch
checks are the live rule, and the field is debt to delete or to stamp, which is
a cleanup-receipt decision rather than an ownership one.

## The generation cursor, and the one bounded wait — implemented, 2026-10-11

### Why a fourth diagnostics module

`docs/BUGS.md` #66. A fallback run reached stage `fallback-generate`, the owner
reported `generating`, no token arrived, and the lane's promise neither resolved
nor rejected. Nothing in the process could say which wait that was, and the
three existing modules each answer a different question by construction:

| Module | Answers | Why it is silent here |
|---|---|---|
| `run-record.ts` | what ran most RECENTLY | written when a lane FINISHES |
| `generation-metadata.ts` | what produced THIS message | there is no message |
| `turn-trace.ts` | where THIS TURN's answer came from | a pass needs text |
| `engine-owner.ts` | whose turn it is | `generating` for healthy and stranded alike |

`lib/llm/generation-progress.ts` is the fourth: ONE process-local cursor for the
generation that has not come back, with four phases and one writer.

```
lock-wait        the call exists and is QUEUED on the engine mutex. No lane has
                 been asked for anything, so the wait is another engine
                 operation's — which rules the native layer out entirely
lane-dispatch    the lock is held and the loaded lane's own generate was
                 entered. From here the wait is the runtime's: a chat template,
                 a bridge call, a prefill
streaming        at least one token crossed back. Whatever else is true, output
                 is being produced
settled          the lane's promise resolved or rejected
```

`llm-engine.generate()` is the only writer, because it is the only place that
sees all four points for every lane: the lock it takes itself, the dispatch it
performs itself, and the tokens it already forwards through `onToken` (wrapped
ONCE there, so both lanes count identically and the `!!onToken` the GenieX
branch uses to decide `streamTokens` keeps its meaning). No backend writes here
— a per-lane writer would be a second answer about one shared engine, which is
the defect class `geniex-session-scope.ts` exists to end. A `settled` cursor is
kept rather than cleared, because "the last generation finished" and "nothing has
ever generated" are different facts and only the second is null. Rendered as
Diagnostics → *Engine ownership* → **Generation cursor**, and quoted verbatim in a
stalled run's terminal detail. It decides nothing.

### The zero-output threshold, and who decides

`STALL_RECOVERY_INTERVAL_MS` (180 s), in `lib/llm/stall-recovery.ts`, on a
FALLBACK attempt only — including a user-authorized recovery hop, which is one.

**It is a bound on the first token, not on the generation.** The first token
cancels the deadline, and the executor additionally refuses to treat a raced
deadline as a stall when any token was observed — so the zero-output rule is
structural rather than resting on the timer's cancellation landing first. A
decode of 4096 tokens at one token a second is therefore never touched; a prefill
that never answers is.

**This does not reverse the "no timeout" decision.** That argument is that a
watchdog makes a deterministic internal strand and a slow native decode end in
the same recovered state with the same sentence. A zero-output bound is exactly
the form that separates them, and the generation cursor above says which it was.

**Why a fallback attempt and not the primary.** The primary is the lane the user
selected and its failure is what starts a run. A fallback attempt is already the
abnormal path, it runs on a session the run built mid-turn, and when it does not
come back the engine stays occupied by it for the life of the process.

**The number.** A little over twice the slowest full re-prefill ever measured on
device (64–79 s on a Pixel 10 Pro, Qwen3 4B Q4_K_M — `docs/GAMEPLAN.md`),
against a lane that has emitted nothing. It did not need to change when the
behaviour did: now that crossing it only ASKS, a false trip costs an
interruption rather than an abandoned answer.

#### Crossing it asks; it does not act

The first version of this terminalized the run on expiry. That decided something
only the user can decide — whether a lane silent for three minutes is stuck or
merely slow on THIS device, with THIS model, for THIS prompt — and the cost of
being wrong runs both ways: abandoning a working prefill, or sitting on a dead
one. LODNARB has no signal that separates them, so it says what it can observe and
asks.

What the prompt carries, all of it observed: the model and lane that are silent,
this interval's wait and the total since dispatch, the tokens (`0` by
construction, carried so a reader sees it stated), the engine's own generation
cursor **verbatim** — `lane-dispatch` means the runtime has not answered,
`lock-wait` means the call never got the mutex, and those are different bugs —
which interval this is, how many times Wait has been chosen, how many hops the
user has already authorized, and what the next lane would be. No recommendation
and no default: the four answers are drawn flat.

| Choice | Does | Never claims |
|---|---|---|
| `stop` | cancel; end the turn; the model stays **resident** | that the runtime is free unless the call came back |
| `stop-and-unload` | cancel, then release the exact session | "unloaded" without a receipt that confirms it |
| `next-fallback` | cancel, prove the release, load the next lane | anything — it REFUSES if the release is unproven |
| `wait` | nothing at all; re-arm the same bound | — |

`stop` leaves the model loaded on purpose: the session is a legitimately loaded
one the next message will use, and tearing it down would turn a Stop into another
multi-gigabyte load. That is the same reasoning as the Stop-during-load case
(`docs/BUGS.md` #49).

#### `awaiting-stall-decision`, and why neither existing state would do

A sixth `EngineOwnerState`. During a consent wait NOTHING is running — the
primary's session has been released and the target is not loaded — whereas here
the native call is very probably still in flight and still holding the engine's
mutex while nobody waits on it. `generating` hides that nobody is watching;
`awaiting-consent` would tell a reader the engine is free when it is the exact
opposite. The run record's cursor says it too (`stall-recovery-prompt`), and
`lib/diagnostics/engine-ownership.ts` → `stallRecoveryValidity` answers whether a
parked prompt still belongs to the turn that owns the engine — the same three
answers `consentValidity` gives, for a wait that means the opposite thing.

#### Cancellation has to SETTLE, and that is not a JS flag

`ports.cancelGeneration()` resolving says only that the request was delivered.
**Settled** means the abandoned generation's own promise came back, which is the
only evidence this process has that the native call released the engine's mutex.
`STALL_CANCEL_SETTLE_GRACE_MS` (30 s) bounds the wait for it.

Until it is true: **nothing is torn down and no model is loaded.** A teardown or
a `loadModel` issued then would queue behind a call nobody can account for, which
is build 1085's own failure reproduced deliberately. The trade-off is stated
rather than tuned away — too short refuses a teardown that would have been safe a
moment later, too long leaves the user watching a spinner — and refusing is the
direction to err in. `stall.cancelSettled` is the field; `stall.lateSettlement`
is the different, weaker fact that the call eventually came back at all.

`wait` touches none of this. The same generation, session, owner and native call
stay exactly as they are; the bound is re-armed from the moment the user chose
(`interval.nextIntervalStartedAt === interval.choiceAt`, and the next interval's
`intervalStartedAt` is that value); exactly one timer exists at a time, because
each interval cancels its deadline before arming the next; and there is **no
retry limit** — the loop ends when the user ends it.

#### Automatic one hop, explicit many

`FALLBACK_ATTEMPT_LIMIT` (2) is unchanged and is a bound on what LODNARB does
**unasked**. The attempt loop has exactly ONE way back to its top: a
`next-fallback` choice. Every other path out of the body returns or terminalizes,
so a second hop cannot arrive from a drifted counter, a reclassified failure or
an added retry — it arrives because somebody tapped a button that named the model
it was about to try.

The record keeps the two apart by construction, and they must never be added into
one "attempts" figure:

| Field | Is |
|---|---|
| `fallback` | the AUTOMATIC attempt (number 2), the only one LODNARB reaches by itself |
| `recoveryHops` | attempts 3+, each one needing a separate explicit choice |
| `explicitRecoveryHops` | AUTHORIZATIONS, so `>= recoveryHops.length`; the gap is the refusals |
| `attemptLimit` | still 2 — the automatic budget in force |

A hop reuses the contract's cleanup proof (`attemptCleanupFromReceipt` →
`cleanupAuthorization`) and its fresh admission (`freshAttemptDecision`)
UNCHANGED, bound to its own attempt number and its own target. It deliberately
does **not** run `fallbackTransitionDecision`, and the reason is stated rather
than worked around: a stalled attempt's failure class is `unknown`, which
`fallbackFailureDecision` makes terminal — correctly, because nothing classified
it and an automatic retry would be a guess. The authorization here is the user's,
so claiming the contract allowed it would be exactly the "re-derive a refusal"
mistake this layer avoids everywhere else. What is NOT relaxed is the physical
part: cancellation settled, session authoritatively released, next target through
the same fresh gate.

Candidate selection is `oneHopFallbackTarget` from the lane below the stalled
attempt's, which makes repeating a lane impossible. The prompt's `nextCandidate`
is **advisory** — resolved from the planner input the run froze — and the
authoritative selection runs against a planner input read AFTER the release, on a
device that has since freed several gigabytes. When no candidate remains the run
terminalizes `exhausted` at stage `no-target`, with the stalled session already
released.

#### A response is checked, never trusted

A prompt can be on screen for minutes, during which the turn can end, the session
can be replaced and another interval can open and close. A tap carries eight
identity fields — prompt instance, run, turn, surface, conversation, session
serial, attempt, interval — and `stallRecoveryResponseMatches` requires all
eight with `===`. Three things override a choice to `stop`, each with its reason
recorded on the interval:

- the response did not match this prompt instance (`choice: "unanswered"`);
- the turn no longer owns the engine, exactly as at the consent wait;
- the run was cancelled while the prompt was open.

So a stale `next-fallback` can never load a model, and a late `wait` cannot keep
a turn alive that has already ended.

#### Conversation scoping

`stallRecoveryVisibleIn` is the one rule, read by the dialog and by its tests, so
a screen cannot widen it the way `isGenerating` once widened the responding
placeholder (`docs/BUGS.md` #68). Only the chat surface draws a prompt, and only
in the conversation whose turn owns the stalled generation; a null id on either
side is "not this conversation" rather than a wildcard. Other conversations show
no prompt and no responding placeholder, while `ChatInput` still reads the global
engine-busy flag — a second send must be refused wherever the user is.

**Dismissing resolves nothing.** The modal's `onRequestClose` is a no-op and
leaving the screen unmounts the dialog without touching the parked promise, so
the prompt is still pending on return. That is the opposite of the consent
dialog, deliberately: a declined consent costs a fallback the user can ask for
again, while a stall decision is about a native call still in flight, and reading
"back" as any of the four answers would either abandon a working prefill or
release a runtime nobody asked to release. The ONE external resolution is the
chat Stop button, which is honoured as `stop` and recorded as `stop`, because
that is what the gesture means.

#### What is recorded

`FallbackExecutionRecord.stallRecovery` holds one
`StallRecoveryIntervalProvenance` per threshold crossing, across attempts, with
everything needed to reconstruct the whole stall: the dispatch time, this
interval's start and the threshold crossing, the per-interval and total waits,
tokens ever observed, the cursor's sentence, when the prompt opened, the choice
and its timestamp, the waits taken before it, the re-armed interval's start, the
cancellation (requested at, settled, after how long, error), the teardown
(attempted or refused, status, authorized, reason), the next candidate and why it
was chosen, the fresh gate's verdict, and one sentence of outcome.

`attempt.stall` additionally summarizes the stall that ENDED an attempt:
`intervals`, `choice` (null when nobody answered), `cancelSettled`, and
`lateSettlement`. An attempt whose intervals all ended in `wait` and which then
answered has NO `stall` — it was not ended by one — and its intervals are in
`stallRecovery` where they belong.

**Late settlement is diagnostic only.** The abandoned promise keeps one handler,
which writes `stall.lateSettlement` once if it ever comes back, republishes the
record, and touches nothing else — not the terminal, not the stage, not
`finishedAt`, and there is no path from it to a value the caller sees. "resolved
12.4s later" means the cancel reached the runtime; "never came back" means the
engine's mutex is held by a promise that will never resolve and only a restart
clears it. **No recovery path can reclaim that mutex**, and none pretends to:
that is precisely why `stop-and-unload` and `next-fallback` refuse rather than
proceed, and why `stop` still ends the TURN. A `never came back` reading is the
evidence a native-side fix would need.

#### What this is NOT

The ordered user-defined fallback-chain UI is still unbuilt
(`docs/ROADMAP.md` → *Fully customizable execution pipeline*). `next-fallback`
uses the CURRENT configured candidate ordering — the profile's lane order,
descending — and the executor's semantics are deliberately compatible with an
arbitrary user-defined order arriving later: the loop asks
`oneHopFallbackTarget` for the next target and takes no other view of ranking, so
a future ordering replaces that one call.

### The repairs the audit asked for — 2026-10-12

A read-only adversarial audit of the commit above, before any device
validation. Four defects (`docs/BUGS.md` #69-#72) plus two that were the same
defect in two places. Three of them share a shape: the executor acted on a
belief about the engine, the lane or the user that had stopped being true.

**The prompt is void the moment its premise is.** It asks about one state —
this attempt is in flight and has produced nothing — and that state can end
while the dialog is on screen, which is precisely what happens when the lane
was merely slow. The zero-output rule used to be enforced only where the prompt
was OPENED, so tokens streamed into the bubble under a dialog reading `Tokens so
far 0`, and a later tap cancelled a generation that was producing text or had
already answered. Now:

| Event | What is withdrawn | What the run then does |
|---|---|---|
| first token | the prompt instance, `first-output` | leaves the generation running, unbounded |
| the generation resolves | `settled-resolved` | delivers that result as the turn's answer |
| the generation rejects | `settled-rejected` | records the REAL failure class, not a stall |

Both halves happen in the same synchronous step as the event: `voidOpenPrompt`
withdraws the instance through the `closeStallPrompt` port (the store drops it
and resolves its parked promise with `null`, which is not one of the four
answers) and latches the reason for the interval row. The executor then re-asks
the question directly after the await rather than trusting the store, because
`Promise.race` reports which promise won and not what became true while nobody
was looking: an answer is honoured only if `emittedAttempt === 0` and the attempt
has not settled. A tap that arrived anyway is recorded as REFUSED. A voided
interval did not END its attempt, so it carries no `stall` and the attempt's own
`result` says what happened instead.

**A cancellation that never settles blocks the runtime, explicitly.** Refusing
the teardown was right and was not enough: every engine operation is `withLock`ed,
so the next message queued behind the abandoned native call and never came back
(`lock-wait`, for the life of the process). `lib/llm/runtime-block.ts` names the
condition; `generate`, `loadModel` and `unloadModel` each return a
`RuntimeBlockedError` **before the lock**, as a rejected promise. The unload is
refused too — a release is exactly what somebody in this state wants and it
cannot be given, because it would queue like everything else. Nothing claims the
runtime is clean, restart stays the escape hatch, and the block lifts on
EVIDENCE: one handler on the abandoned promise clears it if that call ever
returns.

**Option A marks the session it leaves loaded.** Resident is still A's contract,
but the resident session is the one that just said nothing, and the stickiness
policy refuses it a second fallback — so the next message ran on it as an
ordinary primary attempt with no bound at all. `FallbackSessionClaim.stoppedAtStall`
(serial-keyed, so it expires with the session) is written by A, and a run whose
loaded session carries it gives its PRIMARY attempt the same first-output
deadline — the only bound this executor puts on a primary. Crossing it opens the
same prompt, because `wait` is the right answer for a lane that is merely slow,
and that path honours exactly what it can:

| Choice | On a marked primary |
|---|---|
| **Wait** | re-arms from the moment of the choice; nothing else changes |
| **Stop run** | cancels, ends the turn, leaves the model loaded |
| **Stop + unload** | releases the resident session through the contract's own readers, and claims nothing it cannot attest |
| **Try next fallback** | advances ONE further candidate, as a user-authorized recovery continuation. Enabled whenever a real eligible candidate exists — see below |

The mark is a bound, not a diagnosis, and is deliberately not a reason to
unload. A token cancels it, so a marked session that is merely slow answers
normally. Since 2026-12-25 every primary attempt that streams its answer has this
prompt, marked or not; only a pass without streaming (the JSON correction) has none.

**A later stall is a NEW stall event, and C is legal for it.** The resident
session here is always a claimed fallback session — that is where
`stoppedAtStall` lives — so `stickyFallbackRefusal` refuses it another hop, and
the first version of this path took that as the end of the matter: C was drawn
disabled and a tap that arrived anyway was refused in those words. That applied a
bound meant for the AUTOMATIC budget to a decision the user was making, and it
left a device whose primary and whose one fallback had both gone silent with two
remaining courses of action — restart, or Manage Models — while the profile still
named lanes nothing had tried (`docs/BUGS.md` #73).

What makes the hop legal is a state transition rather than an exception, and the
order is the whole of it:

| # | Step | What refuses |
|---|---|---|
| 1 | cancel, cause `"recovery"` | nothing; a genuine `"user"` Stop is never downgraded |
| 2 | wait for the abandoned generation's own promise | not settling → refused, and the runtime is marked BLOCKED |
| 3 | release that exact session | a receipt that does not authorize continuing → refused, nothing claimed |
| 4 | **drop the sticky claim keyed by that serial** | a serial that is not the claimed one → answers false, drops nothing |
| 5 | re-read the planner input | unreadable → `fresh-check-refused`; a stale snapshot is never authority |
| 6 | first lane BELOW the released one | no lane, no saved choice, or a choice that no longer resolves → `exhausted` |
| 7 | `freshAttemptDecision` | the contract's own words, unchanged |
| 8 | load, generate | filed in `recoveryHops`; `record.fallback` stays null |

Step 4 is the one that is new, and it is deliberately not a bypass:
`stickyFallbackRefusal` is still ASKED at step 6's own gate and still refuses a
claim that is somehow still live. The claim is dropped because it describes a
session that no longer exists, on the confirmation that released it, and the
clear is serial-keyed for the same reason the mark is — see
`releaseFallbackSessionClaim` and `FallbackExecutorPorts.releaseStickyClaim`. Two
gates are skipped and each was already skipped by the in-loop hop for a stated
reason: `fallbackTransitionDecision`, because a stalled attempt is `unknown` and
the contract makes that terminal for an automatic retry; and the consent dialog,
because the tap on a button that named this lane IS the consent.

The automatic bound is untouched by any of this. `FALLBACK_ATTEMPT_LIMIT` stays
2, `record.fallback` is null on a run that only ever hopped by authorization, and
`explicitRecoveryHops` counts the authorizations — one candidate per choice,
chaining still impossible, and the two numbers still never summed.

**The interval row is published when the threshold is crossed.** `choice: null`
means STILL OPEN; the row is then mutated and republished in place — one logical
row per interval, never a second entry — and carries `invalidation` and
`runtimeBlocked`. Appending it after the answer meant the record said nothing at
all about a prompt that was on screen for minutes, which is the same reader
problem #62 fixed by making `record.stage` a cursor. The interval counter is the
RUN's: a local copy in the fallback loop restarted it at 1, so a prompt opened by
the bounded primary and the first prompt of the fallback attempt shared an id —
and a prompt id is what a tap is matched by.

**One definition of each physical fact.** `settleAbandonedCancel` (the cancel,
the bounded proof, and the block that follows a failure to settle) and
`releaseSessionAuthoritatively` (the teardown, through `attemptCleanupFromReceipt`
and `cleanupAuthorization`) are module-level and shared by the bounded primary
and the fallback loop, so a recovery teardown cannot come to mean something
weaker by "released" than the automatic path does.

### The synthetic fallback stall — a test seam for the recovery path, 2026-10-25

**It exists only to reproduce the physical recovery path on demand.** A real
zero-output fallback stall cannot be arranged by a tester, and
`/fallback-inject fail-before-output` exercises fallback SELECTION but then
generates for real. So the A/B/C/D prompt could only be validated when a lane
happened to hang. Two `/fallback-inject` cases close that gap:

| Case | Primary | Fallback attempt (attempt 2) | What a cancel does |
|---|---|---|---|
| `stall-fallback-before-output` | fails before output, exactly as `fail-before-output` | dispatched to a synthetic zero-output call | settles it, as a real lane settles a cancelled call |
| `stall-fallback-never-settles` | same | same | is recorded and ignored — the 30 s grace runs out, the runtime is BLOCKED, restart required |

**A hidden release test seam — debug/test injection, hidden from the release
slash picker but manually invokable for physical validation.** Arming is
unchanged: typed into the chat composer, exact `/fallback-inject <case>`
syntax (case-insensitive), origin `"user-typed-input"` only — model output,
tool output and restored history are refused — one-shot, never persisted,
cleared by a restart. The arm message says what the case will do. The ONLY
build-dependent thing is the picker: the two `stall-*` rows carry a per-argument
`devOnly` and are offered only in a `__DEV__` bundle, so an ordinary release
user browsing `/` is not invited to block their own runtime. They are not
build-gated where they are ACCEPTED — the recognizer and
`armFallbackFailureInjection` take no build flag — because physical validation
is done on release APKs, exactly as for `fail-before-output`, whose release row
is unchanged.

**Where it sits, and why that is faithful.** The decorator
(`fallback-failure-injection.ts`) fails the primary and PRIMES the run's next
`generate` — the fallback attempt — through `lib/llm/synthetic-lane-stall.ts`,
dropping the prime again in the same synchronous call. A primary skipped before
execution is never failed, so nothing is primed for that run (see *Failure
injection* → execution-stage aware). `llm-engine.generate`
takes the prime at entry and, inside the lock, after the cursor has reached
`lane-dispatch` on the loaded lane, returns the synthetic call **in place of the
lane's own `generate` and of nothing else**. So the attempt's promise is a real,
outstanding engine generation:

- the engine lock is held for as long as it is outstanding, so a teardown or a
  load queues behind it exactly as behind a native call;
- the generation cursor stays at `lane-dispatch` with zero tokens — where a
  native zero-output stall leaves it — and is stamped `synthetic`, so every
  sentence that quotes it (the prompt's Engine row, each interval row, Engine
  ownership) says SYNTHETIC;
- no token is ever forwarded, so the executor's own 180 s detector
  (`STALL_RECOVERY_INTERVAL_MS`, unchanged) fires and opens the real prompt
  through the real store;
- only a Stop that `stopGeneration` ACCEPTS reaches it, after the authority
  check and with the cause the engine recorded (`"recovery"` for the executor's
  cancel; `"user"` for the chat Stop in the owning thread). A Stop from another
  conversation or surface is ignored by the engine, so it can neither answer
  the prompt nor settle the call;
- settlement is on a later macrotask with a real lane's cancelled-zero-output
  shape (empty text, `stoppedByUser: true`, no run record), never inside the
  `stopGeneration` call;
- **Wait** needs nothing: the executor keeps awaiting the same promise, and the
  synthetic record's `dispatches` stays at 1 to prove it.

Nothing above the engine is told the seam exists: the executor, its timers, the
interval loop, settlement, cleanup, the runtime block, the sticky claim and the
prompt store are production code, unchanged. A recovery hop (C) generates on a
real lane.

**Diagnostics.** `ConsumedFallbackInjection.syntheticStall` records the mode,
the attempt it stood in for, dispatch time and count, every Stop that reached it
with its cause, and whether and by which cause it settled. Diagnostics → *Last
fallback execution* prints a `SYNTHETIC FALLBACK STALL` block beside the real
interval rows: settles-on-cancel, intervals and choices, stops, settlement,
cleanup, runtime block, whether C hopped and whether D continued the original
call; the clipboard summary carries one line. The chat failure bubble's
test-injection line adds that the fallback's silence was synthetic too.

**Not changed:** the 180 s and 30 s constants, cancellation attribution, the
eight-field response match, first-token invalidation, settlement-gated
teardown, the runtime block, serial-keyed claim release, the explicit
authorization for C, and `fail-before-output` and the other injection cases.

## Fallback session stickiness — implemented, 2026-10-11

What the turns AFTER a one-hop fallback do, and on whose decision.

### What the behaviour was, and why it was not a policy

A successful fallback leaves another model loaded and the user's selection
untouched. Every turn after it ran on that fallback, correctly — and for a
reason nothing in the app had decided. The whole of the mechanism was one
condition in `chat-store.ensureModelLoaded`:

```ts
if (active && !isLoaded()) { ...load the selected model... }
```

`isLoaded()` asks whether ANYTHING is resident. So after a fallback the
selection was never reconsidered again: not on the next turn, not in another
conversation, not on the assist surface, not for the life of the process. The
sentence describing it is "whatever happens to be loaded wins", which is a
load-bearing policy expressed as the absence of one. Nothing could state it,
refuse it or report it — and the one thing it implied that was genuinely wrong
(`docs/BUGS.md` #60, a session descending a second profile lane on a later
turn) could not be found by reading it.

Everything below leaves the behaviour of the ordinary paths unchanged. What
changed is that there is now a decision with a name.

### The policy, in four rules

1. **A fallback's session is sticky from the moment it exists.** The loaded
   fallback session keeps answering. The selected primary is not retried
   automatically — not on the next turn, not after N turns, not on a timer, not
   on a conversation switch. The claim is written at the LOAD, not at the
   answer: see *The claim, and when it is written* below (#61).
2. **The scope is the SESSION, which makes it the process.** The claim is keyed
   by the engine's session serial, so it ends when that session ends and no
   sooner, and never survives a restart.
3. **One AUTOMATIC hop per SESSION, not per turn.** A session a fallback opened
   may not fall back BY ITSELF. #60. It is a bound on what LODNARB does unasked:
   an explicit `next-fallback` at a zero-output prompt may still advance one
   candidate, once that session has been authoritatively released and its claim
   dropped on the confirmation. #73.
4. **Recovery is user-driven and explicit.** `/fallback-retry-primary`, or a
   `next-fallback` choice at a stall prompt.

`lib/llm/fallback-stickiness.ts` is all four, pure: no engine, no registry, no
store, no I/O. The claim (`lib/llm/fallback-session.ts`) is the record of what
happened; this is what follows from it. A policy that could also write the
record would be able to make its own premise true.

### Why automatic retry of the primary was rejected

The four options weighed were: stay (A), retry the primary every turn (B),
retry after a cooldown or a condition (C), and ask the user at the end of a
fallback (D). B and C lose on every axis this build can measure:

- **the failure is a property of the device and the model, not of the turn.** A
  bundle that will not load, a context that will not fit, a lane whose runtime
  is absent — none becomes untrue because another message arrived. The expected
  value of an automatic retry is another failure;
- **it is not free.** A retry releases a working multi-gigabyte session and
  builds another. A cold QAIRT prefill is measured on this device in tens of
  seconds. Paying that per turn, to fail, is the worst available use of the
  battery and the thermal budget;
- **it re-asks.** `askBeforeFallback` defaults to on, so each failed automatic
  retry raises the consent dialog again. A policy whose steady state is a modal
  every turn is not a policy;
- **nothing observes recovery.** There is no thermal reader, no memory-pressure
  signal and no backend budget in this build — `deviceResourceCheck` returns
  `unknown` and says so — so C has no condition to read. Elapsed time is not
  evidence that anything changed.

D was rejected for a narrower reason: the user has just answered one modal (the
consent dialog) about this exact switch, and a second question immediately
after it, about a turn that has not happened yet, is a worse way to ask than a
command they can send when they actually want it. The ask-at-the-end variant
also has nothing to offer the non-interactive surface, where consent is
declined outright.

So: A, with a one-gesture exit. The one case where the primary IS retried
without being asked for is a restart, and that is not a policy — it is what
having no session and no claim produces.

### Why the scope is NOT the conversation

Conversation-scoped stickiness is the intuitive answer and is not implementable
as stated, for a physical reason rather than a limitation of this code: there is
one native session. Honouring "conversation B uses the primary" means unloading
the fallback and loading the primary on the switch into B, and the reverse on
the switch back into A — a full teardown and a cold load each way, where the
primary load is the one just observed to fail, and where `askBeforeFallback`
then asks again. The likely end state of enforcing it is a dialog on every
switch and the same fallback.

The honest arrangement: **the session is sticky, the conversation is
provenance.** `FallbackSessionClaim.originConversationId` records which
conversation earned the switch and nothing compares it — it is deliberately not
part of `fallbackSessionStillLive`. Each turn that runs on the session stamps
its own `GenerationMetadata.fallbackSession`, in every conversation, which is
the one property conversation scoping was wanted for and is a reporting
property rather than a routing one. Audited as a leak and recorded as accepted
in `docs/BUGS.md` → *Not a bug: a fallback session serves conversations it did
not fall back for*.

Assist and background extraction inherit the session for the same reason and
with the same reporting. Neither can load a model: extraction calls `generate`
and routes by what is resident, and the assist surface calls
`chat-store.ensureModelLoaded`, which takes the same decision.

### Next-turn routing — `nextTurnRoute`

Explicit, and never derived from "whatever backend happens to be loaded".
Seven bases, for the same reason `CurrentModelRelation` has seven relations:
each needs a different sentence, and a decision function that cannot name the
state it is in is how the old condition became the rule.

| Basis | Target | Loads? |
|---|---|---|
| `nothing-loaded` | the selection | **yes** — the only one |
| `selected-is-loaded` | the live session | no |
| `sticky-fallback` | the live session | no |
| `no-selection` | the live session, or nothing | no |
| `unidentified-session` | the live session | no |
| `unexplained-session` | the live session | no — **attention** |
| `superseded-selection` | the live session | no — **attention** |

Two properties are load-bearing.

**Residency and identity are separate inputs.** `resident` is
`llm-engine.isLoaded()` and `live` is `loadedSession()`, and neither is derived
from the other: the engine answers them from the same lane state but not with
the same completeness — `isLoaded()` is true for a resident session whose lane
records no identity, for which `loadedSession()` is null. Deriving residency
from the identity would make that case read as "nothing is loaded", and the one
basis that loads would then build a second session over a live one.
`nothing-loaded` is therefore exactly the condition this decision replaced, and
the ordinary paths behave as they always did.

**Only `nothing-loaded` loads.** `superseded-selection` and
`unexplained-session` are defects, and they are REPORTED rather than corrected:
`ensureModelLoaded` is also called from a screen's focus effect, and tearing
down a live session to spend a cold load on its own initiative is not something
that path should decide. `/fallback-retry-primary` is the one gesture in the app
allowed to replace a live session on purpose.

`superseded-selection` is why the claim carries `primaryModelId` rather than
only a name: a claim excuses leaving the SELECTED model unloaded only if it is
the model it replaced. A display name cannot answer that — two rows can share
one — and without the id the claim would excuse withholding any selection,
including one chosen after the failure.

### The claim, and when it is written (#61)

**At the load, and again when a generation on it answers.** It used to be
written by `generateWithFallback` after `runGenerationWithFallback` resolved
with a `fallback` summary — so it existed only for a fallback that had
*answered*, and every path between a successful load and a resolved generation
left a fallback model resident with nothing claiming it: a failed fallback
generation, a Stop during the load (where the target deliberately stays
loaded), and a generation that never returns.

That cost two things. Diagnostics called the resident session `unexplained` and
`nextTurnRoute` called it `unexplained-session`, both marked `attention`, both
saying "nothing accounts for it" about a session LODNARB had just built on
purpose. And `stickyFallbackRefusal` found no claim, so **rule 3 did not apply
on the failure path** — a fallback whose generation failed left a session whose
hop nobody had spent, and the next turn could descend a second profile lane
from it, which is #60 surviving on the branch #60 did not cover.

`FallbackExecutorPorts.noteFallbackSession` is the one writer, called by the
executor after a successful `ports.load` and again after a generation that
produced text. The claim's identity is the serial read from the ENGINE, so a
lane that names no session is not claimed at all — which is honest: that state
is `unidentified-session`, not a defect. `FallbackGenerationResult.stickiness`
is gone, because nothing outside the executor writes the claim any more.

A load cannot say that the fallback WORKS, so `generated` is a separate field
rather than folded into the claim's existence: `false` at the load, `true`
after an answer. **Nothing routes on it** — the session is used either way,
which is the policy — and every sentence the claim appears in reads it, so no
screen says a fallback "answered" when it did not. `fallbackModelName` stays
null until a run record supplies one.

Four fields, each because the policy needs it and none for decoration:

| Field | Why |
|---|---|
| `runId` | The link to `lastFallbackExecution()`. That is one mutable slot written by whichever run finished last on any surface, so a later refused run overwrites it while this claim still describes the session answering. Without the id the two cannot be told apart. |
| `primaryModelId` | The routing comparison above. |
| `originConversationId` | Provenance. Recorded, never compared. |
| `generated` | Whether anything has answered on this session. Read by every sentence, routed on by nothing. Without it a claim written at the load would assert an answer that does not exist. |

The invalidation conditions are a single exported list
(`STICKY_FALLBACK_INVALIDATORS`), and four of the five are one rule: an explicit
activation, an explicit unload, any other load or reload, and a restart all
change or remove the session serial, which is the whole of the staleness rule
and cannot be forgotten because the comparison IS the read. The fifth is
`/fallback-retry-primary` calling `clearFallbackSession` — not required for
correctness, and called so that a retry whose load then fails ends in the same
state as one that succeeds: the claim is gone because the user ended it, not
because a serial stopped matching.

### One hop per session (#60)

`stickyFallbackRefusal(claim, session)` — pure, and re-checking the serial
rather than trusting that the claim and the session were read at the same
instant. Consulted through the `stickySession` port after the eligibility
screen and BEFORE the cleanup:

- **after eligibility**, so the record still says the failure WAS eligible and
  a reader can see that only the session's spent hop stopped it;
- **before cleanup**, because there is no point releasing a session for a
  transition already refused — and leaving it loaded is what keeps the recovery
  coherent. The claim stays live, so `/fallback-retry-primary` can still name
  what it is replacing, and the next ordinary turn runs on the same session
  rather than on a cold load of a primary nobody retried.

Terminal as `reason: "exhausted"`, `stage: "no-target"`, with the originating
run id in the detail. The primary failure is what the caller hears, unchanged.

### `/fallback-retry-primary`

The smallest mechanism that is also honest. A slash command rather than a
metadata action or a Models-screen button, because it belongs to the surface the
state is visible on and to the system that already exists for exactly this kind
of device-only operation (`/fallback-inject`). Available in every build, for the
same reason: the state it undoes only exists on a real device. Tapping the
picker row only fills the composer; Send stays explicit.

The sequence, in `lib/llm/fallback-retry-primary.ts`, over ports:

1. no claim → a deterministic, informative no-op naming what IS live. Nothing
   released, nothing loaded;
2. no selection → the same, with its own sentence. The target is the SELECTED
   row and never the claim's recorded primary: the user's current choice is
   what a retry restores;
3. release the fallback session and require the release to be CONFIRMED,
   through `cleanupAuthorization` — the same reader the fallback run uses, so a
   retry cannot come to mean something different by "released". Unconfirmed
   stops the command and LEAVES the claim, because the session it describes is
   still there (#48's rule, applied before it can be broken);
4. drop the claim;
5. load the selection with `loadModel` + `warmSessionCache` — the activation
   path's own pair, and deliberately with no pinned `computeUnit`, so the
   GenieX lane hydrates the row's persisted compute preference exactly as
   Manage Models' Activate does.

What it does not do: it does not GENERATE. There is no call to
`generateWithFallback` in the file, so "the retry must not trigger another
fallback" is a property of the control flow rather than a flag. A later turn
that fails on the restored primary gets the ordinary one-hop treatment, which
is right — it is a new turn, not a continuation of the retry. It does not call
`setActiveModel`: a retry of a choice is not a new choice. It takes no engine
claim, because it is a model operation and not a turn — `withLock` serializes
it, which is the same arrangement as Activate (see *Engine replacement rules*)
— and its one entry point is the composer, which is inert while a turn is in
flight and while the retry itself runs.

A failed load reports the lane's own words with nothing loaded, and does not
retry: the next ordinary message takes the ordinary path from an empty engine.

### Diagnostics — read-only, one block

A **Fallback stickiness** section (`lib/diagnostics/fallback-stickiness.ts`),
closed by default, headline doing the work, `attention` on the two defect bases.
It calls `nextTurnRoute` rather than describing it again, so the screen and the
router cannot disagree about where the next turn goes.

It is its own section because three existing ones describe something nearby and
none can answer it: **Current model & runtime** states what is loaded versus
selected NOW, **Last fallback execution** describes one run in a slot the next
run overwrites, and **Engine ownership** says whose turn holds the engine — and
a sticky session outlives all three.

The row that earns the section is the BASIS. "Policy says use the fallback" and
"a fallback model happens to be loaded" are the same physical state and produce
the same screen if the only thing reported is what is loaded — and before this
policy existed they were the same statement. One is a decision; the other
carries `attention`.

Rows: selected primary, sticky active yes/no, scope (and that it is not the
conversation), originating run — with whether the record on screen is still
that run — originating failure, originating conversation (labelled as
provenance nothing compares), fallback target, opened, the session-serial
RELATION rather than two numbers to compare by eye, why it is still valid, the
next-turn routing basis and its sentence, that a second hop is refused, and the
invalidation list.

### What was deliberately NOT done

No multi-hop fallback — #60 narrows what exists rather than extending it. No
change to fallback ranking, to the profile, to the consent rules or to the
contract. Nothing persisted: no migration, no column, no change to the
`generation_meta` envelope. No monitoring of whether the primary has become
viable again — the only automatic recovery is a restart, which needs none. No
"change fallback profile" command, and no second routing input: the stickiness
policy reads no profile, so no part of lane ranking can come to depend on it
(asserted by `execution-planner-isolation.test.ts`).


## Thread routing override — implemented, 2026-10-19

A conversation may carry its OWN model choice. It is durable per-conversation
routing intent, and it is a general per-thread model selection, not "sticky
fallback per conversation": the user may choose any runnable installed model
for a thread, including one no fallback profile would ever propose. The
fallback confirmation is one convenient way to set it; the conversation's
model picker is the other.

### Five concepts, kept apart

| Concept | Where it lives | Lifetime | Who writes it |
|---|---|---|---|
| **global primary** | `models.is_active` | durable | Manage Models' Activate — never routing, never a fallback |
| **fallback profile** | `config` (`fallback-profile-settings`) | durable | the profile screen — never routing, never a fallback |
| **thread override** | `conversations.routing_override` (migration 15) | durable, per conversation | the thread picker, or a granted fallback confirmation |
| **sticky fallback** | `lib/llm/fallback-session.ts` | process, serial-keyed | the executor, at the fallback's load |
| **loaded model** | `llm-engine.loadedSession()` | physical runtime | the engine |

`lib/llm/thread-session.ts` adds one process-local, serial-keyed RECORD beside
the sticky claim: "the live session was loaded for conversation X's thread
model". It explains a session; it is not intent and is never persisted.

### Identity — the planner's own

The override persists an `ExecutionTarget`: `FallbackSelection` (the exact
installed provenance the fallback profile already persists — id, backend,
artifact, path, digest, manager key, SoC, runtime, tokenizer, bundle files,
trust, chipset override, created-at) plus the pinned compute unit and the
profile lane that pair maps to. Compared with `sameFallbackSelection`, resolved
with `resolveFallbackSelection` against a FRESH `buildFallbackChoices`. No
parallel identity system; no label such as "GPU" or "Qwen 4B". A malformed
stored value reads back as `unreadable`, never as default.
(`lib/models/thread-routing.ts`.)

### The conversation row, before the first message

A new chat has an id on screen and no row. Setting an override creates the row
(a zero-message **draft**: boot restore may reopen it; History, which lists
conversations with messages, does not). Clearing one never creates a row, and
deletes a draft whose only durable state was the override. Boot restore skips a
row with zero messages and no override. A conversation row exists only while it
carries durable state (`docs/BUGS.md` #82). The first message is persisted by
`saveFirstMessage` (ensure row → message → ensure row → count), so a clear
racing the first send can never orphan it.

### Routing precedence

```
conversation's thread override, if present
    else
global selected primary  (+ the stickiness policy around it)
```

`lib/llm/conversation-routing.conversationTurnRoute` is the one pure decision,
and it DELEGATES to `nextTurnRoute` for a default conversation, unchanged, with
one addition. The bases:

| Routing | Engine holds | Basis | Load |
|---|---|---|---|
| override | nothing | `override-nothing-loaded` | the target |
| override | the exact target (row + runtime + compute) | `override-is-loaded` | — |
| override | a fallback whose failed primary IS this target | `override-sticky-fallback` | — (no automatic retry, as for the global primary) |
| override | anything else | `override-not-loaded` | the target, replacing it |
| unreadable | — | `override-unreadable` | — (turn refused) |
| default | a session another conversation's routing opened | `other-thread-session` | the global primary |
| default | everything else | `default:<nextTurnRoute basis>` | as before |

"Another conversation's routing opened it" means a live thread-session claim,
or a sticky claim whose `routing` says the failed primary was a thread override
(`requestedBy: "thread-override"`) or the user named that target for a thread
(`targetChosenBy: "user-thread-choice"`). A sticky fallback the PROFILE chose
for the global primary is still inherited by every default conversation —
#60's stickiness is unchanged.

That test does NOT compare model ids. A target is a row on a backend and a
compute unit, so another conversation's choice of the SELECTED ROW on another
lane (the global primary's GenieX row on the GPU, when its saved compute is
NPU) is still another conversation's session, and a default conversation loads
the global target — `nextTurnRoute`, which compares ids only, would have called
it `selected-is-loaded` and run on the other thread's lane. When the thread's
target happens to equal the selection's own load, that load is the engine's
same-model no-op.

A default conversation with a selection and NOTHING resident loads the global
primary inside the turn too (`default:nothing-loaded`): routing intent is not
loaded runtime state, so an empty engine is a load to do rather than a "No
model loaded" refusal.

A thread override is the conversation's REQUESTED target, not a resident-session
hint: the live session is a fact the decision reads, never intent.

### Where the load happens — inside the turn's engine claim

`ProcessOptions.prepareEngine` (orchestrator) is called AFTER `acquireEngine`
and before the first generation; chat supplies
`lib/llm/thread-target.prepareConversationTurn`. So a thread-target load cannot
replace a session another surface's turn is generating on, the owner state
reads `loading` while it runs, and the runtime block refuses it before the lock
like any load. The deterministic layers and the router lane still run first —
a timer answered by the parser loads nothing. The assist surface supplies no
preparation and is unchanged. The focus effect (`ensureModelLoaded`) loads the
thread's target only when NOTHING is resident; replacing a live session is the
turn's job.

A thread target load PINS the compute unit (as the fallback load does), never
writes the registry or the profile, and starts cold (no prefix-cache warm), the
rule every in-turn load follows.

**Stop stays effective across the load.** The engine's stop flag is cleared at
the start of every `generate`, so a Stop pressed during a multi-gigabyte load
would be forgotten by the generation it was meant to prevent. The orchestrator
asks `stopRequestedBy(owner)` after `prepareEngine` returns and before any
generation; a user Stop of THIS turn ends it ("Stopped while the model was
loading. Nothing was generated.", render source `stopped-before-generation`).
Another turn's Stop and a recovery cancellation do not count. The load itself cannot
be interrupted (no lane offers an abort; a teardown would queue behind the
load's lock), so the first accepted Stop is ACKNOWLEDGED at once instead
(`chat-store.stopRequested` → a disabled "Stopping" button and a line saying the
model has to finish loading and nothing will be generated) — `docs/BUGS.md` #75.

### When the saved target is unavailable

`resolveThreadTarget` is exact or nothing. A removed, replaced, re-imported or
now-ineligible target, or a payload that no longer checks out, refuses the turn
with the reason and "Nothing was substituted. Change this conversation's model,
or return it to default routing." The override is NOT cleared and nothing else
runs under its name. **Exception (2026-10-25):** a target that is still the
exact saved one but is refused by the planner on a hard fact about this build
or its artifact (`runtime-missing`, `not-ready`, …) is not refused — the turn
continues into the fallback walk. See *A primary that cannot run before
generation* below.

A STORAGE READ of the routing that fails is not "no override": the row may hold
one. It reads as `unreadable` with `readFailed: true` — the turn is refused,
nothing is substituted, the stored value is untouched — and it is re-read on
the next turn (`threadRoutingFor`) instead of being trusted.

The picker refuses a choice already known to be unusable BEFORE saving it
(`thread-target.admitThreadChoice`): the target must resolve exactly against a
fresh planner input and pass the executor's own lightweight payload check
(`devicePayloadCheck` — the file at its recorded size, or the GenieX manager
still resolving the name). No hashing, no download, no load; a refusal keeps
the picker open with the reason. A target whose load is actually issued and
then FAILS is reported as such — exactly as a global primary that fails to load
is — and does not enter the fallback executor (see the boundary in the section
below). A target that loads and fails to generate is a primary failure of THAT target, and the
executor falls back from it by its existing rules (`record.requestedBy:
"thread-override"`).

### A primary that cannot run before generation — implemented, 2026-10-25

The build-1088 class: a QAIRT primary is selected, the Qualcomm runtime is not
in the APK, CPU fallbacks are installed and configured — and the turn used to
end in `prepareEngine` before the fallback executor ever ran.

`prepareConversationTurn` now returns `ok: true, loaded: false,
primaryUnavailable: PrimaryPreparationFailure` (`lib/llm/candidate-chain.ts`)
when the selected or thread primary is known unavailable **before any load is
issued**: the planner excludes exactly this (row, lane) with a hard code
(`primarySkipsOnExclusion`: `runtime-missing`, or an artifact code such as
`not-ready`). It is recorded as not attempted (`attempted: false`, typed as the
literal) with a `SkipStage`; its failure class comes from the typed stage
(`backend-unavailable` / `compatibility-refused`), never from a message.

**The boundary.** A primary whose load was actually issued and then rejected
does NOT enter this walk. It ends the turn with its own sentence (`ok: false`),
exactly as before this milestone, on both the selected and the thread-override
load paths. A rejected load promise is not authoritative proof that the native
runtime is empty — on the QAIRT path JS may drop its references while the
native wrapper holds partially initialized state — so loading another candidate
straight after it could overlap with surviving native state. Chaining
`load attempted → failure → authoritative cleanup/release proof → next
candidate` is a separate, later milestone (PLANNED), using the same
ownership/runtime-block rules stall recovery uses.

Still refused as before: a primary load that was issued and rejected (above), a saved target that matches nothing installed
(stale), a payload that fails, an unreadable routing row, a selected GenieX
GGUF with no saved compute unit (no lane can be named), and a prepare-runtime
throw the planner does not explain.

The orchestrator passes it to `runGenerationWithFallback` as
`request.primaryUnavailable`. The executor generates nothing on the primary;
the failure is the contract's attempt 1 with output `none`; "cleanup" is
`confirmed-clean` only when the engine holds no session (anything loaded
refuses `cleanup-unconfirmed` — it is not this run's to release); the sticky
check is not asked (no session). Candidates come from
`configuredFallbackWalk` instead of `oneHopFallbackTarget`:

- profile lanes below the primary, in order;
- a saved choice still installed but planner-excluded → **skipped**;
- a resolved choice the fresh gate refuses for a candidate-specific reason
  (payload, admission) → **skipped**; a refusal about the RUN (cancelled,
  session not clean) ends the walk;
- a saved choice that matches nothing installed → **stop** (conservative,
  unchanged);
- the first admitted candidate is proposed. Its pre-consent fresh check IS the
  walk's check, so consent is asked once, only for a runnable target, and with
  consent off the same order runs automatically.

Skipped candidates are recorded in `record.skipped` (`SkippedCandidate`), get
no attempt number and spend none of `FALLBACK_ATTEMPT_LIMIT`. The primary keeps
the contract's slot 1 as the original request with `primary.preparation =
{ attempted: false, stage, code }` — a primary that actually executed and failed
carries no `preparation` — and the first real fallback keeps the contract's
number, attempt 2, although it is the run's first real execution. The fallback
diagnostics (`lib/diagnostics/fallback-report.ts`) print the skipped primary as
"NOT ATTEMPTED (skipped before load)" with its stage, code and reason, list
`record.skipped` without attempt numbers, and say that the attempt-2 fallback
was the first real execution; display numbering does not redefine the budget. No eligible candidate
is one terminal (`exhausted`) rethrowing the primary's own sentence. Global
selection, profile and stored thread choice are not written (a granted consent
still records the thread choice, as before).

Not in this milestone: chaining after the PRIMARY's actual load failure (above),
chaining after a FALLBACK's own load failure, and the walk for an ordinary
generation failure (which still uses
`oneHopFallbackTarget`). Tests: `lib/llm/__tests__/primary-unavailable-fallback.test.ts` (both sides of the
boundary), `lib/orchestrator/__tests__/thread-routing-turn.test.ts` (a rejected
primary load never reaches the executor), `lib/diagnostics/__tests__/fallback-report.test.ts`.

### The fallback confirmation

The executor now screens two more lists before asking, each candidate through
`freshAttemptDecision` (so nothing offered would be refused by the gate),
excluding the failed pair and the proposal itself:

- `alternates` — what the planner RELATES to the failed primary
  (`plannerRelatedKeys`: the same row on another lane, another representation
  of the logical model, a known smaller family member);
- `otherModels` — every other runnable installed model.

The answer is `FallbackConsentAnswer`: decline, `suggested`, or
`alternate`/`other-model` naming a key from those lists (a key the run did not
offer is refused; nothing is substituted). Every granted answer is persisted at
once as the conversation's override through `noteThreadChoice` — before the
final checks, because it is a choice about the thread, not about this attempt.
The suggested button reads "Use suggested for this thread" for that reason.

**Every target the profile names is "another fallback".** The alternates list is
the profile's own configured targets (`profileConfiguredKeys`, first, in lane
order, marked "In your fallback profile") plus whatever the planner relates to
the failed primary. The planner relates by name identity, so a row like
`Qwen3-4B-Instruct-2507-fraQtl-HiFi` beside a QAIRT `Qwen3-4B-Instruct-2507` is
`unclassified` — and a lane the user configured used to be reachable only as
"another model" (`docs/BUGS.md` #74). Keys are exact lanes; neither list is
capped.

**The asymmetry is intentional: a durable thread choice needs an explicit user
choice.** `askBeforeFallback` ON — whichever button is pressed, that exact
target becomes the conversation's override. OFF — the fallback runs
automatically and NOTHING durable is written; the process/session stickiness
is the whole of its effect, as before.

**The question belongs to the conversation that asked.** The proposal carries
`conversationId`; `FallbackConsentDialog` is drawn only when it matches the
conversation on screen (`fallbackConsentVisibleIn`, the rule
`stallRecoveryVisibleIn` applies), so a confirmation can never appear over
another thread whose screen it would seem to be about. Navigating away resolves
nothing: the proposal stays pending and is drawn again on return. The chat
Stop declines it only from its own conversation (`useFallbackConsentStore.stop`),
and the write always targets the run's own `conversationId`.

A user-NAMED target is gated by `userSelectedTransitionDecision`, the contract's
sibling of `fallbackTransitionDecision`: every precondition is shared
(`transitionPreconditions`) and the full fresh admission still applies; the one
rule replaced is "the target is the profile's selected choice for this lane",
which becomes "the user approved this exact target for this run" — required
whatever `askBeforeFallback` says.

### Provenance

| Fact | Where |
|---|---|
| what the profile proposed | `record.proposed` — never rewritten |
| what the user chose | `record.userChoice` (choice, exact identity, how many alternatives were offered) |
| whose choice the failed primary was | `record.requestedBy`, `claim.routing.requestedBy` |
| who chose the session's target | `claim.routing.targetChosenBy` |
| on the stored message | `FallbackTurnSummary.profileProposed` / `.userChoice` / `.requestedBy`; `GenerationMetadata.threadRouting` on every turn that ran under a thread model |
| set / return-to-default events | `thread-routing-store.changes` (process-local, last 8) |
| the conversation's routing now | Diagnostics → Current model: `Thread routing (this conversation)`, `Loaded for`, `Last thread routing change`, relation `thread-session` |

`fallbackNotice` names the profile's proposal only when the user chose
something else ("… · profile proposed X · you chose this model for this
thread"), so a message can never read as though the profile proposed the
user's alternate. On that same turn `threadRoutingNotice` stays silent — the
label the turn STARTED under is the one the user just moved away from.

Diagnostics → Current model calls the selected ROW on a conversation's own lane
`thread-session` (or `fallback`, for a target the user picked for a thread),
never `selected`: the ids agree, the lane is the thread's.

### What did not change

Stall recovery A/B/C/D, recovery-vs-user cancellation attribution, settlement,
the runtime block, serial-keyed sticky-claim release, eight-field prompt
authority and explicit C authorization are untouched; a recovery hop's claim
says `targetChosenBy: "profile"` and **C never rewrites the override**: it means
"try the next fallback for this recovery", not "change this thread's model".
The answer's summary carries `recoveryHop: true`, and its message line reads
"Recovery used Y · this thread is still set to X — change the thread model to
keep using Y". `FALLBACK_ATTEMPT_LIMIT`, ranking, the profile and every
existing gate are unchanged. Every chat turn now declares its routing, so an
ordinary chat fallback's claim carries `routing: { selected, profile }`, which
routes exactly as an absent field; only the assist surface, which declares
none, writes the old shape.
