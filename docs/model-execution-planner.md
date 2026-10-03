# Advisory model/backend execution planner

`apps/mobile/lib/models/execution-planner.ts` exports
`planModelExecution(input: PlannerInput): ExecutionPlan`. It is a synchronous,
pure function over snapshots. It has no production callers, writes no registry
or setting, performs no probes or loads, and does not change `selectBackend`,
`routeModel`, activation, chat execution or the local import's “Try anyway”.
There are no policy modes or user-facing controls yet.

## Inputs and result

- `installed`: existing `InstalledModel` rows, not catalog/download candidates.
- `requestedModelId`: an installed-row id. A missing id is reported explicitly;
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

## Validation and next step

Focused planner tests cover order, CPU practicality, refusals, unknown strength,
identity preservation and determinism. Isolation tests prevent a production
caller and native/storage runtime imports. Existing backend/activation/startup
suites verify the current paths remain unchanged; TypeScript checks the surface.

Next, review the name-equivalence assumptions and define a read-only snapshot
adapter that can supply trustworthy per-model compute evidence and measured
backend budgets for diagnostics. Do not wire automatic fallback until execution
consent, failures/session cleanup and provenance have their own design. Explicit
canonical logical identity at import/install would improve equivalence without
creating a second installed-model registry.
