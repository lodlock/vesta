// A GenieX model changes hands: the real registry over real SQLite, and a disk in memory.

import { expoSqliteOver, tempSqliteFile } from "../../storage/__tests__/real-sqlite";
import { getConfig, setConfig } from "../../storage/database";
import { getModelById, insertModel, listInstalled, type NewModel } from "../../models/model-registry";
import type { InstalledModel } from "../../models/types";
import { untested } from "../compute";
import { readExpertsOfFile } from "../experts";
import { loadCompute, loadDenseShape, saveDenseShape } from "../settings";
import { completeFacts, registrationOffer } from "../registration";
import { previewTakeover, recoverTakeover, takeOver } from "../takeover";
import { gguf, type Value } from "./fixtures/gguf";

const DOCS = "file:///data/user/0/com.postcog.lodnarb/files/";
const DIR = "geniex/models/local/qwen";
const mockDisk = new Map<string, Uint8Array>();
let mockMove: ((from: string, to: string) => void) | null = null;
let mockGenieX = false;
let mockDb: ReturnType<typeof expoSqliteOver> | null = null;

jest.mock("uuid", () => {
  let n = 0;
  return { v4: () => `id${++n}` };
});
jest.mock("expo-sqlite", () => ({ openDatabaseAsync: jest.fn(async () => mockDb) }));
jest.mock("../../native/bigmoe", () => ({ isBigMoeBuild: () => true }));
jest.mock("../../native/npu", () => ({ isNpuBuild: () => mockGenieX }));
jest.mock("expo-file-system/legacy", () => {
  const under = (uri: string) => [...mockDisk.keys()].filter((f) => f.startsWith(`${uri.replace(/\/$/, "")}/`));
  return {
    documentDirectory: "file:///data/user/0/com.postcog.lodnarb/files/",
    EncodingType: { Base64: "base64" },
    getInfoAsync: async (uri: string) => mockDisk.has(uri)
      ? { exists: true, isDirectory: false, size: mockDisk.get(uri)!.length }
      : { exists: under(uri).length > 0, isDirectory: under(uri).length > 0 },
    readAsStringAsync: async (uri: string, o: { position: number; length: number }) =>
      Buffer.from(mockDisk.get(uri)!.slice(o.position, o.position + o.length)).toString("base64"),
    readDirectoryAsync: async (uri: string) =>
      [...new Set(under(uri).map((f) => f.slice(uri.length + 1).split("/")[0]))],
    makeDirectoryAsync: async () => {},
    deleteAsync: async (uri: string) => { mockDisk.delete(uri); },
    copyAsync: async () => { throw new Error("nothing may be copied"); },
    moveAsync: async ({ from, to }: { from: string; to: string }) => {
      mockMove?.(from, to);
      if (!mockDisk.has(from) || mockDisk.has(to)) throw new Error("cannot move");
      mockDisk.set(to, mockDisk.get(from)!);
      mockDisk.delete(from);
    },
  };
});

const qwen: [string, Value][] = [["general.architecture", "qwen35"], ["general.file_type", 2],
  ["qwen35.block_count", 32], ["qwen35.embedding_length", 2560]];
let bytes: Uint8Array;
const put = async (path: string, kv = qwen) => {
  const src = gguf(kv);
  bytes = await src.read(0, src.size);
  mockDisk.set(DOCS + path, bytes);
};
const onDisk = () => [...mockDisk.keys()].map((f) => f.slice(DOCS.length)).sort();
const managed = (over: Partial<NewModel> = {}) => insertModel({
  displayName: "Qwen", filePath: `${DOCS}${DIR}/qwen.gguf`, sizeBytes: bytes.length, state: "ready", role: "primary",
  backend: "geniex_llama_cpp", artifact: "gguf", runtimeModelName: "local/qwen", sha256: "ab", trust: "user_supplied_baseline", ...over,
});
const reason = async (id: string) => {
  const verdict = await previewTakeover(id);
  return verdict.ok ? null : verdict.reason;
};

