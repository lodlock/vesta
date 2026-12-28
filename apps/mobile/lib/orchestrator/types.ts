// Core types for the LODNARB orchestrator

import type { LockEscalation } from "../lockscreen/policy";

export type Language = "it" | "en";

/**
 * The assistant language when none is stored. English: the UI is English-only and
 * no other localization exists yet (docs/BUGS.md #102). A stored choice always wins.
 */
export const DEFAULT_LANGUAGE: Language = "en";

/** The stored `language` config value, or [DEFAULT_LANGUAGE] when absent or unknown. */
export function languageFromConfig(raw: string | null | undefined): Language {
  return raw === "it" || raw === "en" ? raw : DEFAULT_LANGUAGE;
}

export interface ParsedToolCall {
  tool: string;
  parameters: Record<string, unknown>;
  message?: string;
}

/**
 * What produced this response, when a model did.
 *
 * Absent on every deterministic answer (a timer, a world-clock question, an
 * abandoned utterance) because no generation happened — and absent, not zeroed,
 * is the correct record of that. Never present on `error`: a turn that failed
 * has no assistant message to attach provenance to, which is what keeps a
 * failed attempt's numbers off the reply that eventually succeeds.
 */
export type GeneratedBy = {
  generation?: import("../llm/generation-metadata").GenerationMetadata;
  /**
   * What handled this turn and wrote its visible text — deterministic layer, router, local or
   * remote model — whether or not a model ran. Attached once, by `processMessage`, to every
   * non-error response. See ./message-producer.
   */
  producer?: import("./message-producer").MessageProducer;
};

/**
 * Reasoning the model produced for this turn, when LODNARB replaced its answer.
 *
 * A tool turn's visible text is the tool's own confirmation or its result, and
 * a guard's refusal, a loop-protection message and the "cut off" notice are
 * LODNARB's own sentences. In every one of those cases the reasoning the model
 * had just streamed into the Thinking block was simply gone when the turn
 * completed: it lived only in the streaming buffer, and the message that
 * replaced it carried no trace of it. Physically observed on a `general_chat`
 * turn, where a 766-character block streamed, the tool ran, and the block
 * vanished with it.
 *
 * Present ONLY when the rendered answer is not the model's own prose — a prose
 * turn persists its raw text, so its reasoning markup is already in `content`
 * and duplicating it here would draw the block twice.
 *
 * It is the reasoning TEXT, without markers, capped at
 * {@link MAX_RETAINED_REASONING_CHARS}: a presentation value for a collapsible
 * block, not a transcript. It never enters `content`, so no path that turns
 * messages into a prompt can pick it up and no stored bytes change — the same
 * arrangement, and the same reason, as `Message.failure`.
 */
export type WithRetainedReasoning = {
  reasoning?: string;
};

/**
 * The cap on a retained reasoning block, in characters.
 *
 * A bound rather than the whole thing, because this is display state for a
 * collapsible block and a runaway reasoning loop can produce thousands of
 * tokens of it. Generous enough that an ordinary block is never touched.
 */
export const MAX_RETAINED_REASONING_CHARS = 4000;

/**
 * Present only on a deterministic answer to an EXPLICIT provider command ("Ask ChatGPT …").
 * `content` is LODNARB's own sentence about the handoff; this says whether a pending request is
 * waiting for the user's yes/no, so the surface can draw Confirm/Cancel for it. Never set by a
 * model route. See lib/frontier-handoff.
 */
export interface HandoffView {
  status: import("../frontier-handoff/messages").HandoffStatus;
  pendingId: string | null;
  awaitingConfirmation: boolean;
}

