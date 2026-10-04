# Advisory model/backend execution planner

`apps/mobile/lib/models/execution-planner.ts` exports
`planModelExecution(input: PlannerInput): ExecutionPlan`. It is a synchronous,
pure function over snapshots. Its only production caller is the read-only
Diagnostics snapshot adapter described below. It writes no registry
or setting, performs no probes or loads, and does not change `selectBackend`,
`routeModel`, activation, chat execution or the local import's “Try anyway”.
There are no policy modes or user-facing controls yet.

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
