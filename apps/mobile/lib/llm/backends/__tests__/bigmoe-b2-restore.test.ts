// Regression tests for Brief 061 B2: restoreFromMusicLocked must await loadLimits()
// and populate this.dense from savedShape() without overwriting saved.compute.

const mockConfig: Record<string, string> = {};
jest.mock("../../../storage/database", () => ({
  getConfig: jest.fn(async (key: string) => mockConfig[key] ?? null),
  setConfig: jest.fn(async (key: string, val: string) => {
    mockConfig[key] = val;
  }),
}));

import { BigMoeBackend, type BigMoeBackendPorts } from "../bigmoe-backend";
import type { BigMoeNative, BigMoeStartOptions } from "../../../native/bigmoe";
import type { HttpFetch, HttpResponseLike } from "../../../openai-chat/client";
import type { BackendModelRef } from "../types";
import { loadLimits } from "../../../limits";

const MODEL: BackendModelRef = {
  id: "dense-b2",
  filePath: "file:///models/dense-b2.gguf",
  artifact: "gguf",
  backend: "bigmoe",
  contextSize: 4096,
  displayName: "Dense B2",
};

const SERVER_SHA = "722e3df4a242e94d568c12b4986495ac2cdfbf1f3bb89ee1e89dc9a7b12bb29b";
const DSP_SHA = "0bcea1e64c871eea1bd4fd82d121ea702cae78db703e1ecfb85caaeba92e4bf2";
const MODEL_SHA = "b".repeat(64);

function jsonRes(status: number, body: unknown): HttpResponseLike {
  const text = JSON.stringify(body);
  return { status, headers: { get: () => "application/json" }, body: null, text: async () => text };
}

describe("Brief 061 B2: restoreFromMusic preserves dense shape and awaits limits", () => {
  it("loads dense shape into tuning.fast=false and awaits loadLimits without overwriting saved.compute", async () => {
    mockConfig.limits = JSON.stringify({ modelMemoryMib: 4096, npuCacheMib: 2048, npuThreads: 6 });

    const starts: BigMoeStartOptions[] = [];
    const native: BigMoeNative = {
      probe: async () => ({ engineFile: true, npuFile: true, cpuSupported: true, supportsSuspend: true, soc: "SM8850", coreKhz: [3000000] }),
      start: async (opts) => {
        starts.push(opts);
        return { port: 9123, key: "secret", startMs: 10 };
      },
      measureWindow: async () => ({ code: 0, record: null }),
      stop: async () => ({ wasRunning: true, gone: true, forced: false, tookMs: 5 }),
      status: async () => ({ running: true, exit: null, log: [], npuLog: ["prefill-device HTP0 confirmation: ok"] }),
      markLoaded: async () => {},
      setBusy: async () => {},
      delay: async () => {},
      serverIdentity: async () => ({ serverSha256: SERVER_SHA, dspLibSha256: DSP_SHA }),
      hashFile: async () => MODEL_SHA,
    };

    const fetchFn: HttpFetch = async (url) => {
      if (url.endsWith("/api/npu-memory")) return jsonRes(200, { total_bytes: 16e9, budget_bytes: 12e9, available_bytes: 10e9 });
      if (url.endsWith("/api/session/load")) return jsonRes(200, { ok: true });
      if (url.endsWith("/api/info")) return jsonRes(200, { state: "ready", model: { n_ctx: 4096, arch: "qwen3" } });
      if (url.endsWith("/api/session/resume")) return jsonRes(200, { ok: true, n_tokens: 12, file_removed: true });
      return jsonRes(404, { error: "not found" });
    };

    let loadLimitsCalled = false;
    const ports: BigMoeBackendPorts = {
      native: () => native,
      fetch: fetchFn,
      savedCompute: async () => ({ compute: "cpu", automatic: false }), // MUST NOT overwrite saved.compute
      loadLimits: async () => {
        loadLimitsCalled = true;
        await loadLimits();
      },
      npuCheck: { load: async () => null, save: async () => {} },
      savedShape: async () => ({ kind: "dense", layers: 28, kvHeads: 4, headDim: 128 }),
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

    const backend = new BigMoeBackend(ports);
    const out = await backend.restoreFromMusic({
      name: "music-b2.bckp",
      model: MODEL,
      compute: "npu_reads",
      contextSize: 4096,
      expectedTokens: 12,
      llamaCommit: SERVER_SHA,
      dspLibSha256: DSP_SHA,
      modelSha256: MODEL_SHA,
      savedAt: 100,
    });

    expect(out.ok).toBe(true);
    expect(loadLimitsCalled).toBe(true);
    expect(starts).toHaveLength(1);
    expect(starts[0].tuning?.fast).toBe(false);
    expect(starts[0].limitMib).toBe(4096);
    expect(starts[0].compute).toBe("npu_reads");
  });
});
