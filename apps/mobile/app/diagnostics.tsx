// On-device diagnostics — the offline-first substitute for telemetry. Shows the
// model, the last turn's prefill cost (the JS-visible proxy for KV-cache reuse:
// a warm append evaluates few prompt tokens, a cold turn many), and the on-disk
// footprint (database + prefix session cache). Everything is read locally; the
// screen sends nothing anywhere.

import { lowMemoryLines } from "../lib/low-memory/watch";
import { appEnds, appEndsLines, type AppEnds } from "../lib/diagnostics/app-ends";
import { PromptPartsList } from "../components/PromptPartsList";
import { lastPromptParts } from "../lib/diagnostics/prompt-parts";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ScrollView,
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  Platform,
} from "react-native";
import {
  getModelInfo,
  getContextSize,
  getKvCacheType,
  loadedBackendId,
} from "../lib/llm/llm-engine";
import {
  getSessionCacheInfo,
  type SessionCacheInfo,
} from "../lib/llm/session-cache";
import { getLastRun, reportedOr, type RunRecord } from "../lib/llm/run-record";
import {
  accountGeneratedTokens,
  describeGeneratedTokens,
} from "../lib/llm/token-accounting";
import { genieXLlamaCpp } from "../lib/llm/backends/registry";
import type { BackendDiagnostics } from "../lib/llm/backends/types";
import { getStartupTrace, type StartupTrace } from "../lib/dev/startup-trace";
import {
  getLastAssistTurn,
  getAssistModelTurns,
  type AssistTurnTrace,
} from "../lib/assist/assist-trace";
import * as FileSystem from "expo-file-system/legacy";
import { getDatabaseSizeBytes } from "../lib/storage/database";
import { gatherModelExecutionSnapshot, type ModelExecutionSnapshot } from "../lib/diagnostics/execution-plan-snapshot";
import { engineLine, engineName, enginesText, readEngines, type EngineState } from "../lib/diagnostics/engines";
import { executionPlanSection } from "../lib/diagnostics/execution-plan-report";
import { ModelExecutionPlan } from "../components/ModelExecutionPlan";
import { CollapsibleSection } from "../components/CollapsibleSection";
import {
  engineOwnershipReportBlock,
  engineOwnershipSummary,
  gatherEngineOwnership,
  engineOwnershipRows,
  consentValidity,
  stallRecoveryValidity,
  type EngineOwnershipSnapshot,
} from "../lib/diagnostics/engine-ownership";
import {
  EMPTY_FALLBACK_STICKINESS,
  fallbackStickinessAttention,
  fallbackStickinessReportBlock,
  fallbackStickinessRows,
  fallbackStickinessSummary,
  type FallbackStickinessSnapshot,
} from "../lib/diagnostics/fallback-stickiness";
import {
  fallbackHeadline,
  fallbackReportBlock,
  fallbackReportSummary,
  gatherFallbackReport,
  type FallbackReportSnapshot,
} from "../lib/diagnostics/fallback-report";
import {
  gatherTurnTraceReport,
  turnTraceHeadline,
  turnTraceReportBlock,
  turnTraceReportSummary,
  type TurnTraceSnapshot,
} from "../lib/diagnostics/turn-trace-report";
import { handoffTraceReport } from "../lib/frontier-handoff/trace";
import {
  eventLogReportBlock,
  eventLogReportSummary,
  gatherEventLog,
  type EventLogSnapshot,
} from "../lib/diagnostics/event-log";
import { LiveSwitch } from "../components/LiveSwitch";
import { DiagnosticEventLogControls } from "../components/DiagnosticEventLogControls";
import {
  formatChatGptPlanSection,
  loadChatGptPlanDiagnostics,
  type ChatGptPlanDiagnostics,
} from "../lib/chatgpt-plan/diagnostics";
import { chatGptAuthAvailable } from "../lib/native/chatgpt-auth";
// Expansion state and the per-section defaults. Presentation only — see the
// module header for why neither report can be shortened by a closed section.
import {
  INITIAL_COLLAPSE,
  collapseAllSections,
  diagnosticsSection,
  expandAllSections,
  isSectionExpanded,
  toggleSection,
  type CollapseState,
  type DiagnosticsSectionId,
} from "../lib/diagnostics/collapse";
import {
  assistHeadline,
  backendsHeadline,
  buildHeadline,
  describeAgo,
  extractionHeadline,
  hubHeadline,
  probeHeadline,
  qualcommRuntimeHeadline,
  runHeadline,
  spikeHeadline,
  startupHeadline,
  storageHeadline,
} from "../lib/diagnostics/section-summaries";
import {
  currentModelHeadline,
  currentModelNote,
  currentModelReportLines,
  currentModelRows,
  type CurrentModelState,
} from "../lib/diagnostics/current-model";
import { currentFallbackSession } from "../lib/llm/fallback-session";
import { currentThreadSession } from "../lib/llm/thread-session";
import { useChatStore } from "../lib/store/chat-store";
import { threadRoutingFor, useThreadRoutingStore } from "../lib/store/thread-routing-store";
import type { InstalledModel, ModelBackendId } from "../lib/models/types";
import { useModelStore } from "../lib/store/model-store";
import {
  thinkingCapabilityFor,
  thinkingScopeKey,
  thinkingStatus,
  THINKING_EVIDENCE_LABELS,
  THINKING_STATUS_LABELS,
  THINKING_STATUS_MEANINGS,
} from "../lib/models/thinking-capability";
import { upstreamVariantEvidence } from "../lib/models/upstream-variants";
import type { ThinkingObservation } from "../lib/models/thinking-capability";
import type { TurnTraceThinking } from "../lib/diagnostics/turn-trace-report";
import { breakDownHubModels, isVisionType } from "../lib/models/npu-hub";
import {
  probeHubIdentity,
  formatProbe,
  formatChipsetIdentity,
  type HubIdentityProbe,
} from "../lib/models/npu-hub-probe";
import {
  npuResolveAlias,
  npuLogDiagnostic,
  npuHubCacheReport,
  npuHubListProbe,
  npuGenieXLogReport,
  npuInstalledReport,
  npuExternalImportDir,
  npuEnsureImportDir,
  type GenieXComputeUnit,
  type ImportDirState,
} from "../lib/native/npu";
import {
  pickSpikeGguf,
  GENIEX_SPIKE_DIR,
  spikeDirectoryNote,
  spikeDirectoryReadiness,
} from "../lib/models/geniex-gguf-import";
import { formatPullTrace, lastPulledModelName } from "../lib/models/npu-pull-trace";
import {
  buildReports,
  type DiagnosticsReports,
  type DiagnosticsSection,
} from "../lib/diagnostics/report";
import { copySummary, shareFullReport } from "../lib/diagnostics/deliver";
import {
  SAMPLING_ATTESTATION_NOTE,
  samplingLimitNote,
  samplingLines,
  samplingReportLines,
} from "../lib/diagnostics/sampling-report";
// The summary/full pairing for every probe section lives out of this file, so a
// test can feed it a populated device and measure what the compact form weighs.
// That is the bug this module was extracted for — see its header.
import {
  probeSections,
  formatHubState,
  formatBuildProvenance,
  buildProvenanceRows,
  buildProvenanceNote,
  describeLoadedRuntime,
  describeHubCheck,
  describeNpuCapability,
  npuCapabilityState,
  type HubDiag,
  type NpuCapability,
} from "../lib/diagnostics/sections";
import {
  getBuildProvenance,
  type BuildProvenance,
} from "../lib/build/provenance";
import { countPullability, pullabilityIndex } from "../lib/models/npu-pullability";
import { NPU_CATALOG } from "../lib/models/npu-catalog";
import { isNpuModel } from "../lib/models/npu-compat";
import { saveGenieXComputeUnit } from "../lib/models/geniex-compute";
import { formatBytes } from "../lib/models/format";
import { colors, spacing, typography, radii } from "../lib/theme";

