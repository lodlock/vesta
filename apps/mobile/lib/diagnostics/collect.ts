// What the diagnostic report is made of: the state it gathers and its sections. The Diagnostics
// screen shows and shares it, and a bug report can include it (`collectForBugReport`). Reads only.

import { lowMemoryLines } from "../low-memory/watch";
import { appEnds, appEndsLines, type AppEnds } from "./app-ends";
import { lastPromptParts } from "./prompt-parts";
import { Platform } from "react-native";
import {
  getModelInfo,
  getContextSize,
  getKvCacheType,
  loadedBackendId,
} from "../llm/llm-engine";
import {
  getSessionCacheInfo,
  type SessionCacheInfo,
} from "../llm/session-cache";
import { getLastRun, type RunRecord } from "../llm/run-record";
import type { BackendDiagnostics } from "../llm/backends/types";
import { getStartupTrace, JS_STARTED_AT, type StartupTrace } from "../dev/startup-trace";
import { turnWithoutContent } from "../orchestrator/turn-trace";
import {
  getLastAssistTurn,
  getAssistModelTurns,
  type AssistTurnTrace,
} from "../assist/assist-trace";
import { getDatabaseSizeBytes } from "../storage/database";
import { gatherModelExecutionSnapshot, type ModelExecutionSnapshot } from "./execution-plan-snapshot";
import { enginesText, readEngines, type EngineState } from "./engines";
import { executionPlanSection } from "./execution-plan-report";
import {
  engineOwnershipReportBlock,
  engineOwnershipSummary,
  gatherEngineOwnership,
  type EngineOwnershipSnapshot,
} from "./engine-ownership";
import {
  fallbackStickinessReportBlock,
  fallbackStickinessSummary,
  type FallbackStickinessSnapshot,
} from "./fallback-stickiness";
import {
  fallbackReportBlock,
  fallbackReportSummary,
  gatherFallbackReport,
  type FallbackReportSnapshot,
} from "./fallback-report";
import {
  gatherTurnTraceReport,
  turnTraceReportBlock,
  turnTraceReportSummary,
  type TurnTraceSnapshot,
  type TurnTraceThinking,
} from "./turn-trace-report";
import { handoffTraceReport } from "../frontier-handoff/trace";
import {
  eventLogReportBlock,
  eventLogReportSummary,
  gatherEventLog,
  type EventLogSnapshot,
} from "./event-log";
import {
  formatChatGptPlanSection,
  loadChatGptPlanDiagnostics,
  type ChatGptPlanDiagnostics,
} from "../chatgpt-plan/diagnostics";
import { chatGptAuthAvailable } from "../native/chatgpt-auth";
import { describeAgo } from "./section-summaries";
import { currentModelReportLines, type CurrentModelState } from "./current-model";
import { currentFallbackSession } from "../llm/fallback-session";
import { currentThreadSession } from "../llm/thread-session";
import { useChatStore } from "../store/chat-store";
import { threadRoutingFor, useThreadRoutingStore } from "../store/thread-routing-store";
import type { InstalledModel, ModelBackendId } from "../models/types";
import { useModelStore } from "../store/model-store";
import {
  thinkingCapabilityFor,
  thinkingScopeKey,
  thinkingStatus,
  THINKING_EVIDENCE_LABELS,
  THINKING_STATUS_LABELS,
  THINKING_STATUS_MEANINGS,
} from "../models/thinking-capability";
import { upstreamVariantEvidence } from "../models/upstream-variants";
import type { ThinkingObservation } from "../models/thinking-capability";
import { breakDownHubModels, isVisionType } from "../models/npu-hub";
import { buildReports, type DiagnosticsSection } from "./report";
import { samplingReportLines } from "./sampling-report";
import {
  formatHubState,
  formatBuildProvenance,
  describeLoadedRuntime,
  type HubDiag,
  type NpuCapability,
} from "./sections";
import { getBuildProvenance, type BuildProvenance } from "../build/provenance";
import { countPullability, pullabilityIndex } from "../models/npu-pullability";
import { isNpuModel } from "../models/npu-compat";
import { formatBytes } from "../models/format";

