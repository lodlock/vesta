// The embedding model is let go before a large model starts, never under a call of its own.

const mockContext = { embedding: jest.fn(async () => ({ embedding: [1] })), release: jest.fn(async () => {}) };
const mockInit = jest.fn(async () => mockContext);
jest.mock("llama.rn", () => ({ initLlama: () => mockInit() }));
jest.mock("../../models/model-registry", () => ({
  listInstalled: async () => [{ role: "embedding", state: "ready", filePath: "file:///m/e.gguf" }],
}));

import { embed, isEmbeddingLoaded, unloadEmbeddingModel } from "../embed-engine";

it("a release waits for the batch in progress, and the next batch loads again", async () => {
  let finish!: () => void;
  mockContext.embedding.mockImplementationOnce(() => new Promise((r) => { finish = () => r({ embedding: [2] }); }));
  const batch = embed(["a"]);
  await new Promise((r) => setTimeout(r, 5));
  const release = unloadEmbeddingModel();
  const next = embed(["b"]);
  await new Promise((r) => setTimeout(r, 5));
  expect(mockContext.release).not.toHaveBeenCalled();
  finish();
  expect(await batch).toHaveLength(1);
  await release;
  expect(mockContext.release).toHaveBeenCalledTimes(1);
  expect(await next).toHaveLength(1);
  expect(mockInit).toHaveBeenCalledTimes(2);
  await unloadEmbeddingModel();
  expect(isEmbeddingLoaded()).toBe(false);
});
