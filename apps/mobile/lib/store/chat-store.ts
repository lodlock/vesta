// Zustand store for chat state management.
// Drives the chat UI and coordinates between orchestrator, storage, and LLM.
// Persists conversations across app restarts via SQLite.

import { create } from "zustand";
import { v4 as uuid } from "uuid";
import { FINAL_VERSION_PROMPT } from "../assist/long-answer";
import { captureFault, notePhone } from "../bug-reports/capture";
import type {
  Message,
  Language,
  OrchestratorResponse,
  ToolCallResult,
} from "../orchestrator/types";
import { DEFAULT_LANGUAGE } from "../orchestrator/types";
import { processMessage, executeToolCall } from "../orchestrator/orchestrator";
import { forgetClarification } from "../orchestrator/pending-clarification";
import { useFallbackConsentStore } from "./fallback-consent-store";
import { useStallRecoveryStore } from "./stall-recovery-store";
import { runFallbackInjectCommand } from "../llm/fallback-inject-command";
import type { Grounding } from "../scheduling/grounding";
import { restSettled, wasStoppedForMemory, type RestReason } from "../low-memory/state";
import { forgetDraft, loadDraft, NEW_CHAT_DRAFT } from "../chat/drafts";
import { lastPlace, type ChatPlace } from "../chat/place";
import { keepAnswer, recoverRunningAnswers } from "../chat/running-answer";
import { countAppEnds } from "../diagnostics/app-ends";
import { forgetHistoryStart, historyToSend, startHistoryAt } from "../chat/history-start";
import { notePrompt } from "../orchestrator/writing-prompt";
import type { ThinkingChoice } from "../llm/thinking-budget";
import { scheduleBackgroundWork, stopBackgroundWork } from "../orchestrator/background-work";
import {
  saveMessage,
  getMessages,
  getConfig,
  setConfig,
  saveFirstMessage,
  getLatestConversation,
  updateConversationTitle,
  getConversationTitle,
  touchConversation,
  deleteConversation,
  updateMessageToolResult,
} from "../storage/database";
import {
  loadModel,
  isLoaded,
  loadedSession,
  getModelInfo,
  stopGeneration as llmStopGeneration,
} from "../llm/llm-engine";
import { currentFallbackSession } from "../llm/fallback-session";
import { currentEngineOwner } from "../llm/engine-owner";
import { nextTurnRoute } from "../llm/fallback-stickiness";
import {
  parseFallbackRetryPrimaryCommand,
  runFallbackRetryPrimaryCommand,
} from "../llm/fallback-retry-primary";
import { deviceFallbackRetryPrimaryPorts } from "../llm/fallback-ports";
import { getPerfSettings, perfToLlmOptions } from "../llm/perf-config";
import { warmSessionCache } from "../orchestrator/session-warmer";
import { clearPrefixSessionCache } from "../llm/session-cache";
import { missingEngineChatText } from "../models/engine-in-build";
import { persistFailureNotice, modelLoadFailureNotice } from "./notices";
import {
  DEFAULT_METADATA_VISIBILITY,
  METADATA_VISIBILITY_KEY,
  parseMetadataVisibility,
  type MetadataVisibility,
} from "../llm/generation-metadata";
import { startLodnarbService } from "../native/lodnarb-service";
import { prepareNpuBackend } from "../models/npu-ready";
import { beginModelLoad, endModelLoad } from "../llm/load-progress";
import { askAboutStop, unansweredStop } from "../llm/load-mark";
import { modeLabel } from "../compute/modes";
import { timedLoad } from "../llm/load-times";
import { needsQualcommRuntime } from "../models/npu-compat";
import { backendModelRef } from "../llm/backends/registry";
import { timePhase, markSkippedModel } from "../dev/startup-trace";
import { settleEngine } from "../bigmoe/one-entry";
import { moveSavedTargets } from "../models/saved-targets";
import { afterFirstScreen } from "../navigation/first-screen";
import * as FileSystem from "expo-file-system/legacy";
import {
  ensureLegacyMigration,
  getActiveModel,
  listInstalled,
  setModelState,
} from "../models/model-registry";
import type { InstalledModel } from "../models/types";
import { recordThinkingObservation } from "../models/thinking-observed";
import {
  cachedThreadRouting,
  threadRoutingFor,
  useThreadRoutingStore,
} from "./thread-routing-store";
import { promptEditFor } from "./prompt-store";
import { samplingFor } from "./sampling-store";
import { markWritingModeFresh, writingModeFor } from "./writing-mode-store";
import { t } from "../strings";
import {
  admitThreadChoice,
  deviceThreadTargetPorts,
  prepareConversationTurn,
  type ThreadChoiceAdmission,
} from "../llm/thread-target";
import { cancellableOwner, transitionEngineOwner } from "../llm/engine-owner";
import type { StopRequest } from "../chat/stop-acknowledgement";
import {
  threadTargetLabel,
  type ChatGptPlanThreadOverride,
  type ChatGptPlanThreadTarget,
  type ThreadRoutingOverride,
  type ThreadRoutingState,
} from "../models/thread-routing";
import { beginRemoteTurn, endRemoteTurn, stopRemoteTurn } from "../chatgpt-plan/remote-turn";
import { runPlanTurnOnDevice } from "../chatgpt-plan/service";
import { planTurnResponse } from "../chatgpt-plan/plan-response";
import { describePlanFailure, type PlanTurnFailure } from "../chatgpt-plan/plan-failure";
import * as planProfiles from "../chatgpt-plan/profiles";
import { pickerModels } from "../chatgpt-plan/models";
import type { ExecutionTarget } from "../models/fallback-execution-contract";
import {
  attachHandoffPrompt,
  cancelHandoff,
  cancelHandoffsAwaitingUser,
  confirmHandoff,
  confirmHandoffAndStopAsking,
  installHandoffDeviceObservers,
  onHeldHandoffsSettled,
  openHandoffQuestionFor,
} from "../frontier-handoff/service";
import type { HandoffResult } from "../frontier-handoff/executor";
import { startEventLog } from "../diagnostics/event-log";
import {
  chatConfirm,
  chatDispatch,
  chatTurnEnd,
  chatTurnHandled,
  chatTurnStart,
  newChatActionId,
  newChatTurnId,
  type ChatIds,
  type ChatRouting,
} from "./chat-events";

// A destructive tool call parsed but not yet executed — awaiting the user's
// explicit confirmation. Held in memory only: a restart never auto-executes it.
interface PendingConfirmation {
  messageId: string;
  tool: string;
  parameters: Record<string, unknown>;
  // Where the proposed values came from, carried across the confirmation.
  //
  // Without it the dispatch reached `dispatchToolCall` with no provenance and the
  // guards there — the temporal one and `lib/guards/admission.ts` — had nothing
  // to check the call against, so every CONFIRM-GATED tool (alarm, event,
  // reminder, call, SMS: the destructive ones) was dispatched unscreened. A
  // confirmation is the user agreeing to what they were shown; it is not evidence
  // about where the values came from. The assist surface has always passed this.
  grounding?: Grounding;
  /**
   * The diagnostic event log's correlation for this proposal (#125): the turn that proposed it
   * and its action id. Absent on a proposal transferred from the assistant, which gets its own.
   */
  diag?: ChatIds & { actionId: string };
}

// An explicit provider handoff ("Ask ChatGPT …") waiting for the user's yes/no.
// Only a POINTER: the request itself, its owner and its freshness live in the
// handoff service, which decides everything on confirm. Kept apart from
// `PendingConfirmation` because this is not a tool call and never reaches the
// dispatcher.
interface PendingHandoffPrompt {
  pendingId: string;
  messageId: string;
  conversationId: string;
}

export interface SendOptions {
  /** From this message on the model gets the chat without what came before. */
  withoutOlder?: boolean;
  /** For this answer only, over the settings of the chat. */
  thinking?: ThinkingChoice;
}

interface ChatState {
  messages: Message[];
  conversationId: string;
  conversationTitle: string | null;
  language: Language;
  isGenerating: boolean;
  /**
   * WHICH conversation the in-flight chat turn belongs to, or null when none is.
   *
   * `isGenerating` is process-wide and must stay so: it is what refuses a
   * second send and what draws the Stop button, and a turn is still in flight
   * whichever thread is on screen. What it cannot say is whose turn it is —
   * and the thread UI drew the "assistant is responding" placeholder from it
   * alone, so leaving a conversation mid-turn showed every OTHER conversation
   * an assistant response in progress that it did not have. Observed while a
   * fallback turn was stranded, which is simply the case that held the flag
   * long enough to notice.
   *
   * Set beside `isGenerating` and cleared with it, so the two cannot disagree.
   * Deliberately NOT the engine owner's conversation id: the engine may be
   * held by the assist surface or by a background extraction, and neither of
   * those is a chat turn with a bubble to draw.
   */
  generatingConversationId: string | null;
  /**
   * The chat Stop the engine ACCEPTED for the turn in flight, stamped with
   * that turn — or null. Set by the FIRST accepted press, so the UI can
   * acknowledge it at once (and stop inviting more presses) while the turn
   * finishes what cannot be interrupted, a model load above all. Never set for
   * a press the engine's authority refused, so it never claims a Stop that
   * did nothing. Cleared when the next message is sent; shown only while this
   * conversation's turn is responding. See lib/chat/stop-acknowledgement.ts.
   */
  stopRequested: StopRequest | null;
  streamingText: string;
  /** Where the user was in the chat when the app ended. Taken by the chat screen once. */
  restoredPlace: ChatPlace | null;
  modelLoaded: boolean;
  /**
   * A selected model is being loaded right now, or it is not known yet whether there is one
   * (#131, #152): neither "loaded" nor "no model".
   */
  modelLoading: boolean;
  /** Why the selected model can never load in this app: its engine is not part of it. */
  modelBlocked: string | null;
  /** Models are installed, but none is selected (an explicit Unload clears the selection). */
  modelNotSelected: boolean;
  /** Why the selected model failed to load (shown on the chat banner). */
  modelLoadError: string | null;
  /** LODNARB unloaded the selected model to free memory. Null once a model is loaded. */
  modelResting: RestReason | null;
  modelPath: string | null;
  /**
   * How much per-message generation metadata the chat shows.
   *
   * Lives in the store rather than being read by the bubble so that changing
   * it in Settings takes effect on an open chat immediately, and so a FlatList
   * of a hundred bubbles does one config read instead of a hundred. Purely
   * presentational: it decides nothing about what is captured or persisted, so
   * turning it off and back on shows the same history it always would.
   */
  metadataVisibility: MetadataVisibility;
  error: string | null;
  // Non-fatal warning (a save failed, a model didn't load). The turn succeeded
  // but something degraded — shown in a dismissible amber banner, not the red
  // `error` one. See ./notices and NoticeBanner.
  notice: string | null;
  pendingConfirmation: PendingConfirmation | null;
  /**
   * The message whose confirmed action is being dispatched right now: its card reads "sending",
   * neither the question it asked nor an outcome nobody has seen yet (BUGS #123).
   */
  dispatchingMessageId: string | null;
  pendingHandoff: PendingHandoffPrompt | null;

