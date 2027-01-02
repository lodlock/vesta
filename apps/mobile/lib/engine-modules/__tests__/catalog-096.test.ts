// Brief 096: Failing-first tests for C1-C10 on module-catalog (fake server only, never real network).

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
  listGalleryFiles: jest.fn(async () => []),
  isModelVerified: jest.fn(async () => false),
  fetchCatalogText: jest.fn(),
  downloadPackage: jest.fn(),
  removeDownloadedPackage: jest.fn(async () => undefined),
  installLodmodFromUri: jest.fn(),
  removeStaging: jest.fn(async () => undefined),
};

jest.mock("../../native/module-host", () => ({
  lodnarbModuleHostNative: () => mockNative,
  subscribeModelTransferProgress: () => () => undefined,
  subscribeModuleCancelAction: () => () => undefined,
  subscribeModuleProgress: () => () => undefined,
}));

/* eslint-disable import/first */
import realAudioExplore from "./fixtures/module-audio-tools.explore.json";
import { t } from "../../strings";
import * as catalogModule from "../catalog";
import {
  CATALOG_CACHE_CONFIG_KEY,
  CATALOG_SOURCES_CONFIG_KEY,
  OFFICIAL_CATALOG_URL,
  OFFICIAL_SOURCE_ID,
  checkCatalogModuleStatus,
  createDefaultCatalogSources,
  parseExploreDetails,
  type CatalogModuleEntry,
  type CatalogRelease,
  type CatalogSource,
} from "../catalog";
import { createEmptyModuleRegistry, recordInstalledVersion } from "../registry";
import { useModuleHostStore } from "../store";
/* eslint-enable import/first */

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

function rel(over: Partial<CatalogRelease> = {}): CatalogRelease {
  return {
    version: "1.0.0",
    channel: "stable",
    runtime: "native-engine",
    packageUrl: "https://example.invalid/mod-1.0.0.lodmod",
    sizeBytes: 512,
    sha256: SHA_A,
    minHostVersion: "0.4.0",
    abiMajor: 2,
    dependencies: [],
    models: [],
    permissions: [],
    notes: "ok",
    ...over,
  };
}

function entry(over: Partial<CatalogModuleEntry> = {}): CatalogModuleEntry {
  return {
    id: "lodnarb.audio.tools",
    name: "Audio Tools",
    shortDescription: "Audio tools.",
    category: "Audio & Music",
    tags: ["audio"],
    publisherName: "Example",
    license: "MIT",
    exploreUrl: "https://example.invalid/audio/lodnarb.explore.json",
    exploreSha256: SHA_B,
    releases: [rel()],
    ...over,
  };
}

beforeEach(() => {
  for (const k of Object.keys(mockConfig)) delete mockConfig[k];
  mockGetConfig.mockReset().mockImplementation(async (key: string) => mockConfig[key] ?? null);
  mockSetConfig.mockReset().mockImplementation(async (key: string, value: string) => {
    mockConfig[key] = value;
  });
  mockNative.fetchCatalogText.mockReset();
  mockNative.downloadPackage.mockReset();
  mockNative.removeDownloadedPackage.mockReset().mockResolvedValue(undefined);
  mockNative.installLodmodFromUri.mockReset();
  mockNative.removeStaging.mockReset().mockResolvedValue(undefined);
  mockNative.listInstalledOnDisk.mockReset().mockResolvedValue([]);
  mockNative.listGalleryFiles.mockReset().mockResolvedValue([]);
  useModuleHostStore.setState({
    loaded: true,
    registry: createEmptyModuleRegistry(),
    catalogSources: createDefaultCatalogSources(),
    catalogCache: {},
    catalogErrors: {},
    lastError: null,
    pendingInspection: null,
  });
});

describe("Brief 096 C1 & C2: real category display text and real explore file format", () => {
  it("C1: does not treat free-text category like 'Audio & Music' as an unsupported kind", () => {
    const official = createDefaultCatalogSources()[0]!;
    const status = checkCatalogModuleStatus(entry({ category: "Audio & Music" }), official, createEmptyModuleRegistry(), {
      hostVersion: "0.4.1",
      abiMajor: 2,
    });
    expect(status.state).toBe("not_installed");
    expect(status.compatibility?.runnable).toBe(true);
    expect(status.compatibility?.blockers).toEqual([]);
  });

  it("C2: parses the real module-audio-tools lodnarb.explore.json (0.1.0-draft) accurately", () => {
    const details = parseExploreDetails(realAudioExplore) as ReturnType<typeof parseExploreDetails> & {
      permissionInfo?: { requested: string[]; networkClass: string | null; storageAccess: string | null };
      resources?: { cpuRequired?: boolean; gpuRequired?: boolean; npuRequired?: boolean };
      signingInfo?: { algorithm: string | null; publisherKeyId: string | null };
    };
    expect(details.license).toBe("MIT");
    expect(details.permissionInfo?.networkClass).toBe("none");
    expect(details.permissionInfo?.storageAccess).toBe("saf-uri-only");
    expect(details.resources?.cpuRequired).toBe(true);
    expect(details.resources?.npuRequired).toBe(false);
    expect(details.signingInfo?.algorithm).toBeNull();
    expect(details.knownIssues.length).toBeGreaterThan(0);
    expect(details.description).toContain("WAV");
  });
});

