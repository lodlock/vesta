# Advisory model/backend execution planner

`apps/mobile/lib/models/execution-planner.ts` exports
`planModelExecution(input: PlannerInput): ExecutionPlan`. It is a synchronous,
pure function over snapshots. Its production consumers are the read-only
Diagnostics snapshot adapter and advisory profile composition described below. It writes no registry
or setting, performs no probes or loads, and does not change `selectBackend`,
`routeModel`, activation, chat execution or the local import's “Try anyway”.
User-facing fallback profile controls are advisory settings only; execution remains unwired.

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
- Optional `llamaCpp`: runtime availability/refusal (otherwise Vesta's bundled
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
| GenieX compute | Existing `geniex_llama_cpp` diagnostics: available + loaded, exact manager key AND path, manifest runtime `llama_cpp`, and the loaded session's `requestedComputeUnit`, never `pendingComputeUnit`. Positive HTP evidence additionally requires pinned `npu`, `deviceEvidenceScoped=true`, `sawHtpDevice=true`, `sawNoValidDevices=false`. A matching successfully loaded pinned `cpu` session supplies CPU configuration evidence. All other units/models remain explicitly unknown. No GPU binding evidence is exposed today; loaded GPU labels alone are insufficient. Hybrid is never promoted to pinned NPU. |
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
  askBeforeFallback: boolean // defaults true; reserved, not executed
}
```

Each selection captures the exact installed UUID, original name, owning backend,
artifact, path, source repository/file, recorded digest/trust, quantization,
target, runtime version, manager key, tokenizer path, bundle file evidence,
recorded chipset override and creation time, plus its pinned compute unit.
There is no logical-name resolution or transfer of an artifact between owners.
QAIRT and HTP have separate rows; different sizes/families can be selected in
each custom lane. CPU may contain either llama.rn CPU or an evidenced GenieX CPU
pairing. The UI shows their distinct provenance. There is no hybrid slot.

Custom options reuse planner admission with a null requested ID, so the planner's
stronger-model exclusion relative to the primary does not hide an explicit
custom choice. All state/role, owner/artifact, runtime, strict target/override
and conflict checks remain in force. Ordinary CPU requires a positive runtime
availability report in this UI (the planner's bundled-CPU default alone is not
enough). QAIRT uses existing compatibility admission, not a physical load
guarantee. GenieX requires the adapter's exact per-model/unit evidence; readiness
or GPU/hybrid labels are insufficient. Impractical custom options remain labelled.

Recommendations are the first admitted option per lane in the unchanged planner
order for the actual selected primary, skipping unclassified relationships and
known-impractical candidates. No primary means no recommendation. Unknown RAM
practicality is labelled, not converted into a measured latency budget. Missing
lane evidence means no recommendation. A supported HiFi fine-tune is not assumed
logically equivalent to the base QAIRT model: it can be custom-selectable with
HTP evidence while its recommendation remains absent. There is no fabricated GPU
evidence or hardcoded model-size ladder.

The read-only preview shows the selected primary and lane choices in QAIRT → HTP
NPU → GPU → CPU order, omitting the identical primary pairing from the fallback
list. This is an advisory profile lane order, not a new executor or a replacement
for the full planner's global candidate ranking. Unknown primary evidence is
explicitly unavailable. Absent recommended lanes show No recommendation; custom
null slots show None. Saved selections that no longer match installation,
provenance or positive evidence remain visible as unavailable and are not
silently cleared or replaced.

Controls edit a draft; Save profile writes one validated JSON value. Discard or
leaving without saving drops the draft. Mode changes retain custom slots.
Read/unknown-schema errors disable profile editing rather than overwriting the
stored value; write failures keep the unsaved draft for retry. Snapshot refresh
does not write profile data or modify active models. Recommendations are derived
at read time, never persisted as an invented installed capability registry.

Before execution can consume this profile, design consent semantics, supported
failure classes and stop conditions, runtime cleanup/single-flight/session handling,
fresh artifact and admission checks, selected-primary compute provenance, a
durable exact-model/unit/device capability record (including real GPU evidence),
measured practicality budgets and honest run/attempt provenance. Current HTP
evidence can disappear when that exact pinned session unloads; a saved profile
does not preserve or manufacture that evidence. Physical/UI acceptance and
execution-specific tests are still required. None of these execution changes is
wired by this task.

## Advanced GGUF Runtime Tuning (planned future work)

Vesta plans to support per-model, per-execution-lane advanced settings for
llama/GGUF backends. This is a future design, not an implemented settings API,
persistence schema or runtime control surface. The existing advisory fallback
profile does not yet reference an advanced execution profile.

### Planned controls

Every setting defaults to **Auto**, delegating its value to the selected runtime
and Vesta's applicable defaults rather than promising a fixed numeric value or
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

