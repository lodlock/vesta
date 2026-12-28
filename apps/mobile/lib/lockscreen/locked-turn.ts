/**
 * One assistant turn while the keyguard is SHOWING, presented on the lock-screen surface
 * (LodnarbVoiceActivity's own small panel; MainActivity — the whole app — is never shown).
 *
 * Not a second pipeline. The turn runs through the ordinary one, with the lock gate on:
 *
 *   utterance
 *     → abandonment / explicit provider / scheduling / world time   (processDeterministic)
 *     → router → one-shot model                                     (processMessage)
 *     → dispatchToolCall: lock policy FIRST, then validation, grounding, admission
 *     → this file: present the outcome as the policy allows, or escalate
 *
 * What this file adds is only the SURFACE: which outcome the lock screen may show, and the
 * buttons it offers. Every decision about whether something may run while locked is taken from
 * LODNARB's own capability classification (`lockAdmission`) at dispatch, never from a model and
 * never from here by inspecting text.
 *
 *   allow_locked            run; show and speak the result
 *   allow_locked_redacted   run; show a fixed status line; the result is revealed only on
 *                           `reveal`, which re-reads the keyguard itself
 *   defer_until_unlock      provider handoffs: held by the handoff executor; the surface says
 *                           so, and the request continues on LODNARB's next foreground after
 *                           unlock (re-read, revalidated, exactly once — the executor's job)
 *   require_unlock          nothing ran; the surface asks for the user's own unlock and, on
 *                           success, the ORIGINAL utterance goes through the normal unlocked
 *                           path from the start — so it is revalidated by construction
 *
 * General questions are one-shot: empty history, and `lockScreen` keeps memories and knowledge
 * files out of the prompt (see ProcessOptions.lockScreen). Nothing is persisted to chat history
 * from the lock screen unless the user asks for it:
 *
 *   Open chat               offered on a finished answer/result, a withheld one, a held provider
 *                           request and a provider question. After the user's own unlock (the
 *                           surface asks for it; `open_chat` re-reads the keyguard), the turn is
 *                           WRITTEN as a new conversation — the original utterance and the
 *                           result already produced, with its provenance (./continuation.ts,
 *                           ./provenance.ts). Nothing is generated or executed again; a pending
 *                           provider request moves to the conversation as the SAME request.
 */

import { processDeterministic, processMessage, executeToolCall } from "../orchestrator/orchestrator";
import type { Language, OrchestratorResponse, ToolCallResult } from "../orchestrator/types";
import { parserGrounding, type Grounding } from "../scheduling/grounding";
import { isAbandoned, abandonmentAcknowledgement } from "../scheduling/cancellation";
import { visibleAnswer, spokenAnswer } from "../assist/response-text";
import { t as message } from "../strings";
import { endAtSentence, wasCutOff } from "../assist/long-answer";
import { cancelHandoff, confirmHandoff, transferHandoffToChat } from "../frontier-handoff/service";
import type { HandoffActor } from "../frontier-handoff/executor";
import { isLoaded, stopGeneration } from "../llm/llm-engine";
import type { GenerationMetadata } from "../llm/generation-metadata";
import type { MessageProducer } from "../orchestrator/message-producer";
import type { LockedTurnRecord, WrittenContinuation } from "./continuation";
import type { LockScreenProducer } from "./provenance";
import {
  lockAdmission,
  resolveLockPolicy,
  runsWhileLocked,
  type LockCapabilityId,
  type LockEscalation,
  type LockGate,
  type LockOverrides,
  type LockPolicy,
} from "./policy";

/**
 * What the lock-screen surface shows. Every variant is lock-safe text LODNARB chose to show.
 * `continuable`: the surface offers Open chat (present only when true).
 */
export type LockedOutcome =
  /** The request is in hand (sent at once, so the surface knows JS is alive). */
  | { kind: "working"; text?: string }
  /** A finished result, shown (and spoken) on the lock screen. */
  | { kind: "result"; text: string; failed: boolean; continuable?: true }
  /** Redacted: a fixed status line. The result itself waits for `reveal` after unlock. */
  | { kind: "withheld"; text: string; continuable?: true }
  /** Confirm/Cancel for an action that may run here, or a provider handoff to hold. */
  | { kind: "confirm"; text: string; continuable?: true }
  /** A provider handoff held by LODNARB; it continues after unlock. Done keeps it held. */
  | { kind: "deferred"; text: string; continuable?: true }
  /** Nothing ran. Ask for the user's unlock; on success the utterance is redelivered. */
  | { kind: "require_unlock"; text: string; escalation: LockEscalation | null }
  /** Open chat: the turn is written and the app will show it. The surface opens the app. */
  | { kind: "opened" }
  /** The turn is over; the surface may close. */
  | { kind: "closed" };

