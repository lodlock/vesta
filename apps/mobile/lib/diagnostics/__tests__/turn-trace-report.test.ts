// The "Recent turns (raw → parsed → rendered)" section.
//
// What matters here is that it keeps apart the four causes of a wrong answer
// that look identical from outside the app — no generation ran, the model
// generated it again, the parser produced it, a stale session produced it — and
// that a repeat across turns is flagged for `attention`, so a collapsed section
// still shows it.

import {
  repeatedRawTurns,
  turnTraceHeadline,
  turnTraceReportBlock,
  turnTraceReportSummary,
  type TurnTraceSnapshot,
} from "../turn-trace-report";
import { SECTION_SUMMARY_MAX_BYTES } from "../report";
import { utf8ByteLength } from "../clipboard-safe";
import {
  FINGERPRINT_NO_OUTPUT,
  FINGERPRINT_UNAVAILABLE,
  type TurnTrace,
} from "../../orchestrator/turn-trace";

const EXTRACTION_JSON =
  '[{"turn": 2, "category": "routine", "content": "Fallback failure injection is now disarmed."}]';

function pass(over: Partial<TurnTrace["passes"][number]> = {}): TurnTrace["passes"][number] {
  return {
    kind: "primary",
    startedAt: 1_700_000_000_000,
    rawPreview: EXTRACTION_JSON,
    rawLength: EXTRACTION_JSON.length,
    rawFingerprint: "aaaaaaaaaaaa",
    parsed: null,
    sessionScope: {
      backend: "geniex_llama_cpp",
      rule: "reuse",
      reset: false,
      reason: "Continuing conversation c1 on geniex_llama_cpp (turn 3).",
    },
    promptTokens: 40,
    generatedTokens: 28,
    ...over,
  };
}

function turnTrace(over: Partial<TurnTrace> = {}): TurnTrace {
  return {
    turnId: "chat-turn-1-abc",
    surface: "chat",
    conversationId: "c1",
    userMessageId: "m1",
    userTextPreview: "This is a follow-up message",
    userTextLength: "This is a follow-up message".length,
    // A turn recorded under the content opt-in (the withheld form is tested in
    // diagnostic-privacy.test.ts).
    contentUntil: Number.MAX_SAFE_INTEGER,
    startedAt: 1_700_000_000_000,
    finishedAt: 1_700_000_001_000,
    passes: [pass()],
    rendered: {
      kind: "text",
      contentPreview: EXTRACTION_JSON,
      contentLength: EXTRACTION_JSON.length,
    },
    ...over,
  };
}

const snapshot = (over: Partial<TurnTraceSnapshot> = {}): TurnTraceSnapshot => ({
  turns: [turnTrace()],
  openTurns: [],
  ...over,
});

describe("nothing traced is not the same as nothing happened", () => {
  it("says so in the headline and the body", () => {
    const empty = snapshot({ turns: [] });
    expect(turnTraceHeadline(empty)).toMatchObject({
      summary: "no turn has been traced in this process",
      attention: false,
    });
    expect(turnTraceReportBlock(empty)).toMatch(
      /not the same as 'no turn has run'/,
    );
  });
});

describe("a turn that ran no generation", () => {
  it("is named as such rather than shown as an empty model answer", () => {
    const block = turnTraceReportBlock(
      snapshot({ turns: [turnTrace({ passes: [] })] }),
    );
    expect(block).toMatch(/Generations: NONE/);
    expect(block).toMatch(/Nothing was generated on this turn/);
  });

  it("is counted separately in the headline", () => {
    const headline = turnTraceHeadline(
      snapshot({
        turns: [turnTrace({ turnId: "t1", passes: [] }), turnTrace({ turnId: "t2" })],
      }),
    );
    expect(headline.summary).toMatch(/2 turn\(s\) traced · 1 ran a generation/);
  });
});

