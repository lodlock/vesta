// Songs and pictures use the NPU one at a time. Both real stores run here over the real guard; the chat, the song engine
// and the picture worker are stand-ins that note what happens, and when.

const mockConfig: Record<string, string> = {};
jest.mock("../../storage/database", () => ({
  getConfig: jest.fn(async (key: string) => mockConfig[key] ?? null),
  setConfig: jest.fn(async (key: string, value: string) => { mockConfig[key] = value; }),
  deleteConfig: jest.fn(async (key: string) => { delete mockConfig[key]; }),
}));
jest.mock("../../diagnostics/event-log", () => ({
  ...jest.requireActual("../../diagnostics/event-log"), emit: jest.fn(),
}));
jest.mock("expo-file-system/legacy", () => ({ documentDirectory: "file:///docs/" }));

const mockChat = {
  events: [] as string[],
  depth: 0,
  failSuspend: null as Error | null,
  failRestore: null as Error | null,
  /** Holds the next suspend until it is called. */
  gate: null as Promise<void> | null,
};
jest.mock("../../music/chat-suspender", () => {
  const actual = jest.requireActual("../../music/chat-suspender");
  const { acquireEngine, currentEngineOwner, releaseEngine } = jest.requireActual("../../llm/engine-owner");
  class Suspender {
    isFake = true;
    claim: unknown = null;
    isBusy() { return currentEngineOwner() !== null; }
    async suspend({ jobId }: { jobId: string }) {
      if (this.isBusy()) throw new Error("the chat is busy");
      const taken = acquireEngine({ surface: "system", state: "loading", reason: "music" });
      this.claim = taken.claim;
      await mockChat.gate;
      if (mockChat.failSuspend) {
        releaseEngine(this.claim);
        throw mockChat.failSuspend;
      }
      mockChat.depth += 1;
      mockChat.events.push(`off ${jobId.startsWith("img-") ? "picture" : "song"}`);
      return { id: jobId, suspendedAt: 1, hadLoadedModel: true, mode: "unloaded" };
    }
    async restore() {
      try {
        if (mockChat.failRestore) throw mockChat.failRestore;
      } finally {
        mockChat.depth -= 1;
        mockChat.events.push("back");
        releaseEngine(this.claim);
      }
    }
  }
  return { ...actual, RealChatEngineSuspender: Suspender };
});

const mockNative = {
  isWorkerThreadBusy: jest.fn(async () => false),
  resetCancel: jest.fn(async () => {}),
  isModelVerified: jest.fn(async () => true),
  getMemoryInfo: jest.fn(async () => ({ totalBytes: 16e9, availableBytes: 9e9, reclaimableBytes: 0 })),
  setKeepAlive: jest.fn(async () => {}),
  probeHtpAvailable: jest.fn(async () => ({ available: true })),
  isWorkerAlive: jest.fn(async () => false),
  stopWorker: jest.fn(async () => {}),
  runJob: jest.fn(),
};
jest.mock("../../native/module-host", () => ({
  lodnarbModuleHostNative: () => mockNative,
  subscribeModelTransferProgress: () => () => {},
  subscribeModuleCancelAction: () => () => {},
  subscribeModuleProgress: () => () => {},
}));

import { __resetEngineOwnerForTests } from "../../llm/engine-owner";
import { RealChatEngineSuspender } from "../../music/chat-suspender";
import { FakeMusicEngine } from "../../music/fake-engine";
import { InMemoryMusicSongTextStore } from "../../music/song-texts";
import { InMemoryMusicSongStore } from "../../music/songs";
import { configureMusicDependencies, resetMusicDependenciesForTests, useMusicAddonStore } from "../../music/store";
import { MUSIC_MODELS } from "../../music/types";
import { t } from "../../strings";
import { acquireNpuOwner, getNpuOwner, releaseNpuOwner, resetNpuGuardForTests } from "../npu-guard";
import { createEmptyModuleRegistry, recordInstalledVersion } from "../registry";
import { useModuleHostStore } from "../store";

const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const music = () => useMusicAddonStore.getState();
const images = () => useModuleHostStore.getState();
let engine: FakeMusicEngine;
let pictureDone: (status?: number) => void;

const song = () => {
  music().updateField("style", "Folk");
  music().updateField("lyrics", "[Verse]\nhello");
  return music().generate();
};
const queueSong = async () => {
  music().updateField("style", "Folk");
  music().updateField("lyrics", "[Verse]\nhello");
  expect(await music().addToQueue()).toBe(true);
  await wait();
};

