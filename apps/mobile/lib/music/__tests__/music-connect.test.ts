// Integration and unit tests for brief 044:
// real suspend/restore order, BigMoE v4+ changes, RealChatEngineSuspender,
// active-song crash recovery, and chat-during-song locking.

const mockConfig: Record<string, string> = {};
jest.mock("../../storage/database", () => ({
  getConfig: jest.fn(async (k: string) => mockConfig[k] ?? null),
  setConfig: jest.fn(async (k: string, v: string) => {
    mockConfig[k] = v;
  }),
}));
jest.mock("../../models/model-registry", () => ({
  getActiveModel: jest.fn(async () => ({ id: "m1" })),
  getModelById: jest.fn(async () => null),
}));
jest.mock("../../native/bigmoe", () => ({
  bigMoeNative: jest.fn(() => null),
}));
jest.mock("../../bigmoe/settings", () => ({
  currentCompute: jest.fn(async () => ({ compute: "npu_reads", automatic: false })),
}));

import { acquireEngine, currentEngineOwner, releaseEngine, __resetEngineOwnerForTests } from "../../llm/engine-owner";
import type { SavedBigMoeChat } from "../../llm/backends/bigmoe-backend";
import {
  ChatRestoreError,
  RealChatEngineSuspender,
  checkpointNameForJob,
  type RealSuspenderPorts,
} from "../chat-suspender";
import { MusicController } from "../controller";
import { FakeMusicEngine } from "../fake-engine";
import { InMemoryMusicSongStore } from "../songs";
import {
  clearActiveSongMarker,
  ensureMusicRecoveryBeforeModelLoad,
  loadActiveSongMarker,
  saveActiveSongMarker,
} from "../recovery";
import {
  configureMusicDependencies,
  resetMusicDependenciesForTests,
  runMusicRecoveryBeforeChatLoad,
  useMusicAddonStore,
} from "../store";
import { DEFAULT_MUSIC_SETTINGS } from "../types";
import { t } from "../../strings";

const DRAFT = {
  style: "Ambient piano",
  lyrics: "[Verse]\nPrivate test lyric line",
  abc: "",
};

const SAVED_CHAT: SavedBigMoeChat = {
  name: "music-job-1.bckp",
  model: {
    id: "m1",
    filePath: "/models/bigmoe.gguf",
    artifact: "gguf",
    backend: "bigmoe",
    contextSize: 4096,
    displayName: "BigMoE Test",
  },
  compute: "npu_reads",
  contextSize: 4096,
  modelSha256: "1".repeat(64),
  dspLibSha256: "0".repeat(64),
  llamaCommit: "7".repeat(40),
  expectedTokens: 512,
};

function makePorts(overrides: Partial<RealSuspenderPorts> = {}) {
  const events: string[] = [];
  const ports: RealSuspenderPorts = {
    hasBigMoeSession: () => true,
    suspendBigMoe: async (name) => {
      events.push(`suspendBigMoe:${name}`);
      return { mode: "suspended", saved: { ...SAVED_CHAT, name } };
    },
    restoreBigMoe: async (saved) => {
      events.push(`restoreBigMoe:${saved.name}`);
      return { ok: true, restored: true, nTokens: saved.expectedTokens };
    },
    hasOtherLocalModel: () => false,
    unloadOtherLocalModel: async () => {
      events.push("unloadOther");
      return true;
    },
    setAdmitReason: async (r) => {
      events.push(`admit:${r === null ? "null" : "wait"}`);
    },
    ...overrides,
  };
  return { ports, events };
}

beforeEach(() => {
  for (const k of Object.keys(mockConfig)) delete mockConfig[k];
  __resetEngineOwnerForTests();
  resetMusicDependenciesForTests();
});

