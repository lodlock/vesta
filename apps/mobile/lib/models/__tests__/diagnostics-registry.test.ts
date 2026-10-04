import { listInstalledForDiagnostics } from "../model-registry";
import { getInitializedDatabase, getDatabase, setConfig } from "../../storage/database";

jest.mock("../../storage/database", () => ({ getInitializedDatabase: jest.fn(), getDatabase: jest.fn(), setConfig: jest.fn() }));
jest.mock("uuid", () => ({ v4: jest.fn() }));

describe("diagnostics registry SELECT boundary", () => {
  beforeEach(() => jest.clearAllMocks());

  it("never opens/migrates a database when no initialized handle exists", async () => {
    jest.mocked(getInitializedDatabase).mockReturnValue(null);
    expect(await listInstalledForDiagnostics()).toBeNull();
    expect(getDatabase).not.toHaveBeenCalled(); expect(setConfig).not.toHaveBeenCalled();
  });

  it("uses the actual row mapper and only SELECT on an initialized handle", async () => {
    const d = { getAllAsync: jest.fn(async (_sql: string) => [{ id: "galaxy", display_name: "Galaxy Qwen3-4B",
      hf_repo: null, hf_file: null, file_path: "/cache/galaxy", quant: "w4a16", size_bytes: 3e9,
      min_ram_mb: 12288, chat_template: null, context_size: 4096, role: "primary", state: "ready",
      resume_token: null, sha256: null, trust: "user_supplied_baseline", backend: "qualcomm_npu",
      artifact: "qairt_context", target_soc: "SM8850-AD", runtime_version: null,
      runtime_model_name: "imported/qwen3-4b-w4a16-sm8850-ad", tokenizer_path: "/cache/tokenizer.json",
      bundle_files: '[{"path":"weights.bin","sha256":null,"sizeBytes":3000000000}]',
      chipset_override: 1, is_active: 1, created_at: 1 }]),
      runAsync: jest.fn(), execAsync: jest.fn(), withTransactionAsync: jest.fn() };
    jest.mocked(getInitializedDatabase).mockReturnValue(d as unknown as NonNullable<ReturnType<typeof getInitializedDatabase>>);
    expect(await listInstalledForDiagnostics()).toEqual([expect.objectContaining({ id: "galaxy", targetSoc: "SM8850-AD",
      runtimeModelName: "imported/qwen3-4b-w4a16-sm8850-ad", chipsetOverride: true, isActive: true,
      bundleFiles: [{ path: "weights.bin", sha256: null, sizeBytes: 3e9 }] })]);
    expect(d.getAllAsync).toHaveBeenCalledTimes(1); expect(d.getAllAsync.mock.calls[0][0]).toMatch(/^SELECT /);
    expect(d.runAsync).not.toHaveBeenCalled(); expect(d.execAsync).not.toHaveBeenCalled();
    expect(d.withTransactionAsync).not.toHaveBeenCalled(); expect(getDatabase).not.toHaveBeenCalled();
  });
});
