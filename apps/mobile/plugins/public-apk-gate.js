#!/usr/bin/env node
// The gate of the public build: reads a FINISHED APK and refuses it when it
// contains a Qualcomm binary or something built with the Hexagon SDK.
//
//   node plugins/public-apk-gate.js <apk> [--engine-manifest <json>]
//
// It does not trust the build profile, the stamps or file names alone. Every
// entry of the APK is read:
//
//   NAME      file names of GenieX, QNN/QAIRT, SNPE and the Hexagon libraries.
//   HEXAGON   any ELF file for the Hexagon processor (e_machine 164), whatever
//             it is called.
//   CONTENT   marks inside ELF files: the QNN interface, GenieX, the SDK's
//             compiler and paths, FastRPC stubs.
//   CLASS     GenieX/Qualcomm classes and LODNARB's NPU bridge in the DEX code.
//   DECLARED  the phone's DSP library declared in the manifest.
//   MISSING   the parts a usable public app needs, among them the GPU library
//             (and that it still links to OpenCL). Without this an APK with
//             nothing in it would pass.
//
// Archives inside the APK are opened as well. What the gate cannot see: a
// binary that is encrypted or packed in a format other than zip.
//
// ENGINES BUILT FROM PUBLIC SOURCES (Bestagon). Such an engine has a Hexagon
// library and FastRPC calls by nature, without the SDK. --engine-manifest names
// a JSON file that the CI step which BUILT the engine writes:
//
//   [{ "path": "lib/arm64-v8a/libbestagon-….so", "sha256": "<64 hex>",
//      "source": "https://github.com/…", "commit": "<40 hex>" }, …]
//
// The two names in ENGINE_PAIR are possible only both together: host and DSP
// library talk to each other without a version check. The third possible name is
// VULKAN_ENGINE (scripts/build-vulkan-engine.js writes its manifest). It never
// touches the DSP, so none of the exceptions below is for it, and an APK that
// contains it without naming it here is refused.
//
// For exactly these bytes the HEXAGON rule and the FastRPC marks do not apply,
// and the manifest may declare the phone's DSP library.
// The names of others and the marks of the SDK, QNN and GenieX still do. The
// hash in the finished APK also shows that Gradle did not strip the files.
//
// The module host's worker (MODULE_WORKER, scripts/add-module-worker.js) is named there in the same way.
//
// The open DSP library imports HAP_debug_v2 by name. That is a function of the
// phone's firmware, not a mark of the SDK, and is not looked for.
//
// YuE2 (music) needs the pair as well: it brings no NPU library of its own. With it in the manifest, its
// licence texts must be in the app, and the APK may hold one Hexagon library, the chat engine's.
// Its library also calls one Java method by name. CALLBACK: R8 removed or renamed that method, and
// the engine would end at the start of every song (docs/BUGS.md #175).
//
// Exit 0: passed. 1: refused, one line per finding. 2: wrong usage.

/* eslint-disable @typescript-eslint/no-require-imports */

const { Buffer } = require("buffer");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const EM_HEXAGON = 164;
/** name → processor, and what the file must contain to be that library at all. */
const ENGINE_PAIR = {
  "libbestagon-bigmoe-server.so": { machine: 183, contains: ["htp_iface", "libbestagon-bigmoe-htp-"] },
  "libbestagon-bigmoe-htp-v81.so": { machine: EM_HEXAGON, contains: ["htp_iface", "libbestagon-bigmoe-htp-v81.so"] },
};

