// scripts/add-module-worker.js: the worker is named with the hash of its own build, beside the other engines,
// or nothing is changed and there is a reason.

/* eslint-disable @typescript-eslint/no-require-imports */

import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";

const { add, SOURCE } = require("../../scripts/add-module-worker");
const { WORKER_LIB } = require("../with-module-host");

const elf = (machine: number, text: string) => {
  const head = Buffer.alloc(64);
  head.writeUInt32BE(0x7f454c46, 0);
  head[4] = 2;
  head[5] = 1;
  head.writeUInt16LE(machine, 18);
  return Buffer.concat([head, Buffer.from(text)]);
};
const WORKER = elf(183, "lodnarb_module_get_api_v2 LODNARB_PARENT_PID");
const others = ["libbestagon-bigmoe-server.so", "libbestagon-bigmoe-htp-v81.so"].map((n) => (
  { path: `lib/arm64-v8a/${n}`, sha256: "a".repeat(64), source: "https://github.com/lodlock/Bestagon", commit: "b".repeat(40) }));

let root = "";
const at = (name: string) => path.join(root, name);
const build = (bytes: Buffer | null) => (target: string) => {
  if (bytes) fs.writeFileSync(target, bytes);
  return bytes && target;
};
const run = (bytes: Buffer | null = WORKER) => add(at("in.json"), at("out.json"), build(bytes), () => "c".repeat(40));

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "lodnarb-add-worker-"));
  fs.writeFileSync(at("in.json"), JSON.stringify(others));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

it("adds the worker once, and keeps the other engines", () => {
  const entry = { path: `lib/arm64-v8a/${WORKER_LIB}`, sha256: crypto.createHash("sha256").update(WORKER).digest("hex"), source: SOURCE, commit: "c".repeat(40) };
  expect(run()).toBeNull();
  expect(JSON.parse(fs.readFileSync(at("out.json"), "utf8"))).toEqual([...others, entry]);
  fs.copyFileSync(at("out.json"), at("in.json"));
  expect(run()).toBeNull();
  expect(JSON.parse(fs.readFileSync(at("out.json"), "utf8"))).toEqual([...others, entry]);
});

it.each([
  ["cannot be built", null, "no Android NDK"],
  ["is for another processor", elf(62, "lodnarb_module_get_api_v2 LODNARB_PARENT_PID"), "not the library its name says"],
  ["talks to the NPU itself", Buffer.concat([WORKER, Buffer.from("remote_handle64_open")]), "contains remote_handle64_open"],
])("writes nothing when the worker %s", (_, bytes, reason) => {
  expect(run(bytes)).toContain(reason);
  expect(fs.existsSync(at("out.json"))).toBe(false);
});
