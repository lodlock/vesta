// apps/mobile/scripts/prepare-engine.js: a CI-built Bestagon engine goes into the app only
// when it is exactly the pair the app's plugin pins; otherwise a reason, and
// nothing is copied, so that the app can still be built without it.

/* eslint-disable @typescript-eslint/no-require-imports */

import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";

const { prepare } = require("../../scripts/prepare-engine");
const COMMIT = "b".repeat(40);

function elf(machine: number, text: string): Buffer {
  const head = Buffer.alloc(64);
  head.writeUInt32BE(0x7f454c46, 0);
  head[4] = 2;
  head[5] = 1;
  head.writeUInt16LE(machine, 18);
  return Buffer.concat([head, Buffer.from(text)]);
}

const HTP = "libbestagon-bigmoe-htp-v81.so";
const SERVER = "libbestagon-bigmoe-server.so";

describe("prepare-engine", () => {
  let root = "";
  let built = "";
  let mobile = "";
  const manifest = () => path.join(root, "engine.json");
  const run = (commit = COMMIT) => prepare(built, commit, manifest(), mobile);

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "lodnarb-engine-"));
    built = path.join(root, "built");
    mobile = path.join(root, "mobile");
    fs.mkdirSync(path.join(built, "licenses"), { recursive: true });
    fs.mkdirSync(path.join(mobile, "plugins"), { recursive: true });
    fs.writeFileSync(path.join(built, HTP), elf(164, `htp_iface ${HTP}`));
    fs.writeFileSync(path.join(built, SERVER), elf(183, "htp_iface libcdsprpc.so libbestagon-bigmoe-htp-"));
    fs.writeFileSync(path.join(built, "licenses", "LICENSE"), "text");
    const pins = Object.fromEntries(
      [SERVER, HTP].map((n) => [n, crypto.createHash("sha256").update(fs.readFileSync(path.join(built, n))).digest("hex")]),
    );
    fs.writeFileSync(
      path.join(mobile, "plugins", "with-bigmoe-engine.js"),
      `module.exports = { LIBRARIES: ${JSON.stringify(pins)}, LICENSES: ["LICENSE"], PACKAGE_DIR: "native/bigmoe-package" };`,
    );
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("copies the pinned pair with its licence and names it in the manifest", () => {
    expect(run()).toBeNull();
    for (const f of [HTP, SERVER, "licenses/LICENSE"]) {
      expect(fs.existsSync(path.join(mobile, "native/bigmoe-package", f))).toBe(true);
    }
    const entries = JSON.parse(fs.readFileSync(manifest(), "utf8"));
    expect(entries.map((e: { path: string }) => e.path)).toEqual([`lib/arm64-v8a/${SERVER}`, `lib/arm64-v8a/${HTP}`]);
    expect(entries[0].commit).toBe(COMMIT);
    expect(entries[0].source).toBe("https://github.com/lodlock/Bestagon");
  });

  it.each([
    ["no plugin in this branch", () => fs.rmSync(path.join(mobile, "plugins", "with-bigmoe-engine.js")), "no plugins/with-bigmoe-engine.js"],
    ["a missing file", () => fs.rmSync(path.join(built, HTP)), "was not built"],
    ["other bytes", () => fs.appendFileSync(path.join(built, HTP), "x"), "expects"],
  ])("gives a reason and copies nothing: %s", (_name, breakIt, reason) => {
    breakIt();
    expect(run()).toContain(reason);
    expect(fs.existsSync(path.join(mobile, "native"))).toBe(false);
    expect(fs.existsSync(manifest())).toBe(false);
  });

  it("gives a reason for a commit that is not one", () => {
    expect(run("v0.2.0")).toContain("names no commit");
    expect(fs.existsSync(manifest())).toBe(false);
  });
});
