// Brief 089: Images and the suspended chat survive an app kill, failed writes,
// and unreadable gallery storage.

const mockConfig: Record<string, string> = {};
const mockGetConfig = jest.fn(async (key: string) => mockConfig[key] ?? null);
const mockSetConfig = jest.fn(async (key: string, value: string) => {
  mockConfig[key] = value;
});
jest.mock("../../storage/database", () => ({
  getConfig: (...args: [string]) => mockGetConfig(...args),
  setConfig: (...args: [string, string]) => mockSetConfig(...args),
  deleteConfig: jest.fn(async (key: string) => {
    delete mockConfig[key];
  }),
}));

const mockEmitDiag = jest.fn();
jest.mock("../../diagnostics/event-log", () => ({
  ...jest.requireActual("../../diagnostics/event-log"),
  emit: (...args: unknown[]) => mockEmitDiag(...args),
}));

jest.mock("expo-file-system/legacy", () => ({
  documentDirectory: "file:///docs/",
  getInfoAsync: jest.fn(async () => ({ exists: false })),
  deleteAsync: jest.fn(async () => undefined),
}));

const mockSuspenderState = {
  token: {
    id: "bckp-img-089",
    suspendedAt: 100,
    hadLoadedModel: true,
    mode: "bigmoe_suspended" as const,
    saved: {
      name: "bckp-img-089",
      model: {
        id: "model-a",
        filePath: "file:///models/model-a.gguf",
        artifact: "gguf" as const,
        backend: "bigmoe" as const,
        contextSize: 4096,
        displayName: "Model A",
      },
      compute: "npu_reads" as const,
      contextSize: 4096,
      expectedTokens: 17,
      llamaCommit: "s".repeat(64),
      dspLibSha256: "d".repeat(64),
      modelSha256: "m".repeat(64),
    },
  },
  failRestore: null as Error | null,
  restoreCalls: 0,
  events: [] as string[],
};

jest.mock("../../music/chat-suspender", () => {
  const actual = jest.requireActual("../../music/chat-suspender");
  class MockRealSuspender {
    isFake = true;
    isBusy() {
      return false;
    }
    async suspend({ jobId }: { jobId: string }) {
      mockSuspenderState.events.push(`suspend:${jobId}`);
      return mockSuspenderState.token;
    }
    async restore(tok: { id: string }) {
      mockSuspenderState.restoreCalls += 1;
      mockSuspenderState.events.push(`restore:${tok.id}`);
      if (mockSuspenderState.failRestore) throw mockSuspenderState.failRestore;
    }
  }
  return { ...actual, RealChatEngineSuspender: MockRealSuspender };
});

const mockNative = {
  isWorkerAvailable: jest.fn(async () => true),
  isWorkerAlive: jest.fn(async () => false),
  isWorkerThreadBusy: jest.fn(async () => false),
  resetCancel: jest.fn(async () => undefined),
  getModulesRoot: jest.fn(async () => "/no-backup/modules"),
  getModelsRoot: jest.fn(async () => "/no-backup/module-models"),
  getGalleryRoot: jest.fn(async () => "/no-backup/module-gallery"),
  cleanupStaleStaging: jest.fn(async () => undefined),
  listInstalledOnDisk: jest.fn(async () => []),
  listGalleryFiles: jest.fn(async () => [] as { fileName: string; path: string; sizeBytes: number; createdAt: number; width: number; height: number }[]),
  isModelVerified: jest.fn(async () => true),
  getMemoryInfo: jest.fn(async () => ({
    totalBytes: 16e9,
    availableBytes: 9e9,
    reclaimableBytes: 0,
  })),
  setKeepAlive: jest.fn(async () => undefined),
  probeHtpAvailable: jest.fn(async () => ({ available: true })),
  stopWorker: jest.fn(async () => undefined),
  runJob: jest.fn(),
  removeGalleryImage: jest.fn(async () => undefined),
};

jest.mock("../../native/module-host", () => ({
  lodnarbModuleHostNative: () => mockNative,
  subscribeModelTransferProgress: () => () => undefined,
  subscribeModuleCancelAction: () => () => undefined,
  subscribeModuleProgress: () => () => undefined,
}));