const MUSIC_PINS = Object.freeze(require("./music-engine-hashes.json"));
const MUSIC_LICENSE_DIR = "assets/licenses/music/";
const ENGINE_LICENSE_DIR = "assets/licenses/bigmoe/";
const { LICENSE_HASHES: ENGINE_LICENSES, licenseAsset } = require("./bigmoe-engine-package");
const { readDexClasses, callbackProblem } = require("./dex-methods");
/** yue2_engine_jni.cpp, run_job: GetMethodID(cls, "onLine", "([B)V"). */
const MUSIC_CALLBACK = ["Lcom/postcog/yue2/runtime/engine/NativeEngine$LineListener;", "onLine([B)V"];
const MUSIC_ENGINE_PAIR = {
  "libyue2engine.so": {
    machine: 183,
    contains: ["htp_iface", "libbestagon-bigmoe-htp-"],
    sha256: MUSIC_PINS.native["libyue2engine.so"],
    excusedDsp: null, // all DSP_MARKS (host talks to Bestagon's DSP library)
  },
  "libyue2probe.so": {
    machine: 183,
    contains: ["libcdsprpc"],
    sha256: MUSIC_PINS.native["libyue2probe.so"],
    excusedDsp: ["libcdsprpc"],
  },
};

/** llama.cpp with Vulkan: a program for the phone's processor and nothing else. */
const VULKAN_ENGINE = "libllama-vulkan-server.so";
/**
 * LODNARB's own module worker, from this repository. It starts modules the user installed and never touches the
 * DSP itself, so none of the exceptions is for it.
 */
const MODULE_WORKER = "liblodnarb_module_worker.so";
const ENGINES = {
  ...ENGINE_PAIR,
  ...MUSIC_ENGINE_PAIR,
  [VULKAN_ENGINE]: { machine: 183, contains: ["ggml_vulkan", "libvulkan.so"] },
  [MODULE_WORKER]: { machine: 183, contains: ["lodnarb_module_get_api_v2", "LODNARB_PARENT_PID"] },
};
const hasPair = (engines) => [...engines.keys()].some((file) => Object.hasOwn(ENGINE_PAIR, path.posix.basename(file)));
/** The app's file -> the SHA-256 of the text. */
const licenseFiles = (engines) => new Map([
  ...(hasPair(engines) ? Object.entries(ENGINE_LICENSES).map(([n, h]) => [ENGINE_LICENSE_DIR + licenseAsset(n), h]) : []),
  ...(hasMusicPair(engines) ? Object.entries(MUSIC_PINS.licenses).map(([n, h]) => [MUSIC_LICENSE_DIR + n, h]) : []),
]);
const hasMusicPair = (engines) =>
  [...engines.keys()].some((file) => Object.hasOwn(MUSIC_ENGINE_PAIR, path.posix.basename(file)));

/** Matched against the file name (last path part), ignoring case. */
const FORBIDDEN_NAMES = [
  [/^libqnn/i, "Qualcomm QNN/QAIRT"],
  [/^lib(geniex|genie)/i, "Qualcomm GenieX"],
  [/^libnpu_jni\.so$/i, "Qualcomm GenieX"],
  [/^lib(snpe|hta_|platformvalidator|calculator)/i, "Qualcomm QNN/SNPE"],
  [/^lib[a-z]*(cdsprpc|adsprpc|sdsprpc)/i, "Qualcomm FastRPC"],
  [/^libggml-(hexagon|htp)/i, "ggml Hexagon backend"],
  [/skel\.so$/i, "Hexagon DSP library"],
  [/v\d\dstub\.so$/i, "Hexagon DSP stub"],
  [/\.(dlc|serialized)$/i, "Qualcomm model container"],
];

/** Never acceptable in an ELF file. */
const SDK_MARKS = [
  "QnnInterface_get",
  "QnnSystemInterface_get",
  "QnnBackend_",
  "libQnn",
  "geniex",
  "libSNPE",
  "Hexagon Clang",
  "hexagon-sdk",
  "HEXAGON_SDK",
];

/** Host code that talks to the DSP. Acceptable only in a named public engine. */
const DSP_MARKS = ["remote_handle64_open", "htp_iface", "libcdsprpc", "libadsprpc", "rpcmem_"];

