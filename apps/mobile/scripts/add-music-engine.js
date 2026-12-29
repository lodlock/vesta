#!/usr/bin/env node
// Puts YuE2's AAR, built by a job of its own, where plugins/with-music-engine.js takes it, and adds its two
// libraries to the manifest for the public gate. That must already name the Bestagon engine, because music
// uses the chat engine's NPU library.
//
//   node apps/mobile/scripts/add-music-engine.js <built folder> <manifest>
//
// Exit 0: ready. 3: this app cannot use it, with the reason, and nothing was changed. 2: wrong usage.

/* eslint-disable @typescript-eslint/no-require-imports */

const fs = require("fs");
const path = require("path");
const JSZip = require("jszip");
const { PINS, PACKAGE_DIR, checkAarPackage, sha256File } = require("../plugins/with-music-engine");
const { parseEngineManifest, inspectFile } = require("../plugins/public-apk-gate");
const { readPin } = require("./engine-pin");

const MOBILE = path.resolve(__dirname, "..");

/** Null, or why this app cannot use the engine. */
async function add(built, manifestFile, mobileRoot = MOBILE, pins = PINS) {
  const files = [pins.aar.file, "manifest.json", ...Object.keys(pins.licenses).map((n) => path.join("licenses", n))];
  let entries;
  try {
    for (const f of files) if (!fs.existsSync(path.join(built, f))) return `${f} was not built`;
    await checkAarPackage(built, pins);
    for (const [name, sha256] of Object.entries(pins.licenses)) {
      if (sha256File(path.join(built, "licenses", name)) !== sha256) return `licenses/${name} is not the pinned text`;
    }
    const { repository, commit } = readPin("music-source.json");
    const own = Object.entries(pins.native).map(([name, sha256]) => (
      { path: `lib/arm64-v8a/${name}`, sha256, source: `https://github.com/${repository}`, commit }));
    entries = [...(fs.existsSync(manifestFile) ? JSON.parse(fs.readFileSync(manifestFile, "utf8")) : []), ...own];
    const engines = parseEngineManifest(entries);
    const zip = await JSZip.loadAsync(fs.readFileSync(path.join(built, pins.aar.file)));
    for (const e of own) {
      const findings = inspectFile(e.path, await zip.file(`jni/arm64-v8a/${path.basename(e.path)}`).async("nodebuffer"), engines);
      if (findings.length > 0) return `${findings[0].file}: ${findings[0].detail}`;
    }
  } catch (e) {
    return e.message;
  }
  for (const f of files) {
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
    console.error("usage: add-music-engine.js <built folder> <manifest>");
    process.exitCode = 2;
  } else {
    add(path.resolve(built), path.resolve(manifestFile)).then((reason) => {
      if (reason === null) console.log("Music engine ready");
      else {
        console.error(`Music engine not usable: ${reason}`);
        process.exitCode = 3;
      }
    });
  }
}
