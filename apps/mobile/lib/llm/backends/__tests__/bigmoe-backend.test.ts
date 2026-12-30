// The BigMoE lane against a fake engine on a real port: start, load, stream, cancel, crash,
// long prompts, the NPU rule and the app in the background.

import { BigMoeBackend, type BigMoeBackendPorts } from "../bigmoe-backend";
import { computeOffers, type BigMoeCompute, type DenseShape } from "../../../bigmoe/compute";
import { bigMoeActivity, subscribeBigMoeActivity } from "../../../bigmoe/activity";
import type { CheckResult } from "../../../compute/check";
import { noteContextChoice } from "../../../context/wanted";
import { resolveOutputLimit } from "../../output-limit";
import { generationMetadataFromRun, lengthLimitNotice } from "../../generation-metadata";
import { STALL_RECOVERY_INTERVAL_MS } from "../../stall-recovery";
import { DEFAULT_NPU_WAIT_SECONDS } from "../../../bigmoe/settings";
import { classifyAttemptFailure } from "../../attempt-failure";
import type { BackendModelRef } from "../types";
import { FakeEngine, nodeFetch, type Turn } from "../../../bigmoe/__tests__/fixtures/fake-engine";

const mockEmitted: { category: string; event: string; outcome?: string; durationMs?: number; fields?: Record<string, unknown> }[] = [];
jest.mock("../../../diagnostics/event-log", () => ({
  emit: (e: { category: string; event: string; outcome?: string; durationMs?: number; fields?: Record<string, unknown> }) => {
    mockEmitted.push(e);
  },
}));

const model: BackendModelRef = {
  id: "m1",
  displayName: "Expert 26B",
  filePath: "file:///data/models/expert%20one.gguf",
  contextSize: 2048,
  backend: "bigmoe",
  artifact: "gguf",
  quant: "Q4_K_M",
} as BackendModelRef;

const hello = [{ role: "user" as const, content: "Hello there" }];
const options = { purpose: "chat" } as never;

let engine: FakeEngine;
let ask: jest.Mock;
let saved: BigMoeCompute | null;
let automatic: boolean;
let check: CheckResult | null;
let shape: DenseShape | null;
let waitSeconds: number;
let free: number | null;
let size: number | null;
let sayLittle: jest.Mock;
let sayCareful: jest.Mock;
let askOther: jest.Mock;
let marks: string[];
let kept: unknown[];
let keepApps: boolean;
let backend: BigMoeBackend;

function make(ports: Partial<BigMoeBackendPorts> = {}) {
  return new BigMoeBackend({
    native: () => engine,
    fetch: nodeFetch,
    savedCompute: async () => ({ compute: saved, automatic }),
    npuCheck: { load: async () => check, save: async (_id, _compute, result) => { check = { ...result, scope: "s", at: 1 }; } },
    savedShape: async () => shape,
    npuWaitSeconds: async () => waitSeconds,
    keepApps: async () => keepApps,
    offers: computeOffers,
    ask,
    releaseOthers: async () => {},
    freeBytes: async () => free,
    modelBytes: async () => size,
    sayLittle,
    sayCareful,
    prepareContext: async () => {},
    contextSize: async (m) => m.contextSize,
    contextExtra: async () => 0,
    totalBytes: async () => 15.5e9,
    chatBytes: async () => 0.5e9,
    marked: async (_m, compute, run) => { marks.push(compute); await run().finally(() => marks.push("over")); },
    askOther,
    worked: {
      start: async (_id, compute) => { kept.push(["start", compute]); },
      speed: async (_id, compute, speed) => { kept.push(["speed", compute, speed]); },
      weights: async (_id, compute, bytes) => { kept.push(["weights", compute, bytes]); },
    },
    ...ports,
  });
}
async function load(on = backend, m = model) {
  await on.prepare(m);
  await on.load(m);
}
const caught = (p: Promise<unknown>): Promise<Error> => p.then(() => { throw new Error("it did not fail"); }, (e) => e);

beforeEach(() => {
  engine = new FakeEngine();
  ask = jest.fn();
  saved = null;
  automatic = false;
  check = { verdict: "passed", agreed: 40, places: 40, scope: "s", at: 1 };
  shape = null;
  waitSeconds = 120;
  free = 7e9;
  size = 20e9;
  sayLittle = jest.fn();
  sayCareful = jest.fn();
  askOther = jest.fn();
  marks = [];
  kept = [];
  keepApps = false;
  backend = make();
});
afterEach(async () => { await engine.stop(); });

