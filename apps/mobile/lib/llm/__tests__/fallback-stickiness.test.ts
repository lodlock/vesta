/**
 * The fallback stickiness policy: the routing decision and the one-hop-per-
 * session refusal.
 *
 * Pure throughout, so every rule is asserted without an engine, a registry or
 * a device. What is NOT asserted here is where the decision is acted on —
 * `chat-store`'s own test covers that the load happens for exactly one basis.
 */

import {
  STICKY_FALLBACK_INVALIDATORS,
  nextTurnRoute,
  stickyFallbackRefusal,
  type SessionRouteInput,
} from "../fallback-stickiness";
import type { FallbackSessionClaim } from "../fallback-session";

const claim = (over: Partial<FallbackSessionClaim> = {}): FallbackSessionClaim => ({
  sessionSerial: 7,
  openedAt: 1_700_000_000_000,
  runId: "fb-abc",
  primaryModelId: "qairt-row",
  primaryModelName: "Qwen3 4B Instruct 2507 (QAIRT)",
  primaryLane: "qairt",
  failureClass: "generation-failed-before-output",
  reason: "no tokens were produced",
  fallbackModelId: "geniex-row",
  fallbackModelName: "Qwen3 4B Instruct 2507 (GenieX GGUF)",
  fallbackBackend: "geniex_llama_cpp",
  fallbackComputeUnit: "hybrid",
  generated: true,
  stoppedAtStall: null,
  originConversationId: "conv-a",
  ...over,
});

const input = (over: Partial<SessionRouteInput> = {}): SessionRouteInput => ({
  selected: { modelId: "qairt-row", displayName: "QAIRT 4B" },
  resident: true,
  live: { modelId: "geniex-row", serial: 7, backend: "geniex_llama_cpp" },
  claim: claim(),
  ...over,
});

describe("next-turn routing", () => {
  it("loads the selection when nothing is resident — the one basis that loads", () => {
    const route = nextTurnRoute(input({ resident: false, live: null, claim: null }));
    expect(route).toMatchObject({ target: "selected", basis: "nothing-loaded", load: true });
    expect(route.sentence).toContain("QAIRT 4B");
  });

  it("answers `none` when nothing is resident and nothing is selected", () => {
    const route = nextTurnRoute(
      input({ resident: false, live: null, claim: null, selected: null }),
    );
    expect(route).toMatchObject({ target: "none", basis: "no-selection", load: false });
  });

  it("decides nothing when the selected model is the live session", () => {
    const route = nextTurnRoute(
      input({ live: { modelId: "qairt-row", serial: 3, backend: "qualcomm_npu" }, claim: null }),
    );
    expect(route).toMatchObject({ target: "loaded", basis: "selected-is-loaded", load: false });
    expect(route.attention).toBe(false);
  });

  it("stays on the fallback, and says that is a policy rather than an accident", () => {
    const route = nextTurnRoute(input());
    expect(route).toMatchObject({ target: "loaded", basis: "sticky-fallback", load: false });
    expect(route.attention).toBe(false);
    // The two things the user must be able to read off this decision.
    expect(route.sentence).toContain("not retried automatically");
    expect(route.sentence).toContain("/fallback-retry-primary");
  });

  // The whole reason the claim carries a primary model ID rather than a name.
  it("does not let a claim excuse a selection it never replaced", () => {
    const route = nextTurnRoute(
      input({ selected: { modelId: "another-row", displayName: "Another model" } }),
    );
    expect(route).toMatchObject({
      target: "loaded",
      basis: "superseded-selection",
      load: false,
      attention: true,
    });
  });

  // The case the old `!isLoaded()` rule could not distinguish from the sticky
  // one: the same physical situation with nothing accounting for it.
  it("names an unexplained mismatch as a defect, not as a policy", () => {
    const route = nextTurnRoute(input({ claim: null }));
    expect(route).toMatchObject({
      target: "loaded",
      basis: "unexplained-session",
      load: false,
      attention: true,
    });
    expect(route.sentence).toContain("defect");
  });

  it("names a session with no registry row rather than guessing either way", () => {
    const route = nextTurnRoute(
      input({ live: { modelId: null, serial: 9, backend: "llama_cpp" }, claim: null }),
    );
    expect(route).toMatchObject({ basis: "unidentified-session", load: false });
    expect(route.attention).toBe(false);
  });

  // The divergence that would otherwise load a second model over a live one:
  // `isLoaded()` is true for a resident session whose lane records no identity.
  it("never loads over a resident session the engine cannot name", () => {
    const route = nextTurnRoute(input({ resident: true, live: null, claim: null }));
    expect(route).toMatchObject({ basis: "unidentified-session", load: false });
    expect(route.target).toBe("loaded");
  });

  it("runs on the live session when nothing is selected", () => {
    const route = nextTurnRoute(input({ selected: null, claim: null }));
    expect(route).toMatchObject({ target: "loaded", basis: "no-selection", load: false });
  });

  // Totality: whatever the combination, exactly one basis and never a silent
  // fall-through to "whatever is loaded".
  it("answers every combination of selection, residency and claim", () => {
    const seen = new Set<string>();
    for (const selected of [null, { modelId: "qairt-row", displayName: "QAIRT 4B" }]) {
      for (const resident of [true, false]) {
        for (const live of [
          null,
          { modelId: null, serial: 1, backend: "llama_cpp" as const },
          { modelId: "qairt-row", serial: 2, backend: "qualcomm_npu" as const },
          { modelId: "geniex-row", serial: 7, backend: "geniex_llama_cpp" as const },
        ]) {
          for (const held of [null, claim(), claim({ primaryModelId: "other" })]) {
            const route = nextTurnRoute({ selected, resident, live, claim: held });
            expect(route.sentence.length).toBeGreaterThan(0);
            // Only one basis ever loads, and only with something selected.
            expect(route.load).toBe(route.basis === "nothing-loaded");
            if (route.load) expect(selected).not.toBeNull();
            seen.add(route.basis);
          }
        }
      }
    }
    expect(seen.size).toBe(7);
  });
});

describe("one hop per session", () => {
  it("permits a fallback from a session no claim describes", () => {
    expect(stickyFallbackRefusal(null, { serial: 7 })).toBeNull();
  });

  it("refuses a second hop from a session a fallback itself opened", () => {
    const refusal = stickyFallbackRefusal(claim({ sessionSerial: 7 }), { serial: 7 });
    expect(refusal).not.toBeNull();
    expect(refusal!.reason).toContain("one hop");
    // The provenance a reader needs to find the run that made it sticky.
    expect(refusal!.reason).toContain("fb-abc");
  });

  // The two reads reach the rule separately, so it re-checks rather than
  // trusting that they were taken at the same instant.
  it("permits a hop when the claim is about another session", () => {
    expect(stickyFallbackRefusal(claim({ sessionSerial: 7 }), { serial: 8 })).toBeNull();
  });
});

describe("the invalidation list", () => {
  it("names the five ways a claim stops applying, including a restart", () => {
    expect(STICKY_FALLBACK_INVALIDATORS).toHaveLength(5);
    expect(STICKY_FALLBACK_INVALIDATORS.join(" ")).toContain("restart");
    expect(STICKY_FALLBACK_INVALIDATORS.join(" ")).toContain("/fallback-retry-primary");
  });
});
