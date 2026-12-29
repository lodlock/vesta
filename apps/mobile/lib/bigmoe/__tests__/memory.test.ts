import { gigabytes, SETTLE_LIMIT_MS, settledFreeBytes, wantedBytes } from "../memory";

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

it("rounds down, so that too little never reads as enough", () => {
  expect([gigabytes(3.97e9), gigabytes(4e9)]).toEqual(["3.9", "4.0"]);
});
