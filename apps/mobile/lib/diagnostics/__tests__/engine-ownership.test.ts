// What Diagnostics says about engine ownership.
//
// The rows are a composition of three modules that each own one fact — the
// claim, the loaded session, the parked consent proposal — and the two
// questions a reader actually has can only be answered by putting them side by
// side: can the Stop on screen reach this work, and is that confirmation still
// worth anything?
//
// Read-only: nothing in the module under test acquires, releases, cancels or
// generates, and these cases drive the snapshot directly so that is visible.

import {
  consentValidity,
  engineOwnershipReportBlock,
  engineOwnershipRows,
  engineOwnershipSummary,
  type EngineOwnershipSnapshot,
} from "../engine-ownership";
import type { EngineOwner } from "../../llm/engine-owner";
import type { LoadedSessionIdentity } from "../../llm/cleanup-receipt";

const NOW = 10_000;

function owner(over: Partial<EngineOwner> = {}): EngineOwner {
  return {
    surface: "chat",
    turnId: "chat-7-abc",
    conversationId: "c1",
    state: "generating",
    acquiredAt: 6_000,
    lastTransitionAt: 6_000,
    ...over,
  };
}

const session: LoadedSessionIdentity = {
  serial: 3,
  backend: "qualcomm_npu",
  modelId: "qwen3-4b-npu",
  installationKey: null,
  filePath: "/files/geniex/models/qwen3/model",
  computeUnit: "npu",
  loadFingerprint: null,
  loadedAt: 1,
};

const snapshot = (over: Partial<EngineOwnershipSnapshot> = {}): EngineOwnershipSnapshot => ({
  owner: owner(),
  session,
  pendingConsentRunId: null,
  pendingStallPrompt: null,
  runtimeBlocked: null,
  generation: null,
  ...over,
});

const value = (rows: { label: string; value: string }[], label: string): string =>
  rows.find((r) => r.label === label)?.value ?? "";

describe("an idle engine", () => {
  it("says nothing owns it, and does not invent a turn", () => {
    const rows = engineOwnershipRows(
      {
        owner: null,
        session: null,
        pendingConsentRunId: null,
        pendingStallPrompt: null,
        runtimeBlocked: null,
        generation: null,
      },
      NOW,
    );
    expect(value(rows, "Engine owner")).toContain("none");
    expect(rows.map((r) => r.label)).toEqual([
      "Engine owner",
      "Loaded session",
      "Runtime",
      "Generation cursor",
    ]);
    expect(value(rows, "Loaded session")).toBe("nothing loaded");
  });

  it("still names a loaded session, which is a different fact from an owner", () => {
    const rows = engineOwnershipRows(
      {
        owner: null,
        session,
        pendingConsentRunId: null,
        pendingStallPrompt: null,
        runtimeBlocked: null,
        generation: null,
      },
      NOW,
    );
    expect(value(rows, "Loaded session")).toBe("qualcomm_npu · serial 3");
  });
});

