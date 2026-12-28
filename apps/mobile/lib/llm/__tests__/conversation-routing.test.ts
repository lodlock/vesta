/**
 * Which model a conversation turn requests: its thread override first, the
 * global primary (and the stickiness policy around it) otherwise.
 */

import { conversationTurnRoute, type ConversationRouteInput } from "../conversation-routing";
import type { FallbackSessionClaim } from "../fallback-session";
import type { ThreadSessionClaim } from "../thread-session";
import { buildFallbackChoices } from "../../models/fallback-profile";
import { optionTarget, type ThreadRoutingState } from "../../models/thread-routing";
import type { ExecutionTarget } from "../../models/fallback-execution-contract";
import type { PlannerInput } from "../../models/execution-planner";
import { model, runtime } from "../../diagnostics/__tests__/execution-plan-fixtures";

const input: PlannerInput = {
  installed: [
    model("qairt", { backend: "qualcomm_npu", artifact: "qairt_context", targetSoc: "SM8850", quant: "w4a16", displayName: "Qwen3 4B QAIRT" }),
    model("hifi", { backend: "geniex_llama_cpp", runtimeModelName: "local/hifi", displayName: "Qwen3 4B HiFi" }),
    model("cpu", { displayName: "Qwen3-1.7B" }),
  ],
  requestedModelId: "qairt",
  device: { totalRamMb: 16384 },
  npu: runtime().npu,
  llamaCpp: { available: true, reason: null },
  geniexCompute: [
    { modelId: "hifi", computeUnit: "npu", status: "available", reason: "t" },
    { modelId: "hifi", computeUnit: "gpu", status: "available", reason: "t" },
  ],
};
const choices = buildFallbackChoices(input);
const target = (lane: "gpu" | "htp" | "cpu", id: string): ExecutionTarget =>
  optionTarget(choices.options[lane].find((o) => o.selection.model.id === id)!);
const GPU = target("gpu", "hifi");
const CPU = target("cpu", "cpu");

const override = (t: ExecutionTarget): ThreadRoutingState => ({
  kind: "override",
  override: { version: 1, target: t, setAt: 1, origin: { kind: "thread-picker" } },
});
const DEFAULT: ThreadRoutingState = { kind: "default" };
const SELECTED = { modelId: "qairt", displayName: "Qwen3 4B QAIRT" };

const live = (modelId: string, backend: "qualcomm_npu" | "geniex_llama_cpp" | "llama_cpp", computeUnit: "npu" | "gpu" | "cpu", serial = 7) =>
  ({ modelId, backend, computeUnit, serial });

function claim(over: Partial<FallbackSessionClaim> = {}): FallbackSessionClaim {
  return {
    sessionSerial: 7, openedAt: 1, runId: "fb-1", primaryModelName: "Qwen3 4B QAIRT",
    primaryModelId: "qairt", primaryLane: "qairt", failureClass: "generation-failed-before-output",
    reason: "x", fallbackModelId: "hifi", fallbackModelName: null, generated: true,
    fallbackBackend: "geniex_llama_cpp", fallbackComputeUnit: "npu", stoppedAtStall: null,
    originConversationId: "A", ...over,
  };
}

function route(over: Partial<ConversationRouteInput>) {
  return conversationTurnRoute({
    routing: DEFAULT, selected: SELECTED, resident: true, live: live("qairt", "qualcomm_npu", "npu"),
    claim: null, threadSession: null, ...over,
  });
}

describe("a mode changed while the model is loaded", () => {
  it("loads the selected model again, also in place of its fallback", () => {
    expect(route({ modeChanged: true })).toMatchObject({ requested: "selected", load: "selected", basis: "mode-changed" });
    expect(route({ modeChanged: true, live: live("hifi", "geniex_llama_cpp", "npu"), claim: claim() }).load).toBe("selected");
    expect(route({ modeChanged: true, resident: false, live: null }).basis).toBe("default:nothing-loaded");
  });
  it("does not touch a chat with a model of its own", () => {
    expect(route({ modeChanged: true, routing: { kind: "unreadable", reason: "x" } as never }).load).toBe("none");
  });
});

