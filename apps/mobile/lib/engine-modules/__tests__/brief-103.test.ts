// Brief 103: Failing-first tests for points 1 (lease rollback + crash between promote and pointer)
// and 4 (catalog last-answer timestamp separate from cached list).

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
  readAsStringAsync: jest.fn(async () => null),
}));

const mockNative = {
  isWorkerAvailable: jest.fn(async () => true),
  isWorkerAlive: jest.fn(async () => false),
  isWorkerThreadBusy: jest.fn(async () => false),
  resetCancel: jest.fn(async () => undefined),
  getModulesRoot: jest.fn(async () => "/no-backup/modules"),
  getModelsRoot: jest.fn(async () => "/no-backup/module-models"),
  getGalleryRoot: jest.fn(async () => "/no-backup/module-gallery"),
  cleanupStaleStaging: jest.fn(async () => undefined),
  listInstalledOnDisk: jest.fn(async () => [] as {
    id: string;
    current: string | null;
    previous: string | null;
    versions: { version: string; manifestJson: string; sizeBytes: number }[];
  }[]),
  listGalleryFiles: jest.fn(async () => []),
  isModelVerified: jest.fn(async () => false),
  writeModulePointer: jest.fn(async () => undefined),
  fetchCatalogText: jest.fn(),
  removeStaging: jest.fn(async () => undefined),
};

jest.mock("../../native/module-host", () => ({
  lodnarbModuleHostNative: () => mockNative,
  subscribeModelTransferProgress: () => () => undefined,
  subscribeModuleCancelAction: () => () => undefined,
  subscribeModuleProgress: () => () => undefined,
}));

/* eslint-disable import/first */
import { t } from "../../strings";
import * as catalogMod from "../catalog";
import {
  OFFICIAL_CATALOG_URL,
  OFFICIAL_SOURCE_ID,
  createDefaultCatalogSources,
} from "../catalog";
import { activateModuleVersion, type AtomicInstallFs } from "../lease";
import { createEmptyModuleRegistry } from "../registry";
import { resetImageRecoveryForTests, useModuleHostStore } from "../store";
/* eslint-enable import/first */

function makeManifestJson(id: string, version: string): string {
  return JSON.stringify({
    schemaVersion: 1,
    id,
    version,
    abiMajor: 2,
    abiMinor: 1,
    minHostVersion: "0.3.0",
    entryLibrary: "lib/libtest.so",
    loadOrder: [],
    modalities: ["image"],
    backends: ["cpu"],
    licenseSpdx: "MIT",
    licenseFile: "LICENSE",
    minRamBytes: 16 * 1024 * 1024,
    requiresExclusiveHtp: false,
    files: [
      { path: "lib/libtest.so", sha256: "a".repeat(64), sizeBytes: 10, isLibrary: true, ptLoadAlign: 16384 },
      { path: "LICENSE", sha256: "b".repeat(64), sizeBytes: 4, isLibrary: false },
    ],
  });
}