import { ChatRestoreError } from "../../music/chat-suspender";
import {
  MUSIC_ACTIVE_SONG_KEY,
  loadActiveSongMarker,
  maybeRestoreSavedChatBeforeLoad,
  resetMusicRecoveryForTests,
  saveActiveSongMarker,
} from "../../music/recovery";
import {
  configureMusicDependencies,
  resetMusicDependenciesForTests,
  useMusicAddonStore,
} from "../../music/store";
import { FakeMusicEngine } from "../../music/fake-engine";
import { InMemoryMusicSongStore } from "../../music/songs";
import { InMemoryMusicSongTextStore } from "../../music/song-texts";
import { MUSIC_MODELS } from "../../music/types";
import { formatBytes } from "../../models/format";
import { t } from "../../strings";
import { IMAGES_GALLERY_CONFIG_KEY } from "../image-template";
import { ImageJobController, type ImageJobPorts } from "../image-controller";
import { canStartImage, canStartMusic, resetNpuGuardForTests } from "../npu-guard";
import { createEmptyModuleRegistry, recordInstalledVersion } from "../registry";
import { resetImageRecoveryForTests, useModuleHostStore } from "../store";

function seedImageModule() {
  const registry = recordInstalledVersion(createEmptyModuleRegistry(), {
    id: "lodnarb.image.helium",
    version: "1.0.0",
    kind: "image",
    sizeBytes: 22 * 1024 * 1024,
    licenseSpdx: "MIT",
    trustState: "unsigned",
    packageSha256: "a".repeat(64),
    entryLibrary: "lib/libhelium.so",
    loadOrder: [],
    usesHtp: true,
    modelsNeeded: [],
  });
  useModuleHostStore.setState({
    loaded: true,
    workerAvailable: true,
    modulesRoot: "/no-backup/modules",
    modelsRoot: "/no-backup/module-models",
    galleryRoot: "/no-backup/module-gallery",
    registry,
    gallery: [],
    lastImage: null,
    imageRunning: false,
    imageCancelRequested: false,
    imageProgress: null,
    imageStatusText: "",
    imageWarningText: null,
    lastError: null,
    imageSettings: { prompt: "private mountain lake", size: 768, steps: 12, seed: "777" },
  });
}

beforeEach(() => {
  for (const k of Object.keys(mockConfig)) delete mockConfig[k];
  mockGetConfig.mockReset().mockImplementation(async (key: string) => mockConfig[key] ?? null);
  mockSetConfig.mockReset().mockImplementation(async (key: string, value: string) => {
    mockConfig[key] = value;
  });
  mockEmitDiag.mockReset();
  mockSuspenderState.failRestore = null;
  mockSuspenderState.restoreCalls = 0;
  mockSuspenderState.events = [];
  mockNative.listGalleryFiles.mockReset().mockResolvedValue([]);
  mockNative.listInstalledOnDisk.mockReset().mockResolvedValue([]);
  mockNative.runJob.mockReset();
  mockNative.removeGalleryImage.mockReset().mockResolvedValue(undefined);
  mockNative.setKeepAlive.mockReset().mockResolvedValue(undefined);
  mockNative.isWorkerThreadBusy.mockReset().mockResolvedValue(false);
  mockNative.isWorkerAlive.mockReset().mockResolvedValue(false);
  resetMusicRecoveryForTests();
  resetMusicDependenciesForTests();
  resetNpuGuardForTests();
  resetImageRecoveryForTests();
  seedImageModule();
});

