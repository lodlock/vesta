// apps/mobile/scripts/fetch-engine.js: the finished engine from Bestagon's release. A release that cannot be
// had leads to compiling; a file that is not the pinned one stops everything.

/* eslint-disable @typescript-eslint/no-require-imports */

import { execFileSync } from "child_process";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";

const { fetchEngine } = require("../../scripts/fetch-engine");

let root = "";
const url = "https://example.com/a.tar.gz";
let answers: number[] = [];
let archive: Buffer;
let asked = 0;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "lodnarb-fetch-"));
  fs.mkdirSync(path.join(root, "x", "licenses"), { recursive: true });
  fs.writeFileSync(path.join(root, "x", "a.so"), "library");
  fs.writeFileSync(path.join(root, "x", "licenses", "LICENSE"), "text");
  execFileSync("tar", ["-czf", "a.tar.gz", "-C", "x", "."], { cwd: root });
  archive = fs.readFileSync(path.join(root, "a.tar.gz"));
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
/** 0: no connection. */
const server = async () => {
  asked++;
  const status = answers.shift() ?? 200;
  if (status === 0) throw new Error("no connection");
  return { ok: status === 200, status, arrayBuffer: async () => archive };
};
beforeEach(() => { answers = []; asked = 0; jest.spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => jest.restoreAllMocks());

let n = 0;
const get = async (over = {}, options = {}) => {
  const out = path.join(root, `out${n++}`);
  const sha256 = crypto.createHash("sha256").update(archive).digest("hex");
  const run = () => fetchEngine(out, { url, sha256, ...over }, { check: () => {}, wait: 1, get: server, ...options });
  return { out, run };
};

it("runs in the engine job of GitHub, which has these two folders and no npm packages", () => {
  const mobile = path.join(__dirname, "..", "..");
  for (const d of ["plugins", "scripts"]) {
    fs.cpSync(path.join(mobile, d), path.join(root, "job", d), { recursive: true, filter: (f) => !f.includes("__tests__") });
  }
  const run = (...args: string[]) => {
    try {
      return execFileSync(process.execPath, args, { cwd: path.join(root, "job"), encoding: "utf8", stdio: "pipe" });
    } catch (e) {
      return String((e as { stderr: string }).stderr);
    }
  };
  expect(run("scripts/fetch-engine.js", "--check", "nothing")).toContain("libbestagon-bigmoe-server.so is missing");
  expect(run("-e", 'require("./scripts/engine-pin.js"); console.log("loads")')).toContain("loads");
});

it("unpacks the pinned archive after its files were checked", async () => {
  const seen: string[] = [];
  const { out, run } = await get({}, { check: (dir: string) => seen.push(...fs.readdirSync(dir).sort()) });
  expect(await run()).toBe(true);
  expect(seen).toEqual(["a.so", "licenses"]);
  expect(fs.readFileSync(path.join(out, "licenses", "LICENSE"), "utf8")).toBe("text");
});

it("tries again after an error of the server", async () => {
  answers = [503, 0];
  const { run } = await get();
  expect(await run()).toBe(true);
  expect(asked).toBe(3);
});

it.each([["is not there", [404], 1], ["stays unreachable", [500, 0, 0], 3]])("says no, without a file, when the release %s", async (_name, codes, times) => {
  answers = codes as number[];
  const { out, run } = await get();
  expect(await run()).toBe(false);
  expect(asked).toBe(times);
  expect(fs.existsSync(out)).toBe(false);
});

it("throws, without a file, for another archive or a file in it that is not the pinned one", async () => {
  const other = await get({ sha256: "0".repeat(64) });
  await expect(other.run()).rejects.toThrow("bestagon-source.json expects");
  const inside = await get({}, { check: () => { throw new Error("a.so is not the pinned file"); } });
  await expect(inside.run()).rejects.toThrow("not the pinned file");
  for (const { out } of [other, inside]) expect(fs.existsSync(out)).toBe(false);
});

it("does not mix with files that are already there", async () => {
  const { out, run } = await get();
  fs.mkdirSync(out);
  fs.writeFileSync(path.join(out, "old"), "x");
  await expect(run()).rejects.toThrow("is not empty");
});
