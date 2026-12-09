// G22-M1 over a real SQLite engine: migration 21's two columns, an alternate
// registration round-tripping through the registry, rows written before the
// migration reading as "not an alternate", and the shared-file query the delete
// path relies on — in both directions, across a restart.

import { expoSqliteOver, tempSqliteFile } from "./real-sqlite";

let mockDb: ReturnType<typeof expoSqliteOver> | null = null;
jest.mock("expo-sqlite", () => ({ openDatabaseAsync: jest.fn(async () => mockDb) }));
let mockUuid = 0;
jest.mock("uuid", () => ({ v4: () => `row-${++mockUuid}` }));
jest.mock("expo-file-system/legacy", () => ({ getInfoAsync: jest.fn(async () => ({ exists: false })) }));

type Registry = typeof import("../../models/model-registry");
let file: ReturnType<typeof tempSqliteFile>;

function boot(): Registry {
  jest.resetModules();
  mockDb = expoSqliteOver(file.raw);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require("../../models/model-registry");
}

beforeEach(() => {
  file = tempSqliteFile();
});
afterEach(() => file.dispose());

const PATH = "file:///data/user/0/com.postcog.lodnarb/files/models/Qwen3-4B-Instruct-2507-Q4_K_M.gguf";

it("adds both columns at migration 21, nullable, without touching existing rows", async () => {
  const reg = boot();
  const original = await reg.insertModel({ displayName: "Qwen3", filePath: PATH, state: "ready", quant: "Q4_K_M" });
  const cols = file.raw.prepare("PRAGMA table_info(models)").all() as { name: string; dflt_value: unknown; notnull: number }[];
  for (const name of ["shared_artifact_of", "gguf_file_type"]) {
    const c = cols.find((x) => x.name === name);
    expect(c).toBeDefined();
    expect(c!.notnull).toBe(0);
    expect(c!.dflt_value).toBeNull();
  }
  expect((file.raw.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBeGreaterThanOrEqual(21);
  expect(original.sharedArtifactOf).toBeNull();
  expect(original.ggufFileType).toBeNull();
});

it("round-trips an alternate registration across a restart, and finds the rows sharing a file", async () => {
  let reg = boot();
  const original = await reg.insertModel({ displayName: "Qwen3", filePath: PATH, state: "ready" });
  const alternate = await reg.insertModel({
    displayName: "Qwen3 (GenieX)", filePath: PATH, state: "ready", backend: "geniex_llama_cpp",
    artifact: "gguf", quant: "Q4_K_M", sharedArtifactOf: original.id, ggufFileType: 15,
  });
  const unrelated = await reg.insertModel({ displayName: "Other", filePath: PATH.replace("Qwen3", "Gemma"), state: "ready" });

  file.reopen();
  reg = boot();
  const back = await reg.getModelById(alternate.id);
  expect(back).toMatchObject({
    backend: "geniex_llama_cpp", artifact: "gguf", runtimeModelName: null,
    sharedArtifactOf: original.id, ggufFileType: 15, filePath: PATH,
  });
  // Both directions.
  expect((await reg.otherRowsNamingFile(back!)).map((m) => m.id)).toEqual([original.id]);
  expect((await reg.otherRowsNamingFile(original)).map((m) => m.id)).toEqual([alternate.id]);
  expect(await reg.otherRowsNamingFile(unrelated)).toEqual([]);

  // Once one row is gone, the survivor is the last row naming the file.
  await reg.removeModel(original.id);
  expect(await reg.otherRowsNamingFile(back!)).toEqual([]);
});

it("reads a row written before migration 21 as not an alternate", async () => {
  // A row from before the migration has NULL in both added columns, which is
  // what ADD COLUMN gives it; written here without naming either column.
  const reg = boot();
  await reg.listInstalled();
  file.raw.prepare(`INSERT INTO models (id, display_name, file_path, size_bytes, context_size, role, state, is_active, created_at)
    VALUES ('old', 'Old', ?, 1, 4096, 'primary', 'ready', 0, 1)`).run(PATH);
  const old = await reg.getModelById("old");
  expect(old).toMatchObject({ backend: "llama_cpp", sharedArtifactOf: null, ggufFileType: null });
});

// G22-M1 acceptance A1 (0.4.1.1218): the owner's catalog rows were written
// before migration 21 and store a `file://` URI. Read back through the real
// registry, such a row — active — is eligible as it stands: no unload, delete,
// re-import or re-download is needed to register it.
it("admits a pre-migration-21 catalog row with its stored file:// URI, active, as it stands", async () => {
  const reg = boot();
  await reg.listInstalled();
  file.raw.prepare(`INSERT INTO models (id, display_name, hf_repo, hf_file, file_path, quant, size_bytes, context_size, role, state, is_active, created_at)
    VALUES ('q4', 'Qwen3 4B Instruct (2507)', 'unsloth/Qwen3-4B-Instruct-2507-GGUF', 'Qwen3-4B-Instruct-2507-Q4_K_M.gguf', ?, 'Q4_K_M', 1, 4096, 'primary', 'ready', 1, 1)`).run(PATH);
  const old = (await reg.getModelById("q4"))!;
  expect(old).toMatchObject({ filePath: PATH, isActive: true, sharedArtifactOf: null, runtimeModelName: null });
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { alternateEligibility } = require("../../models/geniex-gguf-lane") as typeof import("../../models/geniex-gguf-lane");
  const verdict = alternateEligibility(old, await reg.listInstalled(),
    { ok: true, version: 3, architecture: "qwen3", name: null, fileType: 15, quantizationVersion: 2 },
    { genieXInBuild: true, modelsDir: "file:///data/user/0/com.postcog.lodnarb/files/models/" });
  expect(verdict).toEqual({ ok: true, quant: "Q4_K_M", fileType: 15, warnings: [] });
});
