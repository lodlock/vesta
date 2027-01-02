// Installing, switching and removing a module must never use Expo's file library to change files:
// outside `files` and `cache` it refuses every path that does not exist yet (BUGS #191).

const mockConfig: Record<string, string> = {};
jest.mock("../../storage/database", () => ({
  getConfig: jest.fn(async (key: string) => mockConfig[key] ?? null),
  setConfig: jest.fn(async (key: string, value: string) => {
    mockConfig[key] = value;
  }),
  deleteConfig: jest.fn(async () => undefined),
}));

jest.mock("../../diagnostics/event-log", () => ({
  ...jest.requireActual("../../diagnostics/event-log"),
  emit: jest.fn(),
}));

jest.mock("expo-file-system/legacy", () => {
  const refuse = (what: string) => jest.fn(async (path: unknown) => {
    throw new Error(`${what}: Location '${JSON.stringify(path)}' isn't writable.`);
  });
  return {
    documentDirectory: "file:///docs/",
    getInfoAsync: refuse("getInfoAsync"),
    readAsStringAsync: refuse("readAsStringAsync"),
    makeDirectoryAsync: refuse("makeDirectoryAsync"),
    writeAsStringAsync: refuse("writeAsStringAsync"),
    moveAsync: refuse("moveAsync"),
    deleteAsync: refuse("deleteAsync"),
  };
});

const mockDisk = { staged: new Set<string>(), versions: new Set<string>(), pointer: { current: null, previous: null } as { current: string | null; previous: string | null } };
let mockHealthy = true;
const mockNative = {
  promoteStaging: jest.fn(async (_id: string, version: string) => {
    if (!mockDisk.staged.delete(version)) throw new Error("Nothing is staged for this version.");
    mockDisk.versions.add(version);
  }),
  hasModuleVersion: jest.fn(async (_id: string, version: string) => mockDisk.versions.has(version)),
  writeModulePointer: jest.fn(async (_id: string, current: string | null, previous: string | null) => {
    mockDisk.pointer = { current, previous };
  }),
  readModulePointer: jest.fn(async () => mockDisk.pointer),
  removeStaging: jest.fn(async (_id: string, version: string) => {
    mockDisk.staged.delete(version);
  }),
  removeModuleVersion: jest.fn(async (_id: string, version: string) => {
    mockDisk.versions.delete(version);
  }),
  probeHealth: jest.fn(async () => (mockHealthy ? { ok: true } : { ok: false, error: "does not start" })),
};

jest.mock("../../native/module-host", () => ({
  lodnarbModuleHostNative: () => mockNative,
  subscribeModelTransferProgress: () => () => undefined,
  subscribeModuleCancelAction: () => () => undefined,
  subscribeModuleProgress: () => () => undefined,
}));

/* eslint-disable import/first */
import { createEmptyModuleRegistry, removedVersionsText } from "../registry";
import { t } from "../../strings";
import { useModuleHostStore } from "../store";
/* eslint-enable import/first */

const ID = "lodnarb.test.pattern";

function stage(version: string) {
  mockDisk.staged.add(version);
  useModuleHostStore.setState({
    modulesRoot: "/data/user/0/com.postcog.lodnarb/no_backup/modules",
    pendingInspection: {
      ok: true,
      manifest: {
        id: ID, version, kind: "image", modalities: ["image"], backends: ["cpu"], entryLibrary: "lib/a.so",
        loadOrder: [], licenseSpdx: "MIT", minRamBytes: 1, requiresExclusiveHtp: false, files: [],
      },
      manifestJson: "{}", packageSha256: version.padEnd(64, "0"), trustState: "unsigned", requiresWarning: true,
      totalBytes: 1, files: new Map(),
    } as never,
  });
  return useModuleHostStore.getState().confirmInstallPending(true);
}

describe("module files outside Expo's folders", () => {
  beforeEach(() => {
    mockDisk.staged.clear();
    mockDisk.versions.clear();
    mockDisk.pointer = { current: null, previous: null };
    mockHealthy = true;
    useModuleHostStore.setState({ registry: createEmptyModuleRegistry() });
  });

  it("installs two versions, goes back to the first, and keeps the disk and the list in step", async () => {
    expect(await stage("1.0.0")).toMatchObject({ ok: true });
    expect(await stage("2.0.0")).toMatchObject({ ok: true });
    expect(mockDisk.pointer).toEqual({ current: "2.0.0", previous: "1.0.0" });
    const versions = removedVersionsText(useModuleHostStore.getState().registry.modules[ID]!);
    expect(t("modules.removeBody", { id: ID, versions })).toBe(`Remove ${ID} (1.0.0, 2.0.0) from this phone?`);
    expect(await useModuleHostStore.getState().rollback(ID)).toMatchObject({ ok: true });
    expect(mockDisk.pointer).toEqual({ current: "1.0.0", previous: "2.0.0" });
    expect(useModuleHostStore.getState().registry.modules[ID]?.currentVersion).toBe("1.0.0");
  });

  it("keeps the old version when the new one does not start", async () => {
    await stage("1.0.0");
    mockHealthy = false;
    expect(await stage("2.0.0")).toMatchObject({ ok: false, rolledBack: true });
    expect(mockDisk.pointer.current).toBe("1.0.0");
    expect(useModuleHostStore.getState().registry.modules[ID]?.currentVersion).toBe("1.0.0");
  });
});