/**
 * Known files with a harmless mark, each with the reason. Only these marks are
 * excused, only in this file.
 */
const EXCUSED = {
  "lib/arm64-v8a/liblitertlm_jni.so": {
    marks: ["libcdsprpc", "rpcmem_"],
    why:
      "Google's LiteRT-LM (Apache-2.0) looks these functions up in the phone's own library at run time, " +
      "for shared buffers. It contains no QNN and no DSP code.",
  },
};

const FORBIDDEN_CLASSES = ["Lcom/geniex/", "Lcom/qualcomm/", "Lcom/postcog/lodnarb/LodnarbNpuModule;"];

const GPU_LIBRARY = "lib/arm64-v8a/librnllama_v8_2_dotprod_i8mm_hexagon_opencl.so";
const REQUIRED = [
  "AndroidManifest.xml",
  "classes.dex",
  "assets/app.config",
  "assets/index.android.bundle",
  "lib/arm64-v8a/librnllama_v8_2_dotprod_i8mm.so",
  GPU_LIBRARY,
  "lib/arm64-v8a/librnllama_jni_v8_2_dotprod_i8mm_hexagon_opencl.so",
];

function isElf(bytes) {
  return bytes.length >= 20 && bytes.readUInt32BE(0) === 0x7f454c46;
}

function isZip(bytes) {
  return bytes.length >= 4 && bytes.readUInt32BE(0) === 0x504b0304;
}

/** Android code, whatever the file is called. */
function isDex(bytes) {
  return bytes.length >= 4 && bytes.readUInt32BE(0) === 0x6465780a; // "dex\n"
}

function elfMachine(bytes) {
  return bytes[5] === 2 ? bytes.readUInt16BE(18) : bytes.readUInt16LE(18);
}

/** Validates an engine manifest and returns path → entry. Throws on any doubt. */
function parseEngineManifest(value) {
  if (!Array.isArray(value)) throw new Error("the engine manifest is not a list");
  const out = new Map();
  for (const e of value) {
    const name = e && typeof e.path === "string" ? path.posix.basename(e.path) : "";
    if (!e || e.path !== `lib/arm64-v8a/${name}` || !Object.hasOwn(ENGINES, name)) {
      throw new Error(`engine manifest: '${e && e.path}' is not one of the engine libraries`);
    }
    if (!/^[0-9a-f]{64}$/.test(e.sha256)) throw new Error(`engine manifest: ${name} has no SHA-256`);
    if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(e.source)) {
      throw new Error(`engine manifest: ${name} names no public GitHub source`);
    }
    if (!/^[0-9a-f]{40}$/.test(e.commit)) throw new Error(`engine manifest: ${name} names no commit`);
    if (out.has(e.path)) throw new Error(`engine manifest: ${name} is listed twice`);
    out.set(e.path, e);
  }
  if (out.size === 0) throw new Error("the engine manifest is empty");
  for (const name of hasPair(out) ? Object.keys(ENGINE_PAIR) : []) {
    if (!out.has(`lib/arm64-v8a/${name}`)) throw new Error(`engine manifest: ${name} is missing; the two libraries belong together`);
  }
  if (hasMusicPair(out)) {
    for (const name of Object.keys(MUSIC_ENGINE_PAIR)) {
      const entry = out.get(`lib/arm64-v8a/${name}`);
      if (!entry) throw new Error(`engine manifest: ${name} is missing; the YuE2 libraries belong together`);
      if (entry.sha256 !== MUSIC_ENGINE_PAIR[name].sha256) {
        throw new Error(`engine manifest: ${name} hash ${entry.sha256} does not match pinned ${MUSIC_ENGINE_PAIR[name].sha256}`);
      }
    }
    const htp = out.get(`lib/arm64-v8a/${MUSIC_PINS.needs.library}`);
    if (!htp) {
      throw new Error(`engine manifest: ${MUSIC_PINS.needs.library} is required with YuE2`);
    }
    if (htp.sha256 !== MUSIC_PINS.needs.sha256) {
      throw new Error(
        `engine manifest: ${MUSIC_PINS.needs.library} hash ${htp.sha256} does not match YuE2's required ${MUSIC_PINS.needs.sha256}`,
      );
    }
  }
  return out;
}