export type LockedAction = "confirm" | "cancel" | "reveal" | "dismiss" | "open_chat";

export type KeyguardState = "locked" | "unlocked" | "unknown";

export interface LockedTurnPorts {
  /**
   * Claims the invocation from the surface before anything runs. False: the surface already
   * gave up waiting and sent it down the unlock path, so running it here would run it twice.
   */
  claim(invocationId: number): Promise<boolean>;
  present(invocationId: number, outcome: LockedOutcome): void;
  keyguard(): Promise<KeyguardState>;
  overrides(): Promise<LockOverrides>;
  language(): Language;
  /** The assistant's "speak answers" setting allows speech. */
  speechEnabled(): Promise<boolean>;
  speak(text: string, lang: Language): Promise<void>;
  stopSpeaking(): void;
  /** The "Stop speaking on Open chat" setting. */
  openChatStopsSpeech(): Promise<boolean>;
  /** The assistant's "ask the model when the parser declines" setting. */
  autoModel(): Promise<boolean>;
  ensureModelLoaded(): Promise<void>;
  now(): number;
  /** Open chat: writes the finished turn as a new conversation (no generation, no dispatch). */
  writeTurn(record: LockedTurnRecord, now: number): Promise<WrittenContinuation | null>;
  /** Open chat: the conversation the app shows when it comes up. */
  openConversation(conversationId: string): void;
}

/**
 * The orchestrator's own record of the run behind a result: the producer record it froze and,
 * for a model-backed turn, the generation metadata. Carried as produced, so Open chat writes the
 * same diagnostics the assistant overlay writes (lib/store/assist-session.ts). Never invented:
 * a field the orchestrator did not return stays absent.
 */
interface RunEvidence {
  readonly producer?: MessageProducer;
  readonly generation?: GenerationMetadata;
}

const runEvidence = (res: { producer?: MessageProducer; generation?: GenerationMetadata },
  withGeneration: boolean): RunEvidence => ({
  ...(res.producer ? { producer: res.producer } : {}),
  ...(withGeneration && res.generation ? { generation: res.generation } : {}),
});

type Confirmable =
  | { kind: "tool"; tool: string; parameters: Record<string, unknown>; grounding: Grounding; evidence: RunEvidence }
  | { kind: "handoff"; pendingId: string; evidence: RunEvidence };

interface LiveTurn {
  readonly id: number;
  readonly lang: Language;
  readonly gate: LockGate;
  readonly text: string;
  readonly invokedAt: number;
  /** The keyguard as read when the turn started; recorded as provenance only. */
  readonly keyguardAtStart: KeyguardState;
  confirm: Confirmable | null;
  /** A provider handoff this turn left held for unlock. */
  deferred: string | null;
  /** A redacted result, shown only after `reveal` finds the keyguard gone. */
  withheld: string | null;
  generating: boolean;
  /** What Open chat would write: the turn as already produced. Null: nothing to continue. */
  record: LockedTurnRecord | null;
  /** The outcome on screen, re-sent when Open chat finds the keyguard still showing. */
  last: LockedOutcome | null;
  /** Writes a cut-off answer to the history when the surface closes without Open chat. */
  keep: (() => void) | null;
}

// One lock-screen turn at a time: the surface is one activity, and a new invocation replaces it.
let live: LiveTurn | null = null;

const isLive = (t: LiveTurn) => live === t;

/** The handoff owner for a lock-screen invocation. Distinct from the overlay's owners. */
export const lockHandoffOwner = (id: number): HandoffActor => ({ surface: "assist", conversationId: `lock-assist:${id}` });

