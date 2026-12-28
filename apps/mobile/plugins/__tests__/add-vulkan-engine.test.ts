// scripts/add-vulkan-engine.js: the engine a CI job built goes into the app beside Bestagon's, or
// nothing is changed and there is a reason.

/* eslint-disable @typescript-eslint/no-require-imports */

import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";

const { add } = require("../../scripts/add-vulkan-engine");
const { LIBRARY, LICENSES, PACKAGE_DIR } = require("../vulkan-engine-package");
const source = require("../../native/vulkan-engine/sources.json")["llama.cpp"];

const library = Buffer.concat([Buffer.alloc(64), Buffer.from("ggml_vulkan libvulkan.so")]);
library.writeUInt32BE(0x7f454c46, 0);
library[4] = 2;
library[5] = 1;
library.writeUInt16LE(183, 18);
const entry = { path: `lib/arm64-v8a/${LIBRARY}`, sha256: crypto.createHash("sha256").update(library).digest("hex"), source: source.url, commit: source.commit };
const bestagon = ["libbestagon-bigmoe-server.so", "libbestagon-bigmoe-htp-v81.so"].map((n) => (
  { path: `lib/arm64-v8a/${n}`, sha256: "a".repeat(64), source: "https://github.com/lodlock/Bestagon", commit: "b".repeat(40) }));

let root = "";
const at = (...p: string[]) => path.join(root, ...p);
const run = () => add(at("built"), at("engines.json"), at("mobile"));
const manifest = () => JSON.parse(fs.readFileSync(at("engines.json"), "utf8"));
const write = (e: object) => fs.writeFileSync(at("built", "engine.json"), JSON.stringify([e]));

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "lodnarb-vulkan-"));
  fs.mkdirSync(at("built", "licenses"), { recursive: true });
  fs.writeFileSync(at("built", LIBRARY), library);
  for (const n of Object.keys(LICENSES)) fs.writeFileSync(at("built", "licenses", n), "text");
  write(entry);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

it("copies the engine with its licences and starts a manifest", () => {
  expect(run()).toBeNull();
  expect(fs.readFileSync(at("mobile", PACKAGE_DIR, LIBRARY))).toEqual(library);
  expect(fs.readdirSync(at("mobile", PACKAGE_DIR, "licenses")).sort()).toEqual(Object.keys(LICENSES).sort());
  expect(manifest()).toEqual([entry]);
});

it("keeps the Bestagon engine in the manifest", () => {
  fs.writeFileSync(at("engines.json"), JSON.stringify(bestagon));
  expect(run()).toBeNull();
  expect(manifest()).toEqual([...bestagon, entry]);
});

it.each([
  ["another file than the one built", () => fs.appendFileSync(at("built", LIBRARY), "x"), "is not the file"],
  ["a missing licence", () => fs.rmSync(at("built", "licenses", "llama.cpp.txt")), "is missing"],
  ["another source", () => write({ ...entry, commit: "c".repeat(40) }), "it was built from"],
])("changes nothing for %s", (_name, spoil, reason) => {
  fs.writeFileSync(at("engines.json"), JSON.stringify(bestagon));
  spoil();
  expect(run()).toContain(reason);
  expect(manifest()).toEqual(bestagon);
  expect(fs.existsSync(at("mobile"))).toBe(false);
});
