// `ParsedToolCall.parameters` is declared required, so it has to BE required.
//
// It was not. `parseResponse` returned `parsed as ParsedToolCall` after
// checking only that `tool` was a string, so a model reply of
// `{"tool":"general_chat"}` — no `parameters` key at all — produced a value
// whose required field was `undefined`. Every reader then took a field off it,
// and the first one in the orchestrator's order was the TRACE:
// `noteTurnParse` calls `Object.keys(parameters)`, which throws on
// `undefined`, inside the try whose catch renders `{ type: "error" }`. A reply
// the dispatcher would have rejected as "Invalid parameters" was reported to
// the user as a failed turn instead, and the module whose own rule is that
// instrumentation must never fail the turn it describes was what failed it.
//
// Two independent guards now hold, and both are asserted here: the parse
// boundary normalizes, and the trace reads defensively for any caller that
// builds a call some other way.

// tool-dispatcher transitively imports the embedding engine via
// document-retriever; mock that away so the real dispatcher module loads. Same
// shim as param-normalize.test.ts, for the same reason.
jest.mock("../document-retriever", () => ({
  queryDocuments: jest.fn(),
}));

import { parseResponse } from "../response-parser";
import {
  __resetTurnTracesForTests,
  beginTurn,
  finishTurn,
  noteTurnPass,
  noteTurnParse,
  turnTraces,
} from "../turn-trace";
import { normalizeToolParams, validateParams } from "../tool-dispatcher";

describe("parseResponse always returns a parameters object", () => {
  it("fills in an empty object when the model emitted no parameters key", () => {
    const call = parseResponse('{"tool":"general_chat"}');
    expect(call).toEqual({ tool: "general_chat", parameters: {} });
  });

  it("does the same through the fenced route", () => {
    const call = parseResponse('```json\n{"tool":"get_time"}\n```');
    expect(call?.parameters).toEqual({});
  });

  it("does the same through the balanced-object route", () => {
    const call = parseResponse('Sure. {"tool":"get_time"} — done.');
    expect(call?.tool).toBe("get_time");
    expect(call?.parameters).toEqual({});
  });

  it("replaces a non-object parameters value rather than spreading it", () => {
    // `{...("oops")}` spreads to `{0:"o",1:"o",…}`, which would reach the
    // dispatcher as four invented parameters.
    const call = parseResponse('{"tool":"set_timer","parameters":"oops"}');
    expect(call?.parameters).toEqual({});
  });

  it("leaves a well-formed call exactly as it arrived", () => {
    const call = parseResponse(
      '{"tool":"set_alarm","parameters":{"time":"07:30"},"message":"Done"}',
    );
    expect(call).toEqual({
      tool: "set_alarm",
      parameters: { time: "07:30" },
      message: "Done",
    });
  });

  it("drops a non-string message rather than carrying it", () => {
    const call = parseResponse('{"tool":"set_timer","parameters":{"minutes":5},"message":7}');
    expect(call).not.toHaveProperty("message");
  });

  it("still refuses an object with no tool name", () => {
    expect(parseResponse('{"parameters":{"time":"07:30"}}')).toBeNull();
  });

  it("hands the dispatcher a shape it reports on instead of crashing", () => {
    const call = parseResponse('{"tool":"set_alarm"}')!;
    // The honest outcome: a named required parameter, not a thrown turn.
    expect(validateParams(call.tool, normalizeToolParams(call.tool, call.parameters))).toBe(
      "Missing required parameter: time",
    );
  });
});

describe("noteTurnParse cannot fail the turn it describes", () => {
  beforeEach(() => {
    __resetTurnTracesForTests();
  });

  it("records no parameter keys for a call that carries none", () => {
    beginTurn({ surface: "chat", conversationId: "c1", userMessageId: "m1", userText: "hi" });
    noteTurnPass("chat", { kind: "primary", raw: '{"tool":"general_chat"}' });
    // The shape a caller that bypassed the parser could still produce.
    expect(() =>
      noteTurnParse("chat", { tool: "general_chat" } as unknown as {
        tool: string;
        parameters: Record<string, unknown>;
      }),
    ).not.toThrow();
    finishTurn("chat", { kind: "text", content: "hello" });

    const [turn] = turnTraces();
    expect(turn.passes[0].parsed).toEqual({ tool: "general_chat", parameterKeys: [] });
  });

  it("still records the keys of a call that has them, sorted", () => {
    beginTurn({ surface: "chat", conversationId: "c1", userMessageId: "m1", userText: "hi" });
    noteTurnPass("chat", { kind: "primary", raw: "{}" });
    noteTurnParse("chat", { tool: "set_alarm", parameters: { time: "07:30", label: "gym" } });
    finishTurn("chat", { kind: "tool_call", content: "Done" });

    expect(turnTraces()[0].passes[0].parsed).toEqual({
      tool: "set_alarm",
      parameterKeys: ["label", "time"],
    });
  });
});