interface Diag {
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
const EMPTY_FALLBACK: FallbackReportSnapshot = {
  record: null,
  injected: null,
  consumedInjection: null,
};

const EMPTY_TURN_TRACE: TurnTraceSnapshot = { turns: [], openTurns: [] };

/** Before `gather()` has run. Idle is the honest answer, not a placeholder. */
const EMPTY_OWNERSHIP: EngineOwnershipSnapshot = {
  owner: null,
  session: null,
  pendingConsentRunId: null,
  pendingStallPrompt: null,
  runtimeBlocked: null,
  generation: null,
};

async function gather(): Promise<Diag> {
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
 * One label/value row in an expanded section.
 *
 * It no longer takes `numberOfLines`, in either layout. Every Row on this
 * screen lives inside an EXPANDED section, and an expanded diagnostic value
 * that ends in an ellipsis is the one thing this screen must never do — the
 * truncated half is regularly the half that identifies what is wrong (a model
 * name, a file, a status sentence). A collapsed section's one-line summary is
 * still allowed to ellipsize; see CollapsibleSection.
 *
 * `wrap` now chooses the LAYOUT and nothing else: stacked label-above-value at
 * full width for long values, or the two-column grid for short ones, where a
 * long value wraps inside its column instead of being cut. Everything is
 * selectable, because a value worth reading on this screen is usually one
 * worth pasting into a report.
 */
function Row({ label, value, wrap = false }: { label: string; value: string; wrap?: boolean }) {
  return (
    <View style={[styles.row, wrap && styles.wrappedRow]}>
      <Text style={styles.label}>{label}</Text>
      <Text style={[styles.value, wrap && styles.wrappedValue]} selectable>
        {value}
      </Text>
    </View>
  );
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
/**
 * A build instant, in the device's local time, to the minute.
 *
 * Minute precision because that is what distinguishes two test builds; seconds
 * would be noise on a row someone reads off a screenshot. Local rather than
 * UTC because the reader is holding the device — the text report prints the
 * same instant as ISO, so nothing is lost.
 */
function formatBuiltAt(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}`
  );
}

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
function reportSections(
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

export default function DiagnosticsScreen() {
  const [probe, setProbe] = useState<HubIdentityProbe | null>(null);
  const [probing, setProbing] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const [sharedNote, setSharedNote] = useState<string | null>(null);
  const [sharing, setSharing] = useState(false);
  // What the hub probe turned up, if it has been run. Empty on every build
  // without an NPU bridge, and until the button is pressed on one that has it.
  const [probeParts, setProbeParts] = useState<DiagnosticsSection[]>([]);

  // GenieX llama.cpp spike. Local to this screen because the lane has no other
  // entry point and is not meant to acquire one yet.
  const [spikeDir, setSpikeDir] = useState<string | null>(null);
  const [spikeBusy, setSpikeBusy] = useState(false);
  const [spikeNote, setSpikeNote] = useState<string | null>(null);
  const [spikeDirState, setSpikeDirState] = useState<ImportDirState | null>(null);
  const [spikeCompute, setSpikeCompute] = useState<GenieXComputeUnit>(
    genieXLlamaCpp().getComputeUnit(),
  );

  // Gathered state. It lives ABOVE runProbe because the report leads with the
  // device's identity, and a probe result with no device attached to it is
  // most of a page about a machine the reader cannot name.
  const [diag, setDiag] = useState<Diag | null>(null);

  // ── Which sections are open ─────────────────────────────────────────
  //
  // Presentation, and nothing else. It is NOT part of `diag`, it is not passed
  // to `reportSections`, and `refresh` does not reset it: a user who opened the
  // cleanup ledger and then pressed Refresh should still be looking at it.
  // Collapsing a section runs no probe, loads nothing and writes nothing —
  // `toggleSection` is a pure function over this object.
  const [collapse, setCollapse] = useState<CollapseState>(INITIAL_COLLAPSE);
  const sectionExpanded = useCallback(
    (id: string, defaultExpanded: boolean) => isSectionExpanded(collapse, id, defaultExpanded),
    [collapse],
  );
  const toggle = useCallback((id: string, defaultExpanded: boolean) => {
    setCollapse((prev) => toggleSection(prev, id, defaultExpanded));
  }, []);
  /** For the statically-declared screen sections, whose defaults live in one table. */
  const screenExpanded = useCallback(
    (id: DiagnosticsSectionId) => sectionExpanded(id, diagnosticsSection(id).defaultExpanded),
    [sectionExpanded],
  );
  const toggleScreen = useCallback(
    (id: string) => toggle(id, diagnosticsSection(id as DiagnosticsSectionId).defaultExpanded),
    [toggle],
  );

  // Which APK this is. Constant for the life of the process — it is read out
  // of the config embedded in the APK, so there is nothing to refresh and
  // nothing a reload could change. Deliberately NOT part of `diag`: `gather()`
  // asks the runtime questions, and this section has to be right on a device
  // where nothing is loaded and no runtime answered.
  const build = useMemo(() => getBuildProvenance(), []);
  const buildNote = buildProvenanceNote(build);

  const refresh = useCallback(() => {
    gather()
      .then((next) => {
        setDiag(next);
        // After gather, not at mount: gather is what establishes readiness, and
        // readiness is what puts the REMEMBERED compute unit back on the
        // backend. Reading it any earlier shows the class default and makes the
        // selector disagree with what the next load would actually use.
        setSpikeCompute(genieXLlamaCpp().getComputeUnit());
      })
      .catch(() => setDiag(null));
  }, []);

  useEffect(refresh, [refresh]);

  // Where `adb push` should put the GGUF. Asked once: it is a property of the
  // install (package name and user id), not something this screen can compose.
  useEffect(() => {
    let live = true;
    npuExternalImportDir()
      .then(async (dir) => {
        // The APP creates the push directory, so `adb push` lands in a directory this
        // uid owns. One made by `adb shell mkdir` is shell-owned (drwxrws---) and
        // unreadable by the app (docs/BUGS.md #99). Natively: expo-file-system cannot
        // create a not-yet-existing external path (#105). An existing directory,
        // whoever owns it, is left alone and only reported.
        const ensured = dir ? await npuEnsureImportDir(GENIEX_SPIKE_DIR) : null;
        if (live) {
          setSpikeDir(dir);
          setSpikeDirState(ensured?.state ?? null);
        }
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);

  /**
   * Imports the one GGUF sitting in the push directory.
   *
   * The directory is listed HERE, before the native side is called, so the two
   * refusals that matter arrive as sentences rather than as a manifest
   * inference failure several seconds later: nothing to import, and — the one
   * this spike exists to enforce — an artifact that is not Q4_0.
   */
  const importSpikeGguf = useCallback(async () => {
    if (!spikeDir) return;
    setSpikeBusy(true);
    setSpikeNote(null);
    const dir = `file://${spikeDir}/${GENIEX_SPIKE_DIR}`;
    try {
      let names: string[] = [];
      try {
        names = await FileSystem.readDirectoryAsync(dir);
      } catch {
        // Present but unlistable is a different fault from absent, with a different fix.
        const info = await FileSystem.getInfoAsync(dir).catch(() => null);
        setSpikeNote(spikeDirectoryNote(`${spikeDir}/${GENIEX_SPIKE_DIR}`, info?.exists === true));
        return;
      }
      const pick = pickSpikeGguf(names);
      if (!pick.ok) {
        setSpikeNote(pick.reason);
        return;
      }
      // The DIRECTORY is what LOCALFS takes — a bare .gguf path is refused as
      // "a file but not a .zip". See lib/models/geniex-gguf-import.
      await useModelStore
        .getState()
        .importGenieXGguf(`${spikeDir}/${GENIEX_SPIKE_DIR}`, pick.displayName);
      const err = useModelStore.getState().error;
      setSpikeNote(err ?? `Imported ${pick.file}. Activate it from Models.`);
      refresh();
    } finally {
      setSpikeBusy(false);
    }
  }, [spikeDir, refresh]);

  // Stamped when the state was gathered, not when the button was pressed: the
  // report's "captured" line should name the moment the numbers are from.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const capturedAt = useMemo(() => new Date(), [diag]);

  // Both artefacts, built together from one set of sections: the compact one
  // for the clipboard and the complete one for the file. See lib/diagnostics/
  // report.ts for why there are two and what separates them.
  const reports: DiagnosticsReports | null = useMemo(
    () => (diag ? buildReports(reportSections(diag, build, capturedAt, probeParts)) : null),
    [diag, build, capturedAt, probeParts],
  );