  // Actions
  init: (opts?: { loadModel?: boolean }) => Promise<void>;
  ensureModelLoaded: () => Promise<void>;
  /**
   * The chat composer's submit handler: text a person typed, this session.
   * The only entry point that recognizes a slash command — see its definition.
   */
  submitUserInput: (text: string, opts?: SendOptions) => Promise<void>;
  /**
   * Send `text` as a message. Recognizes NO commands: any caller that forwards
   * stored, replayed or model-produced text uses this, and such text can never
   * arm a test seam.
   */
  sendMessage: (text: string, opts?: SendOptions) => Promise<void>;
  stopGenerating: () => void;
  /**
   * Answer the pending action card. `reason` is for the diagnostic event log only: a card
   * declined because the user sent a new message instead is recorded as such.
   */
  resolveConfirmation: (confirmed: boolean, reason?: "user" | "new_message") => Promise<void>;
  /**
   * The user's answer on the explicit provider handoff awaiting it here. `"always"` confirms and
   * also turns this provider transport's "Ask before handoff" policy Off — the same catalog
   * setting the Frontier providers screen edits.
   */
  resolveHandoffConfirmation: (answer: boolean | "always") => Promise<void>;
  loadConversation: (id: string, title: string | null) => Promise<void>;
  clearConversation: () => void;
  deleteAndSwitch: (id: string) => Promise<void>;
  setLanguage: (lang: Language) => Promise<void>;
  setMetadataVisibility: (v: MetadataVisibility) => Promise<void>;
  updateModelStatus: () => void;
  dismissNotice: () => void;
  /** A one-line notice over the chat (assistant Open chat explains what it carried over). */
  showNotice: (text: string) => void;
  /**
   * An assistant proposal carried into `conversationId` by Open chat (owner decision D-A2):
   * the card's own confirmation was invalidated, so the action waits here for a FRESH
   * confirmation. Armed only while that conversation is the one on screen; nothing runs here.
   */
  armTransferredProposal: (
    conversationId: string,
    proposal: { messageId: string; tool: string; parameters: Record<string, unknown>; grounding: Grounding },
  ) => boolean;
  /**
   * Make `target` THIS conversation's model, going forward.
   *
   * The thread routing override: durable on the conversation row, applied to
   * every later turn in this conversation, and nothing else. It does not
   * change the global selection, the fallback profile or what is loaded now —
   * the next turn loads it if it is not resident.
   *
   * A target already known to be unusable — it no longer resolves exactly, or
   * its payload is missing — is REFUSED here and nothing is saved; the answer
   * says why, so the picker can show it.
   */
  setThreadModel: (target: ExecutionTarget) => Promise<ThreadChoiceAdmission>;
  /** Return THIS conversation to default routing (global primary + profile). */
  clearThreadModel: () => Promise<void>;
  /**
   * Make a ChatGPT-plan model THIS conversation's model: a remote thread target naming the
   * exact profile and slug. Refused (nothing saved) when that profile cannot use its plan now or
   * its account no longer lists the slug. Touches no global selection, no other conversation,
   * and not the profile's own selected model.
   */
  setThreadPlanModel: (target: ChatGptPlanThreadTarget) => Promise<{ ok: true } | { ok: false; reason: string }>;
  /**
   * Re-run the ChatGPT-plan turn a failure bubble answers for, in its own conversation, without
   * adding the user message again. `clearUsageLimit` is the user's explicit "Try again" after a
   * usage limit: it lifts the recorded pause first. Never automatic.
   */
  retryPlanTurn: (failureMessageId: string, opts?: { clearUsageLimit?: boolean }) => Promise<void>;
  /** Answer the same message again, this time without thinking: the first try left no answer. */
  answerWithoutThinking: (messageId: string) => Promise<void>;
  /** Answers the same message again, with this much thinking. */
  answerAgain: (messageId: string, thinking?: ThinkingChoice) => Promise<void>;
  /** Ends an answer still being written, and asks for the finished text alone, without thinking. */
  writeFinalVersion: () => Promise<void>;
}

/** The one model load in flight, shared by everyone who asks for the model (#131). */
let modelLoad: Promise<void> | null = null;

/** Non-null while `ensureModelLoaded()` is actively loading (even before `modelLoading` flips true). */
export function modelLoadInFlight(): Promise<void> | null {
  return modelLoad;
}

async function savedTitle(id: string): Promise<string | null> {
  try {
    return await getConversationTitle(id);
  } catch {
    return null;
  }
}

