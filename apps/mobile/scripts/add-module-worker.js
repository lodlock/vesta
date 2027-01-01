#!/usr/bin/env node
// Adds the module host's worker to the manifest for the public gate. That entry is also what makes
// scripts/build-release.ps1 put the module host into the app. The worker is this repository's own C file: it is
// compiled here once for its SHA-256, and again by plugins/with-module-host.js, with the same compiler and result.
//
//   node apps/mobile/scripts/add-module-worker.js <manifest> [<manifest to write>]
//
// Exit 0: ready. 3: it could not be built or is not usable, with the reason, and nothing was changed. 2: wrong usage.

/* eslint-disable @typescript-eslint/no-require-imports */

const { execFileSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { WORKER_LIB, buildWorkerIfNeeded } = require("../plugins/with-module-host");
const { parseEngineManifest, inspectFile } = require("../plugins/public-apk-gate");

const MOBILE = path.resolve(__dirname, "..");
const SOURCE = "https://github.com/lodlock/vesta";

const buildWorker = (target) => buildWorkerIfNeeded(MOBILE, target);
const headCommit = () => execFileSync("git", ["rev-parse", "HEAD"], { cwd: MOBILE, encoding: "utf8" }).trim();

/** Null, or why the app cannot have the module host. */
function add(from, to, build = buildWorker, commit = headCommit) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lodnarb-worker-"));
  try {
    const built = build(path.join(dir, WORKER_LIB));
    if (!built) return "there is no Android NDK to build it with";
    const bytes = fs.readFileSync(built);
    const file = `lib/arm64-v8a/${WORKER_LIB}`;
    const entries = [
      ...(fs.existsSync(from) ? JSON.parse(fs.readFileSync(from, "utf8")) : []).filter((e) => e.path !== file),
      { path: file, sha256: crypto.createHash("sha256").update(bytes).digest("hex"), source: SOURCE, commit: commit() },
    ];
    const findings = inspectFile(file, bytes, parseEngineManifest(entries));
    if (findings.length > 0) return findings[0].detail;
    fs.writeFileSync(to, JSON.stringify(entries, null, 2) + "\n");
    return null;
  } catch (e) {
    return e.message;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = { add, SOURCE };

if (require.main === module) {
  const [from, to = from, ...rest] = process.argv.slice(2);
  if (!from || rest.length > 0) {
    console.error("usage: add-module-worker.js <manifest> [<manifest to write>]");
    process.exitCode = 2;
  } else {
    const reason = add(path.resolve(from), path.resolve(to));
    if (reason === null) console.log("Module host ready");
    else {
      console.error(`Module host not usable: ${reason}`);
      process.exitCode = 3;
    }
  }
}
