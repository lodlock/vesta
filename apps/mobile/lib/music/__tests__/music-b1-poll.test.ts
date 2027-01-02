// Regression tests for Brief 061 B1: waitForTerminalState fallback polling,
// AppState resume check, and transient state() failure tolerance.

import { AppState } from "react-native";
import { resetNpuGuardForTests } from "../../engine-modules/npu-guard";
import { MusicController } from "../controller";
import { FakeChatEngineSuspender } from "../chat-suspender";
import type { MusicEngine, MusicEngineState } from "../engine";
import { InMemoryMusicSongStore } from "../songs";
import { DEFAULT_MUSIC_SETTINGS, type MusicDraft } from "../types";

const DRAFT: MusicDraft = {
  style: "Warm acoustic guitar",
  lyrics: "[Verse]\nSoft breeze",
  abc: "",
};

function makeSubscribingEngine(
  stateFn: (jobId: string) => Promise<MusicEngineState>,
): { engine: MusicEngine; stateCalls: () => number } {
  let calls = 0;
  const engine: MusicEngine = {
    isFake: false,
    async start(req) {
      return { ok: true, jobId: req.jobId };
    },
    async state(jobId) {
      calls += 1;
      return stateFn(jobId ?? "");
    },
    async cancel() {},
    async result(jobId) {
      return {
        jobId,
        libraryId: "lib-b1",
        filePath: "/no_backup/music/outputs/lib-b1/song.mp3",
        format: "mp3",
        durationSeconds: 30,
        sizeBytes: 100_000,
        deviceUsed: "npu",
        truncated: false,
        faults: [],
      };
    },
    // Subscribe exists, simulating NativeMusicEngine, but drops all events.
    subscribe() {
      return () => {};
    },
    models: {
      async list() {
        return [];
      },
      async freeBytes() {
        return null;
      },
      async download() {
        return { ok: true, modelId: "yue2-3b-q5_k_m" };
      },
      async resume() {
        return { ok: true, modelId: "yue2-3b-q5_k_m" };
      },
      async importFile() {
        return { ok: true, modelId: "yue2-3b-q5_k_m" };
      },
      async verify() {
        return { ok: true, modelId: "yue2-3b-q5_k_m" };
      },
      async cancelTransfer() {},
      async delete() {
        return { ok: true, modelId: "yue2-3b-q5_k_m" };
      },
    },
  };
  return { engine, stateCalls: () => calls };
}

function completedState(jobId: string): MusicEngineState {
  return {
    status: "completed",
    jobId,
    progress: { stage: "done", done: 100, total: 100, fraction: 1 },
    deviceUsed: "npu",
    error: null,
    startedAt: 1,
    finishedAt: 2,
  };
}

function runningState(jobId: string): MusicEngineState {
  return {
    status: "running",
    jobId,
    progress: { stage: "nar", done: 50, total: 100, fraction: 0.5 },
    deviceUsed: "npu",
    error: null,
    startedAt: 1,
    finishedAt: null,
  };
}

describe("Brief 061 B1: waitForTerminalState reliability", () => {
  it("completes via fallback poll and restores chat when subscribe drops the terminal event", async () => {
    let calls = 0;
    const { engine } = makeSubscribingEngine(async (jobId) => {
      calls += 1;
      return calls >= 2 ? completedState(jobId) : runningState(jobId);
    });
    const suspender = new FakeChatEngineSuspender();
    const ctrl = new MusicController({
      engine,
      suspender,
      songStore: new InMemoryMusicSongStore(),
      pollIntervalMs: 25,
    });

    const outcome = await ctrl.run(DEFAULT_MUSIC_SETTINGS, DRAFT);
    expect(outcome.kind).toBe("completed");
    expect(suspender.events.some((e) => e.startsWith("restore:"))).toBe(true);
  }, 5000);

  it("tolerates a single transient state() error without aborting a running song", async () => {
    let calls = 0;
    const { engine } = makeSubscribingEngine(async (jobId) => {
      calls += 1;
      if (calls === 1) throw new Error("bridge temporarily busy");
      return completedState(jobId);
    });
    const suspender = new FakeChatEngineSuspender();
    const ctrl = new MusicController({
      engine,
      suspender,
      songStore: new InMemoryMusicSongStore(),
      pollIntervalMs: 25,
    });

    const outcome = await ctrl.run(DEFAULT_MUSIC_SETTINGS, DRAFT);
    expect(outcome.kind).toBe("completed");
    expect(suspender.events.some((e) => e.startsWith("restore:"))).toBe(true);
  }, 5000);

  it("holds chat and NPU when consecutive state() failures prevent confirming stop (brief 092)", async () => {
    const { engine, stateCalls } = makeSubscribingEngine(async () => {
      throw new Error("engine died");
    });
    const suspender = new FakeChatEngineSuspender();
    const ctrl = new MusicController({
      engine,
      suspender,
      songStore: new InMemoryMusicSongStore(),
      pollIntervalMs: 25,
      fallbackPollIntervalMs: 40,
      stopConfirmTimeoutMs: 60,
    });

    const outcome = await ctrl.run(DEFAULT_MUSIC_SETTINGS, DRAFT);
    expect(outcome.kind).toBe("failed");
    expect((outcome as { stopUnconfirmed?: boolean }).stopUnconfirmed).toBe(true);
    expect(stateCalls()).toBeGreaterThanOrEqual(5);
    expect(suspender.events.some((e) => e.startsWith("restore:"))).toBe(false);
    expect(ctrl.hasPendingStop).toBe(true);
    resetNpuGuardForTests();
  }, 15000);

  it("re-checks engine.state() when AppState returns to active", async () => {
    let appStateListener: ((state: string) => void) | null = null;
    const removeMock = jest.fn();
    const spy = jest.spyOn(AppState, "addEventListener").mockImplementation((_type, handler) => {
      appStateListener = handler as (state: string) => void;
      return { remove: removeMock } as unknown as ReturnType<typeof AppState.addEventListener>;
    });

    try {
      let ready = false;
      const { engine } = makeSubscribingEngine(async (jobId) =>
        ready ? completedState(jobId) : runningState(jobId),
      );
      const suspender = new FakeChatEngineSuspender();
      const ctrl = new MusicController({
        engine,
        suspender,
        songStore: new InMemoryMusicSongStore(),
        pollIntervalMs: 25,
      });

      const runPromise = ctrl.run(DEFAULT_MUSIC_SETTINGS, DRAFT);
      await new Promise((r) => setTimeout(r, 80));
      expect(appStateListener).not.toBeNull();
      ready = true;
      (appStateListener as ((s: string) => void) | null)?.("active");

      const outcome = await Promise.race([
        runPromise,
        new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 500)),
      ]);
      expect(outcome).not.toBe("timeout");
      if (outcome === "timeout") return;
      expect(outcome.kind).toBe("completed");
      expect(removeMock).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});
