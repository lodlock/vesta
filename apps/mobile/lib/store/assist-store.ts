// One turn of "system assistant button → spoken command → answer or action".
//
// The shape of this path is a deliberate trade. Scheduling is answered locally
// by the deterministic parser — instantly, with the model never loaded. Anything
// else is a catch-all: the utterance goes to the local model automatically, and
// the cost of that (a cold load of multi-GB weights) is paid only once the
// parser has actually declined. Clarifications stay on the cheap side of that
// line: a half-specified alarm is finished by asking, not by waking the model.
//
// processMessage is reused as-is, not reimplemented: its scheduling fast path
// runs before the model-loaded check and before any generation, so calling it
// with no model returns either a resolved action, a clarification question, or
// "No model loaded" — which is exactly the three-way split this screen needs.
//
// ── Session identity ────────────────────────────────────────────────────────
//
// Everything below is scoped to a `sessionId`: a number that identifies ONE
// assistant invocation, taken from the native bridge's invocation counter when
// there is one. `sessionId === 0` means no assistant session is live at all.
//
// This exists because the store outlives the screen. Zustand state is module
// state, the React root is recreated per Activity, and Android does not
// reliably kill the process when a task is swiped away — so a turn that was
// merely abandoned used to survive into the next launch and put its overlay
// back up. Worse, its still-pending async continuations (a TTS call queued
// behind an await, a scheduled auto-finish) could land inside a LATER turn and
// speak the previous answer over the new one.
//
// The rule, applied at every await boundary: a continuation may only touch the
// store, speak, persist or dismiss while its own session is still the live one.
// A session ends — exactly once, and for good, since ids only ever increase —
// on Done, Back, timeout, Open Chat, backgrounding, or a superseding
// invocation. Ending it is transient cleanup only: a model answer that was
// already written to the database stays there.

import { create } from "zustand";
import {
  processMessage,
  processDeterministic,
  executeToolCall,
} from "../orchestrator/orchestrator";
import type { Language, ToolCallResult } from "../orchestrator/types";
import type { MessageProducer } from "../orchestrator/message-producer";
import type { GenerationMetadata } from "../llm/generation-metadata";
import {
  startAssistCapture,
  finishAssistantActivity,
  moveAssistantTaskToBack,
  finishAssistInvocation,
  transferAssistInvocation,
  type AssistLaunch,
} from "../native/assist";
import { setSpeechPowerButtonSilences, speak, stopSpeaking } from "../native/speech";
import { openChatStopsSpeech, powerButtonSilences } from "../assist/speech-policy";
import { CONTINUE_PROMPT, endAtSentence, loadMoveToChatSeconds, wasCutOff } from "../assist/long-answer";
import { t } from "../strings";
import { visibleAnswer, spokenAnswer } from "../assist/response-text";
import { isAbandoned } from "../scheduling/cancellation";
import { parserGrounding, type Grounding } from "../scheduling/grounding";
import { recordAssistTurn } from "../assist/assist-trace";
import { isLoaded, getLastCompletion, stopGeneration } from "../llm/llm-engine";
import { getActiveModel } from "../models/model-registry";
import { getLastWarmMs } from "../orchestrator/session-warmer";
import { getConfig } from "../storage/database";
import {
  DEFAULT_LONG_ANSWER_DISMISS_SECONDS,
  loadLongAnswerDismissSeconds,
  loadResultDismissSeconds,
} from "../assist/result-dismiss";
import {
  emptySession,
  persistAssistSessionMessages,
  persistAssistSession,
  shouldPersistAutomatically,
  type AssistInteractionKind,
  type AssistSession,
  type AssistTurnEvidence,
} from "./assist-session";
import { useChatStore } from "./chat-store";
import { promptEditFor } from "./prompt-store";
import {
  cancelHandoff,
  confirmHandoff,
  confirmHandoffAndStopAsking,
  transferHandoffToChat,
} from "../frontier-handoff/service";
import type { HandoffResult } from "../frontier-handoff/executor";
import type { SchedulingClarification } from "../scheduling/parse";
import { holdClarification } from "../orchestrator/pending-clarification";
import type { OpenChatExtras } from "../assist/open-chat";
import { outcomeText, type ActionWording } from "../orchestrator/action-wording";
import { isOpenChatCommand } from "../assist/open-chat-command";
import {
  actionDispatch,
  assistClarify,
  assistConfirm,
  assistDeterministic,
  assistEnd,
  assistInvocation,
  assistModel,
  assistNative,
  assistOpenChat,
  assistTranscript,
  newActionId,
  type AssistIds,
  type EndReason,
  type OpenChatRow,
} from "../assist/assist-events";

export type AssistPhase =
  | "idle"
  | "listening" // the recognizer is up; we are waiting for a transcript
  | "working" // parsing / dispatching
  | "thinking" // the model is loading or generating
  | "done" // an action ran
  | "confirm" // a destructive action is proposed and gated
  | "clarify" // the parser asked a question
  | "fallback" // not a scheduling command, and auto-fallback is off
  | "answer"; // the model replied

interface PendingAction {
  tool: string;
  parameters: Record<string, unknown>;
  // Where the proposed values came from. Confirming a proposal approves the
  // ACTION, not the provenance of its numbers: a model that invented a time
  // must not have that laundered into "the user said so" by a tap. Carried
  // through to the dispatch guard unchanged.
  grounding: Grounding;
  // The orchestrator's record of the proposal (deterministic layer, router or model), kept for
  // Open chat once it has run. It stays `awaiting_confirmation`: what became of it is the result.
  producer?: MessageProducer;
  // The model run that proposed it, when a model did.
  generation?: GenerationMetadata;
  // LODNARB's lifecycle sentences for it (BUGS #123): the card asks `pending`; what it says
  // afterwards comes from the result, never from the proposal.
  wording?: ActionWording;
}

/**
 * The result card's dismissal deadline, as the auto-finish timer was armed with it. The single
 * authority the visible countdown reads; it never dismisses anything itself.
 */
export interface ResultDeadline {
  sessionId: number;
  /** Epoch ms at which the armed auto-finish fires. */
  deadline: number;
  /** The configured window it was armed with. */
  ms: number;
  /**
   * Which window: a completed result / short answer (`result-dismiss` result window), or a long
   * answer's scroll-restarted inactivity window. The same timer and the same countdown either way.
   */
  /** `move_to_chat`: a cut-off answer goes on in the chat when it fires (brief 015). */
  kind: "result" | "long_answer" | "move_to_chat";
}

/**
 * The conversation Open chat should show, selected by the app. Resolves once that exact
 * conversation is the one on screen; throws when it could not be. Open chat only leaves the
 * assistant surface after this succeeds, so a failure never reveals whatever chat was open.
 * `null` asks for a NEW empty chat (nothing of the request could be carried over), with
 * `extras.notice` saying why; `extras.proposal` is a proposal waiting for a fresh confirmation.
 */
export type SelectConversation = (conversationId: string | null, extras?: OpenChatExtras) => Promise<void>;

/** What the foreground looked like when an invocation was handed over. */
export interface AssistInvocationContext {
  /**
   * False when the app was NOT in the foreground at hand-over — the warm path, where the
   * native bridge signals JS before MainActivity has resumed. That invocation's own Activity
   * arrival is then still to come, and it is not the user returning to an abandoned turn.
   */
  foreground?: boolean;
  /**
   * The native owner token (LodnarbAssistInvocations): which MainActivity instance this
   * invocation owns. With it, every exit closes exactly that instance — or nothing, if a newer
   * invocation or the user's own launch owns it now. Without it (a native build lacking the
   * contract) the legacy finish-the-current-Activity path is used.
   */
  token?: string | null;
}

/** What a newly mounted root did with the Activity it was mounted in. */
export type LaunchAdoption =
  | "app" // an ordinary launch: the app shows, and any stale surface ended
  | "kept" // this invocation's own Activity: its card stays
  | "ended" // an Activity of an invocation that is over; native is dismissing it
  | "pending" // bound to a live invocation still unread in the bridge: the root reads it next
  | "unknown" // its Activity is gone: nothing established, nothing ended, nothing loaded
  | "refused"; // bound to an invocation this runtime is not showing: closed, never shown

// A last-resort ceiling on waiting for speech, in case an engine neither
// speaks nor reports. The native speaker now runs its own two-stage watchdog
// (see LodnarbSpeaker: a short one for "never started", then a length-derived one
// for an utterance in progress), so this only has to be longer than anything
// the engine could legitimately take — it is a backstop, not the policy. The
// old flat 8s here WAS the policy, and it cut long answers off mid-sentence.
const SPEECH_CEILING_BASE_MS = 20_000;
const SPEECH_CEILING_PER_CHAR_MS = 120;
// A short model answer behaves like a confirmation: read it, then get out of
// the way — after the same configured result window (`result-dismiss`) a completed action
// gets, counted the same way.
//
// An answer longer than this needs scrolling, so it cannot be read in a
// result window — dismissing on a timer would take it away mid-paragraph. ~3
// short paragraphs; comfortably more than any confirmation, comfortably less
// than the D&D-history answers that prompted this.
const LONG_ANSWER_CHARS = 420;
// What a long answer gets instead: an INACTIVITY timer, restarted whenever the
// user scrolls the answer (see AssistOverlay). Its length is the user's
// `assist_long_answer_dismiss_seconds` (lib/assist/result-dismiss); this is the
// default, the fixed window it replaces.
const LONG_ANSWER_IDLE_MS = DEFAULT_LONG_ANSWER_DISMISS_SECONDS * 1000;
// A confirm step left unanswered: a fixed inactivity window (not the long-answer setting). A
// human decision is not model work, and a forgotten card must not camp on top of another app.
const CONFIRM_IDLE_MS = 120_000;

/** True when an answer needs scrolling to read, so it must not auto-dismiss. */
export function isLongAnswer(text: string): boolean {
  return text.trim().length > LONG_ANSWER_CHARS;
}

