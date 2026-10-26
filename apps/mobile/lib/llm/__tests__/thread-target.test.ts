/**
 * Making the engine hold what a conversation turn requests — over fake ports,
 * so "nothing was loaded" and "the selection was never written" are call
 * counts rather than assumptions.
 */

import { admitThreadChoice, prepareConversationTurn, type ThreadTargetPorts } from "../thread-target";
import type { LoadedSessionIdentity } from "../cleanup-receipt";
import type { ThreadSessionClaim } from "../thread-session";
import { buildFallbackChoices } from "../../models/fallback-profile";
import { optionTarget, type ThreadRoutingState } from "../../models/thread-routing";
import type { ExecutionTarget, FreshCheck } from "../../models/fallback-execution-contract";
import type { PlannerInput } from "../../models/execution-planner";
import type { InstalledModel } from "../../models/types";
import { model, runtime } from "../../diagnostics/__tests__/execution-plan-fixtures";

function plannerInput(): PlannerInput {
  return {
    installed: [
      model("qairt", { backend: "qualcomm_npu", artifact: "qairt_context", targetSoc: "SM8850", quant: "w4a16", isActive: true }),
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
}
const GPU: ExecutionTarget = optionTarget(
  buildFallbackChoices(plannerInput()).options.gpu.find((o) => o.selection.model.id === "hifi")!,
);
const override = (t: ExecutionTarget): ThreadRoutingState => ({
  kind: "override",
  override: { version: 1, target: t, setAt: 1, origin: { kind: "thread-picker" } },
});

function session(row: InstalledModel, computeUnit: LoadedSessionIdentity["computeUnit"], serial: number): LoadedSessionIdentity {
  return { serial, backend: row.backend, modelId: row.id, installationKey: null, filePath: row.filePath,
    computeUnit, loadFingerprint: null, loadedAt: 1 };
}

function fake(over: {
  input?: PlannerInput | null;
  live?: LoadedSessionIdentity | null;
  payload?: FreshCheck;
  loadThrows?: string;
  threadSession?: ThreadSessionClaim | null;
  fallbackClaim?: ReturnType<ThreadTargetPorts["fallbackClaim"]>;
  /** The global selection's row; the QAIRT row by default. */
  selected?: InstalledModel;
} = {}) {
  const input = over.input === undefined ? plannerInput() : over.input;
  let live: LoadedSessionIdentity | null = over.live === undefined ? null : over.live;
  let serial = 10;
  const calls = { loadPinned: [] as { id: string; unit: string }[], loadSelected: [] as string[],
    marked: [] as ThreadSessionClaim[], onLoading: 0 };
  const ports: ThreadTargetPorts = {
    selected: async () => over.selected ?? plannerInput().installed[0],
    resident: () => live !== null,
    live: () => live,
    fallbackClaim: () => over.fallbackClaim ?? null,
    threadSession: () => over.threadSession ?? null,
    plannerInput: async () => input,
    prepareRuntime: async () => {},
    payloadCheck: async () => over.payload ?? { status: "pass", reason: "present" },
    loadPinned: async (row, unit) => {
      if (over.loadThrows) throw new Error(over.loadThrows);
      calls.loadPinned.push({ id: row.id, unit });
      live = session(row, unit, ++serial);
    },
    loadSelected: async (row) => {
      calls.loadSelected.push(row.id);
      // The selection loads on the row's SAVED compute — NPU in these fixtures.
      live = session(row, "npu", ++serial);
    },
    markThreadSession: (claim) => calls.marked.push(claim),
    now: () => 42,
  };
  return { ports, calls };
}

const args = (routing: ThreadRoutingState) => ({ conversationId: "conv-A", routing, onLoading: () => {} });

it("a conversation with no override loads nothing here and requests the selection", async () => {
  const { ports, calls } = fake({ live: session(plannerInput().installed[0], "npu", 1) });
  const out = await prepareConversationTurn(args({ kind: "default" }), ports);
  expect(out).toMatchObject({ ok: true, requestedBy: "selected", threadTarget: null, loaded: false });
  expect(calls.loadPinned).toEqual([]);
  expect(calls.loadSelected).toEqual([]);
});

it("an overridden conversation loads its EXACT target with the compute unit pinned", async () => {
  const { ports, calls } = fake({ live: session(plannerInput().installed[0], "npu", 1) });
  const out = await prepareConversationTurn(args(override(GPU)), ports);
  expect(out).toMatchObject({ ok: true, requestedBy: "thread-override", loaded: true });
  expect(calls.loadPinned).toEqual([{ id: "hifi", unit: "gpu" }]);
  // The selection is never what gets loaded under the thread's name.
  expect(calls.loadSelected).toEqual([]);
  expect(calls.marked).toEqual([{ sessionSerial: 11, conversationId: "conv-A", target: GPU, loadedAt: 42 }]);
});

it("does nothing when the thread's target is already the live session", async () => {
  const hifi = plannerInput().installed[1];
  const { ports, calls } = fake({ live: session(hifi, "gpu", 3) });
  const out = await prepareConversationTurn(args(override(GPU)), ports);
  expect(out).toMatchObject({ ok: true, loaded: false });
  expect(calls.loadPinned).toEqual([]);
});

it("a missing saved target refuses the turn honestly and substitutes nothing", async () => {
  const gone = plannerInput();
  gone.installed = gone.installed.filter((m) => m.id !== "hifi");
  const { ports, calls } = fake({ input: gone });
  const out = await prepareConversationTurn(args(override(GPU)), ports);
  expect(out.ok).toBe(false);
  if (!out.ok) {
    expect(out.error).toMatch(/unavailable/);
    expect(out.error).toMatch(/Nothing was substituted/);
    expect(out.error).toMatch(/return it to default routing/);
  }
  expect(calls.loadPinned).toEqual([]);
  expect(calls.loadSelected).toEqual([]);
});

it("an ineligible saved target is refused with the planner's reason", async () => {
  const refused = plannerInput();
  refused.geniexCompute = [{ modelId: "hifi", computeUnit: "gpu", status: "unavailable", reason: "OpenCL missing" }];
  const { ports, calls } = fake({ input: refused });
  const out = await prepareConversationTurn(args(override(GPU)), ports);
  expect(out.ok).toBe(false);
  if (!out.ok) expect(out.error).toMatch(/OpenCL missing/);
  expect(calls.loadPinned).toEqual([]);
});

it("a payload that cannot be confirmed is refused before any load", async () => {
  const { ports, calls } = fake({ payload: { status: "refused", reason: "The model file is gone" } });
  const out = await prepareConversationTurn(args(override(GPU)), ports);
  expect(out.ok).toBe(false);
  expect(calls.loadPinned).toEqual([]);
});

it("a target that fails to LOAD reports it and leaves the thread's choice standing", async () => {
  const { ports, calls } = fake({ loadThrows: "NPU_CLEANUP_FAILED" });
  const out = await prepareConversationTurn(args(override(GPU)), ports);
  // Terminal: an issued load that rejected is not proof the runtime is empty,
  // so it is never handed on to the fallback executor.
  expect(out.ok).toBe(false);
  if (!out.ok) {
    expect(out.error).toMatch(/failed to load: NPU_CLEANUP_FAILED/);
    expect(out.error).toMatch(/choice is unchanged/);
  }
  expect(out).not.toHaveProperty("primaryUnavailable");
  expect(calls.marked).toEqual([]);
});

it("an unreadable saved choice refuses the turn and loads nothing", async () => {
  const { ports, calls } = fake();
  const out = await prepareConversationTurn(args({ kind: "unreadable", reason: "bad" }), ports);
  expect(out.ok).toBe(false);
  expect(calls.loadPinned).toEqual([]);
  expect(calls.loadSelected).toEqual([]);
});

it("a default conversation loads the SELECTED model over another thread's model", async () => {
  const hifi = plannerInput().installed[1];
  const live = session(hifi, "gpu", 5);
  const { ports, calls } = fake({
    live,
    threadSession: { sessionSerial: 5, conversationId: "conv-B", target: GPU, loadedAt: 1 },
  });
  const out = await prepareConversationTurn(args({ kind: "default" }), ports);
  expect(out).toMatchObject({ ok: true, requestedBy: "selected", loaded: true });
  expect(out.route.basis).toBe("other-thread-session");
  expect(calls.loadSelected).toEqual(["qairt"]);
  expect(calls.loadPinned).toEqual([]);
});

// ── H1: the same ROW on another compute unit is another conversation's ─────

describe("a default conversation never inherits another thread's lane of the SELECTED row", () => {
  // The global primary is the GenieX HiFi row, saved compute NPU. Conversation
  // A's thread model is that same row on the GPU.
  const hifi = plannerInput().installed[1];

  it("A runs on GPU; B (no override) requests and loads the global NPU target, not A's session", async () => {
    // A's turn: its exact target, pinned GPU.
    const a = fake({ selected: hifi, live: null });
    const outA = await prepareConversationTurn(args(override(GPU)), a.ports);
    expect(outA).toMatchObject({ ok: true, loaded: true });
    expect(a.calls.loadPinned).toEqual([{ id: "hifi", unit: "gpu" }]);
    const aSession = a.calls.marked[0];
    expect(aSession).toMatchObject({ conversationId: "conv-A" });

    // B's turn, with A's GPU session live and A's thread-session claim on it.
    const b = fake({ selected: hifi, live: session(hifi, "gpu", aSession.sessionSerial), threadSession: aSession });
    const outB = await prepareConversationTurn(
      { conversationId: "conv-B", routing: { kind: "default" }, onLoading: () => {} },
      b.ports,
    );
    expect(outB).toMatchObject({ ok: true, requestedBy: "selected", loaded: true });
    expect(outB.route.basis).toBe("other-thread-session");
    // The selection's own load (saved compute), never A's pinned GPU.
    expect(b.calls.loadSelected).toEqual(["hifi"]);
    expect(b.calls.loadPinned).toEqual([]);
  });

  it("the same for a sticky fallback the user picked for ANOTHER thread on the selected row", async () => {
    const b = fake({
      selected: hifi,
      live: session(hifi, "gpu", 6),
      fallbackClaim: {
        sessionSerial: 6, openedAt: 1, runId: "fb-1", primaryModelName: "Qwen3 4B QAIRT",
        primaryModelId: "qairt", primaryLane: "qairt", failureClass: "generation-failed-before-output",
        reason: "x", fallbackModelId: "hifi", fallbackModelName: "Qwen3 4B HiFi", generated: true,
        fallbackBackend: "geniex_llama_cpp", fallbackComputeUnit: "gpu", stoppedAtStall: null,
        originConversationId: "conv-A",
        routing: { requestedBy: "selected", targetChosenBy: "user-thread-choice" },
      },
    });
    const outB = await prepareConversationTurn(
      { conversationId: "conv-B", routing: { kind: "default" }, onLoading: () => {} },
      b.ports,
    );
    expect(outB.route.basis).toBe("other-thread-session");
    expect(b.calls.loadSelected).toEqual(["hifi"]);
  });
});

// ── M4: a default conversation with nothing resident loads INSIDE the turn ──

it("a default conversation with nothing resident loads the selection inside the turn — intended", async () => {
  let loading = 0;
  const { ports, calls } = fake({ live: null });
  const out = await prepareConversationTurn(
    { conversationId: "conv-A", routing: { kind: "default" }, onLoading: () => loading++ },
    ports,
  );
  expect(out).toMatchObject({ ok: true, requestedBy: "selected", loaded: true });
  expect(out.route.basis).toBe("default:nothing-loaded");
  expect(calls.loadSelected).toEqual(["qairt"]);
  // The owner is told before the load, so it reads `loading` (and Stop shows).
  expect(loading).toBe(1);
});

it("a failed in-turn load of the selection says so, without blaming another conversation", async () => {
  const { ports } = fake({ live: null });
  ports.loadSelected = async () => {
    throw new Error("OOM");
  };
  const out = await prepareConversationTurn(args({ kind: "default" }), ports);
  expect(out.ok).toBe(false);
  if (!out.ok) {
    expect(out.error).toMatch(/^The selected model \(.+\) could not be loaded: OOM$/);
    expect(out.error).not.toMatch(/another conversation/);
  }
});

// ── L6: a picker choice already known to be unusable is never saved ────────

describe("admitting a picker choice before it is saved", () => {
  const ports = (over: { input?: PlannerInput | null; payload?: FreshCheck } = {}) => ({
    plannerInput: async () => (over.input === undefined ? plannerInput() : over.input),
    payloadCheck: jest.fn(async (): Promise<FreshCheck> => over.payload ?? { status: "pass", reason: "present" }),
    prepareRuntime: async () => {},
  });

  it("admits a target that resolves exactly and whose payload is present", async () => {
    const p = ports();
    await expect(admitThreadChoice(GPU, p)).resolves.toMatchObject({ ok: true, target: GPU });
    expect(p.payloadCheck).toHaveBeenCalledTimes(1);
  });

  it("refuses a target whose artifact is missing, with the check's own reason", async () => {
    const out = await admitThreadChoice(GPU, ports({ payload: { status: "refused", reason: "The model file is gone: /m/hifi.gguf" } }));
    expect(out).toEqual({ ok: false, reason: expect.stringMatching(/cannot be used: The model file is gone/) });
  });

  it("refuses a target that no longer resolves, before any payload check", async () => {
    const gone = plannerInput();
    gone.installed = gone.installed.filter((m) => m.id !== "hifi");
    const p = ports({ input: gone });
    const out = await admitThreadChoice(GPU, p);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.reason).toMatch(/no longer matches an installed model/);
    expect(p.payloadCheck).not.toHaveBeenCalled();
  });

  it("refuses when the installed models cannot be read", async () => {
    await expect(admitThreadChoice(GPU, ports({ input: null }))).resolves.toMatchObject({ ok: false });
  });
});