describe("Brief 096 C3-C10: release selection, revisions, source URL matching, cleanup, errors, store checks", () => {
  it("C3: picks newest runnable release, mentions newer incompatible one, and gates beta/experimental", () => {
    const official = createDefaultCatalogSources()[0]!;
    const e = entry({
      releases: [
        rel({ version: "3.0.0", channel: "experimental", runtime: "native-engine" }),
        rel({ version: "2.5.0", channel: "beta", runtime: "native-engine" }),
        rel({ version: "2.0.0", channel: "stable", abiMajor: 9 }),
        rel({ version: "1.2.0", channel: "stable", abiMajor: 2 }),
      ],
    });
    // Default (stable only): offers 1.2.0 and mentions 2.0.0 as newer incompatible.
    const stableStatus = checkCatalogModuleStatus(e, official, createEmptyModuleRegistry(), {
      hostVersion: "0.4.1",
      abiMajor: 2,
    }) as ReturnType<typeof checkCatalogModuleStatus> & {
      newerIncompatible?: { release: CatalogRelease; blockers: readonly string[] } | null;
    };
    expect(stableStatus.state).toBe("not_installed");
    expect(stableStatus.latestRelease?.version).toBe("1.2.0");
    expect(stableStatus.newerIncompatible?.release.version).toBe("2.0.0");

    // Opt-in to prerelease: offers 3.0.0.
    const preStatus = checkCatalogModuleStatus(e, official, createEmptyModuleRegistry(), {
      hostVersion: "0.4.1",
      abiMajor: 2,
      includePrerelease: true,
    } as Parameters<typeof checkCatalogModuleStatus>[3]);
    expect(preStatus.latestRelease?.version).toBe("3.0.0");
  });

  it("C4: higher built-in catalog revision replaces an older cached official catalog", () => {
    const choose = (catalogModule as {
      pickHigherCatalogRecord?: (
        existing: { sourceId: string; sourceUrl: string; fetchedAt: number; index: { revision: number } } | null,
        candidate: { revision: number },
      ) => boolean;
    }).pickHigherCatalogRecord ?? catalogModule.shouldReplaceCachedCatalog;
    expect(
      choose(
        {
          sourceId: OFFICIAL_SOURCE_ID,
          sourceUrl: OFFICIAL_CATALOG_URL,
          fetchedAt: 100,
          index: { schemaVersion: 1, id: OFFICIAL_SOURCE_ID, name: "LODNARB Official", revision: 0, updated: "", homepage: "", modules: [] },
        },
        { schemaVersion: 1, id: OFFICIAL_SOURCE_ID, name: "LODNARB Official", revision: 2, updated: "", homepage: "", modules: [] },
      ),
    ).toBe(true);
  });

  it("C5: checking an equal revision keeps the list but updates fetchedAt", async () => {
    const cachedIndex = {
      schemaVersion: 1 as const,
      id: OFFICIAL_SOURCE_ID,
      name: "LODNARB Official",
      revision: 3,
      updated: "2027-01-01T00:00:00Z",
      homepage: "",
      modules: [entry()],
    };
    useModuleHostStore.setState({
      catalogCache: {
        [OFFICIAL_SOURCE_ID]: {
          sourceId: OFFICIAL_SOURCE_ID,
          sourceUrl: OFFICIAL_CATALOG_URL,
          fetchedAt: 1000,
          index: cachedIndex,
        },
      },
    });
    mockNative.fetchCatalogText.mockResolvedValue(JSON.stringify(cachedIndex));
    await useModuleHostStore.getState().checkCatalog();
    const updated = useModuleHostStore.getState().catalogCache[OFFICIAL_SOURCE_ID]!;
    expect(updated.index.revision).toBe(3);
    expect(updated.fetchedAt).toBeGreaterThan(1000);
  });

  it("C6: matches installed source by normalized URL even after removing and re-adding the source", () => {
    const readdedSource: CatalogSource = {
      id: "community-99999",
      name: "Community Repo",
      url: "https://EXAMPLE.INVALID/catalog.json/",
      enabled: true,
      isOfficial: false,
    };
    const reg = recordInstalledVersion(createEmptyModuleRegistry(), {
      id: "lodnarb.audio.tools",
      version: "1.0.0",
      kind: "audio",
      sizeBytes: 100,
      licenseSpdx: "MIT",
      trustState: "unsigned",
      packageSha256: SHA_A,
      entryLibrary: "lib/a.so",
      loadOrder: [],
      modelsNeeded: [],
      sourceId: "community-11111",
      sourceName: "Old Name",
      sourceUrl: "https://example.invalid/catalog.json",
    } as Parameters<typeof recordInstalledVersion>[1]);
    const status = checkCatalogModuleStatus(
      entry({ releases: [rel({ version: "2.0.0" })] }),
      readdedSource,
      reg,
      { hostVersion: "0.4.1", abiMajor: 2 },
    );
    expect(status.state).toBe("update_available");
  });

  it("C8: maps native Android error codes to our own strings without leaking hostnames", async () => {
    const err = Object.assign(new Error("Unable to resolve host \"secret.internal.host\": No address"), {
      code: "MODULE_OFFLINE",
    });
    mockNative.fetchCatalogText.mockRejectedValue(err);
    await useModuleHostStore.getState().checkCatalog();
    const msg = useModuleHostStore.getState().catalogErrors[OFFICIAL_SOURCE_ID] ?? "";
    expect(msg).toBe(t("modules.catalog.offline"));
    expect(msg).not.toContain("secret.internal.host");

    const timeoutErr = Object.assign(new Error("connect timed out to 10.0.0.5"), {
      code: "MODULE_TIMEOUT",
    });
    mockNative.fetchCatalogText.mockRejectedValue(timeoutErr);
    await useModuleHostStore.getState().checkCatalog();
    expect(useModuleHostStore.getState().catalogErrors[OFFICIAL_SOURCE_ID]).toBe(t("modules.catalog.timeout"));
  });

  it("C9: never overwrites stored sources after a failed read", async () => {
    const existing = JSON.stringify([
      ...createDefaultCatalogSources(),
      { id: "community-1", name: "User Source", url: "https://user.invalid/catalog.json", enabled: true, isOfficial: false },
    ]);
    mockConfig[CATALOG_SOURCES_CONFIG_KEY] = existing;
    mockGetConfig.mockImplementation(async (key: string) => {
      if (key === CATALOG_SOURCES_CONFIG_KEY) throw new Error("sqlite busy");
      return mockConfig[key] ?? null;
    });

    await useModuleHostStore.getState().load();
    expect((useModuleHostStore.getState() as { catalogSourcesReadFailed?: boolean }).catalogSourcesReadFailed).toBe(true);

    const addRes = await useModuleHostStore.getState().addCatalogSource("New", "https://new.invalid/catalog.json");
    expect(addRes.ok).toBe(false);
    await useModuleHostStore.getState().restoreDefaultCatalogSources();
    expect(mockConfig[CATALOG_SOURCES_CONFIG_KEY]).toBe(existing);
    expect(mockSetConfig).not.toHaveBeenCalledWith(CATALOG_SOURCES_CONFIG_KEY, expect.anything());
  });

  it("C7 & C10: store-level package download with another id rejects, clears pending, and deletes cached package", async () => {
    const official = createDefaultCatalogSources()[0]!;
    const e = entry({ id: "lodnarb.expected.mod" });
    const r = rel({ version: "1.0.0", sizeBytes: 512, sha256: SHA_A });
    mockNative.downloadPackage.mockResolvedValue({
      bytes: 512,
      sha256: SHA_A,
      path: `/cache/catalog-downloads/${SHA_A}.lodmod`,
    });
    mockNative.installLodmodFromUri.mockResolvedValue({
      id: "lodnarb.wrong.mod",
      version: "1.0.0",
      entryLibrary: "lib/x.so",
      loadOrder: [],
      licenseSpdx: "MIT",
      totalBytes: 512,
      packageSha256: SHA_A,
      manifestJson: JSON.stringify({
        schemaVersion: 1,
        id: "lodnarb.wrong.mod",
        version: "1.0.0",
        abiMajor: 2,
        abiMinor: 1,
        entryLibrary: "lib/x.so",
        loadOrder: [],
        modalities: ["audio"],
        backends: ["cpu"],
        licenseSpdx: "MIT",
        licenseFile: "LICENSE",
        minRamBytes: 1024,
        requiresExclusiveHtp: false,
        files: [
          { path: "lib/x.so", sha256: SHA_A, sizeBytes: 10, isLibrary: true, ptLoadAlign: 16384 },
          { path: "LICENSE", sha256: SHA_B, sizeBytes: 4, isLibrary: false },
        ],
      }),
    });

    const ok = await useModuleHostStore.getState().downloadCatalogPackage(official, e, r);
    expect(ok).toBe(false);
    expect(useModuleHostStore.getState().pendingInspection).toBeNull();
    expect(useModuleHostStore.getState().pendingCatalogInstall).toBeNull();
    expect(useModuleHostStore.getState().lastError).toContain("lodnarb.wrong.mod");
    expect(mockNative.removeStaging).toHaveBeenCalledWith("lodnarb.wrong.mod", "1.0.0");
    expect(mockNative.removeDownloadedPackage).toHaveBeenCalledWith(`${SHA_A}.lodmod`);
  });
});

// Keep CATALOG_CACHE_CONFIG_KEY referenced so unused-import lint stays quiet.
void CATALOG_CACHE_CONFIG_KEY;
