// Orchestrator — the core brain of LODNARB.
// Routes user messages through the LLM, parses tool calls, dispatches actions.
// Now includes memory retrieval (inject into prompt) and extraction (post-response).

import { generate, isLoaded, stopRequestedBy } from "../llm/llm-engine";
import { generateWithFallback } from "../llm/fallback-ports";
import type { PrimaryPreparationFailure } from "../llm/candidate-chain";
import type { FallbackTurnSummary } from "../llm/fallback-attempt-log";
import { lastFallbackExecution } from "../llm/fallback-attempt-log";
import { lastConsumedFallbackInjection } from "../llm/fallback-failure-injection";
import { turnFailureFromExecution } from "../llm/turn-failure";
import { currentFallbackSessionSummary } from "../llm/fallback-session";
import type { CompletionMessage } from "../llm/llm-engine";
import {
  promptSections,
  annotateUserMessage,
  needsTimeContext,
} from "./prompt-builder";
import { schedulePrefixPersist } from "./session-warmer";
import { actionGroupsFor } from "./prompt-actions";
import { isOwn, joinSections, withEdit, type PromptEdit } from "./prompt-edits";
import { notePromptParts, type PromptParts } from "../diagnostics/prompt-parts";
import { DEFAULT_THINKING_LIMIT, thinkingRequest } from "../llm/thinking-budget";
import { notePrompt, promptChangedFor, writingSections, type WritingMode } from "./writing-prompt";
import { parseResponse, stripThinkTags } from "./response-parser";
import { classifyOutput, type OutputChannels } from "./output-channels";
import {
  createToolLoopLedger,
  toolCallFingerprint,
  toolLoopMessage,
  type ToolLoopLedger,
} from "./tool-loop";
import {
  beginTurn,
  finishTurn,
  noteTurnParse,
  noteTurnPass,
  noteTurnThinking,
  noteTurnTool,
  noteTurnToolOutcome,
  rawOutputFingerprint,
  type TurnPassChannels,
  type TurnPassSessionScope,
} from "./turn-trace";
import {
  acquireEngine,
  releaseEngine,
  type EngineClaim,
  type EngineSurface,
} from "../llm/engine-owner";
import { loadedBackendId } from "../llm/llm-engine";
import {
  describeScope,
  genieXScopeDecision,
  genieXScopeSnapshot,
} from "../llm/backends/geniex-session-scope";
import type {
  Language,
  OrchestratorResponse,
  Message,
  ToolCallResult,
  ParsedToolCall,
} from "./types";
import { MAX_RETAINED_REASONING_CHARS } from "./types";
import { dispatchToolCall } from "./tool-dispatcher";
import { generationMetadataFromRun } from "../llm/generation-metadata";
import {
  MESSAGE_PRODUCER_VERSION,
  type DeterministicLayer,
  type MessageProducer,
  type ProducerAction,
  type ProducerKind,
  type RouterInvocation,
  type VisibleResultSource,
} from "./message-producer";
import type { RouterDecision } from "../router/types";
import { turnThinkingMode } from "../llm/thinking-mode";
import type { GenerationMetadata } from "../llm/generation-metadata";
import type { RunRecord } from "../llm/run-record";
import type { Grounding } from "../scheduling/grounding";
import {
  getMemoriesForPrompt,
  queueMemoryExtraction,
  shouldExtractMemory,
  cancelExtraction,
} from "./memory-manager";
import { limit } from "../limits";
import { getKnowledgeForPrompt } from "./knowledge-manager";
import { getConfig } from "../storage/database";
import {
  ASSIST_OUTPUT_LIMIT_KEY,
  DEFAULT_ASSIST_OUTPUT_TOKENS,
  parseAssistOutputLimit,
} from "../llm/output-limit";
import {
  toolRequiresConfirmation,
  toolReturnsData,
} from "../tools/tool-registry";
import { routeRequest, routerHostPresent } from "../router/route";
import { captureRouterTemporalContext } from "../router/temporal-context";
import {
  answerClarification,
  asksForScheduling,
  clarificationToHold,
  familyOfParse,
  parseSchedulingCommand,
  unreadableAnswer,
  withholdsRequest,
  type ScheduleParse,
  type SchedulingClarification,
} from "../scheduling/parse";
import { schedulingAuthorityFrom, TOOL_FAMILY, type SchedulingAuthority } from "../scheduling/authority";
import { holdClarification, takeClarification } from "./pending-clarification";
import { abandonmentMarker, abandonmentAcknowledgement } from "../scheduling/cancellation";
import { parserGrounding, apiGrounding } from "../scheduling/grounding";
import {
  admissionRefusal,
  unrequestedActionRefusal,
  type UnrequestedEvidence,
} from "../guards/admission";
import { unresolvedContactTarget } from "./contact-target";
import { answerIfTimeQuestion, deviceZone } from "../time/world-time";
import { isExplicitProviderCommand, tryExplicitProviderHandoff } from "../frontier-handoff/service";
import {
  lockAdmission,
  lockRefusalMessage,
  resolveLockPolicy,
  type LockEscalation,
  type LockGate,
} from "../lockscreen/policy";
import type { HandoffOrigin } from "../frontier-handoff/pending";
import { intentToToolCalls, clarificationFor } from "../scheduling/intent-to-tool";
import { CHAT_MAX_TOKENS, CHAT_TEMPERATURE, type ChatSampling } from "../llm/chat-sampling";
import { actionWording, isWordedAction, outcomeText } from "./action-wording";

export interface ProcessOptions {
  assistMode?: boolean;
  /**
   * This conversation's writing mode (thread chat only). The turn is text for the model and
   * nothing else: no deterministic layer, no router, no tool list, and output that looks like a
   * tool call is shown, never run. "Wake me at seven, she whispered" is a line of the story.
   */
  writing?: WritingMode | null;
  /** The user's own version of the instructions for this chat. Not used on the lock screen. */
  prompt?: PromptEdit | null;
  /**
   * The user's sampling for this chat (lib/llm/chat-sampling.ts), only what they set. It reaches the
   * answer and nothing else: a pass that comes out as an action is asked for again without it, and
   * every other pass has its own values. The assistant surface ignores it.
   */
  sampling?: ChatSampling;
  /**
   * Which conversation this turn belongs to, and the id of the user message
   * that started it.
   *
   * Both are needed downstream for different reasons: the conversation id tells
   * a stateful backend whose KV cache it is allowed to continue, and the
   * message id is the provenance a queued memory extraction is filed under.
   * Absent for the assist surface, which is standalone by construction and
   * neither continues a conversation nor extracts from one.
   */
  conversationId?: string;
  messageId?: string;
  /**
   * Make the engine hold what THIS turn requests, after the turn has taken the
   * engine claim and before its first generation.
   *
   * Supplied by thread chat (`lib/llm/thread-target.prepareConversationTurn`),
   * where it applies the conversation's thread routing override. Absent on the
   * assist surface, which has no conversation and runs on whatever the
   * selection loaded, exactly as before.
   *
   * Called INSIDE the claim, deliberately: a load issued before it could
   * replace a session another surface's turn is generating on. A refusal ends
   * the turn with its sentence — a thread whose chosen model is unavailable is
   * told so rather than answered by something else.
   */
  prepareEngine?: (owner: EngineClaim) => Promise<EnginePreparation>;
  /**
   * This turn runs on the lock-screen surface (lib/lockscreen/locked-turn). Two effects, both
   * decided here rather than trusted to the caller:
   *
   *   - every dispatch asks the lock policy first (see `dispatchToolCall`), so a tool that may
   *     not run while locked is refused with nothing executed and a `lockEscalation`;
   *   - the prompt carries no memories and no knowledge files. With the caller's empty history
   *     that makes the turn one-shot: the utterance, the static instructions and the model.
   *     Private context is kept out of the prompt, not filtered out of the answer.
   */
  lockScreen?: LockGate;
  /**
   * This conversation runs on a REMOTE ChatGPT-plan model (its thread routing is
   * `chatgpt_plan`). Supplied by thread chat only.
   *
   * Called after the deterministic layers — a timer or a world-clock question is still answered
   * by LODNARB itself, with no model — and BEFORE the router lane, memory/knowledge reads, the
   * engine claim and `prepareEngine`. So a remote turn never acquires the local engine, loads
   * nothing local, walks no local fallback, and queues no memory extraction. Its answer is
   * returned as this turn's response unchanged.
   */
  remotePlan?: (turn: {
    userText: string;
    history: Message[];
    onToken?: (token: string) => void;
  }) => Promise<OrchestratorResponse>;
}

/** What `prepareEngine` reports. */
export type EnginePreparation =
  | {
      ok: true;
      /** Whose choice this turn's model is — recorded on any fallback claim. */
      requestedBy: "selected" | "thread-override";
      /** The thread's own target, when the conversation has one. */
      threadTargetLabel: string | null;
      /**
       * The requested primary was skipped before any load (runtime absent,
       * artifact not ready) and nothing is loaded for it; the first-pass
       * generation hands this to the fallback executor, which walks the
       * configured fallbacks. A load that was issued and rejected is
       * `ok: false` instead. See `lib/llm/candidate-chain.ts`.
       */
      primaryUnavailable?: PrimaryPreparationFailure;
    }
  | { ok: false; error: string };

// Spoken answers are short by construction: a cap here is what stops the
// assistant reading out three paragraphs. The cap is the user's
// `assist_max_output_tokens` (default 320, the value this constant used to
// fix); see lib/llm/output-limit for the whole path to the lane.
async function assistOutputLimit(): Promise<number> {
  try {
    return parseAssistOutputLimit(await getConfig(ASSIST_OUTPUT_LIMIT_KEY));
  } catch {
    return DEFAULT_ASSIST_OUTPUT_TOKENS;
  }
}

/**
 * How much of a malformed first attempt the correction retry replays back.
 *
 * A runaway tool-call attempt can be thousands of characters of repetition, and
 * replaying it whole re-seeds the pattern it is meant to correct. Whether the
 * cap removed anything is also what decides whether the retry's array still
 * continues the loaded session — see the retry below.
 */
const MALFORMED_RETRY_OUTPUT_CAP = 800;

// Once the conversation exceeds the window, `slice(-MAX)` would re-slice to a
// different set every turn — the replayed history's head would shift by one
// each turn and re-prefill the whole window (the append win evaporates on
// long chats). Instead we pin the window START to a multiple of this stride, so
// it only advances in jumps: between jumps the head is byte-identical and the
// turn stays a pure KV append; only a boundary crossing pays one re-prefill
// (~once per stride messages instead of every turn). Cost: the window can hold
// up to MAX + STRIDE - 1 messages — still far under the context size.
const HISTORY_SLIDE_STRIDE = 8;

/** A stored answer as it is sent again. */
export function withoutThinking(content: string): string {
  const spoken = classifyOutput(content);
  return spoken.reasoning === null && !spoken.reasoningOpen ? content : spoken.visible.trim();
}

// The index of the first history message to include. Rounds the "last MAX"
// start DOWN to a stride boundary so it advances every STRIDE messages, not
// every turn. Exported for the byte-stability tests. Depends on the length and the user's limit.
export function historyWindowStart(total: number): number {
  const minStart = Math.max(0, total - limit("history"));
  return Math.floor(minStart / HISTORY_SLIDE_STRIDE) * HISTORY_SLIDE_STRIDE;
}

/**
 * `dispatchToolCall`, with the lock gate only when there is one: an unlocked turn's dispatch is
 * exactly the call it always was.
 */
function dispatchGated(
  tool: string,
  parameters: Record<string, unknown>,
  lang: Language,
  grounding: Grounding,
  lock: LockGate | null,
): Promise<ToolCallResult> {
  return lock
    ? dispatchToolCall(tool, parameters, lang, grounding, lock)
    : dispatchToolCall(tool, parameters, lang, grounding);
}

/**
 * A lock-screen turn's answer to a tool the lock policy holds: the refusal sentence and the
 * escalation, with nothing done. Null when the tool may run here. Used where a route would
 * otherwise do something BEFORE dispatch (contact resolution, a confirmation card), so the
 * dispatcher's own check is not the first one reached.
 */