describe("load", () => {
  it("starts the engine with the plain path, waits until it is ready and reports what it built", async () => {
    engine.contextSize = 1536;
    const phases = new Set<string>();
    const off = subscribeBigMoeActivity(() => phases.add(bigMoeActivity().phase));
    await load();
    off();
    expect(engine.starts).toEqual([{ modelPaths: ["/data/models/expert one.gguf"], contextSize: 2048, compute: "npu_reads", npuWaitSeconds: 120, limitMib: 0,
      tuning: { fast: true, threads: 4, cacheMib: 2500, microBatch: 2048 } }]);
    expect([...phases]).toEqual(["starting", "loading", "ready"]);
    expect(backend.contextSize()).toBe(1536);
    expect(backend.loadedSession()).toMatchObject({ backend: "bigmoe", modelId: "m1", computeUnit: "hybrid" });
    expect(engine.unauthorized).toBe(0);
  });

  it("little free memory is no reason to refuse: it loads, and says that the cache is small", async () => {
    free = 1.74e9;
    await load();
    expect(sayLittle).toHaveBeenCalledWith("Expert 26B", "1.7");
    expect(askOther).not.toHaveBeenCalled();
    expect(engine.starts).toHaveLength(1);
  });

  it("a small model needs only its own size, and an unreadable figure stops nothing", async () => {
    free = 3e9;
    size = 2.6e9;
    await load();
    await backend.unload();
    size = 20e9;
    free = null;
    await load();
    expect(engine.starts).toHaveLength(2);
    expect(sayLittle).not.toHaveBeenCalled();
  });

  it("too little memory for the fast options: once more with the careful ones, and it says so", async () => {
    const start = engine.start.bind(engine);
    engine.start = async (o) => { engine.dieWhileLoading = o.tuning.fast ? 9 : null; return start(o); };
    await load();
    expect(engine.starts.map((s) => [s.tuning.fast, s.tuning.microBatch, s.compute])).toEqual([[true, 2048, "npu_reads"], [false, 512, "npu_reads"]]);
    expect(engine.maxAlive).toBe(1);
    expect(sayCareful).toHaveBeenCalledWith("Expert 26B", "memory");
    expect(backend.getDiagnostics().details.options).toBe(
      "careful, after the fast settings found too little memory; 4 threads; 512 tokens at once; cache 1500 MiB");
    // Both fail: one error, no third try.
    await backend.unload();
    engine.start = async (o) => { engine.dieWhileLoading = 9; return start(o); };
    await caught(load());
    expect(engine.starts).toHaveLength(4);
    expect(sayCareful).toHaveBeenCalledTimes(1);
    expect(backend.tuningLine()).toBeNull();
  });

  it("any other failure is no reason to try again", async () => {
    engine.loadError = "unknown architecture";
    await caught(load());
    expect(engine.starts).toHaveLength(1);
    engine.loadError = "failed to allocate the cache";
    await caught(load());
    expect(engine.starts).toHaveLength(3);
  });

  it("names the values used, also a cache the engine made smaller", async () => {
    engine.npuLog.push("cache fit: 900 MiB of the cache would not fit in what is free now; cache 2500 -> 1600 MiB");
    await load();
    expect(backend.tuningLine()).toBe("fast; 4 threads; 2048 tokens at once; cache 2500 MiB, made smaller by the engine to 1600 MiB");
  });

  it("passes every part of a split model", async () => {
    await load(backend, { ...model, filePath: "file:///m/big-00001-of-00002.gguf" });
    expect(engine.starts[0].modelPaths).toEqual(["/m/big-00001-of-00002.gguf", "/m/big-00002-of-00002.gguf"]);
  });

  it.each([
    ["BIGMOE_START_FAILED", "exec format error", "backend-unavailable"],
    ["BIGMOE_PORT_IN_USE", "cannot listen on 127.0.0.1", "backend-unavailable"],
    ["BIGMOE_MODEL_REFUSED", "outside the model folder", "compatibility-refused"],
  ])("a start that fails with %s is told and leaves nothing loaded", async (code, message, kind) => {
    engine.startError = { code, message };
    const err = await caught(load());
    expect(err.message).toContain(message);
    expect(classifyAttemptFailure(err).kind).toBe(kind);
    expect(backend.loadedModel()).toBeNull();
    expect(bigMoeActivity().phase).toBe("idle");
    // And it can be tried again.
    engine.startError = null;
    await load();
    expect(backend.loadedModel()).not.toBeNull();
  });

  it("a model the engine cannot open stops the process and gives the engine's reason", async () => {
    engine.loadError = "unknown architecture";
    expect((await caught(load())).message).toContain("unknown architecture");
    expect(engine.running).toBe(false);
  });

  it("an engine that dies while loading is told as such, not as a network error", async () => {
    engine.dieWhileLoading = 9;
    expect((await caught(load())).message).toMatch(/Android ended the NPU engine/);
    expect(backend.loadedModel()).toBeNull();
  });

  it("does not take an earlier engine's death for this load's failure", async () => {
    engine.infoBeforeReady = [{ state: "empty", last_load: { outcome: "ended_engine", message: "old" } }];
    await load();
    expect(backend.loadedModel()).not.toBeNull();
  });

  it("never starts a second engine beside a loaded one", async () => {
    await load();
    await caught(backend.load({ ...model, id: "m2" }));
    expect(engine.starts).toHaveLength(1);
    expect(engine.maxAlive).toBe(1);
  });
});

