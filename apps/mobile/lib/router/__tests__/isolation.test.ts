// What must stay true about this module's SHAPE, not its behaviour.
//
// The companion to `lib/router-spike/__tests__/no-production-path.test.ts` and
// `lib/router-model/__tests__/not-wired.test.ts`, and it exists for the same
// reason they do: the claims here are the ones most likely to stop being true by
// accident. An `if (backend === "functiongemma")` added to a shared file, or a
// model filename pasted into the registry "just to get it working", would quietly
// undo the whole point of having a registry — and nothing else in the repository
// would notice.
//
// It scans real files rather than mocking, because the property being asserted is
// literally "no file in this directory mentions this".

import fs from "fs";
import path from "path";

const ROUTER_DIR = path.resolve(__dirname, "..");
const MOBILE_ROOT = path.resolve(__dirname, "../../..");

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.name === "__tests__") continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.ts$/.test(entry.name)) out.push(full);
    }
  };
  walk(dir);
  return out;
}

const FILES = sourceFiles(ROUTER_DIR).map((file) => ({
  file,
  relative: path.relative(ROUTER_DIR, file).replace(/\\/g, "/"),
  source: fs.readFileSync(file, "utf8"),
}));

/** Comments discuss these on purpose; code must not carry them. */
function codeOnly(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n");
}

describe("the module it claims to be checking", () => {
  it("has the files this test is about", () => {
    // Without this, a renamed directory would turn every assertion below into a
    // vacuous pass — the test would keep reporting success while checking nothing.
    const names = FILES.map((f) => f.relative).sort();
    expect(names).toContain("registry.ts");
    expect(names).toContain("route.ts");
    expect(names).toContain("backends/needle3.ts");
    expect(names).toContain("backends/functiongemma.ts");
    expect(FILES.length).toBeGreaterThan(5);
  });
});