/** How long a long answer may stay up with nobody scrolling it. */
export const LONG_ANSWER_IDLE_WINDOW_MS = LONG_ANSWER_IDLE_MS;

/**
 * A completed result card on the countdown of the configured result window: a completed
 * device action (`done`), or a short model answer (`answer`). Same card, same Done and
 * Open chat, same window. A long answer is on its own inactivity timer instead.
 */
function isResultPhase(phase: AssistPhase): boolean {
  return phase === "done" || phase === "answer";
}

/**
 * The longest we will wait for an utterance of this length to finish.
 *
 * Derived from the text, not a constant: the point is that a legitimate long
 * utterance is never cut off, while a dead engine still can't hold the surface
 * open forever.
 */
function speechCeilingFor(text: string): number {
  return SPEECH_CEILING_BASE_MS + text.length * SPEECH_CEILING_PER_CHAR_MS;
}

// The phases in which the assistant is waiting on something outside itself and
// legitimately loses the foreground: the system recognizer is a separate
// Activity, and a model load can take long enough that a glance elsewhere
// shouldn't throw the turn away. Every other phase is a settled turn, and a
// settled turn does not survive the app being backgrounded.
const BUSY_PHASES: ReadonlySet<AssistPhase> = new Set<AssistPhase>([
  "listening",
  "working",
  "thinking",
]);

// Session ids only ever increase, for the lifetime of the JS context. They are
// never reset by dismissal — reuse is exactly the bug this guards against,
// since a stale continuation holding id N would match a new session N.
let lastSessionId = 0;

function nextSessionId(invocationId?: number): number {
  lastSessionId = Math.max(lastSessionId + 1, invocationId ?? 0);
  return lastSessionId;
}

interface AssistState {
  active: boolean;
  /**
   * The live assistant invocation, or 0 when none is. Nothing may be shown,
   * spoken or written on behalf of a session that is no longer this one.
   */
  sessionId: number;
  phase: AssistPhase;
  transcript: string;
  message: string;
  failed: boolean;
  pending: PendingAction | null;
  /**
   * An explicit provider handoff ("Open ChatGPT Voice") waiting for this
   * invocation's Confirm. A pointer only: the request, its policy and the
   * keyguard/foreground checks live in the handoff service. Kept apart from
   * `pending` because it is not a tool call and never reaches the dispatcher.
   */
  handoffPending: { pendingId: string; sessionId: number; ownerSessionId?: number } | null;
  // The utterance a clarification was asked about. With a structured `clarification` (every
  // scheduling question) it is only the record of what was asked: the reply is read by the
  // parser's own answer reader (BUGS #110). Without one (a world-time question) a follow-up is
  // still parsed as "<resume> <answer>" ("what time is it in" + "Chicago").
  clarifying: string | null;
  /** The parser's own record of the scheduling question being asked, when there is one. */
  clarification: SchedulingClarification | null;
  // What this turn was and whether it has been written down. Everything the
  // persistence policy needs lives here rather than being re-derived from the
  // phase, which cannot distinguish a deterministic confirmation from a model
  // answer after the fact.
  session: AssistSession;
  /** True while a timeout is waiting to close the assistant. */
  autoFinishPending: boolean;
  /**
   * The armed result window's deadline (completed action or short answer), or null. Published by
   * the one timer that dismisses the card and cleared with it, so a countdown drawn from it can
   * only agree with the real dismissal. Never set for a long answer or a confirm step.
   */
  resultDeadline: ResultDeadline | null;
  /**
   * True between "the user pressed Back/Done" and the Activity actually going
   * away.
   *
   * Without it, clearing `active` swaps the overlay for the whole chat
   * navigator — mounting a screen nobody asked for, on a device whose cores
   * are still busy, in the moments before the Activity finishes. That mount is
   * what the user sees as a stutter, and if the finish is slow it is also a
   * flash of the wrong app. While this is set the root renders nothing but the
   * background.
   */
  leaving: boolean;
  /**
   * Open chat could not establish the conversation THIS invocation owns, so it did not leave
   * the surface. Shown on the card; the user can try again or press Done. Never a reason to
   * show some other conversation instead.
   */
  openChatError: string | null;

  handle: (
    transcript: string,
    invocationId?: number,
    context?: AssistInvocationContext,
  ) => Promise<void>;
  /**
   * Restart the pending auto-finish. Called when the user scrolls a long
   * answer: reading is activity, and a timer that fires mid-paragraph is the
   * same bug as having no scroll region at all.
   */
  keepAlive: () => void;
  /** Keep a cut-off answer on this card instead of moving it to the chat. */
  cancelMoveToChat: () => void;
  /**
   * The overlay has committed the completed result card of `sessionId` to the screen. One of
   * the two premises of the result countdown (the other is speech having ended); called from an
   * effect, so a re-render that reports it again changes nothing.
   */
  resultPresented: (sessionId: number) => void;
  /**
   * The user's answer to the confirm step. `stopAsking` (handoffs only) also sets this
   * provider transport's "Ask before handoff" policy to Off — the same catalog setting the
   * Frontier providers screen edits.
   */
  confirm: (approved: boolean, opts?: { stopAsking?: boolean }) => Promise<void>;
  listenAgain: () => Promise<void>;
  askModel: () => Promise<void>;
  /**
   * Hand over to the full app. Persists this turn if it isn't already, has `select` show that
   * exact conversation, and only then leaves the surface. Resolves the conversation opened —
   * never the one that happened to be active before the assistant was invoked — or null when
   * this invocation's conversation could not be established, in which case the surface stays
   * up with {@link AssistState.openChatError} and nothing else is shown.
   *
   * `forSessionId` is the invocation whose card the tap was made on. A tap that lands after that
   * card was replaced or dismissed is refused — it never opens (or writes) another turn.
   */
  openChat: (
    select?: SelectConversation,
    forSessionId?: number,
    trigger?: "tap" | "voice",
  ) => Promise<string | null>;
  /** The app's Open chat step, registered once at load, for the spoken command (D-A3). */
  setOpenChatSelector: (select: SelectConversation) => void;
  /** Leave the assistant and return to the previous app. */
  close: () => void;
  /** Back: end the interaction and hand the screen back. */
  back: () => void;
  /**
   * End the live session and clear the transient surface, WITHOUT leaving the
   * screen. The launch-origin gate and the backgrounding guard use this; Done
   * and Back go through `close`/`back`, which also finish the Activity.
   *
   * Transient state only. An already-persisted conversation is not touched.
   */
  endSession: () => void;
  /** Alias of {@link endSession}, kept for the call sites that read better. */
  dismiss: () => void;
  /**
   * End the session unless the turn is still waiting on something. Called when
   * the app leaves the foreground and when it returns, so an abandoned surface
   * cannot come back with the app.
   */
  /**
   * The app changed foreground state. `active` is passed when the app came to the front, which an
   * assistant invocation itself causes, so a confirm step that invocation just reached is NOT
   * settled then. Without an argument (or on `background`) a confirm step counts as settled.
   */
  endIfSettled: (appState?: "active" | "background") => void;
  /**
   * The launch gate of a newly mounted root that found no pending invocation: what the native
   * contract says this Activity is for. Fails closed — an Activity bound to an invocation this
   * runtime is not showing is closed rather than shown as the full app. Only a verified ordinary
   * launch ends the live session (never the one whose arrival is still to come); `ended`,
   * `pending` and `unknown` end and close nothing.
   */
  adoptLaunch: (launch: AssistLaunch | null) => LaunchAdoption;
  /**
   * The user left the Activity showing invocation `token` (onUserLeaveHint). A settled card
   * ends at once — Home during a spoken result does not wait for it to finish. Work still in
   * progress (recognizer, parser, model) and Open chat are left alone, as on any backgrounding.
   */
  userLeft: (token: string) => void;
}

function language(): Language {
  return useChatStore.getState().language;
}

async function settingEnabled(key: string): Promise<boolean> {
  try {
    // Unset means on: both assistant settings default ON.
    return (await getConfig(key)) !== "false";
  } catch {
    return true;
  }
}

