// Core types for the Vesta orchestrator

export type Language = "it" | "en";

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
};

export type OrchestratorResponse =
  | ({ type: "tool_call"; tool: string; parameters: Record<string, unknown>; message: string; result: ToolCallResult } & GeneratedBy)
  | ({ type: "pending_tool_call"; tool: string; parameters: Record<string, unknown>; message: string } & GeneratedBy)
  | ({ type: "text"; content: string } & GeneratedBy)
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
    };

export interface ToolCallResult {
  success: boolean;
  message: string;
  error?: string;
  // For read/query tools (e.g. get_calendar_events, search_contacts): the
  // fetched data, serialized for the model to ground a natural-language answer
  // in. The orchestrator feeds this back for a second generation.
  data?: string;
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
   * This message IS a turn that produced no answer — Vesta's own deterministic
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
  createdAt: number; // Unix timestamp ms
}