export interface Diag {
  engines: EngineState[];
  executionPlan: ModelExecutionSnapshot;
  modelLoaded: boolean;
  modelName: string | null;
  modelPath: string | null;
  /** Which runtime holds the live session, null when nothing is loaded. */
  runtimeOwner: ModelBackendId | null;
  /** Which runtime the active row is registered for. */
  declaredBackend: ModelBackendId | null;
  /**
   * The SELECTED row and the LOADED session, as two separate facts.
   *
   * Not derivable from the four fields above, which is why it exists: those
   * mix a registry name with an engine file path, and a fallback makes the two
   * describe different models. See lib/diagnostics/current-model.
   */
  currentModel: CurrentModelState;
  /** Why earlier runs of the app ended, counted. Null: Android has no record or none was read yet. */
  appEnds: AppEnds | null;
  contextSize: number;
  kvType: string;
  dbBytes: number;
  cache: SessionCacheInfo;
  /** The assistant turn. Never a background pass — see run-record's RunPurpose. */
  run: RunRecord | null;
  /** The background memory-extraction pass, shown beside the turn, never as it. */
  extractionRun: RunRecord | null;
  backends: BackendDiagnostics[];
  /**
   * Where each recent turn's answer came from: raw backend text, the structured
   * parse, the rendered content, each stamped with its turn.
   *
   * A sibling of `run` rather than part of it: the run record answers "what ran
   * most recently per purpose", which cannot say whether a given turn generated
   * anything at all.
   */
  turnTrace: TurnTraceSnapshot;
  startup: StartupTrace;
  assist: AssistTurnTrace | null;
  assistTurns: number;
  /**
   * Hub state, always — including "never checked", which is a state and not an
   * absence. Whether it is worth PRINTING is decided by `npu.inBuild`.
   */
  hub: HubDiag;
  /**
   * Whether this build HAS a Qualcomm runtime, and whether it started.
   *
   * What the Qualcomm sections are gated on. They used to be gated on `hub`,
   * which meant they existed only once somebody had run a hub query — so the
   * backend and GenieX sections, which have nothing to do with the hub,
   * appeared for the first time after an unrelated network call. Capability is
   * the right gate and it is established locally.
   */
  npu: NpuCapability;
  /** ChatGPT-plan account state (nonsecret only). Null when it could not be read. */
  chatgptPlan: ChatGptPlanDiagnostics | null;
  /** The persisted diagnostic event log (G24): assistant interactions, newest last. */
  eventLog: EventLogSnapshot;
  /**
   * What the last fallback execution did, process-local.
   *
   * Read from the executor's own slot rather than derived from anything else
   * on this screen: the run record names the model that generated, the cleanup
   * section names the last teardown, and neither can say whether a switch was
   * proposed, confirmed, refused or attempted.
   */
  fallback: FallbackReportSnapshot;
  /**
   * Which logical turn holds the engine, and what it is doing.
   *
   * A sibling of `run` and `fallback` rather than part of either: the run
   * record says what ran most recently per purpose and the fallback record
   * says what the last switch did, and neither can say whose work is in
   * flight right now — which is the question a stuck surface, an ignored Stop
   * or a parked confirmation all turn on. See lib/diagnostics/engine-ownership.
   */
  ownership: EngineOwnershipSnapshot;
  /**
   * Whether the NEXT turn runs on a fallback session, and on whose decision.
   *
   * A sibling of `currentModel`, `fallback` and `ownership` rather than part of
   * any of them: that card says what is loaded versus selected NOW, the record
   * says what the last switch did, ownership says whose turn holds the engine
   * — and a sticky fallback outlives all three. See
   * lib/diagnostics/fallback-stickiness.
   */
  stickiness: FallbackStickinessSnapshot;
}

/**
 * What the section shows before `gather()` has run.
 *
 * A real "nothing recorded" snapshot, not a placeholder: the report
 * distinguishes "no generation has gone through the executor" from "no
 * fallback was attempted", and this is the first of those.
 */