let file: ReturnType<typeof tempSqliteFile>;
beforeAll(() => {
  file = tempSqliteFile();
  mockDb = expoSqliteOver(file.raw);
});
beforeEach(async () => {
  mockDisk.clear();
  mockMove = null;
  mockGenieX = false;
  await listInstalled();
  file.raw.exec("DELETE FROM models");
  await put(`${DIR}/qwen.gguf`);
  mockDisk.set(`${DOCS}${DIR}/geniex.json`, new Uint8Array(5));
});

it("moves the file, keeps the entry, and leaves one entry and one file", async () => {
  const before = await managed();
  expect(registrationOffer(before, [before], true).show).toBe("takeover");
  expect(await takeOver(before.id, "npu_reads")).toEqual({ ok: true });
  const [after, ...others] = await listInstalled();
  expect(others).toEqual([]);
  expect(after).toMatchObject({
    id: before.id, displayName: "Qwen", backend: "bigmoe", filePath: `${DOCS}models/qwen.gguf`, runtimeModelName: null,
    sizeBytes: before.sizeBytes, sha256: "ab", trust: "user_supplied_baseline", quant: "Q4_0", ggufFileType: 2, state: "ready",
  });
  expect(onDisk()).toEqual(["models/qwen.gguf"]);
  expect(await loadCompute(after.id)).toBe("npu_reads");
  expect(await loadDenseShape(after.id)).toMatchObject({ layers: 32, width: 2560, architecture: "qwen35" });
  expect(registrationOffer(after, [after], true).show).toBe("none");
});

it("never writes over another file", async () => {
  mockDisk.set(`${DOCS}models/qwen.gguf`, new Uint8Array(9));
  const { id } = await managed();
  await takeOver(id, "npu_reads");
  expect((await getModelById(id))!.filePath).toBe(`${DOCS}models/qwen-2.gguf`);
  expect(mockDisk.get(`${DOCS}models/qwen.gguf`)).toHaveLength(9);
});

it("an entry that shares a file with its original changes hands without a move", async () => {
  await put("models/a.gguf");
  const original = await managed({ backend: "llama_cpp", runtimeModelName: null, filePath: `${DOCS}models/a.gguf` });
  const twin = await managed({ displayName: "Qwen (GenieX)", runtimeModelName: null, sharedArtifactOf: original.id,
    filePath: `${DOCS}models/a.gguf` });
  mockMove = () => { throw new Error("no move here"); };
  expect(await takeOver(twin.id, "npu_only")).toEqual({ ok: true });
  expect(await getModelById(twin.id)).toMatchObject({ backend: "bigmoe", displayName: "Qwen (BigMoE)", filePath: original.filePath });
  expect(await getModelById(original.id)).toEqual(original);
  expect(registrationOffer(original, await listInstalled(), true).show).toBe("already");
});

it("a failed move changes nothing", async () => {
  const before = await managed();
  mockMove = () => { throw new Error("disk trouble"); };
  expect(await takeOver(before.id, "npu_reads")).toEqual({ ok: false, reason: "disk trouble" });
  expect(await getModelById(before.id)).toEqual(before);
  expect(onDisk()).toContain(`${DIR}/qwen.gguf`);
  mockMove = null;
  expect(await recoverTakeover(before)).toBe(false);
  expect(await getConfig(`bigmoe_takeover:${before.id}`)).toBe("");
});

it("a registry that cannot be written puts the file back", async () => {
  const before = await managed();
  file.raw.exec("CREATE TRIGGER no_update BEFORE UPDATE ON models BEGIN SELECT RAISE(ABORT, 'locked'); END");
  const result = await takeOver(before.id, "npu_reads");
  file.raw.exec("DROP TRIGGER no_update");
  expect(result).toMatchObject({ ok: false, reason: expect.stringContaining("locked") });
  expect(onDisk()).toContain(`${DIR}/qwen.gguf`);
  expect(await getModelById(before.id)).toEqual(before);
});