describe("a conversation with NO override", () => {
  it("keeps normal primary behaviour exactly", () => {
    expect(route({ resident: false, live: null })).toMatchObject({
      requested: "selected", load: "selected", basis: "default:nothing-loaded",
    });
    expect(route({})).toMatchObject({ requested: "selected", load: "none", basis: "default:selected-is-loaded" });
  });

  it("still stays on a sticky fallback the PROFILE chose for the global primary", () => {
    const r = route({ live: live("hifi", "geniex_llama_cpp", "npu"), claim: claim() });
    expect(r).toMatchObject({ load: "none", basis: "default:sticky-fallback" });
  });

  it("loads the global primary over another conversation's thread model", () => {
    const threadSession: ThreadSessionClaim = { sessionSerial: 7, conversationId: "B", target: GPU, loadedAt: 1 };
    const r = route({ live: live("hifi", "geniex_llama_cpp", "gpu"), threadSession });
    expect(r).toMatchObject({ requested: "selected", load: "selected", basis: "other-thread-session" });
  });

  it("loads the global primary over a fallback the user picked for ANOTHER thread", () => {
    const r = route({
      live: live("cpu", "llama_cpp", "cpu"),
      claim: claim({ fallbackModelId: "cpu", routing: { requestedBy: "selected", targetChosenBy: "user-thread-choice" } }),
    });
    expect(r).toMatchObject({ load: "selected", basis: "other-thread-session" });
  });

  it("loads the global primary over a fallback of another thread's own model", () => {
    const r = route({
      live: live("cpu", "llama_cpp", "cpu"),
      claim: claim({ primaryModelId: "hifi", routing: { requestedBy: "thread-override", targetChosenBy: "profile" } }),
    });
    expect(r.basis).toBe("other-thread-session");
  });

  it("loads the global primary over the SELECTED ROW on another conversation's lane (H1)", () => {
    // Global primary = the HiFi row (saved NPU). Conversation A chose that same
    // row on the GPU; its session is live. Model ids agree — and B must still
    // request the global target rather than inherit A's GPU session.
    const hifiSelected = { modelId: "hifi", displayName: "Qwen3 4B HiFi" };
    const aOnGpu = live("hifi", "geniex_llama_cpp", "gpu", 9);
    const threadSession: ThreadSessionClaim = { sessionSerial: 9, conversationId: "A", target: GPU, loadedAt: 1 };
    const r = route({ selected: hifiSelected, live: aOnGpu, threadSession, conversationId: "B" });
    expect(r).toMatchObject({ requested: "selected", load: "selected", basis: "other-thread-session" });
    expect(r.sentence).toMatch(/another conversation's model choice \(Qwen3 4B HiFi · GPU\)/);
    // The same through a sticky claim the user chose for A's thread.
    const viaClaim = route({
      selected: hifiSelected,
      live: aOnGpu,
      claim: claim({ sessionSerial: 9, fallbackComputeUnit: "gpu", routing: { requestedBy: "selected", targetChosenBy: "user-thread-choice" } }),
    });
    expect(viaClaim).toMatchObject({ load: "selected", basis: "other-thread-session" });
    // Control: with NOTHING attributing the session to a thread, the stickiness
    // policy's own answer is unchanged.
    expect(route({ selected: hifiSelected, live: aOnGpu }).basis).toBe("default:selected-is-loaded");
  });

  it("names a conversation's OWN former choice as such after it returned to default (L3)", () => {
    const threadSession: ThreadSessionClaim = { sessionSerial: 7, conversationId: "A", target: GPU, loadedAt: 1 };
    const r = route({ live: live("hifi", "geniex_llama_cpp", "gpu"), threadSession, conversationId: "A" });
    expect(r.basis).toBe("other-thread-session");
    expect(r.sentence).toMatch(/this conversation's previous model choice \(Qwen3 4B HiFi · GPU\)/);
    expect(r.sentence).toMatch(/returned to default routing/);
    expect(r.sentence).not.toMatch(/another conversation/);
  });

  it("does not replace an UNEXPLAINED session on its own initiative — still a reported defect", () => {
    const r = route({ live: live("cpu", "llama_cpp", "cpu") });
    expect(r).toMatchObject({ load: "none", basis: "default:unexplained-session", attention: true });
  });
});

describe("a conversation WITH an override", () => {
  it("requests its own target when nothing is loaded", () => {
    expect(route({ routing: override(GPU), resident: false, live: null })).toMatchObject({
      requested: "thread-override", load: "override", basis: "override-nothing-loaded",
    });
  });

  it("runs on its target when that exact target is live", () => {
    expect(route({ routing: override(GPU), live: live("hifi", "geniex_llama_cpp", "gpu") })).toMatchObject({
      load: "none", basis: "override-is-loaded",
    });
  });

  it("replaces the global primary — the loaded session is not routing intent", () => {
    expect(route({ routing: override(GPU) })).toMatchObject({ load: "override", basis: "override-not-loaded" });
  });

  it("replaces the same row on a DIFFERENT compute unit — a lane is part of the target", () => {
    expect(route({ routing: override(GPU), live: live("hifi", "geniex_llama_cpp", "npu") }).load).toBe("override");
  });

  it("replaces a sticky fallback that belongs to the GLOBAL primary", () => {
    const r = route({ routing: override(GPU), live: live("hifi", "geniex_llama_cpp", "npu"), claim: claim() });
    expect(r.load).toBe("override");
  });

  it("stays on a fallback of ITS OWN target, exactly as the global primary does", () => {
    const r = route({
      routing: override(GPU),
      live: live("cpu", "llama_cpp", "cpu"),
      claim: claim({ primaryModelId: "hifi", primaryLane: "gpu", fallbackModelId: "cpu" }),
    });
    expect(r).toMatchObject({ load: "none", basis: "override-sticky-fallback" });
  });

  it("refuses an unreadable choice and guesses nothing", () => {
    const r = route({ routing: { kind: "unreadable", reason: "bad json" } });
    expect(r).toMatchObject({ load: "none", basis: "override-unreadable", attention: true });
  });
});

describe("several conversations, one engine", () => {
  it("routes each overridden conversation to its own target, and a default one to the primary", () => {
    // A (GPU) runs; then B (CPU) is opened; then C (default); then A again.
    const aOnGpu = live("hifi", "geniex_llama_cpp", "gpu", 1);
    expect(route({ routing: override(GPU), live: aOnGpu }).load).toBe("none");
    expect(route({ routing: override(CPU), live: aOnGpu }).load).toBe("override");
    const bOnCpu = live("cpu", "llama_cpp", "cpu", 2);
    const bClaim: ThreadSessionClaim = { sessionSerial: 2, conversationId: "B", target: CPU, loadedAt: 2 };
    expect(route({ routing: DEFAULT, live: bOnCpu, threadSession: bClaim }).load).toBe("selected");
    const cOnPrimary = live("qairt", "qualcomm_npu", "npu", 3);
    expect(route({ routing: override(GPU), live: cOnPrimary }).load).toBe("override");
  });
});