export const EMPTY_FALLBACK: FallbackReportSnapshot = {
  record: null,
  injected: null,
  consumedInjection: null,
};

export const EMPTY_TURN_TRACE: TurnTraceSnapshot = { turns: [], openTurns: [] };

/** Before `gather()` has run. Idle is the honest answer, not a placeholder. */
export const EMPTY_OWNERSHIP: EngineOwnershipSnapshot = {
  owner: null,
  session: null,
  pendingConsentRunId: null,
  pendingStallPrompt: null,
  runtimeBlocked: null,
  generation: null,
};

export async function gather(): Promise<Diag> {
  // Establish the Qualcomm runtime's state before reading anything that
  // describes it. Both calls are local: the first is a device-info read plus
  // the process-cached native probe, the second is a file read of the snapshot
  // the last hub query left behind. Neither goes to the network — opening this
  // screen must not decide, on the user's behalf, to make a request.
  const store = useModelStore.getState();
  const [npu] = await Promise.all([
    store.ensureNpuReadiness(),
    store.loadCachedNpuHub(),
  ]);
  const [executionPlan, cache, dbBytes] = await Promise.all([
    gatherModelExecutionSnapshot(),
    getSessionCacheInfo(),
    getDatabaseSizeBytes(),
  ]);
  const active = executionPlan.input?.installed.find((m) => m.isActive && m.state === "ready") ?? null;
  const info = getModelInfo();
  // The ENGINE's live session, already read by the execution-plan snapshot, so
  // this screen does not ask the engine the same question twice and cannot get
  // two answers from one render.
  const live = executionPlan.runtime.cleanup?.live ?? null;
  // Resolved from the registry BY ID. Never filled in from the selected row:
  // a session whose id matches no installed row is a fact worth seeing, and
  // borrowing the selection's name is exactly how the card came to present two
  // models as one.
  const liveRow = live?.modelId
    ? (executionPlan.input?.installed.find((m) => m.id === live.modelId) ?? null)
    : null;
  // One read, two sections. The record is a single mutable slot, so reading it
  // twice could hand "Last fallback execution" and "Fallback stickiness"
  // different runs and make the run-id comparison between them meaningless.
  const fallbackReport = gatherFallbackReport();
  // Local SQLite only; never a network request.
  const chatgptPlan = await loadChatGptPlanDiagnostics(chatGptAuthAvailable()).catch(() => null);
  // Local SQLite only. Survives restarts, unlike every trace above.
  const eventLog = await gatherEventLog();
  const engines = await readEngines();
  return {
    engines,
    appEnds: await appEnds(),
    chatgptPlan,
    eventLog,
    executionPlan,
    modelLoaded: info.loaded,
    modelName: active?.displayName ?? null,
    modelPath: info.path ?? null,
    runtimeOwner: loadedBackendId(),
    declaredBackend: active?.backend ?? null,
    currentModel: {
      selected: active
        ? {
            modelId: active.id,
            displayName: active.displayName,
            backend: active.backend,
          }
        : null,
      live,
      liveModelName: liveRow?.displayName ?? null,
      // Serial-checked inside: a claim that no longer describes the loaded
      // session is dropped rather than shown.
      fallback: currentFallbackSession(),
      contextSize: getContextSize(),
      kvType: getKvCacheType(),
      // The conversation on screen and its OWN routing — the thread override,
      // which is neither the selection above nor the live session below.
      thread: await (async () => {
        const conversationId = useChatStore.getState().conversationId;
        return { conversationId, routing: await threadRoutingFor(conversationId) };
      })(),
      threadSession: currentThreadSession(),
      threadChanges: useThreadRoutingStore.getState().changes,
    },
    contextSize: getContextSize(),
    kvType: getKvCacheType(),
    dbBytes,
    cache,
    run: getLastRun("foreground"),
    // Shown separately, never in place of the turn. A background pass runs
    // after most turns, and the screen used to present its numbers as the
    // answer's — see [RunPurpose] in lib/llm/run-record.
    extractionRun: getLastRun("extraction"),
    backends: executionPlan.runtime.backends,
    startup: getStartupTrace(),
    assist: getLastAssistTurn(),
    assistTurns: getAssistModelTurns(),
    hub: gatherHub(active),
    // Two synchronous module reads. Neither loads, releases nor arms anything.
    fallback: fallbackReport,
    ownership: gatherEngineOwnership(),
    // The same three reads the routing decision itself makes, plus the run id
    // of the record above — read from the SAME snapshot, so the two sections
    // cannot be comparing different runs — so this section can say whether
    // that slot still describes the run that made this session sticky. The
    // claim is serial-checked inside `currentFallbackSession`.
    stickiness: {
      selected: active ? { modelId: active.id, displayName: active.displayName } : null,
      resident: info.loaded,
      live,
      claim: currentFallbackSession(),
      lastRecordRunId: fallbackReport.record?.runId ?? null,
    },
    // The loaded row where one is identified, else the selected one. Null
    // prints as "no model is loaded", never as an absent field.
    turnTrace: gatherTurnTraceReport(
      gatherThinkingStatus(liveRow ?? active, store.thinkingObservations ?? {}),
    ),
    npu: {
      inBuild: npu.inBuild,
      probed: npu.probed,
      available: npu.available,
      reason: npu.reason,
    },
  };
}