  // Explicitly triggered, never on render: this calls into the runtime, and a
  // diagnostics screen that fetched on its own would report a state the rest
  // of the app was never in.
  const runProbe = useCallback(async () => {
    const entry = NPU_CATALOG[0];
    if (!entry) return;
    setProbing(true);
    try {
      const hubName =
        useModelStore
          .getState()
          .npuHub.snapshot?.models.find((m) =>
            m.name.toLowerCase().endsWith(
              entry.modelName.slice(entry.modelName.lastIndexOf("/") + 1).toLowerCase(),
            ),
          )?.name ?? null;
      const result = await probeHubIdentity(
        entry.modelName,
        hubName,
        npuResolveAlias,
        hubName ?? entry.modelName,
        "AIHUB",
      );
      setProbe(result);

      // The cache the runtime actually read, gathered in the same action.
      // listHubModels() finds this model and pull() reports it missing; both
      // cannot be true of one manifest, and the manifests are files in our own
      // data directory. Read-only, and it triggers no fetch — the point is to
      // report what the app already acted on.
      // The model the LAST PULL asked for, when there was one — otherwise the
      // catalogue entry. Interrogating the manifest about Qwen3 while the
      // failing install is a Falcon3 hub row answers a question nobody asked.
      const subject = lastPulledModelName() ?? entry.modelName;
      const repo = subject.slice(subject.lastIndexOf("/") + 1);

      // The three questions, asked of the manifest rather than of a 311 KB
      // dump: is there an exact display_name, an exact id, and what does the
      // manifest hold for anything Qwen3-shaped at all.
      const cache = await npuHubCacheReport({
        needle: repo,
        displayName: repo,
        id: repo.toLowerCase().replace(/-/g, "_"),
      });

      // And the listing, ONCE, unfiltered — which is the SDK's own default
      // and the same call production makes. This used to run twice, the second
      // time with the literal "SM8850", on the belief that the parameter's
      // meaning was unknown and worth measuring. It is not unknown:
      // geniex-android 0.4.0 declares `listHubModels(chipset: String? = null)`,
      // and a string that is not a key in the runtime's platform.json fails the
      // whole call (`chipset "…" not found in platform.json`). So the second
      // call could only ever return the catalogue or an error about our own
      // guess, and neither is evidence. What it was really asking — which
      // spelling of this chip the SDK accepts — is answered below from the
      // runtime's own table and the hub's own keys, with no extra call.
      //
      // The manifest is still stat-ed either side, which is the one thing this
      // has that the production call does not: if the listing rewrites the file
      // the pull then reads, the two stats differ.
      const listAll = await npuHubListProbe();

      // Read off the store, never re-queried: diagnostics must report what the
      // app already believes. See gatherHub for the same rule.
      const store = useModelStore.getState();
      const chipsetIdentity = formatChipsetIdentity({
        deviceSoc: store.npu.soc,
        table: store.npu.chipsets,
        models: store.npuHub.snapshot?.models ?? null,
      });

      // And what the SDK itself has been saying all along. Nothing is enabled
      // here: GenieX 0.4.0 logs at TRACE from its first instruction and its
      // own JNI_OnLoad routes every level, plus stdout and stderr, into
      // logcat under one tag. This capture is the only part that was missing.
      const genieXLog = await npuGenieXLogReport();

      // And whether the runtime still holds the bundle a pull just produced.
      // Read-only: list(), getPaths(), getType(), resolveAlias() and a stat.
      // Both spellings are asked for, because the answer to "is it filed under
      // the name we asked with?" is only available by asking for both.
      const installed = await npuInstalledReport([
        entry.modelName,
        ...(hubName && hubName !== entry.modelName ? [hubName] : []),
      ]);

      // Logged under the LodnarbNpu tag, not the JS one, so a single
      // `adb logcat -s LodnarbNpu` capture carries the probe, the cache, the
      // pull request and its failure together. Also to the JS console, which
      // is where a default build (no native bridge) can still see it.
      // TEMPORARY DIAGNOSTIC. rc=-100000 has no symbolic name in 0.4.0 and sits
      // at the base of the common-error block, so the number says nothing on
      // its own — the request that produced it and whether any byte moved are
      // the evidence. First after the device identity, because it is
      // currently the open question. See npu-pull-trace.ts.
      const pullTrace = formatPullTrace();

      // ONE list of sections, TWO artefacts, and the difference is not
      // cosmetic.
      //
      // Which form of each section goes where is decided in
      // lib/diagnostics/sections.ts, not here. That is not tidying: the rule a
      // section has to obey — a compact form that stays compact on a FULL
      // device — is only checkable against a populated fixture, and a rule
      // living inside a screen component is a rule nothing tests. It was got
      // wrong twice before it moved, both times invisibly until a real device
      // with a real bundle produced a summary that hit the 64 KiB guard.
      const gathered: DiagnosticsSection[] = probeSections({
        repo,
        pullTrace,
        identityProbe: formatProbe(result),
        chipsetIdentity,
        cache,
        listProbe: listAll,
        installed,
        genieXLog,
      });
      setProbeParts(gathered);

      // Still logged in full. `npuLogDiagnostic` splits on newlines and writes
      // one Log.i per line, so it has no Binder ceiling — and a report already
      // in logcat survives an app that dies before anyone shares it.
      const built = buildReports(reportSections(diag, build, new Date(), gathered));
      npuLogDiagnostic(built.full);
      console.log(`[Diagnostics] ${built.full}`);
    } finally {
      setProbing(false);
    }
  }, [diag, build]);

  // ── The two ways the report leaves the device ───────────────────────
  //
  // Both delegate to lib/diagnostics/deliver.ts, which owns the rule that
  // separates them: the clipboard carries the summary and nothing else, and
  // the full report never goes near it. These handlers only turn an outcome
  // into a button label.

  const copySummaryAction = useCallback(() => {
    if (!reports) return;
    const outcome = copySummary(reports.summary);
    const kb = Math.max(1, Math.round(outcome.bytes / 1024));
    if (!outcome.copied) {
      setCopied(outcome.error ? `Copy failed: ${outcome.error}` : "Copy failed");
    } else if (outcome.truncated) {
      // Should be unreachable: the summary carries no per-file inventory and
      // so does not grow with the cache. If it ever shows, a section has
      // started dumping and the fix is in the section, not in the cap.
      setCopied(`Copied ${kb} KB (trimmed — report a bug)`);
    } else {
      setCopied(`Copied summary · ${kb} KB`);
    }
    setTimeout(() => setCopied(null), 4000);
  }, [reports]);