describe("raw output repeated across turns", () => {
  const repeated = () =>
    snapshot({
      turns: [
        turnTrace({ turnId: "t1", userMessageId: "m1" }),
        turnTrace({ turnId: "t2", userMessageId: "m2" }),
        turnTrace({ turnId: "t3", userMessageId: "m3" }),
      ],
    });

  it("names the later turns, not the first", () => {
    // The first occurrence is not the anomaly; the repeats are.
    expect(repeatedRawTurns(repeated().turns)).toEqual(["t2", "t3"]);
  });

  it("flags it for attention, so a collapsed section still shows it", () => {
    const headline = turnTraceHeadline(repeated());
    expect(headline.attention).toBe(true);
    expect(headline.summary).toMatch(/2 of 3 traced turns re-generated raw output/);
  });

  it("says the repeat is a prompt or session problem, not a cache", () => {
    // The reader's next question is "what is replaying this?", and the answer
    // is "nothing" — which is the fact that points at the session.
    const block = turnTraceReportBlock(repeated());
    expect(block).toMatch(/RAW OUTPUT REPEATED ACROSS TURNS: t2, t3/);
    expect(block).toMatch(/Nothing is cached\s*\n?\s*between turns/);
    expect(block).toMatch(/CONTINUED a session/);
    expect(block).toMatch(/RE-GENERATED AN EARLIER TURN'S OUTPUT/);
  });

  it("does not flag two passes of the SAME turn", () => {
    // A turn whose retry produced the same bytes as its first pass is a model
    // behaviour, not a cross-turn leak.
    const oneTurn = snapshot({
      turns: [turnTrace({ passes: [pass(), pass({ kind: "malformed-retry" })] })],
    });
    expect(repeatedRawTurns(oneTurn.turns)).toEqual([]);
    expect(turnTraceHeadline(oneTurn).attention).toBe(false);
  });

  it("ignores a fingerprint that could not be computed", () => {
    // The sentinel is a constant, so comparing it would report every pair of
    // unhashed passes as a repeat and invent the signal.
    const unhashed = snapshot({
      turns: [
        turnTrace({ turnId: "t1", passes: [pass({ rawFingerprint: FINGERPRINT_UNAVAILABLE })] }),
        turnTrace({ turnId: "t2", passes: [pass({ rawFingerprint: FINGERPRINT_UNAVAILABLE })] }),
      ],
    });
    expect(repeatedRawTurns(unhashed.turns)).toEqual([]);
  });
});

describe("the session a pass generated against", () => {
  it("says whether it was reset or continued, and why", () => {
    const block = turnTraceReportBlock(snapshot());
    expect(block).toMatch(/Session: geniex_llama_cpp · reuse · continued/);
    expect(block).toMatch(/Continuing conversation c1/);
  });

  it("says plainly when a lane retains no conversation state", () => {
    const block = turnTraceReportBlock(
      snapshot({ turns: [turnTrace({ passes: [pass({ sessionScope: undefined })] })] }),
    );
    expect(block).toMatch(/Session: every turn sends the whole conversation; the engine reuses what it still holds/);
  });

  it("marks a pass whose session was reset first", () => {
    const block = turnTraceReportBlock(
      snapshot({
        turns: [
          turnTrace({
            passes: [
              pass({
                sessionScope: {
                  backend: "geniex_llama_cpp",
                  rule: "conversation-changed",
                  reset: true,
                  reason: "The session holds a pass belonging to no conversation.",
                },
              }),
            ],
          }),
        ],
      }),
    );
    expect(block).toMatch(/conversation-changed · RESET before this pass/);
  });

  it("explains the shared GenieX session, not only which rule fired", () => {
    // What a reader needs to attribute an answer to a session rather than to a
    // prompt: who held it, whether it was dirty and why, whether its KV was
    // built from a trimmed history, and whether the incremental path was taken.
    // The rule alone cannot say the last three — a pass that reset for a lane
    // change may still have been sitting on a dirty, trimmed session.
    const block = turnTraceReportBlock(
      snapshot({
        turns: [
          turnTrace({
            passes: [
              pass({
                sessionScope: {
                  backend: "qualcomm_npu",
                  rule: "dirty",
                  reset: true,
                  dirty: true,
                  dirtyReason: "a generation was stopped mid-turn",
                  historyTrimmed: true,
                  turnsHeld: 3,
                  reason: "The session may hold tokens no message array accounts for.",
                },
              }),
            ],
          }),
        ],
      }),
    );
    expect(block).toMatch(/held 3 turn\(s\)/);
    expect(block).toMatch(/· DIRTY/);
    expect(block).toMatch(/· history trimmed/);
    expect(block).toMatch(/incremental reuse no/);
    expect(block).toMatch(/Dirty because: a generation was stopped mid-turn/);
  });

  it("says incremental reuse was allowed on a continued pass", () => {
    const block = turnTraceReportBlock(
      snapshot({ turns: [turnTrace({ passes: [pass()] })] }),
    );
    expect(block).toMatch(/incremental reuse yes/);
    expect(block).not.toMatch(/DIRTY/);
  });
});

describe("raw, parsed and rendered are all printed", () => {
  it("prints every field a reader needs to attribute the answer", () => {
    const block = turnTraceReportBlock(
      snapshot({
        turns: [
          turnTrace({
            passes: [
              pass({
                parsed: { tool: "set_alarm", parameterKeys: ["date", "time"] },
              }),
            ],
          }),
        ],
      }),
    );
    for (const expected of [
      "turn-1-abc",
      "Surface: chat · conversation: c1 · user message: m1",
      "Raw fingerprint: aaaaaaaaaaaa",
      "Raw output:",
      "Parsed: set_alarm(date, time)",
      "Prompt tokens: 40 · generated: 28",
      "Rendered: text",
    ]) {
      expect(block).toContain(expected);
    }
  });

  it("says a pass produced no tool call rather than leaving it blank", () => {
    expect(turnTraceReportBlock(snapshot())).toMatch(
      /Parsed: no tool call — prose, or JSON the parser rejected/,
    );
  });

  it("prints an unreported token count as not reported, never as 0", () => {
    const block = turnTraceReportBlock(
      snapshot({
        turns: [
          turnTrace({
            passes: [pass({ promptTokens: undefined, generatedTokens: undefined })],
          }),
        ],
      }),
    );
    expect(block).toMatch(/Prompt tokens: not reported · generated: not reported/);
  });

  it("keeps a reported 0", () => {
    const block = turnTraceReportBlock(
      snapshot({ turns: [turnTrace({ passes: [pass({ generatedTokens: 0 })] })] }),
    );
    expect(block).toMatch(/generated: 0/);
  });

  it("says when a turn rendered nothing", () => {
    const block = turnTraceReportBlock(
      snapshot({ turns: [turnTrace({ rendered: null, finishedAt: null })] }),
    );
    expect(block).toMatch(/Rendered: nothing — the turn produced no response/);
    expect(block).toMatch(/Finished: not recorded/);
  });

  it("names a turn still in flight", () => {
    const open = [{ surface: "chat" as const, turnId: "chat-turn-9-zzz" }];
    expect(turnTraceReportBlock(snapshot({ openTurns: open }))).toMatch(
      /In flight as this was read: chat chat-turn-9-zzz/,
    );
  });
});

describe("the compact form", () => {
  it("stays bounded by what happened, not by how much", () => {
    // One line per turn at most, and only the last few: a summary section that
    // scales with the trace capacity is how one section ate the clipboard
    // budget. See report.ts.
    const many = snapshot({
      turns: Array.from({ length: 8 }, (_, i) =>
        turnTrace({
          turnId: `turn-${i}`,
          passes: [pass(), pass({ kind: "query-followup" }), pass({ kind: "malformed-retry" })],
        }),
      ),
    });
    const compact = turnTraceReportSummary(many);
    expect(utf8ByteLength(compact)).toBeLessThan(SECTION_SUMMARY_MAX_BYTES);
  });

  it("carries the repeat and the per-turn fingerprints", () => {
    const compact = turnTraceReportSummary(
      snapshot({ turns: [turnTrace({ turnId: "t1" }), turnTrace({ turnId: "t2" })] }),
    );
    expect(compact).toMatch(/re-generated an earlier turn's raw output: t2/);
    expect(compact).toMatch(/t2: 1 pass\(es\) · raw aaaaaaaaaaaa · continued · rendered text/);
  });

  it("says when a turn ran no generation", () => {
    const compact = turnTraceReportSummary(
      snapshot({ turns: [turnTrace({ passes: [] })] }),
    );
    expect(compact).toMatch(/0 pass\(es\) · no generation/);
  });
});

// ── A fallback turn, rendered ─────────────────────────────────────────────

describe("a turn whose primary failed and whose fallback answered", () => {
  const fallbackTurn = turnTrace({
    passes: [
      pass({
        kind: "primary",
        rawPreview: "",
        rawLength: 0,
        rawFingerprint: FINGERPRINT_NO_OUTPUT,
        failure: { class: "generation-failed-before-output", reason: "no tokens" },
        sessionScope: {
          backend: "qualcomm_npu",
          rule: "empty",
          reset: false,
          reason: "First generation on qualcomm_npu. Session holds: nothing.",
        },
        promptTokens: undefined,
        generatedTokens: undefined,
      }),
      pass({
        kind: "fallback",
        rawPreview: "the fallback's answer",
        rawLength: 21,
        rawFingerprint: "bbbbbbbbbbbb",
        sessionScope: {
          backend: "geniex_llama_cpp",
          rule: "lane-changed",
          reset: true,
          reason: "The other GenieX lane last drove this wrapper.",
        },
      }),
    ],
    rendered: { kind: "text", contentPreview: "the fallback's answer", contentLength: 21 },
  });

  it("prints each pass's session beside that pass's own output", () => {
    const block = turnTraceReportBlock(snapshot({ turns: [fallbackTurn] }));
    const lines = block.split("\n");
    const primaryAt = lines.findIndex((l) => l.includes("Pass 1 (primary)"));
    const fallbackAt = lines.findIndex((l) => l.includes("Pass 2 (fallback)"));
    expect(primaryAt).toBeGreaterThan(-1);
    expect(fallbackAt).toBeGreaterThan(primaryAt);
    // The primary's session line falls between the two pass headers; the
    // fallback's falls after the second. That ordering is the whole fix.
    const primaryBlock = lines.slice(primaryAt, fallbackAt).join("\n");
    const fallbackBlock = lines.slice(fallbackAt).join("\n");
    expect(primaryBlock).toMatch(/Session: qualcomm_npu/);
    expect(primaryBlock).not.toMatch(/geniex_llama_cpp/);
    expect(fallbackBlock).toMatch(/Session: geniex_llama_cpp · lane-changed · RESET/);
    expect(fallbackBlock).not.toMatch(/qualcomm_npu/);
  });

  it("prints a failed attempt as a failure, not as an empty answer", () => {
    const block = turnTraceReportBlock(snapshot({ turns: [fallbackTurn] }));
    expect(block).toMatch(
      /Produced NO OUTPUT — this attempt failed: generation-failed-before-output/,
    );
    // The "Parsed:" fallback wording would be a claim about text that never
    // existed, and a raw preview of "" reads as an empty answer.
    expect(block).not.toMatch(/Raw output: ""/);
    expect(block).not.toMatch(/Prompt tokens: not reported · generated: not reported/);
  });

  it("counts the failed attempt in the headline without calling it a repeat", () => {
    const headline = turnTraceHeadline(snapshot({ turns: [fallbackTurn] }));
    expect(headline.attention).toBe(false);
    expect(headline.summary).toMatch(/1 had an attempt fail before output/);
  });

  it("never reports two no-output attempts on different turns as a repeat", () => {
    const first = turnTrace({ turnId: "turn-1", passes: [fallbackTurn.passes[0]] });
    const second = turnTrace({ turnId: "turn-2", passes: [fallbackTurn.passes[0]] });
    expect(repeatedRawTurns([first, second])).toEqual([]);
    expect(turnTraceHeadline(snapshot({ turns: [first, second] })).attention).toBe(false);
  });

  it("says in the compact form that an attempt failed", () => {
    expect(turnTraceReportSummary(snapshot({ turns: [fallbackTurn] }))).toMatch(
      /an attempt failed before output/,
    );
  });
});
