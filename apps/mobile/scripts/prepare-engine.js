#!/usr/bin/env node
// Puts the Bestagon engine, built from public sources by a CI job, where the
// app's config plugin takes it, and writes the manifest for the public gate.
//
//   node apps/mobile/scripts/prepare-engine.js <built folder> <Bestagon commit> <manifest to write>
//
// The built folder has the two libraries and licenses/ (docs/RELEASING.md,
// "Bestagon engine"). Exit 0: ready. 3: this app cannot use it, with the reason;
// the caller then builds the app without an engine. 2: wrong usage.

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const MOBILE = path.resolve(__dirname, "..");
const SOURCE = `https://github.com/${require("../plugins/bestagon-source.json").repository}`;

function prepare(built, commit, manifestFile, mobileRoot = MOBILE) {
  const pluginFile = path.join(mobileRoot, "plugins", "with-bigmoe-engine.js");
  if (!fs.existsSync(pluginFile)) return "this branch of LODNARB has no plugins/with-bigmoe-engine.js";
  const { LIBRARIES, LICENSES, PACKAGE_DIR } = require(pluginFile);
  const { parseEngineManifest, inspectFile } = require(path.join(MOBILE, "plugins", "public-apk-gate.js"));

  const files = [...Object.keys(LIBRARIES), ...LICENSES.map((f) => path.join("licenses", f))];
  for (const f of files) if (!fs.existsSync(path.join(built, f))) return `${f} was not built`;

  const entries = [];
  for (const [name, pinned] of Object.entries(LIBRARIES)) {
    const sha256 = crypto.createHash("sha256").update(fs.readFileSync(path.join(built, name))).digest("hex");
    if (sha256 !== pinned) return `${name} has SHA-256 ${sha256}, but with-bigmoe-engine.js expects ${pinned}`;
    entries.push({ path: `lib/arm64-v8a/${name}`, sha256, source: SOURCE, commit });
  }
  try {
    const engines = parseEngineManifest(entries);
    for (const e of entries) {
      const findings = inspectFile(e.path, fs.readFileSync(path.join(built, path.basename(e.path))), engines);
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

module.exports = { prepare };

if (require.main === module) {
  const [built, commit, manifestFile, ...rest] = process.argv.slice(2);
  if (!manifestFile || rest.length > 0) {
    console.error("usage: prepare-engine.js <built folder> <Bestagon commit> <manifest to write>");
    process.exitCode = 2;
  } else {
    const reason = prepare(path.resolve(built), commit, path.resolve(manifestFile));
    if (reason === null) console.log(`Engine ready: Bestagon ${commit}`);
    else {
      console.error(`Engine not usable: ${reason}`);
      process.exitCode = 3;
    }
  }
}