const T = {
  done: { en: "Done.", it: "Fatto." },
  failed: { en: "That didn't work.", it: "Non è andato a buon fine." },
  answerReady: { en: "Your answer is ready. Unlock to read it.", it: "La risposta è pronta. Sblocca per leggerla." },
  unlockToContinue: { en: "Unlock to continue.", it: "Sblocca per continuare." },
  unlockToAnswer: { en: "Unlock to answer.", it: "Sblocca per rispondere." },
  cancelled: { en: "Cancelled.", it: "Annullato." },
  noAnswer: { en: "No answer.", it: "Nessuna risposta." },
  continueAfterUnlock: { en: "I'll continue after you unlock.", it: "Continuerò dopo lo sblocco." },
  moreInChat: {
    en: "This answer is longer. To continue it, unlock the phone and tap Open chat.",
    it: "Questa risposta è più lunga. Per continuarla, sblocca il telefono e tocca Open chat.",
  },
  chatFailed: { en: "Couldn't open the chat.", it: "Non è stato possibile aprire la chat." },
} as const;
const t = (k: keyof typeof T, lang: Language) => T[k][lang];

const CONTINUABLE: ReadonlySet<LockedOutcome["kind"]> = new Set(["result", "withheld", "confirm", "deferred"]);

/** Sends the outcome to the surface, and speaks it when the policy lets it be heard. */
async function show(turn: LiveTurn, ports: LockedTurnPorts, outcome: LockedOutcome, spoken: string | null): Promise<void> {
  if (!isLive(turn)) return;
  const shown = turn.record && CONTINUABLE.has(outcome.kind) ? { ...outcome, continuable: true as const } : outcome;
  turn.last = shown;
  ports.present(turn.id, shown);
  if (spoken && (await ports.speechEnabled()) && isLive(turn)) {
    await ports.speak(spokenAnswer(spoken), turn.lang).catch(() => {});
  }
}

/** Records the turn as produced, so Open chat can write it (and only it) later. */
function produced(turn: LiveTurn, ports: LockedTurnPorts, response: string, capability: LockCapabilityId,
  lockPolicy: LockPolicy, producer: LockScreenProducer, evidence: RunEvidence = {}): void {
  const ran = producer.kind !== "handoff";
  turn.record = {
    prompt: turn.text,
    response,
    ...(evidence.generation ? { generation: evidence.generation } : {}),
    ...(evidence.producer ? { producer: evidence.producer } : {}),
    origin: {
      v: 1,
      origin: "lockscreen_assist",
      invocationId: turn.id,
      invokedAt: turn.invokedAt,
      completedAt: ports.now(),
      capability,
      lockPolicy,
      // Nothing ran for a provider request. Otherwise: what the keyguard said when the turn began.
      executedWhileLocked: !ran ? false : turn.keyguardAtStart === "unknown" ? null : turn.keyguardAtStart === "locked",
      alreadyProduced: true,
      producer,
    },
  };
}

function escalate(turn: LiveTurn, ports: LockedTurnPorts, escalation: LockEscalation | null, question?: string): Promise<void> {
  // Whatever stricter policy was reached, here it means "not on the lock screen": nothing ran,
  // and the request continues only through the user's own unlock. A capability that is held
  // instead (provider handoffs) never escalates — the executor holds it.
  const text = question ? `${question} ${t("unlockToAnswer", turn.lang)}` : t("unlockToContinue", turn.lang);
  return show(turn, ports, { kind: "require_unlock", text, escalation }, null);
}

/** A finished result under `policy`: shown in full, or only as a status line. */
function finished(turn: LiveTurn, ports: LockedTurnPorts, policy: LockPolicy, text: string, failed: boolean,
  statusLine: string): Promise<void> {
  if (policy === "allow_locked") return show(turn, ports, { kind: "result", text, failed }, text);
  turn.withheld = text;
  return show(turn, ports, { kind: "withheld", text: statusLine }, statusLine);
}

/** A tool result reached on this surface (it passed the lock gate, or it carries an escalation). */
function toolOutcome(turn: LiveTurn, ports: LockedTurnPorts, tool: string, parameters: Record<string, unknown>,
  message: string, result: ToolCallResult, evidence: RunEvidence = {}): Promise<void> {
  if (result.lockEscalation) return escalate(turn, ports, result.lockEscalation);
  const admission = lockAdmission(tool, turn.gate);
  // Defensive: a result can only reach here through the gate, which admitted it.
  if (!admission.executable) return escalate(turn, ports, admission.escalation);
  const text = result.success ? message : result.message;
  // The receipt is what was dispatched, once. Open chat writes it down; it never dispatches.
  produced(turn, ports, text, admission.resolved.capability, admission.resolved.policy,
    { kind: "tool", tool, success: result.success, executedAt: ports.now(), parameters: { ...parameters } }, evidence);
  return finished(turn, ports, admission.resolved.policy, text, !result.success,
    t(result.success ? "done" : "failed", turn.lang));
}