describe("Brief 103 #1: activateModuleVersion removes broken promoted version safely", () => {
  function diskFs(opts: {
    current: string | null;
    previous: string | null;
    existingVersions?: string[];
    stagedVersions?: string[];
    probeResult?: { ok: boolean; error?: string } | "throw";
  }) {
    const ptr = { current: opts.current, previous: opts.previous };
    const versions = new Set<string>(opts.existingVersions ?? []);
    const staged = new Set<string>(opts.stagedVersions ?? []);
    const removedVersions: string[] = [];
    const removedStaging: string[] = [];
    const fs: AtomicInstallFs = {
      async promoteStaging(_id, version) {
        if (!staged.delete(version)) throw new Error("Nothing staged");
        versions.add(version);
      },
      async probeHealth() {
        if (opts.probeResult === "throw") throw new Error("dlopen crashed");
        return opts.probeResult ?? { ok: false, error: "bad module" };
      },
      async writePointerAtomic(_id, current, previous) {
        ptr.current = current;
        ptr.previous = previous;
      },
      async readPointer() {
        return { ...ptr };
      },
      async removeStaging(_id, version) {
        removedStaging.push(version);
        staged.delete(version);
      },
      async removeVersion(_id, version) {
        removedVersions.push(version);
        versions.delete(version);
      },
      async hasVersion(_id, version) {
        return versions.has(version);
      },
    };
    return { fs, ptr, versions, staged, removedVersions, removedStaging };
  }

  it("removes the newly promoted version from versions/ when health probe fails", async () => {
    const d = diskFs({
      current: "1.0.0",
      previous: "0.9.0",
      existingVersions: ["1.0.0", "0.9.0"],
      stagedVersions: ["2.0.0"],
      probeResult: { ok: false, error: "probe failed" },
    });
    const res = await activateModuleVersion(d.fs, "lodnarb.test.mod", "2.0.0");
    expect(res.rolledBack).toBe(true);
    expect(d.ptr).toEqual({ current: "1.0.0", previous: "0.9.0" });
    expect(d.versions.has("2.0.0")).toBe(false);
    expect(d.versions.has("1.0.0")).toBe(true);
    expect(d.versions.has("0.9.0")).toBe(true);
    expect(d.removedVersions).toEqual(["2.0.0"]);
  });

  it("removes the newly promoted version from versions/ when health probe throws", async () => {
    const d = diskFs({
      current: "1.0.0",
      previous: null,
      existingVersions: ["1.0.0"],
      stagedVersions: ["2.0.0"],
      probeResult: "throw",
    });
    const res = await activateModuleVersion(d.fs, "lodnarb.test.mod", "2.0.0");
    expect(res.rolledBack).toBe(true);
    expect(d.versions.has("2.0.0")).toBe(false);
    expect(d.versions.has("1.0.0")).toBe(true);
    expect(d.removedVersions).toEqual(["2.0.0"]);
  });

  it("never removes a version that was already present, is current, or is previous", async () => {
    const caseExisted = diskFs({
      current: "1.0.0",
      previous: "0.9.0",
      existingVersions: ["1.0.0", "0.9.0", "2.0.0"],
      stagedVersions: ["2.0.0"],
      probeResult: { ok: false },
    });
    await activateModuleVersion(caseExisted.fs, "lodnarb.test.mod", "2.0.0");
    expect(caseExisted.versions.has("2.0.0")).toBe(true);
    expect(caseExisted.removedVersions).toEqual([]);

    const caseCurrent = diskFs({
      current: "1.0.0",
      previous: "0.9.0",
      existingVersions: ["1.0.0", "0.9.0"],
      stagedVersions: ["1.0.0"],
      probeResult: { ok: false },
    });
    await activateModuleVersion(caseCurrent.fs, "lodnarb.test.mod", "1.0.0");
    expect(caseCurrent.versions.has("1.0.0")).toBe(true);
    expect(caseCurrent.removedVersions).toEqual([]);

    const casePrevious = diskFs({
      current: "1.0.0",
      previous: "0.9.0",
      existingVersions: ["1.0.0", "0.9.0"],
      stagedVersions: ["0.9.0"],
      probeResult: { ok: false },
    });
    await activateModuleVersion(casePrevious.fs, "lodnarb.test.mod", "0.9.0");
    expect(casePrevious.versions.has("0.9.0")).toBe(true);
    expect(casePrevious.removedVersions).toEqual([]);
  });

  it("keeps all three healthy versions listed when pointer.json is valid (Brief 108 A)", async () => {
    resetImageRecoveryForTests();
    mockNative.writeModulePointer.mockClear();
    mockNative.listInstalledOnDisk.mockResolvedValue([
      {
        id: "lodnarb.test.three",
        current: "0.1.2",
        previous: "0.1.1",
        versions: [
          { version: "0.1.0", manifestJson: makeManifestJson("lodnarb.test.three", "0.1.0"), sizeBytes: 100 },
          { version: "0.1.1", manifestJson: makeManifestJson("lodnarb.test.three", "0.1.1"), sizeBytes: 100 },
          { version: "0.1.2", manifestJson: makeManifestJson("lodnarb.test.three", "0.1.2"), sizeBytes: 100 },
        ],
      },
    ]);
    await useModuleHostStore.getState().load();
    const mod = useModuleHostStore.getState().registry.modules["lodnarb.test.three"];
    expect(mod?.currentVersion).toBe("0.1.2");
    expect(mod?.previousVersion).toBe("0.1.1");
    expect(Object.keys(mod?.versions ?? {}).sort()).toEqual(["0.1.0", "0.1.1", "0.1.2"]);
    expect(mockNative.writeModulePointer).not.toHaveBeenCalled();
  });

  it("picks newest healthy version and rewrites pointer when pointer.json is missing or broken (Brief 108 A)", async () => {
    resetImageRecoveryForTests();
    mockNative.writeModulePointer.mockClear();
    mockNative.listInstalledOnDisk.mockResolvedValue([
      {
        id: "lodnarb.test.noptr",
        current: null,
        previous: null,
        versions: [
          { version: "0.1.0", manifestJson: makeManifestJson("lodnarb.test.noptr", "0.1.0"), sizeBytes: 100 },
          { version: "0.10.0", manifestJson: makeManifestJson("lodnarb.test.noptr", "0.10.0"), sizeBytes: 100 },
          { version: "0.2.0", manifestJson: makeManifestJson("lodnarb.test.noptr", "0.2.0"), sizeBytes: 100 },
        ],
      },
      {
        id: "lodnarb.test.brokenptr",
        current: "9.9.9",
        previous: "0.1.0",
        versions: [
          { version: "0.1.0", manifestJson: makeManifestJson("lodnarb.test.brokenptr", "0.1.0"), sizeBytes: 100 },
          { version: "0.1.1", manifestJson: makeManifestJson("lodnarb.test.brokenptr", "0.1.1"), sizeBytes: 100 },
          { version: "0.1.2", manifestJson: "{not-json", sizeBytes: 100 },
        ],
      },
    ]);
    await useModuleHostStore.getState().load();
    const reg = useModuleHostStore.getState().registry;
    expect(reg.modules["lodnarb.test.noptr"]?.currentVersion).toBe("0.10.0");
    expect(reg.modules["lodnarb.test.noptr"]?.previousVersion).toBeNull();
    expect(Object.keys(reg.modules["lodnarb.test.noptr"]?.versions ?? {}).sort()).toEqual(["0.1.0", "0.10.0", "0.2.0"]);
    expect(mockNative.writeModulePointer).toHaveBeenCalledWith("lodnarb.test.noptr", "0.10.0", null);

    expect(reg.modules["lodnarb.test.brokenptr"]?.currentVersion).toBe("0.1.1");
    expect(reg.modules["lodnarb.test.brokenptr"]?.previousVersion).toBe("0.1.0");
    expect(Object.keys(reg.modules["lodnarb.test.brokenptr"]?.versions ?? {}).sort()).toEqual(["0.1.0", "0.1.1"]);
    expect(mockNative.writeModulePointer).toHaveBeenCalledWith("lodnarb.test.brokenptr", "0.1.1", "0.1.0");
  });

  it("keeps an interrupted install hidden when native omits it via .activating (Brief 108 A)", async () => {
    resetImageRecoveryForTests();
    mockNative.listInstalledOnDisk.mockResolvedValue([
      {
        id: "lodnarb.test.upgrade",
        current: "1.0.0",
        previous: null,
        versions: [
          { version: "1.0.0", manifestJson: makeManifestJson("lodnarb.test.upgrade", "1.0.0"), sizeBytes: 100 },
        ],
      },
    ]);
    await useModuleHostStore.getState().load();
    const mod = useModuleHostStore.getState().registry.modules["lodnarb.test.upgrade"];
    expect(mod?.currentVersion).toBe("1.0.0");
    expect(Object.keys(mod?.versions ?? {})).toEqual(["1.0.0"]);
  });
});

