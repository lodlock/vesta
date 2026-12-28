// A download that stops goes on from the bytes it has: by itself while the app is open, and on
// request afterwards. The disk and the server are small fakes that behave like Expo and a CDN.

import { cancelDownload, downloadModel, modelPathFor, tempPathFor, type DownloadParams } from "../download-manager";
import { isUnfinishedDownload } from "../unfinished-download";
import type { InstalledModel } from "../types";

const mockDisk = new Map<string, number>();
let mockServer: { drops: number[]; status: number; starts: (string | null)[]; free: number };
const SIZE = 1_000_000;
const SHA = "a".repeat(64);
const FINAL = modelPathFor("big.gguf");
const PART = tempPathFor(FINAL);

jest.mock("expo-file-system/legacy", () => ({
  documentDirectory: "file:///docs/",
  getInfoAsync: jest.fn(async (p: string) => mockDisk.has(p) ? { exists: true, size: mockDisk.get(p) } : { exists: p.endsWith("/") }),
  makeDirectoryAsync: jest.fn(),
  getFreeDiskStorageAsync: jest.fn(async () => mockServer.free),
  deleteAsync: jest.fn(async (p: string) => { mockDisk.delete(p); }),
  moveAsync: jest.fn(async ({ from, to }: { from: string; to: string }) => { mockDisk.set(to, mockDisk.get(from)!); mockDisk.delete(from); }),
  createDownloadResumable: jest.fn((_u: string, path: string, _o: unknown, _c: unknown, token?: string) => {
    const run = async () => {
      mockServer.starts.push(token ?? null);
      const from = token ? Number(token) : 0;
      const drop = mockServer.drops.shift();
      if (drop !== undefined) { mockDisk.set(path, from + drop); throw new Error("connection lost"); }
      mockDisk.set(path, 1_000_000);
      return { uri: path, headers: {}, status: token ? mockServer.status : 200 };
    };
    return { downloadAsync: run, resumeAsync: run, cancelAsync: jest.fn(async () => {}), savable: () => ({}) };
  }),
}));
jest.mock("../../native/file-hash", () => ({
  ...jest.requireActual("../../native/file-hash"),
  sha256File: jest.fn(async (p: string) => (mockDisk.get(p) === 1_000_000 ? "a" : "b").repeat(64)),
}));

const head = jest.fn();
function serverSays(ranges: string | null, length = SIZE, ok = true) {
  head.mockResolvedValue({ ok, headers: { get: (n: string) => (n === "accept-ranges" ? ranges : String(length)) } });
}
const start = (over: Partial<DownloadParams> = {}) => downloadModel({
  modelId: "m", url: "https://hf/big.gguf", fileName: "big.gguf", expectedBytes: SIZE, expectedSha256: SHA, ...over,
});
/** Runs the pauses between tries without waiting for them. */
async function finish<T>(p: Promise<T>): Promise<T> {
  let done = false;
  void p.finally(() => { done = true; });
  while (!done) await jest.advanceTimersByTimeAsync(1_000);
  return p;
}

beforeEach(() => {
  jest.useFakeTimers();
  mockDisk.clear();
  mockServer = { drops: [], status: 206, starts: [], free: 500e9 };
  global.fetch = head as never;
  serverSays("bytes");
});
afterEach(() => jest.useRealTimers());

it("goes on by itself after lost connections, from the byte it had", async () => {
  mockServer.drops = [300_000, 200_000];
  await expect(finish(start())).resolves.toMatchObject({ ok: true, verified: true, sizeBytes: SIZE });
  expect(mockServer.starts).toEqual([null, "300000", "500000"]);
  expect(mockDisk.has(PART)).toBe(false);
});

it("stops after three tries without a new byte and keeps the partial file", async () => {
  mockServer.drops = [300_000, 0, 0, 0, 0, 0];
  await expect(finish(start())).resolves.toMatchObject({ ok: false, interrupted: true, sizeBytes: 300_000 });
  expect(mockDisk.get(PART)).toBe(300_000);
});

it("continues after the app was closed", async () => {
  mockDisk.set(PART, 700_000);
  await expect(finish(start({ continuePartial: true }))).resolves.toMatchObject({ ok: true, verified: true });
  expect(mockServer.starts).toEqual(["700000"]);
});

it("only verifies a partial file that is already complete", async () => {
  mockDisk.set(PART, SIZE);
  await expect(finish(start({ continuePartial: true }))).resolves.toMatchObject({ ok: true });
  expect(mockServer.starts).toEqual([]);
});

it.each([["does not continue files", null, SIZE], ["has another size now", "bytes", SIZE + 5]])(
  "starts again when the server %s", async (_n, ranges, length) => {
    mockDisk.set(PART, 700_000);
    serverSays(ranges, length);
    await expect(finish(start({ continuePartial: true }))).resolves.toMatchObject({ ok: true });
    expect(mockServer.starts).toEqual([null]);
  });

it("appends nothing while the server cannot be reached", async () => {
  mockDisk.set(PART, 700_000);
  head.mockRejectedValue(new Error("offline"));
  await expect(finish(start({ continuePartial: true }))).resolves.toMatchObject({ ok: false, interrupted: true });
  expect(mockServer.starts).toEqual([]);
  expect(mockDisk.get(PART)).toBe(700_000);
});

it("drops a partial file that something else was appended to", async () => {
  mockDisk.set(PART, 700_000);
  mockServer.status = 503;
  const outcome = await finish(start({ continuePartial: true }));
  expect(outcome).toMatchObject({ ok: false, error: expect.stringMatching(/HTTP 503/) });
  expect(outcome.interrupted).toBeUndefined();
  expect(mockDisk.size).toBe(0);
});

it("does not continue a file without a digest", async () => {
  mockDisk.set(PART, 700_000);
  await finish(start({ continuePartial: true, expectedSha256: null }));
  expect(mockServer.starts).toEqual([null]);
});

it("counts the partial file as space it already has, and keeps it when space is short", async () => {
  mockDisk.set(PART, 700_000);
  mockServer.free = 300_000;
  await expect(start({ continuePartial: true })).resolves.toMatchObject({ ok: false, interrupted: true });
  expect(mockDisk.get(PART)).toBe(700_000);
  mockServer.free = 400_001;
  await expect(finish(start({ continuePartial: true }))).resolves.toMatchObject({ ok: true });
});

it("ends at once when canceled during a pause", async () => {
  mockServer.drops = [300_000];
  const p = start();
  await jest.advanceTimersByTimeAsync(1_000);
  await cancelDownload("m");
  await expect(p).resolves.toEqual({ ok: false, canceled: true });
  expect(mockDisk.size).toBe(0);
});

it("knows an unfinished download from a finished or a faulty model", () => {
  const row = (over: Partial<InstalledModel>) => isUnfinishedDownload({
    backend: "llama_cpp", artifact: "gguf", hfRepo: "a/b", hfFile: "big.gguf", state: "downloading", resumeToken: null, ...over,
  });
  expect(row({})).toBe(true);
  expect(row({ state: "error", resumeToken: "5" })).toBe(true);
  expect(row({ state: "error" })).toBe(false);
  expect(row({ state: "ready" })).toBe(false);
  // From a direct address: no repository, but a file name.
  expect(row({ hfRepo: null })).toBe(true);
  expect(row({ hfRepo: null, hfFile: null })).toBe(false);
  expect(row({ backend: "qualcomm_npu", artifact: "qairt_context" })).toBe(false);
});
