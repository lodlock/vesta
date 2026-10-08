import fs from "fs";
import path from "path";

const root = path.resolve(__dirname, "../../..");
/** A clock read, a timer, a network call or a lazy require. */
const CLOCK_OR_IO = /(?:fetch|setTimeout|setInterval|require)\s*\(|Date\.now\(|Math\.random\(/;
const plannerFiles = ["execution-planner.ts", "planner-identity.ts"];
function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.name === "__tests__") return [];
    return entry.isDirectory() ? sources(full) : /\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

describe("planner stays advisory", () => {
  it("is consumed only by diagnostics and advisory profile composition", () => {
    const files = ["lib", "app", "components"].flatMap((dir) => sources(path.join(root, dir)));
    expect(files.length).toBeGreaterThan(0);
    const callers = files.filter((file) => !plannerFiles.includes(path.basename(file)))
      .filter((file) => /(?:from\s*|require\s*\(|import\s*\()['"][^'"]*(?:execution-planner|planner-identity)/
        .test(fs.readFileSync(file, "utf8")));
    expect(callers.map((file) => path.relative(root, file).replace(/\\/g, "/")).sort()).toEqual([
      "lib/diagnostics/execution-plan-report.ts", "lib/diagnostics/execution-plan-snapshot.ts",
      "lib/models/fallback-execution-contract.ts", "lib/models/fallback-profile.ts",
    ]);
    const report = fs.readFileSync(path.join(root, "lib/diagnostics/execution-plan-report.ts"), "utf8");
    expect(report).toMatch(/import type \{ PlanCandidate \}/);
    const adapter = fs.readFileSync(path.join(root, "lib/diagnostics/execution-plan-snapshot.ts"), "utf8");
    expect(adapter).not.toMatch(/\.(?:activate|refresh|ensureNpuReadiness|loadCachedNpuHub|setState|setComputeUnit)\s*\(/);
  });

  it("keeps profile reads/writes confined to settings, with pure profile composition", () => {
    const files = ["lib", "app", "components"].flatMap((dir) => sources(path.join(root, dir)));
    const callers = files.filter((file) => /(?:from\s*|require\s*\(|import\s*\()['"][^'"]*\/fallback-profile(?:-settings)?['"]/
      .test(fs.readFileSync(file, "utf8")));
    expect(callers.map((file) => path.relative(root, file).replace(/\\/g, "/")).sort()).toEqual([
      "app/fallback-profile.tsx", "lib/models/fallback-execution-contract.ts", "lib/models/fallback-profile-settings.ts",
    ]);
    const pure = fs.readFileSync(path.join(root, "lib/models/fallback-profile.ts"), "utf8");
    // Multi-line tolerant: a value import spanning several lines is still a
    // dependency this layer decides with, and must be listed.
    const imports = [...pure.matchAll(/^import (?!type\b)[\s\S]*?from "([^"]+)";/gm)];
    // `./upstream-variants` and `./thinking-capability` are both pure tables
    // and pure functions — asserted below and in thinking-capability.test.ts —
    // so composing a thinking conclusion here does not cost the profile layer
    // its purity.
    expect(imports.map((m) => m[1])).toEqual(["./execution-planner", "./compute-evidence",
      "./upstream-variants", "./thinking-capability"]);
    expect(pure).not.toMatch(/\b(?:fetch|setTimeout|setInterval|require)\s*\(|Date\.now\(|Math\.random\(/);
    const settings = fs.readFileSync(path.join(root, "lib/models/fallback-profile-settings.ts"), "utf8");
    const screen = fs.readFileSync(path.join(root, "app/fallback-profile.tsx"), "utf8");
    for (const source of [settings, screen]) {
      expect(source).not.toMatch(/from "[^\"]*(?:model-store|llm-engine|native\/|backends\/)/);
      expect(source).not.toMatch(/\b(?:loadModel|reloadActive|activate|selectBackend|setComputeUnit|npuLoad)\s*\(/);
    }
  });

  it("has only pure runtime imports; native/storage/backend references are types only", () => {
    const allowed = new Set(["./activation", "./format", "./npu-compat", "./planner-identity", "./catalog"]);
    for (const name of plannerFiles) {
      const source = fs.readFileSync(path.join(root, "lib/models", name), "utf8");
      const imports = [...source.matchAll(/^import (?!type\b).*?from "([^"]+)";/gm)];
      expect(imports.length).toBeGreaterThan(0);
      for (const match of imports) expect(allowed.has(match[1])).toBe(true);
      expect(source).not.toMatch(/\b(?:fetch|setTimeout|setInterval|require)\s*\(|Date\.now\(|Math\.random\(/);
    }
  });

  it("keeps thinking capability decisions pure and out of the planner", () => {
    const decide = fs.readFileSync(path.join(root, "lib/models/thinking-capability.ts"), "utf8");
    // Every reader of a clock, a file or a native module lives in
    // thinking-probe, thinking-observed or the store. The DECIDING module must
    // not grow one: the same evidence has to produce the same report on device,
    // in Jest and in a diagnostics replay.
    expect(decide).not.toMatch(CLOCK_OR_IO);
    // Type-only imports are fine; a VALUE import would be a dependency this
    // module decides with.
    const valueImports = [...decide.matchAll(/^import (?!type )[^;]*?from "([^"]+)";/gm)];
    expect(valueImports.map((m) => m[1])).toEqual([]);
    // The planner may be HANDED observations and must never read them. Thinking
    // capability is not a compatibility or quality axis, and ranking on it
    // would be a ranking change nobody asked for.
    for (const name of plannerFiles) {
      const source = fs.readFileSync(path.join(root, "lib/models", name), "utf8");
      expect(source).not.toMatch(/thinkingObservations\s*[.[]|thinkingCapabilityFor|thinkingScopeKey/);
    }
  });
});