describe("model layers on the NPU and the phone's memory (#167)", () => {
  beforeEach(() => { saved = "npu_only"; engine.npuLog = ["HTP0 model buffer size = 6000.00 MiB"]; });

  it("a model larger than the phone's memory is never started", async () => {
    size = 21.2e9;
    free = 9e9;
    const error = await caught(load());
    expect(error.message).toContain("22.0 GB");
    expect(error.message).toContain("15.5 GB");
    expect(engine.starts).toHaveLength(0);
    expect(askOther).toHaveBeenCalledWith(expect.objectContaining({ modelId: "m1", compute: "npu_only" }));
    // A chat's own mode or a step of the fallbacks: the next one may be tried.
    expect(classifyAttemptFailure(error).kind).toBe("compute-unavailable");
  });

  const memory = { available: true, used: 0, now: 5.1e9, most: 11.6e9, window: 3.3e9 };

  it("one that fits only after other apps are closed is loaded, and shows that Android makes room", async () => {
    size = 6e9;
    free = 7e9;
    const asked: (number | null)[] = [];
    engine.npuMemory = (bytes) => { asked.push(bytes); return { ...memory, fits: "after_closing_apps" }; };
    engine.log = ["ggml-hex: 9 bytes wanted, 5 free: waiting for Android to make room"];
    const phases: boolean[] = [];
    const off = subscribeBigMoeActivity(() => phases.push(!!bigMoeActivity().makingRoom));
    await load();
    off();
    expect(asked).toEqual([6.8e9]);
    expect(phases).toContain(true);
    expect(engine.markedLoaded).toBe(1);
    expect(sayLittle).not.toHaveBeenCalled();
  });

  it("asks the engine before the load, and loads nothing that can never fit", async () => {
    size = 6e9;
    engine.npuMemory = (bytes) => ({ ...memory, most: 4e9, ...(bytes ? { fits: "no" } : {}) });
    const error = await caught(load());
    expect(error.message).toContain("At most 4.0 GB");
    expect(engine.requests).not.toContain("POST /api/session/load");
    expect(engine.running).toBe(false);
    expect(classifyAttemptFailure(error).kind).toBe("resource-exhausted");
  });

  it.each([
    ["phone_too_small", "At most 11.6 GB"], ["not_freed_in_time", "5.1 GB would fit right now"], ["critical_level", "almost ran out"],
    ["set_limit", "your own memory limit"], ["driver_refused", "driver"], ["memory_unknown", "does not say"], ["buffer_too_large", "at once (2 GB)"],
  ])("a refusal during the load is told in words and not repeated: %s", async (reason, words) => {
    saved = "npu_reads";
    engine.loadError = "failed to allocate the buffer";
    engine.npuMemory = () => ({ ...memory, last_refusal: { requested: 1e9, reason } });
    expect((await caught(load())).message).toContain(words);
    // Its text would otherwise be a reason for a second try.
    expect(engine.starts).toHaveLength(1);
    expect(askOther).toHaveBeenCalledTimes(1);
  });

  describe("a large ordinary model gets as many layers as the engine allows", () => {
    // 250 MB for each layer, 500 MB for the output layer.
    const refuseOver = (room: number, reason: string) => {
      engine.npuMemory = (bytes) => ({ ...memory, now: room, most: room, ...(bytes === null ? {} : { fits: bytes > room ? "no" : "now" }),
        ...(engine.starts.length === 1 ? { last_refusal: { reason } } : {}) });
    };
    beforeEach(() => {
      size = 10.5e9;
      saved = "npu_layers:20";
      automatic = true;
      shape = { layers: 40, sizeBytes: 10.5e9, sizes: { layers: Array(40).fill(250e6), output: 500e6, factor: 1 } };
      engine.npuLog = ["load_tensors: HTP0 model buffer size = 3000.00 MiB"];
    });

    it("a refusal leads to the number that fits, which is kept and does not load again", async () => {
      refuseOver(3.5e9, "phone_too_small");
      await load();
      expect(engine.starts.map((s) => s.compute)).toEqual(["npu_layers:20", "npu_layers:11"]);
      expect(backend.loadedFewer()).toMatchObject({ asked: 20, got: 11, reason: expect.stringContaining("At most 3.5 GB") });
      expect(kept).toContainEqual(["start", "npu_layers:11"]);
      expect(kept).toContainEqual(["weights", "npu_layers:11", 3000 * 1024 * 1024]);
      expect(kept).toContainEqual(["speed", "npu_layers:11", expect.objectContaining({ contextSize: 2048 })]);
      expect(askOther).not.toHaveBeenCalled();
      // The next message asks for 20 again, and that is what this session stands for.
      const before = backend.loadedSession()!.loadFingerprint;
      await backend.prepare(model);
      expect(backend.loadFingerprint(model)).toBe(before);
    });

    it("a number that was low because memory was short is not kept to begin with", async () => {
      engine.loadError = "no memory";
      engine.npuMemory = (bytes) => {
        if (engine.starts.length > 1) engine.loadError = null;
        return { ...memory, now: 3.5e9, ...(bytes === null ? { last_refusal: { reason: "not_freed_in_time" } } : { fits: "after_closing_apps" }) };
      };
      await load();
      expect(backend.loadedCompute()).toBe("npu_layers:11");
      expect(kept.some((k) => (k as string[])[0] === "start")).toBe(false);
    });

    it("keeps other apps open if the user wants that, with the layers that fit now", async () => {
      keepApps = true;
      engine.npuMemory = (bytes) => ({ ...memory, now: 3.5e9, ...(bytes === null ? {} : { fits: bytes > 3.5e9 ? "after_closing_apps" : "now" }) });
      await load();
      expect(engine.requests.filter((r) => r === "POST /api/session/load")).toHaveLength(1);
      expect(backend.loadedFewer()).toMatchObject({ got: 11, reason: expect.stringContaining("Only 3.5 GB fits") });
      expect(kept.some((k) => (k as string[])[0] === "start")).toBe(false);
    });

    describe("the model test's run", () => {
      const fast = { prompt_n: 300, prompt_per_second: 200, predicted_n: 64, predicted_per_second: 9 };
      beforeEach(() => {
        engine.turn = (turn) => {
          turn.text("Words");
          turn.finish({ summary: { n_prompt: 300, prefill_dev_tokens: 300 }, timings: fast, usage: { prompt_tokens: 300, completion_tokens: 64 } });
        };
      });

      it("loads, measures and ends the engine under one mark, and leaves the start number alone", async () => {
        refuseOver(3.5e9, "phone_too_small");
        const seen = await backend.trial(model, "npu_layers:20", false);
        expect(seen).toMatchObject({ compute: "npu_layers:11", read: 200, write: 9, lasting: true, careful: false, contextSize: 2048, fewer: { got: 11 } });
        expect(engine.running).toBe(false);
        expect(backend.loadedSession()).toBeNull();
        expect(marks).toEqual(["npu_layers:20", "over"]);
        expect(kept).toContainEqual(["speed", "npu_layers:11", { read: 200, write: 9 }]);
        expect(kept.some((k) => (k as string[])[0] === "start")).toBe(false);
      });

      it("one step more is tried exactly, and a refusal asks nothing", async () => {
        refuseOver(3.5e9, "phone_too_small");
        expect((await caught(backend.trial(model, "npu_layers:20", true))).message).toContain("At most 3.5 GB");
        expect(engine.starts).toHaveLength(1);
        expect(askOther).not.toHaveBeenCalled();
        expect(ask).not.toHaveBeenCalled();
        engine.npuMemory = null;
        engine.starts = [];
        await load(); // afterwards everything is as before
        expect(backend.loadedCompute()).toBe("npu_layers:20");
      });

      it("wrong results on the NPU end it, and no other way is taken instead", async () => {
        check = null;
        automatic = true;
        engine.nextWord = (prompt, compute) => (compute === "cpu_only" ? "right" : "wrong");
        expect((await caught(backend.trial(model, "npu_only", false))).message).toContain("0 of 40");
        expect(engine.starts.map((s) => s.compute)).toEqual(["cpu_only", "npu_only"]);
        expect(ask).not.toHaveBeenCalled();
      });

      it("can be stopped while it writes, and the engine's end in the middle leaves nothing behind", async () => {
        engine.turn = async (turn) => { turn.text("Wo"); await new Promise(() => undefined); };
        const failed = caught(backend.trial(model, "npu_layers:20", true));
        while (engine.bodies.length === 0) await engine.delay(1);
        expect(marks).toEqual(["npu_layers:20"]);
        expect(await backend.cancelLoad()).toBe(true);
        expect((await failed).message).toContain("cancelled");
        engine.turn = (turn) => turn.die(9);
        await caught(backend.trial(model, "npu_layers:20", true));
        expect(backend.loadedSession()).toBeNull();
        expect(engine.running).toBe(false);
        expect(marks).toEqual(["npu_layers:20", "over", "npu_layers:20", "over"]);
      });
    });

    it("gives up after a few tries, or at once where fewer layers do not help", async () => {
      engine.loadError = "no memory";
      engine.npuMemory = (bytes) => ({ ...memory, ...(bytes === null ? { last_refusal: { reason: "phone_too_small" } } : { fits: "now" }) });
      await caught(load());
      expect(engine.starts.map((s) => s.compute)).toEqual(["npu_layers:20", "npu_layers:19", "npu_layers:18", "npu_layers:17"]);
      expect(askOther).toHaveBeenCalledTimes(1);
      engine.starts = [];
      engine.npuMemory = (bytes) => ({ ...memory, ...(bytes === null ? { last_refusal: { reason: "driver_refused" } } : { fits: "now" }) });
      await caught(load());
      expect(engine.starts).toHaveLength(1);
    });
  });

  it("a load can be cancelled while it waits, and nothing else is tried", async () => {
    size = 6e9;
    engine.infoBeforeReady = Array.from({ length: 2000 }, () => ({ state: "loading" }));
    expect(await backend.cancelLoad()).toBe(false);
    const failed = caught(load());
    while (!engine.requests.includes("GET /api/info")) await engine.delay(1);
    expect(await backend.cancelLoad()).toBe(true);
    const error = await failed;
    expect(error.message).toBe("Loading was cancelled.");
    expect(classifyAttemptFailure(error).kind).toBe("user-cancelled");
    expect(engine.running).toBe(false);
    expect(engine.starts).toHaveLength(1);
    expect([askOther, ask].map((f) => f.mock.calls.length)).toEqual([0, 0]);
    // The next load is not cancelled.
    engine.infoBeforeReady = [];
    await load();
    expect(backend.loadedModel()).not.toBeNull();
  });

  it("no second try with the careful options when memory ran out, and no verdict on the mode", async () => {
    size = 6e9;
    free = 12e9;
    check = null;
    const start = engine.start.bind(engine);
    engine.start = async (o) => {
      engine.dieWhileLoading = o.compute === "npu_only" ? 9 : null;
      engine.shortage = { availableMb: 1100, floorMb: 1524 };
      return start(o);
    };
    const error = await caught(load());
    expect(error.message).toContain("1100 MB");
    expect(engine.starts.map((s) => s.compute)).toEqual(["cpu_only", "npu_only"]);
    expect(check).toBeNull();
    expect(askOther).toHaveBeenCalledTimes(1);
    expect(marks).toEqual(["npu_only", "over"]);
  });
});

