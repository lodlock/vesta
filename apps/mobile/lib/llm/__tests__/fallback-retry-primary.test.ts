/**
 * `/fallback-retry-primary` — the recognizer and the sequence.
 *
 * Driven entirely through the ports, so the order of operations is asserted
 * rather than inferred: the thing that matters about this command is that it
 * never loads over a session that did not confirm its release, never generates,
 * and never changes the user's selection.
 */

import {
  FALLBACK_RETRY_PRIMARY_COMMAND,
  parseFallbackRetryPrimaryCommand,
  runFallbackRetryPrimaryCommand,
  type FallbackRetryPrimaryPorts,
} from "../fallback-retry-primary";
import type { FallbackSessionClaim } from "../fallback-session";
import type { LoadedSessionIdentity } from "../cleanup-receipt";
import type { InstalledModel } from "../../models/types";

const session: LoadedSessionIdentity = {
  serial: 7,
  modelId: "geniex-row",
  installationKey: null,
  filePath: "file:///docs/models/geniex.gguf",
  backend: "geniex_llama_cpp",
  computeUnit: "hybrid",
  loadFingerprint: null,
  loadedAt: 1_700_000_000_000,
};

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

const selected = { id: "qairt-row", displayName: "QAIRT 4B" } as unknown as InstalledModel;

interface HarnessOptions {
  claim?: FallbackSessionClaim | null;
  selected?: InstalledModel | null;
  live?: LoadedSessionIdentity | null;
  release?: () => Promise<{ confirmed: boolean; reason: string }>;
  load?: () => Promise<void>;
}

function harness(options: HarnessOptions = {}) {
  const order: string[] = [];
  const ports: FallbackRetryPrimaryPorts = {
    claim: () => (options.claim === undefined ? claim() : options.claim),
    selected: async () => (options.selected === undefined ? selected : options.selected),
    loadedSession: () => (options.live === undefined ? session : options.live),
    release: async (required) => {
      order.push(`release:${required.serial}`);
      return options.release
        ? options.release()
        : { confirmed: true, reason: "released and nothing is loaded" };
    },
    clearClaim: () => {
      order.push("clearClaim");
    },
    load: async (model) => {
      order.push(`load:${model.id}`);
      if (options.load) await options.load();
    },
  };
  return { ports, order };
}

const run = (text: string, h: ReturnType<typeof harness>) =>
  runFallbackRetryPrimaryCommand(text, "en", h.ports);

describe("the recognizer", () => {
  it("accepts the bare command, whatever the keyboard capitalized", () => {
    expect(parseFallbackRetryPrimaryCommand("/fallback-retry-primary")).toEqual({ kind: "retry" });
    expect(parseFallbackRetryPrimaryCommand("  /Fallback-Retry-Primary  ")).toEqual({
      kind: "retry",
    });
  });

  it("is not the other fallback command, or a line that merely starts like it", () => {
    expect(parseFallbackRetryPrimaryCommand("/fallback-inject off")).toBeNull();
    expect(parseFallbackRetryPrimaryCommand("/fallback-retry-primaryfoo")).toBeNull();
    expect(parseFallbackRetryPrimaryCommand("retry the primary please")).toBeNull();
  });

  // Refused rather than ignored: `/fallback-retry-primary off` is a thing a
  // reader of `/fallback-inject` would type, and ignoring the argument would
  // perform the retry.
  it("refuses an argument instead of ignoring it", async () => {
    expect(parseFallbackRetryPrimaryCommand("/fallback-retry-primary off")).toEqual({
      kind: "unexpected-argument",
      argument: "off",
    });
    const h = harness();
    const outcome = await run("/fallback-retry-primary off", h);
    expect(outcome?.status).toBe("unexpected-argument");
    expect(h.order).toEqual([]);
  });

  it("returns null for anything that is not the command", async () => {
    expect(await run("what is the weather", harness())).toBeNull();
  });
});

describe("with no sticky fallback", () => {
  it("is a deterministic, informative no-op that touches nothing", async () => {
    const h = harness({ claim: null });
    const outcome = await run(FALLBACK_RETRY_PRIMARY_COMMAND, h);
    expect(outcome).toMatchObject({ status: "no-fallback", failed: false });
    expect(outcome!.message).toContain("serial 7");
    expect(h.order).toEqual([]);
  });

  it("says so when nothing at all is loaded", async () => {
    const h = harness({ claim: null, live: null });
    const outcome = await run(FALLBACK_RETRY_PRIMARY_COMMAND, h);
    expect(outcome!.message).toContain("nothing is loaded");
    expect(h.order).toEqual([]);
  });
});

