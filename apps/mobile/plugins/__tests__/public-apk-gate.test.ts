// The gate that decides whether a finished APK may be published. Synthetic APKs
// here; the run against a real one is recorded in docs/RELEASING.md.

/* eslint-disable @typescript-eslint/no-require-imports */

import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";

// The real texts are not in the repository.
jest.mock("../bigmoe-engine-licenses.json", () => {
  const hash = require("crypto").createHash("sha256").update("licence").digest("hex");
  return { "Bestagon-LICENSE": hash, "vendor/NOTICES.txt": hash };
});

const JSZip = require("jszip");
const gate = require("../public-apk-gate");

const { readDexClasses } = require("../dex-methods");
const { dex } = require("./dex-fixture");

type Files = Record<string, Buffer | string>;

const HEXAGON = 164;
const AARCH64 = 183;
const ENGINE = "lib/arm64-v8a/libbestagon-bigmoe-htp-v81.so";
const SERVER = "lib/arm64-v8a/libbestagon-bigmoe-server.so";

function elf(machine: number, text = ""): Buffer {
  const head = Buffer.alloc(64);
  head.writeUInt32BE(0x7f454c46, 0);
  head[4] = 2; // 64-bit
  head[5] = 1; // little-endian
  head.writeUInt16LE(machine, 18);
  return Buffer.concat([head, Buffer.from(text)]);
}

function goodFiles(): Files {
  const files: Files = {};
  for (const f of gate.REQUIRED) files[f] = f.endsWith(".so") ? elf(AARCH64, "ggml") : "content";
  files[gate.GPU_LIBRARY] = elf(AARCH64, "libOpenCL.so");
  return files;
}

async function zip(files: Files): Promise<Buffer> {
  const z = new JSZip();
  for (const [name, content] of Object.entries(files)) z.file(name, content);
  return z.generateAsync({ type: "nodebuffer" });
}

async function rules(extra: Files, engines?: Map<string, unknown>): Promise<string[]> {
  const licences = Object.fromEntries([...gate.licenseFiles(engines ?? new Map()).keys()].map((f) => [f, "licence"]));
  const result = await gate.inspectApk(await zip({ ...goodFiles(), ...licences, ...extra }), engines);
  expect(result.ok).toBe(result.findings.length === 0);
  return result.findings.map((f: { rule: string; file: string }) => `${f.rule} ${f.file}`);
}

const entry = (file: string, bytes: Buffer) => ({
  path: file,
  sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
  source: "https://github.com/lodlock/Bestagon",
  commit: "a".repeat(40),
});
const SERVER_BYTES = elf(AARCH64, "htp_iface remote_handle64_open libcdsprpc.so libbestagon-bigmoe-htp-");
const engineFor = (htp: Buffer, over = {}) =>
  gate.parseEngineManifest([{ ...entry(ENGINE, htp), ...over }, entry(SERVER, SERVER_BYTES)]);