/**
 * The loaded model's reasoning status, for the turn-trace section.
 *
 * Resolved HERE and not during a turn. It needs the registry row, the stored
 * observation for that artifact's scope and the upstream-variant table, and a
 * diagnostics read must not add database work to the request pipeline — the
 * turn contributes only the two things it alone knows (what LODNARB asked the
 * runtime for, and whether a block actually appeared).
 *
 * The row is the one that GENERATED where that is known — the engine's live
 * session — and only then the selected row. The two come apart by design after
 * a one-hop fallback, and reporting the selection's reasoning status over a
 * fallback's output would be describing the wrong artifact.
 */
function gatherThinkingStatus(
  row: InstalledModel | null,
  observations: Record<string, ThinkingObservation>,
): TurnTraceThinking | null {
  if (!row) return null;
  try {
    const report = thinkingCapabilityFor(
      row,
      row.thinking,
      observations[thinkingScopeKey(row) ?? ""] ?? null,
      upstreamVariantEvidence(row, row.thinking?.provenance),
    );
    const status = thinkingStatus(report, row.backend);
    return {
      modelName: row.displayName,
      backend: row.backend,
      statusLabel: THINKING_STATUS_LABELS[status.status],
      meaning: THINKING_STATUS_MEANINGS[status.status],
      evidence: status.decidedBy
        ? THINKING_EVIDENCE_LABELS[status.decidedBy.source]
        : null,
      controllable: status.controllable,
      // The plumbing fact, not the control: an unattested lane offers no
      // switch and still applies a preference stored before it was withdrawn.
      switchSent: status.control.applied,
      observedBefore: status.observed,
    };
  } catch (err) {
    // A diagnostics read must never be able to fail the screen it describes.
    console.warn("[Diagnostics] Could not resolve the reasoning status:", err);
    return null;
  }
}

/**
 * Read straight off the store rather than re-queried.
 *
 * Diagnostics must not cause a network call: the point is to report what the
 * app currently believes, and a screen that went and fetched a fresh answer
 * would be describing a state the rest of the app was never in.
 */
function gatherHub(active: InstalledModel | null): HubDiag {
  // No `inBuild` gate. It had one, and that was the coupling: a screen cannot
  // report "the hub has never been checked" if the object describing the hub
  // does not exist until something has checked it.
  const store = useModelStore.getState();
  const snapshot = store.npuHub.snapshot;
  const breakdown = snapshot
    ? breakDownHubModels(snapshot.models, store.npu.soc, store.npu.chipsets)
    : null;
  const pullIndex = pullabilityIndex(store.npuPullability);
  return {
    checkedAt: snapshot?.checkedAt ?? null,
    cached: snapshot?.cached ?? false,
    total: snapshot?.models.length ?? 0,
    compatible: breakdown?.compatible.length ?? 0,
    visionModels:
      breakdown?.compatible.filter((m) => isVisionType(m.entry.modelType)).length ?? 0,
    otherChipsets: breakdown?.otherChipsets ?? 0,
    excluded:
      breakdown?.excluded.map((m) => ({
        name: m.entry.name,
        modelType: m.modelType,
      })) ?? [],
    pullability: breakdown
      ? countPullability(
          breakdown.compatible.map((m) => m.entry.name),
          pullIndex,
        )
      : null,
    canonicalSoc: store.npu.canonicalSoc,
    error: store.npuHub.error,
    activeNpuModel: active && isNpuModel(active) ? active.displayName : null,
  };
}

