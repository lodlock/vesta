// Regression tests for Brief 061 B6: embedding engine must refuse to load while
// a system owner (e.g. music generation) holds the engine.

jest.mock("uuid", () => ({ v4: () => "00000000-0000-4000-8000-000000000001" }));

const mockInitLlama = jest.fn(async () => ({
  embedding: async () => ({ embedding: [1, 0] }),
  release: async () => {},
}));

jest.mock("llama.rn", () => ({
  initLlama: (...args: unknown[]) => mockInitLlama(...(args as [])),
}));

const mockPrepareLlamaDevices = jest.fn(async () => {});
jest.mock("../llama-devices", () => ({
  prepareLlamaDevices: (...args: unknown[]) => mockPrepareLlamaDevices(...(args as [])),
}));

jest.mock("../../models/model-registry", () => ({
  listInstalled: jest.fn(async () => [
    { id: "nomic", role: "embedding", state: "ready", filePath: "/models/nomic.gguf" },
  ]),
}));

const mockSaveDocument = jest.fn(async () => {});
const mockSaveChunks = jest.fn(async () => {});
jest.mock("../../storage/database", () => ({
  saveDocument: (...args: unknown[]) => mockSaveDocument(...(args as [])),
  saveChunks: (...args: unknown[]) => mockSaveChunks(...(args as [])),
  getAllChunks: jest.fn(async () => [
    { id: "c1", documentId: "d1", ordinal: 0, text: "hello world", tokenCount: 2, embedding: new Float32Array([1, 0]) },
  ]),
  getDocuments: jest.fn(async () => []),
  deleteDocument: jest.fn(async () => {}),
  getConfig: jest.fn(async () => null),
  setConfig: jest.fn(async () => {}),
}));

import { acquireEngine, releaseEngine, __resetEngineOwnerForTests } from "../engine-owner";
import { embed, unloadEmbeddingModel } from "../embed-engine";
import { importAndIndexDocument } from "../../documents/document-manager";
import { queryDocuments } from "../../orchestrator/document-retriever";

describe("Brief 061 B6: block embedding engine while music holds the engine", () => {
  beforeEach(async () => {
    __resetEngineOwnerForTests();
    mockInitLlama.mockClear();
    mockPrepareLlamaDevices.mockClear();
    mockSaveDocument.mockClear();
    mockSaveChunks.mockClear();
    await unloadEmbeddingModel();
  });

  it("refuses embed() without calling initLlama while surface=system owns the engine", async () => {
    const acquired = acquireEngine({ surface: "system", reason: "music", state: "loading" });
    expect(acquired.acquired).toBe(true);
    try {
      await expect(embed(["test"])).rejects.toThrow(/busy/i);
      expect(mockInitLlama).not.toHaveBeenCalled();
    } finally {
      if (acquired.acquired) releaseEngine(acquired.claim);
    }
  });

  it("refuses importAndIndexDocument() before parsing or saving anything", async () => {
    const acquired = acquireEngine({ surface: "system", reason: "music", state: "loading" });
    expect(acquired.acquired).toBe(true);
    try {
      await expect(importAndIndexDocument("file:///nonexistent.txt", "doc.txt", "text/plain", 10)).rejects.toThrow(/busy/i);
      expect(mockInitLlama).not.toHaveBeenCalled();
      expect(mockSaveDocument).not.toHaveBeenCalled();
      expect(mockSaveChunks).not.toHaveBeenCalled();
    } finally {
      if (acquired.acquired) releaseEngine(acquired.claim);
    }
  });

  it("queryDocuments returns a busy message without calling initLlama", async () => {
    const acquired = acquireEngine({ surface: "system", reason: "music", state: "loading" });
    expect(acquired.acquired).toBe(true);
    try {
      const res = await queryDocuments("hello", "en");
      expect(res.success).toBe(false);
      expect(res.error).toMatch(/busy/i);
      expect(mockInitLlama).not.toHaveBeenCalled();
    } finally {
      if (acquired.acquired) releaseEngine(acquired.claim);
    }
  });

  it("closes the race when surface=system claims the engine while prepareLlamaDevices is running", async () => {
    let releasePrepare!: () => void;
    mockPrepareLlamaDevices.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releasePrepare = resolve;
        }),
    );
    const pendingEmbed = embed(["race"]);
    await new Promise((r) => setTimeout(r, 15));
    const acquired = acquireEngine({ surface: "system", reason: "music", state: "loading" });
    expect(acquired.acquired).toBe(true);
    try {
      releasePrepare();
      await expect(pendingEmbed).rejects.toThrow(/busy/i);
      expect(mockInitLlama).not.toHaveBeenCalled();
    } finally {
      if (acquired.acquired) releaseEngine(acquired.claim);
    }
  });
});
