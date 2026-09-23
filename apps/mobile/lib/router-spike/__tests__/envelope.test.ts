// Parsing the router envelope and Needle's own output.
//
// The point of these tests is that MALFORMED OUTPUT IS A RESULT, not an
// exception. Needle's documentation says a byte-level grammar constrains every
// token so the call is "always well-formed"; a spike whose parser throws on
// output that isn't would be unable to report the one thing that would make
// that claim worth checking.

import { parseEnvelope, parseNeedleResponse } from "../envelope";
import { ROUTER_ERRORS } from "../errors";

describe("the router envelope", () => {
  it("passes a well-formed envelope through with its timings", () => {
    const envelope = parseEnvelope(
      JSON.stringify({
        code: "OK",
        operation: "complete",
        queuedMs: 0,
        nativeMs: 91,
        serialized: false,
        routerPid: 1234,
        roundTripMs: 95,
      }),
    );

    expect(envelope.code).toBe("OK");
    expect(envelope.nativeMs).toBe(91);
    expect(envelope.roundTripMs).toBe(95);
    expect(envelope.routerPid).toBe(1234);
  });

  it("keeps an error envelope's code and message", () => {
    const envelope = parseEnvelope(
      JSON.stringify({ code: "ERR_MODEL_MISSING", error: "no .cact at /path" }),
    );
    expect(envelope.code).toBe("ERR_MODEL_MISSING");
    expect(envelope.error).toBe("no .cact at /path");
  });

  it("reports a non-JSON reply rather than throwing", () => {
    const envelope = parseEnvelope("<html>502</html>");
    expect(envelope.code).toBe(ROUTER_ERRORS.MALFORMED_ENVELOPE);
    expect(envelope.raw).toBe("<html>502</html>");
  });

  it("treats a JSON scalar as malformed, not as an envelope", () => {
    expect(parseEnvelope("42").code).toBe(ROUTER_ERRORS.MALFORMED_ENVELOPE);
    expect(parseEnvelope("null").code).toBe(ROUTER_ERRORS.MALFORMED_ENVELOPE);
  });
});

describe("Needle's response", () => {
  it("reads a tool call", () => {
    const response = parseNeedleResponse(
      JSON.stringify({
        type: "call",
        function_calls: [{ name: "set_timer", arguments: { duration_seconds: 1200 } }],
        confidence: 0.94,
      }),
    );

    expect(response.type).toBe("call");
    expect(response.functionCalls).toHaveLength(1);
    expect(response.functionCalls[0].name).toBe("set_timer");
    expect(response.functionCalls[0].arguments.duration_seconds).toBe(1200);
    expect(response.confidence).toBe(0.94);
  });

  // The documented refusal for off-topic input. It is a successful result, and
  // the negative test prompts are expected to land here.
  it("treats an empty call list as a refusal, not a failure", () => {
    const response = parseNeedleResponse(
      JSON.stringify({ type: "call", function_calls: [], confidence: 0.2 }),
    );
    expect(response.functionCalls).toHaveLength(0);
    expect(response.parseError).toBeUndefined();
  });

  // A suppressed call is evidence the model WANTED to act. An empty
  // function_calls list alone would hide that, which matters most for the
  // missing-slot prompts.
  it("keeps a suppressed call separately from the empty call list", () => {
    const response = parseNeedleResponse(
      JSON.stringify({
        type: "call",
        function_calls: [],
        suppressed_calls: [{ name: "set_timer", arguments: { duration_seconds: 300 } }],
        confidence: 0.05,
      }),
    );

    expect(response.functionCalls).toHaveLength(0);
    expect(response.suppressedCalls).toHaveLength(1);
    expect(response.suppressedCalls[0].arguments.duration_seconds).toBe(300);
  });

  it("keeps unparseable output instead of throwing", () => {
    const response = parseNeedleResponse('{"type": "call", "function_call');
    expect(response.parseError).toBeDefined();
    expect(response.raw).toBe('{"type": "call", "function_call');
    expect(response.functionCalls).toEqual([]);
  });

  it("reports empty output as its own kind of wrong", () => {
    expect(parseNeedleResponse("").parseError).toBe("empty output");
    expect(parseNeedleResponse("   ").parseError).toBe("empty output");
  });

  it("rejects a JSON array as a response object", () => {
    const response = parseNeedleResponse("[1,2,3]");
    expect(response.parseError).toBe("output is not a JSON object");
  });

  // Absent is a value; 0 is a claim. A missing confidence rendered as 0 would
  // read as "certain this is wrong", which is not what silence says.
  it("reports a missing confidence as null, never as zero", () => {
    const response = parseNeedleResponse(
      JSON.stringify({ type: "call", function_calls: [] }),
    );
    expect(response.confidence).toBeNull();
  });

  it("keeps a real zero confidence as zero", () => {
    const response = parseNeedleResponse(
      JSON.stringify({ type: "call", function_calls: [], confidence: 0 }),
    );
    expect(response.confidence).toBe(0);
  });

  it("drops call entries that have no name", () => {
    const response = parseNeedleResponse(
      JSON.stringify({
        type: "call",
        function_calls: [{ arguments: { a: 1 } }, { name: "open_app", arguments: null }],
      }),
    );
    expect(response.functionCalls).toHaveLength(1);
    expect(response.functionCalls[0].name).toBe("open_app");
    expect(response.functionCalls[0].arguments).toEqual({});
  });
});

// The argument-grounding expectations moved to grounding.test.ts along with the
// check itself, which is now a gate rather than a note.
