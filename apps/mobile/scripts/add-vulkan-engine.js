#!/usr/bin/env node
// Puts the Vulkan engine, built by a job of its own, where the app's config plugin takes it, and adds it
// to the manifest for the public gate, which may already name the Bestagon engine.
//
//   node apps/mobile/scripts/add-vulkan-engine.js <built folder> <manifest>
//
// Exit 0: ready. 3: this app cannot use it, with the reason, and nothing was changed; the caller then
// builds the app without it. 2: wrong usage.

/* eslint-disable @typescript-eslint/no-require-imports */

const fs = require("fs");
const path = require("path");
const { LIBRARY, LICENSES, PACKAGE_DIR, checkPackage } = require("../plugins/vulkan-engine-package");
const { parseEngineManifest, inspectFile } = require("../plugins/public-apk-gate");

const MOBILE = path.resolve(__dirname, "..");

/** Null, or why this app cannot use the engine. */
function add(built, manifestFile, mobileRoot = MOBILE) {
  let entries;
  try {
    checkPackage(built);
    const own = JSON.parse(fs.readFileSync(path.join(built, "engine.json"), "utf8"));
    const wanted = JSON.parse(fs.readFileSync(path.join(MOBILE, "native", "vulkan-engine", "sources.json"), "utf8"))["llama.cpp"];
    if (own[0].source !== wanted.url || own[0].commit !== wanted.commit) return `it was built from ${own[0].commit}, not from ${wanted.commit}`;
    entries = [...(fs.existsSync(manifestFile) ? JSON.parse(fs.readFileSync(manifestFile, "utf8")) : []), ...own];
    const findings = inspectFile(own[0].path, fs.readFileSync(path.join(built, LIBRARY)), parseEngineManifest(entries));
    if (findings.length > 0) return `${findings[0].file}: ${findings[0].detail}`;
  } catch (e) {
    return e.message;
  }
  for (const f of [LIBRARY, "engine.json", ...Object.keys(LICENSES).map((n) => path.join("licenses", n))]) {
    const target = path.join(mobileRoot, PACKAGE_DIR, f);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(built, f), target);
  }
  fs.writeFileSync(manifestFile, JSON.stringify(entries, null, 2) + "\n");
  return null;
}

module.exports = { add };

if (require.main === module) {
  const [built, manifestFile, ...rest] = process.argv.slice(2);
  if (!manifestFile || rest.length > 0) {
    console.error("usage: add-vulkan-engine.js <built folder> <manifest>");
    process.exitCode = 2;
  } else {
    const reason = add(path.resolve(built), path.resolve(manifestFile));
    if (reason === null) console.log("Vulkan engine ready");
    else {
      console.error(`Vulkan engine not usable: ${reason}`);
      process.exitCode = 3;
    }
  }
}
