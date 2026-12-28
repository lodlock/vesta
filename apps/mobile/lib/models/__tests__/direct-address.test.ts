/** @jest-environment node */
// A real small web server on this machine, in the ways servers differ; Expo's downloader is a fake
// with the same behaviour (it appends from the resume position, and gives null after a cancel).

import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  checkAddress, checkRedirect, forgetAddress, hideAddress, inspectAddress, locate, mayContinue, sameFile, saveAddress,
  savedAddress, type FetchFn,
} from "../direct-address";
import { downloadModel, modelPathFor, tempPathFor } from "../download-manager";

const mockDisk = new Map<string, Buffer>();
const mockConfig = new Map<string, string>();
let mockFree = 500e9;
jest.mock("../../storage/database", () => ({
  getConfig: async (k: string) => mockConfig.get(k) ?? null,
  setConfig: async (k: string, v: string) => { mockConfig.set(k, v); },
  deleteConfig: async (k: string) => { mockConfig.delete(k); },
}));
jest.mock("../../native/file-hash", () => ({
  ...jest.requireActual("../../native/file-hash"),
  sha256File: async (p: string) => jest.requireActual("node:crypto").createHash("sha256").update(mockDisk.get(p)!).digest("hex"),
}));
jest.mock("expo-file-system/legacy", () => ({
  documentDirectory: "file:///docs/",
  getInfoAsync: async (p: string) => mockDisk.has(p) ? { exists: true, size: mockDisk.get(p)!.length } : { exists: p.endsWith("/") },
  makeDirectoryAsync: async () => {},
  getFreeDiskStorageAsync: async () => mockFree,
  deleteAsync: async (p: string) => { mockDisk.delete(p); },
  moveAsync: async ({ from, to }: { from: string; to: string }) => { mockDisk.set(to, mockDisk.get(from)!); mockDisk.delete(from); },
  createDownloadResumable: (
    url: string, path: string, o: { headers?: Record<string, string> },
    progress: (p: { totalBytesWritten: number; totalBytesExpectedToWrite: number }) => void, token?: string,
  ) => {
    let req: import("node:http").ClientRequest | undefined;
    let canceled = false;
    const run = () => new Promise((resolve, reject) => {
      if (!token) mockDisk.set(path, Buffer.alloc(0));
      req = jest.requireActual("node:http").get(url, { headers: { ...o.headers, ...(token ? { Range: `bytes=${token}-` } : {}) } },
        (res: import("node:http").IncomingMessage) => {
          res.on("data", (d: Buffer) => {
            mockDisk.set(path, Buffer.concat([mockDisk.get(path)!, d]));
            progress({ totalBytesWritten: mockDisk.get(path)!.length, totalBytesExpectedToWrite: Number(res.headers["content-length"] ?? -1) });
          });
          res.on("end", () => resolve({ uri: path, status: res.statusCode, headers: {} }));
          res.on("error", (e: Error) => (canceled ? resolve(undefined) : reject(e)));
        });
      req!.on("error", (e: Error) => (canceled ? resolve(undefined) : reject(e)));
    });
    const stop = async () => { canceled = true; req?.destroy(); return { resumeData: "" }; };
    return { downloadAsync: run, resumeAsync: run, cancelAsync: stop, pauseAsync: stop, savable: () => ({}) };
  },
}));

const str = (s: string) => { const b = Buffer.from(s); const n = Buffer.alloc(8); n.writeUInt32LE(b.length); return Buffer.concat([n, b]); };
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = (n: number) => Buffer.concat([u32(n), u32(0)]);
/** The file type comes after a long vocabulary, as llama.cpp's quantizer writes it. */
const MODEL = Buffer.concat([
  Buffer.from("GGUF"), u32(3), u64(1), u64(4),
  str("general.architecture"), u32(8), str("qwen3moe"),
  str("general.name"), u32(8), str("Trip Model"),
  str("tokenizer.ggml.tokens"), u32(9), u32(8), u64(3), str("a".repeat(900_000)), str("b".repeat(900_000)), str("c"),
  str("general.file_type"), u32(4), u32(15),
  Buffer.alloc(400_000, 7),
]);
const SHA = jest.requireActual("node:crypto").createHash("sha256").update(MODEL).digest("hex");