/** A proposal awaiting the user's yes: offered here only when it may run here, in full view. */
function proposal(turn: LiveTurn, ports: LockedTurnPorts, tool: string, parameters: Record<string, unknown>,
  message: string, grounding: Grounding, evidence: RunEvidence): Promise<void> {
  const admission = lockAdmission(tool, turn.gate);
  if (!admission.executable) return escalate(turn, ports, admission.escalation);
  // A confirmation is a decision about details; a redacted surface cannot show them.
  if (admission.resolved.policy !== "allow_locked") {
    return escalate(turn, ports, { capability: admission.resolved.capability, policy: admission.resolved.policy, tool });
  }
  turn.confirm = { kind: "tool", tool, parameters, grounding, evidence };
  return show(turn, ports, { kind: "confirm", text: message }, message);
}

async function handoffOutcome(turn: LiveTurn, ports: LockedTurnPorts, status: string, message: string,
  pendingId: string | null, awaitingConfirmation: boolean, evidence: RunEvidence = {}): Promise<void> {
  const policy = resolveLockPolicy("provider_handoff", turn.gate.overrides).policy;
  if (awaitingConfirmation && pendingId) {
    // The provider's own confirmation policy, unchanged by the lock: asked here, and a yes is
    // a yes to HOLDING it — the launch still waits for unlock. Unlocking is never a yes.
    turn.confirm = { kind: "handoff", pendingId, evidence };
    // Open chat moves the question itself, unanswered, to the conversation.
    produced(turn, ports, message, "provider_handoff", policy, { kind: "handoff", pendingId, status }, evidence);
    return show(turn, ports, { kind: "confirm", text: message }, message);
  }
  if (status === "pending_unlock" || status === "pending_foreground") {
    turn.deferred = pendingId;
    if (pendingId) produced(turn, ports, message, "provider_handoff", policy, { kind: "handoff", pendingId, status }, evidence);
    const text = `${message} ${t("continueAfterUnlock", turn.lang)}`;
    return show(turn, ports, { kind: "deferred", text }, text);
  }
  if (status === "launched") {
    // Unreachable while the keyguard shows (the executor holds; the native launcher refuses).
    // Reported as what happened, nothing more.
    return show(turn, ports, { kind: "result", text: message, failed: false }, null);
  }
  const failed = status !== "cancelled";
  return show(turn, ports, { kind: "result", text: message, failed }, message);
}

async function respond(turn: LiveTurn, ports: LockedTurnPorts, text: string, res: OrchestratorResponse,
  source: "deterministic" | "model", resume?: string): Promise<void> {
  switch (res.type) {
    case "tool_call":
      return toolOutcome(turn, ports, res.tool, res.parameters, res.message, res.result,
        runEvidence(res, source === "model"));
    case "pending_tool_call":
      return proposal(turn, ports, res.tool, res.parameters, res.message,
        source === "deterministic" ? parserGrounding(text, turn.lang) : { source: "model", utterance: text, lang: turn.lang },
        runEvidence(res, source === "model"));
    case "error":
      return show(turn, ports, { kind: "result", text: res.error, failed: true }, res.error);
    case "text": {
      if (res.lockEscalation) return escalate(turn, ports, res.lockEscalation);
      if (res.handoff) {
        return handoffOutcome(turn, ports, res.handoff.status, res.content, res.handoff.pendingId,
          res.handoff.awaitingConfirmation, runEvidence(res, source === "model"));
      }
      // A question the user still owes an answer to. Answering it is a conversation, which
      // belongs to the unlocked assistant: the original utterance is redelivered there.
      if (resume !== undefined) return escalate(turn, ports, null, res.content);
      // A finished answer: a deterministic world-time reading, or the one-shot model's prose.
      const policy = resolveLockPolicy("general_questions", turn.gate.overrides).policy;
      if (!runsWhileLocked(policy)) {
        return escalate(turn, ports, { capability: "general_questions", policy, tool: null });
      }
      const full = source === "model" ? visibleAnswer(res.content) : res.content;
      const cutOff = source === "model" && wasCutOff(res.generation);
      const answer = cutOff && full ? endAtSentence(full) : full;
      if (!answer) return show(turn, ports, { kind: "result", text: t("noAnswer", turn.lang), failed: true }, null);
      // The answer exactly as produced — the one Open chat writes; the model is never asked again.
      const evidence = runEvidence(res, source === "model");
      const gen = evidence.generation;
      produced(turn, ports, answer, "general_questions", policy,
        source === "model"
          ? { kind: "model", ...(gen?.modelName ? { modelName: gen.modelName } : {}),
              ...(gen ? { backendLabel: gen.backendLabel } : {}) }
          : { kind: "deterministic" },
        evidence);
      if (cutOff) {
        const record = turn.record;
        turn.keep = () => { if (record) void ports.writeTurn(record, ports.now()).catch(() => null); };
        return finished(turn, ports, policy, `${answer}\n\n${t("moreInChat", turn.lang)}`, false, t("answerReady", turn.lang));
      }
      return finished(turn, ports, policy, answer, false, t("answerReady", turn.lang));
    }
  }
}

