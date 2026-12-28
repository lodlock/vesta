// An installed model whose engine this app variant does not have: it is never marked faulty, and
// deleting it frees its files, except those that another model uses or that nobody can vouch for.

import { useModelStore } from "../model-store";
import { useChatStore } from "../chat-store";
import { canActivateHere, missingEngine, missingEngineChatText } from "../../models/engine-in-build";
import { deleteGenieXFiles, genieXFolder } from "../../models/geniex-files";
import { deleteConfirmText } from "../../models/delete-confirm";
import * as registry from "../../models/model-registry";
import { loadModel } from "../../llm/llm-engine";
import type { InstalledModel } from "../../models/types";

const mockDisk = new Set<string>();
const mockLocked = new Set<string>();
const DOCS = "file:///data/user/0/com.postcog.lodnarb/files/";
const BARE = "/data/user/0/com.postcog.lodnarb/files/";

jest.mock("uuid", () => ({ v4: () => "test-uuid" }));
jest.mock("expo-file-system/legacy", () => {
  const under = (uri: string) => [...mockDisk].filter((f) => f.startsWith(`${uri}/`));
  return {
    documentDirectory: "file:///data/user/0/com.postcog.lodnarb/files/",
    getInfoAsync: jest.fn(async (uri: string) => mockDisk.has(uri)
      ? { exists: true, isDirectory: false, size: 1 }
      : { exists: under(uri).length > 0, isDirectory: under(uri).length > 0 }),
    readDirectoryAsync: jest.fn(async (uri: string) =>
      [...new Set(under(uri).map((f) => f.slice(uri.length + 1).split("/")[0]))]),
    deleteAsync: jest.fn(async (uri: string) => {
      if (mockLocked.has(uri)) throw new Error("busy");
      mockDisk.delete(uri);
    }),
  };
});
jest.mock("../../models/model-registry", () => ({
  ensureLegacyMigration: jest.fn(async () => {}),
  otherRowsNamingFile: jest.fn(async () => []),
  listInstalled: jest.fn(async () => []),
  getModelById: jest.fn(async () => null),
  getActiveModel: jest.fn(async () => null),
  setModelState: jest.fn(async () => {}),
  setActiveModel: jest.fn(async () => {}),
  clearActiveModel: jest.fn(async () => {}),
  removeModel: jest.fn(async () => {}),
}));
jest.mock("../../llm/llm-engine", () => ({
  loadModel: jest.fn(async () => {}),
  isLoaded: jest.fn(() => false),
  loadedSession: jest.fn(() => null),
  getModelInfo: jest.fn(() => ({ loaded: false })),
  sessionMatches: jest.fn(() => false),
  unloadModel: jest.fn(async () => ({ receipts: [], released: true, live: null })),
  lastCleanupReceipts: jest.fn(() => []),
}));

const DIR = "geniex/models/qualcomm/Qwen3-4B";
const bundle = (over: Partial<InstalledModel> = {}) => ({
  id: "npu1", displayName: "Qwen3 4B (NPU)", role: "primary", state: "ready", isActive: false,
  backend: "qualcomm_npu", artifact: "qairt_context", sizeBytes: 2_500_000_000,
  runtimeModelName: "ai-hub-models/Qwen3-4B", filePath: `${BARE}${DIR}/part1.bin`,
  tokenizerPath: `${BARE}${DIR}/tokenizer.json`,
  bundleFiles: ["part1.bin", "part2.bin", "tokenizer.json", "metadata.json"].map((path) => ({ path, sha256: null })),
  ...over,
}) as InstalledModel;

const put = (...files: string[]) => files.forEach((f) => mockDisk.add(DOCS + f));
const onDisk = () => [...mockDisk].map((f) => f.slice(DOCS.length)).sort();
const reg = registry as jest.Mocked<typeof registry>;
function install(...rows: InstalledModel[]) {
  reg.listInstalled.mockResolvedValue(rows);
  reg.getModelById.mockImplementation(async (id) => rows.find((r) => r.id === id) ?? null);
}

beforeEach(() => {
  jest.clearAllMocks();
  mockDisk.clear();
  mockLocked.clear();
  install();
  reg.getActiveModel.mockResolvedValue(null);
  useModelStore.setState({ installed: [], error: null, activationErrors: {}, runtimeFault: null } as never);
  put(`${DIR}/part1.bin`, `${DIR}/part2.bin`, `${DIR}/tokenizer.json`, `${DIR}/metadata.json`,
    `${DIR}/geniex.json`, `${DIR}/.lock`, "models/other.gguf", "geniex/models/local/keep/keep.gguf");
});