beforeEach(async () => {
  for (const key of Object.keys(mockConfig)) delete mockConfig[key];
  Object.assign(mockChat, { events: [], depth: 0, failSuspend: null, failRestore: null, gate: null });
  __resetEngineOwnerForTests();
  resetMusicDependenciesForTests();
  resetNpuGuardForTests();
  mockNative.isWorkerThreadBusy.mockResolvedValue(false);
  mockNative.runJob.mockReset().mockImplementation(() => new Promise((resolve) => {
    pictureDone = (status = 0) => resolve({
      status, durationUs: 1e6, peakRamBytes: 1, mimeType: "image/png", metaJson: "{}", outputPath: "x", error: status ? "no" : "",
    });
  }));
  engine = new FakeMusicEngine({ installedModels: MUSIC_MODELS.map((m) => m.id), manualCompletion: true });
  configureMusicDependencies({
    engine, suspender: new RealChatEngineSuspender(), songStore: new InMemoryMusicSongStore(), songTextStore: new InMemoryMusicSongTextStore(),
  });
  await music().hydrate();
  await music().setEnabled(true);
  useModuleHostStore.setState({
    modulesRoot: "/m", modelsRoot: "/models", galleryRoot: "/g", imageRunning: false, imageStatusText: "", gallery: [],
    imageSettings: { ...images().imageSettings, prompt: "a tree" },
    registry: recordInstalledVersion(createEmptyModuleRegistry(), {
      id: "test.pattern", version: "1.0.0", kind: "image", sizeBytes: 1, licenseSpdx: "MIT", trustState: "unsigned",
      packageSha256: "a".repeat(64), entryLibrary: "lib/x.so", loadOrder: [], modelsNeeded: [], usesHtp: true, minRamBytes: 1e9,
    }),
  });
});
afterEach(() => {
  engine.dispose();
  // Whatever happened, the chat is back exactly once for each time it was put away.
  expect(mockChat.depth).toBe(0);
  expect(getNpuOwner()).toBeNull();
});

it("refuses a song while a picture is made, and says why", async () => {
  const picture = images().createImage();
  await wait();
  expect(mockChat.events).toEqual(["off picture"]);
  expect((await song())?.kind).toBe("suspend_failed");
  expect(music()).toMatchObject({ statusText: t("music.error.imageRunning"), isRunning: false });
  expect(engine.startedRequests).toHaveLength(0);
  pictureDone();
  await picture;
  expect(mockChat.events).toEqual(["off picture", "back"]);
  expect(images().gallery).toHaveLength(1);
});

it.each([
  ["fix", () => music().fixSong(music().songs[0], false)],
  ["new ending", () => music().fixSong(music().songs[0], true)],
  ["transcription", () => music().transcribeSong(music().songs[0])],
  ["continue", () => music().resumeUnfinished("u1")],
  ["speed test", () => music().runSpeedTest()],
])("refuses this too while a picture is made: %s", async (_, start) => {
  engine.addUnfinishedForTest("u1");
  await music().hydrate();
  useMusicAddonStore.setState({ songs: [{ id: "s1", filePath: "file:///x/outputs/s1/song.mp3", modelId: "yue2-3b-q5_k_m" } as never] });
  expect(acquireNpuOwner("image", "img-x").ok).toBe(true);
  await start();
  expect(music()).toMatchObject({ statusText: t("music.error.imageRunning"), isRunning: false });
  expect(mockChat.events).toEqual([]);
  // Another's claim is not given back by a refused song.
  expect(getNpuOwner()).toMatchObject({ kind: "image", jobId: "img-x" });
  releaseNpuOwner("image", "img-x");
});

it("refuses a picture from the start of a song until the chat is back", async () => {
  let free!: () => void;
  mockChat.gate = new Promise<void>((resolve) => { free = resolve; });
  const making = song();
  await wait();
  // The song is still putting the chat away.
  expect(engine.startedRequests).toHaveLength(0);
  await images().createImage();
  expect(images().imageStatusText).toBe(t("images.status.musicRunning"));
  mockChat.gate = null;
  free();
  await wait();
  expect(engine.startedRequests).toHaveLength(1);
  await images().createImage();
  engine.completeActiveJob();
  expect((await making)?.kind).toBe("completed");
  expect(mockChat.events).toEqual(["off song", "back"]);
  expect(mockNative.runJob).not.toHaveBeenCalled();
  const picture = images().createImage();
  await wait();
  pictureDone();
  await picture;
  expect(images().gallery).toHaveLength(1);
});

it("lets exactly one of two win that start at the same moment", async () => {
  const both = [images().createImage(), song()];
  await wait();
  pictureDone();
  await Promise.all(both);
  expect(mockChat.events).toEqual(["off picture", "back"]);
  expect(engine.startedRequests).toHaveLength(0);
});

