import { Alert } from "react-native";
import { SETTLE_LIMIT_MS, settledFreeBytes, wantedBytes } from "../memory";
import { askAboutMemory } from "../memory-question";

const reader = (next: (n: number) => number | null) => {
  let n = 0;
  let waited = 0;
  return { free: async () => next(n++), delay: async (ms: number) => { waited += ms; }, waited: () => waited };
};

it("waits while memory comes back, and gives the last reading", async () => {
  const values = [1e9, 1.01e9, 4e9, 6e9, 6e9, 6.01e9, 5.9e9, 9e9];
  expect(await settledFreeBytes(reader((n) => values[n]))).toBe(5.9e9);
});

it("ends after the limit although memory still grows", async () => {
  const ports = reader((n) => n * 1e9);
  await settledFreeBytes(ports);
  expect(ports.waited()).toBe(SETTLE_LIMIT_MS);
});

it("does not wait for a figure it cannot read", async () => {
  const ports = reader(() => null);
  expect(await settledFreeBytes(ports)).toBeNull();
  expect(ports.waited()).toBe(0);
});

it("wants no more than the model's own size", () => {
  expect([wantedBytes(20e9), wantedBytes(2.6e9), wantedBytes(null)]).toEqual([4e9, 2.6e9, 4e9]);
});

it("names the figures, asks once, and loads only after a yes", () => {
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  const loadAnyway = jest.fn(async () => {});
  const question = { modelId: "m", modelName: "Expert", freeBytes: 3.97e9, wantedBytes: 4e9, compute: "npu_reads" as const, loadAnyway };
  askAboutMemory(question);
  askAboutMemory(question);
  expect(alert).toHaveBeenCalledTimes(1);
  const [, body, buttons] = alert.mock.calls[0];
  expect(body).toContain("Only 3.9 GB");
  expect(body).toContain("wants 4.0 GB before it loads Expert");
  expect(loadAnyway).not.toHaveBeenCalled();
  buttons![1].onPress!();
  expect(loadAnyway).toHaveBeenCalledTimes(1);
  askAboutMemory(question);
  alert.mock.calls[1][2]![0].onPress!();
  expect(loadAnyway).toHaveBeenCalledTimes(1);
});
