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
  | { type: "error"; error: string };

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
  createdAt: number; // Unix timestamp ms
}