function lockHeld(
  tool: string,
  lock: LockGate,
  lang: Language,
): { type: "text"; content: string; lockEscalation: LockEscalation } | null {
  const admission = lockAdmission(tool, lock);
  if (admission.executable) return null;
  return { type: "text", content: lockRefusalMessage(lang), lockEscalation: admission.escalation };
}

// Runs a confirmed tool call. Called by the store after the user approves a
// pending (destructive) action; routing already validated the tool name.
export function executeToolCall(
  tool: string,
  parameters: Record<string, unknown>,
  lang: Language = "en",
  grounding?: Grounding,
  // A confirm on the lock-screen surface: the lock policy is asked again at dispatch.
  lock: LockGate | null = null,
): Promise<ToolCallResult> {
  // The caller knows where these values came from; without that this is an
  // unattributed dispatch and the guard refuses it. The assistant's confirm
  // button passes the utterance that produced the proposal.
  return dispatchGated(tool, parameters, lang, grounding ?? apiGrounding, lock);
}

// Deterministic scheduling fast path. Timers, alarms, reminders and calendar
// events are the commands where a sampled model is most expensive to get wrong
// — they arm a real device alarm — and where the phrasing is most predictable.
// When the parser is confident, the tool call is built from the transcript
// itself: no generation, no temperature, identical output every time, and it
// works with no model loaded at all. Anything it isn't confident about returns
// null here and takes the normal LLM route, unchanged.
//
// The resolved call still goes through dispatchToolCall and the same
// confirmation gate as a model-routed one — this decides the arguments, never
// the execution.
/**
 * How the scheduling parser reads this turn: as the answer to the clarification
 * the conversation is waiting on, when it is one, or else on its own.
 *
 * `text` is what the parse was made from — for a continuation, the original
 * request completed by the answer — and is the evidence the parser's calls are
 * grounded in.
 */
interface SchedulingReading {
  text: string;
  parsed: ScheduleParse;
  basis: SchedulingAuthority["basis"];
}

function readScheduling(
  userText: string,
  lang: Language,
  now: Date,
  pending: SchedulingClarification | null,
): SchedulingReading {
  const continued = pending ? answerClarification(pending, userText, { now, lang }) : null;
  if (continued) return { text: continued.text, parsed: continued.parse, basis: "continuation" };
  // A time-shaped reply to a pending time question that cannot be read ("1375 pm") is asked
  // about again, saying what was heard — never read as a new request, and never left for the
  // model to guess at.
  const unread = pending ? unreadableAnswer(pending, userText, { now, lang }) : null;
  if (unread) return { text: pending!.resume, parsed: unread, basis: "continuation" };
  return { text: userText, parsed: parseSchedulingCommand(userText, { now, lang }), basis: "new-request" };
}

/**
 * The only authority a model-proposed scheduling call can have this turn.
 *
 * Read from the deterministic parser alone — never from the history — and null
 * for nearly every turn that reaches the model, because a scheduling request
 * the parser recognizes it almost always answers itself. See
 * `lib/scheduling/authority.ts`.
 */
export function schedulingAuthorityForTurn(
  userText: string,
  lang: Language,
  now: Date,
  pending: SchedulingClarification | null = null,
): SchedulingAuthority | null {
  const reading = readScheduling(userText, lang, now, pending);
  return schedulingAuthorityFrom(reading.parsed, reading.basis);
}

async function tryDeterministicScheduling(
  reading: SchedulingReading,
  lang: Language,
  now: Date,
  confirmEnabled: boolean,
  lock: LockGate | null,
): Promise<OrchestratorResponse | null> {
  const parsed = reading.parsed;

  if (parsed.status === "ambiguous") {
    // Recognized as scheduling but not safely resolvable — ask, don't guess.
    return {
      type: "text",
      content: clarificationFor(parsed.reason, lang, parsed.detail),
    };
  }
  if (parsed.status !== "resolved") return null;

  // Almost always one call; a timer with an earlier warning is two (Android
  // takes one duration per timer). The LAST call is the primary one and carries
  // the confirmation describing the whole request.
  const calls = intentToToolCalls(parsed.intent, now, lang);
  const primary = calls[calls.length - 1];

  if (toolRequiresConfirmation(primary.tool, confirmEnabled)) {
    // Confirm-gated tools are never compound — only timers are, and timers are
    // not gated — so handing the single proposed call to the UI is exact.
    // The card asks; it does not claim (BUGS #123).
    return {
      type: "pending_tool_call",
      tool: primary.tool,
      parameters: primary.parameters,
      message: primary.wording.pending,
      wording: primary.wording,
    };
  }

  // Run them in order (warning first, so a failure to set it surfaces before
  // the user is told both are set). Report the first failure if there is one:
  // claiming success for a pair where half of it didn't happen is worse than a
  // slightly noisier message.
  let failure: ToolCallResult | null = null;
  let last: ToolCallResult | null = null;
  const grounding = parserGrounding(reading.text, lang);
  for (const call of calls) {
    last = await dispatchGated(call.tool, call.parameters, lang, grounding, lock);
    if (!last.success && !failure) failure = last;
    // Held by the lock policy: nothing ran, and nothing after it may run either.
    if (last.lockEscalation) break;
  }

  // Worded from the result: a failure (or a call held by the lock policy) never reads as done.
  const result = failure ?? last!;
  return {
    type: "tool_call",
    tool: primary.tool,
    parameters: primary.parameters,
    message: outcomeText(primary.wording, result, lang),
    wording: primary.wording,
    result,
  };
}


/**
 * Tool routing, between the deterministic layers and the chat model.
 *
 * A specialized router model — whichever backend the user selected in Settings —
 * classifies the request and proposes a tool. When LODNARB can admit that proposal,
 * the action runs and **no chat model is loaded or generated from**. That is the
 * point of the whole lane: not loading a multi-billion-parameter model to set a
 * timer.
 *
 * ESCALATION IS THE DEFAULT, AND THAT IS THE FAIL-CLOSED DIRECTION
 *
 * `null` means "the model route, unchanged". Everything except a dispatchable
 * `act` returns null:
 *
 *   `chat`         the router says this is conversation. The chat model handles it.
 *   `ask`          LODNARB REFUSED to act — a missing slot, or an argument the
 *                  request contains nothing to have come from.
 *   `unavailable`  no host, no hosted engine, nothing loaded.
 *   `error`        it ran and failed, or named a tool this build cannot dispatch.
 *
 * `ask` escalating rather than ending the turn is the one worth justifying,
 * because it looks like discarding information. It follows the project's own
 * stated asymmetry, recorded with the evaluation metrics in the router contract
 * under docs/: **a false executable action costs the user something real; an
 * unnecessary escalation to the chat model costs a little latency.** So a refused
 * proposal hands the turn to the
 * larger model, which has the whole conversation, the memories and a system prompt
 * that already tells it to ask when a required parameter is ambiguous. A canned
 * "you didn't say when" from a tiny classifier would be a worse answer than the
 * one the chat model is about to give, and it would make every router false
 * negative a visible dead end.
 *
 * The consequence is that this layer can only ever SAVE a model call. It cannot
 * produce an answer the model path would not have produced, and it cannot turn a
 * working turn into a refusal.
 *
 * WHAT IT DOES NOT DO
 *
 * No dispatcher of its own. An admitted call goes through `dispatchToolCall` —
 * the same function the model route and the deterministic scheduler use, with the
 * same parameter normalization, the same confirmation gate and the same grounding
 * guard. There is no backend-specific execution path and nowhere to add one:
 * `RouterDecision` carries a tool name and parameters, and which engine produced
 * them is diagnostics by the time it arrives here.
 *
 * `{ source: "model" }` provenance is deliberate. A routed value is a model's
 * value, so `ungroundedTemporalValue` runs on it again at the dispatch boundary.
 * The router's screen already checked every required argument; this checks the
 * temporal ones a second time, independently. Two checks on the values that arm a
 * real device alarm is the arrangement, not redundancy.
 *
 * READ/QUERY TOOLS ESCALATE
 *
 * `search_contacts`, `get_calendar_events`, `query_document` and `get_time` return
 * DATA, and turning data into a sentence needs a language model. The query loop
 * that does it lives in the model route and owns the second generation, so a
 * routed read is handed there rather than reimplemented. The router saves nothing
 * on those turns, and pretending otherwise would mean a second query loop.
 */
async function tryRoutedToolCall(
  userText: string,
  lang: Language,
  // The turn's instant. THE SAME ONE the deterministic layers resolved against and
  // the message is persisted with — not a second reading of the clock.
  //
  // Router protocol 3 requires it: the request carries a frozen `referenceTime` and
  // `timeZone` so that nothing downstream — not the host, not the engine, not a
  // queued call resolved minutes after the turn it belongs to — reads a clock of its
  // own. Passing `sentAt` rather than capturing one here is the whole point: a
  // second `new Date()` in this function would be a second answer to a question the
  // turn has already answered, and it would drift from the timestamp the message is
  // stored with by however long the deterministic layers took.
  sentAt: Date,
  confirmEnabled: boolean,
  lock: LockGate | null,
  // What the lane did, for the message's producer record — filled in whether or not the lane
  // finishes the turn, because "the router was consulted and escalated" is itself the fact a
  // model answer's debug view needs.
  notes: ProducerNotes,
): Promise<OrchestratorResponse | null> {
  // Synchronous, and false in every default build. Checked here rather than
  // relying on routeRequest so a build that cannot route pays no promise, no IPC
  // and no database read per message.
  if (!routerHostPresent()) return null;

  const routingStarted = Date.now();
  let decision;
  try {
    decision = await routeRequest(
      { text: userText, temporal: captureRouterTemporalContext(sentAt) },
      { lang },
    );
  } catch (err) {
    // A throw from the routing lane must not cost the user their turn. The model
    // route is still there and is what they would have got anyway.
    console.warn("[Orchestrator] Router lane threw; falling through to the model:", err);
    notes.router = { invoked: true, outcome: "error", threw: true, durationMs: Date.now() - routingStarted };
    return null;
  }
  const invocation = routerInvocationFrom(decision, Date.now() - routingStarted);
  notes.router = invocation;

  if (decision.outcome !== "act" || !decision.call) {
    if (__DEV__) {
      console.log(
        `[Router] ${decision.diagnostics.backend} → ${decision.outcome}` +
          `${decision.reason ? `: ${decision.reason}` : ""} (escalating to the model)`,
      );
    }
    return null;
  }

  const { tool, parameters } = decision.call;

  // On the lock screen, a tool the lock policy holds stops HERE — before contact resolution,
  // whose sentences can name people, and before any confirmation card.
  const held = lock ? lockHeld(tool, lock, lang) : null;
  if (held) {
    notes.action = { tool, status: "held_by_lock" };
    return held;
  }

  // Intent admission (BUGS #119), the same test the deterministic parser applies before it
  // reads any value: a scheduling proposal on a message that does not ASK for scheduling —
  // "the timer said 10 minutes", a quotation, a story — is not dispatched. It escalates, so
  // the model route decides, and that route admits a scheduling call only on the parser's
  // authority. Without this the router lane would be the one path where vocabulary alone
  // could start a real timer.
  if (TOOL_FAMILY[tool] && !asksForScheduling(userText, lang)) {
    console.warn(`[Router] not dispatching ${tool}: the message does not ask for a scheduling action`);
    if (invocation.invoked) invocation.escalation = "not_requested";
    return null;
  }

  // Needs prose, and prose needs the chat model. See the header.
  if (toolReturnsData(tool)) {
    if (__DEV__) {
      console.log(`[Router] ${tool} returns data; escalating to the model for the answer`);
    }
    if (invocation.invoked) invocation.escalation = "returns_data";
    return null;
  }

  // The proposal line is built from LODNARB's OWN tool registry, not from anything
  // the router wrote. A router emits a tool and arguments; it is not asked to
  // author the sentence a user reads before approving an action. A ~100M-parameter
  // classifier asked for one is exactly how a confirmation prompt ends up
  // describing something the call does not do.
  // Built from the call's own arguments (./action-wording), falling back to the registry's
  // description, so the card names what will actually run.
  const wording = actionWording(tool, parameters, lang, new Date());

  if (toolRequiresConfirmation(tool, confirmEnabled)) {
    // Does the target name one person? Asked before the card is built, for the
    // reason `lib/orchestrator/contact-target.ts` gives: a Confirm button for a
    // contact LODNARB cannot resolve asks the user to approve a choice nobody has
    // made. Only inside the gate — with confirmation off there is no card to
    // withhold and the launch refuses the same value with the same sentence.
    const unresolved = await unresolvedContactTarget(tool, parameters, lang);
    if (unresolved) {
      console.warn(`[Router] withholding ${tool}: ${unresolved.reason}`);
      notes.action = { tool, status: "refused" };
      return { type: "text", content: unresolved.message };
    }
    // Don't touch the device. The store shows Confirm/Cancel and dispatches via
    // executeToolCall, exactly as it does for a model-proposed action.
    return { type: "pending_tool_call", tool, parameters, message: wording.pending, wording };
  }

  const result = await dispatchGated(tool, parameters, lang, {
    source: "model",
    utterance: userText,
    lang,
  }, lock);

  return { type: "tool_call", tool, parameters, message: outcomeText(wording, result, lang), wording, result };
}

