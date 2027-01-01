import { ImageJobController, type ImageJobPorts } from "../image-controller";
import type { ChatSuspendToken } from "../../music/chat-suspender";

function makePorts(over: Partial<ImageJobPorts> = {}): ImageJobPorts & { events: string[] } {
  const events: string[] = [];
  const token: ChatSuspendToken = {
    id: "tok-1",
    suspendedAt: 1,
    hadLoadedModel: true,
    mode: "bigmoe_suspended",
  };
  return {
    events,
    isMusicRunning: () => false,
    suspendChat: async (jobId) => {
      events.push(`suspend:${jobId}`);
      return token;
    },
    restoreChat: async (t) => {
      events.push(`restore:${t.id}`);
    },
    readMemory: () => ({
      totalBytes: 12 * 1024 ** 3,
      availableBytes: 512 * 1024 ** 2,
      reclaimableBytes: 4 * 1024 ** 3,
      floorBytes: 1024 ** 3,
    }),
    setKeepAlive: async (active, status, progress, canCancel) => {
      events.push(`keepAlive:${active}:${progress}:${canCancel}:${status}`);
    },
    probeHtpAvailable: async () => {
      events.push("probeHtp");
      return { available: true };
    },
    isWorkerAlive: () => false,
    runModuleJob: async (_req, onProgress) => {
      events.push("run");
      onProgress({ phase: "render", step: 1, totalSteps: 4, fraction: 0.25 });
      return {
        status: "ok",
        durationMs: 120,
        peakRamBytes: 16 * 1024 ** 2,
        mimeType: "application/x-lodnarb-rgb8",
        metaJson: "{\"width\":64,\"height\":64,\"channels\":3}",
        blob: new Uint8Array([0x4c, 0x52, 0x47, 0x42]),
      };
    },
    stopWorker: async () => {
      events.push("stopWorker");
    },
    ...over,
  };
}

describe("H6 ImageJobController (single NPU owner, warn-not-refuse, always restore chat)", () => {
  const req = {
    jobId: "img-1",
    moduleId: "lodnarb.test.pattern",
    moduleVersion: "1.0.0",
    moduleDir: "/files/modules/lodnarb.test.pattern/1.0.0",
    entryLibrary: "lib/libtest.so",
    loadOrder: [],
    usesHtp: true,
    estimatedBytes: 3 * 1024 ** 3,
    prompt: "private sunset",
    width: 512 as const,
    height: 512 as const,
    steps: 8,
    seed: 42,
  };

  it("refuses cleanly while a song is being made without suspending chat or starting worker", async () => {
    const ports = makePorts({ isMusicRunning: () => true });
    const ctrl = new ImageJobController(ports);
    const out = await ctrl.run(req, () => undefined);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.reason).toBe("music_running");
    expect(ports.events).toEqual([]);
  });

  it("warns on low memory instead of refusing, suspends chat, runs, stops worker, and restores chat", async () => {
    const ports = makePorts({
      readMemory: () => ({
        totalBytes: 8 * 1024 ** 3,
        availableBytes: 256 * 1024 ** 2,
        reclaimableBytes: 512 * 1024 ** 2,
        floorBytes: 1024 ** 3,
      }),
    });
    const ctrl = new ImageJobController(ports);
    const out = await ctrl.run(req, () => undefined);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.warnings.length).toBeGreaterThan(0);
    expect(ports.events.indexOf("suspend:img-1")).toBeLessThan(ports.events.indexOf("run"));
    expect(ports.events.indexOf("run")).toBeLessThan(ports.events.indexOf("stopWorker"));
    expect(ports.events.indexOf("stopWorker")).toBeLessThan(ports.events.indexOf("restore:tok-1"));
  });

  it("stops worker and restores chat when the worker throws/crashes", async () => {
    const ports = makePorts({
      runModuleJob: async () => {
        ports.events.push("run-crash");
        throw new Error("MODULE_WORKER_CRASHED: SIGSEGV");
      },
    });
    const ctrl = new ImageJobController(ports);
    const out = await ctrl.run(req, () => undefined);
    expect(out.ok).toBe(false);
    expect(ports.events).toContain("stopWorker");
    expect(ports.events).toContain("restore:tok-1");
  });

  it("stops worker and restores chat when cancelled", async () => {
    const ports = makePorts({
      runModuleJob: async () => {
        ports.events.push("run-cancelled");
        return {
          status: "cancelled",
          durationMs: 50,
          peakRamBytes: 1024,
          mimeType: "",
          metaJson: "{}",
          blob: new Uint8Array(0),
        };
      },
    });
    const ctrl = new ImageJobController(ports);
    const out = await ctrl.run(req, () => undefined);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.reason).toBe("cancelled");
    expect(ports.events).toContain("stopWorker");
    expect(ports.events).toContain("restore:tok-1");
  });

  it("refuses Create when a needed model is missing (R3)", async () => {
    const ports = makePorts();
    const ctrl = new ImageJobController(ports);
    const out = await ctrl.run(
      {
        ...req,
        missingModels: ["klein-4b.gguf"],
      },
      () => undefined,
    );
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.reason).toBe("models_missing");
    expect(ports.events).toEqual([]);
  });

  it("forwards modelDir and models map into runModuleJob (R3)", async () => {
    let seen: { modelDir?: string; models?: Record<string, string> } = {};
    const ports = makePorts({
      runModuleJob: async (r) => {
        seen = { modelDir: r.modelDir, models: r.models };
        return {
          status: "ok",
          durationMs: 10,
          peakRamBytes: 1024,
          mimeType: "application/x-lodnarb-rgb8",
          metaJson: "{}",
          blob: new Uint8Array([0x4c, 0x52, 0x47, 0x42]),
        };
      },
    });
    const ctrl = new ImageJobController(ports);
    const out = await ctrl.run(
      {
        ...req,
        modelDir: "/files/module-models",
        models: { "klein-4b": "/files/module-models/klein-4b/klein-4b.gguf" },
      },
      () => undefined,
    );
    expect(out.ok).toBe(true);
    expect(seen.modelDir).toBe("/files/module-models");
    expect(seen.models).toEqual({ "klein-4b": "/files/module-models/klein-4b/klein-4b.gguf" });
  });
});
