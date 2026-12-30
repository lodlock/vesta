// apps/mobile/scripts/engine-pin.js: the Bestagon commit this app is built with. A wrong pin ends in one
// line that says what to change, before anything is compiled.

/* eslint-disable @typescript-eslint/no-require-imports */

import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

const { readPin, readRelease, checkSource, checkMusicSource } = require("../../scripts/engine-pin");
const HASHES = { "a.so": "a".repeat(64), "b.so": "b".repeat(64) };
const sums = (h: Record<string, string>) => "# What it builds.\n" + Object.entries(h).map(([n, s]) => `${s}  ${n}\n`).join("");

let root = "";
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "lodnarb-pin-")); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

/** A repository like Bestagon's, with one commit. */
function source(files: Record<string, string>): { url: string; commit: string } {
  const git = (...a: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { encoding: "utf8" });
  git("init", "-q");
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), text);
  }
  git("add", "-A");
  git("commit", "-q", "-m", "one");
  return { url: root, commit: git("rev-parse", "HEAD").trim() };
}

describe("the pin in the repository", () => {
  it("names a repository and a full commit", () => {
    expect(readPin()).toEqual({ repository: "lodlock/Bestagon", commit: expect.stringMatching(/^[0-9a-f]{40}$/) });
    expect(readPin("music-source.json")).toEqual({ repository: "lodlock/YuE2-Android", commit: expect.stringMatching(/^[0-9a-f]{40}$/) });
  });

  it.each([
    ["a short commit", { repository: "o/r", commit: "22ac4ad" }, "full commit"],
    ["a tag", { repository: "o/r", commit: "v0.2.0" }, "full commit"],
    ["no commit", { repository: "o/r" }, "full commit"],
    ["an address", { repository: "https://github.com/o/r", commit: "a".repeat(40) }, "owner/name"],
    ["an option for Git", { repository: "--x/r", commit: "a".repeat(40) }, "owner/name"],
  ])("refuses %s", (_name, pin, reason) => {
    const file = path.join(root, "pin.json");
    fs.writeFileSync(file, JSON.stringify(pin));
    expect(() => readPin(file)).toThrow(reason);
  });

  it("names the release that has the finished engine", () => {
    const { tag, url, sha256 } = readRelease(readPin());
    expect(url).toBe(`https://github.com/lodlock/Bestagon/releases/download/${tag}/bestagon-bigmoe-arm64-v8a.tar.gz`);
    expect(sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each([
    ["no release", undefined],
    ["no hash", { tag: "v1", file: "a.tar.gz" }],
    ["a path as its file", { tag: "v1", file: "../a.tar.gz", sha256: "a".repeat(64) }],
    ["a path as its tag", { tag: "v1/../x", file: "a.tar.gz", sha256: "a".repeat(64) }],
  ])("refuses a pin with %s", (_name, release) => {
    const file = path.join(root, "pin.json");
    fs.writeFileSync(file, JSON.stringify({ repository: "o/r", release }));
    expect(() => readRelease({ repository: "o/r" }, file)).toThrow('"release" needs');
  });

  it("refuses a file that is no JSON", () => {
    const file = path.join(root, "pin.json");
    fs.writeFileSync(file, "{");
    expect(() => readPin(file)).toThrow("cannot be read");
  });
});

describe("the pinned commit", () => {
  const check = (s: { url: string; commit: string }, hashes = HASHES) => checkSource({ repository: "o/r", commit: s.commit }, hashes, s.url);

  it("is accepted when it promises exactly the files LODNARB expects", () => {
    expect(check(source({ "bigmoe/SHA256SUMS": sums(HASHES) }))).toBeNull();
  });

  it("is refused with both hashes when it builds another file", () => {
    const said = check(source({ "bigmoe/SHA256SUMS": sums({ ...HASHES, "b.so": "c".repeat(64) }) }));
    expect(said).toContain("b.so");
    expect(said).toContain("c".repeat(64));
    expect(said).toContain("b".repeat(64));
    expect(said).not.toContain("\n");
  });

  it("is refused when it lists a file not at all, or has no list", () => {
    expect(check(source({ "bigmoe/SHA256SUMS": sums({ "a.so": HASHES["a.so"] }) }))).toContain("not listed");
    fs.rmSync(path.join(root, "bigmoe"), { recursive: true });
    expect(check(source({ README: "x" }))).toContain("no bigmoe/SHA256SUMS");
  });

  it("is refused in one line when it was never pushed", () => {
    const said = check({ ...source({ README: "x" }), commit: "d".repeat(40) });
    expect(said).toContain("Is it pushed?");
    expect(said).not.toContain("\n");
  });
});

it("the YuE2 commit must hold the files its AAR was made from", () => {
  const s = source({ README: "x" });
  const tree = execFileSync("git", ["-C", root, "rev-parse", "HEAD^{tree}"], { encoding: "utf8" }).trim();
  const check = (commit: string, yue2_tree: string) => checkMusicSource({ repository: "o/r", commit }, { yue2_tree }, s.url);
  expect(check(s.commit, tree)).toBeNull();
  expect(check(s.commit, "e".repeat(40))).toContain("Change both files together");
  expect(check("d".repeat(40), tree)).toMatch(/^YuE2 commit .*Is it pushed\?/);
});