describe("Brief 089: shared active job marker & kill recovery", () => {
  it("reads an old song marker without a kind field as kind 'song'", async () => {
    mockConfig[MUSIC_ACTIVE_SONG_KEY] = JSON.stringify({
      jobId: "song-legacy-1",
      startedAt: 1234,
      stage: "running",
      outputDirsBeforeStart: ["old-a"],
      suspendToken: mockSuspenderState.token,
    });

    const loaded = await loadActiveSongMarker();
    expect(loaded).not.toBeNull();
    expect(loaded?.kind).toBe("song");
    expect(loaded?.jobId).toBe("song-legacy-1");
    expect(loaded?.suspendToken?.id).toBe("bckp-img-089");

    let restoredId: string | null = null;
    const restored = await maybeRestoreSavedChatBeforeLoad({
      wantedModelId: "model-a",
      isAlreadyLoaded: () => false,
      restore: async (tok) => {
        restoredId = tok.id;
      },
    });
    expect(restored).toBe(true);
    expect(restoredId).toBe("bckp-img-089");
    expect(await loadActiveSongMarker()).toBeNull();
  });

  it("writes a shared image marker right after suspend and clears it only after restore", async () => {
    const events: string[] = [];
    const ports: ImageJobPorts = {
      isMusicRunning: () => false,
      suspendChat: async (jobId) => {
        events.push(`suspend:${jobId}`);
        return mockSuspenderState.token;
      },
      onChatSuspended: async (req, token) => {
        events.push(`mark-start:${req.jobId}:${token.id}`);
      },
      onImageFinished: async (req, token) => {
        events.push(`mark-finished:${req.jobId}:${token.id}`);
      },
      onChatRestored: async (req, info) => {
        events.push(`mark-restored:${req.jobId}:${info.restored}:${info.errorKind ?? "none"}`);
      },
      restoreChat: async (tok) => {
        events.push(`restore:${tok.id}`);
      },
      readMemory: () => ({
        totalBytes: 16e9,
        availableBytes: 9e9,
        reclaimableBytes: 0,
        floorBytes: 1e9,
      }),
      setKeepAlive: async () => undefined,
      probeHtpAvailable: async () => ({ available: true }),
      isWorkerAlive: () => false,
      runModuleJob: async () => {
        events.push("run");
        return {
          status: "ok",
          durationMs: 250,
          peakRamBytes: 1234,
          mimeType: "image/png",
          metaJson: "{}",
          blob: new Uint8Array(0),
        };
      },
      stopWorker: async () => {
        events.push("stopWorker");
      },
    };
    const ctrl = new ImageJobController(ports);
    const out = await ctrl.run(
      {
        jobId: "img-42",
        moduleId: "lodnarb.image.helium",
        moduleVersion: "1.0.0",
        moduleDir: "/no-backup/modules/lodnarb.image.helium/versions/1.0.0",
        entryLibrary: "lib/libhelium.so",
        loadOrder: [],
        usesHtp: true,
        estimatedBytes: 1024,
        prompt: "private sunset",
        width: 768,
        height: 768,
        steps: 10,
        seed: 55,
      },
      () => undefined,
    );
    expect(out.ok).toBe(true);
    expect(events).toEqual([
      "suspend:img-42",
      "mark-start:img-42:bckp-img-089",
      "run",
      "mark-finished:img-42:bckp-img-089",
      "stopWorker",
      "restore:bckp-img-089",
      "mark-restored:img-42:true:none",
    ]);
  });

  it("kill after suspend persists marker with image metadata and restores chat on next load", async () => {
    let sawMarkerDuringRun = false;
    mockNative.runJob.mockImplementation(async () => {
      const m = await loadActiveSongMarker();
      sawMarkerDuringRun = m?.kind === "image" && m.suspendToken?.id === "bckp-img-089";
      // Simulate process death by throwing before finally runs? Verify marker exists directly.
      expect(m?.kind).toBe("image");
      expect(m?.stage).toBe("running");
      expect(m?.imageMeta?.prompt).toBe("private mountain lake");
      expect(m?.imageMeta?.width).toBe(768);
      expect(m?.imageMeta?.height).toBe(768);
      expect(m?.imageMeta?.steps).toBe(12);
      expect(m?.imageMeta?.seed).toBe(777);
      // Keep snapshot of marker as if killed right here.
      const snapshot = mockConfig[MUSIC_ACTIVE_SONG_KEY];
      throw Object.assign(new Error("killed"), { snapshot });
    });

    await useModuleHostStore.getState().createImage();
    expect(sawMarkerDuringRun).toBe(true);

    // Simulate process killed after suspend (marker restored from before finally).
    await saveActiveSongMarker({
      kind: "image",
      jobId: "img-killed-suspend",
      startedAt: 1000,
      stage: "running",
      suspendToken: mockSuspenderState.token,
      imageMeta: {
        fileName: "img-killed-suspend.png",
        moduleId: "lodnarb.image.helium",
        moduleVersion: "1.0.0",
        prompt: "private mountain lake",
        width: 768,
        height: 768,
        steps: 12,
        seed: 777,
      },
    });
    resetMusicRecoveryForTests();
    let restoredModel: string | null = null;
    const restored = await maybeRestoreSavedChatBeforeLoad({
      wantedModelId: "model-a",
      isAlreadyLoaded: () => false,
      restore: async (tok) => {
        restoredModel = tok.saved?.model.id ?? null;
      },
    });
    expect(restored).toBe(true);
    expect(restoredModel).toBe("model-a");
    expect(await loadActiveSongMarker()).toBeNull();
  });

  it("kill after PNG write and before gallery entry recovers complete PNG with saved prompt/size/steps/seed", async () => {
    await saveActiveSongMarker({
      kind: "image",
      jobId: "img-orphan-1",
      startedAt: 2000,
      stage: "finished",
      suspendToken: mockSuspenderState.token,
      imageMeta: {
        fileName: "img-orphan-1.png",
        moduleId: "lodnarb.image.helium",
        moduleVersion: "1.0.0",
        prompt: "private lantern bridge",
        width: 768,
        height: 768,
        steps: 15,
        seed: 909,
        durationMs: 4200,
      },
    });
    mockNative.listGalleryFiles.mockResolvedValue([
      {
        fileName: "img-orphan-1.png",
        path: "/no-backup/module-gallery/img-orphan-1.png",
        sizeBytes: 12345,
        createdAt: 2005,
        width: 768,
        height: 768,
      },
    ]);

    await useModuleHostStore.getState().load();

    const gallery = useModuleHostStore.getState().gallery;
    expect(gallery).toHaveLength(1);
    expect(gallery[0]).toMatchObject({
      id: "img-orphan-1",
      uri: "file:///no-backup/module-gallery/img-orphan-1.png",
      moduleId: "lodnarb.image.helium",
      moduleVersion: "1.0.0",
      prompt: "private lantern bridge",
      width: 768,
      height: 768,
      steps: 15,
      seed: 909,
      durationMs: 4200,
    });
    // Persisted gallery contains the recovered item.
    expect(JSON.parse(mockConfig[IMAGES_GALLERY_CONFIG_KEY])).toHaveLength(1);
    // Marker still keeps suspendToken because chat restore has not run yet!
    const afterLoadMarker = await loadActiveSongMarker();
    expect(afterLoadMarker?.suspendToken?.id).toBe("bckp-img-089");

    // Next chat load still restores the suspended chat.
    let restoredToken: string | null = null;
    const restored = await maybeRestoreSavedChatBeforeLoad({
      wantedModelId: "model-a",
      isAlreadyLoaded: () => false,
      restore: async (tok) => {
        restoredToken = tok.id;
      },
    });
    expect(restored).toBe(true);
    expect(restoredToken).toBe("bckp-img-089");
    // Brief 093 P4: suspendToken is cleared, while imageMeta is kept until Images clears it.
    const afterChat = await loadActiveSongMarker();
    expect(afterChat?.suspendToken).toBeNull();
    expect(afterChat?.imageMeta?.prompt).toBe("private lantern bridge");
  });

  it("kill after restoreChat but before gallery save keeps imageMeta intact across chat recovery", async () => {
    await saveActiveSongMarker({
      kind: "image",
      jobId: "img-after-restore",
      startedAt: 3000,
      stage: "finished",
      suspendToken: null,
      imageMeta: {
        fileName: "img-after-restore.png",
        moduleId: "lodnarb.image.helium",
        moduleVersion: "1.0.0",
        prompt: "private pine cabin",
        width: 512,
        height: 512,
        steps: 8,
        seed: 123,
        durationMs: 1100,
      },
    });

    // Chat load runs first — must NOT wipe imageMeta for the unsaved finished picture.
    const restored = await maybeRestoreSavedChatBeforeLoad({
      wantedModelId: "model-a",
      isAlreadyLoaded: () => false,
      restore: async () => undefined,
    });
    expect(restored).toBe(false);
    expect((await loadActiveSongMarker())?.imageMeta?.prompt).toBe("private pine cabin");

    mockNative.listGalleryFiles.mockResolvedValue([
      {
        fileName: "img-after-restore.png",
        path: "/no-backup/module-gallery/img-after-restore.png",
        sizeBytes: 9000,
        createdAt: 3001,
        width: 512,
        height: 512,
      },
    ]);
    await useModuleHostStore.getState().load();
    expect(useModuleHostStore.getState().gallery[0]?.prompt).toBe("private pine cabin");
    // Once saved to gallery and no suspendToken remains, marker is cleared.
    expect(await loadActiveSongMarker()).toBeNull();
  });

  it("kill before restore keeps marker on no_room and respects model mismatch rule", async () => {
    // no_room keeps the marker
    mockSuspenderState.failRestore = new ChatRestoreError("no_room", "No room for chat", true);
    mockNative.runJob.mockResolvedValue({
      status: 0,
      durationUs: 1_000_000,
      peakRamBytes: 10,
      mimeType: "image/png",
      metaJson: "{}",
      outputPath: "x",
      error: "",
    });
    await useModuleHostStore.getState().createImage();
    const kept = await loadActiveSongMarker();
    expect(kept?.kind).toBe("image");
    expect(kept?.suspendToken?.id).toBe("bckp-img-089");

    // Model mismatch clears the marker without calling restore
    resetMusicRecoveryForTests();
    let restoreCalled = false;
    const restored = await maybeRestoreSavedChatBeforeLoad({
      wantedModelId: "model-b",
      isAlreadyLoaded: () => false,
      restore: async () => {
        restoreCalled = true;
      },
    });
    expect(restored).toBe(false);
    expect(restoreCalled).toBe(false);
    // Brief 093 P4: suspendToken is dropped on mismatch, while finished imageMeta survives.
    const afterMismatch = await loadActiveSongMarker();
    expect(afterMismatch?.suspendToken).toBeNull();
    expect(afterMismatch?.imageMeta?.prompt).toBe("private mountain lake");
  });

  it("waits for gallery save, retries on failure, tells the user, and allows manual retry", async () => {
    mockNative.runJob.mockResolvedValue({
      status: 0,
      durationUs: 2_000_000,
      peakRamBytes: 10,
      mimeType: "image/png",
      metaJson: "{}",
      outputPath: "x",
      error: "",
    });
    let galleryWrites = 0;
    mockSetConfig.mockImplementation(async (key: string, value: string) => {
      if (key === IMAGES_GALLERY_CONFIG_KEY) {
        galleryWrites += 1;
        throw new Error("disk full");
      }
      mockConfig[key] = value;
    });

    await useModuleHostStore.getState().createImage();
    expect(galleryWrites).toBeGreaterThanOrEqual(2);
    const st = useModuleHostStore.getState();
    expect(st.gallery).toHaveLength(1);
    expect(st.gallerySavePending).toBe(true);
    expect(st.lastError).toBe(t("images.gallery.persistFailed"));
    expect(st.imageStatusText).toContain(t("images.gallery.persistFailed"));
    // Diagnostics must never leak the prompt.
    expect(JSON.stringify(mockEmitDiag.mock.calls)).not.toContain("private mountain lake");
    // Marker keeps imageMeta (with suspendToken cleared since chat was already restored).
    const afterFail = await loadActiveSongMarker();
    expect(afterFail?.kind).toBe("image");
    expect(afterFail?.stage).toBe("finished");
    expect(afterFail?.suspendToken).toBeNull();
    expect(afterFail?.imageMeta?.prompt).toBe("private mountain lake");

    // Storage recovers; retrySaveGallery persists and clears pending + marker.
    mockSetConfig.mockImplementation(async (key: string, value: string) => {
      mockConfig[key] = value;
    });
    const ok = await useModuleHostStore.getState().retrySaveGallery();
    expect(ok).toBe(true);
    expect(useModuleHostStore.getState().gallerySavePending).toBe(false);
    expect(useModuleHostStore.getState().lastError).toBeNull();
    expect(JSON.parse(mockConfig[IMAGES_GALLERY_CONFIG_KEY])).toHaveLength(1);
    expect(await loadActiveSongMarker()).toBeNull();
  });

  it("never overwrites an unreadable stored gallery list and backs up damaged JSON once", async () => {
    // Damaged JSON (readable string) is backed up under its own key, rebuilt from PNGs, and tells the user once.
    const corruptRaw = "{not-valid-json";
    mockConfig[IMAGES_GALLERY_CONFIG_KEY] = corruptRaw;
    mockNative.listGalleryFiles.mockResolvedValue([
      {
        fileName: "img-orphan-2.png",
        path: "/no-backup/module-gallery/img-orphan-2.png",
        sizeBytes: 4096,
        createdAt: 5000,
        width: 512,
        height: 512,
      },
    ]);

    await useModuleHostStore.getState().load();
    const afterCorrupt = useModuleHostStore.getState();
    expect(afterCorrupt.galleryReadFailed).toBe(false);
    expect(afterCorrupt.lastError).toBe(t("images.gallery.damagedRecovered"));
    expect(mockConfig.images_gallery_damaged_backup).toBe(corruptRaw);
    expect(afterCorrupt.gallery).toHaveLength(1);

    // Throwing getConfig (real read I/O failure) blocks ALL writes and preserves stored value.
    const existing = mockConfig[IMAGES_GALLERY_CONFIG_KEY]!;
    mockGetConfig.mockImplementation(async (key: string) => {
      if (key === IMAGES_GALLERY_CONFIG_KEY) throw new Error("sqlite busy");
      return mockConfig[key] ?? null;
    });
    await useModuleHostStore.getState().load();
    expect(useModuleHostStore.getState().galleryReadFailed).toBe(true);
    expect(useModuleHostStore.getState().lastError).toBe(t("images.gallery.readFailed"));
    expect(mockConfig[IMAGES_GALLERY_CONFIG_KEY]).toBe(existing);

    // Making a new picture must NOT overwrite the unreadable stored gallery list.
    seedImageModule();
    mockNative.runJob.mockResolvedValue({
      status: 0,
      durationUs: 500_000,
      peakRamBytes: 10,
      mimeType: "image/png",
      metaJson: "{}",
      outputPath: "x",
      error: "",
    });
    await useModuleHostStore.getState().createImage();
    expect(mockConfig[IMAGES_GALLERY_CONFIG_KEY]).toBe(existing);

    // retrySaveGallery must refuse to overwrite the unreadable list.
    expect(await useModuleHostStore.getState().retrySaveGallery()).toBe(false);
    expect(mockConfig[IMAGES_GALLERY_CONFIG_KEY]).toBe(existing);

    // deleteGalleryItem must refuse to overwrite the unreadable list.
    const firstId = useModuleHostStore.getState().gallery[0]!.id;
    await useModuleHostStore.getState().deleteGalleryItem(firstId);
    expect(mockConfig[IMAGES_GALLERY_CONFIG_KEY]).toBe(existing);
    expect(mockNative.removeGalleryImage).not.toHaveBeenCalled();
  });

  it("after a simulated app kill, the next picture and the next song can both start", async () => {
    await saveActiveSongMarker({
      kind: "image",
      jobId: "img-killed-prev",
      startedAt: 100,
      stage: "running",
      suspendToken: mockSuspenderState.token,
    });
    resetNpuGuardForTests();
    resetMusicRecoveryForTests();
    expect(canStartImage()).toEqual({ allowed: true });
    expect(canStartMusic()).toEqual({ allowed: true });

    // Next picture runs and finishes.
    mockNative.runJob.mockResolvedValue({
      status: 0,
      durationUs: 500_000,
      peakRamBytes: 10,
      mimeType: "image/png",
      metaJson: "{}",
      outputPath: "x",
      error: "",
    });
    await useModuleHostStore.getState().createImage();
    expect(useModuleHostStore.getState().gallery).toHaveLength(1);
    expect(canStartMusic()).toEqual({ allowed: true });

    // Next song can claim and start right after.
    const engine = new FakeMusicEngine({
      installedModels: MUSIC_MODELS.map((m) => m.id),
      manualCompletion: true,
    });
    configureMusicDependencies({
      engine,
      suspender: {
        isFake: true,
        suspend: async () => mockSuspenderState.token,
        restore: async () => undefined,
      },
      songStore: new InMemoryMusicSongStore(),
      songTextStore: new InMemoryMusicSongTextStore(),
    });
    try {
      await useMusicAddonStore.getState().hydrate();
      useMusicAddonStore.getState().updateField("style", "Ambient");
      useMusicAddonStore.getState().updateField("lyrics", "[Instrumental]");
      const genPromise = useMusicAddonStore.getState().generate();
      await new Promise((r) => setTimeout(r, 20));
      expect(useMusicAddonStore.getState().isRunning).toBe(true);
      engine.completeActiveJob();
      await genPromise;
    } finally {
      engine.dispose();
    }
  });
});

