#!/usr/bin/env node
// Builds the Vulkan engine (llama.cpp's server for Android) from public sources only.
//
//   node apps/mobile/scripts/build-vulkan-engine.js <work folder> <Android SDK folder>
//
// llama.cpp and the Vulkan headers come from GitHub at the commits in native/vulkan-engine/sources.json.
// llama.cpp's own build then fetches the shader compiler, four archives with SHA-256 in its sources.json.
// Needs git, CMake and Ninja (the SDK's CMake package has both), NDK 27.1 and a C++ compiler for this
// computer; on Windows, start it from a Visual Studio "x64" prompt. The result goes to
// native/vulkan-package/, which Git ignores: the library, its licences and engine.json, the manifest
// that the plugin and the public gate compare the app with.

/* eslint-disable @typescript-eslint/no-require-imports */

const { execFileSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { LIBRARY, LICENSES, PACKAGE_DIR } = require("../plugins/vulkan-engine-package");

const MOBILE = path.resolve(__dirname, "..");
const ENGINE = path.join(MOBILE, "native", "vulkan-engine");
const NDK = "27.1.12297006";
const CMAKE = "3.31.6";
const EXE = process.platform === "win32" ? ".exe" : "";

const run = (command, args, cwd) => execFileSync(command, args, { cwd, stdio: "inherit" });

/** The exact commit, without history. A commit's name is its checksum, so nothing else can arrive. */
function fetchSource(folder, { url, commit }) {
  if (!fs.existsSync(path.join(folder, ".git"))) {
    fs.mkdirSync(folder, { recursive: true });
    run("git", ["init", "--quiet"], folder);
    run("git", ["remote", "add", "origin", url], folder);
  }
  const head = () => {
    try {
      return execFileSync("git", ["rev-parse", "HEAD"], { cwd: folder, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    } catch {
      return null;
    }
  };
  if (head() !== commit) {
    run("git", ["fetch", "--depth", "1", "origin", commit], folder);
    run("git", ["checkout", "--quiet", "--detach", "FETCH_HEAD"], folder);
  }
  if (head() !== commit) throw new Error(`${folder} is not at ${commit}`);
}

/** CMake's arguments. A choice that changes the program belongs here and nowhere else. */
function configureArguments({ work, source, build, headers, ndk, ninja }) {
  return [
    "-S", source, "-B", build, "-G", "Ninja", `-DCMAKE_MAKE_PROGRAM=${ninja}`,
    `-DCMAKE_TOOLCHAIN_FILE=${ndk}/build/cmake/android.toolchain.cmake`,
    "-DANDROID_ABI=arm64-v8a", "-DANDROID_PLATFORM=android-28", "-DCMAKE_BUILD_TYPE=Release",
    "-DBUILD_SHARED_LIBS=OFF", "-DGGML_NATIVE=OFF", "-DGGML_OPENMP=OFF", "-DGGML_LLAMAFILE=OFF",
    // Without i8mm, which many of the phones this engine is for do not have.
    "-DGGML_CPU_ARM_ARCH=armv8.2-a+dotprod",
    // The program would otherwise contain the names of this computer's folders.
    ...["C", "CXX"].map((l) => `-DCMAKE_${l}_FLAGS=-ffile-prefix-map=${work}=.`),
    "-DGGML_VULKAN=ON", `-DVulkan_INCLUDE_DIR=${headers}/include`,
    "-DLLAMA_OPENSSL=OFF", "-DLLAMA_BUILD_TESTS=OFF", "-DLLAMA_BUILD_EXAMPLES=OFF",
    "-DLLAMA_BUILD_UI=OFF", "-DLLAMA_USE_PREBUILT_UI=OFF",
    // Android can use memory pages of 16 KB.
    "-DCMAKE_EXE_LINKER_FLAGS=-Wl,-z,max-page-size=16384",
  ];
}

function main([workArg, sdkArg, ...rest]) {
  if (!workArg || !sdkArg || rest.length) {
    console.error("usage: build-vulkan-engine.js <work folder> <Android SDK folder>");
    return 2;
  }
  const slashes = (p) => path.resolve(p).replace(/\\/g, "/");
  const work = slashes(workArg);
  const sdk = slashes(sdkArg);
  const sources = JSON.parse(fs.readFileSync(path.join(ENGINE, "sources.json"), "utf8"));
  const source = `${work}/llama.cpp`;
  const headers = `${work}/Vulkan-Headers`;
  const build = `${work}/build`;
  const ndk = `${sdk}/ndk/${NDK}`;
  const cmake = `${sdk}/cmake/${CMAKE}/bin/cmake${EXE}`;
  // llama.cpp builds a helper program for this computer in a build of its own, which looks for Ninja here.
  process.env.PATH = `${path.dirname(cmake)}${path.delimiter}${process.env.PATH}`;
  fetchSource(source, sources["llama.cpp"]);
  fetchSource(headers, sources["Vulkan-Headers"]);
  fs.copyFileSync(path.join(ENGINE, "main.cpp"), `${source}/tools/server/main.cpp`);

  run(cmake, configureArguments({ work, source, build, headers, ndk, ninja: `${sdk}/cmake/${CMAKE}/bin/ninja${EXE}` }));
  run(cmake, ["--build", build, "--target", "llama-server"]);

  const out = path.join(MOBILE, PACKAGE_DIR);
  fs.mkdirSync(path.join(out, "licenses"), { recursive: true });
  const host = fs.readdirSync(`${ndk}/toolchains/llvm/prebuilt`)[0];
  const library = path.join(out, LIBRARY);
  run(`${ndk}/toolchains/llvm/prebuilt/${host}/bin/llvm-strip${EXE}`, ["-o", library, `${build}/bin/llama-server`]);
  for (const [name, from] of Object.entries(LICENSES)) {
    const [root, ...inside] = from.split("/");
    const base = { "llama.cpp": source, "Vulkan-Headers": headers }[root] ?? `${build}/vk-shaderc/_deps/${root}`;
    fs.copyFileSync(path.join(base, ...inside), path.join(out, "licenses", name));
  }
  if (fs.readFileSync(library).includes(work)) throw new Error("the engine contains the name of the work folder");
  const sha256 = crypto.createHash("sha256").update(fs.readFileSync(library)).digest("hex");
  const { url, commit } = sources["llama.cpp"];
  fs.writeFileSync(path.join(out, "engine.json"), JSON.stringify([{ path: `lib/arm64-v8a/${LIBRARY}`, sha256, source: url, commit }], null, 2) + "\n");
  console.log(`Vulkan engine ready: llama.cpp ${commit}, SHA-256 ${sha256}`);
  return 0;
}

module.exports = { configureArguments };

if (require.main === module) process.exitCode = main(process.argv.slice(2));
