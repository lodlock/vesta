// Nothing routes and nothing updates. Still true, and now about three modules.
//
// The companion to lib/router-spike/__tests__/no-production-path.test.ts, and
// it exists for the same reason: an import added "just to see" in the model
// store would silently promote a set of types into a live update path.
//
// WHAT CHANGED, AND WHAT DID NOT
//
// `lib/router-lifecycle/` (install, verify, activate, roll back) and
// `lib/router-eval/` (the A/B harness) are now built ON this contract module, so
// "imported by nothing" stopped being true of it - and that is the intended
// direction, not a leak.
//
// The router session phase (2026-10-31) made ONE deliberate connection: chat must
// be answered only by a prepared session whose model is the active, verified,
// compatible artifact, and that knowledge is the lifecycle's. So exactly one
// production file - `app/_layout.tsx` - may import exactly one lifecycle module -
// `session-device.ts` - for exactly one symbol, the call that registers the
// coordinator as `lib/router`'s session gate. Everything else below still holds:
// no store, no orchestrator, no LLM lane, no other screen imports the contract,
// the lifecycle or the eval harness; install/verify/activate/rollback/delete are
// reachable from no production file at all; and the chat lane reaches the
// lifecycle only through the gate port, which never loads anything.
//
// It also holds the two properties that make the contract module cheap to trust:
// it performs no I/O, and it never sees a confidence score. Those are asserted
// of `lib/router-model/` alone. The lifecycle module deliberately DOES perform
// I/O - that is what it is for - which is exactly why the pure decision core and
// the layer that touches files are separate directories.

import fs from "fs";
import path from "path";

const MOBILE_ROOT = path.resolve(__dirname, "../../..");
const MODULE_DIR = path.join(MOBILE_ROOT, "lib/router-model");

/** Directories that carry LODNARB's actual behaviour, plus the screens. */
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

/** The one production file allowed to reach the lifecycle, and the one module it may import. */
const SESSION_WIRING_FILE = "app/_layout.tsx";
const SESSION_WIRING_SPECIFIER = "../lib/router-lifecycle/session-device";

/** `sourceFiles`, tests excluded: the property is about what the APP depends on. */
function productionFiles(dir: string): string[] {
  return sourceFiles(dir).filter((file) => !file.split(path.sep).includes("__tests__"));
}

/** Comments discuss these names on purpose; code must not carry them. */
function codeOnly(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n");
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

  it.each(PRODUCTION_DIRS)("%s imports none of the router-model modules", (dir) => {
    // An IMPORT specifier, not any mention of the string. The looser version
    // reported a false positive the moment a comment cited
    // docs/router-model-contract.md by name, which is a citation rather than a
    // dependency — and a rule answered by deleting an explanation is worse than
    // the rule. Narrowing it also sharpens what is being claimed: nothing here
    // DEPENDS on the contract, the lifecycle, or the evaluation harness.
    //
    // One exemption, by exact file AND exact specifier: the gate registration.
    // Any other lifecycle import from `app/_layout.tsx` is still an offender.
    const offenders = sourceFiles(dir)
      .flatMap((file) => {
        const relative = path.relative(MOBILE_ROOT, file).split(path.sep).join("/");
        return [
          ...fs
            .readFileSync(file, "utf8")
            .matchAll(/(?:from|require\()\s*"([^"]*router-(?:model|lifecycle|eval)[^"]*)"/g),
        ]
          .filter((m) => !(relative === SESSION_WIRING_FILE && m[1] === SESSION_WIRING_SPECIFIER))
          .map((m) => `${relative} imports ${m[1]}`);
      });
    expect(offenders).toEqual([]);
  });

  it("lets the one wiring file import only the gate registration", () => {
    // The exemption above is a named import of one symbol. A `*` import, or a second
    // name from the same module, would turn "registers the gate" into "can reach
    // the coordinator", and from there `prepare` — a load — from a screen.
    const source = fs.readFileSync(path.join(MOBILE_ROOT, SESSION_WIRING_FILE), "utf8");
    const imports = [
      ...source.matchAll(/import\s+([^;]*?)\s+from\s+"([^"]*router-lifecycle[^"]*)"/g),
    ].map((m) => [m[1].replace(/\s+/g, " ").trim(), m[2]]);
    expect(imports).toEqual([["{ installDeviceRouterSessionGate }", SESSION_WIRING_SPECIFIER]]);
  });

  it("reaches no lifecycle operation from production code outside the lifecycle", () => {
    // The operations that change what is installed or active — and the coordinator
    // calls that load — are named nowhere in a production file outside
    // lib/router-lifecycle. This is the half of the old "not wired" claim that
    // still has to be true: the gate is connected, the lifecycle is not.
    const OPERATIONS = [
      "installRouterModel",
      "verifyInstalledModel",
      "activateRouterModel",
      "rollbackRouterModel",
      "deleteRouterModel",
      "deviceRouterEnv",
      "deviceRouterSession",
      "createRouterSessionCoordinator",
      "prepareSelected",
    ];
    const offenders: string[] = [];
    for (const dir of [...PRODUCTION_DIRS, "lib/router", "lib/native", "lib/router-eval"]) {
      for (const file of productionFiles(dir)) {
        const code = codeOnly(fs.readFileSync(file, "utf8"));
        for (const name of OPERATIONS) {
          if (code.includes(name)) offenders.push(`${path.relative(MOBILE_ROOT, file)} names ${name}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("finds the lifecycle and evaluation modules it claims to be checking", () => {
    // A renamed or deleted module would turn the assertion above into a weaker
    // claim than it reads as.
    for (const dir of ["lib/router-lifecycle", "lib/router-eval"]) {
      expect(fs.existsSync(path.join(MOBILE_ROOT, dir))).toBe(true);
      expect(sourceFiles(dir).length).toBeGreaterThan(0);
    }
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