describe("BUGS #194: low memory is said in plain words, and only while the picture is made", () => {
  const OK_JOB = { status: 0, durationUs: 1_000_000, peakRamBytes: 10, mimeType: "image/png", metaJson: "{}", outputPath: "x", error: "" };
  // The phone reports the same figure for both.
  const enoughMemory = { totalBytes: 16e9, availableBytes: 9e9, reclaimableBytes: 9e9 };
  const lowMemory = { totalBytes: 16e9, availableBytes: 1_400_000_000, reclaimableBytes: 1_400_000_000 };
  let during: string | null = null;

  function runJobWith(result: () => unknown) {
    mockNative.runJob.mockImplementation(async () => {
      during = useModuleHostStore.getState().imageWarningText;
      return result();
    });
  }

  beforeEach(() => {
    during = null;
  });
  afterEach(() => {
    mockNative.getMemoryInfo.mockReset().mockResolvedValue({ totalBytes: 16e9, availableBytes: 9e9, reclaimableBytes: 0 });
  });

  it.each([
    ["finished", () => OK_JOB],
    ["cancelled", () => ({ ...OK_JOB, status: 6 })],
    ["failed", () => ({ ...OK_JOB, status: 3, error: "no luck" })],
  ])("shows the sentence during the picture and clears it once it is %s", async (_name, result) => {
    mockNative.getMemoryInfo.mockResolvedValue(lowMemory);
    runJobWith(result);
    await useModuleHostStore.getState().createImage();
    expect(during).toBe(t("images.status.lowMemoryWarn", { available: formatBytes(lowMemory.availableBytes) }));
    expect(during).not.toMatch(/reclaimable|headroom|MemAvailable/);
    expect(useModuleHostStore.getState().imageWarningText).toBeNull();
  });

  it("says nothing with enough memory, and never invents a number when the phone gives none", async () => {
    mockNative.getMemoryInfo.mockResolvedValue(enoughMemory);
    runJobWith(() => OK_JOB);
    await useModuleHostStore.getState().createImage();
    expect(during).toBeNull();

    mockNative.getMemoryInfo.mockRejectedValue(new Error("unavailable"));
    await useModuleHostStore.getState().createImage();
    expect(mockNative.runJob).toHaveBeenCalledTimes(2);
    expect(during).toBeNull();
  });

  it("still says afterwards that the chat found no room", async () => {
    mockNative.getMemoryInfo.mockResolvedValue(lowMemory);
    mockSuspenderState.failRestore = new ChatRestoreError("no_room", "No room for chat", true);
    runJobWith(() => OK_JOB);
    await useModuleHostStore.getState().createImage();
    expect(useModuleHostStore.getState().imageWarningText).toBe(t("images.status.chatNoRoom"));
  });
});