it("finishes after the app was killed between the move and the entry", async () => {
  const before = await managed();
  const moved = { from: `${DOCS}${DIR}/qwen.gguf`, to: `${DOCS}models/qwen.gguf` };
  mockDisk.set(moved.to, bytes);
  mockDisk.delete(moved.from);
  await setConfig(`bigmoe_takeover:${before.id}`, JSON.stringify({
    ...moved, size: bytes.length, compute: "npu_reads", plan: { facts: { fileType: 2 }, dense: { layers: 32, sizeBytes: 1 } },
  }));
  expect(await recoverTakeover(before)).toBe(true);
  expect(await getModelById(before.id)).toMatchObject({ backend: "bigmoe", filePath: moved.to });
  expect(onDisk()).toEqual(["models/qwen.gguf"]);
});

it("refuses what is not complete or not certain", async () => {
  expect(await reason((await managed({ sizeBytes: 99 })).id)).toContain("incomplete");
  expect(await reason((await managed({ filePath: `${DOCS}${DIR}/gone.gguf` })).id)).toContain("not on this phone");
  expect(await reason((await managed({ filePath: "file:///sdcard/qwen.gguf" })).id)).toContain("not certain");
  expect(await reason((await managed({ filePath: `${DOCS}${DIR}/q-00001-of-00002.gguf` })).id)).toContain("several files");
  expect(await reason((await managed({ state: "error" })).id)).toContain("not ready");
  expect(await reason((await managed({ backend: "qualcomm_npu", artifact: "qairt_context" })).id)).toContain("GGUF");
  file.raw.exec("DELETE FROM models");
  await put(`${DIR}/qwen.gguf`, [["general.architecture", "unheard"], ["general.file_type", 2]]);
  expect(await reason((await managed()).id)).toContain("unheard");
  file.raw.exec("DELETE FROM models");
  await put(`${DIR}/qwen.gguf`, qwen.filter(([k]) => k !== "general.file_type"));
  // Nothing about the quantization, not even from the weights: the user may go on.
  const silent = await managed();
  expect(await reason(silent.id)).toBeNull();
  expect(await takeOver(silent.id, "npu_only")).toEqual({ ok: true });
});

it("reads the quantization behind the vocabulary, once, and completes entries that lack it", async () => {
  const behind: typeof qwen = [...qwen.filter(([k]) => k !== "general.file_type"),
    ["tokenizer.ggml.tokens", Array.from({ length: 60_000 }, (_, i) => `token${i}`)], ["general.file_type", 2]];
  await put(`${DIR}/qwen.gguf`, behind);
  const row = await managed();
  expect(await takeOver(row.id, null)).toEqual({ ok: true });
  expect(await getModelById(row.id)).toMatchObject({ ggufFileType: 2, quant: "Q4_0" });
  expect(untested(await loadDenseShape(row.id))).toBe(false);

  // As the app before this version left it.
  await saveDenseShape(row.id, { layers: 32, sizeBytes: bytes.length, architecture: "qwen35", width: 2560, fileType: null });
  file.raw.exec("UPDATE models SET gguf_file_type = NULL, quant = NULL");
  expect(await loadDenseShape(row.id)).toMatchObject({ fileType: 2, sizeBytes: bytes.length });
  expect(await getModelById(row.id)).toMatchObject({ ggufFileType: 2, quant: "Q4_0" });
  expect(await completeFacts(row.id)).toBe(false);

  const path = (await getModelById(row.id))!.filePath;
  const reads = jest.spyOn(jest.requireMock("expo-file-system/legacy"), "readAsStringAsync");
  expect(await readExpertsOfFile(path, false)).toMatchObject({ ok: true, facts: { fileType: 2 } });
  expect(reads).not.toHaveBeenCalled();
  reads.mockRestore();
});

it("does nothing in an app with GenieX", async () => {
  mockGenieX = true;
  const row = (await managed()) as InstalledModel;
  expect(registrationOffer(row, [row], true).show).toBe("none");
  expect((await takeOver(row.id, "npu_reads")).ok).toBe(false);
  expect((await getModelById(row.id))!.backend).toBe("geniex_llama_cpp");
});