/** Ends the live turn: a question still waiting is withdrawn; a HELD handoff stays held. */
function endLive(): void {
  const prev = live;
  if (!prev) return;
  live = null;
  prev.keep?.();
  if (prev.confirm?.kind === "handoff") cancelHandoff(prev.confirm.pendingId, lockHandoffOwner(prev.id), prev.lang);
  if (prev.generating) stopGeneration({ surface: "assist" }).catch(() => {});
}

/**
 * Runs one lock-screen turn for `text` (invocation `id`). Resolves once the surface has its
 * outcome; a confirm/reveal/cancel later arrives through {@link runLockedAction}.
 */
export async function runLockedTurn(text: string, id: number, ports: LockedTurnPorts): Promise<void> {
  let claimed = false;
  try {
    claimed = await ports.claim(id);
  } catch {
    claimed = false;
  }
  if (!claimed) return;
  ports.stopSpeaking();
  endLive();
  const lang = ports.language();
  const invokedAt = ports.now();
  let overrides: LockOverrides = {};
  try {
    overrides = await ports.overrides();
  } catch {
    overrides = {}; // the defaults, which are never weaker than the floors
  }
  let keyguardAtStart: KeyguardState = "unknown";
  try {
    keyguardAtStart = await ports.keyguard();
  } catch {
    keyguardAtStart = "unknown";
  }
  const turn: LiveTurn = { id, lang, gate: { overrides }, text, invokedAt, keyguardAtStart, confirm: null,
    deferred: null, withheld: null, generating: false, record: null, last: null, keep: null };
  live = turn;
  ports.present(id, { kind: "working" });

  try {
    // "…actually, cancel": nothing parses, dispatches or loads.
    if (isAbandoned(text, lang)) {
      const ack = abandonmentAcknowledgement(lang);
      return await show(turn, ports, { kind: "result", text: ack, failed: false }, ack);
    }

    const det = await processDeterministic(text, lang, new Date(), lockHandoffOwner(id).conversationId, turn.gate);
    if (!isLive(turn)) return;
    if (det) return await respond(turn, ports, text, det.response, "deterministic", det.resume);

    // The model. Its lock policy is decided before anything loads.
    const policy = resolveLockPolicy("general_questions", overrides).policy;
    if (!runsWhileLocked(policy)) {
      return await escalate(turn, ports, { capability: "general_questions", policy, tool: null });
    }
    if (!(await ports.autoModel())) return await escalate(turn, ports, null);
    turn.generating = true;
    const wasLoaded = isLoaded();
    if (!wasLoaded) ports.present(id, { kind: "working", text: message("model.loading") });
    await ports.ensureModelLoaded();
    if (!isLive(turn)) return;
    if (!wasLoaded) ports.present(id, { kind: "working" });
    const res = await processMessage(text, [], lang, undefined, undefined, undefined, {
      assistMode: true,
      lockScreen: turn.gate,
    });
    turn.generating = false;
    if (!isLive(turn)) return;
    return await respond(turn, ports, text, res, "model");
  } catch (err) {
    turn.generating = false;
    if (!isLive(turn)) return;
    ports.present(id, { kind: "result", text: err instanceof Error ? err.message : String(err), failed: true });
  }
}

