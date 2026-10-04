import fs from "fs";
import path from "path";

const root = path.resolve(__dirname, "../../..");
const plannerFiles = ["execution-planner.ts", "planner-identity.ts"];
function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.name === "__tests__") return [];
    return entry.isDirectory() ? sources(full) : /\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

describe("planner stays advisory", () => {
  it("is consumed only by the read-only diagnostics adapter and presentation types", () => {
    const files = ["lib", "app", "components"].flatMap((dir) => sources(path.join(root, dir)));
    expect(files.length).toBeGreaterThan(0);
    const callers = files.filter((file) => !plannerFiles.includes(path.basename(file)))
      .filter((file) => /(?:from\s*|require\s*\(|import\s*\()['"][^'"]*(?:execution-planner|planner-identity)/
        .test(fs.readFileSync(file, "utf8")));
    expect(callers.map((file) => path.relative(root, file).replace(/\\/g, "/")).sort()).toEqual([
      "lib/diagnostics/execution-plan-report.ts", "lib/diagnostics/execution-plan-snapshot.ts",
    ]);
    const report = fs.readFileSync(path.join(root, "lib/diagnostics/execution-plan-report.ts"), "utf8");
    expect(report).toMatch(/import type \{ PlanCandidate \}/);
    const adapter = fs.readFileSync(path.join(root, "lib/diagnostics/execution-plan-snapshot.ts"), "utf8");
    expect(adapter).not.toMatch(/\.(?:activate|refresh|ensureNpuReadiness|loadCachedNpuHub|setState|setComputeUnit)\s*\(/);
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
});
