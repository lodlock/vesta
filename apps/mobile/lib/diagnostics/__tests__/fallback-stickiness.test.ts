/**
 * The "Fallback stickiness" section.
 *
 * What it has to get right is the distinction that did not exist before the
 * policy did: "policy says use the fallback" versus "a fallback model happens
 * to be loaded". Those are the same physical state, and a screen that reports
 * only what is loaded cannot tell them apart.
 */

import {
  EMPTY_FALLBACK_STICKINESS,
  fallbackStickinessAttention,
  fallbackStickinessReportBlock,
  fallbackStickinessRows,
  fallbackStickinessSummary,
  type FallbackStickinessSnapshot,
} from "../fallback-stickiness";
import type { FallbackSessionClaim } from "../../llm/fallback-session";

const claim = (over: Partial<FallbackSessionClaim> = {}): FallbackSessionClaim => ({
  sessionSerial: 7,
  openedAt: 1_700_000_000_000,
  runId: "fb-abc",
  primaryModelId: "qairt-row",
  primaryModelName: "QAIRT 4B",
  primaryLane: "qairt",
  failureClass: "generation-failed-before-output",
  reason: "no tokens were produced",
  fallbackModelId: "geniex-row",
  fallbackModelName: "GenieX GGUF 4B",
  fallbackBackend: "geniex_llama_cpp",
  fallbackComputeUnit: "hybrid",
  generated: true,
  stoppedAtStall: null,
  originConversationId: "conv-a",
  ...over,
});

const sticky = (over: Partial<FallbackStickinessSnapshot> = {}): FallbackStickinessSnapshot => ({
  selected: { modelId: "qairt-row", displayName: "QAIRT 4B" },
  resident: true,
  live: { modelId: "geniex-row", serial: 7, backend: "geniex_llama_cpp" },
  claim: claim(),
  lastRecordRunId: "fb-abc",
  ...over,
});

const value = (snapshot: FallbackStickinessSnapshot, label: string): string =>
  fallbackStickinessRows(snapshot, 1_700_000_005_000).find((r) => r.label === label)?.value ?? "";

describe("the idle case", () => {
  it("is honest before anything has been gathered", () => {
    expect(fallbackStickinessSummary(EMPTY_FALLBACK_STICKINESS)).toContain("no sticky fallback");
    expect(fallbackStickinessAttention(EMPTY_FALLBACK_STICKINESS)).toBe(false);
    expect(value(EMPTY_FALLBACK_STICKINESS, "Selected primary")).toBe("none selected");
    expect(value(EMPTY_FALLBACK_STICKINESS, "Sticky fallback active")).toBe("no");
  });

  it("says the scope is not applicable rather than printing a blank", () => {
    expect(value(EMPTY_FALLBACK_STICKINESS, "Scope")).toContain("no claim");
  });

  it("needs no claim to state where the next turn goes", () => {
    const snapshot = sticky({ claim: null, resident: false, live: null });
    expect(value(snapshot, "Next-turn routing")).toBe("selected — nothing-loaded");
  });
});

