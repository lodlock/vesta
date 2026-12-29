// Direct tests of BigMoeBackend.suspendForMusic and BigMoeBackend.restoreFromMusic
// covering all four v4->suspend-sine changes and brief 044 §A rules.

import { BigMoeBackend, type BigMoeBackendPorts } from "../../llm/backends/bigmoe-backend";
import type { BigMoeNative, BigMoeStartOptions } from "../../native/bigmoe";
import type { HttpFetch, HttpResponseLike } from "../../openai-chat/client";
import type { BackendModelRef } from "../../llm/backends/types";

const MODEL: BackendModelRef = {
  id: "bm-1",
  filePath: "file:///models/qwen.gguf",
  artifact: "gguf",
  backend: "bigmoe",
  contextSize: 4096,
  displayName: "Qwen Test",
};

const SERVER_SHA = "722e3df4a242e94d568c12b4986495ac2cdfbf1f3bb89ee1e89dc9a7b12bb29b";
const DSP_SHA = "0bcea1e64c871eea1bd4fd82d121ea702cae78db703e1ecfb85caaeba92e4bf2";
const MODEL_SHA = "a".repeat(64);

function jsonRes(status: number, body: unknown): HttpResponseLike {
  const text = JSON.stringify(body);
  return {
    status,
    headers: { get: () => "application/json" },
    body: null,
    text: async () => text,
  };
}

function sseRes(chunks: unknown[]): HttpResponseLike {
  const encoder = new TextEncoder();
  const payload = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
  let sent = false;
  return {
    status: 200,
    headers: { get: () => "text/event-stream" },
    body: {
      getReader: () => ({
        read: async () => {
          if (sent) return { done: true };
          sent = true;
          return { done: false, value: encoder.encode(payload) };
        },
        cancel: async () => {},
      }),
    },
    text: async () => payload,
  };
}

interface MockState {
  starts: BigMoeStartOptions[];
  stops: number;
  running: boolean;
  npuLog: string[];
  capsResponse: unknown;
  suspendHandler: (body: Record<string, unknown>) => HttpResponseLike;
  resumeHandler: (body: Record<string, unknown>) => HttpResponseLike;
  suspendCalls: Record<string, unknown>[];
  resumeCalls: Record<string, unknown>[];
  finishReason: string;
}