/** Findings for one file. `file` is its path in the APK. */
function inspectFile(file, bytes, engines = new Map()) {
  const findings = [];
  const add = (rule, detail) => findings.push({ rule, file, detail });
  const name = file.split(/[/!]/).pop();

  for (const [pattern, what] of FORBIDDEN_NAMES) {
    if (pattern.test(name)) {
      add("NAME", what);
      break;
    }
  }

  if (isElf(bytes)) {
    const engine = engines.get(file);
    let publicEngine = false;
    let musicEngine = null;
    if (!engine && (name === VULKAN_ENGINE || name === MODULE_WORKER || Object.hasOwn(MUSIC_ENGINE_PAIR, name))) {
      add("ENGINE", "is in the APK but not in an engine manifest");
    }
    if (engine) {
      const actual = crypto.createHash("sha256").update(bytes).digest("hex");
      const wanted = ENGINES[name];
      if (actual !== engine.sha256) {
        add("ENGINE", `is not the file that was built (SHA-256 ${actual}, expected ${engine.sha256})`);
      } else if (wanted.sha256 && actual !== wanted.sha256) {
        add("ENGINE", `is not the pinned file (SHA-256 ${actual}, expected ${wanted.sha256})`);
      } else if (elfMachine(bytes) !== wanted.machine || !wanted.contains.every((m) => bytes.includes(m))) {
        add("ENGINE", "is not the library its name says");
      } else {
        publicEngine = Object.hasOwn(ENGINE_PAIR, name);
        if (Object.hasOwn(MUSIC_ENGINE_PAIR, name)) musicEngine = wanted;
      }
    }
    if (elfMachine(bytes) === EM_HEXAGON && !publicEngine) add("HEXAGON", "library for the Hexagon processor");
    const excused = EXCUSED[file] ? EXCUSED[file].marks : musicEngine?.excusedDsp ?? [];
    const marks =
      publicEngine || (musicEngine && musicEngine.excusedDsp === null)
        ? SDK_MARKS
        : [...SDK_MARKS, ...DSP_MARKS];
    const found = marks.filter((m) => !excused.includes(m) && bytes.includes(m));
    if (found.length > 0) add("CONTENT", `contains ${found.join(", ")}`);
  }

  if (isDex(bytes) || /\.dex$/.test(name)) {
    const found = FORBIDDEN_CLASSES.filter((c) => bytes.includes(c));
    if (found.length > 0) add("CLASS", `contains ${found.join(", ")}`);
  }

  // An engine built from public sources reaches the DSP through the phone's own
  // library and may declare it.
  if (file === "AndroidManifest.xml" && !hasPair(engines)) {
    // Binary XML keeps its strings as UTF-8 or UTF-16.
    if (bytes.includes("libcdsprpc.so") || bytes.includes(Buffer.from("libcdsprpc.so", "utf16le"))) {
      add("DECLARED", "declares libcdsprpc.so");
    }
  }
  return findings;
}

async function inspectZip(bytes, prefix, engines, seen, depth) {
  const JSZip = require("jszip");
  const zip = await JSZip.loadAsync(bytes);
  const findings = [];
  for (const entry of Object.values(zip.files)) {
    if (entry.dir) continue;
    const file = prefix + entry.name;
    const content = await entry.async("nodebuffer");
    seen.set(file, content.length);
    if (/^classes\d*\.dex$/.test(file)) seen.dex.push(content);
    if (file.startsWith("assets/licenses/")) seen.licences.set(file, crypto.createHash("sha256").update(content).digest("hex"));
    findings.push(...inspectFile(file, content, engines));
    if (file === GPU_LIBRARY && !content.includes("libOpenCL.so")) {
      findings.push({ rule: "MISSING", file, detail: "the GPU library does not link to OpenCL" });
    }
    if (isZip(content)) {
      if (depth >= 3) findings.push({ rule: "UNREAD", file, detail: "archives nested too deeply" });
      else findings.push(...(await inspectZip(content, `${file}!`, engines, seen, depth + 1)));
    }
  }
  return findings;
}

