import fs from "fs";
import os from "os";
import path from "path";

/* eslint-disable @typescript-eslint/no-require-imports */
const plugin = require("../with-module-host");

describe("with-module-host plugin (R1)", () => {
  const mobileRoot = path.resolve(__dirname, "..", "..");

  it("is registered in app.json", () => {
    const appJson = JSON.parse(fs.readFileSync(path.join(mobileRoot, "app.json"), "utf8"));
    expect(appJson.expo.plugins).toContain("./plugins/with-module-host");
  });

  it("fails loudly when enabled and worker library is missing", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lodnarb-mh-missing-"));
    try {
      expect(() =>
        plugin.syncFiles(mobileRoot, tmp, true, {
          workerSourcePath: path.join(tmp, "does-not-exist.so"),
        }),
      ).toThrow(/liblodnarb_module_worker\.so/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("copies Kotlin files and worker .so when enabled, and removes them when disabled", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lodnarb-mh-ok-"));
    const fakeWorker = path.join(tmp, "fake-worker.so");
    fs.writeFileSync(fakeWorker, Buffer.from("ELF-FAKE"));
    try {
      plugin.syncFiles(mobileRoot, tmp, true, { workerSourcePath: fakeWorker });
      expect(fs.existsSync(path.join(tmp, "app/src/main/jniLibs/arm64-v8a/liblodnarb_module_worker.so"))).toBe(true);
      expect(fs.existsSync(path.join(tmp, "app/src/main/java/com/postcog/lodnarb/LodnarbModuleHostModule.kt"))).toBe(true);
      expect(fs.existsSync(path.join(tmp, "app/src/main/java/com/postcog/lodnarb/ModuleFileInstaller.kt"))).toBe(true);

      plugin.syncFiles(mobileRoot, tmp, false, { workerSourcePath: fakeWorker });
      expect(fs.existsSync(path.join(tmp, "app/src/main/jniLibs/arm64-v8a/liblodnarb_module_worker.so"))).toBe(false);
      expect(fs.existsSync(path.join(tmp, "app/src/main/java/com/postcog/lodnarb/LodnarbModuleHostModule.kt"))).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("copies every Kotlin test there is, so none is left out unnoticed", () => {
    const onDisk = fs.readdirSync(path.join(__dirname, "../../native/android-module-host/test")).filter((f) => f.endsWith(".kt"));
    expect([...plugin.KOTLIN_TESTS].sort()).toEqual(onDisk.sort());
  });

  it("gradle block checks liblodnarb_module_worker.so is packaged", () => {
    const block = plugin.gradleBlock();
    expect(block).toContain("useLegacyPackaging = true");
    expect(block).toContain("liblodnarb_module_worker.so");
    expect(block).toContain("strip.+DebugSymbols");
  });
});
