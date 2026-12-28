/* eslint-disable import/first -- mocks first */
const mockSaved: Record<string, string> = {};
jest.mock("../../storage/database", () => ({
  getConfig: async (k: string) => mockSaved[k] ?? null, setConfig: async (k: string, v: string) => { mockSaved[k] = v; },
}));
jest.mock("../llm-engine", () => ({ loadedSession: () => null }));
import { saveDefaultMode, saveLlamaCompute } from "../../compute/store";
import { timedLoad } from "../load-times";
import { modeChanged } from "../mode-change";

const model = { id: "a", backend: "llama_cpp" as const, filePath: "/a.gguf" };

it("a saved mode counts as changed until the model is loaded by its own choice", async () => {
  expect(modeChanged("a")).toBe(false);
  await saveLlamaCompute("a", "cpu");
  expect([modeChanged("a"), modeChanged("b")]).toEqual([true, false]);
  // A chat's own mode or a fallback says nothing about the entry's.
  await timedLoad(model, "gpu", async () => undefined);
  expect(modeChanged("a")).toBe(true);
  await timedLoad(model, null, async () => undefined);
  expect(modeChanged("a")).toBe(false);
  await saveDefaultMode("cpu");
  expect(modeChanged("b")).toBe(true);
});