describe("the retry", () => {
  it("releases the fallback session, drops the claim, then loads the selection", async () => {
    const h = harness();
    const outcome = await run(FALLBACK_RETRY_PRIMARY_COMMAND, h);
    expect(outcome).toMatchObject({ status: "restored", failed: false });
    expect(h.order).toEqual(["release:7", "clearClaim", "load:qairt-row"]);
  });

  // The target is the SELECTED row, not the claim's recorded primary: the
  // user's current choice is what a retry restores.
  it("loads the selection even when the claim replaced something else", async () => {
    const h = harness({ claim: claim({ primaryModelId: "older-row" }) });
    const outcome = await run(FALLBACK_RETRY_PRIMARY_COMMAND, h);
    expect(outcome!.status).toBe("restored");
    expect(h.order).toContain("load:qairt-row");
  });

  it("says the selection was never changed, because it never is", async () => {
    const outcome = await run(FALLBACK_RETRY_PRIMARY_COMMAND, harness());
    expect(outcome!.message).toContain("selection was never changed");
  });

  it("answers in Italian when the app is in Italian", async () => {
    const outcome = await runFallbackRetryPrimaryCommand(
      FALLBACK_RETRY_PRIMARY_COMMAND,
      "it",
      harness().ports,
    );
    expect(outcome!.message).toContain("La selezione non è mai stata modificata");
  });
});

describe("what it refuses", () => {
  // #48's rule, applied before it can be broken: loading over a native session
  // that did not let go is the leak, so the command stops and says why.
  it("never loads over a session that did not confirm its release", async () => {
    const h = harness({
      release: async () => ({ confirmed: false, reason: "A session is still loaded (serial 7)." }),
    });
    const outcome = await run(FALLBACK_RETRY_PRIMARY_COMMAND, h);
    expect(outcome).toMatchObject({ status: "release-refused", failed: true });
    expect(outcome!.message).toContain("still loaded");
    // The claim is LEFT in place: the session it describes is still there.
    expect(h.order).toEqual(["release:7"]);
  });

  it("treats a throwing release as an unconfirmed one", async () => {
    const h = harness({
      release: async () => {
        throw new Error("the teardown threw");
      },
    });
    const outcome = await run(FALLBACK_RETRY_PRIMARY_COMMAND, h);
    expect(outcome).toMatchObject({ status: "release-refused", failed: true });
    expect(outcome!.message).toContain("the teardown threw");
    expect(h.order).toEqual(["release:7"]);
  });

  it("refuses when no model is selected, rather than restoring the claim's primary", async () => {
    const h = harness({ selected: null });
    const outcome = await run(FALLBACK_RETRY_PRIMARY_COMMAND, h);
    expect(outcome).toMatchObject({ status: "no-selection", failed: false });
    expect(h.order).toEqual([]);
  });

  it("stops when the fallback session ended while the command was running", async () => {
    const h = harness({ live: { ...session, serial: 99 } });
    const outcome = await run(FALLBACK_RETRY_PRIMARY_COMMAND, h);
    expect(outcome).toMatchObject({ status: "no-fallback", failed: false });
    expect(h.order).toEqual([]);
  });
});

describe("when the primary still will not load", () => {
  // Honest and NOT recursive: no second load, no fallback, no retry loop. The
  // next ordinary message takes the ordinary path from an empty engine.
  it("reports the lane's own words and stops", async () => {
    const h = harness({
      load: async () => {
        throw new Error("QAIRT: context bundle rejected for this SoC");
      },
    });
    const outcome = await run(FALLBACK_RETRY_PRIMARY_COMMAND, h);
    expect(outcome).toMatchObject({ status: "load-failed", failed: true });
    expect(outcome!.message).toContain("context bundle rejected");
    expect(outcome!.message).toContain("Nothing is loaded now");
    expect(h.order).toEqual(["release:7", "clearClaim", "load:qairt-row"]);
    expect(h.order.filter((o) => o.startsWith("load:"))).toHaveLength(1);
  });

  // Both orders end in one state: the claim is gone because the user ended it,
  // not because a serial stopped matching.
  it("has still dropped the claim", async () => {
    const h = harness({
      load: async () => {
        throw new Error("no");
      },
    });
    await run(FALLBACK_RETRY_PRIMARY_COMMAND, h);
    expect(h.order).toContain("clearClaim");
  });
});
