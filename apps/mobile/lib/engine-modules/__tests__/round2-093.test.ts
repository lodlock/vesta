// Brief 093: Second-round recovery and consistency tests (P1, P3, P4).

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

jest.mock("../../diagnostics/event-log", () => ({
  ...jest.requireActual("../../diagnostics/event-log"),
  emit: jest.fn(),
}));

jest.mock("expo-file-system/legacy", () => ({
  documentDirectory: "file:///docs/",
  getInfoAsync: jest.fn(async () => ({ exists: false })),
  deleteAsync: jest.fn(async () => undefined),
}));

const mockSavedToken = {
  id: "bckp-093",
  suspendedAt: 100,
  hadLoadedModel: true,
  mode: "bigmoe_suspended" as const,
  saved: {
    name: "bckp-093",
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
    expectedTokens: 12,
    llamaCommit: "s".repeat(64),
    dspLibSha256: "d".repeat(64),
    modelSha256: "m".repeat(64),
  },
};

jest.mock("../../music/chat-suspender", () => {
  const actual = jest.requireActual("../../music/chat-suspender");
  class MockSuspender {
    isFake = true;
    isBusy() {
      return false;
    }
    async suspend() {
      return mockSavedToken;
    }
    async restore() {
      return undefined;
    }
  }
  return { ...actual, RealChatEngineSuspender: MockSuspender };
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
  getMemoryInfo: jest.fn(async () => ({ totalBytes: 16e9, availableBytes: 9e9, reclaimableBytes: 0 })),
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

/* eslint-disable import/first */
import {
  loadActiveSongMarker,
  maybeRestoreSavedChatBeforeLoad,
  resetMusicRecoveryForTests,
  saveActiveSongMarker,
} from "../../music/recovery";
import { t } from "../../strings";
import {
  IMAGES_GALLERY_CONFIG_KEY,
  type ImageGalleryItem,
} from "../image-template";
import { resetNpuGuardForTests } from "../npu-guard";
import { createEmptyModuleRegistry, recordInstalledVersion } from "../registry";
import * as storeModule from "../store";
/* eslint-enable import/first */

const { useModuleHostStore } = storeModule;

function seedModule(extra: Partial<ReturnType<typeof useModuleHostStore.getState>> = {}) {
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
    galleryReadFailed: false,
    gallerySavePending: false,
    lastImage: null,
    imageRunning: false,
    imageCancelRequested: false,
    imageProgress: null,
    imageStatusText: "",
    imageWarningText: null,
    lastError: null,
    imageSettings: { prompt: "private river", size: 768, steps: 14, seed: "321" },
    ...extra,
  });
}

beforeEach(() => {
  for (const k of Object.keys(mockConfig)) delete mockConfig[k];
  mockGetConfig.mockReset().mockImplementation(async (key: string) => mockConfig[key] ?? null);
  mockSetConfig.mockReset().mockImplementation(async (key: string, value: string) => {
    mockConfig[key] = value;
  });
  mockNative.listGalleryFiles.mockReset().mockResolvedValue([]);
  mockNative.listInstalledOnDisk.mockReset().mockResolvedValue([]);
  mockNative.runJob.mockReset();
  mockNative.removeGalleryImage.mockReset().mockResolvedValue(undefined);
  resetMusicRecoveryForTests();
  resetNpuGuardForTests();
  if (typeof (storeModule as { resetImageRecoveryForTests?: () => void }).resetImageRecoveryForTests === "function") {
    (storeModule as { resetImageRecoveryForTests: () => void }).resetImageRecoveryForTests();
  }
  seedModule();
});