/**
 * Who this device is, what is loaded on it, and what last ran.
 *
 * First in both reports, because every other section is uninterpretable
 * without it: a pull failure means something different on a chipset the
 * runtime does not recognise than on one it does, and a cache report about a
 * model that is not the active one is a different question entirely.
 *
 * `detail` decides how much of each backend's `details` map is printed. The
 * summary prints the fields that identify the device and the ones carrying an
 * error; the full report prints every key the backend reported, because the
 * useful one is regularly the one nobody thought to select.
 */
function formatDeviceState(
  diag: Diag | null,
  at: Date,
  detail: "summary" | "full",
): string {
  const lines = ["LODNARB diagnostics — device, runtime and active model"];
  lines.push(`captured: ${at.toISOString()} (${Intl.DateTimeFormat().resolvedOptions().timeZone})`);
  lines.push(`platform: ${Platform.OS} ${String(Platform.Version)}`);
  if (!diag) {
    lines.push("device state: unavailable — the screen had not finished gathering");
    return lines.join("\n");
  }

  lines.push(`active model: ${diag.modelName ?? "<none>"}`);
  lines.push(`model file: ${diag.modelPath?.split("/").pop() ?? "<none>"}`);
  lines.push(
    `loaded: ${describeLoadedRuntime(diag.runtimeOwner, diag.declaredBackend)}`,
  );
  // The selected row and the live session, side by side, in both reports. The
  // single "loaded:" line above cannot say which model is resident when a
  // fallback has moved the session off the selected one.
  lines.push(...currentModelReportLines(diag.currentModel));
  lines.push(...[...appEndsLines(diag.appEnds), ...lowMemoryLines()].map(([label, value]) => `${label}: ${value}`));
  lines.push(`context: ${diag.contextSize} tokens, KV ${diag.kvType}`);

  // The GLOBAL newest foreground turn, whichever lane produced it — named as
  // such, and stamped, so a reader of a pasted report can tell whether it
  // predates the model the "loaded:" line above describes.
  const run = diag.run;
  lines.push(
    run
      ? `last foreground turn: ${run.backendLabel} · ${run.computeLabel} · ${run.modelName || "<none>"} · ${run.artifactLabel} · ${describeAgo(run.at, at)}`
      : "last foreground turn: none this session",
  );
  if (run?.soc) lines.push(`last foreground turn SoC: ${run.soc}`);
  if (run?.runtimeVersion) {
    lines.push(`last foreground turn runtime: ${run.runtimeVersion}`);
  }
  // In BOTH report forms, not only the full one: whether the anti-loop penalty
  // reached the lane is among the first things a loop report needs, and it is
  // one short line.
  if (run) lines.push(...samplingReportLines(run.backend, run.requestedSampling));
  const prompt = run && lastPromptParts();
  if (prompt) lines.push(`prompt parts (estimated): ${prompt.parts.map((p) => `${p.id} ${p.tokens}`).join(", ")}`);
  const extraction = diag.extractionRun;
  lines.push(
    extraction
      ? `last background extraction: ${extraction.backendLabel} · ${extraction.modelName || "<none>"} · ${describeAgo(extraction.at, at)}`
      : "last background extraction: none this session",
  );

  for (const backend of diag.backends) {
    const state = backend.loaded ? "loaded" : backend.available ? "available" : "unavailable";
    lines.push(`backend ${backend.id}: ${state}`);
    if (backend.unavailableReason) lines.push(`  reason: ${backend.unavailableReason}`);
    const keys =
      detail === "full"
        ? Object.keys(backend.details)
        : SUMMARY_BACKEND_KEYS.filter((k) => k in backend.details);
    for (const key of keys) {
      const value = String(backend.details[key]);
      // An empty lastError is the absence of an error, not a field worth a
      // line — but a non-empty one is among the most important lines here.
      if (value === "") continue;
      lines.push(`  ${key}: ${value}`);
    }
  }

  return lines.join("\n");
}