  const shareFullAction = useCallback(async () => {
    if (!reports) return;
    setSharing(true);
    try {
      const outcome = await shareFullReport(reports.full);
      const kb = Math.max(1, Math.round(outcome.bytes / 1024));
      setSharedNote(
        outcome.shared
          ? `Shared ${outcome.fileName} · ${kb} KB`
          : `Share failed: ${outcome.error ?? "unknown error"}`,
      );
    } finally {
      setSharing(false);
      setTimeout(() => setSharedNote(null), 6000);
    }
  }, [reports]);

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content}>
      {/* Which APK this is — first on the screen, and outside every gate on
          this page.

          Not inside `{diag && …}`: `gather()` asks the runtime what is loaded,
          and a build has an identity whether or not a model does. The whole
          point of this section is that a screenshot taken on a device with
          nothing loaded, during the failure being reported, still says which
          APK it came from.

          It is current-app state, not per-turn generation metadata: it comes
          from the config embedded at build time (see lib/build/provenance.ts),
          never from the clock, never from git on the device, and never from
          anything a generation produced. */}
      <CollapsibleSection
        id="build"
        title={diagnosticsSection("build").title}
        summary={buildHeadline(build).summary}
        attention={buildHeadline(build).attention}
        expanded={screenExpanded("build")}
        onToggle={toggleScreen}
      >
        <View style={styles.card}>
          {buildProvenanceRows(build, (ms) => formatBuiltAt(ms)).map((row) => (
            <Row key={row.label} label={row.label} value={row.value} />
          ))}
          {buildNote && <Text style={styles.hint}>{buildNote}</Text>}
          {diag?.engines.map((e) => (
            <View key={e.id}>
              <Row label={engineName(e)} value={engineLine(e)} />
              {e.why && <Text style={styles.hint}>{e.why}</Text>}
            </View>
          ))}
        </View>
      </CollapsibleSection>

      {/* Two actions, named for what they actually deliver, and high on the
          screen because they are what a diagnostics screen is FOR — only the
          build's identity comes before them.

          The clipboard one says "summary" because it IS one — a button
          labelled "Copy" beside a deliberately abbreviated payload is how
          someone ends up pasting half a report into a bug tracker and
          believing it is the whole thing.

          Outside the Qualcomm card, deliberately: the report leads with the
          model, the backends and the cache, and all of that is worth sending
          from a device that has no NPU to ask about. Running the hub probe
          adds its sections to the same report. */}
      {reports && (
        <>
          <Text style={styles.sectionTitle}>Report</Text>
          <View style={styles.card}>
            <View style={styles.probeActions}>
              <TouchableOpacity
                style={styles.probeBtn}
                onPress={copySummaryAction}
                activeOpacity={0.7}
              >
                <Text style={styles.probeBtnText}>{copied ?? "Copy summary"}</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={styles.probeBtn}
                onPress={shareFullAction}
                disabled={sharing}
                activeOpacity={0.7}
              >
                <Text style={styles.probeBtnText}>
                  {sharing ? "Preparing…" : (sharedNote ?? "Share full report")}
                </Text>
              </TouchableOpacity>
            </View>
            <Text style={styles.hint}>
              &ldquo;Copy summary&rdquo; puts{" "}
              {Math.max(1, Math.round(reports.summaryBytes / 1024))} KB on the
              clipboard — identity, state and errors, no file inventories.
              &ldquo;Share full report&rdquo; sends all{" "}
              {Math.max(1, Math.round(reports.fullBytes / 1024))} KB as a .txt
              file through the share sheet; the clipboard cannot carry that much
              and the attempt used to crash the app.
            </Text>
          </View>
        </>
      )}

      <View style={styles.card}><LiveSwitch /></View>

      {/* The persisted event log's own controls (G24). Changing them refreshes the report so
          the header it carries states the setting the export was made under. */}
      {diag && <DiagnosticEventLogControls snapshot={diag.eventLog} onChanged={refresh} />}

      {/* View controls, kept well away from the two export actions above.
          They change what is on the screen and nothing else: neither report is
          built from this state (see `reportSections`), so "Collapse all" cannot
          shorten what "Share full report" sends.

          Both reach sections this component never enumerates — the execution
          plan's groups come from the snapshot — which is why the state is an
          override map plus one bulk answer rather than a map of every id. See
          lib/diagnostics/collapse.ts. */}
      <View style={styles.sectionControls}>
        <Text style={styles.sectionControlsLabel}>Sections</Text>
        <TouchableOpacity
          style={styles.probeBtn}
          onPress={() => setCollapse(expandAllSections())}
          activeOpacity={0.7}
          accessibilityRole="button"
          testID="diag-expand-all"
        >
          <Text style={styles.probeBtnText}>Expand all</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={styles.probeBtn}
          onPress={() => setCollapse(collapseAllSections())}
          activeOpacity={0.7}
          accessibilityRole="button"
          testID="diag-collapse-all"
        >
          <Text style={styles.probeBtnText}>Collapse all</Text>
        </TouchableOpacity>
      </View>

      {diag && (
        <>
          <ModelExecutionPlan
            snapshot={diag.executionPlan}
            isExpanded={sectionExpanded}
            onToggle={toggle}
          />
        {/* The GLOBAL newest foreground generation, whichever runtime produced
            it. Written at the point of execution by the lane that ran it — the
            QAIRT and GenieX backends file their own, llm-engine files llama.rn's
            — so "Hexagon NPU" cannot appear over CPU work, and a CPU turn after
            an NPU one replaces it rather than sitting silently underneath it.
            The second half of that was the bug: the llama.rn path updated only
            engine-local stats and never this record, so switching from a QAIRT
            model to a CPU model left the NPU turn here indefinitely. */}
        <CollapsibleSection
          id="foreground-turn"
          title={diagnosticsSection("foreground-turn").title}
          summary={runHeadline(diag.run, capturedAt).summary}
          expanded={screenExpanded("foreground-turn")}
          onToggle={toggleScreen}
        >
        <View style={styles.card}>
          {diag.run ? (
            <>
              <Row label="Backend" value={diag.run.backendLabel} />
              <Row label="Compute" value={diag.run.computeLabel} />
              <Row label="Model" value={diag.run.modelName || "—"} wrap />
              <Row label="Artifact" value={diag.run.artifactLabel} />
              {/* Which turn this card is describing. With one slot shared by
                  every backend, the question a reader has after switching
                  models is "is this the turn I just did?" — and a time is the
                  only answer that does not require trusting the plumbing. */}
              <Row label="Recorded" value={describeAgo(diag.run.at, capturedAt)} />
              {diag.run.soc && <Row label="SoC" value={diag.run.soc} />}
              {diag.run.runtimeVersion && (
                <Row label="Runtime" value={diag.run.runtimeVersion} />
              )}
              <Row
                label="Cold load"
                value={
                  diag.run.reusedSession
                    ? "reused session"
                    : reportedOr(diag.run.coldLoadMs, "ms")
                }
              />
              <Row label="Prompt tokens" value={reportedOr(diag.run.promptTokens)} />
              {/* Only llama.cpp reports these two; the GenieX lanes have no
                  prompt-eval wall time in this shape and no KV prefix cache to
                  describe, so the rows are absent there rather than zero. */}
              {diag.run.prefillMs !== undefined && (
                <Row label="Prefill time" value={reportedOr(diag.run.prefillMs, "ms")} />
              )}
              {diag.run.cachedPromptTokens !== undefined && (
                <Row
                  label="KV cache reuse"
                  value={`${diag.run.cachedPromptTokens} of ${reportedOr(diag.run.promptTokens)} tokens`}
                />
              )}
              <Row label="TTFT" value={reportedOr(diag.run.ttftMs, "ms")} />
              <Row
                label="Prefill"
                value={reportedOr(diag.run.prefillTokensPerSecond, "tok/s")}
              />
              {/* The runtime's own count, shown as such — and shown with its
                  contradiction attached when the text it produced proves the
                  count cannot be right. See lib/llm/token-accounting. */}
              <Row
                label="Generated"
                value={describeGeneratedTokens(
                  accountGeneratedTokens(
                    diag.run.generatedTokens,
                    diag.run.generatedChars ?? 0,
                  ),
                )}
              />
              <Row
                label="Decode"
                value={reportedOr(diag.run.decodeTokensPerSecond, "tok/s")}
              />
              <Row label="Total" value={reportedOr(diag.run.totalMs, "ms")} />
              {/* Only rendered when the runtime named one. llama.cpp does not
                  report a stop reason in this shape, so an empty row here is
                  the absence of a fact, not a missing measurement. */}
              {diag.run.stopReason && (
                <Row label="Stop reason" value={diag.run.stopReason} />
              )}
              {/* What LODNARB ASKED the sampler for. Rendered only when the lane
                  that filed the record reported its request, and labelled as a
                  request throughout — nothing here is attested, because no
                  runtime in this build reports its applied sampler back. */}
              {samplingLines(diag.run.backend, diag.run.requestedSampling).map(
                (line) => (
                  <Row key={line.label} label={line.label} value={line.value} />
                ),
              )}
              {diag.run.requestedSampling && (
                <Text style={styles.hint}>
                  {SAMPLING_ATTESTATION_NOTE}
                  {samplingLimitNote(diag.run.backend)
                    ? ` ${samplingLimitNote(diag.run.backend)}`
                    : ""}
                </Text>
              )}
              <PromptPartsList />
              {diag.run.cachedPromptTokens !== undefined && (
                <Text style={styles.hint}>
                  Fewer prompt tokens than the conversation is long means the KV
                  cache was reused (a warm append). A large count is a cold
                  re-prefill.
                </Text>
              )}
            </>
          ) : (
            <Text style={styles.hint}>
              No generation yet this session. Deterministic timers and alarms never
              reach a model, so they leave nothing here.
            </Text>
          )}
        </View>
        </CollapsibleSection>

        {/* The background memory-extraction pass, kept and labelled rather than
            hidden. It is a real generation on the same runtime and its numbers
            are real — they were simply never the turn's. Showing it here is
            what makes the section above unambiguous: if a reader sees a small
            token count, they can now see which run it belongs to. */}
        {diag.extractionRun && (
          <CollapsibleSection
            id="extraction-run"
            title={diagnosticsSection("extraction-run").title}
            summary={extractionHeadline(diag.extractionRun, capturedAt).summary}
            expanded={screenExpanded("extraction-run")}
            onToggle={toggleScreen}
          >
            <View style={styles.card}>
              <Row label="Backend" value={diag.extractionRun.backendLabel} />
              <Row label="Compute" value={diag.extractionRun.computeLabel} />
              <Row label="Model" value={diag.extractionRun.modelName || "—"} wrap />
              <Row
                label="Recorded"
                value={describeAgo(diag.extractionRun.at, capturedAt)}
              />
              <Row
                label="Prompt tokens"
                value={reportedOr(diag.extractionRun.promptTokens)}
              />
              <Row
                label="Generated"
                value={describeGeneratedTokens(
                  accountGeneratedTokens(
                    diag.extractionRun.generatedTokens,
                    diag.extractionRun.generatedChars ?? 0,
                  ),
                )}
              />
              <Row
                label="Decode"
                value={reportedOr(diag.extractionRun.decodeTokensPerSecond, "tok/s")}
              />
              {diag.extractionRun.stopReason && (
                <Row label="Stop reason" value={diag.extractionRun.stopReason} />
              )}
              <Text style={styles.hint}>
                Runs after most chat turns to mine personal facts. A reply of
                &ldquo;[]&rdquo; — no new facts — is a normal two-token answer,
                not a truncated turn.
              </Text>
            </View>
          </CollapsibleSection>
        )}

        {/* Everything below is gated on the BUILD having a Qualcomm runtime,
            and on nothing else. It used to be gated on hub state, so a screen
            that had never queried the hub showed none of it — including the
            two sections that describe the local runtime and have no business
            depending on a network call. */}
        {diag.npu.inBuild && (
          <>
            {/* The capability itself, said plainly and first: compiled in,
                probed or not, started or not. The Backends list below reports
                the same runtime through each backend that uses it; this is the
                one place that answers "is there a Qualcomm runtime here at
                all", which is the question every section under it assumes. */}
            <CollapsibleSection
              id="qualcomm-runtime"
              title={diagnosticsSection("qualcomm-runtime").title}
              summary={qualcommRuntimeHeadline(diag.npu).summary}
              attention={qualcommRuntimeHeadline(diag.npu).attention}
              expanded={screenExpanded("qualcomm-runtime")}
              onToggle={toggleScreen}
            >
            <View style={styles.card}>
              <Row label="Runtime" value={describeNpuCapability(diag.npu)} />
              {npuCapabilityState(diag.npu) === "unprobed" && (
                <Text style={styles.hint}>
                  The native probe runs once per launch, on the first thing that
                  needs it. Nothing has needed it yet — this is not a failure,
                  and no model has been refused because of it.
                </Text>
              )}
              {npuCapabilityState(diag.npu) === "failed" && (
                <Text style={styles.hint}>
                  The runtime is in this build but did not start, so GGUF models
                  run on llama.cpp (CPU) and a model registered for a Qualcomm
                  runtime will refuse to load rather than silently run there.
                </Text>
              )}
            </View>
            </CollapsibleSection>

            {/* Qualcomm's catalogue, as state rather than as a list. The models
                themselves live on the Models screen; what belongs here is
                whether the query worked, when, and how much of the answer this
                device can actually use — the numbers that explain an empty
                list. Present from the first open, saying "never checked" when
                that is the truth, because an absent section and an unasked
                question look identical and are not. */}
            <CollapsibleSection
              id="qualcomm-hub"
              title={diagnosticsSection("qualcomm-hub").title}
              summary={hubHeadline(diag.hub, (ms) => new Date(ms).toLocaleString()).summary}
              attention={hubHeadline(diag.hub, (ms) => new Date(ms).toLocaleString()).attention}
              expanded={screenExpanded("qualcomm-hub")}
              onToggle={toggleScreen}
            >
            <View style={styles.card}>
              {/* One sentence covering all five states — never, failed,
                  cached, stale, checked — so that "never checked" is a visible
                  answer rather than an absent section, and a failure is never
                  mistaken for a query that was simply not made. The text report
                  renders the same states through the same function. */}
              <Row
                label="Last check"
                value={describeHubCheck(diag.hub, (ms) =>
                  new Date(ms).toLocaleString(),
                )}
              />
              <Row label="Models returned" value={String(diag.hub.total)} />
              <Row
                label="Compatible here"
                value={String(diag.hub.compatible)}
              />
              <Row
                label="Filtering on"
                value={diag.hub.canonicalSoc ?? "unknown chipset"}
              />
              <Row
                label="Active NPU model"
                value={diag.hub.activeNpuModel ?? "none"}
              />
              <Text style={styles.hint}>
                &ldquo;Compatible here&rdquo; counts models the hub offers for this
                device&rsquo;s canonical chipset class AND in a model type this
                app has a runtime for. A model absent from the list is absent as
                of the check above, not permanently — Qualcomm publishes on its
                own schedule.
              </Text>
            </View>
            </CollapsibleSection>

            {/* An identity probe, on demand.
                Three -100010s have now come from three different wrong strings,
                so the useful question is no longer "what should we send" but
                "what does the SDK say about each thing we could send".
                resolveAlias() is the only public call that answers it. This
                asks once per candidate spelling and prints every answer —
                it decides nothing and changes nothing about what is pulled. */}
            <CollapsibleSection
              id="hub-probe"
              title={diagnosticsSection("hub-probe").title}
              summary={probeHeadline(probe).summary}
              expanded={screenExpanded("hub-probe")}
              onToggle={toggleScreen}
            >
            <View style={styles.card}>
              {probe ? (
                <>
                  {/* The four values that must stay distinguishable. Each on
                      its own line, at full length: the first rendering of this
                      put candidate and result in aligned columns and the screen
                      truncated exactly the prefix that distinguishes
                      qualcomm/… from ai-hub-models/…. */}
                  <Text style={styles.probeKey}>Pull model name:</Text>
                  <Text style={styles.probeVal} selectable>
                    {probe.pullName}
                  </Text>
                  <Text style={styles.probeKey}>HubSource:</Text>
                  <Text style={styles.probeVal} selectable>
                    {probe.hub}
                  </Text>
                  {reports && (
                    <Text style={styles.probeSource}>
                      {reports.full.split("\n").length} lines captured,
                      including the cached hub manifests.
                      &ldquo;Copy summary&rdquo; puts{" "}
                      {Math.max(1, Math.round(reports.summaryBytes / 1024))} KB on
                      the clipboard; &ldquo;Share full report&rdquo; sends all{" "}
                      {Math.max(1, Math.round(reports.fullBytes / 1024))} KB as a
                      .txt file.
                    </Text>
                  )}
                  {probe.rows.map((r) => (
                    <View key={r.candidate} style={styles.probeEntry}>
                      <Text style={styles.probeKey}>Candidate:</Text>
                      <Text style={styles.probeVal} selectable>
                        {r.candidate}
                      </Text>
                      <Text style={styles.probeKey}>resolveAlias:</Text>
                      {/* <null> rather than a blank: "the runtime said
                          nothing" is a different answer from "it echoed the
                          string back", and a blank reads as neither. */}
                      <Text style={styles.probeVal} selectable>
                        {r.resolved ?? "<null>"}
                      </Text>
                      <Text style={styles.probeSource}>source: {r.source}</Text>
                    </View>
                  ))}
                </>
              ) : (
                <Text style={styles.hint}>
                  Asks the runtime what it makes of each spelling of the model
                  name, and reads the hub manifests it cached under this app&rsquo;s
                  own data directory. Afterwards, &ldquo;Copy summary&rdquo; puts a
                  few KB on the clipboard and &ldquo;Share full report&rdquo; sends
                  the complete text as a file — the clipboard cannot carry it.
                </Text>
              )}
              <View style={styles.probeActions}>
                <TouchableOpacity
                  style={styles.probeBtn}
                  onPress={runProbe}
                  disabled={probing}
                  activeOpacity={0.7}
                >
                  <Text style={styles.probeBtnText}>
                    {probing ? "Probing…" : probe ? "Run again" : "Run hub diagnostics"}
                  </Text>
                </TouchableOpacity>
              </View>
            </View>
            </CollapsibleSection>

            {/* ── GenieX llama.cpp lane (SPIKE) ──────────────────────────
                A test harness, not a feature. It exists so the second GenieX
                runtime can be driven on a real device; there is no catalog
                behind it and nothing on the Models screen offers it. The
                compute-unit buttons here set the legacy default for models
                without a saved primary choice. `npu` makes GenieX log the explicit
                "Found device: HTP0" sentence, so it is the one that proves
                binding, while `hybrid` is the one that should be fast. */}
            <CollapsibleSection
              id="geniex-spike"
              title={diagnosticsSection("geniex-spike").title}
              summary={spikeHeadline(spikeCompute).summary}
              expanded={screenExpanded("geniex-spike")}
              onToggle={toggleScreen}
            >
            <View style={styles.card}>
              <Text style={styles.probeKey}>Push a Q4_0 GGUF here:</Text>
              <Text style={styles.probeVal} selectable>
                {spikeDir ? `${spikeDir}/${GENIEX_SPIKE_DIR}/` : "…"}
              </Text>
              {spikeDir && spikeDirectoryReadiness(`${spikeDir}/${GENIEX_SPIKE_DIR}`, spikeDirState) && (
                <Text style={styles.hint}>
                  {spikeDirectoryReadiness(`${spikeDir}/${GENIEX_SPIKE_DIR}`, spikeDirState)}
                </Text>
              )}
              <Row label="Default compute unit" value={spikeCompute} />
              {spikeNote && <Text style={styles.hint}>{spikeNote}</Text>}
              <View style={styles.probeActions}>
                {(["hybrid", "npu"] as const).map((unit) => (
                  <TouchableOpacity
                    key={unit}
                    style={styles.probeBtn}
                    onPress={() => {
                      setSpikeCompute(unit);
                      genieXLlamaCpp().setComputeUnit(unit);
                      // Remembered, so the next launch restores the session
                      // with the unit that was chosen rather than the default.
                      saveGenieXComputeUnit(unit).catch(() => {});
                    }}
                    activeOpacity={0.7}
                  >
                    <Text style={styles.probeBtnText}>
                      {spikeCompute === unit ? `• ${unit}` : unit}
                    </Text>
                  </TouchableOpacity>
                ))}
                <TouchableOpacity
                  style={styles.probeBtn}
                  onPress={importSpikeGguf}
                  disabled={spikeBusy || !spikeDir}
                  activeOpacity={0.7}
                >
                  <Text style={styles.probeBtnText}>
                    {spikeBusy ? "Importing…" : "Import GGUF"}
                  </Text>
                </TouchableOpacity>
              </View>
              <Text style={styles.hint}>
                Registers the directory with the GenieX model manager
                (HubSource.LOCALFS) and adds it as a geniex_llama_cpp row —
                then activate it from Models like any other. This default
                applies to the NEXT load of a model without a saved primary
                compute mode. Per-model choices are in Models and Settings.
                &ldquo;hybrid&rdquo; is HTP + CPU by design and logs no device
                list; &ldquo;npu&rdquo; pins HTP0 and says so in the log.
                {"\n\n"}
                Q4_0 is required — it is the only quantization the Hexagon
                backend has kernels for. That is checked against the FILE NAME
                only, which is a spike shortcut and not verification: the
                weights themselves are never inspected.
              </Text>
            </View>
            </CollapsibleSection>
          </>
        )}

        {/* Every backend, whether or not it is in use — so a device with an NPU
            is told WHY it isn't being used rather than left guessing. */}
        <CollapsibleSection
          id="backends"
          title={diagnosticsSection("backends").title}
          summary={backendsHeadline(diag.backends).summary}
          attention={backendsHeadline(diag.backends).attention}
          expanded={screenExpanded("backends")}
          onToggle={toggleScreen}
        >
          {() => (
        <View style={styles.card}>
          {diag.backends.map((backend) => (
            <View key={backend.id} style={styles.backendBlock}>
              <Row
                label={backend.displayName}
                value={
                  backend.loaded
                    ? "loaded"
                    : backend.available
                      ? "available"
                      : "unavailable"
                }
              />
              {backend.unavailableReason && (
                <Text style={styles.hint}>{backend.unavailableReason}</Text>
              )}
              {backend.id === "qualcomm_npu" && (
                <>
                  {/* Raw, raw, then the id compatibility is decided on. All
                      three, because the raw pair is how a refusal gets
                      diagnosed and the canonical one is how it gets decided. */}
                  <Row label="SoC (device)" value={String(backend.details.soc)} />
                  <Row
                    label="Chipset (runtime)"
                    value={String(backend.details.runtimeChipset)}
                  />
                  <Row
                    label="Runtime aliases"
                    value={String(backend.details.runtimeChipsetAliases)}
                  />
                  <Row
                    label="Canonical target"
                    value={String(backend.details.canonicalChipset)}
                  />
                  {String(backend.details.runtimeChipset) === "not recognised" && (
                    <Row
                      label="Runtime knows"
                      value={String(backend.details.runtimeChipsetTable)}
                    />
                  )}
                  <Row
                    label="QAIRT plugin"
                    value={String(backend.details.runtimeVersion)}
                  />
                  <Row
                    label="Requested runtime"
                    value={String(backend.details.requestedRuntime)}
                  />
                  <Row
                    label="Requested compute"
                    value={String(backend.details.requestedComputeUnit)}
                  />
                  <Row
                    label="Manifest runtime"
                    value={String(backend.details.manifestRuntime)}
                  />
                  {String(backend.details.lastError) !== "" && (
                    <Text style={styles.hint}>
                      Last error: {String(backend.details.lastError)}
                    </Text>
                  )}
                  {/* The honesty note. It is here rather than in a doc comment
                      because the screen above it says "Hexagon HTP / NPU", and
                      a reader deserves to know exactly how strong that claim
                      is. GenieX exposes no post-hoc attestation — nothing in
                      its API reports which processor executed a generation —
                      so what is actually known is that the session was created
                      on the QAIRT plugin with compute_unit = npu and that this
                      backend produced the tokens. The plugin itself refuses
                      anything else ("qairt plugin only supports NPU
                      inference"), which makes that a strong inference, but an
                      inference is what it is. */}
                  {backend.details.computeAttested === false && (
                    <Text style={styles.hint}>
                      &ldquo;NPU&rdquo; here is inferred from a successful
                      QAIRT session created with compute_unit = npu, not
                      attested by the runtime after the fact — GenieX reports no
                      such thing. The QAIRT plugin runs on the Hexagon NPU only
                      and refuses any other compute unit, so a session that
                      exists at all is an NPU session.
                    </Text>
                  )}
                </>
              )}
              {backend.id === "geniex_llama_cpp" && (
                <>
                  <Row
                    label="Requested runtime"
                    value={String(backend.details.requestedRuntime)}
                  />
                  {/* The LOADED session's compute unit, and separately the one
                      the next load would use. One field used to serve both, so
                      moving the selector silently rewrote the description of a
                      running session. They are two facts and they can disagree;
                      when they do, the next load is a real reload. */}
                  <Row
                    label="Session compute"
                    value={String(backend.details.requestedComputeUnit)}
                  />
                  <Row
                    label="Next load compute"
                    value={String(backend.details.pendingComputeUnit)}
                  />
                  {backend.details.computeUnitStale === true && (
                    <Text style={styles.hint}>
                      The loaded session was built with{" "}
                      {String(backend.details.requestedComputeUnit)}. Activating
                      this model again will rebuild it as{" "}
                      {String(backend.details.pendingComputeUnit)} — the session
                      is not reused when the compute unit changes.
                    </Text>
                  )}
                  <Row
                    label="Manifest runtime"
                    value={String(backend.details.manifestRuntime)}
                  />
                  <Row
                    label="Context"
                    value={reportedOr(
                      Number(backend.details.contextSize),
                      "tokens",
                    )}
                  />
                  {/* The device-binding evidence. Read the caveat below before
                      reading a false here as a negative. */}
                  <Row
                    label="Saw HTPn device"
                    value={backend.details.sawHtpDevice ? "yes" : "no"}
                  />
                  <Row
                    label="Saw ggml-hexagon"
                    value={backend.details.sawHexagonBackend ? "yes" : "no"}
                  />
                  {backend.details.sawNoValidDevices === true && (
                    <Text style={styles.hint}>
                      GenieX resolved a device list and found none of it. This
                      session is NOT on the Hexagon DSP.
                    </Text>
                  )}
                  {String(backend.details.deviceLines) !== "" && (
                    <>
                      <Text style={styles.probeKey}>
                        Device lines{" "}
                        {backend.details.deviceEvidenceScoped
                          ? "(this load)"
                          : "(UNSCOPED — may predate this load)"}
                        :
                      </Text>
                      <Text style={styles.probeVal} selectable>
                        {String(backend.details.deviceLines)}
                      </Text>
                    </>
                  )}
                  {String(backend.details.lastError) !== "" && (
                    <Text style={styles.hint}>
                      Last error: {String(backend.details.lastError)}
                    </Text>
                  )}
                  <Text style={styles.hint}>
                    This lane is not an NPU claim. With compute_unit = hybrid
                    GenieX passes an EMPTY device id and llama.cpp schedules per
                    tensor across the Hexagon DSP and the CPU — so some of the
                    work is on the CPU by design, and `resolve_devices()`
                    returns before logging a device list at all. An absent
                    &ldquo;HTPn&rdquo; under hybrid is silence, not a negative;
                    load once with compute_unit = npu for the explicit
                    &ldquo;Found device: HTP0&rdquo; line.
                  </Text>
                </>
              )}
              {/* The shared native session, printed identically for BOTH GenieX
                  lanes because there is only one of it. The two lanes drive one
                  `LlmWrapper`, so these rows come from one reader
                  (`genieXScopeDiagnostics`) and the card cannot say two
                  different things about it depending on which lane the reader
                  happened to expand.

                  It is here rather than folded into the per-lane blocks because
                  the question it answers — "would the next prompt continue this
                  KV, and should it?" — is what makes a stale-session answer
                  readable at all, and it has no lane-specific form. */}
              {(backend.id === "qualcomm_npu" ||
                backend.id === "geniex_llama_cpp") && (
                <>
                  <Text style={styles.probeKey}>Shared GenieX session</Text>
                  <Row
                    label="Holds"
                    value={String(backend.details.sessionHolds)}
                  />
                  <Row
                    label="Conversation owner"
                    value={String(backend.details.sessionConversation)}
                  />
                  <Row
                    label="Last scope rule"
                    value={`${String(backend.details.sessionScopeRule)} · ${
                      backend.details.sessionScopeReset
                        ? "reset performed"
                        : "session continued"
                    }`}
                  />
                  <Row
                    label="Incremental reuse"
                    value={backend.details.sessionIncrementalReuse ? "yes" : "no"}
                  />
                  <Row
                    label="History trimmed"
                    value={
                      backend.details.sessionHistoryTrimmed
                        ? `yes (-${String(
                            backend.details.sessionHistoryTrimmedMessages,
                          )} message(s) since the last reset)`
                        : "no"
                    }
                  />
                  {String(backend.details.sessionScopeReason) !== "" && (
                    <Text style={styles.hint}>
                      {String(backend.details.sessionScopeReason)}
                    </Text>
                  )}
                  {backend.details.sessionDirty === true && (
                    <Text style={styles.hint}>
                      DIRTY — the session may hold tokens no message array
                      accounts for ({String(backend.details.sessionDirtyReason)}
                      ). The next generation on either lane resets it and
                      re-renders its whole prompt.
                    </Text>
                  )}
                  {backend.details.sessionHistoryTrimmed === true && (
                    <Text style={styles.hint}>
                      This session&rsquo;s KV was built from a history shorter
                      than the one LODNARB keeps sending: a prompt-too-long retry
                      dropped the oldest turns. The direction is safe — the
                      newest turns and the system prefix are kept, so the cache
                      stays a valid prefix of what is sent — but the model is
                      answering from less than the visible conversation until
                      the session is reset.
                    </Text>
                  )}
                </>
              )}
            </View>
          ))}
        </View>
          )}
        </CollapsibleSection>

        {/* Where the launch wait went. Measured, so the unavoidable part is
            separated from the part that is ours. */}
        <CollapsibleSection
          id="startup"
          title={diagnosticsSection("startup").title}
          summary={startupHeadline(diag.startup).summary}
          expanded={screenExpanded("startup")}
          onToggle={toggleScreen}
        >
        <View style={styles.card}>
          <Row
            label="Process age at boot"
            value={reportedOr(diag.startup.phases.nativeToJs, "ms")}
          />
          <Row label="Database" value={reportedOr(diag.startup.phases.database, "ms")} />
          <Row label="Restore chat" value={reportedOr(diag.startup.phases.restore, "ms")} />
          <Row label="Service" value={reportedOr(diag.startup.phases.service, "ms")} />
          <Row
            label="Model load"
            value={
              diag.startup.skippedModel
                ? "skipped (assistant launch)"
                : reportedOr(diag.startup.phases.model, "ms")
            }
          />
          <Row label="Total to ready" value={reportedOr(diag.startup.phases.total, "ms")} />
          <Text style={styles.hint}>Time line, counted from the start of JavaScript:</Text>
          <Row label="First screen" value={reportedOr(diag.startup.moments.firstScreen, "ms")} />
          <Row label="Reacts to taps" value={reportedOr(diag.startup.moments.responsive, "ms")} />
          <Row label="First touch" value={reportedOr(diag.startup.moments.firstTouch, "ms")} />
          <Row label="Model load begins" value={reportedOr(diag.startup.moments.modelLoadBegin, "ms")} />
          <Row label="Model load ends" value={reportedOr(diag.startup.moments.modelLoadEnd, "ms")} />
          <Row
            label="Longest pause"
            value={
              diag.startup.longestPause
                ? `${diag.startup.longestPause.ms} ms, at ${diag.startup.longestPause.at} ms`
                : "not reported"
            }
          />
          <Text style={styles.hint}>
            &ldquo;Process age at boot&rdquo; is measured from PROCESS start
            (Process.getStartElapsedRealtime), so it only means &ldquo;Zygote, native
            libraries and bundle load&rdquo; on a genuinely cold start. On a warm
            launch — the process outlived the last Activity — it is the age of
            the process, not this launch&rsquo;s latency, and will read far larger
            than &ldquo;Total to ready&rdquo;. Compare the two: a huge value here beside a
            few ms there means nothing was reloaded.
          </Text>
        </View>
        </CollapsibleSection>
        </>
      )}

      {/* NOW, not last: what is resident at the moment this screen was read.
          It can legitimately disagree with the cards above — the last
          foreground turn may have run on a model since swapped out, or on none
          if the user unloaded — and the two headings are what keep that
          difference visible instead of confusing. */}
      <CollapsibleSection
        id="current-model"
        title={diagnosticsSection("current-model").title}
        summary={currentModelHeadline(diag?.currentModel ?? null).summary}
        attention={currentModelHeadline(diag?.currentModel ?? null).attention}
        expanded={screenExpanded("current-model")}
        onToggle={toggleScreen}
      >
      <View style={styles.card}>
        {/* Two models, named separately, always. The card used to merge the
            selected row's NAME with the live session's FILE and runtime into
            one "current model"; a fallback makes those describe different
            models, and the result was a QAIRT model name over a GenieX GGUF
            with an unexplained warning badge. Nothing here is merged, and
            `Reason` says what the relationship is. */}
        {diag
          ? currentModelRows(diag.currentModel).map((row) => (
              <Row key={row.label} label={row.label} value={row.value} wrap />
            ))
          : <Row label="Status" value="state not gathered" wrap />}
        {/* The sentence the warning badge used to lack. Present for every
            relation except the two that need no explaining. */}
        {diag && currentModelNote(diag.currentModel) && (
          <Text style={styles.hint}>{currentModelNote(diag.currentModel)}</Text>
        )}
      </View>
      </CollapsibleSection>

      <CollapsibleSection
        id="app-ends"
        title={diagnosticsSection("app-ends").title}
        summary={diag?.appEnds ? `${diag.appEnds.counts.low_memory ?? 0} for low memory` : "not recorded"}
        expanded={screenExpanded("app-ends")}
        onToggle={toggleScreen}
      >
        <View style={styles.card}>
          {[...appEndsLines(diag?.appEnds ?? null), ...lowMemoryLines()].map(([label, value]) => <Row key={label} label={label} value={value} wrap />)}
        </View>
      </CollapsibleSection>

      {/* Whose work the engine is doing. One card, read from one module, and
          read-only — the screen acquires nothing and cancels nothing.

          It is a separate section rather than rows on "Current model" because
          the two answer different questions and were being conflated: that card
          says WHICH model is loaded versus selected, this one says which
          logical turn is allowed to use it. A turn can own the engine with
          nothing loaded at all (a fallback between its cleanup and its load),
          and that window used to be indistinguishable from idle. */}
      <CollapsibleSection
        id="engine-ownership"
        title={diagnosticsSection("engine-ownership").title}
        summary={engineOwnershipSummary(diag?.ownership ?? EMPTY_OWNERSHIP)}
        attention={(() => {
          const ownership = diag?.ownership ?? EMPTY_OWNERSHIP;
          const c = consentValidity(ownership);
          const stall = stallRecoveryValidity(ownership);
          // A stale prompt is a defect; a LIVE one is not — the engine is
          // legitimately occupied by a call the user has been asked about.
          return (c.pending && !c.valid) || (stall.pending && !stall.valid);
        })()}
        expanded={screenExpanded("engine-ownership")}
        onToggle={toggleScreen}
      >
        <View style={styles.card}>
          {engineOwnershipRows(diag?.ownership ?? EMPTY_OWNERSHIP).map((row) => (
            <Row key={row.label} label={row.label} value={row.value} wrap />
          ))}
          <Text style={styles.hint}>
            {consentValidity(diag?.ownership ?? EMPTY_OWNERSHIP).reason}
          </Text>
          <Text style={styles.hint}>
            {stallRecoveryValidity(diag?.ownership ?? EMPTY_OWNERSHIP).reason}
          </Text>
          <Text style={styles.hint}>
            Process-local. After a restart nothing owns the engine, whatever
            model the registry still has selected — so this is never persisted.
            A background extraction is the one owner a user turn may pre-empt;
            no two foreground surfaces ever take the engine from each other.
          </Text>
        </View>
      </CollapsibleSection>
      {/* Where the NEXT turn goes, and on whose decision.

          Separate from "Current model" and from "Last fallback execution"
          because neither can answer it: the first describes now, the second
          describes one run in a slot the next run overwrites, and a sticky
          fallback outlives both. The row that earns the section is the BASIS —
          "policy says use the fallback" and "a fallback model happens to be
          loaded" are the same screen until something names which one it is,
          and before this policy existed they were the same statement. */}
      <CollapsibleSection
        id="fallback-stickiness"
        title={diagnosticsSection("fallback-stickiness").title}
        summary={fallbackStickinessSummary(diag?.stickiness ?? EMPTY_FALLBACK_STICKINESS)}
        attention={fallbackStickinessAttention(diag?.stickiness ?? EMPTY_FALLBACK_STICKINESS)}
        expanded={screenExpanded("fallback-stickiness")}
        onToggle={toggleScreen}
      >
        <View style={styles.card}>
          {fallbackStickinessRows(diag?.stickiness ?? EMPTY_FALLBACK_STICKINESS).map((row) => (
            <Row key={row.label} label={row.label} value={row.value} wrap />
          ))}
          <Text style={styles.hint}>
            Process-local, never persisted. A successful fallback stays loaded
            and the selected model is never retried automatically — not on the
            next turn, not after a cooldown and not on a conversation switch,
            because the failure is a property of the device and the model
            rather than of the turn. Send /fallback-retry-primary to release
            the fallback session and load the selection again.
          </Text>
        </View>
      </CollapsibleSection>
      {/* What happened the last time a generation failed — and, just as often,
          that nothing failed. Rendered as the report's own text rather than as
          labelled rows: the interesting part of a blocked fallback is the
          REASON, which is a sentence the contract wrote, and re-typing those
          sentences into a row grid is how the screen and the exported report
          come to disagree. */}
      <CollapsibleSection
        id="fallback-execution"
        title={diagnosticsSection("fallback-execution").title}
        summary={fallbackHeadline(diag?.fallback ?? EMPTY_FALLBACK).summary}
        attention={fallbackHeadline(diag?.fallback ?? EMPTY_FALLBACK).attention}
        expanded={screenExpanded("fallback-execution")}
        onToggle={toggleScreen}
      >
        <View style={styles.card}>
          <Text style={styles.probeVal} selectable>
            {fallbackReportBlock(diag?.fallback ?? EMPTY_FALLBACK)}
          </Text>
        </View>
      </CollapsibleSection>

      {/* Where a turn's answer came from: the raw backend text, what the
          structured parser made of it, and what the user was finally shown —
          each stamped with the turn that produced it. The section exists
          because those three were previously unrecoverable after the fact, so
          a turn that showed a stale structured object could not be told apart
          from one that re-generated it. Rendered as the report's own text for
          the same reason as the fallback section above. */}
      <CollapsibleSection
        id="turn-trace"
        title={diagnosticsSection("turn-trace").title}
        summary={turnTraceHeadline(diag?.turnTrace ?? EMPTY_TURN_TRACE).summary}
        attention={turnTraceHeadline(diag?.turnTrace ?? EMPTY_TURN_TRACE).attention}
        expanded={screenExpanded("turn-trace")}
        onToggle={toggleScreen}
      >
        <View style={styles.card}>
          <Text style={styles.probeVal} selectable>
            {turnTraceReportBlock(diag?.turnTrace ?? EMPTY_TURN_TRACE)}
          </Text>
        </View>
      </CollapsibleSection>

      {/* There used to be a second "Last turn" card here, reading llm-engine's
          `lastCompletion`. It was removed rather than relabelled: that slot is
          one deep, written by every generation of every purpose, so the numbers
          under it were as often the background extraction's as the answer's —
          the very confusion RunPurpose exists to prevent. Its two measurements
          nobody else had, prefill wall time and KV reuse, are now fields on the
          canonical record and appear in the foreground card above. */}

      {/* Where a model-backed assistant turn's wait went. "It reloads every
          time" has three possible meanings and they need different fixes —
          these numbers say which one it is rather than leaving it to a
          stopwatch. See lib/assist/assist-trace. */}
      <CollapsibleSection
        id="assist-turn"
        title={diagnosticsSection("assist-turn").title}
        summary={assistHeadline(diag?.assist ?? null, diag?.assistTurns ?? 0).summary}
        expanded={screenExpanded("assist-turn")}
        onToggle={toggleScreen}
      >
      <View style={styles.card}>
        {diag?.assist ? (
          <>
            <Row
              label="Model resident"
              value={diag.assist.loadedAtStart ? "yes" : "no — loaded for this turn"}
            />
            <Row label="Model load" value={`${diag.assist.loadMs} ms`} />
            <Row
              label="Prefix restore"
              value={diag.assist.restoreMs > 0 ? `${diag.assist.restoreMs} ms` : "—"}
            />
            <Row label="Generate" value={`${diag.assist.generateMs} ms`} />
            <Row
              label="Prompt evaluated"
              value={
                diag.assist.promptTokens === null
                  ? "—"
                  : `${diag.assist.promptTokens} tokens`
              }
            />
            <Row
              label="Prompt cached"
              value={
                diag.assist.cachedTokens === null
                  ? "—"
                  : `${diag.assist.cachedTokens} tokens`
              }
            />
            <Row label="Total" value={`${diag.assist.totalMs} ms`} />
            <Row label="Model turns this process" value={`${diag.assistTurns}`} />
            <Text style={styles.hint}>
              &ldquo;Model resident: no&rdquo; on a repeat question means the process was
              killed between invocations, not that LODNARB unloaded anything. A
              resident model with a large &ldquo;prompt evaluated&rdquo; means the weights
              stayed but the prompt prefix changed and had to be re-evaluated.
            </Text>
          </>
        ) : (
          <Text style={styles.hint}>
            No model-backed assistant turn yet this session.
          </Text>
        )}
      </View>
      </CollapsibleSection>

      <CollapsibleSection
        id="storage"
        title={diagnosticsSection("storage").title}
        summary={diag ? storageHeadline(diag.dbBytes, diag.cache).summary : "state not gathered"}
        expanded={screenExpanded("storage")}
        onToggle={toggleScreen}
      >
      <View style={styles.card}>
        <Row label="Database" value={diag ? formatBytes(diag.dbBytes) : "—"} />
        <Row
          label="Prefix cache"
          value={
            diag
              ? diag.cache.exists
                ? formatBytes(diag.cache.sizeBytes)
                : "none"
              : "—"
          }
        />
        <Row
          label="Cache tokens"
          value={diag?.cache.tokenCount != null ? `${diag.cache.tokenCount}` : "—"}
        />
        <Row
          label="Cache primed"
          value={diag ? (diag.cache.primed ? "Yes" : "No") : "—"}
        />
        <Text style={styles.hint}>
          The prefix cache stores the stable prompt&apos;s KV state so the first
          message after a cold start is fast. It is large by nature (full KV
          state).
        </Text>
      </View>
      </CollapsibleSection>

      <TouchableOpacity
        style={[styles.btn, styles.btnPrimary]}
        onPress={refresh}
        activeOpacity={0.8}
      >
        <Text style={styles.btnPrimaryText}>Refresh</Text>
      </TouchableOpacity>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  probeBtn: {
    marginTop: spacing.md,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
    borderRadius: radii.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    alignSelf: "flex-start",
  },
  probeBtnText: { ...typography.bodySmall, color: colors.textPrimary },
  probeActions: { flexDirection: "row", gap: spacing.sm, flexWrap: "wrap" },
  sectionControls: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    flexWrap: "wrap",
    marginTop: spacing.lg,
  },
  // The buttons carry their own top margin (they are shared with the probe
  // actions), so the label is nudged down to sit on the same line.
  sectionControlsLabel: {
    ...typography.sectionTitle,
    color: colors.textMuted,
    marginTop: spacing.md,
  },
  probeEntry: {
    marginTop: spacing.md,
    paddingTop: spacing.sm,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
  },
  probeKey: {
    ...typography.caption,
    color: colors.textMuted,
    marginTop: spacing.xs,
  },
  // Monospaced and free to wrap. No numberOfLines, no ellipsis: a truncated
  // identifier is the bug this screen exists to avoid.
  probeVal: {
    fontFamily: Platform.select({ android: "monospace", default: "Menlo" }),
    fontSize: 12,
    lineHeight: 17,
    color: colors.textPrimary,
  },
  probeSource: { ...typography.caption, color: colors.textMuted },
  backendBlock: { paddingVertical: 4 },
  container: { flex: 1, backgroundColor: colors.bg },
  content: { padding: spacing.lg, paddingBottom: spacing.xxl },
  sectionTitle: {
    ...typography.sectionTitle,
    color: colors.textSecondary,
    marginTop: spacing.lg,
    marginBottom: spacing.sm,
  },
  card: {
    backgroundColor: colors.surface,
    borderRadius: radii.lg,
    padding: spacing.lg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  row: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingVertical: spacing.xs,
    gap: spacing.md,
  },
  label: { ...typography.body, color: colors.textSecondary },
  value: { ...typography.body, color: colors.textPrimary, flexShrink: 1, textAlign: "right" },
  wrappedRow: { flexDirection: "column", alignItems: "stretch" },
  wrappedValue: { textAlign: "left", minWidth: 0 },
  hint: {
    ...typography.caption,
    color: colors.textMuted,
    marginTop: spacing.sm,
  },
  btn: {
    borderRadius: radii.md,
    paddingVertical: spacing.md,
    alignItems: "center",
    marginTop: spacing.xl,
  },
  btnPrimary: { backgroundColor: colors.accent },
  btnPrimaryText: { ...typography.button, color: colors.userText },
});
