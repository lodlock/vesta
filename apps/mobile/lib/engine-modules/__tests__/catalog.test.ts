// Brief 095: Offline-first module catalog tests using a fake server (never real network).

const mockConfig: Record<string, string> = {};
jest.mock("../../storage/database", () => ({
  getConfig: jest.fn(async (key: string) => mockConfig[key] ?? null),
  setConfig: jest.fn(async (key: string, value: string) => {
    mockConfig[key] = value;
  }),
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
import { sha256Utf8 } from "../../crypto/sha256";
import { t } from "../../strings";
import {
  CATALOG_MAX_EXPLORE_BYTES,
  CATALOG_MAX_INDEX_BYTES,
  CATALOG_USER_AGENT,
  CatalogError,
  OFFICIAL_CATALOG_URL,
  OFFICIAL_SOURCE_ID,
  checkCatalogModuleStatus,
  checkReleaseCompatibility,
  createDefaultCatalogSources,
  fetchCatalogIndex,
  fetchExploreDetails,
  normalizeCatalogDependencies,
  parseCatalogIndex,
  resolveCatalogTrust,
  serializeCatalogDependency,
  shouldReplaceCachedCatalog,
  validateSourceUrl,
  verifyDownloadedPackageMatchesEntry,
  type CatalogIndex,
  type CatalogModuleEntry,
  type CatalogRelease,
  type CatalogSource,
} from "../catalog";
import { createEmptyModuleRegistry, recordInstalledVersion } from "../registry";
import { useModuleHostStore } from "../store";
/* eslint-enable import/first */

const SHA_PKG = "a".repeat(64);
const SHA_EXP = "b".repeat(64);

function makeRelease(over: Partial<CatalogRelease> = {}): CatalogRelease {
  return {
    version: "1.0.0",
    channel: "stable",
    runtime: "native-engine",
    packageUrl: "https://example.invalid/mod-1.0.0.lodmod",
    sizeBytes: 1024,
    sha256: SHA_PKG,
    minHostVersion: "0.4.0",
    abiMajor: 2,
    dependencies: [],
    models: [],
    permissions: [],
    notes: "Initial release.",
    ...over,
  };
}

function makeEntry(over: Partial<CatalogModuleEntry> = {}): CatalogModuleEntry {
  return {
    id: "lodnarb.image.demo",
    name: "Demo Image",
    shortDescription: "Sample image engine.",
    category: "image",
    tags: ["image"],
    publisherName: "LODNARB Official", // spoofed publisher name must NOT grant Official!
    license: "MIT",
    exploreUrl: "https://example.invalid/demo/lodnarb.explore.json",
    exploreSha256: SHA_EXP,
    releases: [makeRelease()],
    ...over,
  };
}

function makeIndex(over: Partial<CatalogIndex> = {}): CatalogIndex {
  return {
    schemaVersion: 1,
    id: OFFICIAL_SOURCE_ID,
    name: "LODNARB Official",
    revision: 1,
    updated: "2027-01-01T00:00:00Z",
    homepage: "https://example.invalid",
    modules: [makeEntry()],
    ...over,
  };
}

function fakeResponse(opts: {
  status?: number;
  url?: string;
  body?: string;
  contentType?: string;
  contentLength?: number;
}): Response {
  const body = opts.body ?? "";
  const headers = new Map<string, string>();
  if (opts.contentType) headers.set("content-type", opts.contentType);
  if (opts.contentLength !== undefined) headers.set("content-length", String(opts.contentLength));
  return {
    ok: (opts.status ?? 200) >= 200 && (opts.status ?? 200) < 300,
    status: opts.status ?? 200,
    url: opts.url ?? OFFICIAL_CATALOG_URL,
    headers: {
      get: (k: string) => headers.get(k.toLowerCase()) ?? null,
    },
    text: async () => body,
    arrayBuffer: async () => new TextEncoder().encode(body).buffer,
  } as unknown as Response;
}

beforeEach(() => {
  for (const k of Object.keys(mockConfig)) delete mockConfig[k];
  mockNative.fetchCatalogText.mockReset();
  mockNative.downloadPackage.mockReset();
  mockNative.installLodmodFromUri.mockReset();
  mockNative.listInstalledOnDisk.mockReset().mockResolvedValue([]);
  mockNative.listGalleryFiles.mockReset().mockResolvedValue([]);
  useModuleHostStore.setState({
    loaded: false,
    registry: createEmptyModuleRegistry(),
    lastError: null,
    pendingInspection: null,
  });
});

describe("Brief 095: catalog schema, dependencies, revision, trust, compatibility", () => {
  it("parses catalog.json schemaVersion 1, ignores unknown fields, and refuses unknown schemaVersion", () => {
    const parsed = parseCatalogIndex({
      ...makeIndex(),
      extraTopLevel: 42,
      modules: [{ ...makeEntry(), futureField: "ignored" }],
    });
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.modules).toHaveLength(1);

    expect(() => parseCatalogIndex({ ...makeIndex(), schemaVersion: 99 })).toThrow(CatalogError);
    try {
      parseCatalogIndex({ ...makeIndex(), schemaVersion: 99 });
    } catch (err) {
      expect((err as CatalogError).code).toBe("unsupported_schema");
      expect((err as CatalogError).message).toMatch(/update/i);
    }
  });

  it("reads both legacy dependency forms and writes only the canonical form", () => {
    const legacyA = { id: "dep.alpha", capabilities: ["cap.a"], versionRange: "^1.0.0", reason: "Need alpha" };
    const legacyB = {
      moduleId: "dep.beta",
      requiredCapabilities: ["cap.req"],
      optionalCapabilities: ["cap.opt"],
      required: false,
      reason: "Optional beta",
    };
    const norm = normalizeCatalogDependencies([legacyA, legacyB]);
    expect(norm).toEqual([
      {
        moduleId: "dep.alpha",
        versionRange: "^1.0.0",
        required: true,
        capabilities: ["cap.a"],
        reason: "Need alpha",
      },
      {
        moduleId: "dep.beta",
        versionRange: "*",
        required: false,
        capabilities: ["cap.req", "cap.opt"],
        reason: "Optional beta",
      },
    ]);
    const written = serializeCatalogDependency(norm[0]!);
    expect(Object.keys(written).sort()).toEqual(["capabilities", "moduleId", "reason", "required", "versionRange"]);
    expect("id" in written).toBe(false);
    expect("requiredCapabilities" in written).toBe(false);
  });

  it("never replaces a cached catalog with a lower revision from the same source", () => {
    const existing = { sourceId: OFFICIAL_SOURCE_ID, sourceUrl: OFFICIAL_CATALOG_URL, fetchedAt: 10, index: makeIndex({ revision: 5 }) };
    expect(shouldReplaceCachedCatalog(existing, makeIndex({ revision: 4 }))).toBe(false);
    expect(shouldReplaceCachedCatalog(existing, makeIndex({ revision: 5 }))).toBe(false);
    expect(shouldReplaceCachedCatalog(existing, makeIndex({ revision: 6 }))).toBe(true);
    expect(shouldReplaceCachedCatalog(null, makeIndex({ revision: 0 }))).toBe(true);
  });

  it("grants Official only from LODNARB's own source, never from module claims; unsigned without key", () => {
    const communitySource: CatalogSource = {
      id: "community-1",
      name: "Bob's Repo",
      url: "https://example.invalid/bob/catalog.json",
      enabled: true,
      isOfficial: false,
    };
    const spoofedOfficialClaim = { ...communitySource, isOfficial: true };
    const trustCommunity = resolveCatalogTrust(makeRelease(), spoofedOfficialClaim, []);
    expect(trustCommunity.isOfficial).toBe(false);
    expect(trustCommunity.sourceLabel).toBe("Bob's Repo");
    expect(trustCommunity.trustState).toBe("unsigned");

    const official = createDefaultCatalogSources()[0]!;
    const trustOfficial = resolveCatalogTrust(makeRelease(), official, []);
    expect(trustOfficial.isOfficial).toBe(true);
    expect(trustOfficial.trustState).toBe("unsigned");
  });

  it("marks unknown runtime and ABI/host mismatch incompatible; treats memory and unknown chip as warnings", () => {
    const badRuntime = checkReleaseCompatibility(makeRelease({ runtime: "typescript-mini" }), { hostVersion: "0.4.1", abiMajor: 2 });
    expect(badRuntime.runnable).toBe(false);
    expect(badRuntime.blockers.join(" ")).toContain(t("modules.catalog.unsupportedRuntime"));

    const badAbi = checkReleaseCompatibility(makeRelease({ abiMajor: 9 }), { hostVersion: "0.4.1", abiMajor: 2 });
    expect(badAbi.runnable).toBe(false);

    const warnOnly = checkReleaseCompatibility(
      makeRelease({ chip: "SM9999", minRamBytes: 12 * 1024 ** 3 }),
      { hostVersion: "0.4.1", abiMajor: 2, chip: "SM8850", availableRamBytes: 4 * 1024 ** 3 },
    );
    expect(warnOnly.runnable).toBe(true);
    expect(warnOnly.warnings.length).toBeGreaterThanOrEqual(2);
  });

  it("offers updates only from the same source and flags same id from another source or file", () => {
    const official = createDefaultCatalogSources()[0]!;
    const other: CatalogSource = { id: "other", name: "Other", url: "https://other.invalid/catalog.json", enabled: true, isOfficial: false };
    const reg = recordInstalledVersion(createEmptyModuleRegistry(), {
      id: "lodnarb.image.demo",
      version: "1.0.0",
      kind: "image",
      sizeBytes: 100,
      licenseSpdx: "MIT",
      trustState: "unsigned",
      packageSha256: SHA_PKG,
      entryLibrary: "lib/a.so",
      loadOrder: [],
      modelsNeeded: [],
      sourceId: OFFICIAL_SOURCE_ID,
      sourceName: "LODNARB Official",
    });
    const entryV2 = makeEntry({ releases: [makeRelease({ version: "2.0.0" })] });
    expect(checkCatalogModuleStatus(entryV2, official, reg, { hostVersion: "0.4.1", abiMajor: 2 }).state).toBe("update_available");
    expect(checkCatalogModuleStatus(entryV2, other, reg, { hostVersion: "0.4.1", abiMajor: 2 }).state).toBe("other_source");

    const fileReg = recordInstalledVersion(createEmptyModuleRegistry(), {
      ...reg.modules["lodnarb.image.demo"]!.versions["1.0.0"]!,
      sourceId: null,
    });
    expect(checkCatalogModuleStatus(entryV2, official, fileReg, { hostVersion: "0.4.1", abiMajor: 2 }).state).toBe("other_source");
  });

  it("verifies downloaded package id, version, size, and SHA-256 match the catalog entry", () => {
    const entry = makeEntry();
    const rel = makeRelease({ version: "1.0.0", sizeBytes: 1024, sha256: SHA_PKG });
    expect(() =>
      verifyDownloadedPackageMatchesEntry(entry, rel, { id: "lodnarb.other.id", version: "1.0.0" }, SHA_PKG, 1024),
    ).toThrow(CatalogError);
    expect(() =>
      verifyDownloadedPackageMatchesEntry(entry, rel, { id: entry.id, version: "9.9.9" }, SHA_PKG, 1024),
    ).toThrow(CatalogError);
    expect(() =>
      verifyDownloadedPackageMatchesEntry(entry, rel, { id: entry.id, version: "1.0.0" }, "f".repeat(64), 1024),
    ).toThrow(CatalogError);
    expect(() =>
      verifyDownloadedPackageMatchesEntry(entry, rel, { id: entry.id, version: "1.0.0" }, SHA_PKG, 1024),
    ).not.toThrow();
  });
});

describe("Brief 095: fake-server fetch checks and offline-first store", () => {
  it("refuses non-https URLs, redirects to http, 404, HTML, offline, too large, and wrong explore hash", async () => {
    expect(() => validateSourceUrl("http://example.invalid/catalog.json")).toThrow(CatalogError);
    const official = createDefaultCatalogSources()[0]!;

    // 404 -> friendly "No modules have been published there yet"
    await expect(
      fetchCatalogIndex(official, { fetchFn: async () => fakeResponse({ status: 404, body: "Not Found" }) }),
    ).rejects.toThrow(/No modules have been published there yet/i);

    // Offline
    await expect(
      fetchCatalogIndex(official, { fetchFn: async () => { throw new Error("Network request failed"); } }),
    ).rejects.toMatchObject({ code: "offline" });

    // HTML instead of JSON
    await expect(
      fetchCatalogIndex(official, {
        fetchFn: async () => fakeResponse({ contentType: "text/html", body: "<!doctype html><html>login</html>" }),
      }),
    ).rejects.toMatchObject({ code: "html_response" });

    // Redirect to http
    await expect(
      fetchCatalogIndex(official, {
        fetchFn: async () => fakeResponse({ url: "http://evil.invalid/catalog.json", body: JSON.stringify(makeIndex()) }),
      }),
    ).rejects.toMatchObject({ code: "http_required" });

    // Index > 2 MB
    await expect(
      fetchCatalogIndex(official, {
        fetchFn: async () => fakeResponse({ contentLength: CATALOG_MAX_INDEX_BYTES + 1, body: "{}" }),
      }),
    ).rejects.toMatchObject({ code: "too_large" });

    // Verify fixed User-Agent "LODNARB" and no cookies/credentials
    let seenHeaders: Record<string, string> = {};
    let seenCredentials: string | undefined;
    const valid = await fetchCatalogIndex(official, {
      fetchFn: async (_url, init) => {
        seenHeaders = (init?.headers ?? {}) as Record<string, string>;
        seenCredentials = init?.credentials;
        return fakeResponse({ contentType: "application/json", body: JSON.stringify(makeIndex()) });
      },
    });
    expect(valid.revision).toBe(1);
    expect(seenHeaders["User-Agent"]).toBe(CATALOG_USER_AGENT);
    expect(seenCredentials).toBe("omit");

    // Explore file > 1 MB and wrong SHA-256
    const exploreBody = JSON.stringify({ description: "Hello", dependencies: [{ id: "d1", capabilities: ["c1"] }] });
    const goodSha = sha256Utf8(exploreBody);
    await expect(
      fetchExploreDetails(makeEntry({ exploreSha256: "0".repeat(64) }), {
        fetchFn: async () => fakeResponse({ contentType: "application/json", body: exploreBody }),
      }),
    ).rejects.toMatchObject({ code: "hash_mismatch" });

    await expect(
      fetchExploreDetails(makeEntry({ exploreSha256: goodSha }), {
        fetchFn: async () => fakeResponse({ contentLength: CATALOG_MAX_EXPLORE_BYTES + 1, body: exploreBody }),
      }),
    ).rejects.toMatchObject({ code: "too_large" });

    const exp = await fetchExploreDetails(makeEntry({ exploreSha256: goodSha }), {
      fetchFn: async () => fakeResponse({ contentType: "application/json", body: exploreBody }),
    });
    expect(exp.dependencies[0]?.moduleId).toBe("d1");
  });

  it("never goes online during load() without a user tap", async () => {
    const fetchSpy = jest.spyOn(global, "fetch");
    await useModuleHostStore.getState().load();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockNative.fetchCatalogText).not.toHaveBeenCalled();
    expect(mockNative.downloadPackage).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});