/**
 * The backend fields the summary carries.
 *
 * Identity and failure, nothing else: which silicon, which name the runtime
 * knows it by, which one compatibility is decided on, which plugin version,
 * and whatever went wrong last. The full report prints the whole map.
 */
const SUMMARY_BACKEND_KEYS = [
  "soc",
  "runtimeChipset",
  "canonicalChipset",
  "runtimeVersion",
  "requestedRuntime",
  "requestedComputeUnit",
  "pendingComputeUnit",
  "manifestRuntime",
  "lastError",
];

/**
 * Cache health in four lines rather than an inventory.
 *
 * The prefix session cache is the difference between a 13x cold start and a
 * warm one, so whether it exists and whether it was validated this session are
 * worth carrying. The FILES are not: a per-file listing is what made the old
 * report unsendable, and it answers nothing this does not.
 */
function formatCacheHealth(diag: Diag | null): string {
  if (!diag) return "";
  const c = diag.cache;
  return [
    "Cache health",
    `prefix session cache: ${c.exists ? "present" : "absent"}`,
    `size: ${formatBytes(c.sizeBytes)}`,
    `tokens: ${c.tokenCount ?? "<not recorded>"}`,
    `saved: ${c.savedAt ? new Date(c.savedAt).toISOString() : "never"}`,
    `primed this session: ${c.primed ? "yes" : "no"}`,
    `database: ${formatBytes(diag.dbBytes)}`,
  ].join("\n");
}

/**
 * The whole report, in the order a reader wants it.
 *
 * Identity first, then whatever the hub probe turned up (the open question on
 * an NPU build, and nothing at all on any other), then the state that explains
 * both. Everything before and after `probe` is available on EVERY build, which
 * is why Copy summary and Share full report are not inside the Qualcomm card:
 * a report of the model, the backends and the cache is worth having on a device
 * that has no NPU to ask about.
 *
 * It takes the gathered state and NOTHING about the screen's layout. There is
 * no `CollapseState` parameter here and deliberately nowhere to put one: which
 * sections happen to be open is a property of the viewport, and a report that
 * quietly shrank because a card was shut is a report whose reader cannot tell
 * what was asked. Both artefacts are built from exactly these sections whatever
 * the screen looks like — asserted in lib/diagnostics/__tests__/collapse.test.ts.
 */
