// A new expert model goes to BigMoE only where the phone's NPU runs it.
import { registerNewExpert } from "../first-start";
import { previewRegistration, registerModel } from "../registration";
import { bigMoeNative, isBigMoeBuild } from "../../native/bigmoe";
import type { InstalledModel } from "../../models/types";

jest.mock("../registration", () => ({ previewRegistration: jest.fn(), registerModel: jest.fn() }));
jest.mock("../../native/bigmoe", () => ({ bigMoeNative: jest.fn(), isBigMoeBuild: jest.fn() }));

const model = { id: "a", backend: "llama_cpp", artifact: "gguf" } as InstalledModel;
const phone = (over = {}) => (bigMoeNative as jest.Mock).mockReturnValue({
  probe: async () => ({ engineFile: true, npuFile: true, cpuSupported: true, soc: "SM8850", ...over }),
});
beforeEach(() => {
  jest.clearAllMocks();
  (isBigMoeBuild as jest.Mock).mockReturnValue(true);
  (previewRegistration as jest.Mock).mockResolvedValue({ ok: true, dense: null });
  (registerModel as jest.Mock).mockResolvedValue({ ok: true, id: "a-bigmoe" });
  phone();
});

it("adds an expert model with the NPU default", async () => {
  expect(await registerNewExpert(model)).toBe("a-bigmoe");
  expect(registerModel).toHaveBeenCalledWith("a", "npu_reads");
});

it.each([
  ["another chip", () => phone({ soc: "SM8750" })],
  ["an app without the engine", () => (isBigMoeBuild as jest.Mock).mockReturnValue(false)],
  ["an ordinary model", () => (previewRegistration as jest.Mock).mockResolvedValue({ ok: true, dense: { layers: 3 } })],
  ["a missing part", () => (previewRegistration as jest.Mock).mockResolvedValue({ ok: false, reason: "part" })],
  ["an unreadable file", () => (previewRegistration as jest.Mock).mockRejectedValue(new Error("EIO"))],
])("adds nothing for %s", async (_name, arrange) => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
  arrange();
  expect(await registerNewExpert(model)).toBeNull();
  expect(registerModel).not.toHaveBeenCalled();
});
