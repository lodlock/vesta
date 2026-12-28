import { readFileSync, readdirSync } from "fs";
import { join } from "path";

const mockInfo = jest.fn();
jest.mock("llama.rn", () => ({ getBackendDevicesInfo: () => mockInfo() }));

const load = () => {
  let mod!: typeof import("../llama-devices");
  jest.isolateModules(() => { mod = require("../llama-devices"); });
  return mod;
};

beforeEach(() => mockInfo.mockReset());

test("the devices are set up once, and every caller waits for it", async () => {
  let finish!: () => void;
  mockInfo.mockReturnValue(new Promise<void>((r) => { finish = r; }));
  const { prepareLlamaDevices } = load();
  let done = 0;
  const all = [prepareLlamaDevices(), prepareLlamaDevices()].map((p) => p.then(() => { done++; }));
  await Promise.resolve();
  expect(done).toBe(0);
  finish();
  await Promise.all(all);
  expect(done).toBe(2);
  expect(mockInfo).toHaveBeenCalledTimes(1);
});

test("a fault does not stop the load", async () => {
  mockInfo.mockRejectedValue(new Error("no driver"));
  await expect(load().prepareLlamaDevices()).resolves.toBeUndefined();
});

test("every initLlama call in the app waits for the devices first (#152)", () => {
  const files = (readdirSync(join(__dirname, "../.."), { recursive: true }) as string[])
    .filter((f) => /\.tsx?$/.test(f) && !f.includes("__tests__"));
  let calls = 0;
  for (const f of files) {
    const text = readFileSync(join(__dirname, "../..", f), "utf8");
    for (const m of text.matchAll(/await initLlama\(/g)) {
      calls++;
      expect(text.slice(Math.max(0, m.index - 120), m.index)).toContain("await prepareLlamaDevices();");
    }
  }
  expect(calls).toBe(2);
});