it("keeps a queued song waiting for the picture and then starts it by itself", async () => {
  const picture = images().createImage();
  await wait();
  await queueSong();
  await queueSong();
  expect(music().queue.items).toHaveLength(2);
  expect(music().waitingForImage).toBe(true);
  expect(await music().startQueuedNow(music().queue.items[0].id)).toMatchObject({ admitted: false, reason: "image_running" });
  expect(music().statusText).toBe(t("music.error.imageRunning"));
  expect(engine.startedRequests).toHaveLength(0);
  pictureDone();
  await picture;
  await wait();
  expect(music().waitingForImage).toBe(false);
  expect(engine.startedRequests).toHaveLength(1);
  expect(mockChat.events).toEqual(["off picture", "back", "off song"]);

  // Between two songs in a row the chat stays away, and no picture gets in.
  engine.completeActiveJob();
  await wait();
  expect(engine.startedRequests).toHaveLength(2);
  await images().createImage();
  expect(images().imageStatusText).toBe(t("images.status.musicRunning"));
  expect(getNpuOwner()?.kind).toBe("music");
  engine.completeActiveJob();
  await wait();
  expect(mockChat.events).toEqual(["off picture", "back", "off song", "back"]);
});

it("starts the waiting song also after a picture that could not begin", async () => {
  mockNative.isWorkerThreadBusy.mockImplementation(async () => { await wait(20); return true; });
  const picture = images().createImage();
  await queueSong();
  await picture;
  await wait();
  expect(engine.startedRequests).toHaveLength(1);
  engine.completeActiveJob();
  await wait();
});

it("refuses a picture when the queue is about to start, also if the list on screen is old", async () => {
  engine.setQueueCoolForTest(false);
  await queueSong();
  engine.setQueueCoolForTest(true);
  await images().createImage();
  expect(images().imageStatusText).toBe(t("images.status.musicRunning"));
  await wait();
  expect(engine.startedRequests).toHaveLength(1);
  engine.completeActiveJob();
  await wait();
  expect(mockNative.runJob).not.toHaveBeenCalled();
});

it.each(["paused", "held", "finished", "hot"])("does not keep a picture from starting: %s", async (state) => {
  if (state === "paused") useMusicAddonStore.setState({ engineState: { ...music().engineState, status: "paused", jobId: "old" } });
  if (state === "finished") useMusicAddonStore.setState({ engineState: { ...music().engineState, status: "completed", jobId: "old" } });
  if (state === "hot" || state === "held") {
    engine.setQueueCoolForTest(false);
    await queueSong();
  }
  if (state === "held") {
    await music().holdQueue(true);
    engine.setQueueCoolForTest(true);
  }
  const picture = images().createImage();
  await wait();
  expect(mockNative.runJob).toHaveBeenCalledTimes(1);
  pictureDone();
  await picture;
  await wait();
  expect(engine.startedRequests).toHaveLength(0);
});

it("gives the NPU back when the chat cannot be put away or brought back", async () => {
  mockChat.failSuspend = new Error("no");
  expect((await song())?.kind).toBe("suspend_failed");
  expect(music().statusText).toBe(t("music.status.suspendFailed", { reason: "no" }));
  await images().createImage();
  expect(getNpuOwner()).toBeNull();
  // Its own release of the engine must not start the next try at once.
  const tries = jest.spyOn(RealChatEngineSuspender.prototype, "suspend");
  await queueSong();
  expect(tries).toHaveBeenCalledTimes(1);
  tries.mockRestore();
  expect(getNpuOwner()).toBeNull();
  expect(music().queue.items).toHaveLength(1);
  await music().holdQueue(true);

  mockChat.failSuspend = null;
  mockChat.failRestore = new Error("no");
  const making = song();
  await wait();
  engine.completeActiveJob();
  await making;
  expect(getNpuOwner()).toBeNull();
  await music().holdQueue(false);
  await wait();
  expect(getNpuOwner()?.kind).toBe("music");
  engine.completeActiveJob();
  await wait();
});

it.each(["cancel", "pause", "fail", "refused"])("gives the NPU back after this end of a song: %s", async (how) => {
  if (how === "refused") jest.spyOn(engine, "start").mockResolvedValue({ ok: false, jobId: "x", error: { code: "busy" } });
  const making = song();
  await wait();
  if (how === "cancel") await music().cancel();
  if (how === "pause") await music().pause();
  if (how === "fail") engine.failActiveJob({ code: "engine_failed" });
  await making;
  expect(mockChat.events).toEqual(["off song", "back"]);
});