export const useChatStore = create<ChatState>((set, get) => {
  // Which conversation selection is the newest. A load that finishes after a later selection
  // is dropped (loadConversation, clearConversation, deleteAndSwitch).
  let selection = 0;

  // A persistence write failed. Log it (for `adb logcat`) AND surface it, so a
  // save failure is never silent — the in-memory turn is fine, but the SQLite
  // copy isn't, and the user deserves to know it may not survive a restart.
  const notePersistFailure = (scope: string, err: unknown) => {
    console.error(`Failed to persist ${scope}:`, err);
    set({ notice: persistFailureNotice(get().language) });
  };

  // LODNARB's own sentence about a handoff, filed in the conversation the request
  // came from — shown only if that conversation is still on screen, persisted
  // either way (the same rule as an answer that returns after navigation). If
  // it still asks the user something and they are here, the card goes with it.
  const postHandoffResult = async (conversationId: string, r: HandoffResult) => {
    const msg: Message = {
      id: uuid(),
      conversationId,
      role: "assistant",
      content: r.message,
      createdAt: Date.now(),
    };
    const live = get().conversationId === conversationId;
    if (live) set((s) => ({ messages: [...s.messages, msg] }));
    if (r.awaitingConfirmation && r.pendingId) {
      if (live) {
        attachHandoffPrompt(r.pendingId, msg.id);
        set({ pendingHandoff: { pendingId: r.pendingId, messageId: msg.id, conversationId } });
      } else {
        cancelHandoff(r.pendingId, { surface: "chat", conversationId }, get().language);
      }
    }
    try {
      await saveMessage(msg);
      await touchConversation(conversationId);
    } catch (err) {
      notePersistFailure("handoff message", err);
    }
  };

  // Requests held until the device is usable (keyguard gone, LODNARB in front)
  // settle later, on an unlock hint or the next foreground — possibly while
  // another conversation is on screen.
  onHeldHandoffsSettled((results) => {
    for (const r of results) {
      if (r.origin?.surface === "chat" && r.origin.conversationId) {
        void postHandoffResult(r.origin.conversationId, r);
      }
    }
  });

  // Leaving a conversation abandons its open handoff question, so it can never
  // be answered from another one.
  const abandonHandoffPrompt = () => {
    cancelHandoffsAwaitingUser({ surface: "chat", conversationId: get().conversationId });
  };

  // Leaving a conversation drops its unanswered action card (nothing is dispatched). Recorded in
  // the diagnostic event log so the proposal has an ending (#125); the card itself is cleared by
  // the caller's own state update.
  const noteDroppedConfirmation = () => {
    const p = get().pendingConfirmation;
    if (p?.diag) chatConfirm(p.diag, p.diag.actionId, "invalidated", p.tool, { reason: "navigation" });
  };

  // The half of a turn after the user message exists: run it, then file its answer.
  //
  // Shared by `sendMessage` and `retryPlanTurn`, so a retried ChatGPT-plan turn goes through
  // exactly the same pipeline (deterministic layers, routing, persistence) as the original —
  // only without adding its user message a second time.
  const anyModelReady = async (): Promise<boolean> => {
    try {
      return (await listInstalled()).some((m) => m.state === "ready");
    } catch {
      return false;
    }
  };

  const musicStopUnconfirmedMessage = (): string | null => {
    try {
      const musicStore = require("../music/store") as typeof import("../music/store");
      return musicStore.useMusicAddonStore.getState().stopUnconfirmed
        ? t("music.status.stopUnconfirmed")
        : null;
    } catch {
      return null;
    }
  };

  /** The load behind `ensureModelLoaded`, which is its only caller. */
  const loadSelectedModel = async (): Promise<void> => {
    // Never load a chat model while a system owner (e.g. phone test or music generation) holds the engine.
    const stopMsg = musicStopUnconfirmedMessage();
    if (stopMsg) {
      set({ modelLoadError: stopMsg });
      return;
    }
    if (currentEngineOwner()?.surface === "system") return;
    let active: InstalledModel | null = null;
    try {
      await restSettled();
      if (currentEngineOwner()?.surface === "system") return;
      await ensureLegacyMigration();
      active = await getActiveModel();
      // For the banner only: "none selected" is not "none installed" (#177). Unread counts as none installed.
      set({ modelNotSelected: active === null && (await anyModelReady()) });
      if (active && !isLoaded()) {
        const musicStore = require("../music/store") as typeof import("../music/store");
        await musicStore.runMusicRecoveryBeforeChatLoad({
          wantedModelId: active.id,
          isAlreadyLoaded: () => isLoaded(),
        });
      } else if (isLoaded()) {
        const musicStore = require("../music/store") as typeof import("../music/store");
        await musicStore.runMusicRecoveryBeforeChatLoad({
          wantedModelId: null,
          isAlreadyLoaded: () => true,
        });
      }
      const blocked = active ? missingEngineChatText(active) : null;
      set({ modelBlocked: blocked });
      // The engine answers "what is loaded" and the registry answers "what is
      // selected"; the claim answers "and is there a reason they differ". All
      // three are read here, together, and the decision is taken once.
      const route = nextTurnRoute({
        selected: active ? { modelId: active.id, displayName: active.displayName } : null,
        // `isLoaded()` for residency and `loadedSession()` for identity, both,
        // and never one derived from the other — see `SessionRouteInput`. With
        // `resident` false and a row selected the basis is `nothing-loaded`,
        // which is byte-for-byte the condition this call site used to test.
        resident: isLoaded(),
        live: loadedSession(),
        claim: currentFallbackSession(),
      });
      if (route.attention) {
        // The two bases that are defects rather than states. Reported and not
        // corrected: tearing down a live session and spending a cold load on
        // this path's own initiative — it is also called from a screen focus
        // effect — is not something to do without being asked.
        // `/fallback-retry-primary` is the gesture that does it.
        console.warn(`[chat-store] session routing: ${route.sentence}`);
      }
      // The conversation on screen may have its OWN model. When nothing is
      // resident, that is what to load — never the global selection under the
      // thread's name, and never a guess when its choice cannot be honoured.
      // Only from the cache: this is also a focus effect, and an unread
      // conversation is read before its first turn anyway. A live session is
      // never replaced here; the next TURN does that, under its engine claim.
      await moveSavedTargets();
      const routing = cachedThreadRouting(get().conversationId);
      const stop = isLoaded() ? null : await unansweredStop();
      if (stop) {
        // The last load took LODNARB or the phone down. Nothing is loaded until the user has answered.
        set({ notice: t("load.stopped.notice", { model: stop.modelName, mode: modeLabel(stop.mode) }) });
        void askAboutStop(stop);
      } else if (routing?.kind === "chatgpt_plan") {
        // A remote ChatGPT-plan thread: its turns never use the local engine, so opening it
        // loads nothing. A local conversation loads its model on its own next turn.
      } else if (routing && routing.kind !== "default" && !isLoaded()) {
        if (currentEngineOwner()?.surface === "system") return;
        set({ modelLoading: true });
        beginModelLoad();
        const outcome = await prepareConversationTurn(
          { conversationId: get().conversationId, routing },
          deviceThreadTargetPorts(),
        );
        if (!outcome.ok) {
          console.warn(`[chat-store] thread routing: ${outcome.route.sentence}`);
          set({ notice: outcome.error });
        } else if (outcome.primaryUnavailable) {
          // Nothing is loaded here; the next TURN walks the configured
          // fallbacks under its own engine claim.
          console.warn(`[chat-store] thread routing: ${outcome.primaryUnavailable.error}`);
        }
      } else if (active && blocked) {
        // Not a failure of the model: nothing is tried, and its row stays as it is.
      } else if (active && route.load) {
        // Before the load, not after, and awaited. The NPU backend refuses on
        // every unknown — no chipset, no probe — so a cold start straight into
        // the assistant would otherwise reach this line with neither and turn
        // a working NPU model into "this device doesn't report its chipset".
        // A no-op in a default build; cached for the process in an NPU one.
        //
        // Asked of the row's RUNTIME, not its artifact. A GenieX llama.cpp
        // model is a GGUF, so the artifact test skipped the probe for exactly
        // the model that most needed it — see needsQualcommRuntime.
        if (needsQualcommRuntime(active)) await prepareNpuBackend();
        // A model without a choice of its own may belong on the NPU engine. Nothing is asked here.
        active = (await settleEngine(active, false)) ?? active;
        // An NPU bundle is a directory the GenieX model manager owns and
        // resolves by name; `file_path` points inside it, so a plain
        // file-exists check is the wrong question — the backend's own load
        // does the right one, and a missing bundle surfaces as a load failure
        // rather than as a silently errored row.
        const isBundle = active.artifact !== "gguf";
        const fileInfo = isBundle
          ? { exists: true }
          : await FileSystem.getInfoAsync(active.filePath);
        if (fileInfo.exists) {
          // Re-check directly before the native load: a system owner (e.g. music) may have taken over during awaits.
          const lateStopMsg = musicStopUnconfirmedMessage();
          if (lateStopMsg) {
            set({ modelLoadError: lateStopMsg });
            return;
          }
          if (currentEngineOwner()?.surface === "system") return;
          set({ modelLoading: true, modelLoadError: null });
          beginModelLoad();
          const perf = perfToLlmOptions(await getPerfSettings());
          const chosen = active;
          await timedLoad(chosen, null, () => loadModel(chosen.filePath, {
            ...perf,
            contextSize: chosen.contextSize,
            gpuLayers: 0,
            chatTemplate: chosen.chatTemplate ?? undefined,
            // Routes an NPU row to the Qualcomm backend. Absent for a GGUF,
            // which is what keeps every other caller on llama.cpp.
            backendModel: backendModelRef({
              ...chosen,
              // Carried so a run record can name the installed model, not just
              // whatever it was called at generation time.
              id: chosen.id,
              filePath: chosen.filePath,
              artifact: chosen.artifact,
              // The row's own runtime. Without it a restored GenieX model is
              // indistinguishable from a portable GGUF and lands on the CPU.
              backend: chosen.backend,
              contextSize: chosen.contextSize,
              displayName: chosen.displayName,
              chatTemplate: chosen.chatTemplate,
              targetSoc: chosen.targetSoc,
              runtimeVersion: chosen.runtimeVersion,
              quant: chosen.quant,
              tokenizerPath: chosen.tokenizerPath,
              runtimeModelName: chosen.runtimeModelName,
              sharedArtifactOf: chosen.sharedArtifactOf ?? null,
              // Carried for the same reason as `backend`: a restored row that
              // recorded an import-time chipset override must still load.
              chipsetOverride: chosen.chipsetOverride,
            }),
          }));
          // Cold-start prefix cache: restore the stable prefix's KV state from
          // disk BEFORE any completion, so the first turn skips the ~30s cold
          // prefill. Awaited to guarantee the ordering; failures start cold.
          await warmSessionCache();
        } else {
          await setModelState(active.id, "error");
          set({ modelLoadError: modelLoadFailureNotice(get().language, active.displayName) });
        }
      }
    } catch (err) {
      console.warn("[chat-store] model auto-load failed:", err);
      // A model IS selected but didn't load (transient low-memory boot, a bad
      // session cache, etc). Say so — otherwise the chat shows the "no model —
      // tap to download" banner and misrepresents a model that's actually there.
      if (active) {
        const notice = modelLoadFailureNotice(get().language, active.displayName);
        const detail = err instanceof Error ? err.message : String(err);
        set({ notice, modelLoadError: detail ? `${notice} (${detail})` : notice });
      }
    }

    const info = getModelInfo();
    set({
      modelLoaded: info.loaded,
      modelPath: info.path ?? null,
      ...(info.loaded ? { modelResting: null, modelLoadError: null } : {}),
    });

    // A queue left over from a previous run means the process died between a
    // turn being recorded and its extraction being processed — the case the
    // durable queue exists for. Now is the safe moment: a model is loaded, no
    // conversation has claimed the session yet, and the pass will be followed
    // by a reset. Not awaited: the chat must open at once, and the first user
    // turn resets the session anyway when it claims it.
    if (info.loaded) scheduleBackgroundWork();
  };

  const completeTurn = async ({
    conversationId,
    language,
    text,
    userMsg,
    history: currentMsgs,
    stillLive,
    retry = false,
    thinking,
  }: {
    conversationId: string;
    language: Language;
    text: string;
    userMsg: Message;
    history: Message[];
    stillLive: () => boolean;
    retry?: boolean;
    /** For this answer only, over the settings of the chat. */
    thinking?: ThinkingChoice;
  }): Promise<void> => {
    // The diagnostic event log's record of this turn (#125). Emitting is synchronous, writes
    // later in a batch, and is a no-op with logging off; nothing below depends on it.
    const diag: ChatIds = { conversationId, turnId: newChatTurnId() };
    const turnStartedAt = Date.now();
    // History = the conversation BEFORE this turn (currentMsgs was captured
    // before userMsg was appended). processMessage appends the current text
    // itself — passing post-append state here sent the user's message to the
    // model TWICE (once from history, once appended).
    //
    // Wrapped, and the catch is the whole point rather than a precaution.
    // `runTurn` has its own catch, but it opens AFTER the deterministic layers,
    // the router lane and the prompt build — so a throw from any of those (the
    // scheduling parser, world time, `buildStablePrefix`, `annotateUserMessage`)
    // escapes `processMessage` untouched. Nothing below caught it: the promise
    // rejected, `isGenerating` was never cleared, and `sendMessage`'s own
    // `if (get().isGenerating) return` then refused every later message for the
    // life of the process. A soft-locked composer is a worse report of the same
    // failure than the banner the `error` case already draws, so a throw lands
    // there instead.
    //
    // The conversation's routing is read first: a ChatGPT-plan thread hands the orchestrator a
    // remote runner, which it calls after the deterministic layers and before anything local.
    let routing: ThreadRoutingState | null = null;
    try {
      routing = await threadRoutingFor(conversationId);
    } catch {
      // `prepareEngine` reads it again and refuses on an unreadable value; nothing remote
      // is attempted on a routing LODNARB could not read.
      routing = null;
    }
    const planTarget = routing?.kind === "chatgpt_plan" ? routing.override.target : null;
    const routingKind: ChatRouting =
      routing?.kind === "default"
        ? "global"
        : routing?.kind === "override"
          ? "thread_override"
          : routing?.kind === "chatgpt_plan"
            ? "chatgpt_plan"
            : "unknown";
    chatTurnStart(diag, { text, lang: language, routing: routingKind, retry });
    let response: OrchestratorResponse;
    // The finished message takes this id, so that an end between the two writes leaves one, not both.
    const answerId = uuid();
    let turnId: string | null = null;
    const running = keepAnswer(answerId, conversationId, (err) => notePersistFailure("running answer", err));
    try {
      // Unreadable is not "off": a line of a story must not reach the action layers by accident.
      const writing = await writingModeFor(conversationId).catch(() => {
        throw new Error(t("writing.notRead"));
      });
      // Never silently: without the values the answer is written with the defaults, and says so.
      const sampling = await samplingFor(conversationId, writing).catch(() => {
        // A lost message is the more important notice.
        set((s) => (s.notice ? {} : { notice: t("sampling.notRead") }));
        return undefined;
      });
      const prompt = await promptEditFor(conversationId, writing ? writing.kind ?? "mixed" : "assistant").catch(() => {
        set((s) => (s.notice ? {} : { notice: t("prompts.notRead") }));
        return null;
      });
      response = await processMessage(
        text,
        await historyToSend(conversationId, currentMsgs, userMsg.id),
        language,
        (token) => {
          running.add(token);
          set((s) => ({ streamingText: s.streamingText + token }));
        },
        // Read tools generate twice; clear the tool-call JSON so only the
        // grounded answer streams.
        () => {
          running.reset();
          set({ streamingText: "" });
        },
        // The persisted timestamp: history replays of this turn render their
        // time context from createdAt, so the live turn must render from the
        // same instant to keep the KV prefix byte-identical.
        new Date(userMsg.createdAt),
        // Who this turn belongs to. The conversation id is what lets a stateful
        // backend know whether its KV cache may be continued or must be reset;
        // the message id is the provenance a queued memory extraction is filed
        // under, so a batched pass can still attribute a fact to its own turn.
        {
          conversationId,
          messageId: userMsg.id,
          writing,
          prompt,
          sampling: thinking === undefined ? sampling : { ...sampling, thinking },
          // The conversation's requested model, made resident under the turn's
          // own engine claim: its thread override if it has one, otherwise the
          // global primary — replacing a session another conversation's
          // routing left behind. See lib/llm/thread-target.ts.
          prepareEngine: async (owner) => {
            running.begin();
            turnId = owner.turnId;
            await restSettled();
            // A load already under way (boot) is waited for, never raced: what is resident is
            // only known once it has settled. It reports its own failure.
            if (modelLoad) {
              transitionEngineOwner(owner, "loading");
              await modelLoad.catch(() => {});
            }
            const turnStopMsg = musicStopUnconfirmedMessage();
            if (turnStopMsg) {
              return { ok: false, error: turnStopMsg };
            }
            // Check/run any pending music recovery BEFORE prepareConversationTurn so a message sent
            // after `no_room` restores with `--state-keep` under THIS turn's own claim.
            const turnRouting = routing ?? (await threadRoutingFor(conversationId));
            const wantedModelId =
              turnRouting.kind === "override"
                ? turnRouting.override.target.selection.model.id
                : turnRouting.kind === "default"
                  ? (await getActiveModel())?.id ?? null
                  : null;
            if (turnRouting.kind === "override" || turnRouting.kind === "default") {
              const musicStore = require("../music/store") as typeof import("../music/store");
              await musicStore.runMusicRecoveryBeforeChatLoad({
                wantedModelId,
                claim: owner,
                isAlreadyLoaded: () => isLoaded(),
              });
            }
            const outcome = await prepareConversationTurn(
              {
                conversationId,
                routing: turnRouting,
                onLoading: () => transitionEngineOwner(owner, "loading"),
              },
              deviceThreadTargetPorts(),
            );
            transitionEngineOwner(owner, "generating");
            if (outcome.route.attention) {
              console.warn(`[chat-store] session routing: ${outcome.route.sentence}`);
            }
            if (outcome.ok && outcome.loaded) get().updateModelStatus();
            return outcome.ok
              ? {
                  ok: true,
                  requestedBy: outcome.requestedBy,
                  threadTargetLabel: outcome.threadTarget
                    ? threadTargetLabel(outcome.threadTarget)
                    : null,
                  ...(outcome.primaryUnavailable
                    ? { primaryUnavailable: outcome.primaryUnavailable }
                    : {}),
                }
              : { ok: false, error: outcome.error };
          },
          ...(planTarget
            ? { remotePlan: remotePlanRunner(conversationId, userMsg.id, planTarget, language) }
            : {}),
        },
      );
    } catch (err) {
      // No `failure` bubble: that record is built by the orchestrator from the
      // executor's own run, and a throw that escaped `runTurn` never reached
      // one. There is nothing to attribute, so nothing is attributed — the
      // banner carries the error and the turn stops being in flight.
      console.error("[chat-store] the turn threw outside the orchestrator:", err);
      void running.end(true);
      chatTurnEnd(diag, { responseType: "threw", stale: !stillLive() }, Date.now() - turnStartedAt);
      set({
        isGenerating: false,
        generatingConversationId: null,
        streamingText: "",
        error: err instanceof Error ? err.message : String(err),
      });
      void captureFault({
        kind: "error", code: err instanceof Error ? err.name : null, conversationId,
        message: err instanceof Error ? err.message : String(err), stack: err instanceof Error ? err.stack : null,
      });
      return;
    }

    // What handled the turn (deterministic layer, router, model, action), from its own records.
    const turnActionId = chatTurnHandled(diag, response);
    chatTurnEnd(
      diag,
      {
        responseType: response.type,
        visible: response.type === "error" ? null : (response.producer?.visible ?? null),
        failureClass: response.type === "error" ? (response.failure?.failureClass ?? null) : null,
        stale: !stillLive(),
      },
      Date.now() - turnStartedAt,
    );

    // So that a report about this answer, made later, can say how the phone was.
    if (response.type !== "error" && response.generation && !response.generation.remote) void notePhone();

    // Create assistant message based on response type
    let assistantMsg: Message;

    switch (response.type) {
      case "tool_call":
        assistantMsg = {
          id: answerId,
          conversationId,
          role: "assistant",
          content: response.message,
          toolCall: JSON.stringify({
            tool: response.tool,
            parameters: response.parameters,
          }),
          toolResult: JSON.stringify(response.result),
          // The record the generation that produced this reply filed, carried
          // by value from the orchestrator. Absent on a deterministic turn,
          // which ran no model and has nothing to report.
          generation: response.generation,
          // What handled the turn — deterministic, router or model — and wrote this receipt.
          // Present when no model ran, which is exactly when `generation` is absent.
          producer: response.producer,
          // The reasoning the user watched stream, kept with the completed
          // turn. `content` here is the tool's own confirmation, so without
          // this the Thinking block vanished the moment the tool finished —
          // physically observed on a `general_chat` turn. A sibling of
          // `content`, so it cannot reach the model; see Message.reasoning.
          reasoning: response.reasoning,
          createdAt: Date.now(),
        };
        break;

      case "pending_tool_call": {
        // Destructive action proposed — show it with Confirm/Cancel and DO NOT
        // execute until the user approves (toolResult left undefined = pending).
        const pendingMsg: Message = {
          id: answerId,
          conversationId,
          role: "assistant",
          // The question the card asks (BUGS #123). It stays the stored text; the bubble shows
          // what became of it from the stored result, using the wording kept beside the call.
          content: response.message,
          toolCall: JSON.stringify({
            tool: response.tool,
            parameters: response.parameters,
            // Kept with the call so a later render needs no clock ("today" stays the day it
            // was asked). The history replay reads only `tool`, so prompts are unchanged.
            ...(response.wording ? { wording: response.wording } : {}),
          }),
          generation: response.generation,
          producer: response.producer,
          reasoning: response.reasoning,
          createdAt: Date.now(),
        };
        set((s) => ({
          messages: stillLive() ? [...s.messages, pendingMsg] : s.messages,
          isGenerating: false,
          generatingConversationId: null,
          streamingText: "",
          pendingConfirmation: {
            messageId: pendingMsg.id,
            tool: response.tool,
            parameters: response.parameters,
            // `model` even for a call the deterministic parser built. This store
            // calls `processMessage`, which merges both routes and returns one
            // `pending_tool_call`, so it cannot tell them apart — and `model` is
            // the STRICTER of the two labels: `parser` provenance passes the
            // temporal guard by construction, `model` has to find the time in the
            // utterance. Over-stating it can therefore only refuse more, never
            // less, which is the direction to be wrong in. (The assist surface
            // calls the deterministic layer separately and does pass
            // `parserGrounding`.)
            grounding: { source: "model", utterance: text, lang: language },
            ...(turnActionId ? { diag: { ...diag, actionId: turnActionId } } : {}),
          },
        }));
        // A confirm card for a chat the user has left is a card they cannot
        // see, attached to a message that is not on screen. The proposal is
        // dropped with the bubble rather than left armed: both `loadConversation`
        // and `clearConversation` already clear `pendingConfirmation`, so this
        // only stops the returning turn from putting one back.
        if (!stillLive()) {
          set({ pendingConfirmation: null });
          if (turnActionId) {
            chatConfirm(diag, turnActionId, "invalidated", response.tool, { reason: "conversation_left" });
          }
        }
        try {
          await saveMessage(pendingMsg);
          await running.end(true);
          await touchConversation(conversationId);
        } catch (err) {
          void running.end(true);
          notePersistFailure("pending message", err);
        }
        return;
      }

      case "text":
        // A ChatGPT-plan turn whose stream opened but produced no text before it failed, was
        // stopped or was interrupted: a failure bubble (in memory, never replayed), carrying
        // the stream's metadata so the debug line still says what happened.
        if (response.planFailure && !response.content.trim()) {
          void running.end(true);
          showPlanFailure(conversationId, response.planFailure, response.generation, language, stillLive);
          return;
        }
        assistantMsg = {
          id: answerId,
          conversationId,
          role: "assistant",
          content: response.content,
          generation: response.generation,
          producer: response.producer,
          // Present only when `content` is NOT the model's own prose — a
          // guard's refusal, a loop-protection message, the "cut off" notice.
          // A prose turn's reasoning markup is already inside `content`.
          reasoning: response.reasoning,
          // A partial plan answer: the text is kept (and persisted, with its terminal state in
          // `generation.remote`); this in-memory record adds the recovery action.
          ...(response.planFailure ? { planFailure: response.planFailure } : {}),
          ...(wasStoppedForMemory(turnId) ? { unfinished: "stopped_for_memory" } : {}),
          createdAt: Date.now(),
        };
        // An explicit provider handoff asking for the user's yes/no. Armed
        // only in the conversation it belongs to; a turn that returns after
        // the user left cancels it rather than leaving a request armed under
        // a card nobody can see.
        if (response.handoff?.awaitingConfirmation && response.handoff.pendingId) {
          const pendingId = response.handoff.pendingId;
          if (stillLive()) {
            attachHandoffPrompt(pendingId, assistantMsg.id);
            set({ pendingHandoff: { pendingId, messageId: assistantMsg.id, conversationId } });
          } else {
            cancelHandoff(pendingId, { surface: "chat", conversationId }, language);
          }
        }
        break;

      case "error": {
        // The banner stays — it is the fastest read, and it is where a failure
        // with no structured record still lands. What is new is that the TURN
        // now visibly completes: a terminal pre-answer failure used to leave the
        // thread showing the user's message with nothing under it, which reads
        // as a generation still in flight or one silently dropped.
        //
        // The bubble is LODNARB's own deterministic record, not model output: no
        // `content`, no `generation`, and its prose is rendered from
        // `response.failure` at display time in the user's language. It is held
        // in memory only (saveMessage has no column for it), and the
        // orchestrator's history replay skips it — so the next ordinary turn
        // builds exactly the prompt it would have built without it, and the
        // post-failure recovery observed on device is unchanged.
        void running.end(true);
        if (response.planFailure) {
          showPlanFailure(conversationId, response.planFailure, undefined, language, stillLive);
          return;
        }
        // The orchestrator's fixed words for "nothing to generate with", in words that say what to do.
        const shown = response.error === "No model loaded" ? t("chat.model.noAnswer") : response.error;
        set({
          isGenerating: false,
          generatingConversationId: null,
          streamingText: "",
          error: shown,
        });
        if (response.failure) {
          const failureMsg: Message = {
            id: uuid(),
            conversationId,
            role: "assistant",
            content: "",
            failure: response.failure,
            createdAt: Date.now(),
          };
          if (stillLive()) set((s) => ({ messages: [...s.messages, failureMsg] }));
          const { failureClass, terminal, reason, detail } = response.failure;
          // The user's own stop is no fault.
          if (failureClass !== "user-cancelled" && terminal !== "cancelled") {
            void captureFault({
              kind: "failedAnswer", code: failureClass ?? terminal, conversationId, messageId: failureMsg.id,
              message: [reason, detail].filter(Boolean).join("\n"), shown,
            });
          }
        }
        return;
      }
    }

    set((s) => ({
      messages: stillLive() ? [...s.messages, assistantMsg] : s.messages,
      isGenerating: false,
      generatingConversationId: null,
      streamingText: "",
    }));

    try {
      await saveMessage(assistantMsg);
      await running.end(true);
      await touchConversation(conversationId);
    } catch (err) {
      await running.end(false);
      notePersistFailure("assistant message", err);
    }

    // Did this model just produce a distinct reasoning block? Recorded here
    // rather than in the orchestrator because this is where the turn's raw
    // text and its generation metadata are both in hand, and because it is a
    // diagnostics side effect that must not sit in the request pipeline.
    //
    // Fire-and-forget and positive-only. A turn WITHOUT a thinking block is
    // never recorded as anything: the assist surface asks for no thinking at
    // all, a model may simply not have reasoned, and a runtime may drop the
    // closing tag -- none of which is evidence of a non-thinking model. See
    // lib/models/thinking-observed.ts for the five cases it refuses.
    // Not for a remote answer: thinking evidence is about a LOCAL artifact.
    if (!assistantMsg.generation?.remote) {
      void recordThinkingObservation(assistantMsg.content, assistantMsg.generation);
    }
  };

  // A ChatGPT-plan turn that ended without text: LODNARB's own failure bubble with its recovery
  // action. In memory only (like `Message.failure`), skipped by every history replay. The banner
  // carries the same sentence, except for the user's own Stop, which needs no alarm.
  const showPlanFailure = (
    conversationId: string,
    failure: PlanTurnFailure,
    generation: Message["generation"],
    language: Language,
    stillLive: () => boolean,
  ) => {
    set({
      isGenerating: false,
      generatingConversationId: null,
      streamingText: "",
      ...(failure.kind === "stopped" ? {} : { error: describePlanFailure(failure, language) }),
    });
    const failureMsg: Message = {
      id: uuid(),
      conversationId,
      role: "assistant",
      content: "",
      planFailure: failure,
      ...(generation ? { generation } : {}),
      createdAt: Date.now(),
    };
    if (stillLive()) set((s) => ({ messages: [...s.messages, failureMsg] }));
  };

  // The remote runner a ChatGPT-plan conversation hands the orchestrator. Takes the remote-turn
  // claim (never the engine's), streams through the turn's own AbortController, and turns the
  // result into this turn's response: a completed answer, a partial one marked incomplete, or a
  // failure with its recovery action. Nothing here can select another model, profile or lane.
  const remotePlanRunner =
    (conversationId: string, userMessageId: string, target: ChatGptPlanThreadTarget, language: Language) =>
    async (turn: { userText: string; history: Message[]; onToken?: (token: string) => void }): Promise<OrchestratorResponse> => {
      const claim = beginRemoteTurn({ conversationId, userMessageId, profileId: target.profileId });
      if (!claim) {
        return { type: "error", error: "Another ChatGPT plan request is still running." };
      }
      try {
        const result = await runPlanTurnOnDevice({
          target,
          claim,
          userText: turn.userText,
          history: turn.history,
          language,
          onDelta: (t) => turn.onToken?.(t),
        });
        return planTurnResponse(result, target, language);
      } finally {
        endRemoteTurn(claim);
      }
    };

  return {
  messages: [],
  conversationId: uuid(),
  conversationTitle: null,
  language: DEFAULT_LANGUAGE,
  isGenerating: false,
  generatingConversationId: null,
  stopRequested: null,
  streamingText: "",
  restoredPlace: null,
  modelLoaded: false,
  // Until the first look at the selection has settled nobody knows whether there is a model. The
  // composer must work meanwhile, and "no model" would be a claim (#152).
  modelLoading: true,
  modelBlocked: null,
  modelNotSelected: false,
  modelLoadError: null,
  modelResting: null,
  modelPath: null,
  metadataVisibility: DEFAULT_METADATA_VISIBILITY,
  error: null,
  notice: null,
  pendingConfirmation: null,
  dispatchingMessageId: null,
  pendingHandoff: null,

  // `loadModel: false` boots everything EXCEPT the GGUF and the keep-alive
  // service. The assistant path uses it: a spoken "set a 30 second timer" is
  // answered by the deterministic parser, and loading multi-GB weights to do
  // that would add seconds and hundreds of MB to a gesture that needs neither.
  // The model is loaded later, on demand, by ensureModelLoaded().
  init: async (opts?: { loadModel?: boolean }) => {
    const wantModel = opts?.loadModel !== false;
    markSkippedModel(!wantModel);
    // Unlock / foreground hints for held provider handoffs. Idempotent.
    installHandoffDeviceObservers(() => get().language);

    // The first DB call is also the one that opens SQLite and runs migrations,
    // so it is timed separately from the reads that follow it.
    const lang = await timePhase("database", () => getConfig("language"));
    if (lang === "it" || lang === "en") set({ language: lang });
    // The diagnostic event log's own settings, so the content opt-in is known before the first
    // transcript is emitted. Never awaited by anything that matters; a failure is the defaults.
    // It also records this process's start at once (#124), not on the first later event.
    void startEventLog();

    // Presentation only, so a failure here must not hold up the boot or the
    // chat: an unreadable setting falls back to the default.
    getConfig(METADATA_VISIBILITY_KEY)
      .then((raw) => set({ metadataVisibility: parseMetadataVisibility(raw) }))
      .catch(() => {});

    // Try to restore the latest conversation
    let recovered = 0;
    const latest = await timePhase("restore", async () => {
      recovered = await recoverRunningAnswers();
      const place = await lastPlace();
      const found = await getLatestConversation(place?.conversationId ?? null);
      // The user was typing in a chat that has no message yet: back to that one, with its text.
      if (place && found?.id !== place.conversationId && (await loadDraft(NEW_CHAT_DRAFT))) return null;
      if (found) {
        if (place?.messageId && place.conversationId === found.id) set({ restoredPlace: place });
        const messages = await getMessages(found.id);
        set({
          conversationId: found.id,
          conversationTitle: found.title,
          messages,
        });
      }
      return found;
    });
    let conversationId: string;

    if (latest) {
      conversationId = latest.id;
      // Before the model: the restored conversation's own model choice decides
      // what the boot load below loads. A failed read is default routing.
      await useThreadRoutingStore.getState().hydrate(conversationId);
    } else {
      // First launch — lazy: just set ID, don't persist until first message
      conversationId = uuid();
      set({ conversationId, messages: [] });
      useThreadRoutingStore.getState().markFresh(conversationId);
      markWritingModeFresh(conversationId);
    }

    // Not awaited: it only counts, and says once that Android closed the app.
    void countAppEnds().then((end) => {
      if (!end) return;
      const time = new Date(end.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      set((s) => (s.notice ? {} : { notice: t(recovered > 0 ? "ends.lowMemory.cut" : "ends.lowMemory", { time }) }));
    }).catch(() => {});

    // Keep-alive service and model go together: both exist to hold weights in
    // memory, so an assist-only boot starts neither.
    if (wantModel) {
      await timePhase("service", async () => {
        startLodnarbService().catch(() => {});
      });
      // Not awaited (#131): the chat, the history and everything LODNARB answers without a model
      // are usable while the weights load. A turn that needs the model waits for this same load.
      // It starts only once the first screen reacts (#152).
      void afterFirstScreen()
        .then(() => timePhase("model", () => get().ensureModelLoaded()))
        .catch(() => {});
    }

    // Ask once whether a Qualcomm runtime exists in this build, so the
    // diagnostics and Models screens have an answer without waiting. The
    // LOAD path does not depend on this call — ensureModelLoaded awaits its
    // own, because a fire-and-forget probe that has not finished yet reports
    // "unavailable", which would refuse a working NPU model on a cold start.
    prepareNpuBackend().catch(() => {});
  },

  // Loads the active model from the registry (migrating any legacy model_path
  // on first run). Don't erase the selection on a transient load failure — only
  // mark it errored when the file is genuinely gone, so a low-memory boot
  // doesn't force re-downloading a multi-GB model.
  //
  // Idempotent: a model already loaded is left alone, so calling this from the
  // assistant's LLM fallback after an assist-only boot is safe.
  //
  // WHICH model the next turn runs on is decided by `nextTurnRoute`, not by
  // this function. The condition here used to be `active && !isLoaded()` —
  // "load the selection if nothing at all is resident" — which answered the
  // routing question by accident: after a one-hop fallback something IS
  // resident, so the selection was never reconsidered again, in any
  // conversation, for the life of the process. That behaviour is still the
  // right one and is now the stickiness POLICY's answer rather than a side
  // effect, with a basis that can be named, reported and refused. See
  // `lib/llm/fallback-stickiness.ts`.
  //
  // ONE load at a time (#131): boot, the chat screen's focus, Open chat and a turn may all ask
  // while the weights are still loading. They share that load instead of starting another.
  ensureModelLoaded: () => {
    modelLoad ??= loadSelectedModel().finally(() => {
      modelLoad = null;
      set({ modelLoading: false });
      endModelLoad();
    });
    return modelLoad;
  },

  /**
   * The chat composer's submit handler, and the ONLY entry point that treats
   * its text as something a person just typed.
   *
   * It exists so that "a line that begins with a slash" is recognized in
   * exactly one place, reachable from exactly one surface. `sendMessage` used
   * to do the recognition itself, which made every present and future
   * programmatic caller — a resend button, a replayed conversation, a suggested
   * prompt, anything that forwards a stored message — a path that could arm the
   * fallback failure seam by accident. `sendMessage` now recognizes no commands
   * at all: text handed to it is a message, whatever it looks like.
   *
   * Result messages go through the normal persistence path (conversation row +
   * saveMessage): state-only messages would break sendMessage's
   * `currentMsgs.length === 0` lazy-creation sentinel and orphan every later
   * message of the chat.
   */
  submitUserInput: async (text, opts) => {
    if (get().isGenerating) return; // prevent concurrent sends

    // Arms the fallback failure injection for the NEXT generation. Available in
    // EVERY build, release APKs included, because a release build is the only
    // place the fallback path's native behaviour can be validated; what keeps
    // it safe is the origin, not the build type. `"user-typed-input"` is a true
    // statement here and nowhere else in the app — see
    // lib/llm/fallback-inject-command.ts. Off by default, one-shot, cleared by
    // a restart, and it relaxes no fallback rule.
    const injection = runFallbackInjectCommand(text, "user-typed-input");
    if (injection) {
      set({ error: injection.message });
      return;
    }

    // Ends a sticky fallback on purpose: release the fallback session and load
    // the SELECTED model again. Available in every build, for the same reason
    // `/fallback-inject` is — the sticky state it undoes only exists on a real
    // device — and it is the user's half of the stickiness policy, which
    // otherwise has no exit inside a running process
    // (`lib/llm/fallback-stickiness.ts`).
    //
    // `isGenerating` is set for the duration because a teardown plus a cold
    // load is seconds of work, and the composer must not look idle through it.
    // It also means a message sent during the retry is refused by the guard at
    // the top of this function rather than queued behind a load — the same
    // treatment a generation gets. Nothing here generates, so no fallback can
    // be triggered by the retry itself.
    //
    // The consequence, deliberate and bounded: the Stop button is drawn while
    // `isGenerating` is true, and pressing it during the retry does nothing —
    // the retry takes no engine claim, so no cancel authority matches it (see
    // lib/llm/engine-owner.ts). That is the same answer Manage Models'
    // Activate gives, for the same reason: a native teardown and load are
    // serialized by the engine lock and there is no point at which half of one
    // could be abandoned safely.
    // Recognized BEFORE `isGenerating` is set, so an ordinary message never
    // passes through the spinner. `runFallbackRetryPrimaryCommand` applies the
    // same rule again and returns null for anything else — this is the cheap
    // half of one recognizer, not a second one.
    if (parseFallbackRetryPrimaryCommand(text)) {
      set({
        isGenerating: true,
        // The retry runs in the thread the user typed it in, so the spinner
        // belongs to that thread and to no other.
        generatingConversationId: get().conversationId,
        error: null,
        notice: null,
      });
      try {
        const outcome = await runFallbackRetryPrimaryCommand(
          text,
          get().language,
          deviceFallbackRetryPrimaryPorts(),
        );
        if (outcome) {
          set(outcome.failed ? { error: outcome.message } : { notice: outcome.message });
        }
      } catch (err) {
        // The command reports every outcome it decides itself; this is only
        // for a port that threw where the command does not catch.
        set({ error: err instanceof Error ? err.message : String(err) });
      } finally {
        set({ isGenerating: false, generatingConversationId: null });
        // The banner above says what happened; this keeps the model banner and
        // the Send button agreeing with the engine.
        get().updateModelStatus();
      }
      return;
    }

    // Dev-only diagnostics. These stay `__DEV__`-gated: `/benchmark-prefill`
    // exists to compare the frozen historical prompt builders, which are
    // deliberately kept out of the release bundle (see the lazy import below),
    // and neither command has anything to do with validating a release build's
    // native behaviour.
    if (__DEV__ && (text.trim() === "/benchmark-prefill" || text.trim() === "/session-clear")) {
      const postInfo = async (content: string) => {
        const msg: Message = {
          id: uuid(),
          conversationId: get().conversationId,
          role: "assistant",
          content,
          createdAt: Date.now(),
        };
        try {
          if (get().messages.length === 0) {
            await saveFirstMessage(msg);
            const title = text.trim();
            set({ conversationTitle: title });
            await updateConversationTitle(msg.conversationId, title);
          } else {
            await saveMessage(msg);
            await touchConversation(msg.conversationId);
          }
        } catch (err) {
          console.error("Failed to persist dev message:", err);
        }
        set((s) => ({ messages: [...s.messages, msg] }));
      };
      if (text.trim() === "/session-clear") {
        await clearPrefixSessionCache();
        await postInfo("Session cache cleared. Riavvia l'app per misurare un cold start.");
        return;
      }
      set({
        isGenerating: true,
        generatingConversationId: get().conversationId,
        streamingText: "",
        error: null,
      });
      try {
        // Lazy import keeps lib/dev (incl. the frozen V2 prompt) out of the
        // release bundle's startup path; the __DEV__ guard alone only removes
        // the call site, not a hoisted static import.
        const { runPrefillBenchmark } = await import("../dev/prefill-benchmark");
        const report = await runPrefillBenchmark((line) => {
          console.log("[Benchmark]", line);
          set((s) => ({ streamingText: s.streamingText + line + "\n" }));
        });
        console.log("[Benchmark] report:\n" + report);
        await postInfo("```\n" + report + "\n```");
      } catch (err) {
        set({ error: err instanceof Error ? err.message : String(err) });
      } finally {
        set({ isGenerating: false, generatingConversationId: null, streamingText: "" });
      }
      return;
    }

    await get().sendMessage(text, opts);
  },

  sendMessage: async (text, opts) => {
    if (get().isGenerating) return; // prevent concurrent sends
    stopBackgroundWork();

    // Moving on with a new message implicitly declines any unconfirmed action.
    if (get().pendingConfirmation) {
      await get().resolveConfirmation(false, "new_message");
    }
    if (get().pendingHandoff) {
      await get().resolveHandoffConfirmation(false);
    }

    const { conversationId, language, messages: currentMsgs } = get();

    // Create user message
    const userMsg: Message = {
      id: uuid(),
      conversationId,
      role: "user",
      content: text,
      createdAt: Date.now(),
    };

    // Use updater to avoid stale closure
    set((s) => ({
      messages: [...s.messages, userMsg],
      isGenerating: true,
      // The turn's own conversation, captured with the flag. Everything below
      // that clears `isGenerating` clears this too, so a thread can never be
      // left claiming a response that is not coming.
      generatingConversationId: conversationId,
      // A new turn: any Stop acknowledged for the previous one is history.
      stopRequested: null,
      streamingText: "",
      error: null,
    }));

    // Whether this turn's conversation is still the one on screen.
    //
    // `loadConversation` and `clearConversation` are deliberately NOT blocked
    // while a turn is in flight — navigation must not wait 30 seconds for a
    // generation — so the turn that returns has to ask whether its answer
    // still belongs anywhere. It used to append into whatever `s.messages`
    // held, which was the NEW conversation's list, while `saveMessage` wrote
    // it against the OLD conversation id: an assistant reply shown under a
    // chat it did not belong to, which then moved on the next reload
    // (`docs/BUGS.md` #42).
    //
    // The answer is still PERSISTED, against its own conversation, because it
    // is a real answer to a real message — only the display is dropped, and
    // opening that chat shows it in the right place. This is the liveness
    // check `assist-store.isCurrent` already applies to its own session id.
    const stillLive = (): boolean => get().conversationId === conversationId;

    try {
      // Lazy creation: the first message materializes the row, in an order
      // a concurrent Return to default cannot undo (`saveFirstMessage`).
      if (currentMsgs.length === 0) {
        await saveFirstMessage(userMsg);
      } else {
        await saveMessage(userMsg);
        await touchConversation(conversationId);
      }
    } catch (err) {
      notePersistFailure("user message", err);
    }

    // Auto-title: use first user message as conversation title
    if (currentMsgs.length === 0) {
      const title = text.length > 50 ? text.substring(0, 47) + "..." : text;
      set({ conversationTitle: title });
      updateConversationTitle(conversationId, title).catch(() => {});
    }

    if (opts?.withoutOlder) {
      await startHistoryAt(conversationId, userMsg.id);
      // An engine that keeps the conversation must forget it and read the new prompt whole.
      notePrompt(conversationId, null);
    }
    await completeTurn({ conversationId, language, text, userMsg, history: currentMsgs, stillLive, thinking: opts?.thinking });
  },

  stopGenerating: () => {
    // Signals the native layer to stop the active completion. The in-flight
    // generate() then resolves with the partial text and sendMessage finishes
    // normally (appending what was produced and flipping isGenerating off).
    //
    // Scoped to the chat surface and the conversation on screen. This button
    // is a gesture, not a continuation — it does not hold the turn's claim —
    // so it says which surface it is drawn on and the match is made against
    // the engine's owner. A Stop tapped while the engine belongs to the assist
    // overlay or to a background extraction now stops neither: the first is
    // another surface's work, the second is pre-empted by the next message
    // anyway. See lib/llm/engine-owner.ts.
    //
    // Acknowledged on the FIRST press the engine's authority accepts, through
    // the same predicate `stopGeneration` applies, stamped with the turn it
    // reached. A later press for the same turn changes nothing — the stop flag
    // already names that turn with a user cause — except to note that the
    // turn has since entered a load. Nothing here interrupts a load: none of
    // the three lanes can abandon one, and the turn ends when it returns,
    // before any generation.
    const authority = { surface: "chat" as const, conversationId: get().conversationId };
    const reached = cancellableOwner(authority);
    if (reached) {
      const prior = get().stopRequested;
      const whileLoading = reached.state === "loading";
      if (!prior || prior.turnId !== reached.turnId) {
        set({
          stopRequested: {
            conversationId: authority.conversationId,
            turnId: reached.turnId,
            whileLoading,
          },
        });
      } else if (whileLoading && !prior.whileLoading) {
        set({ stopRequested: { ...prior, whileLoading: true } });
      }
    }
    // A remote ChatGPT-plan turn in THIS conversation: abort its request once. Attributed to the
    // remote turn's own owner, never to the engine's (which a remote turn does not hold).
    const remote = stopRemoteTurn({ conversationId: authority.conversationId });
    if (remote && get().stopRequested?.turnId !== remote.turnId) {
      set({
        stopRequested: { conversationId: authority.conversationId, turnId: remote.turnId, whileLoading: false },
      });
    }
    llmStopGeneration(authority).catch(() => {});
    // A fallback confirmation, if one is on screen HERE, is DECLINED by Stop.
    //
    // Needed because the two signals reach different places: the native stop
    // flag is read by a generation, and a parked consent promise is not a
    // generation — nothing is running while the dialog waits, so without this
    // the turn would sit there until the user answered a question they had
    // just cancelled. Declining also latches the executor's run as cancelled,
    // so a late tap cannot revive it.
    //
    // SCOPED to the thread on screen, like the stall prompt below: the dialog
    // is drawn only in the conversation whose turn asked, and its answer is
    // that conversation's thread model, so a Stop pressed elsewhere must not
    // decline it.
    useFallbackConsentStore.getState().stop({ conversationId: get().conversationId });
    // A stall-recovery prompt, if one is on screen HERE, is answered as
    // "Stop run".
    //
    // Reached for the same reason as the line above — nothing is awaiting the
    // native stop flag while a prompt is parked — and resolved as option A
    // rather than dismissed, because that is what the gesture means: the user
    // pressed Stop on a turn whose generation has gone quiet. It is the ONE
    // external resolution the prompt accepts; back and navigation resolve
    // nothing. The executor still cancels the generation and still reports
    // whether the runtime actually let go.
    //
    // SCOPED to the thread on screen, with the same conversation id the native
    // half is given, because this gesture takes a consequential decision: a
    // Stop pressed in another conversation used to answer — as option A — a
    // question the user had never been shown, since the prompt is drawn only
    // in its own thread while the Stop button was offered from the global
    // `isGenerating` (`docs/BUGS.md` #71, and the loose end #68 left). The
    // button is now offered only where it can act, and this is the second
    // guard behind that.
    useStallRecoveryStore.getState().stop({ conversationId: get().conversationId });
  },

  resolveConfirmation: async (confirmed: boolean, reason: "user" | "new_message" = "user") => {
    const pending = get().pendingConfirmation;
    if (!pending) return;

    // Clear first so a second tap / concurrent send can't double-dispatch.
    set({ pendingConfirmation: null });

    // A transferred proposal (assistant → Open chat) has no chat turn: it gets its own ids.
    const diag = pending.diag ?? {
      conversationId: get().conversationId,
      turnId: newChatTurnId(),
      actionId: newChatActionId(),
    };
    chatConfirm(diag, diag.actionId, confirmed ? "approved" : "declined", pending.tool, {
      reason,
      transferred: !pending.diag,
    });
    const dispatchStartedAt = Date.now();

    let result: ToolCallResult;
    if (confirmed) {
      set({ dispatchingMessageId: pending.messageId });
      try {
        result = await executeToolCall(
          pending.tool,
          pending.parameters,
          get().language,
          pending.grounding,
        );
      } catch (err) {
        result = {
          success: false,
          message: "Action failed",
          error: err instanceof Error ? err.message : String(err),
        };
      }
    } else {
      result = {
        success: false,
        message: get().language === "it" ? "Annullato" : "Canceled",
        error: "declined",
      };
    }

    if (confirmed) {
      chatDispatch(diag, diag.actionId, pending.tool, result, "confirmed", Date.now() - dispatchStartedAt);
    }

    const toolResultStr = JSON.stringify(result);
    set((s) => ({
      messages: s.messages.map((m) =>
        m.id === pending.messageId ? { ...m, toolResult: toolResultStr } : m,
      ),
      dispatchingMessageId: s.dispatchingMessageId === pending.messageId ? null : s.dispatchingMessageId,
    }));
    try {
      await updateMessageToolResult(pending.messageId, toolResultStr);
    } catch (err) {
      notePersistFailure("tool result", err);
    }
  },

  resolveHandoffConfirmation: async (answer: boolean | "always") => {
    const pending = get().pendingHandoff;
    if (!pending) return;
    // Clear first so a second tap cannot answer twice; the service's own state
    // transition is the real duplicate-dispatch guard.
    set({ pendingHandoff: null });
    const actor = { surface: "chat" as const, conversationId: pending.conversationId };
    let r: HandoffResult;
    try {
      r = answer === "always"
        ? await confirmHandoffAndStopAsking(pending.pendingId, actor, get().language)
        : answer
          ? await confirmHandoff(pending.pendingId, actor, get().language)
          : cancelHandoff(pending.pendingId, actor, get().language);
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
      return;
    }
    await postHandoffResult(pending.conversationId, r);
  },

  loadConversation: async (id: string, title: string | null) => {
    // Leaving the current conversation: run whatever memory extraction it
    // queued, then drop the runtime's state, while there is still no live
    // conversation for that pass to contaminate. Not awaited — navigation must
    // not wait on a background pass, and correctness does not depend on this
    // completing: the backend resets anyway the moment a generation arrives for
    // a different conversation.
    scheduleBackgroundWork();
    // Re-entering the SAME conversation is not leaving it: its open question stays open (the
    // lock screen's Open chat loads the conversation init has just restored).
    if (get().conversationId !== id) abandonHandoffPrompt();

    // The LAST selection wins, not the last read to finish: a slow read for a thread the user
    // has already moved on from must not put that thread back on screen (BUGS #133 triage).
    const mine = ++selection;
    const messages = await getMessages(id);
    // The conversation's own routing, read with its messages so the thread bar
    // and the next turn agree about it from the first frame.
    await useThreadRoutingStore.getState().hydrate(id);
    // Open chat knows only the id: the saved title is read here (#143). Unreadable, the chat
    // still opens and shows the placeholder.
    const shownTitle = title ?? (await savedTitle(id));
    if (mine !== selection) return;
    // A handoff question this conversation still owes an answer to — one the
    // assistant's Open chat handed to it — is shown again with its card. Only
    // this conversation's own, and only on its own message.
    const open = openHandoffQuestionFor({ surface: "chat", conversationId: id });
    noteDroppedConfirmation();
    set({
      conversationId: id,
      conversationTitle: shownTitle,
      messages,
      streamingText: "",
      error: null,
      pendingConfirmation: null,
      pendingHandoff: open && messages.some((m) => m.id === open.promptMessageId)
        ? { pendingId: open.pendingId, messageId: open.promptMessageId, conversationId: id }
        : null,
    });
  },

  clearConversation: () => {
    // Same boundary as loadConversation: a new chat abandons the old one, so
    // its queued extractions run now, against a session about to be reset.
    scheduleBackgroundWork();
    abandonHandoffPrompt();

    // Lazy creation: don't persist to DB until first message is sent. A new
    // conversation starts on default routing — an override is per thread and
    // is never inherited from the one being left.
    const freshId = uuid();
    selection++;
    useThreadRoutingStore.getState().markFresh(freshId);
    markWritingModeFresh(freshId);
    noteDroppedConfirmation();
    set({
      messages: [],
      conversationId: freshId,
      conversationTitle: null,
      streamingText: "",
      error: null,
      pendingConfirmation: null,
      pendingHandoff: null,
    });
  },

  deleteAndSwitch: async (id: string) => {
    await deleteConversation(id);
    // A deleted thread's scheduling question can never be answered.
    forgetClarification(id);
    // What was typed in it and not sent goes with it.
    void forgetDraft(id).catch(() => {});
    void forgetHistoryStart(id).catch(() => {});
    // Nor its handoff question. A request it confirmed and that is only held
    // for unlock fails its origin check (the message row is gone) instead.
    cancelHandoffsAwaitingUser({ surface: "chat", conversationId: id });

    // If we deleted the active conversation, switch to the next one
    if (get().conversationId === id) {
      noteDroppedConfirmation();
      const mine = ++selection;
      const latest = await getLatestConversation();
      if (latest) {
        const messages = await getMessages(latest.id);
        await useThreadRoutingStore.getState().hydrate(latest.id);
        if (mine !== selection) return;
        set({
          conversationId: latest.id,
          conversationTitle: latest.title,
          messages,
          streamingText: "",
          error: null,
          pendingConfirmation: null,
          pendingHandoff: null,
        });
      } else {
        if (mine !== selection) return;
        // No conversations left — start fresh (lazy, not persisted)
        const freshId = uuid();
        useThreadRoutingStore.getState().markFresh(freshId);
        markWritingModeFresh(freshId);
        set({
          messages: [],
          conversationId: freshId,
          conversationTitle: null,
          streamingText: "",
          error: null,
          pendingConfirmation: null,
          pendingHandoff: null,
        });
      }
    }
  },

  setLanguage: async (lang: Language) => {
    const previous = get().language;
    set({ language: lang });
    try {
      await setConfig("language", lang);
    } catch (err) {
      set({ language: previous });
      throw err;
    }
  },

  setMetadataVisibility: async (v: MetadataVisibility) => {
    const previous = get().metadataVisibility;
    set({ metadataVisibility: v });
    try {
      await setConfig(METADATA_VISIBILITY_KEY, v);
    } catch (err) {
      set({ metadataVisibility: previous });
      throw err;
    }
  },

  updateModelStatus: () => {
    const info = getModelInfo();
    set({ modelLoaded: info.loaded, modelPath: info.path ?? null, ...(info.loaded ? { modelResting: null } : {}) });
  },

  dismissNotice: () => set({ notice: null }),

  showNotice: (text: string) => set({ notice: text }),

  armTransferredProposal: (conversationId, proposal) => {
    if (get().conversationId !== conversationId) return false;
    set({ pendingConfirmation: { ...proposal } });
    return true;
  },

  setThreadModel: async (target) => {
    // Captured before the await: the choice belongs to the conversation the
    // picker was opened in, not to whichever one is on screen when the check
    // returns.
    const conversationId = get().conversationId;
    const admitted = await admitThreadChoice(target, deviceThreadTargetPorts());
    if (!admitted.ok) return admitted;
    const override: ThreadRoutingOverride = {
      version: 1,
      target: admitted.target,
      setAt: Date.now(),
      origin: { kind: "thread-picker" },
    };
    try {
      await useThreadRoutingStore.getState().setOverride(conversationId, override);
    } catch (err) {
      notePersistFailure("thread model choice", err);
      return {
        ok: false,
        reason: `The choice could not be saved: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    return admitted;
  },

  clearThreadModel: async () => {
    try {
      await useThreadRoutingStore.getState().clearOverride(get().conversationId);
    } catch (err) {
      notePersistFailure("thread model choice", err);
    }
  },

  setThreadPlanModel: async (target) => {
    // Captured before the awaits, as in `setThreadModel`.
    const conversationId = get().conversationId;
    const profile = await planProfiles.getProfile(target.profileId);
    if (!profile || !planProfiles.identityConnected(profile) || !planProfiles.planUsageEnabled(profile)) {
      return { ok: false, reason: "That ChatGPT account is not signed in with plan usage enabled." };
    }
    const listed = pickerModels(await planProfiles.listCachedModels(target.profileId));
    const model = listed.find((m) => m.slug === target.modelSlug);
    if (!model) {
      return { ok: false, reason: `${target.modelSlug} is not in that account's model list.` };
    }
    const override: ChatGptPlanThreadOverride = {
      version: 2,
      kind: "chatgpt_plan",
      target: { profileId: target.profileId, modelSlug: model.slug, modelDisplayName: model.displayName },
      setAt: Date.now(),
      origin: { kind: "thread-picker" },
    };
    try {
      await useThreadRoutingStore.getState().setOverride(conversationId, override);
    } catch (err) {
      notePersistFailure("thread model choice", err);
      return {
        ok: false,
        reason: `The choice could not be saved: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    return { ok: true };
  },

  answerWithoutThinking: (messageId) => get().answerAgain(messageId, "off"),

  writeFinalVersion: async () => {
    const { conversationId, language, generatingConversationId } = get();
    if (get().isGenerating) {
      if (generatingConversationId !== conversationId) return;
      get().stopGenerating();
      await new Promise<void>((done) => {
        const off = useChatStore.subscribe((s) => { if (!s.isGenerating) { off(); done(); } });
        if (!get().isGenerating) { off(); done(); }
      });
      // Another chat was opened meanwhile: nothing is written into that one.
      if (get().conversationId !== conversationId) return;
    }
    await get().sendMessage(FINAL_VERSION_PROMPT[language], { thinking: "off" });
  },

  answerAgain: async (messageId, thinking) => {
    if (get().isGenerating) return;
    const { conversationId, language, messages } = get();
    const end = messages.findIndex((m) => m.id === messageId);
    const at = messages.slice(0, Math.max(0, end)).map((m) => m.role).lastIndexOf("user");
    if (at < 0) return;
    stopBackgroundWork();
    // An engine that keeps the conversation still holds the failed try.
    notePrompt(conversationId, null);
    set({
      isGenerating: true, generatingConversationId: conversationId, stopRequested: null, streamingText: "", error: null,
    });
    await completeTurn({
      conversationId,
      language,
      text: messages[at].content,
      userMsg: messages[at],
      history: messages.slice(0, at),
      stillLive: () => get().conversationId === conversationId,
      retry: true,
      thinking,
    });
  },

  retryPlanTurn: async (failureMessageId, opts) => {
    if (get().isGenerating) return;
    const { conversationId, language, messages } = get();
    const failed = messages.find((m) => m.id === failureMessageId && m.planFailure);
    const failure = failed?.planFailure;
    if (!failed || !failure) return;
    const at = messages.findIndex((m) => m.id === failure.userMessageId);
    if (at < 0) return;
    const userMsg = messages[at];
    if (opts?.clearUsageLimit) {
      await planProfiles.clearUsageLimited(failure.profileId, Date.now()).catch(() => undefined);
    }
    set((s) => ({
      // An empty failure bubble is replaced by the retried answer; a partial answer stays.
      messages: s.messages
        .filter((m) => !(m.id === failureMessageId && !m.content.trim()))
        .map((m) => (m.id === failureMessageId ? { ...m, planFailure: undefined } : m)),
      isGenerating: true,
      generatingConversationId: conversationId,
      stopRequested: null,
      streamingText: "",
      error: null,
    }));
    await completeTurn({
      conversationId,
      language,
      text: userMsg.content,
      userMsg,
      history: messages.slice(0, at),
      stillLive: () => get().conversationId === conversationId,
      retry: true,
    });
  },
  };
});