describe("Brief 093 P1: load() must not race an active picture or clobber errors/pending state", () => {
  it("skips gallery clean-up and recovery while imageRunning is true", async () => {
    useModuleHostStore.setState({ imageRunning: true });
    mockNative.listGalleryFiles.mockResolvedValue([
      {
        fileName: "img-in-progress.png",
        path: "/no-backup/module-gallery/img-in-progress.png",
        sizeBytes: 4096,
        createdAt: 1000,
        width: 768,
        height: 768,
      },
    ]);

    await useModuleHostStore.getState().load();

    expect(mockNative.listGalleryFiles).not.toHaveBeenCalled();
    expect(useModuleHostStore.getState().gallery).toHaveLength(0);
  });

  it("runs gallery recovery only once per app start", async () => {
    mockNative.listGalleryFiles.mockResolvedValue([]);
    await useModuleHostStore.getState().load();
    await useModuleHostStore.getState().load();
    expect(mockNative.listGalleryFiles).toHaveBeenCalledTimes(1);
  });

  it("deduplicates entries by id or filename via upsertGalleryItem", () => {
    const upsert = (storeModule as {
      upsertGalleryItem?: (items: ImageGalleryItem[], item: ImageGalleryItem) => ImageGalleryItem[];
    }).upsertGalleryItem;
    expect(typeof upsert).toBe("function");
    const first: ImageGalleryItem = {
      id: "img-dup",
      uri: "file:///no-backup/module-gallery/img-dup.png",
      moduleId: "unknown",
      moduleVersion: "",
      width: 512,
      height: 512,
      steps: 0,
      seed: 0,
      prompt: "",
      createdAt: 10,
      durationMs: 0,
    };
    const rich: ImageGalleryItem = {
      ...first,
      id: "img-dup-2",
      moduleId: "lodnarb.image.helium",
      moduleVersion: "1.0.0",
      steps: 14,
      seed: 321,
      prompt: "private river",
    };
    const merged = upsert!([first], rich);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.prompt).toBe("private river");
  });

  it("preserves lastError and gallerySavePending across load() when there is nothing new to report", async () => {
    mockConfig[IMAGES_GALLERY_CONFIG_KEY] = JSON.stringify([]);
    useModuleHostStore.setState({
      lastError: t("images.gallery.persistFailed"),
      gallerySavePending: true,
    });
    await useModuleHostStore.getState().load();
    expect(useModuleHostStore.getState().lastError).toBe(t("images.gallery.persistFailed"));
    expect(useModuleHostStore.getState().gallerySavePending).toBe(true);
  });
});

describe("Brief 093 P3: damaged gallery JSON is backed up, user is told once, and rebuilt from PNGs", () => {
  it("backs up damaged JSON, tells the user once, rebuilds from PNG files, and allows adding/deleting", async () => {
    const damaged = "{corrupt-gallery-json";
    mockConfig[IMAGES_GALLERY_CONFIG_KEY] = damaged;
    mockNative.listGalleryFiles.mockResolvedValue([
      {
        fileName: "img-saved-1.png",
        path: "/no-backup/module-gallery/img-saved-1.png",
        sizeBytes: 8192,
        createdAt: 2000,
        width: 512,
        height: 512,
      },
    ]);

    await useModuleHostStore.getState().load();

    const backupKey = (storeModule as { IMAGES_GALLERY_DAMAGED_BACKUP_KEY?: string }).IMAGES_GALLERY_DAMAGED_BACKUP_KEY
      ?? "images_gallery_damaged_backup";
    expect(mockConfig[backupKey]).toBe(damaged);
    const st = useModuleHostStore.getState();
    expect(st.galleryReadFailed).toBe(false);
    expect(st.lastError).toBe(t("images.gallery.damagedRecovered" as never));
    expect(st.gallery).toHaveLength(1);
    expect(st.gallery[0]?.uri).toBe("file:///no-backup/module-gallery/img-saved-1.png");
    expect(JSON.parse(mockConfig[IMAGES_GALLERY_CONFIG_KEY])).toHaveLength(1);

    // Deleting now works because the gallery is no longer permanently blocked.
    await useModuleHostStore.getState().deleteGalleryItem(st.gallery[0]!.id);
    expect(useModuleHostStore.getState().gallery).toHaveLength(0);
    expect(JSON.parse(mockConfig[IMAGES_GALLERY_CONFIG_KEY])).toHaveLength(0);

    // Next load sees valid JSON and does not warn again.
    useModuleHostStore.setState({ lastError: null });
    await useModuleHostStore.getState().load();
    expect(useModuleHostStore.getState().lastError).toBeNull();
  });

  it("still blocks writes when reading the gallery throws (I/O error)", async () => {
    const existing = JSON.stringify([]);
    mockConfig[IMAGES_GALLERY_CONFIG_KEY] = existing;
    mockGetConfig.mockImplementation(async (key: string) => {
      if (key === IMAGES_GALLERY_CONFIG_KEY) throw new Error("sqlite io error");
      return mockConfig[key] ?? null;
    });
    await useModuleHostStore.getState().load();
    expect(useModuleHostStore.getState().galleryReadFailed).toBe(true);
    expect(useModuleHostStore.getState().lastError).toBe(t("images.gallery.readFailed"));
    expect(mockConfig[IMAGES_GALLERY_CONFIG_KEY]).toBe(existing);
  });
});