describe("Brief 103 #4: catalog remembers last answer time separately from list", () => {
  beforeEach(() => {
    for (const k of Object.keys(mockConfig)) delete mockConfig[k];
    mockGetConfig.mockReset().mockImplementation(async (key: string) => mockConfig[key] ?? null);
    mockSetConfig.mockReset().mockImplementation(async (key: string, value: string) => {
      mockConfig[key] = value;
    });
    mockNative.fetchCatalogText.mockReset();
    mockNative.listInstalledOnDisk.mockReset().mockResolvedValue([]);
    useModuleHostStore.setState({
      loaded: true,
      registry: createEmptyModuleRegistry(),
      catalogSources: createDefaultCatalogSources(),
      catalogCache: {},
      catalogErrors: {},
      catalogLastAnswerAt: {},
    } as never);
  });

  it("records last answer time on 404, empty list, lower revision, and HTTP error", async () => {
    // 1. 404 (not published yet)
    mockNative.fetchCatalogText.mockRejectedValue(
      Object.assign(new Error("HTTP 404"), { code: "MODULE_NOT_FOUND" }),
    );
    await useModuleHostStore.getState().checkCatalog();
    const state404 = useModuleHostStore.getState() as unknown as {
      catalogLastAnswerAt?: Record<string, number>;
    };
    expect(state404.catalogLastAnswerAt?.[OFFICIAL_SOURCE_ID]).toBeGreaterThan(0);

    // 2. Empty valid list (revision 1, 0 modules)
    useModuleHostStore.setState({ catalogLastAnswerAt: {} } as never);
    mockNative.fetchCatalogText.mockResolvedValue(
      JSON.stringify({
        schemaVersion: 1,
        id: OFFICIAL_SOURCE_ID,
        name: "LODNARB Official",
        revision: 1,
        updated: "2027-01-01T00:00:00Z",
        homepage: "",
        modules: [],
      }),
    );
    await useModuleHostStore.getState().checkCatalog();
    const stateEmpty = useModuleHostStore.getState() as unknown as {
      catalogLastAnswerAt?: Record<string, number>;
    };
    expect(stateEmpty.catalogLastAnswerAt?.[OFFICIAL_SOURCE_ID]).toBeGreaterThan(0);

    // 3. Lower revision than cached list
    useModuleHostStore.setState({
      catalogLastAnswerAt: {},
      catalogCache: {
        [OFFICIAL_SOURCE_ID]: {
          sourceId: OFFICIAL_SOURCE_ID,
          sourceUrl: OFFICIAL_CATALOG_URL,
          fetchedAt: 0,
          index: {
            schemaVersion: 1,
            id: OFFICIAL_SOURCE_ID,
            name: "LODNARB Official",
            revision: 5,
            updated: "2027-01-02T00:00:00Z",
            homepage: "",
            modules: [],
          },
        },
      },
    } as never);
    mockNative.fetchCatalogText.mockResolvedValue(
      JSON.stringify({
        schemaVersion: 1,
        id: OFFICIAL_SOURCE_ID,
        name: "LODNARB Official",
        revision: 2,
        updated: "2027-01-01T00:00:00Z",
        homepage: "",
        modules: [],
      }),
    );
    await useModuleHostStore.getState().checkCatalog();
    const stateLower = useModuleHostStore.getState() as unknown as {
      catalogLastAnswerAt?: Record<string, number>;
    };
    expect(stateLower.catalogLastAnswerAt?.[OFFICIAL_SOURCE_ID]).toBeGreaterThan(0);
    expect(useModuleHostStore.getState().catalogCache[OFFICIAL_SOURCE_ID]?.index.revision).toBe(5);

    // 4. Server HTTP error (MODULE_DOWNLOAD_FAILED)
    useModuleHostStore.setState({ catalogLastAnswerAt: {} } as never);
    mockNative.fetchCatalogText.mockRejectedValue(
      Object.assign(new Error("Server returned HTTP 500"), { code: "MODULE_DOWNLOAD_FAILED" }),
    );
    await useModuleHostStore.getState().checkCatalog();
    const stateErr = useModuleHostStore.getState() as unknown as {
      catalogLastAnswerAt?: Record<string, number>;
    };
    expect(stateErr.catalogLastAnswerAt?.[OFFICIAL_SOURCE_ID]).toBeGreaterThan(0);
  });

  it("does NOT record last answer time on offline or timeout, and persists across load()", async () => {
    mockNative.fetchCatalogText.mockRejectedValue(
      Object.assign(new Error("No network"), { code: "MODULE_OFFLINE" }),
    );
    await useModuleHostStore.getState().checkCatalog();
    let s = useModuleHostStore.getState() as unknown as {
      catalogLastAnswerAt?: Record<string, number>;
    };
    expect(s.catalogLastAnswerAt?.[OFFICIAL_SOURCE_ID] ?? 0).toBe(0);
    expect(useModuleHostStore.getState().catalogErrors[OFFICIAL_SOURCE_ID]).toBe(t("modules.catalog.offline"));

    mockNative.fetchCatalogText.mockRejectedValue(
      Object.assign(new Error("Timed out"), { code: "MODULE_TIMEOUT" }),
    );
    await useModuleHostStore.getState().checkCatalog();
    s = useModuleHostStore.getState() as unknown as {
      catalogLastAnswerAt?: Record<string, number>;
    };
    expect(s.catalogLastAnswerAt?.[OFFICIAL_SOURCE_ID] ?? 0).toBe(0);

    // Answer arrives -> persisted across reload
    mockNative.fetchCatalogText.mockRejectedValue(
      Object.assign(new Error("HTTP 404"), { code: "MODULE_NOT_FOUND" }),
    );
    await useModuleHostStore.getState().checkCatalog();
    const savedAt = (useModuleHostStore.getState() as unknown as {
      catalogLastAnswerAt?: Record<string, number>;
    }).catalogLastAnswerAt?.[OFFICIAL_SOURCE_ID] ?? 0;
    expect(savedAt).toBeGreaterThan(0);

    useModuleHostStore.setState({ catalogLastAnswerAt: {} } as never);
    await useModuleHostStore.getState().load();
    const reloaded = (useModuleHostStore.getState() as unknown as {
      catalogLastAnswerAt?: Record<string, number>;
    }).catalogLastAnswerAt?.[OFFICIAL_SOURCE_ID] ?? 0;
    expect(reloaded).toBe(savedAt);

    expect(typeof (catalogMod as { isServerAnswerCatalogError?: unknown }).isServerAnswerCatalogError).toBe("function");
  });
});