export type OrchestratorResponse =
  | ({ type: "tool_call"; tool: string; parameters: Record<string, unknown>; message: string; result: ToolCallResult;
      /** The action's lifecycle sentences (./action-wording); `message` is already the outcome's. */
      wording?: import("./action-wording").ActionWording } & GeneratedBy & WithRetainedReasoning)
  | ({ type: "pending_tool_call"; tool: string; parameters: Record<string, unknown>;
      /** The question the card asks (`wording.pending`). Never a completion claim (BUGS #123). */
      message: string;
      /** What the card becomes once answered: completed / failed / cancelled (./action-wording). */
      wording?: import("./action-wording").ActionWording } & GeneratedBy & WithRetainedReasoning)
  | ({ type: "text"; content: string; handoff?: HandoffView;
      /**
       * Set only on a lock-screen turn (`ProcessOptions.lockScreen`): the lock policy stopped
       * this request before anything ran, and it needs this instead. `content` is the refusal
       * sentence, not an answer.
       */
      lockEscalation?: LockEscalation;
      /**
       * Set only on a ChatGPT-plan turn that streamed SOME text and then did not complete
       * (stopped, failed, incomplete, interrupted). `content` is the partial text; `generation`
       * records the terminal state. Never set on a completed answer.
       */
      planFailure?: import("../chatgpt-plan/plan-failure").PlanTurnFailure } & GeneratedBy & WithRetainedReasoning)
  /**
   * The turn produced no answer.
   *
   * `error` is the one-line text the red banner has always shown. `failure` is
   * the structured record of WHY, present whenever the turn threw — a terminal
   * pre-answer failure has to visibly complete the turn in the thread, and a
   * banner alone left the conversation showing a question with nothing under
   * it. Absent on the early returns that never reached a generation (no model
   * is selected at all), which have their own standing banner.
   *
   * It carries no `GenerationMetadata` and no content: there was no generation,
   * so there is nothing to attribute and nothing a model wrote.
   */
  | {
      type: "error";
      error: string;
      failure?: import("../llm/turn-failure").TurnFailure;
      /** A ChatGPT-plan turn that produced no text. Rendered with its recovery action. */
      planFailure?: import("../chatgpt-plan/plan-failure").PlanTurnFailure;
    };

/**
 * Why a dispatched call did not complete, as the code that refused or failed it classified it.
 * Machine-readable, beside the free-text `error`, so a diagnostic never has to read prose.
 */
export type ToolErrorCode =
  | "lock_policy"
  | "invalid_parameters"
  | "ungrounded"
  | "inadmissible"
  | "permission_denied"
  | "time_in_past"
  | "unknown_tool"
  | "action_failed";

export interface ToolCallResult {
  success: boolean;
  message: string;
  error?: string;
  /** Set on a failure where the classification is known. See {@link ToolErrorCode}. */
  errorCode?: ToolErrorCode;
  // For read/query tools (e.g. get_calendar_events, search_contacts): the
  // fetched data, serialized for the model to ground a natural-language answer
  // in. The orchestrator feeds this back for a second generation.
  data?: string;
  /**
   * Something the user must know about a SUCCESSFUL action that its fixed wording cannot
   * know in advance (a reminder that may arrive late). `outcomeText` always shows it.
   */
  notice?: string;
  /**
   * The lock policy refused this call on a lock-screen turn, and NOTHING was executed. Set by
   * the dispatcher only, from LODNARB's own tool classification.
   */
  lockEscalation?: LockEscalation;
}