export function reportSections(
  diag: Diag | null,
  build: BuildProvenance,
  at: Date,
  probe: DiagnosticsSection[],
): DiagnosticsSection[] {
  return [
    // Before the device, and essential: it is the only section that says which
    // APK produced everything below it. A report whose reader cannot pin it to
    // a build is a report about an unknown program. Five lines, fixed size, the
    // same in both forms.
    {
      name: "build",
      summary: formatBuildProvenance(build),
      essential: true,
    },
    ...(diag ? [{ name: "engines", summary: enginesText(diag.engines), essential: true }] : []),
    {
      name: "device",
      summary: formatDeviceState(diag, at, "summary"),
      full: formatDeviceState(diag, at, "full"),
      essential: true,
    },
    ...probe,
    ...(diag ? [executionPlanSection(diag.executionPlan)] : []),
    // Printed only where there is a Qualcomm runtime to have a hub for. An
    // empty summary drops the section, which is what a phone with no NPU
    // should produce — but the emptiness is decided by the BUILD, never by
    // whether anyone has run a query.
    {
      name: "hub state",
      summary: diag?.npu.inBuild ? formatHubState(diag.hub) : "",
      essential: true,
    },
    { name: "cache health", summary: formatCacheHealth(diag), essential: true },
    // Before the fallback and turn sections, because it is the state they are
    // both describing work inside: a run parked on a confirmation, or a turn
    // whose passes were filed under another surface, is only readable once
    // "whose turn is this" has an answer.
    ...(diag
      ? [
          {
            name: "engine ownership",
            summary: engineOwnershipSummary(diag.ownership),
            full: engineOwnershipReportBlock(diag.ownership),
            essential: true,
          },
          // Immediately after it, and before the execution record: the record
          // describes one run and this says whether that run's session is
          // still the one answering. Reading them the other way round leaves
          // the reader inferring stickiness from a run that may have been
          // overwritten.
          {
            name: "fallback stickiness",
            summary: fallbackStickinessSummary(diag.stickiness),
            full: fallbackStickinessReportBlock(diag.stickiness),
            essential: true,
          },
        ]
      : []),
    // After the plan and before nothing: it is the one section that explains a
    // turn whose answer came from a model the user did not select. Present on
    // every build, because a one-hop fallback is not a Qualcomm feature.
    ...(diag
      ? [
          {
            name: "last fallback execution",
            summary: fallbackReportSummary(diag.fallback),
            full: fallbackReportBlock(diag.fallback),
            essential: true,
          },
          // Immediately after it: when a turn renders the wrong thing, the two
          // questions a reader has are "which model answered" and "where did
          // this text come from", and they are answered by adjacent sections.
          {
            name: "recent turns (raw -> parsed -> rendered)",
            summary: turnTraceReportSummary(diag.turnTrace),
            full: turnTraceReportBlock(diag.turnTrace),
            essential: true,
          },
          // The persisted event log (G24): assistant invocations, parses, clarifications,
          // dispatches, Open chat and how each ended, correlated by invocation. Operational
          // metadata only unless the user opted in to content, which the header says.
          {
            name: "assistant interactions (event log)",
            summary: eventLogReportSummary(diag.eventLog),
            full: eventLogReportBlock(diag.eventLog),
            essential: true,
          },
        ]
      : []),
    // Explicit provider handoffs ("Ask ChatGPT …"): ids, codes and lengths only,
    // never the request text. Last and non-essential: it is dropped first when
    // the clipboard summary has to shrink.
    { name: "provider handoffs", summary: handoffTraceReport() },
    // ChatGPT plan accounts: states, fingerprints and outcome codes only — never a token,
    // code, verifier, state, nonce or authorization URL. Non-essential.
    { name: "chatgpt plan", summary: formatChatGptPlanSection(diag?.chatgptPlan ?? null) },
  ];
}

/**
 * The full report as a bug report keeps it, without the hub probe, which would ask the network.
 *
 * Two things never come in, because a bug report has a switch of its own for each, and because a
 * kept copy would outlive the content opt-in: what was said or written (lib/diagnostics/privacy-policy.ts),
 * and the name and identity of the phone.
 */
export async function collectForBugReport(): Promise<{ at: number; startedAt: number; text: string }> {
  const at = Date.now();
  const diag = await gather();
  const clean: Diag = {
    ...diag,
    turnTrace: { ...diag.turnTrace, turns: diag.turnTrace.turns.map(turnWithoutContent) },
    eventLog: {
      ...diag.eventLog,
      settings: { ...diag.eventLog.settings, contentUntil: 0 },
      events: diag.eventLog.events.map((e) => ({ ...e, content: null })),
    },
  };
  let text = buildReports(reportSections(clean, getBuildProvenance(), new Date(at), [])).full;
  const { device } = diag.executionPlan;
  // The name is maker and model; the model also stands alone in some lines.
  const model = device?.deviceName?.split(" ").slice(1).join(" ");
  for (const [secret, shown] of [[device?.evidenceDeviceKey, "[device id]"], [device?.deviceName, "[phone]"], [model, "[phone]"]] as const) {
    if (secret && secret.length > 2) text = text.split(secret).join(shown);
  }
  return { at, startedAt: JS_STARTED_AT, text };
}
