// The plan request body: exactly the narrow contract, and history that is the visible
// conversation only — no local prompt, memory, RAG, reasoning or failure records.

import type { Message } from "../../orchestrator/types";
import { buildPlanResponsesRequest, MAX_PLAN_HISTORY_MESSAGES, PLAN_INSTRUCTIONS, planHistoryInput } from "../responses-request";

let n = 0;
const msg = (role: Message["role"], content: string, extra: Partial<Message> = {}): Message => ({
  id: `m${++n}`,
  conversationId: "c",
  role,
  content,
  createdAt: 1_000 + n,
  ...extra,
});

describe("request body", () => {
  it("is exactly model, instructions, input, store:false, stream:true", () => {
    const body = buildPlanResponsesRequest({ model: "gpt-6.1-terra", language: "en", history: [], userText: "hello" });
    expect(Object.keys(body).sort()).toEqual(["input", "instructions", "model", "store", "stream"]);
    expect(body).toMatchObject({ model: "gpt-6.1-terra", store: false, stream: true, input: [{ role: "user", content: "hello" }] });
    for (const forbidden of ["previous_response_id", "conversation", "background", "metadata", "user", "temperature",
      "top_p", "max_output_tokens", "tools", "truncation", "safety_identifier", "reasoning", "include"]) {
      expect(Object.prototype.hasOwnProperty.call(body, forbidden)).toBe(false);
    }
  });

  it("instructions are the plan's own, per language — never the local tool-protocol prompt, and no system item", () => {
    const en = buildPlanResponsesRequest({ model: "m", language: "en", history: [], userText: "x" });
    const it = buildPlanResponsesRequest({ model: "m", language: "it", history: [], userText: "x" });
    expect(en.instructions).toBe(PLAN_INSTRUCTIONS.en);
    expect(it.instructions).toBe(PLAN_INSTRUCTIONS.it);
    expect(en.instructions).not.toMatch(/"tool"|JSON/);
    expect(en.input.some((i) => (i.role as string) === "system")).toBe(false);
  });
});

describe("history mapping", () => {
  it("keeps role order; strips local reasoning; skips failure bubbles and empty messages; no annotations", () => {
    const history = [
      msg("user", "What is 2+2?"),
      msg("assistant", "<think>adding</think>It is 4.", { reasoning: "never sent", generation: undefined }),
      msg("user", "Set an alarm"),
      msg("assistant", "Alarm set for 7:00", {
        toolCall: JSON.stringify({ tool: "set_alarm", parameters: {} }),
        toolResult: JSON.stringify({ success: true, message: "ok" }),
      }),
      msg("assistant", "", { failure: { version: 1 } as never }),
      msg("assistant", "", { planFailure: { kind: "network" } as never }),
      msg("assistant", "partial answ", { planFailure: { kind: "interrupted" } as never }),
      msg("tool_result", "raw tool data"),
      msg("user", "   "),
    ];
    expect(planHistoryInput(history, "and now?")).toEqual([
      { role: "user", content: "What is 2+2?" },
      { role: "assistant", content: "It is 4." },
      { role: "user", content: "Set an alarm" },
      { role: "assistant", content: "Alarm set for 7:00" },
      { role: "assistant", content: "partial answ" },
      { role: "user", content: "and now?" },
    ]);
  });

  it("user text is sent as typed — no time-context block, memory or knowledge", () => {
    const input = planHistoryInput([msg("user", "remind me tomorrow")], "thanks");
    expect(JSON.stringify(input)).not.toMatch(/Time context|Contesto temporale|What you know about the user/);
  });

  it("resends only the most recent window", () => {
    const history = Array.from({ length: MAX_PLAN_HISTORY_MESSAGES + 10 }, (_, i) => msg(i % 2 ? "assistant" : "user", `t${i}`));
    const input = planHistoryInput(history, "now");
    expect(input).toHaveLength(MAX_PLAN_HISTORY_MESSAGES + 1);
    expect(input[0].content).toBe("t10");
  });
});