/**
 * The router lane's part of a message's producer record, from the decision it returned.
 *
 * Enumerations, the host's own engine name and timings only — never the router's raw output or
 * its reason prose. Assigning the decision's `outcome` and `refusal` into the record's own types
 * is also the compile-time check that the record can store every value the router can produce. The router's ARTIFACT is not named: the decision does not carry it, and
 * reading the configured slot instead would name what was selected rather than what ran.
 */
function routerInvocationFrom(decision: RouterDecision, durationMs: number): RouterInvocation {
  // Read tolerantly: this is a record of the decision, and a decision with a thinner
  // diagnostics block than this build expects must still route the turn rather than throw.
  const d: Partial<RouterDecision["diagnostics"]> = decision.diagnostics ?? {};
  const verdict = d.verdicts?.[0];
  const t: Partial<RouterDecision["diagnostics"]["transport"]> = d.transport ?? {};
  const engine = d.engine ?? t.engine;
  // A placeholder id (a stored choice this build does not carry) is not a selection.
  const named = !decision.backendPlaceholder;
  return {
    invoked: true,
    ...(named && decision.backend ? { backend: decision.backend } : {}),
    ...(named && d.backendLabel ? { backendLabel: d.backendLabel } : {}),
    ...(engine ? { engine } : {}),
    ...(t.code ? { code: t.code } : {}),
    outcome: decision.outcome,
    ...(verdict
      ? {
          proposedTool: verdict.call.tool,
          admitted: verdict.admitted,
          ...(verdict.refusal ? { refusal: verdict.refusal } : {}),
        }
      : {}),
    durationMs,
    ...(t.roundTripMs === undefined ? {} : { roundTripMs: t.roundTripMs }),
    ...(t.nativeMs === undefined ? {} : { nativeMs: t.nativeMs }),
    ...(t.queuedMs === undefined ? {} : { queuedMs: t.queuedMs }),
  };
}

/**
 * What the turn's layers noted for its producer record as it ran. Filled at the point that
 * knows — the deterministic layer that answered, the router decision, an action held or refused
 * before it could be dispatched — and read once, by `processMessage`.
 */
interface ProducerNotes {
  layer?: DeterministicLayer;
  router: RouterInvocation;
  action?: ProducerAction;
}

/**
 * What a deterministic layer produced, and whether it is the end of the turn.
 *
 * The distinction is the whole point of this type. A deterministic layer can
 * return prose for two completely different reasons — here is your answer, or
 * I need one more thing from you — and `OrchestratorResponse` renders both as
 * `{ type: "text" }`. The assistant surface has to tell them apart: an ANSWER
 * is a finished turn that speaks and gets out of the way, while a QUESTION
 * must keep the surface open with an Answer button and remember what to resume.
 *
 * Conflating the two is a bug this project has now shipped twice. The first
 * time, a chat answer was filed as a clarification and prepended to the next
 * invocation. The second time, "What time is it in Norway?" — a completed
 * deterministic answer — was filed the same way, so the NEXT invocation
 * ("What time is it in the United States?") was really asked as both questions
 * at once, inherited the previous turn's session, and ended up in the model and
 * then in the wrong chat. `resume` being present or absent is now the only
 * thing that decides, and it is set at the point that knows.
 */
export interface DeterministicResult {
  response: OrchestratorResponse;
  /**
   * Present ONLY when `response` is a question the user still owes an answer
   * to. Its value is the text a follow-up is appended to — the original
   * utterance for a scheduling clarification, or the world-time question with
   * the ambiguous place removed ("what time is it in" + "Chicago").
   */
  resume?: string;
  /**
   * Present only for a scheduling question the user may ANSWER: the parser's
   * own record of the request it recognized and the slot it is missing. Absent
   * for a compound request and for an utterance that negated or withdrew what
   * it mentioned. Thread chat holds it per conversation, and it is the only
   * thing a later reply may complete (see ./pending-clarification).
   */
  clarification?: SchedulingClarification;
  /** Which layer answered. For the message's producer record; see ./message-producer. */
  layer: DeterministicLayer;
  /**
   * What the scheduling layer actually read, when it answered: the utterance itself, or for a
   * continuation the original request completed by the answer. What a conversation written
   * for this turn records as the request.
   */
  input?: string;
  /**
   * How the scheduling parser read the turn, when the scheduling layer answered. Diagnostic
   * only (the event log, G24): enumerations, never text, and nothing decides on it.
   */
  scheduling?: SchedulingReadingSummary;
}

/** A content-free summary of one scheduling reading, for the diagnostic event log. */
export interface SchedulingReadingSummary {
  basis: SchedulingAuthority["basis"];
  status: ScheduleParse["status"];
  reason?: string;
  family?: string;
  /** Whether a pending clarification was offered to the reading. */
  pendingOffered: boolean;
}

function summarizeReading(reading: SchedulingReading, pendingOffered: boolean): SchedulingReadingSummary {
  const p = reading.parsed;
  return {
    basis: reading.basis,
    status: p.status,
    ...(p.status === "ambiguous" ? { reason: p.reason, ...(p.family ? { family: p.family } : {}) } : {}),
    ...(p.status === "resolved" ? { family: familyOfParse(p) ?? undefined } : {}),
    pendingOffered,
  };
}

/**
 * Everything LODNARB can answer WITHOUT a model, in the order it is tried.
 *
 * Four layers, each of which either answers or steps aside:
 *
 *   1. abandonment — "…actually, cancel". A withdrawn request must not be
 *      acted on by anything downstream, so this runs before routing rather
 *      than inside it. Dictation has no backspace; see scheduling/cancellation.
 *   1b. explicit provider — "Ask ChatGPT …", "Open ChatGPT Voice". The user
 *      named the destination, so no model decides it, and "Ask ChatGPT to set
 *      an alarm" is the user's request FOR ChatGPT rather than a scheduling
 *      command. Runs only for a caller that says who owns the turn (`handoff`);
 *      see lib/frontier-handoff. An unknown name steps aside.
 *   2. scheduling — timers, alarms, reminders, events. Resolves from the
 *      user's own tokens or asks; never invents a value.
 *   3. world time — "what time is it in Norway". The device has the IANA tz
 *      database; asking a 4B model to recall UTC offsets is how you get
 *      confident wrong answers, and it used to decline the question outright.
 *
 * Null means none of them applied and the utterance belongs to the model.
 */
export async function tryDeterministicAnswer(
  userText: string,
  lang: Language,
  now: Date,
  confirmEnabled: boolean,
  // The clarification this conversation (or assistant interaction) is waiting on, if any.
  // Thread chat and the assistant surface both pass one; world-time questions, which have no
  // structured clarification, still resume through `resume`.
  pending: SchedulingClarification | null = null,
  // Who owns this turn, for an explicit provider handoff. Absent = that layer
  // does not run (it holds per-owner pending state, so an anonymous caller
  // cannot use it).
  handoff: HandoffOrigin | null = null,
  // A lock-screen turn. Scheduling dispatches ask the lock policy; a provider handoff the
  // user has set to require unlock is not even held while locked.
  lock: LockGate | null = null,
): Promise<DeterministicResult | null> {
  const marker = abandonmentMarker(userText, lang);
  if (marker) {
    // Terminal. Nothing parses, nothing dispatches, no model is loaded — the
    // user has said to drop it, and the rest of the transcript is the request
    // they dropped. No resume: there is nothing left to finish.
    return { response: { type: "text", content: abandonmentAcknowledgement(lang) }, layer: "abandonment" };
  }

  if (handoff) {
    // Launching another app is held while locked by the executor itself (its floor is
    // defer_until_unlock). A stricter user choice — require unlock — means no pending request
    // is created at all until the user has unlocked.
    if (lock && resolveLockPolicy("provider_handoff", lock.overrides).policy === "require_unlock"
      && await isExplicitProviderCommand(userText)) {
      const escalation: LockEscalation = { capability: "provider_handoff", policy: "require_unlock", tool: null };
      return { response: { type: "text", content: lockRefusalMessage(lang), lockEscalation: escalation }, layer: "lock_policy" };
    }
    const h = await tryExplicitProviderHandoff(userText, lang, handoff);
    if (h) {
      // A finished deterministic answer, never a clarification: a confirmation
      // is held by the handoff service under its own id and owner, not as a
      // `resume` that the next utterance would be glued onto.
      return {
        response: {
          type: "text",
          content: h.message,
          handoff: { status: h.status, pendingId: h.pendingId, awaitingConfirmation: h.awaitingConfirmation },
        },
        layer: "provider_handoff",
      };
    }
  }

  const reading = readScheduling(userText, lang, now, pending);
  const scheduled = await tryDeterministicScheduling(reading, lang, now, confirmEnabled, lock);
  if (scheduled) {
    // The parser's only prose is a clarification question, and a follow-up
    // completes the ORIGINAL utterance ("set an alarm tomorrow at four" + "pm").
    const scheduling = summarizeReading(reading, pending !== null);
    const input = reading.text;
    if (scheduled.type !== "text") return { response: scheduled, layer: "scheduling", scheduling, input };
    const clarification = clarificationToHold(reading.text, reading.parsed, lang);
    return {
      response: scheduled,
      layer: "scheduling",
      scheduling,
      input,
      resume: reading.text,
      ...(clarification ? { clarification } : {}),
    };
  }

  const timeAnswer = answerIfTimeQuestion(userText, lang, now, deviceZone());
  if (timeAnswer) {
    if (timeAnswer.status === "resolved") {
      // A finished answer. Nothing is pending, and nothing may be carried into
      // the next invocation.
      return { response: { type: "text", content: timeAnswer.text }, layer: "world_time" };
    }
    return {
      response: { type: "text", content: timeAnswer.question },
      layer: "world_time",
      // The question minus the ambiguous place, so "Chicago" completes it.
      // Absent for the forms that cannot be rewritten that way.
      resume: timeAnswer.resume,
    };
  }

  return null;
}

/**
 * The deterministic layers, and nothing else. Returns null when none applies.
 *
 * This exists because the assistant surface must be able to ask "is this a
 * timer?" without any chance of starting a generation. It used to ask by
 * calling processMessage and treating the "No model loaded" error as "not
 * scheduling" — which held only while no model was resident. Once one WAS
 * loaded (any warm process, which is the normal case), that same call ran a
 * full chat turn instead: the answer came back as `type: "text"`, which the
 * assistant reads as the parser's own clarification question. Everything
 * downstream then went wrong at once — the answer was shown unrendered, the
 * utterance was stored as a pending clarification and prepended to the NEXT
 * invocation, and that invocation inherited the previous turn's session. One
 * ambiguous return value, four bugs.
 *
 * There is no ambiguity here: a result means a deterministic layer handled it
 * (and `resume` says whether it finished or asked), null means none did. Model
 * involvement is the caller's decision.
 */
