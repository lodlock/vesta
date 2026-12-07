// BUGS #110: a spoken follow-up to the parser's own question is read by the parser's answer
// reader, with the REAL parser — not glued onto the original request. "Set an alarm for 701
// p.m." used to ask for a time and then fail on every answer, because "<original> 7 o'clock"
// still contained the unreadable "701 p.m.".

import { processDeterministic } from "../orchestrator";
import { dispatchToolCall } from "../tool-dispatcher";
import type { SchedulingClarification } from "../../scheduling/parse";

jest.mock("../../llm/llm-engine", () => ({
  loadedSession: jest.fn(() => null),
  unloadModel: jest.fn(async () => ({ receipts: [], released: true, live: null })),
  userStopRequested: jest.fn(() => false),
  generate: jest.fn(),
  isLoaded: jest.fn(() => false),
}));
jest.mock("../memory-manager", () => ({
  getMemoriesForPrompt: jest.fn(async () => null),
  queueMemoryExtraction: jest.fn(async () => {}),
  shouldExtractMemory: jest.fn(() => false),
  cancelExtraction: jest.fn(),
}));
jest.mock("../knowledge-manager", () => ({ getKnowledgeForPrompt: jest.fn(async () => null) }));
jest.mock("../session-warmer", () => ({ schedulePrefixPersist: jest.fn() }));
jest.mock("../../storage/database", () => ({ getConfig: jest.fn(async () => null) }));
jest.mock("../tool-dispatcher", () => ({
  dispatchToolCall: jest.fn(async () => ({ success: true, message: "ok" })),
}));

const mockDispatch = dispatchToolCall as jest.MockedFunction<typeof dispatchToolCall>;

beforeEach(() => {
  jest.useFakeTimers({ now: new Date(2026, 11, 7, 18, 17, 0) });
  jest.clearAllMocks();
});
afterEach(() => jest.useRealTimers());

async function ask(text: string, pending: SchedulingClarification | null = null) {
  return processDeterministic(text, "en", undefined, "assist-session:1", null, pending);
}

function proposed(r: Awaited<ReturnType<typeof ask>>) {
  const res = r?.response as { type: string; tool?: string; parameters?: Record<string, unknown> } | undefined;
  return res?.type === "pending_tool_call" || res?.type === "tool_call" ? res : null;
}

describe("the incident's request is read on the first utterance", () => {
  it("\"Set an alarm for 701 p.m.\" proposes 19:01 without asking", async () => {
    const r = await ask("Set an alarm for 701 p.m.");
    expect(proposed(r)).toMatchObject({ tool: "set_alarm", parameters: { time: "19:01" } });
    expect(r?.clarification).toBeUndefined();
  });
});

describe("a follow-up answers the parser's own question", () => {
  it("an unreadable time asks, and \"7 o'clock PM\" completes it as 19:00 — with no model", async () => {
    const first = await ask("Set an alarm for 1375 pm");
    expect(first?.clarification).toMatchObject({ family: "alarm", reason: "unreadable-time" });
    expect(proposed(first)).toBeNull();

    const second = await ask("7 o'clock PM", first!.clarification!);
    expect(proposed(second)).toMatchObject({ tool: "set_alarm", parameters: { time: "19:00" } });
    expect(second?.scheduling?.basis).toBe("continuation");
  });

  it("\"seven oh one PM\" in reply to a missing-time question is 19:01, not 19:00", async () => {
    const first = await ask("set an alarm");
    expect(first?.clarification?.reason).toBe("missing-time");
    const second = await ask("seven oh one PM", first!.clarification!);
    expect(proposed(second)).toMatchObject({ tool: "set_alarm", parameters: { time: "19:01" } });
    // What a written conversation records is the request completed by the answer.
    expect(second?.input).toMatch(/alarm/);
  });

  it("a reply that is not a time is not stuffed into the slot", async () => {
    const first = await ask("set an alarm");
    const second = await ask("what's the weather like", first!.clarification!);
    expect(proposed(second)).toBeNull();
    expect(mockDispatch).not.toHaveBeenCalled();
  });
});