describe("engine knowledge is confined to one adapter each", () => {
  it("puts Needle's engine in the adapter's code and the registry's table, nowhere else", () => {
    // The adapter is allowed to know its own engine. Nothing else is, because the
    // moment a shared file does, a second backend inherits the first one's
    // assumptions and the registry stops being a registry.
    //
    // Two exemptions, both narrow. `registry.ts` is the one table of engine
    // strings and labels, which is the whole reason it exists. And `needle3` with
    // the digit is a BACKEND ID, not engine knowledge — so the pattern excludes
    // it, and a file that says `needle` on its own is the one being caught.
    //
    // Comments are exempt everywhere. They discuss the engine's device findings on
    // purpose, and a rule that forbade naming it in prose would be answered by
    // deleting the explanations rather than the coupling.
    const allowed = new Set(["backends/needle3.ts", "registry.ts"]);
    const offenders = FILES.filter(
      (f) => !allowed.has(f.relative) && /needle(?!3)/i.test(codeOnly(f.source)),
    ).map((f) => f.relative);
    expect(offenders).toEqual([]);
  });

  it("catches a Needle reference added to a shared file", () => {
    // Without this the rule above could pass because the pattern stopped matching
    // rather than because the property held.
    expect(/needle(?!3)/i.test(codeOnly('const x = parseNeedleResponse(y);'))).toBe(true);
    expect(/needle(?!3)/i.test(codeOnly('const x = needle3Backend;'))).toBe(false);
  });

  it("never branches on a backend id outside the registry and the lookup", () => {
    // `types.ts` DECLARES the union, `registry.ts` is the table and
    // `backends/index.ts` is the lookup. Those three name every backend by
    // construction. Anywhere else, a literal backend id in code is a special case —
    // which is the thing a normalized result exists to make unnecessary.
    const allowed = new Set(["types.ts", "registry.ts", "backends/index.ts"]);
    const offenders: string[] = [];
    for (const f of FILES) {
      if (allowed.has(f.relative)) continue;
      // An adapter naming its OWN id to fetch its descriptor is not a branch.
      const code = codeOnly(f.source).replace(/routerBackendDescriptor\("[^"]+"\)/g, "");
      for (const id of ["needle3", "functiongemma"]) {
        if (code.includes(`"${id}"`)) offenders.push(`${f.relative} names "${id}"`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe("no model artifact is named anywhere", () => {
  it("carries no model filename", () => {
    // Extensions are FORMATS and live in the registry keyed by engine. A filename
    // would be a guess about an artifact this app neither produces nor owns.
    const FORBIDDEN = [
      "tiny_garden",
      ".litertlm\"",
      "needle3.cact",
      ".task",
      ".gguf",
      ".safetensors",
    ];
    const offenders: string[] = [];
    for (const f of FILES) {
      if (f.relative === "registry.ts") continue; // the one table of extensions
      for (const token of FORBIDDEN) {
        if (f.source.includes(token)) offenders.push(`${f.relative} contains "${token}"`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("keeps every artifact extension in the registry and nowhere else", () => {
    const registry = FILES.find((f) => f.relative === "registry.ts");
    expect(registry).toBeDefined();
    expect(registry!.source).toContain(".cact");
    expect(registry!.source).toContain(".litertlm");
  });
});

describe("model confidence has nowhere to be passed", () => {
  it("does not appear in any of this module's code", () => {
    // The spike's finding, kept structural rather than written down: a fabricated
    // 07:00 arrived at confidence 1.00 and was emitted. Deterministic validation
    // overrides model confidence, always, and the way to keep that true across a
    // second and a third backend is to give the score no parameter to arrive in.
    const offenders = FILES.filter((f) => codeOnly(f.source).toLowerCase().includes("confidence"))
      .map((f) => f.relative);
    expect(offenders).toEqual([]);
  });
});

describe("routing has exactly one entry point on the chat path", () => {
  // This assertion INVERTED when routing was wired, and the inversion is the
  // point rather than a relaxation. Before, nothing in a production directory
  // could import `lib/router` at all. Now exactly one file may — the orchestrator,
  // which owns the request pipeline — and every other production directory still
  // may not.
  //
  // Keeping it as a test rather than deleting it is what stops the lane spreading.
  // A second importer would mean routing happened in two places, and the one that
  // was not `processMessage` would be the one with no screen, no confirmation gate
  // and no dispatcher behind it.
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

  /** The one file allowed to import the routing lane, relative to lib/. */
  const ENTRY_POINT = "lib/orchestrator/orchestrator.ts";

  /**
   * Production sources under `dir`, tests excluded.
   *
   * Tests are excluded because the property is about what the APP depends on. A
   * test for the routing lane has to import it to test it, and counting that as
   * the lane spreading would mean the only way to satisfy the rule is to not test
   * the wiring.
   */
  function filesUnder(dir: string): string[] {
    const absolute = path.join(MOBILE_ROOT, dir);
    const out: string[] = [];
    const walk = (current: string) => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        if (entry.name === "__tests__") continue;
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.tsx?$/.test(entry.name)) out.push(full);
      }
    };
    walk(absolute);
    return out;
  }

  /** Files importing `lib/router/...` — the specifier, not a mention in prose. */
  function importers(dir: string): string[] {
    return filesUnder(dir)
      .filter((file) =>
        /(?:from|require\()\s*"[^"]*\/router\/(?!model)/.test(fs.readFileSync(file, "utf8")),
      )
      .map((file) => path.relative(MOBILE_ROOT, file).split(path.sep).join("/"));
  }

  it("finds the directories it claims to be checking", () => {
    for (const dir of PRODUCTION_DIRS) {
      expect(filesUnder(dir).length).toBeGreaterThan(0);
    }
  });

  it("has exactly one importer, and it is the orchestrator", () => {
    const all = PRODUCTION_DIRS.flatMap(importers).sort();
    expect(all).toEqual([ENTRY_POINT]);
  });

  it("routes through the shared dispatcher rather than a second one", () => {
    // The entry point must reach `dispatchToolCall`. A routing lane that grew its
    // own execution path would be the duplication the normalized decision exists
    // to prevent — and it would not have the confirmation gate or the temporal
    // guard behind it.
    const source = fs.readFileSync(path.join(MOBILE_ROOT, ENTRY_POINT), "utf8");
    expect(source).toContain("dispatchToolCall");
    expect(source).toContain("toolRequiresConfirmation");
  });

  it("names no session, slot or lifecycle concept in the orchestrator", () => {
    // The session gate sits inside `routeRequest`. The orchestrator still consumes
    // one canonical decision and does not learn whether a session, a slot or a
    // load stood behind it — so it has no way to start one mid-turn.
    const code = codeOnly(fs.readFileSync(path.join(MOBILE_ROOT, ENTRY_POINT), "utf8"));
    for (const token of ["session-gate", "router-lifecycle", "prepare(", "developer-bypass"]) {
      expect(code).not.toContain(token);
    }
  });

  it("names no routing engine, and no backend id, in the orchestrator", () => {
    // The orchestrator consumes a canonical decision. If it knows which engine or
    // which backend produced it, the decision was not canonical enough.
    const code = codeOnly(fs.readFileSync(path.join(MOBILE_ROOT, ENTRY_POINT), "utf8"));
    for (const token of ["needle", "functiongemma", "litertlm", ".cact"]) {
      expect(code.toLowerCase()).not.toContain(token);
    }
  });
});

describe("only a prepared router session reaches native inference", () => {
  // Added with the router session coordinator (2026-10-31). Before it, the chat
  // lane's only protection against answering from an unprepared host was that
  // nothing had bound one. These hold the shape that replaced that: the routing
  // lane can complete and read status but never bind, load or initialize; the
  // gate is registered from one place; the bypass is confined to developer tools;
  // and only the coordinator's own loader may attribute host calls to the session.

  /** Production sources under `dir`, tests excluded. */
  function productionFiles(dir: string): string[] {
    const out: string[] = [];
    const walk = (current: string) => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        if (entry.name === "__tests__") continue;
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.tsx?$/.test(entry.name)) out.push(full);
      }
    };
    walk(path.join(MOBILE_ROOT, dir));
    return out;
  }

  const ALL = ["lib", "app", "components"].flatMap(productionFiles).map((file) => ({
    relative: path.relative(MOBILE_ROOT, file).split(path.sep).join("/"),
    code: codeOnly(fs.readFileSync(file, "utf8")),
  }));

  it("has the files it is about", () => {
    const names = ALL.map((f) => f.relative);
    expect(names).toContain("lib/router/session-gate.ts");
    expect(names).toContain("lib/router-lifecycle/session.ts");
    expect(names).toContain("lib/router-lifecycle/session-device.ts");
  });

  it("gives the routing lane completion and status, and no way to change the host", () => {
    // `lib/router` reaches the transport for exactly three things. Bind, load,
    // init, reset, kill and crash are the session coordinator's — or the
    // developer screen's, which the coordinator then refuses to trust.
    const ALLOWED = new Set(["completeRouter", "isRouterAvailable", "routerStatus"]);
    const offenders: string[] = [];
    for (const f of FILES) {
      for (const m of codeOnly(f.source).matchAll(
        /import\s+(?!type\b)\{([^}]*)\}\s+from\s+"[^"]*native\/router-spike"/g,
      )) {
        for (const name of m[1].split(",").map((n) => n.trim().replace(/^type\s+/, ""))) {
          if (name && !m[1].includes(`type ${name}`) && !ALLOWED.has(name)) {
            offenders.push(`${f.relative} imports ${name}`);
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("never imports the lifecycle from the routing lane", () => {
    // The direction is fixed: the lifecycle depends on `lib/router` (registry,
    // gate port), never the reverse. The gate is a port so this can hold.
    const offenders = FILES.filter((f) => /from\s+"[^"]*router-lifecycle/.test(f.source)).map(
      (f) => f.relative,
    );
    expect(offenders).toEqual([]);
  });

  it("registers the gate from the device wiring and nowhere else", () => {
    const setters = ALL.filter((f) => f.code.includes("setRouterSessionGate(")).map((f) => f.relative);
    expect(setters.sort()).toEqual([
      "lib/router-lifecycle/session-device.ts",
      "lib/router/session-gate.ts",
    ]);
  });

  it("confines the gate bypass to the developer screen and the eval runner", () => {
    const users = ALL.filter((f) => f.code.includes('"developer-bypass"')).map((f) => f.relative);
    expect(users.sort()).toEqual([
      "app/router-spike.tsx",
      "lib/router-eval/device-runner.ts",
      "lib/router/route.ts",
    ]);
  });

  it("lets only the coordinator's loader attribute host calls to the session", () => {
    // Anything else that claimed `"session"` would change the host without
    // invalidating the session that described it.
    const claimers = ALL.filter(
      (f) =>
        /deviceRouterEngineLoader\(\s*\{[^}]*origin:\s*"session"/.test(f.code) ||
        /(?:bindRouter|unbindRouter|loadRouterModel|initRouter|resetRouter|killRouter)\([^)]*"session"/.test(
          f.code,
        ),
    ).map((f) => f.relative);
    expect(claimers).toEqual(["lib/router-lifecycle/session-device.ts"]);
  });
});