export async function processDeterministic(
  userText: string,
  lang: Language,
  sentAt: Date = new Date(),
  // The assistant invocation this utterance belongs to. An explicit provider
  // handoff held for confirmation is owned by it, so a later invocation can
  // never answer an earlier one's question.
  assistOwner: string | null = null,
  // The lock-screen surface. See ProcessOptions.lockScreen.
  lock: LockGate | null = null,
  // The scheduling question this assistant interaction is waiting on (BUGS #110). A reply is
  // read by the parser's own answer reader, exactly as thread chat reads one; anything that
  // is not an answer is read as a new request.
  pending: SchedulingClarification | null = null,
): Promise<DeterministicResult | null> {
  const startedAt = Date.now();
  let confirmEnabled = true;
  try {
    confirmEnabled = (await getConfig("confirm_destructive_actions")) !== "false";
  } catch (err) {
    console.warn("[Orchestrator] Failed to read the confirmation setting:", err);
  }
  const result = await tryDeterministicAnswer(userText, lang, sentAt, confirmEnabled, pending, {
    surface: "assist",
    conversationId: assistOwner,
    messageId: null,
  }, lock);
  if (!result) return null;
  // The same producer record processMessage attaches, so a turn the assistant surface later
  // writes into a conversation says what thread chat would: deterministic, which layer, the
  // action, and that the router was not consulted (this path never reaches the router lane).
  const producer = producerFor(
    "deterministic",
    result.response,
    { router: { invoked: false }, layer: result.layer },
    startedAt,
    Date.now(),
  );
  return producer
    ? { ...result, response: { ...result.response, producer } as OrchestratorResponse }
    : result;
}

/**
 * The user-facing text of a response, for the turn trace.
 *
 * Every variant has exactly one string the user reads; which field it is
 * differs, and the trace records that field rather than a stringified object,
 * because "what was rendered" is the question it answers.
 */
function renderedText(response: OrchestratorResponse): string {
  switch (response.type) {
    case "text":
      return response.content;
    case "tool_call":
    case "pending_tool_call":
      return response.message;
    case "error":
      return response.error;
  }
}

/**
 * One user turn, traced.
 *
 * A thin shell around {@link runTurn} so that EVERY return path — the
 * deterministic layers, the router lane, the no-model error, each of the model
 * route's many returns, and a throw — closes the turn with what it rendered.
 * Instrumenting the returns individually is how a path gets missed, and a
 * missed path is a turn whose passes get attributed to the next one.
 *
 * The trace is process-local and never reaches the model; see ./turn-trace.
 */
export async function processMessage(
  userText: string,
  history: Message[],
  lang: Language,
  onToken?: (token: string) => void,
  onStreamReset?: () => void,
  sentAt: Date = new Date(),
  options: ProcessOptions = {},
): Promise<OrchestratorResponse> {
  const surface: EngineSurface = options.assistMode ? "assist" : "chat";
  beginTurn({
    surface,
    conversationId: options.conversationId ?? null,
    userMessageId: options.messageId ?? null,
    userText,
  });
  let rendered: { response: OrchestratorResponse; source: RenderSource } | null = null;
  const notes: ProducerNotes = { router: { invoked: false } };
  const startedAt = Date.now();
  try {
    rendered = await runTurn(userText, history, lang, onToken, onStreamReset, sentAt, options, notes);
    const producer = producerFor(rendered.source, rendered.response, notes, startedAt, Date.now());
    return producer ? ({ ...rendered.response, producer } as OrchestratorResponse) : rendered.response;
  } finally {
    // A null `rendered` means the turn threw: the trace then shows a turn whose
    // passes ran and which rendered nothing, which is the honest record.
    finishTurn(
      surface,
      rendered
        ? {
            kind: rendered.response.type,
            content: renderedText(rendered.response),
            source: rendered.source,
          }
        : null,
    );
  }
}

/**
 * The message's producer record, from the layer that rendered it and what the layers noted.
 *
 * Null for an `error`: a turn that produced no answer has no message to attach it to, exactly as
 * it has no `generation`. Every other render source after the router lane is reached only by a
 * turn whose chat model ran, so it is a model producer.
 */
function producerFor(
  source: RenderSource,
  response: OrchestratorResponse,
  notes: ProducerNotes,
  startedAt: number,
  finishedAt: number,
): MessageProducer | null {
  if (response.type === "error") return null;
  const kind: ProducerKind =
    source === "deterministic"
      ? "deterministic"
      : source === "router-lane"
        ? "router"
        : source === "remote-plan"
          ? "remote_model"
          : "local_model";
  const visible: VisibleResultSource =
    response.type === "tool_call"
      ? "tool_receipt"
      : response.type === "pending_tool_call"
        ? "confirmation_card"
        : source === "model-prose" || source === "remote-plan"
          ? "model_prose"
          : source === "tool-result"
            ? "tool_receipt"
            : "lodnarb_text";
  const action = notes.action ?? actionFromResponse(response);
  return {
    v: MESSAGE_PRODUCER_VERSION,
    kind,
    ...(kind === "deterministic" && notes.layer ? { layer: notes.layer } : {}),
    router: notes.router,
    ...(action ? { action } : {}),
    visible,
    startedAt,
    finishedAt,
  };
}

/** The action a response itself carries, when no layer noted a more specific one. */
function actionFromResponse(
  response: Exclude<OrchestratorResponse, { type: "error" }>,
): ProducerAction | undefined {
  switch (response.type) {
    case "tool_call":
      return {
        tool: response.tool,
        status: response.result.lockEscalation ? "held_by_lock" : response.result.success ? "executed" : "failed",
        ...(!response.result.success && response.result.errorCode ? { failure: response.result.errorCode } : {}),
      };
    case "pending_tool_call":
      return { tool: response.tool, status: "awaiting_confirmation" };
    case "text":
      return response.lockEscalation?.tool
        ? { tool: response.lockEscalation.tool, status: "held_by_lock" }
        : undefined;
  }
}

/**
 * One pass's channel split, as the trace records it.
 *
 * Lengths and a marker name only — never the reasoning text. See
 * `TurnPassChannels`: the questions the screen answers are "did it reason",
 * "how much" and "was the payload kept out of the prose", and persisting
 * chain-of-thought to answer them would be collecting it for no reason.
 */
function channelsForTrace(channels: OutputChannels): TurnPassChannels {
  const protocol = channels.protocol;
  return {
    reasoning: channels.reasoning !== null,
    ...(channels.reasoning === null ? {} : { reasoningChars: channels.reasoning.length }),
    ...(channels.reasoningMarker === null
      ? {}
      : { reasoningMarker: channels.reasoningMarker }),
    reasoningOpen: channels.reasoningOpen,
    protocol: !protocol
      ? "none"
      : protocol.call
        ? "complete"
        : protocol.defect === "unparseable"
          ? "unparseable"
          : "incomplete",
    ...(protocol ? { protocolChars: protocol.raw.length } : {}),
    proseChars: channels.prose.length,
    // Always true when a payload was found, because the classifier withholds
    // it up front rather than rendering it and erasing it afterwards. Recorded
    // explicitly so a regression is visible rather than inferred.
    protocolHidden: protocol !== null,
  };
}

/**
 * Which CHANNEL the text the user ended up reading came from.
 *
 * `OrchestratorResponse.type` cannot answer this: `{ type: "text" }` is model
 * prose on one path, a guard's refusal sentence on another, a loop-protection
 * message on a third and a canned "could not phrase an answer" on a fourth.
 * Recorded per turn so a wrong answer can be traced to the layer that wrote
 * it instead of being assumed to be the model's.
 */
type RenderSource =
  | "deterministic"
  | "router-lane"
  /** A remote ChatGPT-plan turn (completed, partial or failed). No local model ran. */
  | "remote-plan"
  | "no-model"
  /** Another surface owns the engine; nothing was generated. See engine-owner. */
  | "engine-busy"
  /** The conversation's requested model could not be made resident. */
  | "thread-routing-refused"
  /** The user stopped THIS turn while its model was being prepared. */
  | "stopped-before-generation"
  | "model-prose"
  | "tool-result"
  | "tool-confirmation"
  | "guard-refusal"
  | "loop-protection"
  | "protocol-failure"
  | "turn-failure";

/**
 * The session state the next generation on the loaded lane will run against.
 *
 * Read BEFORE the generation, because the decision is what the backend is
 * about to act on; reading afterwards would report the state the pass itself
 * established. Returns undefined on a lane with no retained conversation
 * (llama.rn), where there is nothing to report and `0`/"none" would be a claim.
 */
function sessionScopeForTrace(
  conversationId: string | null,
  request?: { requireFullRender?: boolean },
): TurnPassSessionScope | undefined {
  // Wrapped, and the catch is load-bearing rather than defensive habit: this is
  // instrumentation, and a diagnostics read must never be able to cost the user
  // an answer. Everything inside is a pure state read today, so a throw here
  // means an engine or scope module that is not what this build expects — which
  // is worth a log and an absent trace field, never a failed turn.
  try {
    const backend = loadedBackendId();
    if (backend !== "qualcomm_npu" && backend !== "geniex_llama_cpp") return undefined;
    // Both lanes are asked the same way, with the same request, so the trace
    // records the decision the backend is about to take rather than an
    // approximation of it. The decision is pure with respect to the scope's
    // state, so asking costs nothing and changes nothing.
    const decision = genieXScopeDecision(
      backend,
      conversationId,
      request?.requireFullRender ? { requireFullRender: true } : undefined,
    );
    const held = genieXScopeSnapshot();
    return {
      backend,
      rule: decision.rule,
      reset: decision.reset,
      dirty: held.dirty,
      ...(held.dirtyReason === null ? {} : { dirtyReason: held.dirtyReason }),
      historyTrimmed: held.historyTrimmed,
      turnsHeld: held.turnsHeld,
      reason: `${decision.reason} Session holds: ${describeScope(held)}.`,
    };
  } catch (err) {
    console.warn("[Orchestrator] Could not read the session scope for the trace:", err);
    return undefined;
  }
}