function makeHarness(overrides: Partial<MockState> = {}) {
  const state: MockState = {
    starts: [],
    stops: 0,
    running: false,
    npuLog: ["prefill-device HTP0 confirmation: ok"],
    capsResponse: { loaded: true, capabilities: ["token_replay", "bckp_v1_file"], cached_tokens: 120, state_dirty: false },
    suspendCalls: [],
    resumeCalls: [],
    finishReason: "stop",
    suspendHandler: () => jsonRes(200, { ok: true, n_tokens: 120 }),
    resumeHandler: () => jsonRes(200, { ok: true, n_tokens: 120, file_removed: true }),
    ...overrides,
  };

  const native: BigMoeNative = {
    probe: async () => ({ engineFile: true, npuFile: true, cpuSupported: true, supportsSuspend: true, soc: "SM8850", coreKhz: [3000000] }),
    start: async (opts) => {
      state.starts.push(opts);
      state.running = true;
      return { port: 9123, key: "secret-key", startMs: 10 };
    },
    measureWindow: async () => ({ code: 0, record: null }),
    stop: async () => {
      state.stops += 1;
      state.running = false;
      return { wasRunning: true, gone: true, forced: false, tookMs: 5 };
    },
    status: async () => ({ running: state.running, exit: null, log: [], npuLog: state.npuLog }),
    markLoaded: async () => {},
    setBusy: async () => {},
    delay: async () => {},
    serverIdentity: async () => ({ serverSha256: SERVER_SHA, dspLibSha256: DSP_SHA }),
    hashFile: async () => MODEL_SHA,
  };

  const fetch: HttpFetch = async (url, init) => {
    const body = init.body ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    if (url.endsWith("/api/npu-memory")) return jsonRes(200, { total_bytes: 16e9, budget_bytes: 12e9, available_bytes: 10e9 });
    if (url.endsWith("/api/session/load")) return jsonRes(200, { ok: true });
    if (url.endsWith("/api/info")) return jsonRes(200, { state: "ready", model: { n_ctx: 4096, arch: "qwen3" } });
    if (url.endsWith("/v1/chat/completions/input_tokens")) return jsonRes(200, { input_tokens: 100 });
    if (url.endsWith("/v1/chat/completions")) {
      return sseRes([
        { choices: [{ delta: { content: "Hi" } }] },
        { choices: [{ delta: {}, finish_reason: state.finishReason }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } },
      ]);
    }
    if (url.endsWith("/api/session/capabilities")) return jsonRes(200, state.capsResponse);
    if (url.endsWith("/api/session/suspend")) {
      state.suspendCalls.push(body);
      return state.suspendHandler(body);
    }
    if (url.endsWith("/api/session/resume")) {
      state.resumeCalls.push(body);
      return state.resumeHandler(body);
    }
    return jsonRes(404, { error: "not found" });
  };

  const ports: BigMoeBackendPorts = {
    native: () => native,
    fetch,
    savedCompute: async () => ({ compute: "npu_reads", automatic: false }),
    npuCheck: { load: async () => null, save: async () => {} },
    savedShape: async () => null,
    npuWaitSeconds: async () => 120,
    keepApps: async () => false,
    offers: () => [{ compute: "npu_reads", label: "NPU", reason: null }],
    ask: () => {},
    releaseOthers: async () => {},
    freeBytes: async () => 10e9,
    modelBytes: async () => 2e9,
    totalBytes: async () => 16e9,
    chatBytes: async () => 1e8,
    marked: async (_m, _c, fn) => fn(),
    askOther: () => {},
    worked: { start: async () => {}, speed: async () => {}, weights: async () => {} },
    sayLittle: () => {},
    sayCareful: () => {},
    prepareContext: async () => {},
    contextSize: async () => 4096,
    contextExtra: async () => 0,
  };

  return { backend: new BigMoeBackend(ports), state };
}