/**
 * @param {Buffer} bytes the APK
 * @param {Map<string, object>} [engines] from parseEngineManifest
 * @returns {Promise<{ok: boolean, files: number, findings: {rule: string, file: string, detail: string}[]}>}
 */
async function inspectApk(bytes, engines = new Map()) {
  const seen = Object.assign(new Map(), { licences: new Map(), dex: [] });
  const findings = await inspectZip(bytes, "", engines, seen, 0);
  for (const file of REQUIRED) {
    if (!seen.get(file)) findings.push({ rule: "MISSING", file, detail: "not in the APK, or empty" });
  }
  for (const [file, sha256] of licenseFiles(engines)) {
    if (!seen.has(file)) findings.push({ rule: "MISSING", file, detail: "licence text of an engine in this app" });
    else if (seen.licences.get(file) !== sha256) findings.push({ rule: "ENGINE", file, detail: "is not the pinned licence text" });
  }
  if (hasMusicPair(engines)) {
    let problem;
    try {
      problem = callbackProblem(new Map(seen.dex.flatMap((d) => [...readDexClasses(d)])), ...MUSIC_CALLBACK);
    } catch (e) {
      problem = e.message; // code that cannot be read has not passed
    }
    if (problem) findings.push({ rule: "CALLBACK", file: "classes.dex", detail: `the music engine cannot report back: ${problem}` });
  }
  for (const file of engines.keys()) {
    if (!seen.has(file)) findings.push({ rule: "MISSING", file, detail: "named in the engine manifest, not in the APK" });
  }
  return { ok: findings.length === 0, files: seen.size, findings };
}

async function main(argv, out = console) {
  const [apk, flag, manifest, ...rest] = argv;
  if (!apk || apk.startsWith("--") || rest.length > 0 || (flag !== undefined && (flag !== "--engine-manifest" || !manifest))) {
    out.error("usage: public-apk-gate.js <apk> [--engine-manifest <json>]");
    return 2;
  }
  let result;
  try {
    const engines = manifest ? parseEngineManifest(JSON.parse(fs.readFileSync(manifest, "utf8"))) : new Map();
    result = await inspectApk(fs.readFileSync(apk), engines);
  } catch (e) {
    // An APK that cannot be read has not passed.
    out.error(`PUBLIC GATE: REFUSED. The APK could not be checked: ${e && e.message ? e.message : e}`);
    return 1;
  }
  for (const f of result.findings) out.error(`${f.rule}: ${f.file}: ${f.detail}`);
  if (!result.ok) {
    out.error(`PUBLIC GATE: REFUSED. ${result.findings.length} findings in ${result.files} files. Do not publish this APK.`);
    return 1;
  }
  out.log(`PUBLIC GATE: passed. ${result.files} files read; no Qualcomm binary and nothing built with the Hexagon SDK found.`);
  return 0;
}

module.exports = { inspectFile, inspectApk, parseEngineManifest, main, REQUIRED, GPU_LIBRARY, EXCUSED, ENGINE_PAIR, MUSIC_ENGINE_PAIR, MUSIC_PINS, MUSIC_LICENSE_DIR, MUSIC_CALLBACK, licenseFiles, VULKAN_ENGINE, MODULE_WORKER };

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => (process.exitCode = code),
    (e) => {
      console.error(e && e.stack ? e.stack : String(e));
      process.exitCode = 1;
    },
  );
}