describe("a model whose engine is not in this app", () => {
  it("names the engine, whatever the saved state is", () => {
    expect(missingEngine(bundle())).toBe("GenieX");
    expect(missingEngine(bundle({ backend: "geniex_llama_cpp", artifact: "gguf" }))).toBe("GenieX");
    expect(missingEngine(bundle({ backend: "bigmoe", artifact: "gguf" }))).toBe("NPU engine (Bestagon)");
    expect(missingEngine(bundle({ backend: "llama_cpp", artifact: "gguf" }))).toBeNull();
    expect(canActivateHere(bundle({ state: "error" }))).toMatchObject({ ok: false, reason: "engine-missing" });
  });

  it("is refused without a load and without a change to its row", async () => {
    install(bundle());
    await useModelStore.getState().activate("npu1");
    await useModelStore.getState().verifyNpuBundle("npu1");
    await useModelStore.getState().verifyIntegrity("npu1");
    expect(useModelStore.getState().error).toMatch(/Needs GenieX, which is not included/);
    expect(reg.setModelState).not.toHaveBeenCalled();
    expect(reg.setActiveModel).not.toHaveBeenCalled();
    expect(loadModel).not.toHaveBeenCalled();
  });

  it("as the selected model gives the chat one sentence and stays selected", async () => {
    reg.getActiveModel.mockResolvedValue(bundle({ isActive: true }));
    await useChatStore.getState().ensureModelLoaded();
    expect(useChatStore.getState().modelBlocked).toBe(missingEngineChatText(bundle()));
    expect(useChatStore.getState().notice).toBeNull();
    expect(loadModel).not.toHaveBeenCalled();
    expect(reg.setModelState).not.toHaveBeenCalled();
    expect(reg.clearActiveModel).not.toHaveBeenCalled();
  });
});

describe("deleting it without GenieX", () => {
  it("frees every recorded file and the folder, and nothing else", async () => {
    install(bundle());
    await useModelStore.getState().remove("npu1");
    expect(onDisk()).toEqual(["geniex/models/local/keep/keep.gguf", "models/other.gguf"]);
    expect(reg.removeModel).toHaveBeenCalledWith("npu1");
    expect(useModelStore.getState().error).toBeNull();
  });

  it("keeps a file another entry uses, and says so", async () => {
    install(bundle(), bundle({ id: "x", backend: "llama_cpp", artifact: "gguf", runtimeModelName: null,
      filePath: `file:///data/data/com.postcog.lodnarb/files/${DIR}/part2.bin`, tokenizerPath: null, bundleFiles: [] }));
    await useModelStore.getState().remove("npu1");
    expect(onDisk()).toContain(`${DIR}/part2.bin`);
    expect(onDisk()).not.toContain(`${DIR}/part1.bin`);
    expect(useModelStore.getState().error).toMatch(/another model uses them/);
  });

  it("keeps everything when a second entry names the same folder", async () => {
    const before = onDisk();
    expect(await deleteGenieXFiles(bundle(), [bundle(), bundle({ id: "twin" })])).toMatchObject({ ok: true, unknown: [] });
    expect(onDisk()).toEqual(before);
  });

  it("leaves a file nobody recorded, and says so", async () => {
    put(`${DIR}/notes.txt`);
    install(bundle());
    await useModelStore.getState().remove("npu1");
    expect(onDisk().filter((f) => f.startsWith(DIR))).toEqual([`${DIR}/notes.txt`]);
    expect(useModelStore.getState().error).toMatch(/1 files in its folder were left/);
  });

  it("keeps the entry when a file cannot be deleted", async () => {
    mockLocked.add(`${DOCS}${DIR}/part2.bin`);
    install(bundle());
    await useModelStore.getState().remove("npu1");
    expect(reg.removeModel).not.toHaveBeenCalled();
    expect(useModelStore.getState().error).toMatch(/not deleted completely: 1 of its files/);
  });

  it.each([
    ["outside the app", "/storage/emulated/0/geniex/models/a/m.gguf"],
    ["LODNARB's own model folder", `${BARE}models/other.gguf`],
    ["the GenieX folder itself", `${BARE}geniex/models/m.gguf`],
    ["a way out of the folder", `${BARE}geniex/models/a/../../../models/other.gguf`],
    ["a name Expo would cut", `${BARE}geniex/models/a#b/m.gguf`],
    ["no recorded place", ""],
  ])("touches nothing for %s", async (_what, filePath) => {
    const before = onDisk();
    const row = bundle({ filePath, tokenizerPath: null, bundleFiles: [], isActive: true });
    expect(genieXFolder(row, DOCS)).toBeNull();
    install(row);
    await useModelStore.getState().remove("npu1");
    expect(onDisk()).toEqual(before);
    expect(reg.removeModel).not.toHaveBeenCalled();
    expect(reg.clearActiveModel).not.toHaveBeenCalled();
    expect(useModelStore.getState().error).toMatch(/was not deleted/);
  });

  it("does not then select a model that cannot run either", async () => {
    install(bundle({ isActive: true }), bundle({ id: "npu2",
      filePath: `${BARE}geniex/models/b/m.bin`, tokenizerPath: null, bundleFiles: [] }));
    await useModelStore.getState().remove("npu1");
    expect(reg.removeModel).toHaveBeenCalledWith("npu1");
    expect(useModelStore.getState().error).toBeNull();
  });
});

it("asks with the size, or says who keeps the file", () => {
  const twin = bundle({ id: "x", displayName: "Twin" });
  expect(deleteConfirmText(bundle(), [bundle()])).toMatch(/Remove "Qwen3 4B \(NPU\)" and free 2\.\d+ GB\?/);
  expect(deleteConfirmText(bundle(), [bundle(), twin])).toMatch(/stays, because Twin uses it/);
});