let server: http.Server;
let base = "";
let mode = { ranges: true, size: true, etag: "one" as string | null, dropAfter: [] as number[], redirect: "" };
let asked: (string | undefined)[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    asked.push(req.headers.range);
    if (mode.redirect && req.url!.startsWith("/go")) { res.writeHead(302, { Location: mode.redirect }).end(); return; }
    if (req.url!.startsWith("/page")) { res.end("<html>".repeat(1000)); return; }
    if (!req.url!.startsWith("/m")) { res.writeHead(404).end(); return; }
    const part = mode.ranges ? /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? "") : null;
    const from = part ? Number(part[1]) : 0;
    const to = part?.[2] ? Math.min(Number(part[2]) + 1, MODEL.length) : MODEL.length;
    const body = MODEL.subarray(from, to);
    res.writeHead(part ? 206 : 200, {
      ...(mode.etag ? { ETag: mode.etag } : {}),
      ...(mode.size ? { "Content-Length": body.length } : {}),
      ...(part ? { "Content-Range": `bytes ${from}-${to - 1}/${MODEL.length}` } : {}),
    });
    // Only the download itself is cut: it asks for everything to the end.
    const drop = !part || !part[2] ? mode.dropAfter.shift() : undefined;
    if (drop === undefined) res.end(body);
    else res.write(body.subarray(0, drop), () => setTimeout(() => res.destroy(), 30));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server.closeAllConnections(); server.close(); });
beforeEach(() => {
  mockDisk.clear(); mockConfig.clear(); asked = []; mockFree = 500e9;
  mode = { ranges: true, size: true, etag: "one", dropAfter: [], redirect: "" };
});