export interface Message {
  id: string;
  conversationId: string;
  role: "user" | "assistant" | "tool_result";
  content: string;
  toolCall?: string; // JSON string of ParsedToolCall
  toolResult?: string; // JSON string of ToolCallResult
  modelUsed?: string;
  latencyMs?: number;
  /**
   * How this assistant message was generated — model, runtime, timings.
   *
   * App-side metadata ONLY. It is a sibling of `content` rather than part of
   * it precisely so that every path which turns messages into a prompt
   * (orchestrator's history replay, the chat template, memory extraction)
   * reads `content` and structurally cannot pick this up. Assistant messages
   * only, and only ones a model produced; see GenerationMetadata.
   */
  generation?: import("../llm/generation-metadata").GenerationMetadata;
  /**
   * What handled the turn and wrote this message's text (./message-producer). Present on
   * deterministic and router answers as well as model ones, which `generation` cannot be. A
   * sibling of `content` like `generation`: nothing that builds a prompt reads it. Persisted in
   * `messages.producer_meta` (migration 19).
   */
  producer?: import("./message-producer").MessageProducer;
  /**
   * This message IS a turn that produced no answer — LODNARB's own deterministic
   * record of a terminal failure, not something a model said.
   *
   * A sibling of `content` for exactly the reason `generation` is one: every
   * path that turns messages into a prompt reads `content`, and `content` is
   * empty on such a message, so no invented assistant prose can enter the KV
   * prefix. The orchestrator's history replay skips these messages outright
   * (see orchestrator.ts), so the next turn's prompt is byte-identical to the
   * prompt it would have built when the failed turn left no bubble at all.
   *
   * Held in memory for the session and deliberately NOT persisted: `saveMessage`
   * writes no column for it, so a reloaded conversation is exactly what it was
   * before this existed. The alternative — a schema migration — would make a
   * failure record outlive the process whose session serials and run ids give
   * it meaning, which is the same mistake `fallback-attempt-log` refuses.
   */
  failure?: import("../llm/turn-failure").TurnFailure;
  /**
   * A ChatGPT-plan turn that did not complete — LODNARB's own record, with the recovery action
   * to offer (Manage usage, Reconnect, Choose model, Retry). A sibling of `content` held in
   * memory only, like `failure`: no prompt path reads it. With empty `content` the message is a
   * failure bubble and is never replayed; with partial `content` the text is a real (incomplete)
   * answer and `generation.remote.terminal` says so, persisted.
   */
  planFailure?: import("../chatgpt-plan/plan-failure").PlanTurnFailure;
  /**
   * The app ended while this answer was being written: "low_memory" (by Android's record) or
   * "unknown"; or "stopped_for_memory": LODNARB stopped it itself. `content` is what had been saved until then, possibly nothing. Persisted.
   */
  unfinished?: string;
  /**
   * The reasoning block to show for this message, when `content` does not
   * carry one itself.
   *
   * Set on a turn whose visible answer is NOT the model's own prose — a tool
   * result, a confirm card, a guard's refusal — where the reasoning the user
   * watched stream would otherwise be discarded with the streaming buffer.
   * A prose turn needs none: its raw text is persisted, markers and all.
   *
   * A sibling of `content` for exactly the reason `generation` and `failure`
   * are: every path that turns messages into a prompt reads `content`, so this
   * structurally cannot reach the model and cannot widen the reasoning-replay
   * problem in `docs/BUGS.md` #54.
   *
   * PERSISTED, in `messages.reasoning` (migration 14), and that is a change
   * from how this field started. It was held in memory for the session only,
   * on the reasoning that a migration storing raw chain-of-thought is a
   * decision about STORING reasoning rather than about showing it. The device
   * settled the argument the other way: a QAIRT Qwen3 0.6B `general_chat` turn
   * showed its 986-character Thinking block, and leaving the conversation and
   * coming back lost it — a block that is there until you navigate is worse
   * than one that was never offered. And the decision to store reasoning had
   * in fact already been taken: an ordinary PROSE turn persists its raw text
   * with the markers in it, so the same reasoning is already in SQLite for
   * every turn whose answer the model wrote itself. This column only stops a
   * TOOL turn being the exception, because there `content` is the tool's own
   * sentence.
   *
   * Still display state, and still unable to reach a model: nothing that
   * builds a prompt reads anything but `content`. Absent stays absent — a
   * prose turn stores NULL here, because a second copy would be drawn twice.
   */
  reasoning?: string;
  /**
   * Set only on messages of a turn that ran somewhere else first — a lock-screen turn the user
   * continued with Open chat — and was then WRITTEN here, not re-run. Says when and how it
   * really ran (see lib/lockscreen/provenance.ts). A sibling of `content`, like `generation`:
   * nothing that builds a prompt reads it. Persisted in `messages.turn_origin` (migration 17).
   */
  turnOrigin?: import("../lockscreen/provenance").TurnOrigin;
  createdAt: number; // Unix timestamp ms
}
