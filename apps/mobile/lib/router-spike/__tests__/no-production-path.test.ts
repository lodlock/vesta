// The spike routes nothing.
//
// This is the test that keeps a feasibility spike a feasibility spike. Every
// other claim in the report is about a device; this one is about the source
// tree, and it is the claim most likely to stop being true by accident — an
// import added "just to try it" in the orchestrator would silently promote
// Needle from an experiment to a dependency of LODNARB's message path.
//
// It scans real files rather than mocking, because the property being asserted
// is exactly "no file in these directories mentions this module".

import fs from "fs";
import path from "path";

const MOBILE_ROOT = path.resolve(__dirname, "../../..");

/**
 * Directories that carry LODNARB's actual behaviour.
 *
 * `lib/orchestrator` is the message path; `lib/llm` is the model lane;
 * `lib/scheduling` and `lib/time` are the deterministic pre-model layer;
 * `lib/tools` is the production tool registry; `lib/store` holds the state the
 * chat screen reads. If Needle ever routes a real message, it will be because
 * something in one of these started importing it.
 */
const PRODUCTION_DIRS = [
  "lib/orchestrator",
  "lib/llm",
  "lib/scheduling",
  "lib/time",
  "lib/tools",
  "lib/store",
  "lib/documents",
  "lib/mcp",
];

const FORBIDDEN = ["router-spike", "LodnarbRouterModule", "NeedleNative", "needle"];

function sourceFiles(dir: string): string[] {
  const absolute = path.join(MOBILE_ROOT, dir);
  if (!fs.existsSync(absolute)) return [];

  const out: string[] = [];
  const walk = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (/\.(ts|tsx)$/.test(entry.name)) {
        out.push(full);
      }
    }
  };
  walk(absolute);
  return out;
}

describe("the Needle router spike is not on any production path", () => {
  it("finds the production directories it claims to be checking", () => {
    // Without this, a renamed directory would turn every assertion below into a
    // vacuous pass — the test would keep reporting success while checking
    // nothing at all.
    for (const dir of PRODUCTION_DIRS) {
      expect(fs.existsSync(path.join(MOBILE_ROOT, dir))).toBe(true);
      expect(sourceFiles(dir).length).toBeGreaterThan(0);
    }
  });

  it.each(PRODUCTION_DIRS)("%s does not reference the router spike", (dir) => {
    const offenders: string[] = [];

    for (const file of sourceFiles(dir)) {
      const contents = fs.readFileSync(file, "utf8");
      for (const needle of FORBIDDEN) {
        // Case-insensitive: an import of "Needle" and one of "needle" would be
        // the same mistake.
        if (contents.toLowerCase().includes(needle.toLowerCase())) {
          offenders.push(`${path.relative(MOBILE_ROOT, file)} mentions "${needle}"`);
        }
      }
    }

    expect(offenders).toEqual([]);
  });

  it("keeps the spike's own tool schema separate from LODNARB's registry", () => {
    // Overlapping names would make it far too easy to read a spike result as a
    // statement about the tools LODNARB actually dispatches.
    const registry = fs.readFileSync(
      path.join(MOBILE_ROOT, "lib/tools/tool-registry.ts"),
      "utf8",
    );
    for (const name of ["control_light", "open_app"]) {
      expect(registry).not.toContain(name);
    }
  });
});