async function runTurn(
  userText: string,
  history: Message[],
  lang: Language,
  onToken?: (token: string) => void,
  // Read/query tools generate twice (detect the tool, then answer from its
  // data). This clears the streamed tool-call JSON before the answer streams,
  // so the user sees a clean reply instead of "JSON…answer".
  onStreamReset?: () => void,
  // The instant this turn's time context renders from. Callers that persist
  // the message pass its createdAt so the live render and every future
  // history replay come from the SAME instant — byte-identical by
  // construction, which is the KV-cache invariant. Defaults to now.
  sentAt: Date = new Date(),
  // Assist mode: the system-assistant surface, which is spoken aloud and has
  // no room for thinking-out-loud. Turns OFF the model's reasoning pass at
  // generation time (the runtime's own switch, not a post-hoc strip) and keeps
  // the answer short. Ordinary chat passes nothing and is unchanged.
  options: ProcessOptions = {},
  // Filled as the turn runs; read by processMessage for the message's producer record.
  notes: ProducerNotes = { router: { invoked: false } },
): Promise<{ response: OrchestratorResponse; source: RenderSource }> {
  // Which surface this turn belongs to. The one derivation, read from the one
  // thing that distinguishes them, and used for both the trace key and the
  // engine claim so the two cannot disagree about whose turn this is.
  const surface: EngineSurface = options.assistMode ? "assist" : "chat";

  // Which layer wrote the sentence the user reads. Assigned where the response
  // is built, not inferred afterwards — see RenderSource.
  const out = (
    response: OrchestratorResponse,
    source: RenderSource,
  ): { response: OrchestratorResponse; source: RenderSource } => ({ response, source });

  // Tool accounting for THIS turn, and nothing wider. A fresh ledger per turn
  // is what keeps "the same tool again" from being refused on the next
  // message, which is the most ordinary thing in the product. See ./tool-loop.
  const loop: ToolLoopLedger = createToolLoopLedger();

  // The confirmation setting gates both routes below (default ON for safety).
  let confirmEnabled = true;
  try {
    confirmEnabled = (await getConfig("confirm_destructive_actions")) !== "false";
  } catch (err) {
    console.warn("[Orchestrator] Failed to read the confirmation setting:", err);
  }

  // The deterministic layers first — before the model-loaded check, so a
  // timer, an alarm or a world-clock question still works while a model is
  // downloading or failed to load, and an abandoned utterance stops here.
  // The scheduling question this conversation is waiting on, TAKEN: whatever
  // this turn turns out to be, that question is now answered, re-asked or
  // dropped. Thread chat only, and only this conversation's — the assistant
  // surface resumes through `resume`, and a pending question is never shared
  // between threads.
  const conversationId = options.conversationId ?? null;
  const pending =
    surface === "chat" && conversationId ? takeClarification(conversationId) : null;

  // A lock-screen turn. See ProcessOptions.lockScreen.
  const lock = options.lockScreen ?? null;

  // Local thread chat only: a remote plan thread sends its own prompt and keeps LODNARB's layers.
  const writing =
    surface === "chat" && !lock && !options.remotePlan ? (options.writing ?? null) : null;

  const deterministic = writing
    ? null
    : await tryDeterministicAnswer(
        userText,
        lang,
        sentAt,
        confirmEnabled,
        pending,
        { surface, conversationId, messageId: options.messageId ?? null },
        lock,
      );
  if (deterministic) {
    // A question the user may answer is remembered for THIS conversation, as
    // the parser's own record of their request — never as transcript.
    if (deterministic.clarification && surface === "chat" && conversationId) {
      holdClarification(conversationId, deterministic.clarification, options.messageId ?? null);
    }
    notes.layer = deterministic.layer;
    return out(deterministic.response, "deterministic");
  }

  // What may authorize a scheduling call the MODEL proposes this turn: only the
  // parser's recognition of the user's request (see handleToolCall).
  // A remote ChatGPT-plan conversation. Branches here: after LODNARB's own deterministic layers,
  // before the router lane (which may load a local router model) and before anything that
  // reads private context or touches the local engine. See ProcessOptions.remotePlan.
  if (options.remotePlan && surface === "chat" && !lock) {
    return out(await options.remotePlan({ userText, history, onToken }), "remote-plan");
  }

  const schedulingAuthority = schedulingAuthorityForTurn(userText, lang, sentAt, pending);
  // What the deterministic layer saw this turn, for the WORDING of an unrequested-action refusal
  // only (BUGS #118): a reply that did not answer this conversation's own question must not be
  // told it never asked. Structural facts, no text; it cannot admit anything.
  const refusalEvidence: UnrequestedEvidence = {
    pending: pending ? { family: pending.family, reason: pending.reason } : null,
    withheld: withholdsRequest(userText, lang),
  };

  // Tool routing, before the model and before the model-loaded check — a routed
  // action must work while a chat model is downloading, failed to load, or was
  // never installed. Null means the model route, unchanged; see the header.
  const routed = writing
    ? null
    : await tryRoutedToolCall(userText, lang, sentAt, confirmEnabled, lock, notes);
  if (routed) return out(routed, "router-lane");

  // With a `prepareEngine` the model may legitimately not be resident yet —
  // an overridden thread loads its own target inside the claim below — so the
  // same check is made there, after preparation, instead of here.
  if (!options.prepareEngine && !isLoaded()) {
    return out({ type: "error", error: "No model loaded" }, "no-model");
  }

  // Fetch relevant memories and knowledge files for context injection.
  // Never on a lock-screen turn: private context is kept out of the prompt, not filtered out
  // of the answer.
  const userTexts = lock ? [] : history.filter((m) => m.role === "user").map((m) => m.content);
  let memoriesBlock: string | null = null;
  let knowledgeBlock: string | null = null;
  if (!lock && !writing) try {
    const [m, k] = await Promise.all([
      getMemoriesForPrompt({ conversationId: options.conversationId ?? null, firstMessage: userTexts[0] ?? userText }),
      getKnowledgeForPrompt(),
    ]);
    memoriesBlock = m;
    knowledgeBlock = k;
  } catch (err) {
    console.warn("[Orchestrator] Failed to fetch context:", err);
  }

  // The system prompt is fully STATIC: no date, no time, nothing per-turn.
  // Temporal context, when a message needs it at all, rides in a
  // [Contesto temporale: ...] line on THAT message. History turns render from
  // their stored createdAt and their own text — a pure function of both for a
  // given device timezone, so the replayed history is byte-identical across
  // turns and the whole conversation stays a growing KV-cache prefix. (An OS
  // timezone change re-renders local date fields and costs one re-prefill on
  // the next launch: accepted, rare, bounded — see prompt-builder's header.)
  // It names only the kinds of action that this chat has asked for so far (./prompt-actions).
  const actions = writing ? [] : actionGroupsFor([...userTexts, userText], lang);
  const sections = withEdit(
    writing ? writingSections(lang, writing.kind) : promptSections(lang, memoriesBlock, knowledgeBlock, actions),
    // It may hold private words, like the memories.
    lock ? null : options.prompt, lang);
  const stablePrefix = joinSections(writing ? writing.kind ?? "mixed" : "assistant", sections);

  // Build conversation messages for the LLM
  // "Free" writing can have no instructions at all.
  const messages: CompletionMessage[] = stablePrefix ? [{ role: "system", content: stablePrefix }] : [];

  // Add recent history (anchored sliding window — see historyWindowStart).
  // A lock-screen turn is one-shot whatever the caller passed.
  const recent = lock ? [] : history.slice(historyWindowStart(history.length));
  for (const msg of recent) {
    if (msg.role === "user") {
      messages.push({
        role: "user",
        // The writing prompt does not explain the time note, so it is not added there.
        content: writing ? msg.content : annotateUserMessage(lang, new Date(msg.createdAt), msg.content),
      });
    } else if (msg.role === "assistant") {
      // A deterministic failure bubble is LODNARB's own record that the turn
      // produced NO answer (see Message.failure). It is not model output, so it
      // is not replayed as an assistant turn: doing that would put prose LODNARB
      // wrote into the KV prefix as something the model had said, and would
      // change the prompt of every turn after a failure. Skipping it keeps the
      // next turn's prompt byte-identical to the one it built when a failed
      // turn left no bubble at all, which is what makes the recovery behaviour
      // observed on device unchanged by this bubble existing.
      if (msg.failure) continue;
      // The same for a ChatGPT-plan failure bubble. A plan answer that streamed partial text
      // keeps that text and is replayed like any other assistant message.
      if (msg.planFailure && !msg.content.trim()) continue;
      // Earlier thinking is not sent again. It filled the context, and a template that wants it
      // is only there for the tool calls of one turn, which these stored messages are not.
      let content = withoutThinking(msg.content);
      // Append tool result so the LLM can see what happened in follow-up turns
      if (msg.toolCall && msg.toolResult) {
        try {
          const call = JSON.parse(msg.toolCall);
          const result = JSON.parse(msg.toolResult);
          const status = result.success ? "success" : "failed";
          content += `\n[Tool: ${call.tool} → ${status}${result.error ? ": " + result.error : ""}]`;
        } catch {
          // corrupted JSON — skip annotation
        }
      }
      if (content) messages.push({ role: "assistant", content });
    }
  }

  // Add the current user message — with this turn's time context only if the
  // user put something temporal in it. Whether they did also decides for the
  // synthetic turns below, which belong to this same utterance.
  const turnIsTemporal = needsTimeContext(userText, lang);
  messages.push({
    role: "user",
    content: writing ? userText : annotateUserMessage(lang, sentAt, userText),
  });

  // The provenance of THIS turn, accumulated as it runs.
  //
  // Every `generate` below hands back the record its own lane filed
  // (`CompletionResult.run`), and the turn keeps the LAST one — the generation
  // that produced the text the user ends up reading. A turn is usually one
  // generation; a read/query tool is two (detect the tool, then answer from its
  // data) and a malformed-JSON retry is two, and in both cases the first pass
  // produced JSON nobody sees, so describing the turn by it would be wrong.
  //
  // What this must never be is a read of `getLastRun("foreground")` after the
  // fact. That slot is global and mutable: between this turn's generation
  // returning and its message being written, the next turn can start and
  // replace it, and the message would then carry the wrong model entirely.
  // Passing the record by value removes the window rather than narrowing it.
  let turnRun: RunRecord | null = null;
  let turnGenerations = 0;
  let promptParts: PromptParts | undefined;
  const noteRun = (result: { run?: RunRecord }) => {
    turnGenerations++;
    if (result.run) turnRun = result.run;
  };
  /**
   * Set only when a fallback attempt produced this turn's first pass.
   *
   * It stays set for a turn that then generates again (a read/query follow-up,
   * a malformed-JSON retry), and that is correct: those passes run on the
   * session the fallback loaded, so the whole turn was answered by the fallback
   * model. Nothing here decides that — the executor returns the summary only
   * when its own fallback attempt succeeded.
   */
  let turnFallback: FallbackTurnSummary | undefined;
  /** The turn's metadata, or nothing when no generation reported a record. */
  const turnMetadata = (): GenerationMetadata | undefined => {
    if (!turnRun) return undefined;
    // Read at the END of the turn, after every generation, and only when this
    // turn did not open a fallback itself: the question is whether the session
    // that just answered is one a fallback still owns. The claim is keyed by
    // the engine's session serial, so a turn that ran after the primary was
    // reloaded gets nothing — see lib/llm/fallback-session.
    const inherited = turnFallback ? undefined : currentFallbackSessionSummary();
    return generationMetadataFromRun(turnRun, {
      generations: turnGenerations,
      ...(promptParts ? { promptParts: promptParts.parts } : {}),
      ...(turnFallback ? { fallback: turnFallback } : {}),
      ...(inherited ? { fallbackSession: inherited } : {}),
      // The conversation's own model choice, on every turn it applied to —
      // so a message names the routing it ran under, not only the model.
      ...(turnRouting?.threadTargetLabel
        ? { threadRouting: { targetLabel: turnRouting.threadTargetLabel } }
        : {}),
    });
  };


  /**
   * The engine claim, once this turn has one.
   *
   * Null until the acquisition below and after a refusal, which is what makes
   * the release in `finally` conditional: a turn that never took the engine
   * must not be able to release somebody else's hold on it.
   */
  let owner: EngineClaim | null = null;
  /** What `prepareEngine` reported, when the surface supplied one. */
  let turnRouting: Extract<EnginePreparation, { ok: true }> | null = null;

  try {
    // A background memory-extraction pass may still hold the engine lock.
    // Cancel it (it stops the native completion) so this user turn starts
    // immediately instead of waiting for the extraction to finish (ORCH-1).
    // Before the acquisition, because that acquisition PRE-EMPTS a background
    // owner and the native decode has to be told to stop as well.
    cancelExtraction();

    // From here to the end of this function the engine belongs to this turn.
    //
    // Acquired here and not at the top of `processMessage`, deliberately. The
    // deterministic layers, the router lane and the no-model return run no
    // generation at all, and a "set a 30 second timer" spoken into the assist
    // overlay must not be refused because a chat answer is streaming — the
    // engine is not what that turn needs. So ownership begins at the first
    // thing that needs the engine, which is the line below.
    //
    // A refusal is a real answer rather than a queue. Thread chat's own
    // `isGenerating` guard already stops a second chat send; what this adds is
    // the case nothing covered — an assist invocation and a chat turn
    // generating at once, which corrupted the turn trace and the fallback
    // execution log and let either surface's Stop cancel the other's work
    // (`docs/BUGS.md` #43).
    const acquisition = acquireEngine({
      surface,
      conversationId: options.conversationId ?? null,
    });
    if (!acquisition.acquired) {
      return out({ type: "error", error: acquisition.reason }, "engine-busy");
    }
    owner = acquisition.claim;

    // The conversation's requested model, made resident under this turn's
    // claim. See ProcessOptions.prepareEngine and lib/llm/thread-target.ts.
    if (options.prepareEngine) {
      const heldBy = owner;
      const prepared = await options.prepareEngine(heldBy);
      if (!prepared.ok) {
        return out({ type: "error", error: prepared.error }, "thread-routing-refused");
      }
      turnRouting = prepared;
      // A preparation can be a multi-gigabyte load, with the Stop button on
      // screen the whole time. The engine's stop flag is cleared at the start
      // of every `generate`, so a Stop that landed during the load would be
      // forgotten by the very call it was meant to prevent. Asked here, with
      // the turn's own claim, so only THIS turn's user Stop counts — never
      // another surface's, and never a recovery cancellation.
      if (stopRequestedBy(heldBy)) {
        return out(
          { type: "error", error: "Stopped while the model was loading. Nothing was generated." },
          "stopped-before-generation",
        );
      }
      if (!prepared.primaryUnavailable && !isLoaded()) {
        return out({ type: "error", error: "No model loaded" }, "no-model");
      }
    }

    // Read once for the whole turn, before the first generation: a turn that
    // generates twice (a read/query tool, a malformed-JSON retry) must render
    // both passes the same way, and re-reading between them could pick up a
    // change made mid-turn and re-prefill in the middle of an answer.
    const { thinking: thinkingChoice, ...values } = (options.assistMode ? undefined : options.sampling) ?? {};
    const thinkingMode = await turnThinkingMode({
      suppressed: !!options.assistMode, ...(thinkingChoice === undefined ? {} : { choice: thinkingChoice }),
    });
    const thinkingOptions = {
      ...(thinkingMode === undefined ? {} : { enableThinking: thinkingMode }),
      ...(thinkingMode === false ? {}
        : { thinkingLimit: thinkingChoice === undefined ? DEFAULT_THINKING_LIMIT : thinkingRequest(thinkingChoice).limit }),
    };
    // The assistant surface's output limit, on the same terms: once per turn.
    const chosen = Object.keys(values).length > 0 ? values : undefined;
    // A chat without actions needs no strict JSON, so the model maker's sampling can apply.
    const makerSampling = options.assistMode || actions.length > 0 ? undefined
      : { except: [...Object.keys(values), ...(writing ? ["temperature"] : [])] };
    const firstPassMaxTokens = options.assistMode ? await assistOutputLimit() : CHAT_MAX_TOKENS;
    // Three values, and the third is not a missing one: `null` on the trace
    // means LODNARB sent NOTHING and the model's own template default stood,
    // which is a different fact from having sent `false`.
    noteTurnThinking(surface, thinkingMode === undefined ? null : thinkingMode);

    // Lower temperature than the engine default: this turn must emit clean
    // tool-call JSON, and near-deterministic sampling improves validity and
    // tool-selection consistency without hurting chat quality much (LLM-5).
    //
    // THE one generation in a turn that may fall back, and the only one.
    //
    // A fallback requires positively known ZERO output (see the contract), and
    // the two later passes in this function — the read/query follow-up and the
    // malformed-JSON retry — are reached only because this pass produced text.
    // So they keep calling `generate` directly: a fallback there would be
    // forbidden by the output rule anyway, and routing them through the
    // executor would only add a frozen profile read per pass.
    //
    // A terminal outcome rethrows THIS pass's original error, so the catch at
    // the bottom of this function produces exactly the `{ type: "error" }` it
    // produced before the executor existed.
    // Read before the pass: what the loaded lane is about to do with its
    // retained conversation state. A pass that CONTINUED a session it should
    // have reset is how a previous pass's answer reappears, and it is
    // unreadable after the fact.
    const promptChanged = promptChangedFor(conversationId, stablePrefix);
    const fullRender = promptChanged ? { requireFullRender: true } : undefined;
    const primaryScope = sessionScopeForTrace(conversationId, fullRender);
    // One entry per generation the executor actually ran, in order, each read
    // immediately before that generation on whichever lane was loaded at the
    // time. The LAST one is the pass that produced the text below, which is
    // the attribution the trace used to get wrong: it printed the scope read
    // before the executor started — the PRIMARY lane's — above output a
    // fallback on another lane had generated.
    const attemptScopes: (TurnPassSessionScope | undefined)[] = [];
    // Only a finished pass says which prompt the session holds.
    notePrompt(conversationId, null);
    const attempt = await generateWithFallback(
      {
        messages,
        onToken,
        // One logical user turn. The executor never appends another copy of the
        // message and never writes an assistant turn of its own: both attempts
        // render from this same `messages` array, built once above.
        conversationId: options.conversationId ?? null,
        userMessageId: options.messageId ?? null,
        // LODNARB's own suppression, which wins over any model preference. The
        // executor re-reads the FALLBACK model's preference after loading it
        // and applies this flag to that, rather than carrying the primary's
        // resolved value across.
        suppressThinking: !!options.assistMode,
        ...(thinkingChoice === undefined ? {} : { thinkingChoice }),
        // Whose choice the primary is: the global selection, or this
        // conversation's thread override. Provenance on any fallback claim.
        ...(turnRouting ? { routing: { requestedBy: turnRouting.requestedBy } } : {}),
        ...(turnRouting?.primaryUnavailable
          ? { primaryUnavailable: turnRouting.primaryUnavailable }
          : {}),
        options: {
          // The assistant turn the user is watching. This is the run the
          // diagnostics screen means by "Last run".
          purpose: "foreground",
          conversationId: options.conversationId ?? null,
          maxTokens: firstPassMaxTokens,
          temperature: writing ? writing.temperature : CHAT_TEMPERATURE,
          ...chosen,
          ...(promptChanged ? { renderFullHistory: true } : {}),
          // The runtime's own switch (llama.rn `enable_thinking`, GenieX's
          // `applyChatTemplate(..., enableThinking, ...)`), which stops a
          // reasoning model producing the block at all rather than hiding it
          // afterwards.
          //
          // Three values, not two. `false` for assist mode, which is spoken
          // aloud and has no room to think out loud and whose suppression wins
          // over any preference; otherwise the loaded model's own stored
          // preference; otherwise UNDEFINED, which leaves the model's template
          // default standing exactly as it did before the preference existed.
          ...thinkingOptions,
          ...(makerSampling ? { makerSampling } : {}),
        },
      },
      // Only the chat surface can draw a confirmation dialog. The spoken
      // assistant cannot, so a consent-required fallback is declined there
      // rather than parked on a promise nobody will ever answer.
      { interactive: !options.assistMode, owner },
      {
        beforeGenerate: () => {
          attemptScopes.push(sessionScopeForTrace(conversationId, fullRender));
        },
      },
    );
    let result = attempt.result;
    turnFallback = attempt.fallback;
    notePrompt(conversationId, stablePrefix);
    noteRun(result);
    promptParts = notePromptParts([
      ...sections.map((s) => ({ id: isOwn(s.id) ? "own" : writing ? "writing" : s.id, text: s.text })),
      ...messages.slice(stablePrefix ? 1 : 0, -1).map((m) => ({ id: "history", text: m.content })),
      { id: "message", text: messages[messages.length - 1].content },
    ], result.run?.promptTokens);
    let raw = result.text;
    // The three channels, separated ONCE for this pass and reused by the
    // parse decision, the rendered text and the trace. Reading them in three
    // places with three predicates is how the same bytes came to be prose in
    // one of them and protocol in another.
    let channels = classifyOutput(raw);
    // The scope belonging to the generation that produced `raw`. The observer
    // fires once per generation the executor ran, so the last entry is this
    // text's own lane; `primaryScope` is the fallback only when the executor
    // reached no generate call at all, which it cannot while returning a
    // result, and is kept as the safe floor rather than left undefined.
    const producingScope = attemptScopes.length
      ? attemptScopes[attemptScopes.length - 1]
      : primaryScope;
    if (turnFallback) {
      // Two passes, because two generations ran on two lanes. The failed one is
      // recorded FIRST and in its own right: it carries the primary's session
      // decision and the failure that ended it, and it produced no bytes at
      // all. Attaching it to the fallback's output — the previous behaviour —
      // made a trace that said a QAIRT session had generated GenieX text.
      noteTurnPass(surface, {
        kind: "primary",
        raw: "",
        failure: { class: turnFallback.failureClass, reason: turnFallback.reason },
        ...(primaryScope ? { sessionScope: primaryScope } : {}),
      });
      noteTurnPass(surface, {
        kind: "fallback",
        raw,
        channels: channelsForTrace(channels),
        ...(producingScope ? { sessionScope: producingScope } : {}),
        ...(result.run?.promptTokens === undefined
          ? {}
          : { promptTokens: result.run.promptTokens }),
        ...(result.run?.generatedTokens === undefined
          ? {}
          : { generatedTokens: result.run.generatedTokens }),
      });
    } else {
      noteTurnPass(surface, {
        kind: "primary",
        raw,
        channels: channelsForTrace(channels),
        ...(producingScope ? { sessionScope: producingScope } : {}),
        // From the run record, whose fields are genuinely optional: a lane that
        // reports no count leaves them undefined, and the report says "not
        // reported" rather than showing a 0 that reads as "nothing generated".
        ...(result.run?.promptTokens === undefined
          ? {}
          : { promptTokens: result.run.promptTokens }),
        ...(result.run?.generatedTokens === undefined
          ? {}
          : { generatedTokens: result.run.generatedTokens }),
      });
    }
    if (__DEV__) {
      console.log(
        `[Perf] promptMs=${Math.round(result.timings.promptMs)} predictedPerSecond=${result.timings.predictedPerSecond.toFixed(1)}`,
      );
    }

    // True when this turn ran more than the single first-pass generate (query
    // loop or malformed-JSON retry). Those paths append extra messages to the
    // KV state, so the session-cache persist guard's token estimate (built
    // from `messages` alone) would undercount — skip persisting those turns.
    let extraGenerationRan = false;

    // An action is never drawn with the user's values. The answer is only known to be one after it
    // was written, so it is dropped here, before anything is read out of it, and the same question is
    // asked again with LODNARB's own values. That second answer alone decides, also when it is prose.
    // The whole array is rendered: an engine that keeps the conversation holds the dropped answer.
    if (chosen && !writing && channels.protocol && !result.stoppedByUser) {
      onStreamReset?.();
      extraGenerationRan = true;
      const scope = sessionScopeForTrace(conversationId, { requireFullRender: true });
      result = await generate(messages, {
        purpose: "foreground",
        conversationId: options.conversationId ?? null,
        renderFullHistory: true,
        maxTokens: CHAT_MAX_TOKENS,
        temperature: CHAT_TEMPERATURE,
        ...thinkingOptions,
      }, onToken);
      noteRun(result);
      raw = result.text;
      channels = classifyOutput(raw);
      noteTurnPass(surface, {
        kind: "action-recheck",
        raw,
        channels: channelsForTrace(channels),
        ...(scope ? { sessionScope: scope } : {}),
        ...(result.run?.promptTokens === undefined ? {} : { promptTokens: result.run.promptTokens }),
        ...(result.run?.generatedTokens === undefined ? {} : { generatedTokens: result.run.generatedTokens }),
      });
    }

    // Handles a successfully-parsed tool call. Extracted so both the first-pass
    // parse and the malformed-JSON retry below reuse the same dispatch logic:
    // read/query tools run inline (the query loop), destructive tools are gated
    // for confirmation, everything else dispatches directly.
    // Which layer wrote the sentence the user reads. Assigned at the point
    // that knows, including inside handleToolCall below, which is a closure
    // over this scope for exactly that reason.
    let renderSource: RenderSource = "model-prose";

    /**
     * The reasoning channel of the pass whose output became this turn's answer.
     *
     * Tracked beside {@link renderSource} and for the same reason: the two are
     * decided at the same point, by the same pass, and the pair is what says
     * whether the answer the user reads carries the reasoning they watched
     * stream. A prose turn persists its raw text, so its reasoning is already
     * in `content`; every other render source replaces that text with a tool
     * result or a sentence of LODNARB's own, and the reasoning would be gone
     * with the streaming buffer. See `WithRetainedReasoning`.
     */
    let renderedReasoning: string | null = channels.reasoning;

    const handleToolCall = async (
      call: ParsedToolCall,
      callRaw: string,
    ): Promise<Exclude<OrchestratorResponse, { type: "error" }>> => {
      // A lock-screen turn: a tool the lock policy holds goes no further — not to the
      // admission guard, contact resolution, a confirmation card or a read. The general-chat
      // allowance this turn runs under does not extend to whatever the model proposed.
      const held = lock ? lockHeld(call.tool, lock, lang) : null;
      if (held) {
        noteTurnToolOutcome(surface, `held by lock policy: ${held.lockEscalation?.policy}`);
        renderSource = "guard-refusal";
        notes.action = { tool: call.tool, status: "held_by_lock" };
        return held;
      }

      // Is this the action the user asked for, aimed at the thing they named?
      // Asked BEFORE the confirm gate below, and that placement is the point: a
      // proposal LODNARB will not perform must not be offered for confirmation
      // either. A confirm dialog is not a safety mechanism when the sentence it
      // shows describes an action the request did not ask for — the user taps
      // Confirm on the description, not on the arguments.
      //
      // The dispatcher checks the same rule again on its own; this is the earlier
      // of the two, and the one that keeps a bad proposal off the screen. See
      // `lib/guards/admission.ts`.
      const inadmissible =
        admissionRefusal(call.tool, call.parameters, userText, lang) ??
        // Did the user ask for this kind of action at all? Argument grounding
        // cannot say: "now" grounds a time and asks for nothing. Answered by the
        // parser's recognition of the user's request alone — never by the
        // history, where a model's refused or hallucinated call also lives.
        unrequestedActionRefusal(call.tool, schedulingAuthority, lang, refusalEvidence);
      if (inadmissible) {
        console.warn(
          `[Orchestrator] refusing ${call.tool} (${inadmissible.rule}): ${inadmissible.reason}`,
        );
        // Recorded as a call that was PARSED and then refused, which the parse
        // line alone cannot say. `loop: "not-reached"` because the ledger was
        // never consulted: a refused call is not a hop and must not consume
        // this turn's budget.
        noteTurnTool(surface, {
          name: call.tool,
          fingerprint: toolCallFingerprint(call.tool, call.parameters),
          hop: loop.hops() + 1,
          loop: "not-reached",
        });
        // The rule is operational; the reason can quote the user's words (a contact name),
        // so it is detail the trace keeps only under the content opt-in (#126).
        noteTurnToolOutcome(
          surface,
          `refused by lib/guards (${inadmissible.rule}${inadmissible.basis ? `/${inadmissible.basis}` : ""}); not dispatched`,
          inadmissible.reason,
        );
        renderSource = "guard-refusal";
        notes.action = {
          tool: call.tool,
          status: "refused",
          refusal: { rule: inadmissible.rule, ...(inadmissible.basis ? { basis: inadmissible.basis } : {}) },
        };
        return { type: "text", content: inadmissible.message };
      }

      // Bounded, per turn, and backend-neutral. Asked AFTER the admission
      // guard so that a call LODNARB would refuse anyway does not consume a hop,
      // and BEFORE anything is dispatched or offered for confirmation — both
      // of which end the turn, so both count. See ./tool-loop for what this
      // can and cannot bound.
      const admitted = loop.admit(call.tool, call.parameters);
      noteTurnTool(surface, {
        name: call.tool,
        fingerprint: admitted.fingerprint,
        hop: admitted.hop,
        loop: admitted.allowed ? "admitted" : admitted.rule,
      });
      if (!admitted.allowed) {
        console.warn(`[Orchestrator] loop protection refused ${call.tool}: ${admitted.reason}`);
        noteTurnToolOutcome(surface, `refused by loop protection (${admitted.rule})`, admitted.reason);
        renderSource = "loop-protection";
        notes.action = { tool: call.tool, status: "refused", refusal: { rule: "loop-protection" } };
        return { type: "text", content: toolLoopMessage(admitted.rule, lang) };
      }

      if (toolReturnsData(call.tool)) {
        // Read/query tool: run it, then re-generate an answer grounded in the
        // returned data (a function-calling loop). Never gated — read-only.
        const toolResult = await dispatchGated(
          call.tool,
          call.parameters,
          lang,
          { source: "model", utterance: userText, lang },
          lock,
        );
        notes.action = {
          tool: call.tool,
          status: toolResult.lockEscalation ? "held_by_lock" : toolResult.success ? "executed" : "failed",
          ...(!toolResult.success && toolResult.errorCode ? { failure: toolResult.errorCode } : {}),
        };
        if (toolResult.lockEscalation) {
          renderSource = "guard-refusal";
          return { type: "text", content: toolResult.message, lockEscalation: toolResult.lockEscalation };
        }
        if (!toolResult.success) {
          // e.g. permission denied or no data — surface the reason as text.
          noteTurnToolOutcome(
            surface,
            `read tool failed${toolResult.errorCode ? ` (${toolResult.errorCode})` : ""}`,
            toolResult.error ?? toolResult.message,
          );
          renderSource = "tool-result";
          return { type: "text", content: toolResult.message };
        }
        noteTurnToolOutcome(surface, "read tool ran; the answer is re-generated from its data");
        // Clear the streamed tool-call JSON, then stream the real answer.
        onStreamReset?.();
        extraGenerationRan = true;
        // This synthetic turn is now the last user message the model sees, so
        // it carries the time context if — and only if — the utterance that
        // opened the turn did. Phrasing an answer about "Friday" still needs
        // the date; phrasing one about a contact does not, and handing it the
        // clock anyway is exactly the noise this layout removes. Never
        // persisted, so no replay-stability concern either way.
        const followupMessages: CompletionMessage[] = [
          ...messages,
          { role: "assistant", content: callRaw },
          {
            role: "user",
            content: annotateUserMessage(
              lang,
              sentAt,
              lang === "it"
                ? `Risultato dello strumento ${call.tool}:\n${toolResult.data ?? "(nessun dato)"}\n\nRispondi alla mia richiesta precedente in italiano, in modo naturale e conciso, usando SOLO questi dati. Non mostrare JSON.`
                : `Result of tool ${call.tool}:\n${toolResult.data ?? "(no data)"}\n\nAnswer my previous request in English, naturally and concisely, using ONLY this data. Do not show JSON.`,
              turnIsTemporal,
            ),
          },
        ];
        const followupScope = sessionScopeForTrace(options.conversationId ?? null);
        const followup = await generate(
          followupMessages,
          // Still the user's turn: this is the prose they end up reading, so
          // it is the foreground run and it supersedes the tool-call pass.
          {
            purpose: "foreground",
            conversationId: options.conversationId ?? null,
            maxTokens: 1024,
            temperature: 0.4,
            // The SAME value the first pass used. A turn that generates twice
            // must render both passes the same way: a second pass under a
            // different reasoning setting is a different prompt prefix, which
            // re-prefills mid-answer — and on the assist surface it was how a
            // suppressed first pass could still be followed by a thinking one.
            ...thinkingOptions,
          },
          onToken,
        );
        noteRun(followup);
        const followupChannels = classifyOutput(followup.text);
        noteTurnPass(surface, {
          kind: "query-followup",
          raw: followup.text,
          channels: channelsForTrace(followupChannels),
          ...(followupScope ? { sessionScope: followupScope } : {}),
      ...(followup.run?.promptTokens === undefined
        ? {}
        : { promptTokens: followup.run.promptTokens }),
      ...(followup.run?.generatedTokens === undefined
        ? {}
        : { generatedTokens: followup.run.generatedTokens }),
        });
        // The model was asked for prose and answered with protocol: the
        // "tool result causes immediate re-emission of the tool call" shape.
        // The payload is NOT dispatched — this loop answers from data and does
        // not dispatch, so the ledger is not consulted and no hop is consumed
        // — but it is recorded, because a re-emission with the SAME
        // fingerprint as the call above is the loop and is invisible
        // otherwise.
        const reemitted = followupChannels.protocol;
        if (reemitted) {
          const fingerprint = reemitted.call
            ? toolCallFingerprint(reemitted.call.tool, reemitted.call.parameters)
            : rawOutputFingerprint(reemitted.raw);
          noteTurnTool(surface, {
            name: reemitted.call?.tool ?? "(unparsed payload)",
            fingerprint,
            hop: loop.hops(),
            loop: "not-dispatched — the query loop answers from data",
          });
          noteTurnToolOutcome(surface, 
            fingerprint === admitted.fingerprint
              ? "the model re-emitted the IDENTICAL call after seeing its own result"
              : "a payload where prose was asked for; withheld",
          );
          renderSource = "protocol-failure";
          return {
            type: "text",
            content:
              lang === "it"
                ? "Ho recuperato i dati ma non sono riuscito a formulare una risposta. Riprova."
                : "I fetched the data but couldn't phrase an answer. Please try again.",
          };
        }
        renderSource = "model-prose";
        // This pass's own reasoning is in the text below, so there is nothing
        // to retain beside it. The TOOL-DETECTION pass's reasoning is
        // deliberately dropped: `onStreamReset` already cleared it from the
        // bubble before this answer streamed, and showing it under the
        // followup's own block would attribute two passes' reasoning to one.
        renderedReasoning = followupChannels.reasoning;
        // The raw text, not the prose channel: reasoning markup belongs in the
        // persisted message (the Thinking UI and `observedThinkingBlock` both
        // read it back out of stored content) and there is no payload to
        // remove — `reemitted` above is null.
        return { type: "text", content: followup.text };
      }

      // LODNARB's own sentences for this call. For a device action the model's `message` is not
      // used: it is written before anything ran, and a model that says "Done!" beside a
      // proposal is claiming an outcome nobody has seen (BUGS #123). A pseudo-tool such as
      // `general_chat` carries its answer in `message`, which is kept when it succeeds.
      const wording = actionWording(call.tool, call.parameters, lang, new Date());
      const executedMessage = (result: ToolCallResult): string =>
        isWordedAction(call.tool) || !result.success
          ? outcomeText(wording, result, lang)
          : call.message || result.message || (lang === "it" ? "Fatto." : "Done.");
      if (toolRequiresConfirmation(call.tool, confirmEnabled)) {
        // The same question the router lane's gate asks, for the same reason —
        // see `lib/orchestrator/contact-target.ts`. The admission screen above
        // catches a call that PICKED one of two people the request offered; this
        // catches a value that spans the alternation, which only the address
        // book can settle.
        const unresolved = await unresolvedContactTarget(call.tool, call.parameters, lang);
        if (unresolved) {
          console.warn(`[Orchestrator] withholding ${call.tool}: ${unresolved.reason}`);
          noteTurnToolOutcome(surface, "withheld before the confirm card (unresolved-contact)", unresolved.reason);
          renderSource = "guard-refusal";
          notes.action = { tool: call.tool, status: "refused", refusal: { rule: "unresolved-contact" } };
          return { type: "text", content: unresolved.message };
        }
        noteTurnToolOutcome(surface, "confirm gate: proposed, nothing dispatched yet");
        renderSource = "tool-confirmation";
        // Don't touch the device yet — hand the proposed action to the UI for
        // explicit user confirmation. The store dispatches it via executeToolCall.
        return {
          type: "pending_tool_call",
          tool: call.tool,
          parameters: call.parameters,
          message: wording.pending,
          wording,
        };
      }
      // A model-produced call. `model` provenance means the temporal values
      // are checked against what the user actually said before anything is
      // armed — the guard that stops a required field being filled in with a
      // plausible time nobody asked for.
      const toolResult = await dispatchGated(call.tool, call.parameters, lang, {
        source: "model",
        utterance: userText,
        lang,
      }, lock);
      noteTurnToolOutcome(
        surface,
        toolResult.success
          ? "dispatched: succeeded"
          : `dispatched: failed${toolResult.errorCode ? ` (${toolResult.errorCode})` : ""}`,
        toolResult.success ? undefined : (toolResult.error ?? toolResult.message),
      );
      renderSource = "tool-result";
      return {
        type: "tool_call",
        tool: call.tool,
        parameters: call.parameters,
        message: executedMessage(toolResult),
        wording,
        result: toolResult,
      };
    };

    // The protocol channel's own verdict, which `parseResponse` is asserted to
    // agree with over the same bytes (see __tests__/output-channels.test.ts).
    const toolCall = writing ? null : (channels.protocol?.call ?? null);
    // Attached to the primary pass recorded above. A pass with raw text and a
    // null parse is prose, or JSON the parser rejected — both real states, and
    // both different from "nobody parsed this".
    noteTurnParse(surface, toolCall);

    let response: OrchestratorResponse;

    // Whether this turn has already produced these exact bytes. Recorded for
    // every pass, so the retry below can tell "the model said something else"
    // from "the correction changed nothing".
    loop.notePass(rawOutputFingerprint(raw));

    const protocolDefect = writing ? null : (channels.protocol?.defect ?? null);
    // A payload that never closed and never named a tool is NOT evidence that
    // a tool call was attempted, so it earns no correction retry — but it is
    // still withheld, which is the EOS-during-partial-JSON leak closed. The
    // user is told the reply was cut off, which is what happened.
    const truncatedWithoutIntent =
      protocolDefect === "incomplete" && channels.protocol?.toolKeySeen === false;

    if (toolCall) {
      response = await handleToolCall(toolCall, raw);
    } else if (truncatedWithoutIntent) {
      renderSource = "protocol-failure";
      response = {
        type: "text",
        content:
          lang === "it"
            ? "La risposta si è interrotta a metà. Riprova."
            : "The reply was cut off part-way through. Please try again.",
      };
    } else if (protocolDefect !== null) {
      // The model tried to emit a tool call but it didn't parse — malformed or
      // truncated. Per the Fase 2 exit gate, retry ONCE with a correction prompt
      // demanding valid JSON only; if it still fails, degrade gracefully instead
      // of dumping raw partial JSON at the user (ORCH-8).
      const truncatedHint =
        lang === "it"
          ? "Non sono riuscito a completare quell'azione (risposta troncata). Riprova, magari riformulando."
          : "I couldn't complete that action (the response was cut off). Please try again, perhaps rephrasing.";

      if (result.stoppedByUser) {
        // The user tapped Stop mid-stream — don't launch a fresh generation they
        // just asked to cancel; show the hint (matches the pre-retry behavior).
        renderSource = "protocol-failure";
        response = { type: "text", content: truncatedHint };
      } else {
        onStreamReset?.();
        extraGenerationRan = true;
        // Cap the (possibly runaway/repetitive) bad output so it can't dominate
        // the retry context or re-seed the same degenerate pattern.
        const cappedRaw = raw.slice(0, MALFORMED_RETRY_OUTPUT_CAP);
        // Whether the cap actually removed anything — which is exactly whether
        // this array still CONTINUES what the session holds.
        //
        // On llama.rn it makes no difference: the whole array is re-sent every
        // call and the cap simply works. On both GenieX lanes the chat template
        // renders only the messages after the last assistant one, so a capped
        // copy of an output already resident in the KV is never sent at all and
        // the model is still attending to the full bad output — `docs/BUGS.md`
        // #47. Declaring it here is what lets a stateful lane reset and render
        // the whole corrected array instead of appending the correction onto
        // the very text it is correcting. Computed rather than passed
        // unconditionally so an UNCAPPED retry, whose array does match the KV,
        // keeps the cheap incremental path.
        const rawWasCapped = cappedRaw.length < raw.length;
        const correction: CompletionMessage[] = [
          ...messages,
          { role: "assistant", content: cappedRaw },
          {
            // Carries the time context on the same terms as the turn it is
            // correcting: this retry may re-emit date-bearing tool JSON, and
            // it must resolve them the way the first attempt was meant to.
            role: "user",
            content: annotateUserMessage(
              lang,
              sentAt,
              lang === "it"
                ? "La tua risposta precedente non era un JSON valido. Rispondi di nuovo con SOLO l'oggetto JSON dello strumento, senza testo, senza spiegazioni e senza blocchi di codice."
                : "Your previous reply was not valid JSON. Reply again with ONLY the tool JSON object — no prose, no explanation, no code fence.",
              turnIsTemporal,
            ),
          },
        ];
        // Silent correction pass (no onToken): don't stream a second raw-JSON
        // attempt at the user; the first streamed attempt was cleared above. A
        // tool-call JSON is short, so a tight token cap keeps the wait small.
        const retryScope = sessionScopeForTrace(options.conversationId ?? null, {
          requireFullRender: rawWasCapped,
        });
        const retry = await generate(correction, {
          // Not streamed, but still part of the turn the user asked for.
          purpose: "foreground",
          conversationId: options.conversationId ?? null,
          // The turn's own conversation is unchanged, so ownership is
          // preserved across the reset this may cause: the retry is still this
          // conversation's turn, it simply renders from scratch.
          ...(rawWasCapped ? { renderFullHistory: true } : {}),
          maxTokens: 512,
          temperature: 0.2,
          ...thinkingOptions,
        });
        noteRun(retry);
        const retryChannels = classifyOutput(retry.text);
        noteTurnPass(surface, {
          kind: "malformed-retry",
          raw: retry.text,
          channels: channelsForTrace(retryChannels),
          ...(retryScope ? { sessionScope: retryScope } : {}),
      ...(retry.run?.promptTokens === undefined
        ? {}
        : { promptTokens: retry.run.promptTokens }),
      ...(retry.run?.generatedTokens === undefined
        ? {}
        : { generatedTokens: retry.run.generatedTokens }),
        });
        // Did the correction change anything at all? Kept alongside the reset
        // above rather than replaced by it: the reset makes the capped copy
        // actually reach a stateful lane, and this notices the case where the
        // model emits the same bytes regardless. The two answer different
        // questions and the second is the one that holds on every lane.
        const repeated = loop.notePass(rawOutputFingerprint(retry.text));
        const retryToolCall = retryChannels.protocol?.call ?? null;
        noteTurnParse(surface, retryToolCall);
        if (retry.stoppedByUser) {
          renderSource = "protocol-failure";
          response = { type: "text", content: truncatedHint };
        } else if (repeated) {
          console.warn(`[Orchestrator] loop protection: ${repeated.reason}`);
          renderSource = "loop-protection";
          response = {
            type: "text",
            content: toolLoopMessage("identical-payload", lang),
          };
        } else if (retryToolCall) {
          // The retry is the pass that produced the call, so its reasoning is
          // the one belonging to whatever this renders.
          renderedReasoning = retryChannels.reasoning;
          response = await handleToolCall(retryToolCall, retry.text);
        } else if (retryChannels.prose.trim() && retryChannels.protocol === null) {
          // Retry produced usable prose — fall back to general chat.
          renderSource = "model-prose";
          renderedReasoning = retryChannels.reasoning;
          response = { type: "text", content: retryChannels.display };
        } else {
          // Still a broken or empty tool attempt — show the clean hint.
          renderSource = "protocol-failure";
          response = { type: "text", content: truncatedHint };
        }
      }
    } else if (options.assistMode) {
      // Assist mode never shows reasoning. `content` is llama.rn's filtered
      // text; it is empty when the runtime didn't recognize the model's
      // reasoning format, so fall back to the channel-separated text and let
      // the caller sanitize (see lib/assist/response-text).
      renderSource = "model-prose";
      response = { type: "text", content: result.content || channels.display };
    } else {
      // Plain text response. `display` is the raw text with the protocol span
      // removed and nothing else touched — think tags are kept for the styled
      // UI, and there is nothing to remove on this branch anyway, since a
      // detected payload took one of the branches above. Using it rather than
      // `raw` makes that a property of the code instead of a coincidence.
      renderSource = "model-prose";
      // Writing mode shows the text as written: braces in a story are not a tool call.
      response = { type: "text", content: writing ? raw : channels.display };
    }

    // Fire-and-forget: persist the stable prefix's KV state for the next cold
    // launch, if the on-disk cache is stale. Only after a clean single-generate
    // turn: a user Stop can interrupt prefill mid-prefix, and multi-generate
    // paths break the guard's token estimate (see extraGenerationRan). Must be
    // called BEFORE extractMemories: the persist path is synchronous up to its
    // engine-lock enqueue, so the snapshot enters the FIFO lock queue ahead of
    // the extraction generate and captures the just-finished turn's KV state.
    //
    // Assist mode is excluded deliberately. A spoken one-shot turn must leave
    // the stable prefix EXACTLY as it found it: the prefix is the session
    // cache's key, and an assistant turn that changed it would invalidate the
    // restored KV state and make the next invocation pay a full cold prefill.
    if (!result.stoppedByUser && !extraGenerationRan && !options.assistMode && !writing && stablePrefix) {
      schedulePrefixPersist(stablePrefix, messages, result.tokensPredicted);
    }

    // Record that this turn is owed a memory extraction, and stop there.
    //
    // This used to run the extraction inline, as a second generation on the
    // same engine. That was nearly free on llama.cpp, where it shared the
    // cached prefix — and wrong on QAIRT, whose KV cache has an append-only
    // write offset: the extraction prompt and its "[]" reply were written into
    // the conversation the model then kept attending to, and the offset they
    // added is what eventually refused an ordinary short message as "input
    // prompt too long".
    //
    // Awaited, not fired and forgotten. The queue exists to survive process
    // death, so the row has to be durable before this turn returns — Android
    // offers no dependable callback on kill, and a row written afterwards is a
    // row that may never be written.
    //
    // The gate is unchanged: turns that cannot yield a fact (tool-call
    // confirmations, greetings) are not queued, and assist mode never extracts
    // — an assistant invocation is standalone, and mining a spoken answer would
    // feed it back into the NEXT invocation's system prompt.
    const isToolTurn =
      response.type === "tool_call" || response.type === "pending_tool_call";
    if (
      !options.assistMode &&
      // A character's age is not a fact about the user.
      !writing &&
      options.conversationId &&
      options.messageId &&
      shouldExtractMemory(userText, isToolTurn)
    ) {
      try {
        await queueMemoryExtraction({
          conversationId: options.conversationId,
          messageId: options.messageId,
          userText,
          lang,
        });
      } catch (err) {
        // A turn that answered correctly must not fail because a background
        // nicety could not be queued.
        console.warn("[Orchestrator] Could not queue memory extraction:", err);
      }
    }

    // Attached at the very end, once, to whatever response the turn produced.
    // `error` responses never reach here — a turn that threw has no assistant
    // message, so there is nothing for a failed attempt's metrics to stick to.
    const generation = turnMetadata();
    // Attached on the same terms, and only where the rendered text is not the
    // model's own: a prose turn's `content` already carries its reasoning
    // markup byte-for-byte, and a second copy here would draw the Thinking
    // block twice. Bounded, because this is display state for a collapsible
    // block and a reasoning loop can produce thousands of tokens of it.
    const reasoning =
      renderSource === "model-prose" || !renderedReasoning
        ? null
        : renderedReasoning.slice(0, MAX_RETAINED_REASONING_CHARS);
    return out(
      {
        ...response,
        ...(generation ? { generation } : {}),
        ...(reasoning ? { reasoning } : {}),
      },
      renderSource,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // A turn that threw rendered nothing, so it has to say so IN the thread and
    // not only in the banner above it. The structured half is built here, where
    // the turn's own message identity is in hand: that identity is what decides
    // whether the executor's process-local record describes THIS turn or an
    // earlier one, and the builder refuses to attribute it otherwise. Nothing
    // here is fetched twice or interpreted — see lib/llm/turn-failure.ts.
    return out(
      {
        type: "error",
        error: message,
        failure: turnFailureFromExecution({
          reason: message,
          userMessageId: options.messageId ?? null,
          record: lastFallbackExecution(),
          consumedInjection: lastConsumedFallbackInjection(),
        }),
      },
      "turn-failure",
    );
  } finally {
    // Exactly once, on every terminal path this function has: a rendered
    // answer, a tool call, a confirm card, a failure before output, a failure
    // after output, a cancellation and a throw. In a `finally` rather than at
    // each return for the reason the trace is: instrumenting the returns
    // individually is how a path gets missed, and a missed path here is a
    // "busy" state nothing can clear for the life of the process.
    //
    // A release that cannot find its own turn means this one was already
    // superseded (a pre-empted background pass, a turn ended by a teardown).
    // It is then a no-op, which is what stops it handing the engine away from
    // whoever legitimately holds it now.
    if (owner) releaseEngine(owner);
  }
}
