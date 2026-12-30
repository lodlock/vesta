// scripts/add-music-engine.js: YuE2's AAR from its CI job goes into the app beside the Bestagon engine it
// was compiled against, or nothing is changed and there is a reason. Then the gate reads the finished app.
// The pins are those of small files made here; the real files are not in the repository.

/* eslint-disable @typescript-eslint/no-require-imports */

import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";

jest.mock("../music-engine-hashes.json", () => {
  const { createHash } = require("crypto");
  const hash = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
  const real = jest.requireActual("../music-engine-hashes.json");
  const library = (text: string) => {
    const b = Buffer.concat([Buffer.alloc(64), Buffer.from(text)]);
    b.writeUInt32BE(0x7f454c46, 0);
    b[4] = 2;
    b[5] = 1;
    b.writeUInt16LE(183, 18);
    return b;
  };
  const libs = { "libyue2engine.so": library("htp_iface libbestagon-bigmoe-htp- libcdsprpc"), "libyue2probe.so": library("libcdsprpc") };
  return {
    ...real,
    libs,
    native: Object.fromEntries(Object.entries(libs).map(([n, b]) => [n, hash(b)])),
    licenses: Object.fromEntries(Object.keys(real.licenses).map((n) => [n, hash(n)])),
  };
});

jest.mock("../bigmoe-engine-licenses.json", () => ({
  "Bestagon-NOTICE": require("crypto").createHash("sha256").update("notice").digest("hex"),
}));

const JSZip = require("jszip");
const { add } = require("../../scripts/add-music-engine");
const { PACKAGE_DIR } = require("../with-music-engine");
const gate = require("../public-apk-gate");
const mocked = require("../music-engine-hashes.json");
const source = require("../music-source.json");

const sha = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");
const LICENSES = Object.keys(mocked.licenses);
const entry = (name: string, sha256: string, repo = "lodlock/Bestagon", commit = "b".repeat(40)) => (
  { path: `lib/arm64-v8a/${name}`, sha256, source: `https://github.com/${repo}`, commit });
const bestagon = [entry("libbestagon-bigmoe-server.so", "a".repeat(64)), entry(mocked.needs.library, mocked.needs.sha256)];
const music = Object.entries<string>(mocked.native).map(([n, h]) => entry(n, h, source.repository, source.commit));

let root = "";
let pins = mocked;
const at = (...p: string[]) => path.join(root, ...p);
const run = () => add(at("built"), at("engines.json"), at("mobile"), pins);
const manifest = () => JSON.parse(fs.readFileSync(at("engines.json"), "utf8"));

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "lodnarb-music-"));
  fs.mkdirSync(at("built", "licenses"), { recursive: true });
  const zip = new JSZip();
  for (const [n, b] of Object.entries(mocked.libs)) zip.file(`jni/arm64-v8a/${n}`, b);
  const aar = await zip.generateAsync({ type: "nodebuffer" });
  pins = { ...mocked, aar: { ...mocked.aar, sha256: sha(aar) } };
  fs.writeFileSync(at("built", pins.aar.file), aar);
  fs.writeFileSync(at("built", "manifest.json"), JSON.stringify({ sha256: sha(aar), needs: mocked.needs }));
  for (const n of LICENSES) fs.writeFileSync(at("built", "licenses", n), n);
  fs.writeFileSync(at("engines.json"), JSON.stringify(bestagon));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

it("copies the package and adds its two libraries after the Bestagon engine", async () => {
  expect(await run()).toBeNull();
  expect(manifest()).toEqual([...bestagon, ...music]);
  expect(fs.readdirSync(at("mobile", PACKAGE_DIR)).sort()).toEqual(["licenses", "manifest.json", pins.aar.file].sort());
  expect(fs.readdirSync(at("mobile", PACKAGE_DIR, "licenses")).sort()).toEqual([...LICENSES].sort());
});

it.each<[string, () => void, string]>([
  ["another AAR than the pinned one", () => fs.appendFileSync(at("built", pins.aar.file), "x"), "SHA-256 mismatch"],
  ["a missing licence", () => fs.rmSync(at("built", "licenses", LICENSES[0])), "was not built"],
  ["a changed licence", () => fs.appendFileSync(at("built", "licenses", LICENSES[0]), "x"), "not the pinned text"],
  ["an app without the Bestagon engine", () => fs.writeFileSync(at("engines.json"), "[]"), "required with YuE2"],
  ["another NPU library", () => fs.writeFileSync(at("engines.json"), JSON.stringify([bestagon[0], { ...bestagon[1], sha256: "0".repeat(64) }])), "does not match YuE2's"],
])("changes nothing for %s", async (_name, spoil, reason) => {
  spoil();
  const before = manifest();
  expect(await run()).toContain(reason);
  expect(manifest()).toEqual(before);
  expect(fs.existsSync(at("mobile"))).toBe(false);
});

describe("the finished app with music", () => {
  // The Bestagon pair cannot be faked (one hash is YuE2's own pin), so its findings are left out here.
  async function findings(change: (files: Record<string, string | Buffer>) => void) {
    const files: Record<string, string | Buffer> = {};
    for (const [n, b] of Object.entries<Buffer>(mocked.libs)) files[`lib/arm64-v8a/${n}`] = b;
    for (const n of LICENSES) files[gate.MUSIC_LICENSE_DIR + n] = n;
    files["assets/licenses/bigmoe/Bestagon-NOTICE.txt"] = "notice";
    change(files);
    const zip = new JSZip();
    for (const [n, b] of Object.entries(files)) zip.file(n, b);
    const { findings: all } = await gate.inspectApk(await zip.generateAsync({ type: "nodebuffer" }), gate.parseEngineManifest([...bestagon, ...music]));
    return all.map((f: { rule: string; file: string }) => `${f.rule} ${f.file}`)
      .filter((f: string) => !gate.REQUIRED.some((r: string) => f.endsWith(r)) && !bestagon.some((b) => f.endsWith(b.path)));
  }
  const licence = gate.MUSIC_LICENSE_DIR + LICENSES[0];

  it("passes with the libraries and all licences", async () => {
    expect(await findings(() => {})).toEqual([]);
  });

  it("is refused without a licence, or with a changed one", async () => {
    expect(await findings((f) => { delete f[licence]; })).toEqual([`MISSING ${licence}`]);
    expect(await findings((f) => { f[licence] = "x"; })).toEqual([`ENGINE ${licence}`]);
  });

  it("is refused without one of the libraries", async () => {
    expect(await findings((f) => { delete f["lib/arm64-v8a/libyue2probe.so"]; })).toEqual(["MISSING lib/arm64-v8a/libyue2probe.so"]);
  });

  it("may hold no second NPU library, whatever its name and wherever it is", async () => {
    const dsp = Buffer.from(mocked.libs["libyue2probe.so"]).fill(0, 64);
    dsp.writeUInt16LE(164, 18);
    for (const file of ["lib/arm64-v8a/libother.so", `assets/${mocked.needs.library}`]) {
      expect(await findings((f) => { f[file] = dsp; })).toEqual([`HEXAGON ${file}`]);
    }
  });
});
