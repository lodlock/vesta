/**
 * The ChatGPT-plan Responses request body, and the history that goes into it. Pure.
 *
 * ## Deliberately narrow
 *
 * The body is exactly:
 *
 *   { model, instructions, input, store: false, stream: true }
 *
 * `store: false` and `stream: true` are forced on every plan request by the Sign in with ChatGPT
 * contract. Nothing else is sent: no `previous_response_id` (LODNARB owns the history and resends
 * it), no `conversation`, `background`, `metadata`, `user`, sampling or token-limit field (the
 * preview route rejects several of them and this milestone needs none), and no `tools` — remote
 * plan output has no route to a LODNARB action in this checkpoint.
 *
 * ## Instructions, not the local prompt
 *
 * LODNARB's local system prompt teaches a JSON tool protocol and can carry memories and knowledge
 * files. None of that is sent. The plan route gets its own short `instructions` (the contract
 * rejects explicit system-role input items): reply in the user's language, and say plainly that
 * device actions cannot be performed from here rather than claim one was.
 *
 * ## History
 *
 * The user-visible conversation, in order, and nothing else:
 *
 *   - user messages as typed (no time-context annotation, no memory, no RAG);
 *   - assistant messages as their visible prose — local reasoning markup and any withheld tool
 *     protocol are stripped, `Message.reasoning` is never read, and tool results are not
 *     annotated in;
 *   - LODNARB's failure bubbles (no content) and empty messages are skipped;
 *   - the most recent {@link MAX_PLAN_HISTORY_MESSAGES} messages only.
 */

import type { Language, Message } from "../orchestrator/types";
import { splitReasoning } from "../orchestrator/output-channels";
import { PLATFORM } from "../brand";

export const RESPONSES_ENDPOINT = "https://api.openai.com/v1/responses";

/** How many prior messages a plan turn resends. A bound on request size, not a KV concern. */
export const MAX_PLAN_HISTORY_MESSAGES = 40;

export interface ResponsesInputMessage {
  readonly role: "user" | "assistant";
  readonly content: string;
}

export interface PlanResponsesRequest {
  readonly model: string;
  readonly instructions: string;
  readonly input: readonly ResponsesInputMessage[];
  readonly store: false;
  readonly stream: true;
}

export const PLAN_INSTRUCTIONS: Record<Language, string> = {
  en:
    `You are the assistant in ${PLATFORM.productName}, a personal assistant app, answering through the user's ` +
    "ChatGPT plan. Reply in English unless the user writes in another language. You cannot " +
    "perform actions on the user's device from this conversation (alarms, timers, reminders, " +
    "calendar, messages, calls or settings): if asked, say so plainly and never claim an action " +
    "was done.",
  it:
    `Sei l'assistente di ${PLATFORM.productName}, un'app di assistenza personale, e rispondi tramite il piano ` +
    "ChatGPT dell'utente. Rispondi in italiano, a meno che l'utente non scriva in un'altra " +
    "lingua. Da questa conversazione non puoi eseguire azioni sul dispositivo dell'utente " +
    "(sveglie, timer, promemoria, calendario, messaggi, chiamate o impostazioni): se ti viene " +
    "chiesto, dillo chiaramente e non affermare mai di aver eseguito un'azione.",
};

/** One stored message → what the remote model may see of it, or null to skip it. */
function inputFor(m: Message): ResponsesInputMessage | null {
  if (m.role === "user") {
    const text = m.content.trim();
    return text ? { role: "user", content: m.content } : null;
  }
  if (m.role !== "assistant") return null;
  if (m.failure || m.planFailure) {
    // A failure bubble is LODNARB's own record, never an assistant turn. A plan bubble that
    // carries partial streamed text still contributes that text below.
    if (!m.content.trim()) return null;
  }
  const prose = splitReasoning(m.content).content.trim();
  return prose ? { role: "assistant", content: prose } : null;
}

export function planHistoryInput(history: readonly Message[], userText: string): ResponsesInputMessage[] {
  const recent = history.slice(Math.max(0, history.length - MAX_PLAN_HISTORY_MESSAGES));
  const input: ResponsesInputMessage[] = [];
  for (const m of recent) {
    const item = inputFor(m);
    if (item) input.push(item);
  }
  input.push({ role: "user", content: userText });
  return input;
}

export function buildPlanResponsesRequest(args: {
  model: string;
  language: Language;
  history: readonly Message[];
  userText: string;
}): PlanResponsesRequest {
  return {
    model: args.model,
    instructions: PLAN_INSTRUCTIONS[args.language],
    input: planHistoryInput(args.history, args.userText),
    store: false,
    stream: true,
  };
}
