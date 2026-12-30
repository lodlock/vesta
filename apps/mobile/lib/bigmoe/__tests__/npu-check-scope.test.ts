// Section B.2 tests: BigMoE NPU check scope is tied to pinned engine hashes, not app version.

const mockConfig: Record<string, string> = {};
jest.mock("../../storage/database", () => ({
  getConfig: async (key: string) => mockConfig[key] ?? null,
  setConfig: async (key: string, value: string) => { mockConfig[key] = value; },
}));

let mockScope = { phone: "SM8850", system: "android-16-build-1", app: "0.4.1/18273", file: "" };
jest.mock("../../compute/device", () => ({
  checkScope: async () => mockScope,
}));

import { bigmoeCheckScope, loadNpuCheck, saveNpuCheck } from "../settings";
import { denseCheckedOnPhone } from "../compute";
import { scopeKey } from "../../compute/check";
import engineHashes from "../../../plugins/bigmoe-engine-hashes.json";

describe("BigMoE NPU check scope (engine hashes)", () => {
  beforeEach(() => {
    for (const k of Object.keys(mockConfig)) delete mockConfig[k];
    mockScope = { phone: "SM8850", system: "android-16-build-1", app: "0.4.1/18273", file: "" };
  });

  it("survives an app version update when pinned engine hashes are unchanged", async () => {
    await saveNpuCheck("qwen3-4b", "npu_only", { verdict: "passed", agreed: 39, places: 40 });
    mockScope = { ...mockScope, app: "0.4.2/19000" };
    const loaded = await loadNpuCheck("qwen3-4b", "npu_only");
    expect(loaded).toMatchObject({ verdict: "passed", agreed: 39, places: 40 });
  });

  it("invalidates when phone or Android build changes", async () => {
    await saveNpuCheck("qwen3-4b", "npu_only", { verdict: "passed", agreed: 39, places: 40 });
    mockScope = { ...mockScope, system: "android-16-build-2" };
    expect(await loadNpuCheck("qwen3-4b", "npu_only")).toBeNull();
  });

  it("changes scope when either pinned engine file hash changes", async () => {
    const base = await bigmoeCheckScope(engineHashes);
    const serverChanged = await bigmoeCheckScope({
      ...engineHashes,
      "libbestagon-bigmoe-server.so": "0000000000000000000000000000000000000000000000000000000000000000",
    });
    const htpChanged = await bigmoeCheckScope({
      ...engineHashes,
      "libbestagon-bigmoe-htp-v81.so": "1111111111111111111111111111111111111111111111111111111111111111",
    });
    expect(serverChanged).not.toBe(base);
    expect(htpChanged).not.toBe(base);
  });

  it("treats old app-version scope entries as missing, never as passed", async () => {
    const oldScope = scopeKey({ phone: mockScope.phone, system: mockScope.system, app: mockScope.app, file: "" });
    mockConfig["bigmoe_npu_check:qwen3-4b:npu_only"] = JSON.stringify({
      result: { verdict: "passed", agreed: 40, places: 40, scope: oldScope, at: 1 },
    });
    expect(await loadNpuCheck("qwen3-4b", "npu_only")).toBeNull();
  });

  it("only treats genuinely passed (not failed/accepted) checks as checked on phone", () => {
    expect(denseCheckedOnPhone({ verdict: "passed", agreed: 38, places: 40, scope: "s", at: 1 })).toBe(true);
    expect(denseCheckedOnPhone({ verdict: "failed", agreed: 10, places: 40, accepted: true, scope: "s", at: 1 })).toBe(false);
    expect(denseCheckedOnPhone({ verdict: "ended", agreed: 0, places: 40, accepted: true, scope: "s", at: 1 })).toBe(false);
    expect(denseCheckedOnPhone(null)).toBe(false);
  });
});