export const useAssistStore = create<AssistState>((set, get) => {
  // The pending auto-finish. Cancelled the moment the user does anything —
  // tapping Open Chat, answering a question, starting another turn — because
  // closing the screen under someone who is using it is worse than lingering.
  let autoFinish: ReturnType<typeof setTimeout> | null = null;

  // Whether `id` is still the live session. Every continuation that resumes
  // after an await asks this before it does anything observable.
  const isCurrent = (id: number): boolean => id !== 0 && get().sessionId === id;

  // ── Foreground ownership ────────────────────────────────────────────────
  //
  // An app state change ends a SETTLED turn because, ordinarily, it means the user walked away
  // from it. Two transitions are not that: they are caused by the invocation itself, and ending
  // the turn on them is what swapped a timer's result card for the full app on its previously
  // selected chat (the overlay unmounted without the Activity being finished). Each is owned by
  // a session id, so nothing an older invocation set can excuse a newer one.
  //
  // The invocation that was handed over while the app was in the background: its own Activity
  // arrival is still to come (warm path — the bridge signals JS before MainActivity resumes).
  let awaitingForeground = 0;
  // The session whose completion sequence (speak, then leave) is running. That sequence owns
  // ending the turn, and it ends it by FINISHING the Activity; a pause it caused itself — the
  // clock app handling ACTION_SET_TIMER — must not cut it short with a bare unmount.
  let dismissing = 0;
  // The session Open chat is taking over. Nothing may auto-finish it meanwhile.
  let takingOver = 0;
  // A session that left before its own Activity arrival came in. That arrival belongs to an
  // interaction that is already over, so it is finished rather than shown.
  let leftAwaitingForeground = 0;
  // The last foreground state the app reported, for the leave backstop below.
  let lastAppState: "active" | "background" | null = null;
  // Open chat's in-flight work, owned by the session that started it. A second tap joins it.
  let openChatInFlight: { sessionId: number; promise: Promise<string | null> } | null = null;
  // The native owner token of the live session's invocation, when the native contract issued
  // one. Only ever read for the session it was recorded with.
  let owned: { sessionId: number; token: string } | null = null;
  const ownedToken = (id: number): string | null =>
    id !== 0 && owned?.sessionId === id ? owned.token : null;

  // The diagnostic event log's correlation (G24): the invocation, and the first invocation of
  // the clarification chain it continues. Diagnostic only; nothing here reads it back.
  let chainId = 0;
  const ids = (id: number): AssistIds => ({ invocationId: id, chainId: chainId || id });
  // Records how the live interaction ended, once, for the session that is ending.
  const recordEnd = (reason: EndReason) => {
    const id = get().sessionId;
    if (id !== 0 && get().active) assistEnd(ids(id), reason, get().phase);
  };

  // What a turn that FAILED showed, so Open chat can write it down truthfully (BUGS #113):
  // the request, the failure exactly as shown, and the attempted action's own receipt. Never a
  // success receipt and never a re-run. Owned by the session it describes.
  let failure: {
    sessionId: number;
    prompt: string;
    message: string;
    action?: { tool: string; parameters: Record<string, unknown>; result: ToolCallResult };
  } | null = null;
  const recordFailure = (
    id: number,
    prompt: string,
    message: string,
    action?: { tool: string; parameters: Record<string, unknown>; result: ToolCallResult },
  ) => {
    failure = { sessionId: id, prompt, message, ...(action ? { action } : {}) };
  };
  // The phase the card was in when Answer re-opened the recognizer, so a spoken "open chat"
  // in reply is read against the card the user was looking at.
  let listenedFrom: AssistPhase | null = null;
  // The app's Open chat step (registered at load) for the spoken command.
  let openChatSelector: SelectConversation | null = null;

  // Tells llama.cpp to stop decoding, if this turn had it running.
  //
  // The session guard already stops an abandoned answer from being SHOWN, but
  // it does nothing about the work: the weights keep decoding to their token
  // limit on every core, and the UI thread it starves belongs to the user who
  // just pressed Back. Signalled, never awaited — waiting on the thing being
  // cancelled is the behaviour this removes.
  const abandonGeneration = () => {
    if (get().phase !== "thinking") return;
    // Only an assist generation. The previous process-global call cancelled
    // whatever the engine was running — which, with thread chat generating in
    // another surface, was the chat answer the user was watching stream
    // (`docs/BUGS.md` #43). A Back pressed while the engine belongs to chat
    // now stops nothing, which is correct: this turn has nothing running.
    stopGeneration({ surface: "assist" }).catch(() => {});
  };

  // Backstop for a finish that never lands while the app is still in front. It moves the task
  // back; it never reveals the app — showing the navigator here is what put a stale chat on
  // screen. `leaving` is cleared by the user's own next return to the app, or a new invocation.
  let leavingFallback: ReturnType<typeof setTimeout> | null = null;
  const LEAVING_FALLBACK_MS = 1500;

  const cancelAutoFinish = () => {
    if (autoFinish !== null) {
      clearTimeout(autoFinish);
      autoFinish = null;
    }
    set({ autoFinishPending: false, resultDeadline: null });
  };

  // Leaves the screen entirely, returning the user to the app they came from.
  // The assistant is a visitor: once it has said its piece there is nothing to
  // look at, and making someone dismiss it by hand is the behaviour this
  // replaces.
  //
  // Order matters, and it is invalidate-first. The user pressing Back while a
  // model is generating must see the surface go NOW — not after 320 tokens
  // finish decoding. So the two synchronous, instant things happen first (the
  // session id is zeroed, which invalidates every continuation in flight, and
  // the Activity is told to finish), and everything that talks to a native
  // subsystem happens after. Nothing here awaits anything.
  // The handoff service's owner key for one assistant invocation.
  const handoffOwner = (sessionId: number) => `assist-session:${sessionId}`;

  // Cancel means cancel: a new invocation, Open Chat or dismissal declines a
  // handoff still waiting here, so it can never be confirmed later.
  const dropHandoffPending = () => {
    const h = get().handoffPending;
    if (!h) return;
    set({ handoffPending: null });
    cancelHandoff(h.pendingId, { surface: "assist", conversationId: handoffOwner(h.ownerSessionId ?? h.sessionId) }, language());
  };

  // Open chat with a handoff waiting: undefined when there is none (ordinary Open chat), else
  // the new conversation id — or null if it could not be written, in which case the request
  // is declined rather than left without an owner.
  const continueHandoffInChat = async (): Promise<string | null | undefined> => {
    const h = get().handoffPending;
    if (!h || !isCurrent(h.sessionId)) return undefined;
    set({ handoffPending: null });
    const from = { surface: "assist" as const, conversationId: handoffOwner(h.ownerSessionId ?? h.sessionId) };
    let saved: Awaited<ReturnType<typeof persistAssistSessionMessages>> = null;
    try {
      saved = await persistAssistSessionMessages(get().session);
    } catch (err) {
      console.warn("[assist] could not write the handoff conversation:", err);
    }
    if (saved && transferHandoffToChat(h.pendingId, from,
      { surface: "chat", conversationId: saved.conversationId, messageId: saved.userMessageId },
      saved.assistantMessageId)) {
      return saved.conversationId;
    }
    cancelHandoff(h.pendingId, from, language());
    return saved?.conversationId ?? null;
  };

  const leave = (reason: EndReason = "done") => {
    // Idempotent: Done racing the auto-finish, or a second leave from a late continuation,
    // finds the interaction already over and does nothing more.
    if (get().leaving && get().sessionId === 0) return;
    recordEnd(reason);
    // Leaving before this invocation's own Activity arrived: that arrival is still coming, and
    // must be finished too rather than shown. With an owner token native does that itself
    // (the arrival is dismissed before it is shown); otherwise endIfSettled does.
    const id = get().sessionId;
    const token = ownedToken(id);
    if (id !== 0 && awaitingForeground === id && !token) leftAwaitingForeground = id;
    // Both writes are synchronous and land in one render: the session is
    // invalidated, and the root is told to show nothing until the Activity
    // goes. endSession() runs FIRST because it clears `leaving` — it is also
    // reached by the launch gate and the backgrounding guard, where a stale
    // flag would mean relaunching into a blank screen.
    get().endSession();
    set({ leaving: true });
    if (leavingFallback !== null) {
      clearTimeout(leavingFallback);
      leavingFallback = null;
    }
    if (token) {
      // Closes exactly the instance this invocation owns, by an explicit native transition —
      // no backstop timer. Until the Activity goes the root stays a bare background.
      const endedIds = ids(id);
      void finishAssistInvocation(token).then((outcome) => {
        assistNative(endedIds, "finish", outcome);
        // The user opened the app over this card: that launch, not a blank screen, shows.
        if (outcome === "not_owner" && get().leaving && get().sessionId === 0) {
          set({ leaving: false });
        }
      });
      return;
    }
    // LEGACY (no owner token): finish whatever Activity is current, with a backstop.
    finishAssistantActivity();
    leavingFallback = setTimeout(() => {
      leavingFallback = null;
      // Still on the way out, nothing newer has started, and the app never reported leaving
      // the foreground: the finish did not land. Move the task back instead — and keep the
      // blank background, because revealing the navigator would show whatever chat was open.
      if (get().leaving && get().sessionId === 0 && lastAppState !== "background") {
        moveAssistantTaskToBack();
      }
    }, LEAVING_FALLBACK_MS);
  };

  // A confirm step is a human wait, not work in progress: it gets the overlay's inactivity
  // window (the same one a long answer gets), and then it is declined — nothing dispatched —
  // and the overlay goes. Shares the auto-finish slot, so every path that cancels the
  // auto-finish (a new invocation, Open chat, an answer, dismissal) cancels this too.
  const scheduleConfirmExpiry = (id: number) => {
    cancelAutoFinish();
    autoFinish = setTimeout(() => {
      autoFinish = null;
      if (!isCurrent(id) || get().phase !== "confirm") return;
      assistConfirm(ids(id), "expired", { kind: get().handoffPending ? "handoff" : "tool", tool: get().pending?.tool ?? null });
      dropHandoffPending();
      set({ pending: null });
      leave("confirm_expired");
    }, CONFIRM_IDLE_MS);
  };


  // One in-flight write at a time, shared by the automatic path and the Open
  // Chat tap. Without this a model answer that persists itself while the user
  // reaches for Open Chat would produce two conversations for one turn.
  //
  // It carries its OWNER. Deduplicating by "is a write running?" alone is only
  // correct within one invocation: a write still in flight from invocation N
  // was handed straight back to invocation N+1's Open Chat, which then opened
  // N's conversation and left N+1 unwritten. The promise is only ever reused by
  // the session that started it.
  let persistInFlight: { sessionId: number; promise: Promise<string | null> } | null =
    null;

  const persistSession = async (): Promise<string | null> => {
    // Captured now: the write must complete against the turn that asked for
    // it even if the surface is torn down while it is in flight. Clearing the
    // transient session never unwrites a conversation.
    const id = get().sessionId;
    const session = get().session;

    // A session record only speaks for the invocation that created it. If this
    // one belongs to an earlier turn, there is nothing of THIS turn to write.
    if (session.sessionId !== id) return null;

    if (session.persistedChatId) return session.persistedChatId;
    if (persistInFlight && persistInFlight.sessionId === id) {
      return persistInFlight.promise;
    }

    const promise = persistAssistSession(session)
      .then((chatId) => {
        // The id is only written back into a session that is still the same
        // one; a later turn must not inherit this turn's conversation.
        if (chatId && isCurrent(id) && get().session.sessionId === id) {
          set((state) => ({ session: { ...state.session, persistedChatId: chatId } }));
        }
        return chatId;
      })
      .catch((err) => {
        console.warn("[assist] could not persist the session:", err);
        return null;
      })
      .finally(() => {
        // Only retire our own entry: a later session may already have started
        // its own write while this one was settling.
        if (persistInFlight?.sessionId === id) persistInFlight = null;
      });
    persistInFlight = { sessionId: id, promise };
    return promise;
  };

  // Records the outcome of a turn, and writes it now if the policy says so.
  // Called at every point a turn reaches its final response.
  const completeSession = async (
    id: number,
    kind: AssistInteractionKind,
    prompt: string,
    response: string,
    // What a deterministic turn did, as it did it; Open chat writes this down. Model turns
    // pass nothing and are written exactly as before.
    evidence?: Omit<AssistTurnEvidence, "invokedAt" | "completedAt">,
  ) => {
    if (!isCurrent(id)) return;
    const completedAt = Date.now();
    set((state) => {
      // Spread only a record that already belongs to this invocation.
      // Inheriting an earlier turn's record here is how a completed answer
      // ended up carrying the PREVIOUS turn's persistedChatId, which then came
      // back out of Open Chat as the wrong conversation.
      const own = state.session.sessionId === id ? state.session : { ...emptySession, sessionId: id };
      return {
        session: {
          ...own,
          kind,
          prompt,
          response,
          complete: true,
          ...(evidence
            ? { evidence: { ...evidence, invokedAt: own.invokedAt ?? completedAt, completedAt } }
            : {}),
        },
      };
    });
    if (shouldPersistAutomatically(get().session)) {
      // Awaited deliberately: the answer must be on disk before TTS finishes
      // and the auto-finish window opens, so a timeout or a killed process
      // cannot lose something the user already has.
      await persistSession();
    }
  };

  // Speaks `text` and resolves when it has actually been heard (or the engine
  // gave up). Callers that dismiss afterwards get the tail of the sentence.
  //
  // Owned by a session. The check is repeated after the settings read because
  // that read is a round trip to SQLite: a superseding invocation can call
  // stopSpeaking() while it is in flight, and speaking afterwards is precisely
  // how the previous answer used to be heard over the new one.
  const say = async (id: number, text: string): Promise<void> => {
    if (!text.trim()) return;
    if (!isCurrent(id)) return;
    if (!(await settingEnabled("assist_speak"))) return;
    if (!isCurrent(id)) return;
    const spoken = spokenAnswer(text);
    // #141: read per answer, so a change in Settings applies to the next one.
    setSpeechPowerButtonSilences(await powerButtonSilences());
    if (!isCurrent(id)) return;
    await Promise.race([
      speak(spoken, language()),
      new Promise((resolve) => setTimeout(resolve, speechCeilingFor(spoken))),
    ]);
  };

  // The result countdown of a completion sequence, waiting for its premises: the window (from
  // the setting) is known once speech has ended, and it is ARMED only once the card is also on
  // screen — committed by the overlay, and not still waiting for this invocation's own Activity
  // arrival. Consumed when armed, so it runs at most once per session; every path that cancels
  // the auto-finish (a new invocation, Open chat, Done, Back, a dismissal) cancels it too.
  let completion: { sessionId: number; ms: number; kind: ResultDeadline["kind"] } | null = null;
  // The session whose completed result card the overlay has committed.
  let presented = 0;
  // The window an armed countdown was given, so scrolling a short answer restarts that same
  // window rather than some other one.
  let armedWindow: { sessionId: number; ms: number; kind: ResultDeadline["kind"] } | null = null;

  const completionMayLeave = (id: number): boolean =>
    isCurrent(id) &&
    takingOver !== id &&
    get().openChatError === null &&
    isResultPhase(get().phase) &&
    !get().failed;

  const startResultTimer = (id: number, ms: number, kind: ResultDeadline["kind"] = "result") => {
    cancelAutoFinish();
    armedWindow = { sessionId: id, ms, kind };
    autoFinish = setTimeout(() => {
      autoFinish = null;
      set({ autoFinishPending: false, resultDeadline: null });
      if (completionMayLeave(id) && kind === "move_to_chat") void moveToChat(id);
      else if (completionMayLeave(id)) leave("timeout");
      else if (dismissing === id) dismissing = 0;
    }, ms);
    // The deadline this very timer fires at: what the card's countdown shows.
    set({ autoFinishPending: true, resultDeadline: { sessionId: id, deadline: Date.now() + ms, ms, kind } });
  };

  // The cut-off answer is already written; the chat opens it and the model goes on there.
  const moveToChat = async (id: number): Promise<void> => {
    const chatId = await get().openChat(undefined, id);
    const chat = useChatStore.getState();
    if (!chatId || chat.conversationId !== chatId) return;
    await chat.sendMessage(CONTINUE_PROMPT[language()]);
  };

  // Speech of the cut-off answer on screen: a cancelled move waits for it like any long answer.
  let cutOffSpeech: Promise<void> = Promise.resolve();

  const armCompletion = (id: number) => {
    if (completion?.sessionId !== id || !isCurrent(id)) return;
    if (presented !== id || awaitingForeground === id) return;
    const { ms, kind } = completion;
    completion = null;
    // Something arrived while it was speaking (Open chat, or its failure notice): that owns the
    // card now, and the sequence no longer owns ending the turn.
    if (!completionMayLeave(id)) {
      if (dismissing === id) dismissing = 0;
      return;
    }
    startResultTimer(id, ms, kind);
  };

  // A completed device action: say it, then get out of the way. The overlay is
  // a means to an end — once the timer is set there is nothing to look at, and
  // the user should be back where they were.
  //
  // But not at once: the card stays up for the whole utterance, and then for the configured
  // window (`result-dismiss`), counted from when it has both been heard and been on screen, so
  // Done and Open chat can still be reached. Speech that ends early — stopped, failed, no
  // engine, or switched off — ends the wait for speech; nothing leaves the card up for good.
  //
  // While it runs, this sequence owns ending the turn (`dismissing`), countdown included: the
  // pause an external action causes on its way through (the clock app taking ACTION_SET_TIMER)
  // is not the user leaving, and the turn ends here — by finishing the Activity — not by an
  // unmount. Home still ends it at once through `userLeft`.
  const finishAndDismiss = async (id: number, message: string) => {
    if (!isCurrent(id)) return;
    dismissing = id;
    // Read alongside speech, so the window is known the moment speech ends.
    const window = loadResultDismissSeconds();
    await say(id, message);
    const seconds = await window;
    if (!isCurrent(id)) return;
    completion = { sessionId: id, ms: seconds * 1000, kind: "result" };
    armCompletion(id);
  };

  // How an explicit provider handoff ends on this surface. A launch leaves at
  // once, unspoken: the provider's app is taking the screen (and, for Voice,
  // the microphone). A cancel is acknowledged and leaves. Anything else —
  // refused, held for unlock, app unavailable — stays on screen to be read.
  const settleHandoff = async (id: number, status: string, message: string) => {
    if (!isCurrent(id)) return;
    if (status === "launched") {
      set({ phase: "done", failed: false, message });
      leave("handoff_launched");
      return;
    }
    if (status === "cancelled") {
      set({ phase: "done", failed: false, message });
      await finishAndDismiss(id, message);
      return;
    }
    recordFailure(id, get().session.prompt ?? get().transcript, message);
    set({ phase: "done", failed: true, message });
    await say(id, message);
  };

  // Hand the utterance to the model. Loads it if needed — this is the only
  // path that does, and it is only reached once the parser has declined.
  const runModel = async (id: number, text: string) => {
    if (!isCurrent(id)) return;
    set({ phase: "thinking", message: "" });
    assistModel(ids(id), "start", { loadedAtStart: isLoaded() });
    // Measured, not assumed. "Every question reloads the model" can mean the
    // process was killed, or that a resident model had to re-evaluate its
    // prompt prefix; the numbers say which, and they are wanted before any
    // retention policy is bolted on. See lib/assist/assist-trace.
    const startedAt = Date.now();
    const loadedAtStart = isLoaded();
    try {
      await useChatStore.getState().ensureModelLoaded();
      const loadMs = Date.now() - startedAt;
      const generateStartedAt = Date.now();
      const res = await processMessage(text, [], language(), undefined, undefined, undefined, {
        assistMode: true,
        prompt: await promptEditFor(null, "assistant").catch(() => null),
      });
      const lastCompletion = getLastCompletion();
      recordAssistTurn({
        sessionId: id,
        loadedAtStart,
        loadMs,
        restoreMs: loadedAtStart ? 0 : Math.max(0, getLastWarmMs()),
        generateMs: Date.now() - generateStartedAt,
        promptTokens: lastCompletion?.promptTokens ?? null,
        cachedTokens: lastCompletion?.cachedTokens ?? null,
        totalMs: Date.now() - startedAt,
        at: Date.now(),
      });
      // A model load plus a generation is the longest wait in the app. The
      // user may well have given up and gone somewhere else by now; if they
      // have, this answer belongs to nothing and is dropped rather than shown.
      if (!isCurrent(id)) {
        assistModel(ids(id), "dropped", {}, Date.now() - startedAt);
        return;
      }
      if (res.type === "text") {
        // Belt and braces over the runtime's own reasoning suppression: never
        // show, and never speak, a thinking block.
        const cutOff = wasCutOff(res.generation);
        const full = visibleAnswer(res.content);
        const answer = cutOff && full ? endAtSentence(full) : full;
        assistModel(ids(id), answer ? "answer" : "error", { length: answer.length }, Date.now() - startedAt);
        if (!answer) {
          recordFailure(id, text, "No answer.");
          set({ phase: "answer", failed: true, message: "No answer." });
          return;
        }
        set({ phase: "answer", failed: false, message: answer });
        // Written BEFORE it is spoken: speech takes seconds and the
        // auto-finish follows it, so persisting afterwards would leave a
        // window where an answer exists on screen but nowhere else. With the
        // run that produced it: the model, its timings and the router's part,
        // exactly as processMessage reported them — absent stays absent.
        await completeSession(id, "model", text, answer, {
          ...(res.generation ? { generation: res.generation } : {}),
          ...(res.producer ? { producer: res.producer } : {}),
        });
        const moveSeconds = cutOff ? await loadMoveToChatSeconds() : 0;
        if (!isCurrent(id)) return;
        if (moveSeconds > 0) {
          // Counted from the card being drawn, not from the end of speech: the voice carries on
          // into the chat (unless the user chose otherwise) while the rest is written.
          cutOffSpeech = say(id, `${t("assist.longAnswer.spoken")} ${answer}`);
          completion = { sessionId: id, ms: moveSeconds * 1000, kind: "move_to_chat" };
          armCompletion(id);
          await cutOffSpeech;
          return;
        }
        // Read alongside speech, so the window is known the moment speech ends.
        const long = isLongAnswer(answer);
        const window = long ? loadLongAnswerDismissSeconds() : loadResultDismissSeconds();
        await say(id, answer);
        const seconds = await window;
        if (!isCurrent(id)) return;
        // Spoken and on screen. A short answer has been read by now, so the
        // assistant gets out of the way on the user's behalf — after the
        // configured result window, armed exactly as a completed action's is.
        // A long one has NOT — it needs scrolling, and taking it away on a
        // speech-length timer is how a page of text vanished mid-paragraph.
        // That one gets a long inactivity window instead, restarted every time
        // the user scrolls.
        //
        // Both are armed the same way — once spoken AND on screen — by the one timer that
        // dismisses the card, so the countdown under either shows the real deadline.
        completion = { sessionId: id, ms: seconds * 1000, kind: long ? "long_answer" : "result" };
        armCompletion(id);
      } else if (res.type === "error") {
        assistModel(ids(id), "error", {}, Date.now() - startedAt);
        // A model is chosen but did not load: the chat's own notice names it.
        const error = isLoaded() || !(await getActiveModel().catch(() => null)) ? res.error : t("model.loadFailed");
        if (!isCurrent(id)) return;
        recordFailure(id, text, error);
        set({ phase: "answer", failed: true, message: error });
      } else if (res.type === "pending_tool_call") {
        assistModel(ids(id), "proposal", {}, Date.now() - startedAt);
        assistConfirm(ids(id), "proposed", { kind: "tool", tool: res.tool, source: "model" });
        // A proposal, not an action: nothing has run. Recorded (not written, not completed) so
        // a confirmed run is attributed to the model that proposed it.
        set((state) => ({
          phase: "confirm",
          message: res.message,
          pending: {
            tool: res.tool,
            parameters: res.parameters,
            grounding: { source: "model", utterance: text, lang: language() },
            ...(res.producer ? { producer: res.producer } : {}),
            ...(res.generation ? { generation: res.generation } : {}),
            ...(res.wording ? { wording: res.wording } : {}),
          },
          session: {
            ...(state.session.sessionId === id ? state.session : { ...emptySession, sessionId: id }),
            prompt: text,
            kind: "model",
          },
        }));
        scheduleConfirmExpiry(id);
        await say(id, res.message);
      } else {
        // An action the model (or the router behind it) chose, and the dispatcher already ran.
        // Recorded with its receipt and the run behind it — like a deterministic action, never
        // written unless the user asks (Open chat), and never run again by that.
        const failed = !res.result.success;
        assistModel(ids(id), "action", {}, Date.now() - startedAt);
        actionDispatch(ids(id), newActionId(), {
          tool: res.tool,
          attempted: !res.result.lockEscalation,
          success: res.result.success,
          errorCode: res.result.errorCode ?? null,
          error: res.result.error ?? null,
          source: "model",
        });
        if (failed) {
          recordFailure(id, text, res.message, { tool: res.tool, parameters: res.parameters, result: res.result, ...(res.wording ? { wording: res.wording } : {}) });
        }
        if (!failed) dismissing = id;
        set({ phase: "done", failed, message: res.message });
        if (!failed) {
          await completeSession(id, "model", text, res.message, {
            ...(res.generation ? { generation: res.generation } : {}),
            ...(res.producer ? { producer: res.producer } : {}),
            action: { tool: res.tool, parameters: res.parameters, result: res.result, ...(res.wording ? { wording: res.wording } : {}) },
          });
        }
        if (failed) await say(id, res.message);
        else await finishAndDismiss(id, res.message);
      }
    } catch (err) {
      if (!isCurrent(id)) return;
      assistModel(ids(id), "error", {}, Date.now() - startedAt);
      const message = err instanceof Error ? err.message : String(err);
      recordFailure(id, text, message);
      set({ phase: "answer", failed: true, message });
    }
  };

  return {
    active: false,
    leaving: false,
    sessionId: 0,
    phase: "idle",
    transcript: "",
    message: "",
    failed: false,
    pending: null,
    handoffPending: null,
    clarifying: null,
    clarification: null,
    session: { ...emptySession },
    autoFinishPending: false,
    resultDeadline: null,
    openChatError: null,

    handle: async (transcript: string, invocationId?: number, context?: AssistInvocationContext) => {
      // The spoken "open chat" (D-A3): navigation, recognized before anything else reads the
      // utterance, so it is never an answer, never glued onto a request and never content. It
      // continues the interaction on screen — this invocation adopts it, as a follow-up does —
      // and takes exactly the path the button takes. Nothing is dispatched or confirmed by it.
      if (isOpenChatCommand(transcript, language())) {
        const live = get().sessionId;
        const cardUp = get().active && live !== 0;
        const id = nextSessionId(invocationId);
        stopSpeaking();
        cancelAutoFinish();
        if (leavingFallback !== null) {
          clearTimeout(leavingFallback);
          leavingFallback = null;
        }
        awaitingForeground = context?.foreground === false ? id : 0;
        leftAwaitingForeground = 0;
        owned = context?.token ? { sessionId: id, token: context.token } : null;
        if (context?.foreground !== undefined) lastAppState = context.foreground ? "active" : "background";
        chainId = cardUp ? chainId || live : id;
        assistInvocation(ids(id), {
          followUp: cardUp,
          foreground: context?.foreground ?? null,
          nativeOwner: !!context?.token,
          lang: language(),
        });
        assistTranscript(ids(id), transcript, language());
        const phase: AssistPhase = cardUp
          ? get().phase === "listening" && listenedFrom
            ? listenedFrom
            : get().phase
          : "working";
        if (failure?.sessionId === live && cardUp) failure = { ...failure, sessionId: id };
        set((state) => ({
          active: true,
          leaving: false,
          sessionId: id,
          phase,
          openChatError: null,
          handoffPending: state.handoffPending && cardUp
            ? { ...state.handoffPending, sessionId: id, ownerSessionId: state.handoffPending.ownerSessionId ?? state.handoffPending.sessionId }
            : state.handoffPending,
          session: cardUp
            ? { ...state.session, sessionId: id }
            : { ...emptySession, sessionId: id, invokedAt: Date.now() },
          ...(cardUp
            ? {}
            : { transcript: "", message: "", failed: false, pending: null, clarifying: null, clarification: null }),
        }));
        listenedFrom = null;
        await get().openChat(undefined, id, "voice");
        return;
      }
      // A new invocation silences the previous answer rather than talking over
      // it, and takes ownership of the screen from any pending auto-finish.
      // The id bump is what makes that stick: every continuation still in
      // flight for the previous session now fails its own liveness check, so
      // none of them can speak, persist, dismiss or write to the screen.
      // A live interaction that is not being continued ends here, superseded by this one.
      if (!get().clarifying) recordEnd("superseded");
      stopSpeaking();
      cancelAutoFinish();
      dropHandoffPending();
      // A superseding invocation owns the screen now. The previous turn's
      // generation is nobody's answer any more, and leaving it running would
      // make THIS turn queue behind it on the engine lock.
      abandonGeneration();
      if (leavingFallback !== null) {
        clearTimeout(leavingFallback);
        leavingFallback = null;
      }

      const previous = get().clarifying;
      // The parser's own record of the question, when it asked one. A reply to it is read by
      // the parser's answer reader (BUGS #110), never glued raw onto the whole request: that
      // supplies the "at" a bare "7 o'clock" needs and reads nothing but the asked slot.
      const pendingQuestion = previous ? get().clarification : null;
      // Without a structured question (world time) a follow-up still completes the resume text.
      const text = previous && !pendingQuestion ? `${previous} ${transcript}` : transcript;
      listenedFrom = null;
      const id = nextSessionId(invocationId);
      // Dictation has no backspace, so a request is taken back by talking:
      // "…actually, cancel". Checked on the RAW transcript before anything is
      // combined, parsed or routed — a withdrawn request must reach neither
      // the parser nor the model, and a follow-up that retracts must not be
      // glued onto the utterance it is retracting.
      const abandoned = isAbandoned(transcript, language());
      chainId = previous ? chainId || id : id;
      assistInvocation(ids(id), {
        followUp: previous !== null,
        foreground: context?.foreground ?? null,
        nativeOwner: !!context?.token,
        lang: language(),
      });
      assistTranscript(ids(id), transcript, language());

      // This invocation's own foreground arrival, if it has not happened yet. Re-derived for
      // every invocation, so nothing an earlier one expected carries over.
      awaitingForeground = context?.foreground === false ? id : 0;
      leftAwaitingForeground = 0;
      owned = context?.token ? { sessionId: id, token: context.token } : null;
      if (context?.foreground !== undefined) lastAppState = context.foreground ? "active" : "background";

      set((state) => ({
        active: true,
        leaving: false,
        sessionId: id,
        phase: "working",
        transcript,
        message: "",
        failed: false,
        pending: null,
        clarifying: null,
        clarification: null,
        openChatError: null,
        // A follow-up continues the same interaction for persistence purposes
        // (one thing the user is doing, one conversation if it is written);
        // a fresh invocation starts a new one. Either way the record is
        // re-stamped with THIS invocation's id, so every later check of
        // "does this record speak for the live turn?" has an answer.
        session: previous
          ? { ...state.session, sessionId: id }
          : { ...emptySession, sessionId: id, invokedAt: Date.now() },
      }));

      if (abandoned) {
        // Nothing parses, nothing dispatches, no model loads. Say so briefly
        // and get out of the way like any other completed turn — with no
        // session record, so it is never written to the chat history either.
        const acknowledgement =
          language() === "it" ? "Va bene, lascio stare." : "Okay, cancelled.";
        assistDeterministic(ids(id), { layer: "abandonment", response: "text" }, 0);
        if (previous) assistClarify(ids(id), "abandoned");
        dismissing = id;
        set({ phase: "done", failed: false, message: acknowledgement });
        await finishAndDismiss(id, acknowledgement);
        return;
      }

      try {
        // Deterministic layers ONLY. Never processMessage: that runs a full
        // chat generation the moment a model happens to be resident. Null
        // means none of them handled it.
        const parseStartedAt = Date.now();
        const result = await processDeterministic(
          text,
          language(),
          undefined,
          handoffOwner(id),
          null,
          pendingQuestion,
        );
        // What the deterministic layer read: for an answered question, the original request
        // completed by the answer. That is the request a written conversation records.
        const read = result?.input ?? text;
        assistDeterministic(
          ids(id),
          result ? { layer: result.layer, response: result.response.type, scheduling: result.scheduling } : null,
          Date.now() - parseStartedAt,
        );
        if (!isCurrent(id)) return;
        if (!result) {
          if (previous) assistClarify(ids(id), "abandoned");
          // Not a scheduling command. The assistant is a catch-all, so unless
          // the user turned it off, ask the model.
          if (await settingEnabled("assist_auto_model")) {
            await runModel(id, text);
          } else if (isCurrent(id)) {
            set({ phase: "fallback", message: text });
          }
          return;
        }
        const res = result.response;
        switch (res.type) {
          case "tool_call": {
            const failed = !res.result.success;
            if (previous) assistClarify(ids(id), "answered", { family: result.scheduling?.family ?? null });
            actionDispatch(ids(id), newActionId(), {
              tool: res.tool,
              attempted: !res.result.lockEscalation,
              success: res.result.success,
              errorCode: res.result.errorCode ?? null,
              error: res.result.error ?? null,
              source: "deterministic",
            });
            // Claimed BEFORE the phase settles, so no app state change can fall between the
            // result appearing and its completion sequence taking ownership of the ending.
            if (!failed) dismissing = id;
            set({ phase: "done", message: res.message, failed });
            if (!failed) {
              // Recorded, not written: the timer IS the outcome, and a
              // conversation only appears if the user asks for one. Recorded
              // WITH its receipt, so Open chat can write down what actually ran
              // without running it again.
              await completeSession(
                id,
                previous ? "clarification" : "deterministic",
                read,
                res.message,
                {
                  ...(res.producer ? { producer: res.producer } : {}),
                  action: { tool: res.tool, parameters: res.parameters, result: res.result, ...(res.wording ? { wording: res.wording } : {}) },
                },
              );
            } else {
              recordFailure(id, read, res.message, { tool: res.tool, parameters: res.parameters, result: res.result, ...(res.wording ? { wording: res.wording } : {}) });
            }
            // A failure stays on screen to be read; a success speaks and goes.
            if (failed) await say(id, res.message);
            else await finishAndDismiss(id, res.message);
            return;
          }
          case "pending_tool_call":
            if (previous) assistClarify(ids(id), "answered", { family: result.scheduling?.family ?? null });
            assistConfirm(ids(id), "proposed", { kind: "tool", tool: res.tool, source: "deterministic" });
            set((state) => ({
              phase: "confirm",
              message: res.message,
              pending: {
                tool: res.tool,
                parameters: res.parameters,
                grounding: parserGrounding(read, language()),
                ...(res.producer ? { producer: res.producer } : {}),
                ...(res.wording ? { wording: res.wording } : {}),
              },
              // Remember the request now; confirm() supplies the outcome.
              session: {
                ...state.session,
                prompt: read,
                kind: previous ? "clarification" : "deterministic",
              },
            }));
            scheduleConfirmExpiry(id);
            await say(id, res.message);
            return;
          case "text": {
            // An explicit provider handoff. Asking first is the confirm
            // step; anything else is a finished answer. A LAUNCH is not
            // spoken: the provider's app is already taking the screen (and,
            // for Voice, the microphone), so LODNARB just gets out of the way.
            if (res.handoff) {
              if (res.handoff.awaitingConfirmation && res.handoff.pendingId) {
                assistConfirm(ids(id), "proposed", { kind: "handoff" });
                set((state) => ({
                  phase: "confirm",
                  message: res.content,
                  handoffPending: { pendingId: res.handoff!.pendingId!, sessionId: id },
                  // Recorded (not written) so Open chat can continue THIS request in a
                  // conversation of its own.
                  session: {
                    ...(state.session.sessionId === id ? state.session : { ...emptySession, sessionId: id }),
                    prompt: text,
                    response: res.content,
                    kind: previous ? "clarification" : "deterministic",
                  },
                }));
                scheduleConfirmExpiry(id);
                await say(id, res.content);
                return;
              }
              await settleHandoff(id, res.handoff.status, res.content);
              return;
            }
            // Prose from a deterministic layer is one of two completely
            // different things, and `resume` is what says which. Getting this
            // wrong is what filed "It's 14:00 in Norway" as a pending
            // question, glued it onto the next invocation's utterance, and
            // sent the pair to the model.
            if (result.resume === undefined) {
              // A FINISHED answer — a world-clock reading, or an
              // acknowledgement. Behaves like any completed deterministic
              // turn: speak it, then get out of the way. Recorded but not
              // written; a conversation only appears if the user asks for one.
              dismissing = id;
              set({ phase: "done", failed: false, message: res.content });
              await completeSession(
                id,
                previous ? "clarification" : "deterministic",
                read,
                res.content,
                res.producer ? { producer: res.producer } : {},
              );
              await finishAndDismiss(id, res.content);
              return;
            }
            // A QUESTION the user still owes an answer to. The surface stays
            // open with an Answer button, and `clarifying` holds the text a
            // follow-up completes — the original utterance for scheduling,
            // or the world-time question minus its ambiguous place, so
            // "Chicago" finishes it without repeating the question.
            assistClarify(ids(id), previous ? "reasked" : "open", {
              reason: result.clarification?.reason ?? result.scheduling?.reason ?? null,
              family: result.clarification?.family ?? result.scheduling?.family ?? null,
              structured: result.clarification !== undefined,
            });
            set((state) => ({
              phase: "clarify",
              message: res.content,
              clarifying: result.resume ?? null,
              clarification: result.clarification ?? null,
              // Recorded (not written) so Open chat can carry the question into a chat where a
              // typed answer completes it.
              session: {
                ...(state.session.sessionId === id ? state.session : { ...emptySession, sessionId: id }),
                prompt: read,
                response: res.content,
                kind: previous ? "clarification" : "deterministic",
              },
            }));
            await say(id, res.content);
            return;
          }
          case "error":
            recordFailure(id, read, res.error);
            set({ phase: "done", failed: true, message: res.error });
            await say(id, res.error);
            return;
        }
      } catch (err) {
        if (!isCurrent(id)) return;
        const message = err instanceof Error ? err.message : String(err);
        recordFailure(id, text, message);
        set({ phase: "done", failed: true, message });
      }
    },

    confirm: async (approved: boolean, opts?: { stopAsking?: boolean }) => {
      cancelAutoFinish();
      const handoff = get().handoffPending;
      if (handoff) {
        // Cleared first so a second tap cannot answer twice; the service's
        // own state transition is the real duplicate-dispatch guard.
        set({ handoffPending: null, phase: "working" });
        assistConfirm(ids(handoff.sessionId), approved ? "approved" : "declined", { kind: "handoff" });
        const actor = { surface: "assist" as const, conversationId: handoffOwner(handoff.ownerSessionId ?? handoff.sessionId) };
        let r: HandoffResult;
        try {
          r = !approved
            ? cancelHandoff(handoff.pendingId, actor, language())
            : opts?.stopAsking
              ? await confirmHandoffAndStopAsking(handoff.pendingId, actor, language())
              : await confirmHandoff(handoff.pendingId, actor, language());
        } catch (err) {
          if (!isCurrent(handoff.sessionId)) return;
          set({ phase: "done", failed: true, message: err instanceof Error ? err.message : String(err) });
          return;
        }
        await settleHandoff(handoff.sessionId, r.status, r.message);
        return;
      }
      const pending = get().pending;
      if (!pending) return;
      const id = get().sessionId;
      set({ pending: null, phase: "working" });
      assistConfirm(ids(id), approved ? "approved" : "declined", { kind: "tool", tool: pending.tool });
      if (!approved) {
        // Says that nothing was done, in the session's language (BUGS #123).
        const cancelled = pending.wording?.cancelled ?? (language() === "it" ? "Annullato." : "Cancelled.");
        set({ phase: "done", message: cancelled, failed: false });
        // Leaves like Done: the interaction is over, so the Activity finishes. A bare
        // dismissal would unmount the card into the full app on whatever chat was open.
        leave("cancelled");
        return;
      }
      let result: ToolCallResult;
      const dispatchStartedAt = Date.now();
      const actionId = newActionId();
      try {
        result = await executeToolCall(
          pending.tool,
          pending.parameters,
          language(),
          pending.grounding,
        );
      } catch (err) {
        result = {
          success: false,
          message: "Action failed",
          error: err instanceof Error ? err.message : String(err),
        };
      }
      actionDispatch(ids(id), actionId, {
        tool: pending.tool,
        attempted: !result.lockEscalation,
        success: result.success,
        errorCode: result.errorCode ?? null,
        error: result.error ?? null,
        source: `confirmed:${pending.grounding.source}`,
      }, Date.now() - dispatchStartedAt);
      if (!isCurrent(id)) return;
      const failed = !result.success;
      // Worded from the result only: completed on success, the failure and its reason otherwise
      // (BUGS #123). A proposal without wording keeps the dispatcher's own receipt.
      const outcome = pending.wording ? outcomeText(pending.wording, result, language()) : result.message;
      if (failed) {
        recordFailure(id, get().session.prompt ?? get().transcript, outcome, {
          tool: pending.tool,
          parameters: pending.parameters,
          result,
          ...(pending.wording ? { wording: pending.wording } : {}),
        });
      }
      if (!failed) dismissing = id;
      set({ phase: "done", message: outcome, failed });
      if (!failed) {
        const session = get().session;
        await completeSession(
          id,
          session.kind ?? "deterministic",
          session.prompt ?? get().transcript,
          outcome,
          {
            ...(pending.producer ? { producer: pending.producer } : {}),
            ...(pending.generation ? { generation: pending.generation } : {}),
            action: {
              tool: pending.tool,
              parameters: pending.parameters,
              result,
              ...(pending.wording ? { wording: pending.wording } : {}),
            },
          },
        );
      }
      if (failed) await say(id, outcome);
      else await finishAndDismiss(id, outcome);
    },

    // Re-opens the system recognizer for another turn. It comes back through
    // the same assistant bridge, so a follow-up is handled exactly like the
    // first — including staying off the model while the parser can still cope.
    listenAgain: async () => {
      stopSpeaking();
      cancelAutoFinish();
      // Set before the recognizer takes the foreground: `listening` is what
      // tells the backgrounding guard that this turn is still going.
      listenedFrom = get().phase;
      set({ phase: "listening" });
      await startAssistCapture();
    },

    // Manual fallback, for when the automatic one is switched off.
    askModel: async () => {
      cancelAutoFinish();
      await runModel(get().sessionId, get().message);
    },

    // The user is taking over (a tap on Open chat, or the spoken command). Always navigates into
    // LODNARB: this interaction's own conversation when something of it can be carried over
    // safely, otherwise a new empty chat with an explanation — never whatever chat was active
    // before the assistant was invoked.
    //
    // Owned by the invocation on screen when it was tapped. Every await is followed by a
    // liveness check: if a newer invocation took the screen meanwhile, this one neither opens
    // anything nor touches that invocation's surface. The only refusals left are a stale tap
    // and a native owner that is not this invocation; both keep the card with a notice.
    openChat: async (select?: SelectConversation, forSessionId?: number, trigger: "tap" | "voice" = "tap") => {
      const id = get().sessionId;
      const tappedAt = Date.now();
      const phaseAtTap = get().phase;
      const report = (
        result: Parameters<typeof assistOpenChat>[1]["result"],
        row: OpenChatRow | null = null,
        conversationId: string | null = null,
      ) =>
        assistOpenChat(
          ids(forSessionId ?? id),
          { trigger, phase: phaseAtTap, row, result, conversationId },
          Date.now() - tappedAt,
        );
      if (!isCurrent(id) || !get().active) {
        report("refused_stale");
        return null;
      }
      // A tap made on an earlier card (replaced by a newer invocation, or already on its way
      // out) is not a request to open this one.
      if (forSessionId !== undefined && forSessionId !== id) {
        report("refused_stale");
        return null;
      }
      if (get().leaving) {
        report("refused_leaving");
        return null;
      }
      // A second tap joins the first rather than writing a second conversation.
      if (openChatInFlight?.sessionId === id) {
        report("joined");
        return openChatInFlight.promise;
      }
      const show = select ?? openChatSelector;

      const it = language() === "it";
      const fail = (): null => {
        if (isCurrent(id)) {
          set({
            openChatError: it
              ? "Non è stato possibile aprire questa richiesta in una chat."
              : "Couldn't open this request in a chat.",
          });
        }
        return null;
      };

      // Writes a NEW conversation for this request; null when the write failed.
      const write = async (
        prompt: string,
        response: string,
        details: Parameters<typeof persistAssistSessionMessages>[1] = {},
      ) => {
        try {
          return await persistAssistSessionMessages(
            { ...emptySession, sessionId: id, prompt, response },
            { ...(get().session.invokedAt ? { promptAt: get().session.invokedAt } : {}), ...details },
          );
        } catch (err) {
          console.warn("[assist] Open chat could not write the request:", err);
          return null;
        }
      };

      // ── What Open chat carries (BUGS #113; owner decisions D-A2, D-A3) ──────────────────
      //
      // Open chat ALWAYS navigates into LODNARB. Whether anything of the request can be
      // carried over is a separate question, answered per card:
      //
      //   completed  the request and its result/receipt, as before — never re-run;
      //   handoff    the request re-owned by the new chat, still awaiting its own confirm;
      //   clarify    the request and the question, and the parser's question re-held for that
      //              conversation, so a TYPED answer completes it through thread chat;
      //   confirm    the card's confirmation is INVALIDATED; the proposal is written as not
      //              run and waits in the chat for a fresh, explicit confirmation (D-A2);
      //   failed     the request and the failure exactly as shown, with the attempted
      //              action's own receipt — never a success, never a re-run;
      //   otherwise  (still listening/working/thinking, nothing to carry, or the write
      //              failed) a NEW empty chat with a one-line explanation.
      //
      // Never the conversation that was open before, never a fabricated result, never a
      // repeated action. Navigation authorizes nothing.
      const run = async (): Promise<string | null> => {
        takingOver = id;
        cancelAutoFinish();
        // The user took over: no completion countdown is owed to this card any more, and if
        // Open chat fails the card stays to be read, ending like any other settled card.
        if (completion?.sessionId === id) completion = null;
        if (dismissing === id) dismissing = 0;
        // #141: the answer keeps playing into the chat unless the user chose otherwise.
        if (await openChatStopsSpeech()) stopSpeaking();
        set({ openChatError: null });

        const s = get().session;
        const own = s.sessionId === id;
        const phase = get().phase;
        let row: OpenChatRow;
        let chatId: string | null = null;
        let extras: OpenChatExtras = {};
        let emptyNotice: string | undefined;
        const couldNotMove = it
          ? "Non è stato possibile spostare qui la richiesta dell'assistente, quindi si è aperta una chat nuova."
          : "The assistant request couldn't be moved here, so a new chat was opened.";

        if (get().handoffPending) {
          row = "handoff";
          // The request and LODNARB's question are written as a new chat, and the SAME pending
          // request is re-owned by it (not recreated), so it can still be sent at most once.
          chatId = (await continueHandoffInChat()) ?? null;
          if (!chatId) emptyNotice = couldNotMove;
        } else if (own && (s.persistedChatId !== null || (s.complete && !!s.prompt && !!s.response))) {
          row = "completed";
          // What this turn already produced — its receipt, never a re-run.
          chatId = await persistSession();
          if (!chatId) emptyNotice = couldNotMove;
        } else if (phase === "clarify" && own && s.prompt) {
          row = "clarify";
          const question = get().clarification;
          const saved = await write(s.prompt, get().message, s.evidence?.producer ? { producer: s.evidence.producer } : {});
          if (saved) {
            chatId = saved.conversationId;
            if (question) {
              holdClarification(saved.conversationId, question, saved.userMessageId);
              extras = {
                notice: it
                  ? "Rispondi qui per completare la richiesta."
                  : "Answer here to finish the request.",
              };
            }
            assistClarify(ids(id), "transferred", {
              reason: question?.reason ?? null,
              family: question?.family ?? null,
              structured: question !== null,
            });
          } else {
            emptyNotice = couldNotMove;
          }
        } else if (phase === "confirm" && get().pending && own && s.prompt) {
          row = "confirm";
          const proposal = get().pending!;
          // Invalidated FIRST: from here the card can no longer confirm it, whatever happens.
          set({ pending: null });
          assistConfirm(ids(id), "invalidated", { kind: "tool", tool: proposal.tool });
          const saved = await write(s.prompt, get().message, {
            proposal: {
              tool: proposal.tool,
              parameters: proposal.parameters,
              ...(proposal.wording ? { wording: proposal.wording } : {}),
            },
            ...(proposal.producer ? { producer: proposal.producer } : {}),
            ...(proposal.generation ? { generation: proposal.generation } : {}),
          });
          if (saved) {
            chatId = saved.conversationId;
            extras = {
              proposal: {
                messageId: saved.assistantMessageId,
                tool: proposal.tool,
                parameters: proposal.parameters,
                grounding: proposal.grounding,
              },
              notice: it
                ? "Non ancora eseguito: confermalo qui per eseguirlo."
                : "Not done yet: confirm it here to run it.",
            };
          } else {
            emptyNotice = it
              ? "L'azione proposta non è stata eseguita e non è stato possibile spostarla qui."
              : "The proposed action was not run, and it couldn't be moved here.";
          }
        } else if (failure?.sessionId === id) {
          row = "failed";
          const f = failure;
          const saved = await write(f.prompt, f.message, f.action ? { action: f.action } : {});
          if (saved) chatId = saved.conversationId;
          else emptyNotice = couldNotMove;
        } else {
          // Nothing finished to carry: still listening, parsing or generating, a request the
          // model was not asked, or a spoken "open chat" with no card. The turn ends here.
          // A spoken "open chat" with no request behind it is simply "open the app".
          row = trigger === "voice" && phase === "working" && !s.prompt ? "empty" : "unfinished";
          abandonGeneration();
          if (row === "unfinished") {
            emptyNotice = it
              ? "La richiesta all'assistente non era finita, quindi non è stata spostata qui."
              : "The assistant request wasn't finished, so it wasn't moved here.";
          }
        }

        // A newer invocation owns the screen now. Its surface is not ours to take down, and
        // this turn's conversation (if one was written) stays in history.
        if (!isCurrent(id)) {
          report("superseded", row, chatId);
          return null;
        }
        let shown: string | null = chatId;
        // No app-side step registered (a test, or a host without the chat screen): the
        // conversation is written and the surface hands over without selecting it.
        try {
          if (show) await show(chatId, chatId ? extras : { ...(emptyNotice ? { notice: emptyNotice } : {}) });
        } catch (err) {
          console.warn("[assist] Open chat could not show the conversation:", err);
          if (chatId === null) {
            report("select_failed", row);
            return fail();
          }
          // The written conversation could not be shown: a new empty chat instead, never some
          // other conversation. It stays in history.
          try {
            await show!(null, { notice: couldNotMove });
            shown = null;
          } catch {
            report("select_failed", row, chatId);
            return fail();
          }
        }
        if (!isCurrent(id)) {
          report("superseded", row, chatId);
          return null;
        }
        // Hand the Activity to the full app, natively, LAST: once transferred no dismissal of
        // this invocation can close it. Anything but a confirmed transfer fails closed on the
        // card (another invocation, or the user's own launch, owns the Activity).
        const token = ownedToken(id);
        if (token) {
          const transferred = await transferAssistInvocation(token);
          assistNative(ids(id), "transfer", transferred);
          if (!isCurrent(id)) {
            report("superseded", row, chatId);
            return null;
          }
          if (transferred !== "transferred") {
            report("not_owner", row, chatId);
            return fail();
          }
          owned = null;
        }
        report(shown ? "opened_conversation" : "opened_empty", row, shown);
        recordEnd("open_chat");
        // The surface is done; the conversation is not. Ending the session stops anything
        // still in flight from speaking over the chat screen. The transient record goes too.
        persistInFlight = null;
        awaitingForeground = 0;
        failure = null;
        listenedFrom = null;
        set({
          active: false,
          // NOT `leaving`: Open Chat stays in LODNARB, and the app is exactly what should
          // render next.
          leaving: false,
          sessionId: 0,
          phase: "idle",
          pending: null,
          clarifying: null,
          clarification: null,
          openChatError: null,
          session: { ...emptySession },
        });
        // The conversation opened, or "" for a new empty chat.
        return shown ?? "";
      };

      const promise = run().finally(() => {
        if (openChatInFlight?.sessionId === id) openChatInFlight = null;
        if (takingOver === id) takingOver = 0;
      });
      openChatInFlight = { sessionId: id, promise };
      return promise;
    },

    setOpenChatSelector: (select: SelectConversation) => {
      openChatSelector = select;
    },

    /** Done — leave and hand the screen back to whatever came before. */
    close: () => leave("done"),

    /**
     * Back — the same thing as Done. Back out of an assistant interaction and
     * the interaction is over: the auto-finish is cancelled, speech stops, the
     * transient state goes, and the Activity finishes so the user lands back in
     * whatever they came from rather than in LODNARB's chat screen.
     */
    back: () => leave("back"),

    dismiss: () => get().endSession(),

    resultPresented: (sessionId: number) => {
      if (!isCurrent(sessionId) || !isResultPhase(get().phase)) return;
      presented = sessionId;
      armCompletion(sessionId);
    },

    keepAlive: () => {
      const { sessionId, autoFinishPending, phase } = get();
      if (!autoFinishPending || sessionId === 0) return;
      if (phase !== "answer") return;
      // Reading is activity: the armed window (a long answer's inactivity window, or a short
      // answer's result window under a large font) starts over at its own length.
      if (armedWindow?.sessionId === sessionId) {
        startResultTimer(sessionId, armedWindow.ms, armedWindow.kind);
      }
    },

    cancelMoveToChat: () => {
      const { sessionId, resultDeadline } = get();
      if (resultDeadline?.sessionId !== sessionId || resultDeadline.kind !== "move_to_chat") return;
      cancelAutoFinish();
      armedWindow = null;
      void Promise.all([loadLongAnswerDismissSeconds(), cutOffSpeech]).then(([seconds]) => {
        if (!isCurrent(sessionId)) return;
        completion = { sessionId, ms: seconds * 1000, kind: "long_answer" };
        armCompletion(sessionId);
      });
    },

    endSession: () => {
      // ── Invalidate, synchronously, before anything else ────────────────
      //
      // This `set` is the cancellation. Zeroing sessionId makes every
      // continuation still in flight — a generation about to return, a TTS
      // callback, a scheduled auto-finish, a persist about to resolve — fail
      // its own liveness check, so none of them can draw, speak, write or
      // dismiss. It is a plain state write: it cannot block, and the surface
      // unmounts on the next render rather than after some await.
      //
      // Everything below is cleanup. It runs after the user has already got
      // their answer.
      const wasGenerating = get().phase === "thinking";
      // An ordinary launch calls this with no session left. An answer still playing then is one
      // Open chat carried into the chat on purpose (#141), and is not this call's to silence.
      const hadSession = get().sessionId !== 0;
      dropHandoffPending();
      set({
        active: false,
        // Not on the way out by default. `leave()` sets this again right
        // after; every other caller (the launch gate, backgrounding) wants the
        // ordinary app, not a blank screen.
        leaving: false,
        // No session is live. Nothing already in flight can match this, and
        // the next invocation gets a strictly higher id, so nothing from this
        // turn can ever speak or draw again.
        sessionId: 0,
        phase: "idle",
        transcript: "",
        message: "",
        failed: false,
        pending: null,
        clarifying: null,
        clarification: null,
        openChatError: null,
        // The transient record goes with it. A model answer that was written
        // down stays in history — this clears the in-memory session, never the
        // conversation. A deterministic turn was never written and now never
        // will be, which is the point.
        session: { ...emptySession },
      });
      // Nothing is owed to a session that no longer exists.
      failure = null;
      listenedFrom = null;
      awaitingForeground = 0;
      dismissing = 0;
      completion = null;
      armedWindow = null;
      owned = null;

      // ── Cleanup ────────────────────────────────────────────────────────
      cancelAutoFinish();
      if (hadSession) stopSpeaking();
      // A write started by this session must not be handed to the next one.
      // The write itself still completes — clearing the surface never unwrites
      // a conversation — this only drops our claim on its promise.
      persistInFlight = null;
      // Stop the model. Without this the weights keep decoding to their token
      // limit after the user has left: the guard above already stops the
      // ANSWER from appearing, but llama.cpp saturating every core is what
      // made Back feel like it had done nothing — the UI thread was starved
      // for the seconds it took the abandoned generation to finish. Signals
      // the native decode loop; never awaited, because waiting for the thing
      // being cancelled is the bug.
      if (wasGenerating) stopGeneration({ surface: "assist" }).catch(() => {});
    },

    endIfSettled: (appState?: "active" | "background") => {
      if (appState) lastAppState = appState;
      if (get().leaving) {
        // The Activity going to the background IS the leave landing. Stay on the bare
        // background: mounting the navigator now would flash the app, on whatever chat was
        // selected, inside an Activity that is on its way out.
        if (appState === "background") return;
        // The app came to the front with the interaction already over. If it is the left
        // invocation's OWN Activity arriving late, it is finished too, not shown.
        if (appState === "active" && leftAwaitingForeground !== 0) {
          leftAwaitingForeground = 0;
          finishAssistantActivity();
          return;
        }
        // Otherwise it is the user bringing LODNARB back: show the app. A stale flag here would
        // hold the root on a bare background.
        leftAwaitingForeground = 0;
        set({ leaving: false });
      }
      if (!get().active) return;
      const id = get().sessionId;
      // This invocation's own Activity arriving (the warm path) is not the user returning to
      // an abandoned turn — whatever phase the turn has already reached.
      if (appState === "active" && awaitingForeground === id) {
        awaitingForeground = 0;
        // Now the card is actually in front: a result waiting to be seen starts its countdown.
        armCompletion(id);
        return;
      }
      // Still waiting on the recognizer, the parser or the model: the turn is
      // alive even though the screen isn't.
      if (BUSY_PHASES.has(get().phase)) return;
      // The invocation that is bringing the app forward may already be at its confirm step;
      // the arrival of the foreground is not the user walking away from it.
      if (appState === "active" && get().phase === "confirm") return;
      // A completion sequence or an Open chat in progress owns ending this turn, and ends it
      // properly — finishing the Activity, or showing this turn's own conversation.
      if (dismissing === id || takingOver === id) return;
      const token = ownedToken(id);
      recordEnd(appState === "active" ? "returned_to_app" : "backgrounded");
      get().dismiss();
      if (!token) return;
      // Natively too. Gone to the background: its Activity is closed there (finished, or its
      // task kept behind), so no late resume brings this card's app back. Came back to the
      // front: the user is returning to LODNARB, and the full app owns the Activity from now on.
      if (appState === "active") void transferAssistInvocation(token);
      else void finishAssistInvocation(token);
    },

    adoptLaunch: (launch: AssistLaunch | null): LaunchAdoption => {
      const id = get().sessionId;
      const owned = get().active ? ownedToken(id) : null;
      // No native contract (or its Activity hooks never ran: `none`), or a verified ordinary
      // launch: the app shows, and anything left over from an earlier invocation ends here —
      // except the live invocation whose own arrival (or recreation) is still to come. That
      // one is not left over, and its card is about to be shown in this very task.
      if (launch === null || launch.state === "app" || launch.state === "none") {
        if (owned !== null && owned === launch?.awaiting) return "kept";
        recordEnd("launch_app");
        get().endSession();
        return "app";
      }
      // An Activity whose invocation is over: native dismisses it before it is shown. Nothing
      // here may end the live session another Activity may be showing.
      if (launch.state === "ended") return "ended";
      // The Activity this answer would describe is gone and was not being closed: this root is
      // not an ordinary launch, and may not end or close any invocation on its strength.
      if (launch.state === "unknown") return "unknown";
      if (owned !== null && owned === launch.token) return "kept";
      // Bound to a live invocation that has not been read yet. It is not this runtime's to
      // close: the caller reads it now (exactly once — the event path may get there first).
      if (launch.state === "pending") return "pending";
      // Bound to an invocation this runtime is not showing (expired before it was read, or
      // lost). Close it; never fall through to the full app on whatever chat was selected.
      recordEnd("launch_refused");
      get().endSession();
      set({ leaving: true });
      if (launch.token) void finishAssistInvocation(launch.token);
      return "refused";
    },

    userLeft: (token: string) => {
      const id = get().sessionId;
      if (!isCurrent(id) || ownedToken(id) !== token || !get().active) return;
      if (BUSY_PHASES.has(get().phase) || takingOver === id) return;
      leave("home");
    },
  };
});