/** A button on the lock-screen surface. Acts only for the live invocation it belongs to. */
export async function runLockedAction(id: number, action: LockedAction, ports: LockedTurnPorts): Promise<void> {
  const turn = live;
  if (!turn || turn.id !== id) {
    // A stale button: nothing of that invocation is live. The surface closes.
    if (action !== "dismiss") ports.present(id, { kind: "closed" });
    return;
  }
  const owner = lockHandoffOwner(id);

  switch (action) {
    case "dismiss":
      // Done / Back. A held handoff STAYS held — the user said "later", not "no".
      ports.stopSpeaking();
      endLive();
      return;

    case "reveal": {
      // The keyguard is re-read HERE: the surface asking is not evidence that it is gone.
      const text = turn.withheld;
      if (text === null) return;
      if ((await ports.keyguard()) !== "unlocked") {
        return show(turn, ports, { kind: "withheld", text: t("answerReady", turn.lang) }, null);
      }
      turn.withheld = null;
      return show(turn, ports, { kind: "result", text, failed: false }, null);
    }

    case "cancel": {
      ports.stopSpeaking();
      const c = turn.confirm;
      turn.confirm = null;
      turn.record = null; // a cancelled request is nothing to continue
      if (c?.kind === "handoff") cancelHandoff(c.pendingId, owner, turn.lang);
      if (turn.deferred) {
        cancelHandoff(turn.deferred, owner, turn.lang);
        turn.deferred = null;
      }
      await show(turn, ports, { kind: "result", text: t("cancelled", turn.lang), failed: false }, null);
      return;
    }

    case "confirm": {
      const c = turn.confirm;
      if (!c) return;
      // Cleared first so a second tap cannot answer twice.
      turn.confirm = null;
      turn.record = null; // the answer to the question, not the question, is what continues
      ports.present(id, { kind: "working" });
      if (c.kind === "handoff") {
        const r = await confirmHandoff(c.pendingId, owner, turn.lang);
        if (!isLive(turn)) return;
        return handoffOutcome(turn, ports, r.status, r.message, r.pendingId, r.awaitingConfirmation, c.evidence);
      }
      let result: ToolCallResult;
      try {
        // The lock gate again, at the dispatch this confirm causes.
        result = await executeToolCall(c.tool, c.parameters, turn.lang, c.grounding, turn.gate);
      } catch (err) {
        result = { success: false, message: err instanceof Error ? err.message : String(err) };
      }
      if (!isLive(turn)) return;
      // The proposal's own record (as the overlay keeps it): the confirm is the user's yes, not
      // a second run, and the stored receipt says what became of it.
      return toolOutcome(turn, ports, c.tool, c.parameters, result.message, result, c.evidence);
    }

    case "open_chat":
      return openChat(turn, ports);
  }
}

/**
 * Open chat. The surface has already had the user unlock; the keyguard is re-read HERE all the
 * same — the surface asking is not evidence that it is gone. Writes the turn as it was produced
 * and moves a pending provider request to the new conversation. Generates nothing, executes
 * nothing: the turn already ran.
 */
async function openChat(turn: LiveTurn, ports: LockedTurnPorts): Promise<void> {
  const record = turn.record;
  if (!record) return; // offered only with a record; a stale tap continues nothing
  if ((await ports.keyguard()) !== "unlocked") {
    if (isLive(turn) && turn.last) ports.present(turn.id, turn.last);
    return;
  }
  if (!isLive(turn)) return;
  // Detached before the first write: a Done/Back racing it is then stale, and cannot cancel the
  // request that is about to move.
  live = null;
  // #141: the answer keeps playing into the chat unless the user chose otherwise, as on the
  // unlocked surface.
  if (await ports.openChatStopsSpeech()) ports.stopSpeaking();
  const owner = lockHandoffOwner(turn.id);
  const question = turn.confirm?.kind === "handoff" ? turn.confirm.pendingId : null;
  const producer = record.origin.producer;
  let written: WrittenContinuation | null = null;
  try {
    written = await ports.writeTurn(record, ports.now());
  } catch {
    written = null;
  }
  const moved = !!written && producer.kind === "handoff"
    && transferHandoffToChat(producer.pendingId, owner,
      { surface: "chat", conversationId: written.conversationId, messageId: written.userMessageId },
      written.assistantMessageId);
  // A question that did not move has no one left to answer it: declined, as the overlay does.
  // A request already confirmed and held keeps its lock-screen owner and still continues on
  // LODNARB's next foreground.
  if (question && !moved) cancelHandoff(question, owner, turn.lang);
  if (!written) {
    ports.present(turn.id, { kind: "result", text: t("chatFailed", turn.lang), failed: true });
    return;
  }
  ports.openConversation(written.conversationId);
  ports.present(turn.id, { kind: "opened" });
}

/** Test seam. */
export function __resetLockedTurnForTests(): void {
  live = null;
}