describe("an owned engine", () => {
  it("reports the turn, the surface, the conversation, the state and the timings", () => {
    const rows = engineOwnershipRows(
      snapshot({ owner: owner({ lastTransitionAt: 8_000, state: "awaiting-consent" }) }),
      NOW,
    );
    expect(value(rows, "Engine owner")).toBe("chat — a chat turn");
    expect(value(rows, "Logical turn")).toBe("chat-7-abc");
    expect(value(rows, "Conversation")).toBe("c1");
    expect(value(rows, "State")).toBe("awaiting-consent");
    expect(value(rows, "Acquired")).toBe("4.0s ago");
    expect(value(rows, "Last transition")).toBe("2.0s ago");
  });

  it("does not report an absent conversation as a conversation", () => {
    const rows = engineOwnershipRows(
      snapshot({ owner: owner({ surface: "assist", conversationId: null }) }),
      NOW,
    );
    expect(value(rows, "Conversation")).toContain("owns no conversation");
  });

  it("names a turn that owns the engine with NOTHING loaded, rather than reading as idle", () => {
    // The window a fallback runs in: its primary's session has been released
    // and its target has not been loaded yet. The turn is unmistakably live.
    const rows = engineOwnershipRows(snapshot({ session: null }), NOW);
    expect(value(rows, "Engine owner")).toBe("chat — a chat turn");
    expect(value(rows, "Session")).toContain("none loaded");
    expect(value(rows, "Session")).toContain("fallback transition");
  });

  it("says which surface's Stop would reach the work", () => {
    expect(value(engineOwnershipRows(snapshot(), NOW), "Cancellable by")).toBe("chat");
    const assist = snapshot({ owner: owner({ surface: "assist", conversationId: null }) });
    expect(value(engineOwnershipRows(assist, NOW), "Cancellable by")).toBe("assist");
    // A background pass: no Stop on any screen is aimed at it, and the next
    // message pre-empts it anyway.
    const background = snapshot({
      owner: owner({ surface: "background", conversationId: null }),
    });
    expect(value(engineOwnershipRows(background, NOW), "Cancellable by")).toBe("background");
  });
});

describe("a parked fallback confirmation", () => {
  it("is valid while the owning turn is waiting for it", () => {
    const c = consentValidity(
      snapshot({
        owner: owner({ state: "awaiting-consent" }),
        pendingConsentRunId: "fb-1",
      }),
    );
    expect(c).toMatchObject({ pending: true, valid: true });
    expect(c.reason).toContain("chat turn");
  });

  it("is STALE when no turn owns the engine any more", () => {
    const c = consentValidity(snapshot({ owner: null, pendingConsentRunId: "fb-1" }));
    expect(c).toMatchObject({ pending: true, valid: false });
    expect(c.reason).toContain("STALE");
    expect(c.reason).toContain("sent again");
  });

  it("is STALE when the owning turn is not waiting for it", () => {
    const c = consentValidity(
      snapshot({ owner: owner({ state: "generating" }), pendingConsentRunId: "fb-1" }),
    );
    expect(c).toMatchObject({ pending: true, valid: false });
    expect(c.reason).toContain("generating");
  });

  it("says plainly that there is none, rather than reporting an invalid one", () => {
    const c = consentValidity(snapshot());
    expect(c).toMatchObject({ pending: false, valid: true });
    expect(c.reason).toContain("No fallback confirmation");
  });
});

describe("the summary line", () => {
  it("names the surface, the state and the turn", () => {
    expect(engineOwnershipSummary(snapshot())).toBe("chat · generating · chat-7-abc");
  });

  it("says idle when nothing owns it", () => {
    expect(
      engineOwnershipSummary({
        owner: null,
        session: null,
        pendingConsentRunId: null,
        pendingStallPrompt: null,
        runtimeBlocked: null,
        generation: null,
      }),
    ).toContain("idle");
  });

  it("flags a stale confirmation, which is what the attention badge is for", () => {
    expect(
      engineOwnershipSummary(snapshot({ owner: null, pendingConsentRunId: "fb-1" })),
    ).toContain("STALE CONFIRMATION");
  });
});

describe("the report block", () => {
  it("labels itself process-local and never-persisted", () => {
    const block = engineOwnershipReportBlock(snapshot(), NOW);
    expect(block).toContain("ENGINE OWNERSHIP");
    expect(block).toContain("Process-local");
    expect(block).toContain("Never persisted");
    expect(block).toContain("after a restart nothing owns the engine");
  });

  it("prints every row and the confirmation's verdict", () => {
    const block = engineOwnershipReportBlock(
      snapshot({ owner: owner({ state: "awaiting-consent" }), pendingConsentRunId: "fb-1" }),
      NOW,
    );
    expect(block).toContain("Logical turn: chat-7-abc");
    expect(block).toContain("State: awaiting-consent");
    expect(block).toContain("Session: qualcomm_npu · serial 3");
    expect(block).toContain("Cancellable by: chat");
    expect(block).toContain("Fallback confirmation: a chat turn is parked");
  });
});
