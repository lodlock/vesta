// Regression tests for Brief 061 B4: cancel arriving during or just as hashing finishes
// must never suspend/unload the chat, and a subsequent hash must succeed normally.

import { computeModelSha256 } from "../../bigmoe/model-hash";
import { BigMoeBackend, type BigMoeBackendPorts } from "../../llm/backends/bigmoe-backend";
import type { BigMoeNative } from "../../native/bigmoe";
import type { HttpFetch, HttpResponseLike } from "../../openai-chat/client";
import type { BackendModelRef } from "../../llm/backends/types";

const MODEL: BackendModelRef = {
  id: "bm-b4",
  filePath: "file:///models/b4.gguf",
  artifact: "gguf",
  backend: "bigmoe",
  contextSize: 4096,
  displayName: "B4 Test",
};

const SERVER_SHA = "722e3df4a242e94d568c12b4986495ac2cdfbf1f3bb89ee1e89dc9a7b12bb29b";
const DSP_SHA = "0bcea1e64c871eea1bd4fd82d121ea702cae78db703e1ecfb85caaeba92e4bf2";
const MODEL_SHA = "c".repeat(64);

function jsonRes(status: number, body: unknown): HttpResponseLike {
  const text = JSON.stringify(body);
  return { status, headers: { get: () => "application/json" }, body: null, text: async () => text };
}

describe("Brief 061 B4: cancel during hash race", () => {
  it("throws cancelled when isCancelled turns true while single-part hashFile is in flight", async () => {
    let cancelled = false;
    await expect(
      computeModelSha256({
        cacheKey: "b4",
        partPaths: ["/models/b4.gguf"],
        hashFile: async () => {
          // Simulate Cancel tapped after hashFile started but before it returned.
          cancelled = true;
          return MODEL_SHA;
        },
        isCancelled: () => cancelled,
      }),
    ).rejects.toThrow(/cancel/i);
  });

  it("never calls suspendState or unloads chat when cancel arrives right after hashing finishes", async () => {
    let cancelled = false;
    let suspendCalls = 0;
    let stopCalls = 0;
    let hashCalls = 0;

    const native: BigMoeNative = {
      probe: async () => ({ engineFile: true, npuFile: true, cpuSupported: true, supportsSuspend: true, soc: "SM8850", coreKhz: [3000000] }),
      start: async () => ({ port: 9123, key: "secret", startMs: 10 }),
      measureWindow: async () => ({ code: 0, record: null }),
      stop: async () => {
        stopCalls += 1;
        return { wasRunning: true, gone: true, forced: false, tookMs: 5 };
      },
      status: async () => ({ running: true, exit: null, log: [], npuLog: ["prefill-device HTP0 confirmation: ok"] }),
      markLoaded: async () => {},
      setBusy: async () => {},
      delay: async () => {},
      serverIdentity: async () => ({ serverSha256: SERVER_SHA, dspLibSha256: DSP_SHA }),
      hashFile: async () => {
        hashCalls += 1;
        if (hashCalls === 1) {
          cancelled = true;
        }
        return MODEL_SHA;
      },
    };

    const fetchFn: HttpFetch = async (url) => {
      if (url.endsWith("/api/npu-memory")) return jsonRes(200, { total_bytes: 16e9, budget_bytes: 12e9, available_bytes: 10e9 });
      if (url.endsWith("/api/session/load")) return jsonRes(200, { ok: true });
      if (url.endsWith("/api/info")) return jsonRes(200, { state: "ready", model: { n_ctx: 4096, arch: "qwen3" } });
      if (url.endsWith("/v1/chat/completions/input_tokens")) return jsonRes(200, { input_tokens: 10 });
      if (url.endsWith("/v1/chat/completions")) {
        const encoder = new TextEncoder();
        const payload =
          `data: ${JSON.stringify({ choices: [{ delta: { content: "Hi" } }] })}\n\n` +
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n` +
          "data: [DONE]\n\n";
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
      if (url.endsWith("/api/session/capabilities")) {
        return jsonRes(200, { loaded: true, capabilities: ["token_replay", "bckp_v1_file"], cached_tokens: 15, state_dirty: false });
      }
      if (url.endsWith("/api/session/suspend")) {
        suspendCalls += 1;
        return jsonRes(200, { ok: true, n_tokens: 15 });
      }
      return jsonRes(404, { error: "not found" });
    };

    const ports: BigMoeBackendPorts = {
      native: () => native,
      fetch: fetchFn,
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

    const backend = new BigMoeBackend(ports);
    await backend.load(MODEL);
    await backend.generate([{ role: "user", content: "Hello" }], { purpose: "foreground" });

    const first = await backend.suspendForMusic("job-b4-cancel.bckp", { isCancelled: () => cancelled });
    expect(first.mode).toBe("hash_cancelled");
    expect(suspendCalls).toBe(0);
    expect(stopCalls).toBe(0);

    // A later song must still hash and suspend normally.
    cancelled = false;
    const second = await backend.suspendForMusic("job-b4-ok.bckp", { isCancelled: () => cancelled });
    expect(second.mode).toBe("suspended");
    expect(suspendCalls).toBe(1);
    expect(stopCalls).toBe(1);
  });
});