describe("the NPU is never replaced in silence", () => {
  it.each([
    "prefill device 'HTP0' is not available here (devices found: CPU); prefill stays on the CPU",
    "prefill device 'HTP0' did not open (error 1); prefill stays on the CPU",
    "HTP0 is not kept as the prefill device: results differ",
  ])("refuses the load and asks: %s", async (line) => {
    engine.npuLog = [line];
    const err = await caught(load());
    expect(err.message).toContain(line);
    expect(classifyAttemptFailure(err).kind).toBe("compute-unavailable");
    expect(ask).toHaveBeenCalledWith({ modelId: "m1", modelName: "Expert 26B", loadFailed: true, compute: "npu_reads" });
    expect(engine.running).toBe(false);
    // Nothing was started again on the CPU.
    expect(engine.starts.map((s) => s.compute)).toEqual(["npu_reads"]);
  });

  it("says so when the failed NPU test ends the load", async () => {
    engine.npuLog = [];
    engine.loadError = "HTP0 is not kept as the prefill device: results differ";
    expect(classifyAttemptFailure(await caught(load())).kind).toBe("compute-unavailable");
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it("CPU only, once chosen, starts without the NPU and asks nothing", async () => {
    saved = "cpu_only";
    engine.npuLog = [];
    engine.turn = (turn) => { turn.text("Hi"); turn.finish({ summary: { prefill_dev_tokens: 0 } }); };
    await load();
    expect(engine.starts[0].compute).toBe("cpu_only");
    const { run } = await backend.generate(hello, options);
    expect(run?.computeLabel).toBe("CPU");
    expect(ask).not.toHaveBeenCalled();
  });

  it("a saved NPU choice on a phone without that chip is refused, not changed", async () => {
    saved = "npu_reads";
    engine.probeResult = { ...engine.probeResult, soc: "SM8650" };
    expect((await caught(load())).message).toContain("SM8650");
    expect(engine.starts).toHaveLength(0);
  });

  it("without a choice, a phone without that chip is asked, and nothing starts", async () => {
    engine.probeResult = { ...engine.probeResult, soc: "SM8650" };
    expect((await caught(load())).message).toContain("SM8650");
    expect(ask).toHaveBeenCalledWith({ modelId: "m1", modelName: "Expert 26B", loadFailed: true });
    expect(engine.starts).toHaveLength(0);
  });

  it("does not offer CPU only where the engine cannot run at all", async () => {
    engine.probeResult = { ...engine.probeResult, cpuSupported: false };
    await caught(load());
    expect(ask).not.toHaveBeenCalled();
  });

  it("a prompt the CPU read is labelled so, and asked about", async () => {
    await load();
    engine.turn = (turn) => { turn.text("Hi"); turn.finish({ summary: { prefill_dev_tokens: 0, n_prompt: 400 } }); };
    const { run } = await backend.generate(hello, options);
    expect(run?.computeLabel).toMatch(/^CPU/);
    expect(ask).toHaveBeenCalledWith({ modelId: "m1", modelName: "Expert 26B", loadFailed: false });
  });

  it("a prompt too short for the NPU is no reason to ask", async () => {
    await load();
    engine.turn = (turn) => { turn.text("Hi"); turn.finish({ summary: { prefill_dev_tokens: 0, n_prompt: 9 } }); };
    const { run } = await backend.generate(hello, options);
    expect(run?.computeLabel).toMatch(/^CPU/);
    expect(ask).not.toHaveBeenCalled();
  });
});

describe("ordinary models with layers on the NPU", () => {
  beforeEach(() => { shape = { layers: 40, sizeBytes: 6.9e9 }; size = 6.9e9; free = 12e9; });
  const buffers = ["load_tensors:   CPU_Mapped model buffer size =  3900.00 MiB", "load_tensors:        HTP0 model buffer size =  2640.50 MiB"];

  it("shows where the weights are, by the engine's buffers", async () => {
    saved = "npu_layers:16";
    engine.npuLog = buffers;
    await load();
    expect(engine.starts[0]).toMatchObject({ compute: "npu_layers:16", tuning: { fast: false, microBatch: 512 } });
    expect(backend.loadedSession()?.computeUnit).toBe("hybrid");
    expect((await backend.generate(hello, options)).run?.computeLabel).toBe("16 layers on NPU (NPU 2.8 GB, CPU 4.1 GB)");
    expect(ask).not.toHaveBeenCalled();
  });

  it.each([
    [["load_tensors: offloaded 41/41 layers to GPU", buffers[0]]],
    [[]],
  ])("refuses a load whose layers are not shown on the NPU: %j", async (lines) => {
    saved = "npu_only";
    engine.npuLog = lines;
    expect((await caught(load())).message).toContain("no part of the model was put on the NPU");
    expect(engine.running).toBe(false);
    expect(ask).toHaveBeenCalledTimes(1);
  });
});

it("the NPU wait limit applies from the next start, and strikes before LODNARB asks", async () => {
  expect(DEFAULT_NPU_WAIT_SECONDS * 1000).toBeLessThan(STALL_RECOVERY_INTERVAL_MS);
  await load();
  waitSeconds = 0;
  await backend.unload();
  await load();
  expect(engine.starts.map((s) => s.npuWaitSeconds)).toEqual([120, 0]);
});

describe("the engine vanishes under a visible answer", () => {
  const visible = { purpose: "foreground" } as never;
  beforeEach(() => load());

  it("keeps the text, says why, and starts again only for the next message", async () => {
    engine.turn = (turn) => {
      turn.text("Once upon");
      setTimeout(() => {
        engine.npuLog = ["ggml-hex: HTP0 no answer from the NPU for 120 s"];
        turn.die(6);
      }, 10);
    };
    const result = await backend.generate(hello, visible);
    expect(result).toMatchObject({ text: "Once upon", stoppedByUser: false });
    expect(lengthLimitNotice(generationMetadataFromRun(result.run!))).toMatch(/^Cut off · The NPU gave no answer for 120 seconds/);
    expect(backend.loadedModel()).toBeNull();
    expect(engine.starts).toHaveLength(1);
    engine.npuLog = [];
    engine.turn = (turn) => { turn.text("Again"); turn.finish(); };
    await load();
    expect((await backend.generate(hello, visible)).text).toBe("Again");
    expect(engine.starts).toHaveLength(2);
  });

  it("is an error when there is no text yet", async () => {
    engine.turn = (turn) => { turn.text("", "Hmm"); setTimeout(() => turn.die(9), 10); };
    expect((await caught(backend.generate(hello, visible))).message).toMatch(/Android ended/);
  });
});

describe("model layers on the NPU are compared with the CPU once", () => {
  const onNpu = () => { engine.npuLog = ["load_tensors:         HTP0 model buffer size =  2300.00 MiB"]; };
  const ran = () => engine.starts.map((s) => s.compute);
  beforeEach(() => { saved = "npu_only"; check = null; size = 2.4e9; onNpu(); });

  it("keeps the mode when both agree, and does not ask again", async () => {
    await load();
    expect(ran()).toEqual(["cpu_only", "npu_only"]);
    expect(check).toMatchObject({ verdict: "passed", agreed: 40 });
    await backend.unload();
    await load();
    expect(ran()).toEqual(["cpu_only", "npu_only", "npu_only"]);
  });

  it("refuses a mode the user chose when they differ, and leaves nothing running", async () => {
    engine.nextWord = (prompt, compute) => (compute === "cpu_only" ? prompt.slice(-3) : "?");
    expect((await caught(load())).message).toContain("0 of 40");
    expect(engine.running).toBe(false);
    expect(ask).toHaveBeenCalled();
    engine.starts = [];
    await caught(load());
    expect(ran()).toEqual([]); // known already
  });

  it("where nobody chose, the CPU writes instead", async () => {
    automatic = true;
    engine.nextWord = (_, compute) => compute;
    const start = engine.start.bind(engine);
    engine.start = async (o) => { if (o.compute === "npu_reads") engine.npuLog = ["prefill-device HTP0 confirmation: 64 tokens, same result as the CPU"]; return start(o); };
    await load();
    expect(ran()).toEqual(["cpu_only", "npu_only", "npu_reads"]);
    expect(backend.loadedCompute()).toBe("npu_reads");
    expect(ask).not.toHaveBeenCalled();
  });

  it("traces each engine start and whole load without texts or paths, keeps one continuous loading phase, and labels npu_only accurately", async () => {
    mockEmitted.length = 0;
    const phases: { phase: string; loadSeconds?: number; detail?: string }[] = [];
    const unsub = subscribeBigMoeActivity(() => phases.push(bigMoeActivity()));
    engine.npuLog = [
      "load_tensors:         HTP0 model buffer size =  2289.00 MiB",
      "load_tensors:   CPU_Mapped model buffer size =   286.00 MiB",
    ];
    await load();
    unsub();

    // Comparison emits 2 engine starts + 1 whole-load summary.
    const starts = mockEmitted.filter((e) => e.event === "bigmoe_engine_start");
    const loads = mockEmitted.filter((e) => e.event === "bigmoe_load");
    expect(starts.map((e) => [e.fields?.purpose, e.fields?.modeUsed, e.outcome])).toEqual([
      ["comparison", "cpu_only", "ok"],
      ["comparison", "npu_only", "ok"],
    ]);
    expect(loads).toHaveLength(1);
    expect(loads[0].fields).toMatchObject({ modelId: "m1", wantedMode: "npu_only", modeUsed: "npu_only", attempts: 2, resultCode: "ok" });
    // No paths or prompt texts leak into event fields.
    expect(JSON.stringify(mockEmitted)).not.toContain("expert%20one.gguf");
    expect(JSON.stringify(mockEmitted)).not.toContain("file://");

    // Continuous loading display: includes comparison line and never restarts at "starting" mid-load.
    expect(phases.some((p) => p.detail?.includes("Checking the NPU against the CPU"))).toBe(true);
    const afterFirstLoading = phases.slice(Math.max(0, phases.findIndex((p) => p.phase === "loading")));
    expect(afterFirstLoading.some((p) => p.phase === "starting")).toBe(false);

    // Second load after check passed: 1 start ("normal"), and run record labels npu_only as "NPU".
    const answer = await backend.generate(hello, options);
    expect(answer.run?.computeMode).toBe("npu_only");
    expect(answer.run?.computeLabel).toBe("NPU only (NPU 2.4 GB, CPU 0.3 GB)");
    expect(generationMetadataFromRun(answer.run!)).toMatchObject({ computeMode: "npu_only" });

    mockEmitted.length = 0;
    engine.starts = [];
    await backend.unload();
    await load();
    expect(ran()).toEqual(["npu_only"]);
    expect(mockEmitted.filter((e) => e.event === "bigmoe_engine_start").map((e) => e.fields?.purpose)).toEqual(["normal"]);
  });

  it("returns to idle without stale comparison detail after unload or engine end, and keeps steady loading text during comparison", async () => {
    const phases: { phase: string; loadSeconds?: number; detail?: string }[] = [];
    const unsub = subscribeBigMoeActivity(() => phases.push(bigMoeActivity()));
    await load();
    // During the 80 nextWord comparison calls, activity must never flash ready between words.
    const firstCompare = phases.findIndex((p) => p.detail?.includes("Checking the NPU"));
    expect(firstCompare).toBeGreaterThanOrEqual(0);
    const duringCompare = phases.slice(firstCompare, phases.length - 1);
    expect(duringCompare.some((p) => p.phase === "ready")).toBe(false);

    // After unload, activity must be idle with NO stale detail (never turned back into loading).
    await backend.unload();
    expect(bigMoeActivity()).toMatchObject({ phase: "idle" });
    expect(bigMoeActivity().detail).toBeUndefined();
    unsub();
  });

  it("uses plain human words, never raw error codes, in fallback phase detail", async () => {
    automatic = true;
    const phases: { phase: string; detail?: string }[] = [];
    const unsub = subscribeBigMoeActivity(() => phases.push(bigMoeActivity()));
    engine.nextWord = (_, compute) => compute;
    const start = engine.start.bind(engine);
    engine.start = async (o) => {
      if (o.compute === "npu_reads") engine.npuLog = ["prefill-device HTP0 confirmation: 64 tokens, same result as the CPU"];
      return start(o);
    };
    await load();
    unsub();
    const fallbackDetail = phases.find((p) => p.detail?.includes("Falling back"))?.detail;
    expect(fallbackDetail).toBeDefined();
    expect(fallbackDetail).not.toMatch(/npu-unavailable|engine-ended|load-failed/);
  });
});

describe("generate", () => {
  beforeEach(() => load());

  it("streams, and records the engine's own figures", async () => {
    engine.turn = (turn) => { turn.text("One "); turn.text("twö"); turn.finish(); };
    const tokens: string[] = [];
    const result = await backend.generate(hello, { purpose: "chat", temperature: 0.7, topP: 0.8, topK: 20, minP: 0.1, seed: 7, penaltyLastN: 90, maxTokens: 100, enableThinking: false } as never, (x) => tokens.push(x));
    expect(tokens.join("")).toBe("One twö");
    expect(result).toMatchObject({ text: "One twö", tokensPredicted: 5, tokensPerSecond: 7.5, stoppedByUser: false });
    expect(result.run).toMatchObject({
      backend: "bigmoe", computeLabel: "NPU read, CPU wrote", promptTokens: 120, cachedPromptTokens: 20,
      ttftMs: 1500, prefillTokensPerSecond: 100, reusedSession: false, stopReason: "stop",
    });
    expect(engine.bodies[0]).toMatchObject({ stream: true, temperature: 0.7, top_p: 0.8, top_k: 20, min_p: 0.1, seed: 7, repeat_last_n: 90, chat_template_kwargs: { enable_thinking: false } });
    expect((await backend.generate(hello, options)).run?.reusedSession).toBe(true);
  });

  it("ends the thinking in time: half of the limit at first, on top of the answer once the model was seen thinking", async () => {
    const limited = { purpose: "chat", maxTokens: 1000, thinkingLimit: 600, outputLimit: resolveOutputLimit(1000, 4096) } as never;
    engine.turn = (turn) => { turn.text("", "Hm."); turn.text("42"); turn.finish(); };
    const first = await backend.generate(hello, limited);
    expect(engine.bodies[0]).toMatchObject({ max_tokens: 1000, reasoning_budget_tokens: 500 });
    expect(first.run?.outputLimit).toMatchObject({ thinking: 500 });
    await backend.generate(hello, limited);
    expect(engine.bodies[1]).toMatchObject({ max_tokens: 1600, reasoning_budget_tokens: 600 });
    await backend.generate(hello, { purpose: "chat", maxTokens: 1000, enableThinking: false, outputLimit: resolveOutputLimit(1000, 4096) } as never);
    expect(engine.bodies[2].max_tokens).toBe(1000);
    expect(engine.bodies[2]).not.toHaveProperty("reasoning_budget_tokens");
  });

  it("no limit means none: the whole room, and nothing told to the engine", async () => {
    await backend.generate(hello, { purpose: "chat", maxTokens: 1000, enableThinking: true, thinkingLimit: null, outputLimit: resolveOutputLimit(1000, 4096) } as never);
    expect(engine.bodies[0].max_tokens).toBeGreaterThan(2000);
    expect(engine.bodies[0]).not.toHaveProperty("reasoning_budget_tokens");
  });

  describe("thinking that reaches its limit", () => {
    const CLOSED = "The limit for thinking is reached. I write the final answer now, without further checks.";
    const limited = { purpose: "chat", maxTokens: 400, temperature: 0.6, thinkingLimit: 100, outputLimit: resolveOutputLimit(400, 2048) } as never;
    /** Words until the client cancels, with a full stop after every `sentence` words. */
    const think = (sentence: number) => async (turn: Turn) => {
      let over = false;
      void turn.cancelled.then(() => { over = true; });
      for (let i = 1; !over && i < 400; i++) {
        turn.text("", `${i > 1 ? " " : ""}word${i}${i % sentence === 0 ? "." : ""}`);
        await new Promise((r) => setTimeout(r, 1));
      }
      turn.finish({ reason: "cancelled", usage: { prompt_tokens: 120, completion_tokens: 0 } });
    };
    beforeEach(() => { engine.template = "<|im_start|>user\nHello there<|im_end|>\n<|im_start|>assistant\n<think>\n"; });

    it("ends after the next sentence with a closing one, and the answer goes on from there", async () => {
      engine.turn = think(30);
      const tokens: string[] = [];
      const result = await backend.generate(hello, limited, (x) => tokens.push(x));
      expect(engine.bodies).toHaveLength(1);
      expect(engine.bodies[0].reasoning_budget_tokens).toBe(164);
      const { prompt, max_tokens, temperature } = engine.prompts[0] as { prompt: string; max_tokens: number; temperature: number };
      expect(prompt.startsWith(`${engine.template}word1 word2`)).toBe(true);
      expect(prompt.endsWith(`word119 word120.\n\n${CLOSED}\n</think>\n\n`)).toBe(true);
      expect({ max_tokens, temperature }).toEqual({ max_tokens: 400 - 121, temperature: 0.6 });
      expect(result.text.endsWith(`word120.\n\n${CLOSED}</think>\nThe answer.`)).toBe(true);
      // What was shown while it was written is what is kept.
      expect(tokens.join("")).toBe(result.text);
      expect(result).toMatchObject({ stoppedByUser: false, tokensPredicted: 124, tokensPerSecond: 4 });
      expect(result.run).toMatchObject({ stopReason: "stop", promptTokens: 120, outputLimit: { thinking: 100, thought: { asked: 100, tokens: 121, end: "limit" } } });
    });

    it("a sentence that does not end is cut between two words", async () => {
      engine.turn = think(1000);
      await backend.generate(hello, limited);
      expect(engine.prompts[0].prompt).toContain(`word147\n\n${CLOSED}`);
    });

    it("a stop by the user stays a stop", async () => {
      engine.turn = async (turn) => {
        turn.text("", "Hm");
        setTimeout(() => backend.stop(), 5);
        await turn.cancelled;
        turn.finish({ reason: "cancelled" });
      };
      expect(await backend.generate(hello, limited)).toMatchObject({ stoppedByUser: true });
      expect(engine.prompts).toHaveLength(0);
    });

    it("thinking that ends in time is left alone", async () => {
      engine.turn = (turn) => { turn.text("", "Hm."); turn.text("42"); turn.finish(); };
      const result = await backend.generate(hello, limited);
      expect(result.text).toBe("<think>Hm.</think>\n42");
      expect(result.run?.outputLimit?.thought).toEqual({ asked: 100, tokens: 1, end: "model" });
      expect(engine.prompts).toHaveLength(0);
    });

    it("a template it does not know is left to the engine's own limit", async () => {
      engine.template = "<start_of_turn>model\n";
      engine.turn = (turn) => { for (let i = 0; i < 100; i++) turn.text("", "a. "); turn.text("42"); turn.finish(); };
      const result = await backend.generate(hello, limited);
      expect(engine.bodies[0].reasoning_budget_tokens).toBe(100);
      expect(result.run?.outputLimit?.thought?.end).toBe("engine");
      expect(engine.prompts).toHaveLength(0);
    });

    it("a long prompt is read by a request of its own first, and its figures are kept", async () => {
      engine.countTokens = () => 1500;
      const big = { ...(limited as object), outputLimit: resolveOutputLimit(400, 2048) } as never;
      engine.turn = async (turn) => {
        if (turn.body.max_tokens !== 1) return think(30)(turn);
        turn.text("", "word1");
        turn.finish({ reason: "length", summary: { n_prompt: 1400, prefill_dev_tokens: 1400 }, usage: { prompt_tokens: 1500, completion_tokens: 1 } });
      };
      const { run } = await backend.generate(hello, big);
      expect(engine.bodies.map((b) => b.max_tokens)).toEqual([1, 400]);
      expect(run).toMatchObject({ promptTokens: 1500, computeLabel: "NPU read, CPU wrote" });
    });

    it("a second end mark in the answer: what stands before it was thinking", async () => {
      engine.turn = think(30);
      engine.rest = "Wait, line 3.\n</think>\n\nThe song.";
      expect((await backend.generate(hello, limited)).text).toMatch(/Wait, line 3\.<\/think>\nThe song\.$/);
    });
  });

  it("uses the maker's sampling where it is known, never over a value of the user", async () => {
    const asked = { purpose: "chat", temperature: 0.3, topK: 7, penaltyRepeat: 1.1, makerSampling: { except: ["topK"] } } as never;
    await backend.generate(hello, asked);
    expect(engine.bodies[0]).toMatchObject({ temperature: 0.3, top_k: 7 });
    engine.architecture = "qwen35moe";
    await backend.unload();
    await load();
    await backend.generate(hello, asked);
    expect(engine.bodies[1]).toMatchObject({ temperature: 1, top_p: 0.95, top_k: 7, repeat_penalty: 1 });
  });

  it("starts with the context that fits, and is another session only when the choice changed", async () => {
    await backend.unload();
    const other = make({ contextSize: async () => 16_384 });
    await load(other);
    expect(engine.starts.at(-1)).toMatchObject({ contextSize: 16_384, tuning: { cacheMib: 2500 } });
    await other.unload();
    const larger = make({ contextSize: async () => 16_384, contextExtra: async () => 3 * 1024 ** 3 });
    await load(larger);
    expect(engine.starts.at(-1)).toMatchObject({ tuning: { cacheMib: 6675 - 3072 - 1536 } });
    await larger.unload();
    await load(other);
    // The engine module loads again when this changes.
    const before = other.loadFingerprint(model);
    noteContextChoice(model.id!, 8192);
    expect(other.loadFingerprint(model)).not.toBe(before);
    noteContextChoice(model.id!, null);
    expect(other.loadFingerprint(model)).toBe(before);
    await other.unload();
  });

  it("puts reasoning into a think block, in the stream and in the result", async () => {
    engine.turn = (turn) => { turn.text("", "Let me "); turn.text("", "see."); turn.text("42"); turn.finish(); };
    const tokens: string[] = [];
    const { text } = await backend.generate(hello, options, (x) => tokens.push(x));
    expect(text).toBe("<think>Let me see.</think>\n42");
    expect(tokens.join("")).toBe(text);
  });

  it("the final text is right after the engine took text back", async () => {
    engine.turn = (turn) => {
      turn.text("Hello wrold");
      turn.send({ choices: [{ index: 0, delta: { content: "Hello world" }, finish_reason: null }], bmoe: { reset: true } });
      turn.text("!");
      turn.finish();
    };
    expect((await backend.generate(hello, options)).text).toBe("Hello world!");
  });

  it("cancel keeps the text so far and the engine stays usable", async () => {
    engine.turn = async (turn) => {
      turn.text("Once upon");
      await turn.cancelled;
      turn.finish({ reason: "cancelled" });
    };
    const result = await backend.generate(hello, options, () => backend.stop());
    expect(result).toMatchObject({ text: "Once upon", stoppedByUser: true });
    expect(engine.requests).toContain("POST /api/cancel");
    engine.turn = (turn) => { turn.text("Again"); turn.finish(); };
    expect((await backend.generate(hello, options)).text).toBe("Again");
    expect(engine.starts).toHaveLength(1);
  });

  it("a crash in the middle of an answer is an error, and the next load starts a new engine", async () => {
    engine.turn = (turn) => { turn.text("Once upon"); setTimeout(() => turn.die(9), 10); };
    const seen: string[] = [];
    const err = await caught(backend.generate(hello, options, (x) => seen.push(x)));
    expect(seen.join("")).toBe("Once upon");
    expect(err.message).toMatch(/Android ended the NPU engine/);
    expect(backend.loadedModel()).toBeNull();
    expect(backend.getDiagnostics().details.lastExit).toContain("signal 9");
    engine.turn = (turn) => { turn.text("Back"); turn.finish(); };
    await load();
    expect((await backend.generate(hello, options)).text).toBe("Back");
  });

  it("an error inside the stream is not a finished answer, and the model stays loaded", async () => {
    engine.turn = (turn) => {
      turn.text("Half");
      turn.send({ error: { message: "decode failed", code: "failed" } });
    };
    expect((await caught(backend.generate(hello, options))).message).toContain("decode failed");
    expect(backend.loadedModel()).not.toBeNull();
  });

  it("a long prompt loses its oldest turns, and never the system prompt or the last message", async () => {
    const words = (n: number) => Array(n).fill("word").join(" ");
    const messages = [
      { role: "system" as const, content: "Be kind" },
      ...Array.from({ length: 20 }, (_, i) => ({
        role: (i % 2 ? "assistant" : "user") as "assistant" | "user", content: `${i} ${words(150)}`,
      })),
      { role: "user" as const, content: "And now?" },
    ];
    const { run } = await backend.generate(messages, options);
    const sent = engine.bodies[0].messages;
    expect(sent.length).toBeLessThan(messages.length);
    expect(sent[0]).toEqual(messages[0]);
    expect(sent[1].role).toBe("user");
    expect(sent.at(-1)).toEqual(messages.at(-1));
    expect(engine.countTokens(sent)).toBeLessThan(2048);
    expect(run?.historyTrimmed).toBe(true);
  });

  it("a single message that is too long gets a clear answer", async () => {
    engine.turn = (turn) => turn.send({ error: { message: "too long", code: "context_full" } });
    expect((await caught(backend.generate(hello, options))).message).toMatch(/too long for this model's context/);
  });

  it("in the background: the processor is kept awake for the answer and released after it, also on failure", async () => {
    await backend.generate(hello, options);
    engine.turn = (turn) => turn.send({ error: { message: "x", code: "failed" } });
    await caught(backend.generate(hello, options));
    expect(engine.busy).toEqual([true, false, true, false]);
  });

  it("in the background: an engine that Android ended while idle is loaded again with the same choice", async () => {
    engine.die(9);
    expect((await backend.generate(hello, options)).text).toBe("Hello");
    expect(engine.starts).toHaveLength(2);
    expect(engine.starts[1]).toEqual(engine.starts[0]);
    expect(engine.maxAlive).toBe(1);
  });
});

describe("unload", () => {
  it("proves the release with the ended process", async () => {
    await load();
    const receipt = await backend.unload();
    expect(receipt.released).toBe(true);
    expect(backend.loadedModel()).toBeNull();
    expect(engine.running).toBe(false);
  });

  it("an engine that does not go stays accounted for", async () => {
    await load();
    jest.spyOn(engine, "stop").mockResolvedValueOnce({ wasRunning: true, gone: false, forced: true, tookMs: 9 });
    expect((await backend.unload()).released).toBe(false);
    expect(backend.loadedModel()).not.toBeNull();
  });
});

it("claims only rows registered for it", () => {
  expect(backend.supports(model)).toBe(true);
  expect(backend.supports({ ...model, backend: "llama_cpp" })).toBe(false);
  expect(make({ native: () => null }).supports(model)).toBe(false);
});