describe("BigMoeBackend suspend/restore (brief 044 §A)", () => {
  it("suspends with expect_tokens and server hash as llama_commit, ends process, restores with --state-keep and keep=false", async () => {
    const { backend, state } = makeHarness();
    await backend.load(MODEL);
    await backend.generate([{ role: "user", content: "Hello" }], { purpose: "foreground" });

    const out = await backend.suspendForMusic("music-job1.bckp");
    expect(out.mode).toBe("suspended");
    expect(state.suspendCalls[0]).toMatchObject({
      name: "music-job1.bckp",
      model_sha256: MODEL_SHA,
      dsp_lib_sha256: DSP_SHA,
      llama_commit: SERVER_SHA,
      expect_tokens: 120,
      max_ctx_checkpoints: 2,
      unload: true,
    });
    expect(state.stops).toBe(1);
    expect(state.running).toBe(false);

    if (out.mode !== "suspended") throw new Error("unreachable");
    const restored = await backend.restoreFromMusic(out.saved);
    expect(restored).toEqual({ ok: true, restored: true, nTokens: 120 });
    expect(state.starts[1].stateKeep).toBe("music-job1.bckp");
    expect(state.resumeCalls[0]).toMatchObject({
      name: "music-job1.bckp",
      llama_commit: SERVER_SHA,
      keep: false,
    });
  });

  it("handles capabilities returning only { busy: true } without unloading", async () => {
    const { backend, state } = makeHarness({ capsResponse: { busy: true } });
    await backend.load(MODEL);
    await backend.generate([{ role: "user", content: "Hello" }], { purpose: "foreground" });

    const out = await backend.suspendForMusic("music-busy.bckp");
    expect(out.mode).toBe("busy");
    expect(state.suspendCalls).toHaveLength(0);
    expect(state.stops).toBe(0);
  });

  it("does not suspend a stopped answer; unloads instead", async () => {
    const { backend, state } = makeHarness({ finishReason: "cancelled" });
    await backend.load(MODEL);
    await backend.generate([{ role: "user", content: "Hello" }], { purpose: "foreground" });

    const out = await backend.suspendForMusic("music-stop.bckp");
    expect(out).toEqual({ mode: "unloaded", reason: "stopped_answer" });
    expect(state.suspendCalls).toHaveLength(0);
    expect(state.stops).toBe(1);
  });

  it("unloads on 409 other_chat at suspend", async () => {
    const { backend, state } = makeHarness({
      suspendHandler: () => jsonRes(409, { ok: false, other_chat: true, error: "token mismatch" }),
    });
    await backend.load(MODEL);
    await backend.generate([{ role: "user", content: "Hello" }], { purpose: "foreground" });

    const out = await backend.suspendForMusic("music-other.bckp");
    expect(out).toEqual({ mode: "unloaded", reason: "other_chat" });
    expect(state.stops).toBe(1);
  });

  it("keeps file without calling resume when NPU is refused on restore", async () => {
    const { backend, state } = makeHarness();
    await backend.load(MODEL);
    await backend.generate([{ role: "user", content: "Hello" }], { purpose: "foreground" });
    const out = await backend.suspendForMusic("music-noroom.bckp");
    if (out.mode !== "suspended") throw new Error("expected suspended");

    state.npuLog = ["prefill stays on the CPU"];
    const restored = await backend.restoreFromMusic(out.saved);
    expect(restored.ok).toBe(false);
    if (!restored.ok) {
      expect(restored.kind).toBe("no_room");
      expect(restored.fileKept).toBe(true);
    }
    expect(state.resumeCalls).toHaveLength(0);
  });

  it("unloads cleanly for re-read when resume returns 409 refused", async () => {
    const { backend, state } = makeHarness({
      resumeHandler: () => jsonRes(409, { ok: false, error: "hash mismatch" }),
    });
    await backend.load(MODEL);
    await backend.generate([{ role: "user", content: "Hello" }], { purpose: "foreground" });
    const out = await backend.suspendForMusic("music-refused.bckp");
    if (out.mode !== "suspended") throw new Error("expected suspended");

    const restored = await backend.restoreFromMusic(out.saved);
    expect(restored.ok).toBe(false);
    if (!restored.ok) {
      expect(restored.kind).toBe("restore_refused");
      expect(restored.fileKept).toBe(false);
    }
    expect(backend.hasLoadedSession()).toBe(false);
  });

  it("B.1: refuses restore when server hash, library hash, or model file changed in between", async () => {
    const serverChanged = makeHarness();
    let curServer = SERVER_SHA;
    let curDsp = DSP_SHA;
    let curModel = MODEL_SHA;
    const dynNative: BigMoeNative = {
      probe: async () => ({ engineFile: true, npuFile: true, cpuSupported: true, supportsSuspend: true, soc: "SM8850", coreKhz: [3000000] }),
      start: async (opts) => {
        serverChanged.state.starts.push(opts);
        serverChanged.state.running = true;
        return { port: 9123, key: "secret-key", startMs: 10 };
      },
      measureWindow: async () => ({ code: 0, record: null }),
      stop: async () => {
        serverChanged.state.stops += 1;
        serverChanged.state.running = false;
        return { wasRunning: true, gone: true, forced: false, tookMs: 5 };
      },
      status: async () => ({ running: serverChanged.state.running, exit: null, log: [], npuLog: serverChanged.state.npuLog }),
      markLoaded: async () => {},
      setBusy: async () => {},
      delay: async () => {},
      serverIdentity: async () => ({ serverSha256: curServer, dspLibSha256: curDsp }),
      hashFile: async () => curModel,
      statFiles: async (paths) => paths.map((p) => ({ path: p, sizeBytes: 1024, mtimeMs: curModel === MODEL_SHA ? 100 : 200 })),
    };
    const backend = new BigMoeBackend({
      native: () => dynNative,
      fetch: async (url, init) => {
        const body = init.body ? (JSON.parse(init.body) as Record<string, unknown>) : {};
        if (url.endsWith("/api/npu-memory")) return jsonRes(200, { total_bytes: 16e9, budget_bytes: 12e9, available_bytes: 10e9 });
        if (url.endsWith("/api/session/load")) return jsonRes(200, { ok: true });
        if (url.endsWith("/api/info")) return jsonRes(200, { state: "ready", model: { n_ctx: 4096, arch: "qwen3" } });
        if (url.endsWith("/v1/chat/completions/input_tokens")) return jsonRes(200, { input_tokens: 100 });
        if (url.endsWith("/v1/chat/completions")) {
          return sseRes([
            { choices: [{ delta: { content: "Hi" } }] },
            { choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } },
          ]);
        }
        if (url.endsWith("/api/session/capabilities")) return jsonRes(200, serverChanged.state.capsResponse);
        if (url.endsWith("/api/session/suspend")) {
          serverChanged.state.suspendCalls.push(body);
          return jsonRes(200, { ok: true, n_tokens: 120 });
        }
        if (url.endsWith("/api/session/resume")) {
          serverChanged.state.resumeCalls.push(body);
          return jsonRes(200, { ok: true, n_tokens: 120, file_removed: true });
        }
        return jsonRes(404, { error: "not found" });
      },
      savedCompute: async () => ({ compute: "npu_reads", automatic: false }),
      npuCheck: { load: async () => null, save: async () => {} },
      savedShape: async () => null,
      npuWaitSeconds: async () => 120,
      keepApps: async () => false,
      offers: () => [{ compute: "npu_reads", label: "NPU", reason: null }],
      ask: () => {},
      releaseOthers: async () => {},
      freeBytes: async () => 10e9,
      modelBytes: async () => 2e9,
      totalBytes: async () => 16e9,
      chatBytes: async () => 1e8,
      marked: async (_m, _c, fn) => fn(),
      askOther: () => {},
      worked: { start: async () => {}, speed: async () => {}, weights: async () => {} },
      sayLittle: () => {},
      sayCareful: () => {},
      prepareContext: async () => {},
      contextSize: async () => 4096,
      contextExtra: async () => 0,
    });

    await backend.load(MODEL);
    await backend.generate([{ role: "user", content: "Hello" }], { purpose: "foreground" });
    const out = await backend.suspendForMusic("music-changed.bckp");
    if (out.mode !== "suspended") throw new Error("expected suspended");

    // 1. New server hash
    curServer = "1".repeat(64);
    let res = await backend.restoreFromMusic(out.saved);
    expect(res).toEqual({ ok: false, kind: "restore_refused", fileKept: false, reason: "server_hash_changed" });
    expect(serverChanged.state.resumeCalls).toHaveLength(0);

    // 2. New library hash
    curServer = SERVER_SHA;
    curDsp = "2".repeat(64);
    res = await backend.restoreFromMusic(out.saved);
    expect(res).toEqual({ ok: false, kind: "restore_refused", fileKept: false, reason: "library_hash_changed" });
    expect(serverChanged.state.resumeCalls).toHaveLength(0);

    // 3. Changed model file
    curDsp = DSP_SHA;
    curModel = "3".repeat(64);
    res = await backend.restoreFromMusic(out.saved);
    expect(res).toEqual({ ok: false, kind: "restore_refused", fileKept: false, reason: "model_hash_changed" });
    expect(serverChanged.state.resumeCalls).toHaveLength(0);
    expect(serverChanged.state.starts).toHaveLength(1);
  });

  it("B.2: restoreFromMusic protects start() with ports.marked just like load()", async () => {
    const markedCalls: string[] = [];
    const { state } = makeHarness();
    const backend = new BigMoeBackend({
      native: () => ({
        probe: async () => ({ engineFile: true, npuFile: true, cpuSupported: true, supportsSuspend: true, soc: "SM8850", coreKhz: [3000000] }),
        start: async (opts) => {
          state.starts.push(opts);
          state.running = true;
          return { port: 9123, key: "secret-key", startMs: 10 };
        },
        measureWindow: async () => ({ code: 0, record: null }),
        stop: async () => {
          state.stops += 1;
          state.running = false;
          return { wasRunning: true, gone: true, forced: false, tookMs: 5 };
        },
        status: async () => ({ running: state.running, exit: null, log: [], npuLog: state.npuLog }),
        markLoaded: async () => {},
        setBusy: async () => {},
        delay: async () => {},
        serverIdentity: async () => ({ serverSha256: SERVER_SHA, dspLibSha256: DSP_SHA }),
        hashFile: async () => MODEL_SHA,
      }),
      fetch: async (url, init) => {
        const body = init.body ? (JSON.parse(init.body) as Record<string, unknown>) : {};
        if (url.endsWith("/api/npu-memory")) return jsonRes(200, { total_bytes: 16e9, budget_bytes: 12e9, available_bytes: 10e9 });
        if (url.endsWith("/api/session/load")) return jsonRes(200, { ok: true });
        if (url.endsWith("/api/info")) return jsonRes(200, { state: "ready", model: { n_ctx: 4096, arch: "qwen3" } });
        if (url.endsWith("/v1/chat/completions/input_tokens")) return jsonRes(200, { input_tokens: 100 });
        if (url.endsWith("/v1/chat/completions")) {
          return sseRes([
            { choices: [{ delta: { content: "Hi" } }] },
            { choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } },
          ]);
        }
        if (url.endsWith("/api/session/capabilities")) return jsonRes(200, state.capsResponse);
        if (url.endsWith("/api/session/suspend")) {
          state.suspendCalls.push(body);
          return jsonRes(200, { ok: true, n_tokens: 120 });
        }
        if (url.endsWith("/api/session/resume")) {
          state.resumeCalls.push(body);
          return jsonRes(200, { ok: true, n_tokens: 120, file_removed: true });
        }
        return jsonRes(404, { error: "not found" });
      },
      savedCompute: async () => ({ compute: "npu_reads", automatic: false }),
      npuCheck: { load: async () => null, save: async () => {} },
      savedShape: async () => null,
      npuWaitSeconds: async () => 120,
      keepApps: async () => false,
      offers: () => [{ compute: "npu_reads", label: "NPU", reason: null }],
      ask: () => {},
      releaseOthers: async () => {},
      freeBytes: async () => 10e9,
      modelBytes: async () => 2e9,
      totalBytes: async () => 16e9,
      chatBytes: async () => 1e8,
      marked: async (m, c, fn) => {
        markedCalls.push(`enter:${m.id}:${c}`);
        try {
          await fn();
        } finally {
          markedCalls.push(`exit:${m.id}:${c}`);
        }
      },
      askOther: () => {},
      worked: { start: async () => {}, speed: async () => {}, weights: async () => {} },
      sayLittle: () => {},
      sayCareful: () => {},
      prepareContext: async () => {},
      contextSize: async () => 4096,
      contextExtra: async () => 0,
    });

    await backend.load(MODEL);
    await backend.generate([{ role: "user", content: "Hello" }], { purpose: "foreground" });
    const out = await backend.suspendForMusic("music-marked.bckp");
    if (out.mode !== "suspended") throw new Error("expected suspended");

    markedCalls.length = 0;
    const restored = await backend.restoreFromMusic(out.saved);
    expect(restored).toEqual({ ok: true, restored: true, nTokens: 120 });
    expect(markedCalls).toEqual(["enter:bm-1:npu_reads", "exit:bm-1:npu_reads"]);
  });

  it("A.1: unloads immediately without asking server or hashing when engine lacks suspend support", async () => {
    let hashCalled = false;
    let capsCalled = false;
    let stops = 0;
    let running = false;
    const native: BigMoeNative = {
      probe: async () => ({ engineFile: true, npuFile: true, cpuSupported: true, supportsSuspend: false, soc: "SM8850", coreKhz: [3000000] }),
      start: async () => {
        running = true;
        return { port: 9123, key: "secret-key", startMs: 10 };
      },
      measureWindow: async () => ({ code: 0, record: null }),
      stop: async () => {
        stops += 1;
        running = false;
        return { wasRunning: true, gone: true, forced: false, tookMs: 5 };
      },
      status: async () => ({ running, exit: null, log: [], npuLog: ["prefill-device HTP0 confirmation: ok"] }),
      markLoaded: async () => {},
      setBusy: async () => {},
      delay: async () => {},
      hashFile: async () => {
        hashCalled = true;
        return MODEL_SHA;
      },
    };
    const backend = new BigMoeBackend({
      native: () => native,
      fetch: async (url) => {
        if (url.endsWith("/api/npu-memory")) return jsonRes(200, { total_bytes: 16e9, budget_bytes: 12e9, available_bytes: 10e9 });
        if (url.endsWith("/api/session/load")) return jsonRes(200, { ok: true });
        if (url.endsWith("/api/info")) return jsonRes(200, { state: "ready", model: { n_ctx: 4096, arch: "qwen3" } });
        if (url.endsWith("/v1/chat/completions/input_tokens")) return jsonRes(200, { input_tokens: 100 });
        if (url.endsWith("/v1/chat/completions")) {
          return sseRes([
            { choices: [{ delta: { content: "Hi" } }] },
            { choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } },
          ]);
        }
        if (url.endsWith("/api/session/capabilities")) {
          capsCalled = true;
          return jsonRes(200, { loaded: true, capabilities: ["bckp_v1_file"] });
        }
        return jsonRes(404, { error: "not found" });
      },
      savedCompute: async () => ({ compute: "npu_reads", automatic: false }),
      npuCheck: { load: async () => null, save: async () => {} },
      savedShape: async () => null,
      npuWaitSeconds: async () => 120,
      keepApps: async () => false,
      offers: () => [{ compute: "npu_reads", label: "NPU", reason: null }],
      ask: () => {},
      releaseOthers: async () => {},
      freeBytes: async () => 10e9,
      modelBytes: async () => 2e9,
      totalBytes: async () => 16e9,
      chatBytes: async () => 1e8,
      marked: async (_m, _c, fn) => fn(),
      askOther: () => {},
      worked: { start: async () => {}, speed: async () => {}, weights: async () => {} },
      sayLittle: () => {},
      sayCareful: () => {},
      prepareContext: async () => {},
      contextSize: async () => 4096,
      contextExtra: async () => 0,
    });

    await backend.load(MODEL);
    await backend.generate([{ role: "user", content: "Hello" }], { purpose: "foreground" });
    const out = await backend.suspendForMusic("music-nosuspend.bckp");
    expect(out).toEqual({ mode: "unloaded", reason: "suspend_unsupported" });
    expect(stops).toBe(1);
    expect(capsCalled).toBe(false);
    expect(hashCalled).toBe(false);
  });

  it("C2: forwards native single-file hash progress events and unsubscribes afterward", async () => {
    const progressEvents: Array<{ partIndex: number; partCount: number; bytesDone: number; bytesTotal: number }> = [];
    let emitHash!: (ev: { path: string; bytesDone: number; bytesTotal: number }) => void;
    let unsubscribed = false;

    const native: BigMoeNative = {
      probe: async () => ({ engineFile: true, npuFile: true, cpuSupported: true, supportsSuspend: true, soc: "SM8850", coreKhz: [3000000] }),
      start: async () => ({ port: 9123, key: "k", startMs: 10 }),
      measureWindow: async () => ({ code: 0, record: null }),
      stop: async () => ({ wasRunning: true, gone: true, forced: false, tookMs: 5 }),
      status: async () => ({ running: true, exit: null, log: [], npuLog: ["prefill-device HTP0 confirmation: ok"] }),
      markLoaded: async () => {},
      setBusy: async () => {},
      delay: async () => {},
      serverIdentity: async () => ({ serverSha256: SERVER_SHA, dspLibSha256: DSP_SHA }),
      hashFile: async (p) => {
        emitHash({ path: p, bytesDone: 250, bytesTotal: 1000 });
        emitHash({ path: p, bytesDone: 600, bytesTotal: 1000 });
        return MODEL_SHA;
      },
    };
    const backend = new BigMoeBackend({
      native: () => native,
      fetch: async (url) => {
        if (url.endsWith("/api/npu-memory")) return jsonRes(200, { total_bytes: 16e9, budget_bytes: 12e9, available_bytes: 10e9 });
        if (url.endsWith("/api/session/load")) return jsonRes(200, { ok: true });
        if (url.endsWith("/api/info")) return jsonRes(200, { state: "ready", model: { n_ctx: 4096, arch: "qwen3" } });
        if (url.endsWith("/v1/chat/completions/input_tokens")) return jsonRes(200, { input_tokens: 100 });
        if (url.endsWith("/v1/chat/completions")) {
          return sseRes([
            { choices: [{ delta: { content: "Hi" } }] },
            { choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } },
          ]);
        }
        if (url.endsWith("/api/session/capabilities")) {
          return jsonRes(200, { loaded: true, capabilities: ["token_replay", "bckp_v1_file"], cached_tokens: 120, state_dirty: false });
        }
        if (url.endsWith("/api/session/suspend")) {
          return jsonRes(200, { ok: true, n_tokens: 120 });
        }
        return jsonRes(404, { error: "not found" });
      },
      subscribeHashProgress: (listener) => {
        emitHash = listener;
        return () => { unsubscribed = true; };
      },
      savedCompute: async () => ({ compute: "npu_reads", automatic: false }),
      npuCheck: { load: async () => null, save: async () => {} },
      savedShape: async () => null,
      npuWaitSeconds: async () => 120,
      keepApps: async () => false,
      offers: () => [{ compute: "npu_reads", label: "NPU", reason: null }],
      ask: () => {},
      releaseOthers: async () => {},
      freeBytes: async () => 10e9,
      modelBytes: async () => 2e9,
      totalBytes: async () => 16e9,
      chatBytes: async () => 1e8,
      marked: async (_m, _c, fn) => fn(),
      askOther: () => {},
      worked: { start: async () => {}, speed: async () => {}, weights: async () => {} },
      sayLittle: () => {},
      sayCareful: () => {},
      prepareContext: async () => {},
      contextSize: async () => 4096,
      contextExtra: async () => 0,
    });

    await backend.load(MODEL);
    await backend.generate([{ role: "user", content: "Hello" }], { purpose: "foreground" });
    const out = await backend.suspendForMusic("music-c2.bckp", {
      onHashProgress: (p) => progressEvents.push(p),
    });
    expect(out.mode).toBe("suspended");
    expect(progressEvents.some((p) => p.bytesDone === 250 && p.bytesTotal === 1000 && p.partIndex === 1 && p.partCount === 1)).toBe(true);
    expect(progressEvents.some((p) => p.bytesDone === 600 && p.bytesTotal === 1000)).toBe(true);
    expect(unsubscribed).toBe(true);
  });

  it("B6 (053): syncs llm-engine currentModelPath and currentContextSize after restoreFromMusic", async () => {
    let restoredArgs: { path: string; ctx: number } | null = null;
    const { backend } = makeHarness();
    // Recreate with onSessionRestored capturing what restoreFromMusicLocked reports under the lock.
    const { ports } = {
      ports: {
        native: () => ({
          probe: async () => ({ engineFile: true, npuFile: true, cpuSupported: true, supportsSuspend: true, soc: "SM8850", coreKhz: [3000000] }),
          start: async () => ({ port: 9123, key: "k", startMs: 10 }),
          measureWindow: async () => ({ code: 0, record: null }),
          stop: async () => ({ wasRunning: true, gone: true, forced: false, tookMs: 5 }),
          status: async () => ({ running: true, exit: null, log: [], npuLog: ["prefill-device HTP0 confirmation: ok"] }),
          markLoaded: async () => {},
          setBusy: async () => {},
          delay: async () => {},
          serverIdentity: async () => ({ serverSha256: SERVER_SHA, dspLibSha256: DSP_SHA }),
          hashFile: async () => MODEL_SHA,
        }),
        fetch: (async (url: string) => {
          if (url.endsWith("/api/npu-memory")) return jsonRes(200, { total_bytes: 16e9, budget_bytes: 12e9, available_bytes: 10e9 });
          if (url.endsWith("/api/session/load")) return jsonRes(200, { ok: true });
          if (url.endsWith("/api/info")) return jsonRes(200, { state: "ready", model: { n_ctx: 16384, arch: "qwen3" } });
          if (url.endsWith("/api/session/resume")) return jsonRes(200, { ok: true, n_tokens: 120, file_removed: true });
          return jsonRes(404, { error: "not found" });
        }) as HttpFetch,
        savedCompute: async () => ({ compute: "npu_reads" as const, automatic: false }),
        npuCheck: { load: async () => null, save: async () => {} },
        savedShape: async () => null,
        npuWaitSeconds: async () => 120,
        keepApps: async () => false,
        offers: () => [{ compute: "npu_reads" as const, label: "NPU", reason: null }],
        ask: () => {},
        releaseOthers: async () => {},
        freeBytes: async () => 10e9,
        modelBytes: async () => 2e9,
        totalBytes: async () => 16e9,
        chatBytes: async () => 1e8,
        marked: async (_m: BackendModelRef, _c: string, fn: () => Promise<unknown>) => fn(),
        askOther: () => {},
        worked: { start: async () => {}, speed: async () => {}, weights: async () => {} },
        sayLittle: () => {},
        sayCareful: () => {},
        prepareContext: async () => {},
        contextSize: async () => 16384,
        contextExtra: async () => 0,
        onSessionRestored: (modelPath: string, contextSize: number) => {
          restoredArgs = { path: modelPath, ctx: contextSize };
        },
      } satisfies BigMoeBackendPorts,
    };
    const freshBackend = new BigMoeBackend(ports);
    const saved = {
      name: "music-b6.bckp",
      model: { ...MODEL, contextSize: 16384 },
      compute: "npu_reads" as const,
      contextSize: 16384,
      modelSha256: MODEL_SHA,
      dspLibSha256: DSP_SHA,
      llamaCommit: SERVER_SHA,
      expectedTokens: 120,
    };
    expect(backend).toBeDefined();
    const res = await freshBackend.restoreFromMusic(saved);
    expect(res.ok).toBe(true);
    expect(restoredArgs).toEqual({ path: MODEL.filePath, ctx: 16384 });

    // Also verify the real llm-engine setter updates getContextSize() and getModelInfo().path.
    const llmEngine = require("../../llm/llm-engine") as typeof import("../../llm/llm-engine");
    llmEngine.noteRestoredBigMoeSession(MODEL.filePath, 16384);
    expect(llmEngine.getContextSize()).toBe(16384);
    expect(llmEngine.getModelInfo().path).toBe(MODEL.filePath);
  });
});
