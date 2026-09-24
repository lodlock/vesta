// This is a contract, not a feature. Nothing routes and nothing updates.
//
// The companion to lib/router-spike/__tests__/no-production-path.test.ts, and
// it exists for the same reason: every other claim in the contract document is
// about behaviour that does not exist yet, and this is the one most likely to
// stop being true by accident. An import added "just to see" in the model store
// would silently promote a set of types into a live update path.
//
// It also holds the two properties that make the whole module cheap to trust:
// it performs no I/O, and it never sees a confidence score.

import fs from "fs";
import path from "path";

const MOBILE_ROOT = path.resolve(__dirname, "../../..");
const MODULE_DIR = path.join(MOBILE_ROOT, "lib/router-model");

/** Directories that carry Vesta's actual behaviour, plus the screens. */
const PRODUCTION_DIRS = [
  "lib/orchestrator",
  "lib/llm",
  "lib/scheduling",
  "lib/time",
  "lib/tools",
  "lib/store",
  "lib/documents",
  "lib/mcp",
  "lib/models",
  "app",
  "components",
];

function sourceFiles(dir: string): string[] {
  const absolute = path.join(MOBILE_ROOT, dir);
  if (!fs.existsSync(absolute)) return [];
  const out: string[] = [];
  const walk = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
    }
  };
  walk(absolute);
  return out;
}

function moduleSources(): string[] {
  return fs
    .readdirSync(MODULE_DIR)
    .filter((name) => name.endsWith(".ts"))
    .map((name) => path.join(MODULE_DIR, name));
}

describe("the router model contract is not wired to anything", () => {
  it("finds the directories it claims to be checking", () => {
    // A renamed directory would turn every assertion below into a vacuous pass.
    for (const dir of PRODUCTION_DIRS) {
      expect(fs.existsSync(path.join(MOBILE_ROOT, dir))).toBe(true);
      expect(sourceFiles(dir).length).toBeGreaterThan(0);
    }
  });

  it.each(PRODUCTION_DIRS)("%s does not import lib/router-model", (dir) => {
    // An IMPORT specifier, not any mention of the string. The looser version
    // reported a false positive the moment a comment cited
    // docs/router-model-contract.md by name, which is a citation rather than a
    // dependency — and a rule answered by deleting an explanation is worse than
    // the rule. Narrowing it also sharpens what is being claimed: nothing here
    // DEPENDS on the contract module.
    const offenders = sourceFiles(dir)
      .filter((file) =>
        /(?:from|require\()\s*"[^"]*router-model/.test(fs.readFileSync(file, "utf8")),
      )
      .map((file) => path.relative(MOBILE_ROOT, file));
    expect(offenders).toEqual([]);
  });
});

describe("the module is pure", () => {
  it("imports nothing at all", () => {
    // No React, no expo-file-system, no SQLite, no network client. Every import
    // here is a type or a sibling, which is what lets the whole contract be
    // tested off-device in milliseconds.
    for (const file of moduleSources()) {
      const imports = [...fs.readFileSync(file, "utf8").matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
      for (const specifier of imports) {
        expect(specifier.startsWith(".")).toBe(true);
      }
    }
  });

  it("performs no I/O and starts no timers", () => {
    for (const file of moduleSources()) {
      const source = fs.readFileSync(file, "utf8");
      for (const forbidden of ["fetch(", "XMLHttpRequest", "setTimeout", "setInterval", "require("]) {
        expect({ file: path.basename(file), contains: source.includes(forbidden) }).toEqual({
          file: path.basename(file),
          contains: false,
        });
      }
    }
  });
});

describe("model confidence has nowhere to be passed", () => {
  it("does not appear anywhere in the module's surface", () => {
    // The spike's finding 3, kept structural rather than written down: a
    // fabricated 07:00 arrived at confidence 1.00. Deterministic validation
    // overrides model confidence, always, and the way to keep that true is to
    // give the score no parameter to arrive in.
    for (const file of moduleSources()) {
      const source = fs.readFileSync(file, "utf8");
      // Comments discuss it on purpose; code must not carry it.
      const code = source
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .split("\n")
        .filter((line) => !line.trim().startsWith("//"))
        .join("\n");
      expect(code.toLowerCase()).not.toContain("confidence");
    }
  });
});