describe("RealChatEngineSuspender and MusicController order (brief 044 §C)", () => {
  it("success: suspends BigMoE, allows admit, runs song, restores chat, clears marker", async () => {
    const { ports, events } = makePorts();
    const suspender = new RealChatEngineSuspender(ports);
    const engine = new FakeMusicEngine({ installedModels: ["yue2-3b-q5_k_m", "yue2-vae-f32"], autoStepDelayMs: 1 });
    const songStore = new InMemoryMusicSongStore();
    const markerEvents: string[] = [];
    const controller = new MusicController({
      engine,
      suspender,
      songStore,
      nextJobId: () => "job-ok",
      onSongStart: async (id) => {
        markerEvents.push(`start:${id}`);
      },
      onSongSettled: async (id) => {
        markerEvents.push(`settled:${id}`);
      },
    });

    const outcome = await controller.run(DEFAULT_MUSIC_SETTINGS, DRAFT);
    expect(outcome.kind).toBe("completed");
    if (outcome.kind === "completed") expect(outcome.restoreError).toBeNull();
    expect(events).toEqual([
      "admit:wait",
      `suspendBigMoe:${checkpointNameForJob("job-ok")}`,
      "admit:null",
      "admit:wait",
      `restoreBigMoe:${checkpointNameForJob("job-ok")}`,
    ]);
    expect(markerEvents).toEqual(["start:job-ok", "settled:job-ok"]);
    expect(currentEngineOwner()).toBeNull();
  });

  it("error: still restores chat and clears lock when music engine fails", async () => {
    const { ports, events } = makePorts();
    const suspender = new RealChatEngineSuspender(ports);
    const engine = new FakeMusicEngine({
      installedModels: ["yue2-3b-q5_k_m", "yue2-vae-f32"],
      autoStepDelayMs: 1,
      failRunWith: { code: "engine_failed", detail: "boom" },
    });
    const controller = new MusicController({ engine, suspender, songStore: new InMemoryMusicSongStore(), nextJobId: () => "job-err" });

    const outcome = await controller.run(DEFAULT_MUSIC_SETTINGS, DRAFT);
    expect(outcome.kind).toBe("failed");
    if (outcome.kind === "failed") expect(outcome.restoreError).toBeNull();
    expect(events).toContain(`restoreBigMoe:${checkpointNameForJob("job-err")}`);
    expect(currentEngineOwner()).toBeNull();
  });

  it("cancel: still restores chat and clears lock when user cancels mid-song", async () => {
    const { ports, events } = makePorts();
    const suspender = new RealChatEngineSuspender(ports);
    const engine = new FakeMusicEngine({ installedModels: ["yue2-3b-q5_k_m", "yue2-vae-f32"], autoStepDelayMs: 20 });
    const controller = new MusicController({ engine, suspender, songStore: new InMemoryMusicSongStore(), nextJobId: () => "job-cancel" });

    const running = controller.run(DEFAULT_MUSIC_SETTINGS, DRAFT);
    await new Promise((r) => setTimeout(r, 15));
    await controller.cancel();
    const outcome = await running;

    expect(outcome.kind).toBe("cancelled");
    if (outcome.kind === "cancelled") expect(outcome.restoreError).toBeNull();
    expect(events).toContain(`restoreBigMoe:${checkpointNameForJob("job-cancel")}`);
    expect(currentEngineOwner()).toBeNull();
  });

  it("low memory: reports no_room, keeps saved chat, and releases engine lock", async () => {
    const { ports } = makePorts({
      restoreBigMoe: async () => ({
        ok: false,
        kind: "no_room",
        fileKept: true,
        reason: "Not enough NPU memory",
      }),
    });
    const suspender = new RealChatEngineSuspender(ports);
    const engine = new FakeMusicEngine({ installedModels: ["yue2-3b-q5_k_m", "yue2-vae-f32"], autoStepDelayMs: 1 });
    configureMusicDependencies({ engine, suspender, songStore: new InMemoryMusicSongStore() });
    useMusicAddonStore.getState().updateField("style", DRAFT.style);
    useMusicAddonStore.getState().updateField("lyrics", DRAFT.lyrics);

    const outcome = await useMusicAddonStore.getState().generate();
    expect(outcome.kind).toBe("completed");
    if (outcome.kind === "completed") expect(outcome.restoreErrorKind).toBe("no_room");
    expect(useMusicAddonStore.getState().statusText).toBe(
      t("music.status.restoreNoRoom", { status: t("music.status.completed", { device: t("music.songs.deviceNpu") }) }),
    );
    expect(currentEngineOwner()).toBeNull();
  });

  it("restore refused: reports fallback reload message and releases engine lock", async () => {
    const { ports } = makePorts({
      restoreBigMoe: async () => ({
        ok: false,
        kind: "restore_refused",
        fileKept: false,
        reason: "409 incompatible",
      }),
    });
    const suspender = new RealChatEngineSuspender(ports);
    const engine = new FakeMusicEngine({ installedModels: ["yue2-3b-q5_k_m", "yue2-vae-f32"], autoStepDelayMs: 1 });
    configureMusicDependencies({ engine, suspender, songStore: new InMemoryMusicSongStore() });
    useMusicAddonStore.getState().updateField("style", DRAFT.style);
    useMusicAddonStore.getState().updateField("lyrics", DRAFT.lyrics);

    const outcome = await useMusicAddonStore.getState().generate();
    expect(outcome.kind).toBe("completed");
    if (outcome.kind === "completed") expect(outcome.restoreErrorKind).toBe("restore_refused");
    expect(useMusicAddonStore.getState().statusText).toBe(
      t("music.status.restoreRefused", { status: t("music.status.completed", { device: t("music.songs.deviceNpu") }) }),
    );
    expect(currentEngineOwner()).toBeNull();
  });

  it("app ended during song: hydrate notifies user, clears marker, and restores chat", async () => {
    const { ports, events } = makePorts();
    const suspender = new RealChatEngineSuspender(ports);
    await saveActiveSongMarker({
      jobId: "killed-job",
      startedAt: 1000,
      suspendToken: {
        id: SAVED_CHAT.name,
        suspendedAt: 1000,
        hadLoadedModel: true,
        mode: "bigmoe_suspended",
        saved: SAVED_CHAT,
      },
    });
    configureMusicDependencies({
      engine: new FakeMusicEngine({ installedModels: ["yue2-3b-q5_k_m", "yue2-vae-f32"] }),
      suspender,
      songStore: new InMemoryMusicSongStore(),
    });

    await useMusicAddonStore.getState().hydrate();
    expect(events).toContain(`restoreBigMoe:${SAVED_CHAT.name}`);
    expect(useMusicAddonStore.getState().statusText).toBe(t("music.status.appEndedRestored"));
    expect(useMusicAddonStore.getState().statusTone).toBe("warning");
    expect(await loadActiveSongMarker()).toBeNull();
  });

  it("user writes in chat while a song is being made: engine lock blocks chat turn", async () => {
    const { ports } = makePorts();
    const suspender = new RealChatEngineSuspender(ports);
    const engine = new FakeMusicEngine({ installedModels: ["yue2-3b-q5_k_m", "yue2-vae-f32"], autoStepDelayMs: 25 });
    const controller = new MusicController({ engine, suspender, songStore: new InMemoryMusicSongStore(), nextJobId: () => "job-lock" });

    const run = controller.run(DEFAULT_MUSIC_SETTINGS, DRAFT);
    await new Promise((r) => setTimeout(r, 10));
    const chatAttempt = acquireEngine({ surface: "chat", conversationId: "c1", state: "generating" });
    expect(chatAttempt.acquired).toBe(false);
    await run;
    const after = acquireEngine({ surface: "chat", conversationId: "c1", state: "generating" });
    expect(after.acquired).toBe(true);
    if (after.acquired) releaseEngine(after.claim);
  });

  it("other local engine unloads cleanly; cloud/empty does nothing without error", async () => {
    const other = makePorts({ hasBigMoeSession: () => false, hasOtherLocalModel: () => true });
    const s1 = new RealChatEngineSuspender(other.ports);
    const tok1 = await s1.suspend({ jobId: "j1", device: "npu" });
    expect(tok1.mode).toBe("unloaded");
    expect(other.events).toContain("unloadOther");
    await s1.restore(tok1);
    expect(other.events).not.toContain("restoreBigMoe:music-j1.bckp");

    const cloud = makePorts({ hasBigMoeSession: () => false, hasOtherLocalModel: () => false });
    const s2 = new RealChatEngineSuspender(cloud.ports);
    const tok2 = await s2.suspend({ jobId: "j2", device: "npu" });
    expect(tok2.mode).toBe("none");
    expect(cloud.events).not.toContain("unloadOther");
    await s2.restore(tok2);
    expect(currentEngineOwner()).toBeNull();
  });

  it("refuses suspend while a chat turn is already running", async () => {
    const taken = acquireEngine({ surface: "chat", conversationId: "c1", state: "generating" });
    expect(taken.acquired).toBe(true);
    const { ports } = makePorts();
    const s = new RealChatEngineSuspender(ports);
    await expect(s.suspend({ jobId: "j-busy", device: "npu" })).rejects.toThrow();
    if (taken.acquired) releaseEngine(taken.claim);
  });

  it("marker round-trip and clearActiveSongMarker", async () => {
    await saveActiveSongMarker({ jobId: "j-m", startedAt: 42, suspendToken: null });
    expect((await loadActiveSongMarker())?.jobId).toBe("j-m");
    await clearActiveSongMarker();
    expect(await loadActiveSongMarker()).toBeNull();
  });

  it("ChatRestoreError preserves kind and fileKept", () => {
    const err = new ChatRestoreError("no_room", "no room", true);
    expect(err.kind).toBe("no_room");
    expect(err.fileKept).toBe(true);
  });

  it("shows model hash progress with Cancel; cancel skips song and keeps chat loaded (brief 046 §10)", async () => {
    let cancelCalled = false;
    let resolveSuspend!: (v: import("../../llm/backends/bigmoe-backend").BigMoeSuspendOutcome) => void;
    const { ports } = makePorts({
      suspendBigMoe: async (_name, opts) => {
        opts?.onHashProgress?.({ partIndex: 1, partCount: 2, bytesDone: 500, bytesTotal: 1000 });
        return new Promise((resolve) => {
          resolveSuspend = resolve;
        });
      },
      cancelBigMoeHash: () => {
        cancelCalled = true;
        resolveSuspend({ mode: "hash_cancelled", reason: "hash_cancelled" });
      },
    });
    const suspender = new RealChatEngineSuspender(ports);
    const engine = new FakeMusicEngine({ installedModels: ["yue2-3b-q5_k_m", "yue2-vae-f32"], autoStepDelayMs: 1 });
    configureMusicDependencies({ engine, suspender, songStore: new InMemoryMusicSongStore() });
    useMusicAddonStore.getState().updateField("style", DRAFT.style);
    useMusicAddonStore.getState().updateField("lyrics", DRAFT.lyrics);

    const run = useMusicAddonStore.getState().generate();
    await new Promise((r) => setTimeout(r, 10));
    expect(useMusicAddonStore.getState().isHashing).toBe(true);
    expect(useMusicAddonStore.getState().progressText).toBe(
      t("music.status.hashingPart", { part: 1, parts: 2, percent: 50 }),
    );

    await useMusicAddonStore.getState().cancel();
    const outcome = await run;

    expect(cancelCalled).toBe(true);
    expect(outcome.kind).toBe("suspend_cancelled");
    expect(useMusicAddonStore.getState().isHashing).toBe(false);
    expect(useMusicAddonStore.getState().isRunning).toBe(false);
    expect(useMusicAddonStore.getState().statusText).toBe(t("music.status.hashCancelled"));
    expect(useMusicAddonStore.getState().songs).toHaveLength(0);
    expect(currentEngineOwner()).toBeNull();
  });

  it("A.2: never calls suspend when music engine or required models are missing", async () => {
    let suspendCalls = 0;
    const { ports } = makePorts({
      suspendBigMoe: async (name) => {
        suspendCalls += 1;
        return { mode: "suspended", saved: { ...SAVED_CHAT, name } };
      },
    });
    const suspender = new RealChatEngineSuspender(ports);
    // 1. Engine missing (UnavailableMusicEngine)
    const { UnavailableMusicEngine } = require("../native-engine") as typeof import("../native-engine");
    configureMusicDependencies({
      engine: new UnavailableMusicEngine(),
      suspender,
      songStore: new InMemoryMusicSongStore(),
    });
    useMusicAddonStore.setState({ engineAvailable: false });
    useMusicAddonStore.getState().updateField("style", DRAFT.style);
    useMusicAddonStore.getState().updateField("lyrics", DRAFT.lyrics);

    await useMusicAddonStore.getState().setEnabled(true);
    expect(useMusicAddonStore.getState().config.enabled).toBe(false);

    const outNoEngine = await useMusicAddonStore.getState().generate();
    expect(outNoEngine.kind).toBe("failed");
    expect(suspendCalls).toBe(0);
    expect(useMusicAddonStore.getState().statusText).toBe(t("music.addons.engineMissing"));

    // 2. Engine present, required backbone/VAE model missing
    const engineNoModels = new FakeMusicEngine({ installedModels: [], autoStepDelayMs: 1 });
    configureMusicDependencies({
      engine: engineNoModels,
      suspender,
      songStore: new InMemoryMusicSongStore(),
    });
    await useMusicAddonStore.getState().hydrate();
    useMusicAddonStore.getState().updateField("style", DRAFT.style);
    useMusicAddonStore.getState().updateField("lyrics", DRAFT.lyrics);

    const outNoModels = await useMusicAddonStore.getState().generate();
    expect(outNoModels.kind).toBe("failed");
    if (outNoModels.kind === "failed") expect(outNoModels.error.code).toBe("model_missing");
    expect(suspendCalls).toBe(0);
    expect(useMusicAddonStore.getState().statusText).toBe(
      t("music.status.modelsMissingFiles", { files: "YuE2-3B-Q5_K_M.gguf and YuE2-Vae-F32.gguf" }),
    );
  });

  it("B1: sets modelResting=memory, unloads embeddings, blocks ensureModelLoaded during song, and restores status", async () => {
    const restingEvents: Array<string | null> = [];
    let embedUnloaded = 0;
    let statusUpdated = 0;
    const { ports } = makePorts({
      hasBigMoeSession: () => true,
      getModelResting: () => null,
      setModelResting: (r) => {
        restingEvents.push(r);
      },
      unloadEmbeddingModel: async () => {
        embedUnloaded += 1;
      },
      updateModelStatus: () => {
        statusUpdated += 1;
      },
    });
    const suspender = new RealChatEngineSuspender(ports);
    const token = await suspender.suspend({ jobId: "job-b1", device: "npu" });
    expect(restingEvents).toEqual(["memory"]);
    expect(embedUnloaded).toBe(1);
    expect(currentEngineOwner()?.surface).toBe("system");

    await suspender.restore(token);
    expect(restingEvents).toEqual(["memory", null]);
    expect(statusUpdated).toBe(1);
    expect(currentEngineOwner()).toBeNull();

    // Also when nothing was loaded: still marks resting and unloads embeddings, then clears on restore.
    const noneResting: Array<string | null> = [];
    let noneEmbedUnloaded = 0;
    const noneSuspender = new RealChatEngineSuspender(
      makePorts({
        hasBigMoeSession: () => false,
        hasOtherLocalModel: () => false,
        setModelResting: (r) => noneResting.push(r),
        unloadEmbeddingModel: async () => {
          noneEmbedUnloaded += 1;
        },
      }).ports,
    );
    const noneTok = await noneSuspender.suspend({ jobId: "job-b1-none", device: "npu" });
    expect(noneResting).toEqual(["memory"]);
    expect(noneEmbedUnloaded).toBe(1);
    await noneSuspender.restore(noneTok);
    expect(noneResting).toEqual(["memory", null]);
  });

  it("B3: concurrent hydrate() shares one promise and never recovers during an active song", async () => {
    let restoreCalls = 0;
    const { ports } = makePorts({
      restoreBigMoe: async (saved) => {
        restoreCalls += 1;
        return { ok: true, restored: true, nTokens: saved.expectedTokens };
      },
    });
    const suspender = new RealChatEngineSuspender(ports);
    configureMusicDependencies({
      engine: new FakeMusicEngine({ installedModels: ["yue2-3b-q5_k_m", "yue2-vae-f32"], autoStepDelayMs: 30 }),
      suspender,
      songStore: new InMemoryMusicSongStore(),
    });

    // 1. Two concurrent hydrate() calls with a marker share one promise -> restore called once.
    await saveActiveSongMarker({
      jobId: "b3-killed",
      startedAt: 1000,
      suspendToken: {
        id: SAVED_CHAT.name,
        suspendedAt: 1000,
        hadLoadedModel: true,
        mode: "bigmoe_suspended",
        saved: SAVED_CHAT,
      },
    });
    const p1 = useMusicAddonStore.getState().hydrate();
    const p2 = useMusicAddonStore.getState().hydrate();
    expect(p1).toBe(p2);
    await Promise.all([p1, p2]);
    expect(restoreCalls).toBe(1);

    // 2. Second hydrate() after recovery already ran does not recover again even if a marker appears.
    await saveActiveSongMarker({
      jobId: "b3-later",
      startedAt: 2000,
      suspendToken: {
        id: SAVED_CHAT.name,
        suspendedAt: 2000,
        hadLoadedModel: true,
        mode: "bigmoe_suspended",
        saved: SAVED_CHAT,
      },
    });
    await useMusicAddonStore.getState().hydrate();
    expect(restoreCalls).toBe(1);
    expect((await loadActiveSongMarker())?.jobId).toBe("b3-later");

    // 3. Fresh process state while a song is actively running: hydrate() must not call restore or clear marker.
    resetMusicDependenciesForTests();
    restoreCalls = 0;
    const activeEngine = new FakeMusicEngine({ installedModels: ["yue2-3b-q5_k_m", "yue2-vae-f32"], autoStepDelayMs: 30 });
    configureMusicDependencies({
      engine: activeEngine,
      suspender,
      songStore: new InMemoryMusicSongStore(),
    });
    useMusicAddonStore.getState().updateField("style", DRAFT.style);
    useMusicAddonStore.getState().updateField("lyrics", DRAFT.lyrics);
    const run = useMusicAddonStore.getState().generate();
    await new Promise((r) => setTimeout(r, 15));
    expect(useMusicAddonStore.getState().isRunning).toBe(true);
    await useMusicAddonStore.getState().hydrate();
    // Only the normal end-of-song restore may run, never a mid-song recovery restore.
    expect(restoreCalls).toBe(0);
    await run;
    expect(restoreCalls).toBe(1);
  });

  it("B4: recovery runs before normal load, holds the system claim, and starts only once with stateKeep", async () => {
    const starts: Array<{ stateKeep: string | null }> = [];
    let ownerDuringRestore: string | null = null;
    let releaseRestore!: () => void;
    const restoreStarted = new Promise<void>((resolve) => {
      releaseRestore = resolve;
    });
    const { ports } = makePorts({
      restoreBigMoe: async (saved) => {
        ownerDuringRestore = currentEngineOwner()?.surface ?? null;
        await restoreStarted;
        starts.push({ stateKeep: saved.name });
        return { ok: true, restored: true, nTokens: saved.expectedTokens };
      },
    });
    const suspender = new RealChatEngineSuspender(ports);
    configureMusicDependencies({
      engine: new FakeMusicEngine({ installedModels: ["yue2-3b-q5_k_m", "yue2-vae-f32"] }),
      suspender,
      songStore: new InMemoryMusicSongStore(),
    });
    await saveActiveSongMarker({
      jobId: "b4-killed",
      startedAt: 1000,
      suspendToken: {
        id: SAVED_CHAT.name,
        suspendedAt: 1000,
        hadLoadedModel: true,
        mode: "bigmoe_suspended",
        saved: SAVED_CHAT,
      },
    });

    let normalLoadStarted = false;
    const normalBootPath = ensureMusicRecoveryBeforeModelLoad(() =>
      useMusicAddonStore.getState().hydrate(),
    ).then(() => {
      // Simulates loadSelectedModel continuing after recovery gate.
      normalLoadStarted = true;
    });
    const hydratePath = useMusicAddonStore.getState().hydrate();

    // Give both paths a tick to race.
    await new Promise((r) => setTimeout(r, 15));
    expect(ownerDuringRestore).toBe("system");
    expect(normalLoadStarted).toBe(false);

    releaseRestore();
    await Promise.all([normalBootPath, hydratePath]);

    expect(normalLoadStarted).toBe(true);
    expect(starts).toEqual([{ stateKeep: SAVED_CHAT.name }]);
    expect(currentEngineOwner()).toBeNull();
  });

  it("B5: clears isHashing when hashing ends so Cancel calls engine.cancel during the song", async () => {
    let cancelHashCalls = 0;
    const { ports } = makePorts({
      suspendBigMoe: async (name, opts) => {
        opts?.onHashProgress?.({ partIndex: 1, partCount: 1, bytesDone: 100, bytesTotal: 100 });
        return { mode: "suspended", saved: { ...SAVED_CHAT, name } };
      },
      cancelBigMoeHash: () => {
        cancelHashCalls += 1;
      },
    });
    const suspender = new RealChatEngineSuspender(ports);
    const engine = new FakeMusicEngine({ installedModels: ["yue2-3b-q5_k_m", "yue2-vae-f32"], autoStepDelayMs: 30 });
    const cancelSpy = jest.spyOn(engine, "cancel");
    configureMusicDependencies({ engine, suspender, songStore: new InMemoryMusicSongStore() });
    useMusicAddonStore.getState().updateField("style", DRAFT.style);
    useMusicAddonStore.getState().updateField("lyrics", DRAFT.lyrics);

    const run = useMusicAddonStore.getState().generate();
    await new Promise((r) => setTimeout(r, 15));
    expect(useMusicAddonStore.getState().isHashing).toBe(false);
    expect(useMusicAddonStore.getState().isRunning).toBe(true);

    await useMusicAddonStore.getState().cancel();
    const outcome = await run;

    expect(cancelHashCalls).toBe(0);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(outcome.kind).toBe("cancelled");
  });

  it("B6: remembers cancel requested during suspend or start, cancels engine, and restores chat", async () => {
    // 1. Cancel during suspend: engine.start is never called and chat is restored.
    let releaseSuspend!: () => void;
    const events1: string[] = [];
    const { ports: ports1 } = makePorts({
      suspendBigMoe: async (name) => {
        events1.push("suspend:start");
        await new Promise<void>((r) => {
          releaseSuspend = r;
        });
        events1.push("suspend:done");
        return { mode: "suspended", saved: { ...SAVED_CHAT, name } };
      },
      restoreBigMoe: async (saved) => {
        events1.push(`restore:${saved.name}`);
        return { ok: true, restored: true, nTokens: saved.expectedTokens };
      },
    });
    const engine1 = new FakeMusicEngine({ installedModels: ["yue2-3b-q5_k_m", "yue2-vae-f32"], autoStepDelayMs: 5 });
    const startSpy1 = jest.spyOn(engine1, "start");
    const c1 = new MusicController({ engine: engine1, suspender: new RealChatEngineSuspender(ports1), songStore: new InMemoryMusicSongStore(), nextJobId: () => "b6-suspend" });

    const run1 = c1.run(DEFAULT_MUSIC_SETTINGS, DRAFT);
    await new Promise((r) => setTimeout(r, 10));
    await c1.cancel();
    releaseSuspend();
    const out1 = await run1;

    expect(out1.kind).toBe("cancelled");
    expect(startSpy1).not.toHaveBeenCalled();
    expect(events1).toContain(`restore:${checkpointNameForJob("b6-suspend")}`);
    expect(currentEngineOwner()).toBeNull();

    // 2. Cancel during engine.start: calls engine.cancel right after start and restores chat.
    const { ports: ports2, events: events2 } = makePorts();
    const engine2 = new FakeMusicEngine({ installedModels: ["yue2-3b-q5_k_m", "yue2-vae-f32"], autoStepDelayMs: 30 });
    const origStart = engine2.start.bind(engine2);
    const cancelSpy2 = jest.spyOn(engine2, "cancel");
    let c2!: MusicController;
    jest.spyOn(engine2, "start").mockImplementationOnce(async (req) => {
      await c2.cancel();
      return origStart(req);
    });
    c2 = new MusicController({ engine: engine2, suspender: new RealChatEngineSuspender(ports2), songStore: new InMemoryMusicSongStore(), nextJobId: () => "b6-start" });

    const out2 = await c2.run(DEFAULT_MUSIC_SETTINGS, DRAFT);
    expect(out2.kind).toBe("cancelled");
    expect(cancelSpy2.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(events2).toContain(`restoreBigMoe:${checkpointNameForJob("b6-start")}`);
    expect(currentEngineOwner()).toBeNull();
  });

  it("B9: wires deleteSong, deleteAllSongTexts, cancelled cleanup, and keepSongTexts=false scrub to engine folders", async () => {
    const calls: string[] = [];
    const engine: import("../engine").MusicEngine = new FakeMusicEngine({ installedModels: ["yue2-3b-q5_k_m", "yue2-vae-f32"], autoStepDelayMs: 1 });
    engine.deleteSong = async (id: string) => { calls.push(`delete:${id}`); return true; };
    engine.scrubSongTexts = async (id: string) => { calls.push(`scrub:${id}`); return true; };
    engine.scrubAllSongTexts = async () => { calls.push("scrubAll"); return 1; };
    engine.cleanupCancelledJob = async (id?: string | null) => { calls.push(`cleanupCancelled:${id}`); return true; };

    const { ports } = makePorts();
    const songStore = new InMemoryMusicSongStore();
    configureMusicDependencies({ engine, suspender: new RealChatEngineSuspender(ports), songStore });

    // 1. keepSongTexts: false -> scrubs replay/job/info files and embedded tags immediately.
    useMusicAddonStore.getState().updateField("keepSongTexts", false);
    useMusicAddonStore.getState().updateField("style", DRAFT.style);
    useMusicAddonStore.getState().updateField("lyrics", DRAFT.lyrics);
    const out1 = await useMusicAddonStore.getState().generate();
    expect(out1.kind).toBe("completed");
    expect(calls.some((c) => c.startsWith("scrub:"))).toBe(true);

    // 2. deleteAllSongTexts -> calls scrubAllSongTexts on native library too.
    await useMusicAddonStore.getState().deleteAllSongTexts();
    expect(calls).toContain("scrubAll");

    // 3. deleteSong -> passes YuE2 outputs/<libraryId> folder id to engine.deleteSong.
    await songStore.save({
      id: "app-song-1",
      title: "Test",
      filePath: "/data/user/0/com.postcog.lodnarb/no_backup/music/outputs/yue2-folder-99/song.mp3",
      format: "mp3",
      durationSeconds: 10,
      sizeBytes: 1024,
      createdAt: 1,
      updatedAt: 1,
      deviceUsed: "npu",
      modelId: "yue2-3b-q5_k_m",
      seed: 1,
      steps: 32,
      score: "full",
      guidance: null,
      faultCount: 0,
      styleBytes: 5,
      lyricsBytes: 5,
      abcBytes: 0,
    });
    await useMusicAddonStore.getState().refreshSongs();
    await useMusicAddonStore.getState().deleteSong("app-song-1");
    expect(calls).toContain("delete:yue2-folder-99");

    // 4. Cancelled song -> removes job files and checkpoints.
    const cancelEngine: import("../engine").MusicEngine = new FakeMusicEngine({ installedModels: ["yue2-3b-q5_k_m", "yue2-vae-f32"], autoStepDelayMs: 25 });
    cancelEngine.cleanupCancelledJob = async (id?: string | null) => { calls.push(`cleanupCancelled:${id}`); return true; };
    const cancelCtrl = new MusicController({
      engine: cancelEngine,
      suspender: new RealChatEngineSuspender(ports),
      songStore,
      nextJobId: () => "b9-cancel",
    });
    const run = cancelCtrl.run(DEFAULT_MUSIC_SETTINGS, DRAFT);
    await new Promise((r) => setTimeout(r, 10));
    await cancelCtrl.cancel();
    expect((await run).kind).toBe("cancelled");
    expect(calls).toContain("cleanupCancelled:b9-cancel");
  });

  it("B10: keeps the active-song marker on no_room and retries restore on the next load", async () => {
    let attempts = 0;
    const { ports } = makePorts({
      restoreBigMoe: async (saved) => {
        attempts += 1;
        if (attempts === 1) {
          return { ok: false, kind: "no_room", fileKept: true, reason: "NPU busy" };
        }
        return { ok: true, restored: true, nTokens: saved.expectedTokens };
      },
    });
    const suspender = new RealChatEngineSuspender(ports);
    const engine = new FakeMusicEngine({ installedModels: ["yue2-3b-q5_k_m", "yue2-vae-f32"], autoStepDelayMs: 1 });
    configureMusicDependencies({ engine, suspender, songStore: new InMemoryMusicSongStore() });
    useMusicAddonStore.getState().updateField("style", DRAFT.style);
    useMusicAddonStore.getState().updateField("lyrics", DRAFT.lyrics);

    const out = await useMusicAddonStore.getState().generate();
    expect(out.kind).toBe("completed");
    if (out.kind === "completed") expect(out.restoreErrorKind).toBe("no_room");
    // Marker MUST still exist so the next load retries with --state-keep.
    const kept = await loadActiveSongMarker();
    expect(kept).not.toBeNull();
    expect(kept?.suspendToken?.mode).toBe("bigmoe_suspended");
    expect(useMusicAddonStore.getState().statusText).toContain("retried on the next load");

    // Next load triggers recovery retry -> succeeds -> clears marker.
    await ensureMusicRecoveryBeforeModelLoad(() => useMusicAddonStore.getState().hydrate());
    expect(attempts).toBe(2);
    expect(await loadActiveSongMarker()).toBeNull();
  });

  it("B11: reports started/progress/verified/error/cancel truthfully for early-returning async transfers", async () => {
    const { MUSIC_MODELS } = require("../types") as typeof import("../types");
    type Snap = import("../engine").MusicModelsSnapshot;
    const listeners = new Set<(s: Snap) => void>();
    const makeRows = (status: import("../engine").MusicModelTransferStatus, bytes = 0, err: import("../engine").MusicEngineError | null = null) =>
      MUSIC_MODELS.map((asset) =>
        asset.id === "yue2-3b-q5_k_m"
          ? { asset, status, bytesDownloaded: bytes, verified: status === "installed", resumable: status === "downloading", filePath: status === "installed" ? "/m" : null, error: err }
          : { asset, status: "not_installed" as const, bytesDownloaded: 0, verified: false, resumable: false, filePath: null, error: null },
      );
    let currentSnap: Snap = { models: makeRows("not_installed"), freeBytes: 1000, activeTransferId: null, lastTransfer: null };
    const emit = (s: Snap) => {
      currentSnap = s;
      for (const l of listeners) l(s);
    };

    const asyncEngine: import("../engine").MusicEngine = {
      isFake: false,
      start: async (r) => ({ ok: true, jobId: r.jobId }),
      state: async (jobId) => ({ status: "idle", jobId: jobId ?? null, progress: null, deviceUsed: null, error: null, startedAt: null, finishedAt: null }),
      cancel: async () => {},
      result: async () => null,
      subscribeModels: (l) => { listeners.add(l); return () => { listeners.delete(l); }; },
      models: {
        list: async () => currentSnap.models,
        freeBytes: async () => currentSnap.freeBytes,
        // Return early immediately like LodnarbMusicModule.kt!
        download: async (modelId) => ({ ok: true, modelId }),
        resume: async (modelId) => ({ ok: true, modelId }),
        verify: async (modelId) => ({ ok: true, modelId }),
        importFile: async () => ({ ok: true, modelId: null }),
        cancelTransfer: async () => {},
        delete: async (modelId) => ({ ok: true, modelId }),
      },
    };
    const { ports } = makePorts();
    configureMusicDependencies({
      engine: asyncEngine,
      suspender: new RealChatEngineSuspender(ports),
      songStore: new InMemoryMusicSongStore(),
      filePicker: { isFake: true, pickModelFile: async () => ({ uri: "content://picker/model.gguf", name: "model.gguf", sizeBytes: 10 }) },
    });

    // 1. Download: says "started", NOT "SHA-256 verified", then progress, then verified on finish.
    await useMusicAddonStore.getState().downloadModel("yue2-3b-q5_k_m");
    expect(useMusicAddonStore.getState().modelsStatusText).toBe(t("music.models.downloadStarted", { model: "yue2-3b-q5_k_m" }));
    emit({ models: makeRows("downloading", MUSIC_MODELS[0].sizeBytes / 2), freeBytes: 1000, activeTransferId: "yue2-3b-q5_k_m", lastTransfer: null });
    expect(useMusicAddonStore.getState().modelsStatusText).toContain("50%");
    emit({ models: makeRows("installed", MUSIC_MODELS[0].sizeBytes), freeBytes: 1000, activeTransferId: null, lastTransfer: { finished: true, cancelled: false, modelId: "yue2-3b-q5_k_m", error: null } });
    expect(useMusicAddonStore.getState().modelsStatusText).toBe(t("music.models.verifyOk", { model: "yue2-3b-q5_k_m" }));

    // 2. Import returning modelId: null says "started", NOT "Model import failed", then "Imported and verified".
    emit({ models: makeRows("not_installed"), freeBytes: 1000, activeTransferId: null, lastTransfer: null });
    await useMusicAddonStore.getState().importModel();
    expect(useMusicAddonStore.getState().modelsStatusText).toBe(t("music.models.importStarted"));
    emit({ models: makeRows("verifying", MUSIC_MODELS[0].sizeBytes), freeBytes: 1000, activeTransferId: "yue2-3b-q5_k_m", lastTransfer: null });
    expect(useMusicAddonStore.getState().modelsStatusText).toContain(t("music.models.status.verifying"));
    emit({ models: makeRows("installed", MUSIC_MODELS[0].sizeBytes), freeBytes: 1000, activeTransferId: null, lastTransfer: { finished: true, cancelled: false, modelId: "yue2-3b-q5_k_m", error: null } });
    expect(useMusicAddonStore.getState().modelsStatusText).toBe(t("music.models.importDone", { model: "yue2-3b-q5_k_m" }));

    // 3. Error: reported when transfer finishes with error.
    await useMusicAddonStore.getState().verifyModel("yue2-3b-q5_k_m");
    expect(useMusicAddonStore.getState().modelsStatusText).toBe(t("music.models.verifyStarted", { model: "yue2-3b-q5_k_m" }));
    emit({ models: makeRows("failed", 0, { code: "sha256_mismatch" }), freeBytes: 1000, activeTransferId: null, lastTransfer: { finished: true, cancelled: false, modelId: "yue2-3b-q5_k_m", error: { code: "sha256_mismatch" } } });
    expect(useMusicAddonStore.getState().modelsStatusText).toBe(t("music.models.verifyFailed", { reason: t("music.error.sha256Mismatch") }));

    // 4. Cancel: reports cancelled.
    await useMusicAddonStore.getState().downloadModel("yue2-3b-q5_k_m");
    emit({ models: makeRows("downloading", 100), freeBytes: 1000, activeTransferId: "yue2-3b-q5_k_m", lastTransfer: null });
    await useMusicAddonStore.getState().cancelModelTransfer();
    emit({ models: makeRows("paused", 100), freeBytes: 1000, activeTransferId: null, lastTransfer: { finished: true, cancelled: true, modelId: "yue2-3b-q5_k_m", error: null } });
    expect(useMusicAddonStore.getState().modelsStatusText).toBe(t("music.models.transferCancelled"));
  });

  it("051 §A: clears settled recovery/hydrate promises so no_room retries WITHOUT resetting module state", async () => {
    // Realistic app lifetime: NO resetMusicDependenciesForTests() between boot, song, and next load!
    const events: string[] = [];
    let restoreAttempts = 0;
    const { ports } = makePorts({
      restoreBigMoe: async (saved) => {
        restoreAttempts += 1;
        events.push(`restore:${restoreAttempts}:${saved.name}`);
        if (restoreAttempts === 1) {
          return { ok: false, kind: "no_room", fileKept: true, reason: "NPU busy" };
        }
        return { ok: true, restored: true, nTokens: saved.expectedTokens };
      },
    });
    configureMusicDependencies({
      engine: new FakeMusicEngine({ installedModels: ["yue2-3b-q5_k_m", "yue2-vae-f32"], autoStepDelayMs: 1 }),
      suspender: new RealChatEngineSuspender(ports),
      songStore: new InMemoryMusicSongStore(),
    });

    // 1. App boots with NO active-song marker.
    await useMusicAddonStore.getState().hydrate();
    await ensureMusicRecoveryBeforeModelLoad(() => useMusicAddonStore.getState().hydrate());
    expect(restoreAttempts).toBe(0);

    // 2. Later in the same process, a song runs and restore returns no_room.
    useMusicAddonStore.getState().updateField("style", DRAFT.style);
    useMusicAddonStore.getState().updateField("lyrics", DRAFT.lyrics);
    const out = await useMusicAddonStore.getState().generate();
    expect(out.kind).toBe("completed");
    if (out.kind === "completed") expect(out.restoreErrorKind).toBe("no_room");
    expect(await loadActiveSongMarker()).not.toBeNull();
    expect(restoreAttempts).toBe(1);

    // 3. Next chat model load (same process, NO reset!) MUST retry restore BEFORE normal start.
    await ensureMusicRecoveryBeforeModelLoad(() => useMusicAddonStore.getState().hydrate()).then(() => {
      events.push("normalStart");
    });
    expect(restoreAttempts).toBe(2);
    expect(events[1]).toMatch(/^restore:2:music-/);
    expect(events[2]).toBe("normalStart");
    expect(await loadActiveSongMarker()).toBeNull();
  });

  it("051 §A: failed hydrate() clears hydratePromise so a second call succeeds", async () => {
    const db = require("../../storage/database") as { getConfig: jest.Mock };
    db.getConfig.mockRejectedValueOnce(new Error("transient DB error"));
    await expect(useMusicAddonStore.getState().hydrate()).rejects.toThrow("transient DB error");

    // Second call must run freshly and succeed (not return the rejected cached promise).
    await useMusicAddonStore.getState().hydrate();
    expect(useMusicAddonStore.getState().loaded).toBe(true);
  });

  it("053 §B1: real restore + real engine owner across no_room -> message, other model, and already loaded (no reset)", async () => {
    const starts: Array<{ kind: string; modelId: string; stateKeep: string | null }> = [];
    let resident = false;
    let unloads = 0;
    let restoreAttempts = 0;

    const { ports } = makePorts({
      restoreBigMoe: async (saved) => {
        restoreAttempts += 1;
        if (restoreAttempts === 1) {
          return { ok: false, kind: "no_room", fileKept: true, reason: "NPU busy" };
        }
        starts.push({ kind: "restore", modelId: saved.model.id ?? "", stateKeep: saved.name });
        resident = true;
        return { ok: true, restored: true, nTokens: saved.expectedTokens };
      },
      unloadOtherLocalModel: async () => {
        unloads += 1;
        return true;
      },
    });
    const suspender = new RealChatEngineSuspender(ports);
    configureMusicDependencies({
      engine: new FakeMusicEngine({ installedModels: ["yue2-3b-q5_k_m", "yue2-vae-f32"], autoStepDelayMs: 1 }),
      suspender,
      songStore: new InMemoryMusicSongStore(),
    });

    // --- Scenario 1: no_room -> user sends a message (turn holds live chat claim) -> 1 start with stateKeep ---
    useMusicAddonStore.getState().updateField("style", DRAFT.style);
    useMusicAddonStore.getState().updateField("lyrics", DRAFT.lyrics);
    const out1 = await useMusicAddonStore.getState().generate();
    expect(out1.kind).toBe("completed");
    if (out1.kind === "completed") expect(out1.restoreErrorKind).toBe("no_room");
    expect(await loadActiveSongMarker()).not.toBeNull();

    const turn = acquireEngine({ surface: "chat", conversationId: "c1", state: "loading" });
    if (!turn.acquired) throw new Error("expected chat claim");
    const restored1 = await runMusicRecoveryBeforeChatLoad({
      wantedModelId: SAVED_CHAT.model.id ?? null,
      claim: turn.claim,
      isAlreadyLoaded: () => resident,
    });
    expect(restored1).toBe(true);
    expect(resident).toBe(true);
    expect(starts).toHaveLength(1);
    expect(starts[0].stateKeep).toMatch(/^music-/);
    // Turn claim MUST still be held (not replaced or released by restore!).
    expect(currentEngineOwner()?.turnId).toBe(turn.claim.turnId);
    expect(await loadActiveSongMarker()).toBeNull();
    releaseEngine(turn.claim);

    // --- Scenario 2: no_room -> another model chosen (NO reset in between!) -> no BigMoE start, marker dropped ---
    resident = false;
    restoreAttempts = 0;
    starts.length = 0;
    const out2 = await useMusicAddonStore.getState().generate();
    if (out2.kind === "completed") expect(out2.restoreErrorKind).toBe("no_room");
    expect(await loadActiveSongMarker()).not.toBeNull();

    const restoredOther = await runMusicRecoveryBeforeChatLoad({
      wantedModelId: "other-llama-model",
      isAlreadyLoaded: () => resident,
    });
    expect(restoredOther).toBe(false);
    expect(starts).toHaveLength(0);
    expect(await loadActiveSongMarker()).toBeNull();
    // Simulate chosen other model loaded, then chat screen shown -> still no BigMoE start or unload.
    resident = true;
    await useMusicAddonStore.getState().hydrate();
    expect(starts).toHaveLength(0);
    expect(unloads).toBe(0);

    // --- Scenario 3: no_room -> normal load happened -> chat screen shown -> no unload, marker dropped ---
    resident = false;
    restoreAttempts = 0;
    starts.length = 0;
    const out3 = await useMusicAddonStore.getState().generate();
    if (out3.kind === "completed") expect(out3.restoreErrorKind).toBe("no_room");
    expect(await loadActiveSongMarker()).not.toBeNull();

    resident = true; // normal load finished elsewhere
    const restoredWhileLoaded = await runMusicRecoveryBeforeChatLoad({
      wantedModelId: SAVED_CHAT.model.id ?? null,
      isAlreadyLoaded: () => resident,
    });
    expect(restoredWhileLoaded).toBe(false);
    expect(starts).toHaveLength(0);
    expect(unloads).toBe(0);
    expect(await loadActiveSongMarker()).toBeNull();
  });

  it("053 §B1: saves marker even when cancelled during suspend and restore returns no_room", async () => {
    let releaseSuspend!: () => void;
    const { ports } = makePorts({
      suspendBigMoe: async (name) => {
        await new Promise<void>((r) => { releaseSuspend = r; });
        return { mode: "suspended", saved: { ...SAVED_CHAT, name } };
      },
      restoreBigMoe: async () => ({ ok: false, kind: "no_room", fileKept: true, reason: "NPU busy" }),
    });
    const engine = new FakeMusicEngine({ installedModels: ["yue2-3b-q5_k_m", "yue2-vae-f32"], autoStepDelayMs: 5 });
    const ctrl = new MusicController({
      engine,
      suspender: new RealChatEngineSuspender(ports),
      songStore: new InMemoryMusicSongStore(),
      nextJobId: () => "b1-cancel-noroom",
      onSongStart: (jobId, suspendToken, startedAt) => saveActiveSongMarker({ jobId, suspendToken, startedAt }),
      onSongSettled: () => clearActiveSongMarker(),
    });
    const run = ctrl.run(DEFAULT_MUSIC_SETTINGS, DRAFT);
    await new Promise((r) => setTimeout(r, 10));
    await ctrl.cancel();
    releaseSuspend();
    const out = await run;
    expect(out.kind).toBe("cancelled");
    if (out.kind === "cancelled") expect(out.restoreErrorKind).toBe("no_room");
    expect((await loadActiveSongMarker())?.jobId).toBe("b1-cancel-noroom");
  });

  it("053 §B3: cancel after hash ends while suspendState is held open never calls engine.start and restores chat", async () => {
    let releaseSuspendState!: () => void;
    let suspendStateStarted!: () => void;
    const stateInFlight = new Promise<void>((r) => { suspendStateStarted = r; });
    const events: string[] = [];

    const { ports } = makePorts({
      suspendBigMoe: async (name, opts) => {
        // 1. Hashing runs and finishes (isHashing is still true in store because suspend() has not returned!).
        opts?.onHashProgress?.({ partIndex: 1, partCount: 1, bytesDone: 1000, bytesTotal: 1000 });
        events.push("hash:done");
        // 2. suspendState hangs while user presses Cancel.
        suspendStateStarted();
        await new Promise<void>((r) => { releaseSuspendState = r; });
        events.push("suspend:done");
        return { mode: "suspended", saved: { ...SAVED_CHAT, name } };
      },
      restoreBigMoe: async (saved) => {
        events.push(`restore:${saved.name}`);
        return { ok: true, restored: true, nTokens: saved.expectedTokens };
      },
    });
    const engine = new FakeMusicEngine({ installedModels: ["yue2-3b-q5_k_m", "yue2-vae-f32"], autoStepDelayMs: 5 });
    const startSpy = jest.spyOn(engine, "start");
    configureMusicDependencies({ engine, suspender: new RealChatEngineSuspender(ports), songStore: new InMemoryMusicSongStore() });
    useMusicAddonStore.getState().updateField("style", DRAFT.style);
    useMusicAddonStore.getState().updateField("lyrics", DRAFT.lyrics);

    const run = useMusicAddonStore.getState().generate();
    await stateInFlight;
    // isHashing is still true here, reproducing the exact B3 race!
    expect(useMusicAddonStore.getState().isHashing).toBe(true);

    await useMusicAddonStore.getState().cancel();
    releaseSuspendState();
    const out = await run;

    expect(out.kind).toBe("cancelled");
    expect(startSpy).not.toHaveBeenCalled();
    expect(events.some((e) => e.startsWith("restore:"))).toBe(true);
    expect(currentEngineOwner()).toBeNull();
  });

  it("053 §C3: cleans up job files after failed songs and after OS-killed songs on next start", async () => {
    const cleaned: string[] = [];
    const failEngine: import("../engine").MusicEngine = new FakeMusicEngine({
      installedModels: ["yue2-3b-q5_k_m", "yue2-vae-f32"],
      autoStepDelayMs: 1,
      failRunWith: { code: "engine_failed", detail: "boom" },
    });
    failEngine.cleanupCancelledJob = async (id?: string | null) => {
      if (id) cleaned.push(id);
      return true;
    };
    const { ports } = makePorts();
    const ctrl = new MusicController({
      engine: failEngine,
      suspender: new RealChatEngineSuspender(ports),
      songStore: new InMemoryMusicSongStore(),
      nextJobId: () => "c3-failed-job",
    });
    const out = await ctrl.run(DEFAULT_MUSIC_SETTINGS, DRAFT);
    expect(out.kind).toBe("failed");
    expect(cleaned).toContain("c3-failed-job");

    // OS-killed song recovered on next start also cleans up its folder ONLY when outputDirsBeforeStart is present.
    await saveActiveSongMarker({
      jobId: "c3-killed-job",
      startedAt: 1000,
      stage: "running",
      outputDirsBeforeStart: ["older-song-1"],
      suspendToken: {
        id: SAVED_CHAT.name,
        suspendedAt: 1000,
        hadLoadedModel: true,
        mode: "bigmoe_suspended",
        saved: SAVED_CHAT,
      },
    });
    configureMusicDependencies({
      engine: failEngine,
      suspender: new RealChatEngineSuspender(ports),
      songStore: new InMemoryMusicSongStore(),
    });
    await useMusicAddonStore.getState().hydrate();
    expect(cleaned).toContain("c3-killed-job");
  });
});
