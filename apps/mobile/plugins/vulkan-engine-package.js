// The built Vulkan engine as a folder: what belongs into it and whether it is whole. Used by the build
// (scripts/build-vulkan-engine.js), the GitHub workflow (scripts/add-vulkan-engine.js) and the plugin
// (with-vulkan-engine.js). Needs no npm package.

/* eslint-disable @typescript-eslint/no-require-imports */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const PACKAGE_DIR = "native/vulkan-package";
const LIBRARY = "libllama-vulkan-server.so";
/** Name in the app → where the build finds it; the first part is a source (build-vulkan-engine.js). */
const LICENSES = Object.freeze({
  "llama.cpp.txt": "llama.cpp/LICENSE",
  "nlohmann-json.txt": "llama.cpp/licenses/LICENSE-jsonhpp",
  "cpp-httplib.txt": "llama.cpp/vendor/cpp-httplib/LICENSE",
  "Vulkan-Headers.txt": "Vulkan-Headers/LICENSE.md",
  "Vulkan-Headers-Apache-2.0.txt": "Vulkan-Headers/LICENSES/Apache-2.0.txt",
  "shaderc.txt": "shaderc-src/LICENSE",
  "glslang.txt": "glslang-src/LICENSE.txt",
  "SPIRV-Tools.txt": "spirv-tools-src/LICENSE",
  "SPIRV-Headers.txt": "spirv-headers-src/LICENSE",
});

/** The SHA-256 the build recorded, or an error that says what is wrong with the package. */
function checkPackage(packageDir) {
  const fail = (text) => { throw new Error(`[with-vulkan-engine] ${text} Run scripts/build-vulkan-engine.js.`); };
  for (const name of [LIBRARY, "engine.json", ...Object.keys(LICENSES).map((n) => `licenses/${n}`)]) {
    if (!fs.existsSync(path.join(packageDir, name))) fail(`${PACKAGE_DIR}/${name} is missing.`);
  }
  const [entry] = JSON.parse(fs.readFileSync(path.join(packageDir, "engine.json"), "utf8"));
  const actual = crypto.createHash("sha256").update(fs.readFileSync(path.join(packageDir, LIBRARY))).digest("hex");
  if (entry?.path !== `lib/arm64-v8a/${LIBRARY}` || entry.sha256 !== actual) fail(`${LIBRARY} is not the file engine.json names.`);
  return actual;
}

module.exports = { LIBRARY, LICENSES, PACKAGE_DIR, checkPackage };
