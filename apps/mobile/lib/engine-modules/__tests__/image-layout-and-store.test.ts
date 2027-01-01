import { validateUiDefinition } from "@postcog/core";
import {
  DEFAULT_IMAGE_SETTINGS,
  IMAGES_UI_TEMPLATE,
  parseImageSettings,
  resolveImageUiDefinition,
} from "../image-template";
import {
  createEmptyModuleRegistry,
  recordInstalledVersion,
  recordRollback,
  recordRemovedVersion,
  selectActiveImageModule,
} from "../registry";

describe("H7 built-in PTE layout & module layout override", () => {
  it("built-in Images PTE layout passes @postcog/core validation", () => {
    const check = validateUiDefinition(IMAGES_UI_TEMPLATE);
    if (!check.valid) throw new Error(JSON.stringify(check.diagnostics));
    expect(check.valid).toBe(true);
  });

  it("uses module layout JSON when valid, and falls back to built-in when invalid", () => {
    const validOverride = {
      ...IMAGES_UI_TEMPLATE,
      id: "lodnarb.image.custom-layout",
      version: "2.0.0",
    };
    const r1 = resolveImageUiDefinition(JSON.stringify(validOverride));
    expect(r1.source).toBe("module");
    expect((r1.definition as { id: string }).id).toBe("lodnarb.image.custom-layout");

    const r2 = resolveImageUiDefinition("{not valid json");
    expect(r2.source).toBe("builtin");
    expect(r2.warning).toBeTruthy();

    const r3 = resolveImageUiDefinition(JSON.stringify({ schemaVersion: "1.1.0", broken: true }));
    expect(r3.source).toBe("builtin");
    expect(r3.warning).toBeTruthy();
  });

  it("remembers and restores image settings safely", () => {
    const parsed = parseImageSettings({
      prompt: "mountains",
      size: 768,
      steps: 12,
      seed: "42",
    });
    expect(parsed).toEqual({
      prompt: "mountains",
      size: 768,
      steps: 12,
      seed: "42",
    });

    const fallback = parseImageSettings({ size: 999, steps: -3, seed: "abc" });
    expect(fallback).toEqual(DEFAULT_IMAGE_SETTINGS);
  });
});

describe("H5 module registry state (install, upgrade, rollback, remove, active image module)", () => {
  it("tracks installed versions, previous version, rollback, and active image module", () => {
    let reg = createEmptyModuleRegistry();
    expect(selectActiveImageModule(reg)).toBeNull();

    reg = recordInstalledVersion(reg, {
      id: "lodnarb.test.pattern",
      version: "1.0.0",
      kind: "image",
      sizeBytes: 24000,
      licenseSpdx: "MIT",
      trustState: "unsigned",
      packageSha256: "a".repeat(64),
      entryLibrary: "lib/libtest.so",
      loadOrder: [],
      modelsNeeded: [],
    });
    expect(selectActiveImageModule(reg)?.version).toBe("1.0.0");

    reg = recordInstalledVersion(reg, {
      id: "lodnarb.test.pattern",
      version: "2.0.0",
      kind: "image",
      sizeBytes: 26000,
      licenseSpdx: "MIT",
      trustState: "unsigned",
      packageSha256: "b".repeat(64),
      entryLibrary: "lib/libtest.so",
      loadOrder: [],
      modelsNeeded: [],
    });
    expect(reg.modules["lodnarb.test.pattern"].currentVersion).toBe("2.0.0");
    expect(reg.modules["lodnarb.test.pattern"].previousVersion).toBe("1.0.0");

    reg = recordRollback(reg, "lodnarb.test.pattern");
    expect(reg.modules["lodnarb.test.pattern"].currentVersion).toBe("1.0.0");
    expect(reg.modules["lodnarb.test.pattern"].previousVersion).toBe("2.0.0");

    reg = recordRemovedVersion(reg, "lodnarb.test.pattern", "2.0.0");
    expect(reg.modules["lodnarb.test.pattern"].previousVersion).toBeNull();

    reg = recordRemovedVersion(reg, "lodnarb.test.pattern");
    expect(selectActiveImageModule(reg)).toBeNull();
  });
});