describe("Brief 093 P4: finished image details survive chat restore regardless of order", () => {
  const finishedMarker = {
    kind: "image" as const,
    jobId: "img-p4",
    startedAt: 5000,
    stage: "finished" as const,
    suspendToken: mockSavedToken,
    imageMeta: {
      fileName: "img-p4.png",
      moduleId: "lodnarb.image.helium",
      moduleVersion: "1.0.0",
      prompt: "private northern lights",
      width: 768,
      height: 768,
      steps: 16,
      seed: 888,
      durationMs: 3100,
    },
  };

  it("order A: chat load BEFORE Images load restores chat AND keeps imageMeta for recovery", async () => {
    await saveActiveSongMarker(finishedMarker);
    let restoredId: string | null = null;
    const restored = await maybeRestoreSavedChatBeforeLoad({
      wantedModelId: "model-a",
      isAlreadyLoaded: () => false,
      restore: async (tok) => {
        restoredId = tok.id;
      },
    });
    expect(restored).toBe(true);
    expect(restoredId).toBe("bckp-093");

    // Marker must keep imageMeta (with suspendToken cleared) so Images recovers prompt/steps/seed!
    const kept = await loadActiveSongMarker();
    expect(kept?.suspendToken).toBeNull();
    expect(kept?.imageMeta?.prompt).toBe("private northern lights");
    expect(kept?.imageMeta?.steps).toBe(16);
    expect(kept?.imageMeta?.seed).toBe(888);

    mockNative.listGalleryFiles.mockResolvedValue([
      {
        fileName: "img-p4.png",
        path: "/no-backup/module-gallery/img-p4.png",
        sizeBytes: 9999,
        createdAt: 5005,
        width: 768,
        height: 768,
      },
    ]);
    await useModuleHostStore.getState().load();
    expect(useModuleHostStore.getState().gallery[0]).toMatchObject({
      id: "img-p4",
      prompt: "private northern lights",
      steps: 16,
      seed: 888,
      durationMs: 3100,
    });
    expect(await loadActiveSongMarker()).toBeNull();
  });

  it("order B: Images load BEFORE chat load recovers imageMeta AND still restores chat", async () => {
    await saveActiveSongMarker(finishedMarker);
    mockNative.listGalleryFiles.mockResolvedValue([
      {
        fileName: "img-p4.png",
        path: "/no-backup/module-gallery/img-p4.png",
        sizeBytes: 9999,
        createdAt: 5005,
        width: 768,
        height: 768,
      },
    ]);
    await useModuleHostStore.getState().load();
    expect(useModuleHostStore.getState().gallery[0]).toMatchObject({
      id: "img-p4",
      prompt: "private northern lights",
      steps: 16,
      seed: 888,
      durationMs: 3100,
    });

    // Chat token must still be present for chat load!
    const stillHasToken = await loadActiveSongMarker();
    expect(stillHasToken?.suspendToken?.id).toBe("bckp-093");

    let restoredId: string | null = null;
    const restored = await maybeRestoreSavedChatBeforeLoad({
      wantedModelId: "model-a",
      isAlreadyLoaded: () => false,
      restore: async (tok) => {
        restoredId = tok.id;
      },
    });
    expect(restored).toBe(true);
    expect(restoredId).toBe("bckp-093");
    // Wait — after chat load clears suspendToken, imageMeta may remain until next load (or already in gallery).
    const afterChat = await loadActiveSongMarker();
    expect(afterChat === null || afterChat.suspendToken === null).toBe(true);
  });

  it("preserves imageMeta even on model mismatch when chat token is dropped", async () => {
    await saveActiveSongMarker(finishedMarker);
    const restored = await maybeRestoreSavedChatBeforeLoad({
      wantedModelId: "model-other",
      isAlreadyLoaded: () => false,
      restore: async () => undefined,
    });
    expect(restored).toBe(false);
    const kept = await loadActiveSongMarker();
    expect(kept?.suspendToken).toBeNull();
    expect(kept?.imageMeta?.prompt).toBe("private northern lights");
  });
});