describe("a sticky fallback", () => {
  it("names the selection and the fallback as two models, never as one", () => {
    const s = sticky();
    expect(value(s, "Selected primary")).toContain("QAIRT 4B");
    expect(value(s, "Fallback target")).toContain("GenieX GGUF 4B");
    expect(value(s, "Fallback target")).toContain("geniex_llama_cpp/hybrid");
  });

  it("says yes, with the routing basis beside it", () => {
    const s = sticky();
    expect(value(s, "Sticky fallback active")).toBe("yes");
    expect(value(s, "Next-turn routing")).toBe("loaded — sticky-fallback");
    expect(fallbackStickinessAttention(s)).toBe(false);
  });

  it("states the scope as the session serial, and says it is not the conversation", () => {
    expect(value(sticky(), "Scope")).toMatch(/session serial 7.*process-local/);
    expect(value(sticky(), "Scope")).toContain("Not the conversation");
  });

  it("prints the serial relation as a relation, not as two numbers to compare by eye", () => {
    expect(value(sticky(), "Session serial relation")).toContain("still the same session");
    const superseded = sticky({
      live: { modelId: "geniex-row", serial: 9, backend: "geniex_llama_cpp" },
    });
    expect(value(superseded, "Session serial relation")).toContain("superseded");
  });

  it("names the originating failure, run and conversation", () => {
    const s = sticky();
    expect(value(s, "Originating failure")).toContain("QAIRT / NPU");
    expect(value(s, "Originating failure")).toContain("generation-failed-before-output");
    expect(value(s, "Originating run")).toContain("fb-abc");
    expect(value(s, "Originating conversation")).toContain("conv-a");
  });

  // The conversation is provenance, and the row says so in so many words —
  // otherwise a reader would reasonably assume it is the scope.
  it("labels the conversation as provenance that nothing compares", () => {
    expect(value(sticky(), "Originating conversation")).toContain("nothing compares it");
  });

  // The execution record is one mutable slot. A later run on any surface
  // overwrites it while this claim still describes the session answering.
  it("says when the execution record on screen is a later run than the claim's", () => {
    expect(value(sticky(), "Originating run")).toContain("still the record");
    const later = sticky({ lastRecordRunId: "fb-later" });
    expect(value(later, "Originating run")).toContain("fb-later, a later run");
    const none = sticky({ lastRecordRunId: null });
    expect(value(none, "Originating run")).toContain("no execution record");
  });

  it("states both what keeps it valid and what would end it", () => {
    expect(value(sticky(), "Still valid because")).toContain("still matches");
    const invalidated = value(sticky(), "Invalidated by");
    expect(invalidated).toContain("activation");
    expect(invalidated).toContain("Unload");
    expect(invalidated).toContain("restart");
    expect(invalidated).toContain("/fallback-retry-primary");
  });

  it("says a second hop is refused, where a reader of this section would ask", () => {
    expect(value(sticky(), "Second hop")).toContain("one hop per session");
  });

  it("times the claim rather than printing a bare epoch", () => {
    expect(value(sticky(), "Opened")).toBe("5.0s ago");
  });
});

describe("the distinction the section exists for", () => {
  // Same loaded session, same selection, same screen — and one is a decision
  // while the other is a defect with nothing accounting for it.
  it("separates a policy from a coincidence, and flags only the coincidence", () => {
    const policy = sticky();
    const coincidence = sticky({ claim: null });
    expect(value(policy, "Sticky fallback active")).toBe("yes");
    expect(value(coincidence, "Sticky fallback active")).toBe("no");
    expect(fallbackStickinessAttention(policy)).toBe(false);
    expect(fallbackStickinessAttention(coincidence)).toBe(true);
    expect(fallbackStickinessSummary(coincidence)).toContain("SELECTION NOT LOADED");
  });

  it("flags a claim that does not cover the current selection", () => {
    const s = sticky({ selected: { modelId: "newer-row", displayName: "Another model" } });
    expect(fallbackStickinessAttention(s)).toBe(true);
    expect(value(s, "Still valid because")).toContain("no longer the selection");
    expect(fallbackStickinessSummary(s)).toContain("does not cover it");
  });
});

describe("the report block", () => {
  it("says the policy and that none of it survives a restart", () => {
    const block = fallbackStickinessReportBlock(sticky(), 1_700_000_005_000);
    expect(block).toContain("FALLBACK STICKINESS");
    expect(block).toContain("Never persisted");
    expect(block).toContain("one hop per session");
    expect(block).toContain("/fallback-retry-primary");
    // Every row the screen shows, with the same values.
    for (const row of fallbackStickinessRows(sticky(), 1_700_000_005_000)) {
      expect(block).toContain(`${row.label}: ${row.value}`);
    }
  });

  it("renders for every basis, so no state produces an empty section", () => {
    const states: FallbackStickinessSnapshot[] = [
      EMPTY_FALLBACK_STICKINESS,
      sticky(),
      sticky({ claim: null }),
      sticky({ selected: null }),
      sticky({ live: null }),
      sticky({ live: { modelId: null, serial: 2, backend: "llama_cpp" }, claim: null }),
      sticky({ resident: false, live: null, claim: null }),
    ];
    for (const s of states) {
      expect(fallbackStickinessSummary(s).length).toBeGreaterThan(0);
      expect(fallbackStickinessReportBlock(s).length).toBeGreaterThan(0);
      expect(value(s, "Why").length).toBeGreaterThan(0);
    }
  });
});
