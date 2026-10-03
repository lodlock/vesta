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
  it("has no production callers, including activation, execution and settings", () => {
    const files = ["lib", "app", "components"].flatMap((dir) => sources(path.join(root, dir)));
    expect(files.length).toBeGreaterThan(0);
    const callers = files.filter((file) => !plannerFiles.includes(path.basename(file)))
      .filter((file) => /(?:from\s*|require\s*\(|import\s*\()['"][^'"]*(?:execution-planner|planner-identity)/
        .test(fs.readFileSync(file, "utf8")));
    expect(callers).toEqual([]);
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