describe("public APK gate", () => {
  describe("the YuE2 music engine", () => {
    const engFile = "lib/arm64-v8a/libyue2engine.so";
    const probeFile = "lib/arm64-v8a/libyue2probe.so";

    it("refuses YuE2 libraries without an engine manifest", async () => {
      const eng = elf(AARCH64, "htp_iface libbestagon-bigmoe-htp-");
      const probe = elf(AARCH64, "libcdsprpc");
      expect(await rules({ [engFile]: eng })).toEqual([`ENGINE ${engFile}`, `CONTENT ${engFile}`]);
      expect(await rules({ [probeFile]: probe })).toEqual([`ENGINE ${probeFile}`, `CONTENT ${probeFile}`]);
    });

    it("refuses YuE2 manifest entries with unpinned hashes or missing Bestagon library", () => {
      const engHash = gate.MUSIC_PINS.native["libyue2engine.so"];
      const probeHash = gate.MUSIC_PINS.native["libyue2probe.so"];
      const htpHash = gate.MUSIC_PINS.needs.sha256;
      const src = "https://github.com/lodlock/YuE2-Android";
      const commit = "b".repeat(40);
      const valid = [
        { path: engFile, sha256: engHash, source: src, commit },
        { path: probeFile, sha256: probeHash, source: src, commit },
        { path: ENGINE, sha256: htpHash, source: "https://github.com/lodlock/Bestagon", commit: "a".repeat(40) },
        { path: SERVER, sha256: "c".repeat(64), source: "https://github.com/lodlock/Bestagon", commit: "a".repeat(40) },
      ];
      expect(() => gate.parseEngineManifest(valid)).not.toThrow();
      expect(() => gate.parseEngineManifest(valid.slice(0, 1))).toThrow(/missing/);
      expect(() =>
        gate.parseEngineManifest([{ ...valid[0], sha256: "0".repeat(64) }, valid[1], valid[2], valid[3]]),
      ).toThrow(/does not match pinned/);
      expect(() =>
        gate.parseEngineManifest([valid[0], valid[1], { ...valid[2], sha256: "0".repeat(64) }, valid[3]]),
      ).toThrow(/does not match YuE2's required/);
      expect(() => gate.parseEngineManifest(valid.slice(0, 2))).toThrow(/required with YuE2/);
    });

    describe("the method its native code calls by name", () => {
      const [LISTENER, METHOD] = gate.MUSIC_CALLBACK as [string, string];
      const USER = "La/b;";
      const music = new Map([[engFile, {}], [probeFile, {}]]);
      const callback = async (code: Files, engines = music) => {
        const result = await gate.inspectApk(await zip({ ...goodFiles(), ...code }), engines);
        return result.findings.filter((f: { rule: string }) => f.rule === "CALLBACK").map((f: { detail: string }) => f.detail.replace(/^.*?: /, ""));
      };
      const good = { [LISTENER]: { methods: [METHOD] }, [USER]: { interfaces: [LISTENER], methods: ["other()V", METHOD] } };

      it("is read from the DEX file with its class and interfaces", () => {
        const classes = readDexClasses(dex(good));
        expect([...classes.keys()].sort()).toEqual([USER, LISTENER].sort());
        expect(classes.get(USER)).toEqual({ interfaces: [LISTENER], methods: new Set(["other()V", METHOD]) });
      });

      it("is accepted when the interface and every class behind it have it, also in different DEX files", async () => {
        expect(await callback({ "classes.dex": dex(good) })).toEqual([]);
        expect(await callback({ "classes.dex": dex({ [LISTENER]: good[LISTENER] }), "classes2.dex": dex({ [USER]: good[USER] }) })).toEqual([]);
      });

      it.each([
        ["removed from the interface, as in 0.4.1.18841", { ...good, [LISTENER]: {} }, `${LISTENER} has no ${METHOD}`],
        ["renamed in the class behind it", { ...good, [USER]: { interfaces: [LISTENER], methods: ["a([B)V"] } }, `${USER} has no ${METHOD}`],
        ["there with other parameters only", { ...good, [LISTENER]: { methods: ["onLine(I)V"] } }, `${LISTENER} has no ${METHOD}`],
        ["there, but nothing implements it", { [LISTENER]: good[LISTENER] }, `no class implements ${LISTENER}`],
        ["gone with its interface", { [USER]: { methods: [METHOD] } }, `${LISTENER} is not in the app`],
      ])("refuses an app in which it is %s", async (_name, code, detail) => {
        expect(await callback({ "classes.dex": dex(code) })).toEqual([detail]);
      });

      it("refuses code it cannot read, and asks nothing of an app without music", async () => {
        expect(await callback({ "classes.dex": "content" })).toHaveLength(1);
        expect(await callback({ "classes.dex": dex({ [LISTENER]: {} }) }, new Map())).toEqual([]);
      });
    });
  });

  describe("the Vulkan engine", () => {
    const file = `lib/arm64-v8a/${gate.VULKAN_ENGINE}`;
    const built = elf(AARCH64, "ggml_vulkan libvulkan.so");
    const named = (bytes: Buffer) => gate.parseEngineManifest([{ ...entry(file, bytes), source: "https://github.com/ggml-org/llama.cpp" }]);

    it("is accepted alone with its manifest, and refused without one or when it was changed", async () => {
      expect(await rules({ [file]: built }, named(built))).toEqual([]);
      expect(await rules({ [file]: built })).toEqual([`ENGINE ${file}`]);
      expect(await rules({ [file]: elf(AARCH64, "ggml_vulkan libvulkan.so x") }, named(built))).toEqual([`ENGINE ${file}`]);
      expect(await rules({}, named(built))).toEqual([`MISSING ${file}`]);
    });

    it("gets none of the exceptions for the NPU engine", async () => {
      const dsp = elf(AARCH64, "ggml_vulkan libvulkan.so remote_handle64_open");
      expect(await rules({ [file]: dsp }, named(dsp))).toEqual([`CONTENT ${file}`]);
      expect(await rules({ [file]: built, "AndroidManifest.xml": "libcdsprpc.so" }, named(built))).toEqual(["DECLARED AndroidManifest.xml"]);
    });
  });

  it("accepts the module worker only as the file that was built, and without any exception", async () => {
    const file = `lib/arm64-v8a/${gate.MODULE_WORKER}`;
    const text = "lodnarb_module_get_api_v2 LODNARB_PARENT_PID";
    const built = elf(AARCH64, text);
    const named = (bytes: Buffer) => gate.parseEngineManifest([{ ...entry(file, bytes), source: "https://github.com/lodlock/vesta" }]);
    expect(await rules({ [file]: built }, named(built))).toEqual([]);
    expect(await rules({ [file]: built })).toEqual([`ENGINE ${file}`]);
    expect(await rules({ [file]: elf(AARCH64, `${text} x`) }, named(built))).toEqual([`ENGINE ${file}`]);
    expect(await rules({}, named(built))).toEqual([`MISSING ${file}`]);
    const dsp = elf(AARCH64, `${text} remote_handle64_open`);
    expect(await rules({ [file]: dsp }, named(dsp))).toEqual([`CONTENT ${file}`]);
  });

  it("wants every licence text of the engine, unchanged, and only with the engine", async () => {
    const htp = elf(HEXAGON, `htp_iface ${path.posix.basename(ENGINE)}`);
    const pair = { [ENGINE]: htp, [SERVER]: SERVER_BYTES };
    expect([...gate.licenseFiles(engineFor(htp)).keys()]).toEqual([
      "assets/licenses/bigmoe/Bestagon-LICENSE.txt",
      "assets/licenses/bigmoe/vendor/NOTICES.txt",
    ]);
    expect(await rules(pair, engineFor(htp))).toEqual([]);
    expect(await rules({ ...pair, "assets/licenses/bigmoe/vendor/NOTICES.txt": "short" }, engineFor(htp))).toEqual([
      "ENGINE assets/licenses/bigmoe/vendor/NOTICES.txt",
    ]);
    const without = await gate.inspectApk(await zip({ ...goodFiles(), ...pair }), engineFor(htp));
    expect(without.findings.map((f: { rule: string }) => f.rule)).toEqual(["MISSING", "MISSING"]);
    expect(gate.licenseFiles(new Map()).size).toBe(0);
  });

  it("passes an APK with the CPU and GPU parts and nothing else", async () => {
    expect(await rules({})).toEqual([]);
  });

  it.each([
    "lib/arm64-v8a/libQnnHtp.so",
    "lib/arm64-v8a/libQnnHtpV81Skel.so",
    "lib/arm64-v8a/libgeniex.so",
    "lib/arm64-v8a/libnpu_jni.so",
    "lib/arm64-v8a/libhta_hexagon_runtime.so",
    "lib/arm64-v8a/libcdsprpc.so",
    "lib/arm64-v8a/libggml-hexagon.so",
    "assets/ggml-hexagon/libggml-htp-v81.so",
    "assets/model.dlc",
  ])("refuses %s by its name", async (file) => {
    expect(await rules({ [file]: "x" })).toEqual([`NAME ${file}`]);
  });

  it("refuses a Hexagon library under any name", async () => {
    expect(await rules({ "assets/data.bin": elf(HEXAGON) })).toEqual(["HEXAGON assets/data.bin"]);
  });

  it.each(["QnnInterface_getProviders", "geniex_init", "Hexagon Clang version", "remote_handle64_open", "rpcmem_alloc"])(
    "refuses a library that contains %s",
    async (mark) => {
      expect(await rules({ "lib/arm64-v8a/libplain.so": elf(AARCH64, mark) })).toEqual(["CONTENT lib/arm64-v8a/libplain.so"]);
    },
  );

  it("refuses llama.rn's prebuilt GPU library, which has the Hexagon side in it", async () => {
    expect(await rules({ [gate.GPU_LIBRARY]: elf(AARCH64, "libOpenCL.so htp_iface libcdsprpc.so") })).toEqual([
      `CONTENT ${gate.GPU_LIBRARY}`,
    ]);
  });

  it("excuses the recorded marks of LiteRT-LM, and only those", async () => {
    const file = "lib/arm64-v8a/liblitertlm_jni.so";
    expect(await rules({ [file]: elf(AARCH64, "libcdsprpc.so rpcmem_alloc") })).toEqual([]);
    expect(await rules({ [file]: elf(AARCH64, "libcdsprpc.so libQnnHtp.so") })).toEqual([`CONTENT ${file}`]);
    expect(await rules({ "lib/arm64-v8a/other.so": elf(AARCH64, "libcdsprpc.so") })).toHaveLength(1);
  });

  it("refuses GenieX classes and LODNARB's NPU bridge in any DEX file", async () => {
    expect(await rules({ "classes7.dex": "..Lcom/geniex/sdk/LlmWrapper;.." })).toEqual(["CLASS classes7.dex"]);
    expect(await rules({ "classes2.dex": "Lcom/postcog/lodnarb/LodnarbNpuModule;" })).toEqual(["CLASS classes2.dex"]);
    // Code under another name is known by its header, also inside an archive.
    const hidden = "dex\n039\0..Lcom/geniex/sdk/LlmWrapper;..";
    expect(await rules({ "assets/data.bin": hidden })).toEqual(["CLASS assets/data.bin"]);
    expect(await rules({ "assets/more.dat": await zip({ "notes.txt": hidden }) })).toEqual(["CLASS assets/more.dat!notes.txt"]);
    expect(await rules({ "assets/notes.txt": "Lcom/geniex/sdk/LlmWrapper;" })).toEqual([]);
  });

  it("refuses the DSP declaration in the binary manifest, in both encodings", async () => {
    for (const enc of ["utf8", "utf16le"] as const) {
      expect(await rules({ "AndroidManifest.xml": Buffer.from("libcdsprpc.so", enc) })).toEqual(["DECLARED AndroidManifest.xml"]);
    }
  });

  it("looks inside archives, and refuses what it cannot open far enough", async () => {
    const inner = await zip({ "a/libQnnHtp.so": "x" });
    expect(await rules({ "assets/pack.jar": inner })).toEqual(["NAME assets/pack.jar!a/libQnnHtp.so"]);
    let deep = await zip({ "x.txt": "x" });
    for (let i = 0; i < 4; i++) deep = await zip({ "n.zip": deep });
    expect((await rules({ "assets/deep.zip": deep })).join()).toContain("UNREAD");
  });

  it("refuses an APK that lacks a required part, or a GPU library without OpenCL", async () => {
    for (const file of gate.REQUIRED) {
      const files = goodFiles();
      delete files[file];
      const result = await gate.inspectApk(await zip(files));
      expect(result.findings).toEqual([expect.objectContaining({ rule: "MISSING", file })]);
    }
    expect(await rules({ [gate.GPU_LIBRARY]: elf(AARCH64, "cpu only") })).toEqual([`MISSING ${gate.GPU_LIBRARY}`]);
  });

  describe("an engine built from public sources", () => {
    // HAP_debug_v2: a firmware function the open library imports by name.
    const HTP = "htp_iface remote_handle64_open HAP_debug_v2 libbestagon-bigmoe-htp-v81.so";
    const built = elf(HEXAGON, HTP);
    const pair = { [ENGINE]: built, [SERVER]: SERVER_BYTES };

    it("is refused without a manifest and accepted, with its declaration, with the right one", async () => {
      expect(await rules(pair)).toEqual([`HEXAGON ${ENGINE}`, `CONTENT ${ENGINE}`, `CONTENT ${SERVER}`]);
      expect(await rules({ ...pair, "AndroidManifest.xml": "libcdsprpc.so" }, engineFor(built))).toEqual([]);
    });

    it("is refused when stripping or anything else changed a file, or one is absent", async () => {
      const changed = elf(HEXAGON, `${HTP} `);
      expect(await rules({ ...pair, [ENGINE]: changed }, engineFor(built))).toEqual([
        `ENGINE ${ENGINE}`,
        `HEXAGON ${ENGINE}`,
        `CONTENT ${ENGINE}`,
      ]);
      expect(await rules({ [ENGINE]: built }, engineFor(built))).toEqual([`MISSING ${SERVER}`]);
    });

    it("is refused, whatever the manifest says, when the SDK made it or it is another library", async () => {
      const sdk = elf(HEXAGON, `${HTP} Hexagon Clang`);
      expect(await rules({ ...pair, [ENGINE]: sdk }, engineFor(sdk))).toEqual([`CONTENT ${ENGINE}`]);
      for (const other of [elf(HEXAGON, "some skel"), elf(AARCH64, HTP)]) {
        expect(await rules({ ...pair, [ENGINE]: other }, engineFor(other))).toContain(`ENGINE ${ENGINE}`);
      }
    });

    it("does not excuse any other file", async () => {
      expect(await rules({ ...pair, "assets/b.so": built }, engineFor(built))).toEqual(["HEXAGON assets/b.so", "CONTENT assets/b.so"]);
    });

    it("is only accepted as a pair", () => {
      expect(() => gate.parseEngineManifest([entry(ENGINE, built)])).toThrow("belong together");
      expect(() => gate.parseEngineManifest([])).toThrow("empty");
    });

    it.each([
      { path: "lib/arm64-v8a/libQnnHtp.so" },
      { path: "lib/arm64-v8a/libbestagon-other.so" },
      { path: "assets/libbestagon-bigmoe-htp-v81.so" },
      { sha256: "abc" },
      { source: "D:/engines" },
      { commit: "main" },
    ])("a manifest entry with %j is refused", (over) => {
      expect(() => engineFor(built, over)).toThrow("engine manifest");
    });
  });

  describe("the command", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lodnarb-gate-"));
    afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
    const io = () => ({ log: jest.fn(), error: jest.fn() });

    it("exits 0, 1 and 2, and an unreadable APK counts as refused", async () => {
      const good = path.join(dir, "good.apk");
      const bad = path.join(dir, "bad.apk");
      const broken = path.join(dir, "broken.apk");
      fs.writeFileSync(good, await zip(goodFiles()));
      fs.writeFileSync(bad, await zip({ ...goodFiles(), "lib/arm64-v8a/libQnnHtp.so": "x" }));
      fs.writeFileSync(broken, "not a zip");
      expect(await gate.main([good], io())).toBe(0);
      expect(await gate.main([bad], io())).toBe(1);
      expect(await gate.main([broken], io())).toBe(1);
      expect(await gate.main([path.join(dir, "none.apk")], io())).toBe(1);
      expect(await gate.main([good, "--engine-manifest", path.join(dir, "none.json")], io())).toBe(1);
      expect(await gate.main([], io())).toBe(2);
      expect(await gate.main([good, "--force"], io())).toBe(2);
    });
  });
});