/** The test setup replaces the global fetch, so this is Node's own client in the shape of Expo's. */
const nodeFetch: FetchFn = (url, init) => new Promise((resolve, reject) => {
  const req = http.get(url, { headers: init.headers }, (res) => {
    const body = res[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
    resolve({
      status: res.statusCode!,
      headers: { get: (n) => (res.headers[n.toLowerCase()] as string | undefined) ?? null },
      body: { getReader: () => ({ read: async () => { const r = await body.next(); return { done: !!r.done, value: r.value }; }, cancel: async () => {} }) },
    });
    res.on("error", () => {});
  });
  req.on("error", reject);
  init.signal.addEventListener("abort", () => req.destroy());
});
const load = async (over: { sha?: string; continuePartial?: boolean } = {}) => {
  const file = await inspectAddress(`${base}/m.gguf`, nodeFetch);
  return downloadModel({
    modelId: "m", url: file.url, fileName: file.fileName, expectedBytes: file.size ?? 0, expectedSha256: over.sha,
    continuePartial: over.continuePartial,
    ...(file.ranges && file.size ? { mayContinue: () => mayContinue(file.url, file, nodeFetch) } : {}),
  });
};
const FINAL = modelPathFor("m.gguf");
const PART = tempPathFor(FINAL);

describe("which addresses are allowed", () => {
  it("takes HTTPS everywhere and HTTP only for this phone", () => {
    expect(checkAddress(" https://example.com/a.gguf ").host).toBe("example.com");
    expect(checkAddress("http://localhost:54321/a.gguf").href).toBe("http://127.0.0.1:54321/a.gguf");
    for (const bad of ["http://example.com/a.gguf", "http://192.168.1.5/a.gguf", "http://localhost.example.com/a", "http://127.0.0.1@example.com/a"]) {
      expect(() => checkAddress(bad)).toThrow(/not encrypted/);
    }
    for (const bad of ["", "a.gguf", "ftp://example.com/a", "file:///a.gguf"]) expect(() => checkAddress(bad)).toThrow(/not a web address/);
  });

  it("follows no redirect to HTTP or from outside to this phone", () => {
    const from = new URL("https://user-key.example.com/a?key=secret");
    expect(checkRedirect(from, "/b.gguf").href).toBe("https://user-key.example.com/b.gguf");
    for (const to of ["http://example.com/b", "http://localhost:1/b", "https://127.0.0.1/b", "https://localhost/b"]) {
      expect(() => checkRedirect(from, to)).toThrow(/does not follow/);
    }
  });

  it("leaves only the host of an address in a text", () => {
    expect(hideAddress('GET https://me:pw@files.example.com:8443/x/y.gguf?token=abc failed')).toBe("GET files.example.com:8443 failed");
  });
});

describe("looking at the file first", () => {
  it.each([true, false])("reads what it is from the header, with parts on request: %s", async (ranges) => {
    mode.ranges = ranges;
    expect(await inspectAddress(`${base}/m.gguf?key=secret`, nodeFetch)).toMatchObject({
      fileName: "m.gguf", size: MODEL.length, ranges, name: "Trip Model", architecture: "qwen3moe", quant: "Q4_K_M",
    });
  });

  it("says that the size is unknown", async () => {
    mode = { ...mode, ranges: false, size: false };
    expect((await inspectAddress(`${base}/m`, nodeFetch))).toMatchObject({ size: null, fileName: "Trip-Model.gguf" });
  });

  it("refuses what is no model, a missing file and one part of several, and never shows a key", async () => {
    await expect(inspectAddress(`${base}/page?key=secret`, nodeFetch)).rejects.toThrow(/no GGUF model/);
    const missing = await inspectAddress(`${base}/x?key=secret`, nodeFetch).catch((e: Error) => e.message);
    expect(missing).toMatch(/HTTP 404/);
    expect(missing).not.toMatch(/secret/);
    await expect(inspectAddress(`${base}/m-00001-of-00002.gguf`, nodeFetch)).rejects.toThrow(/several parts/);
    await expect(inspectAddress("http://localhost:1/m.gguf", nodeFetch)).rejects.toThrow(/could not be reached/);
  });

  it("follows a redirect on this phone and goes on from where the file is", async () => {
    mode.redirect = "/m.gguf";
    expect((await inspectAddress(`${base}/go`, nodeFetch)).url).toMatch(/\/m\.gguf$/);
    mode.redirect = "http://example.com/m.gguf";
    await expect(inspectAddress(`${base}/go`, nodeFetch)).rejects.toThrow(/does not follow/);
  });
});

describe("loading it", () => {
  it("is whole and checked against the SHA-256 that was given", async () => {
    await expect(load({ sha: SHA })).resolves.toMatchObject({ ok: true, verified: true, sizeBytes: MODEL.length });
    expect(mockDisk.get(FINAL)!.equals(MODEL)).toBe(true);
    await expect(load({ sha: "0".repeat(64) })).resolves.toMatchObject({ ok: false });
  });

  it("goes on from the byte it had after a break, without a checksum", async () => {
    mode.dropAfter = [1_000_000];
    await expect(load()).resolves.toMatchObject({ ok: true, verified: false });
    expect(mockDisk.get(FINAL)!.equals(MODEL)).toBe(true);
    expect(asked.filter((r) => /^bytes=\d{4,}-$/.test(r ?? ""))).toHaveLength(1);
  }, 20_000);

  it("begins again when the file on the server is another one now", async () => {
    mockDisk.set(PART, Buffer.alloc(5_000, 1));
    const begun = await inspectAddress(`${base}/m.gguf`, nodeFetch);
    mode.etag = "two";
    expect(sameFile(begun, await locate(`${base}/m.gguf`, nodeFetch))).toBe(false);
    expect(await mayContinue(begun.url, begun, nodeFetch)).toBe("no");
    await expect(load({ continuePartial: false })).resolves.toMatchObject({ ok: true });
    expect(mockDisk.get(FINAL)!.equals(MODEL)).toBe(true);
  });

  it("a server without parts: a break is the end, and nothing is added to it", async () => {
    mode.ranges = false;
    const file = await inspectAddress(`${base}/m.gguf`, nodeFetch);
    mode.dropAfter = [1_000_000];
    const out = await downloadModel({ modelId: "m", url: file.url, fileName: "m.gguf", expectedBytes: file.size! });
    expect(out.ok).toBe(false);
    expect(out.interrupted).toBeUndefined();
    expect(mockDisk.has(FINAL)).toBe(false);
  });

  it("a file of unknown size stops when the phone gets full, and leaves nothing", async () => {
    mode = { ...mode, ranges: false, size: false };
    mockFree = 0.5e9;
    const file = await inspectAddress(`${base}/m.gguf`, nodeFetch);
    // The connection stays open, as with gigabytes still to come.
    const listener = server.listeners("request")[0] as http.RequestListener;
    server.removeAllListeners("request");
    server.on("request", (_q, res) => { res.writeHead(200); res.write(MODEL.subarray(0, 100_000)); });
    try {
      await expect(downloadModel({ modelId: "m", url: file.url, fileName: "m.gguf", expectedBytes: 0 }))
        .resolves.toMatchObject({ ok: false, error: expect.stringMatching(/full/) });
    } finally {
      server.removeAllListeners("request");
      server.on("request", listener);
    }
    expect(mockDisk.size).toBe(0);
  });
});

it("the address is kept for continuing only, and goes with the entry", async () => {
  await saveAddress("m", { address: "https://h/m?key=1", size: 5, ranges: true, version: null, sha256: null });
  expect(await savedAddress("m")).toMatchObject({ address: "https://h/m?key=1", size: 5 });
  await forgetAddress("m");
  expect(mockConfig.size).toBe(0);
});
