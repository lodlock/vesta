import { ImageJobController, type ImageJobPorts } from "../image-controller";

describe("S3 cancel during suspend & killed job ends as cancelled", () => {
  const req = {
    jobId: "img-s3",
    moduleId: "lodnarb.test.pattern",
    moduleVersion: "1.0.0",
    moduleDir: "/m",
    entryLibrary: "lib/libtest.so",
    loadOrder: [],
    usesHtp: false,
    estimatedBytes: 1024,
    prompt: "x",
    width: 512 as const,
    height: 512 as const,
    steps: 4,
    seed: 1,
  };

  function ports(over: Partial<ImageJobPorts> = {}): ImageJobPorts {
    return {
      isMusicRunning: () => false,
      suspendChat: async () => ({ id: "t1", suspendedAt: 1, hadLoadedModel: true, mode: "bigmoe_suspended" }),
      restoreChat: async () => undefined,
      readMemory: () => ({ totalBytes: 8e9, availableBytes: 4e9, floorBytes: 1e9 }),
      setKeepAlive: async () => undefined,
      probeHtpAvailable: async () => ({ available: true }),
      isWorkerAlive: () => false,
      runModuleJob: async () => ({
        status: "ok",
        durationMs: 10,
        peakRamBytes: 10,
        mimeType: "application/x-lodnarb-rgb8",
        metaJson: "{}",
        blob: new Uint8Array([1]),
      }),
      stopWorker: async () => undefined,
      ...over,
    };
  }

  it("aborts as cancelled (never failed) when cancel happens during chat suspend", async () => {
    let cancelled = false;
    let ran = false;
    let restored = false;
    const ctrl = new ImageJobController(
      ports({
        isCancelRequested: () => cancelled,
        suspendChat: async () => {
          cancelled = true;
          return { id: "t1", suspendedAt: 1, hadLoadedModel: true, mode: "bigmoe_suspended" };
        },
        restoreChat: async () => { restored = true; },
        runModuleJob: async () => {
          ran = true;
          return { status: "ok", durationMs: 1, peakRamBytes: 1, mimeType: "", metaJson: "{}", blob: new Uint8Array(0) };
        },
      }),
    );
    const out = await ctrl.run(req, () => undefined);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.reason).toBe("cancelled");
    expect(ran).toBe(false);
    expect(restored).toBe(true);
  });

  it("reports a killed worker after cancel request as cancelled, not failed", async () => {
    const ctrl = new ImageJobController(
      ports({
        isCancelRequested: () => true,
        runModuleJob: async () => {
          throw new Error("MODULE_WORKER_CRASHED: EOF");
        },
      }),
    );
    const out = await ctrl.run(req, () => undefined);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.reason).toBe("cancelled");
  });
});
