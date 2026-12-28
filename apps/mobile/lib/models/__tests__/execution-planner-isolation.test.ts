import fs from "fs";
import path from "path";

const root = path.resolve(__dirname, "../../..");
/** A clock read, a timer, a network call or a lazy require. */
const CLOCK_OR_IO = /\b(?:fetch|setTimeout|setInterval|require)\s*\(|Date\.now\(|Math\.random\(/;
/** A call that would persist the user's choice from the executor's I/O layer. */
const PORTS_FORBIDDEN_CALL =
  /\b(?:setFallbackProfile|saveGenieXComputeUnit|saveGenieXModelComputeUnit|setActiveModel|clearActiveModel)\s*\(/;
const plannerFiles = ["execution-planner.ts", "planner-identity.ts"];
function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.name === "__tests__") return [];
    return entry.isDirectory() ? sources(full) : /\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

// Both guards once began with a literal 0x08 byte where `\b` was meant, so the
// keyword alternation could never match and every forbidden call passed. A
// guard is only evidence if it is shown to catch what it forbids.
describe("the isolation guards match what they forbid", () => {
  it("CLOCK_OR_IO catches a timer, a network call, a lazy require and a clock read", () => {
    expect(CLOCK_OR_IO.source.startsWith("\\b")).toBe(true);
    for (const forbidden of ["setTimeout(() => {}, 0)", "setInterval (tick, 5)", "await fetch(url)",
      "const x = require(\"fs\")", "Date.now()", "Math.random()", "if (ok) setTimeout(f)"]) {
      expect(forbidden).toMatch(CLOCK_OR_IO);
    }
    for (const allowed of ["resetTimeout(f)", "prefetch(url)", "// no fetch here", "Date.parse(s)",
      "const required = true", "isRequired(x)"]) {
      expect(allowed).not.toMatch(CLOCK_OR_IO);
    }
  });

  it("PORTS_FORBIDDEN_CALL catches calls and ignores the prose that names them", () => {
    expect(PORTS_FORBIDDEN_CALL.source.startsWith("\\b")).toBe(true);
    for (const forbidden of ["setFallbackProfile(p)", "await setActiveModel(id)", "clearActiveModel ()",
      "saveGenieXComputeUnit(unit)", "saveGenieXModelComputeUnit(id, unit)", "x && setActiveModel(id)"]) {
      expect(forbidden).toMatch(PORTS_FORBIDDEN_CALL);
    }
    for (const allowed of ["// Deliberately no `setActiveModel` and no `warmSessionCache`.",
      "resetActiveModel(id)", "store.setActiveModelId = 1", "getFallbackProfile()"]) {
      expect(allowed).not.toMatch(PORTS_FORBIDDEN_CALL);
    }
  });
});

describe("planner stays advisory", () => {
  it("is consumed only by diagnostics and advisory profile composition", () => {
    const files = ["lib", "app", "components"].flatMap((dir) => sources(path.join(root, dir)));
    expect(files.length).toBeGreaterThan(0);
    const callers = files.filter((file) => !plannerFiles.includes(path.basename(file)))
      .filter((file) => /(?:from\s*|require\s*\(|import\s*\()['"][^'"]*(?:execution-planner|planner-identity)/
        .test(fs.readFileSync(file, "utf8")));
    // The fallback executor and its provenance log name `PlannerInput` and
    // `PlanComputeUnit` — as TYPES, to describe values they are handed. Neither
    // calls `planModelExecution`: the executor composes candidates through
    // `buildFallbackChoices`, which is the profile layer's job, so no ranking or
    // admission rule exists outside the planner. Asserted below.
    expect(callers.map((file) => path.relative(root, file).replace(/\\/g, "/")).sort()).toEqual([
      // Types: a unit, and the ways of a GGUF that the planner is handed.
      "lib/compute/accept.ts",
      "lib/compute/all-ways.ts",
      "lib/diagnostics/execution-plan-report.ts", "lib/diagnostics/execution-plan-snapshot.ts",
      "lib/llm/fallback-attempt-log.ts", "lib/llm/fallback-executor.ts",
      // `PlannerInput` as a TYPE: the turn preparation is handed a fresh one
      // and resolves the conversation's saved target through the profile
      // layer, exactly as the executor does.
      "lib/llm/thread-target.ts",
      "lib/models/fallback-execution-contract.ts", "lib/models/fallback-profile.ts",
      // A type: the ways that a moved choice is matched against.
      "lib/models/saved-targets.ts",
    ]);
    for (const name of ["lib/llm/fallback-executor.ts", "lib/llm/fallback-attempt-log.ts",
      "lib/llm/thread-target.ts"]) {
      const source = fs.readFileSync(path.join(root, name), "utf8");
      expect(source).toMatch(/import type \{[^}]*Plan/);
      expect(source).not.toMatch(/planModelExecution|plannerIdentity/);
    }
    const report = fs.readFileSync(path.join(root, "lib/diagnostics/execution-plan-report.ts"), "utf8");
    expect(report).toMatch(/import type \{ PlanCandidate \}/);
    const adapter = fs.readFileSync(path.join(root, "lib/diagnostics/execution-plan-snapshot.ts"), "utf8");
    expect(adapter).not.toMatch(/\.(?:activate|refresh|ensureNpuReadiness|loadCachedNpuHub|setState|setComputeUnit)\s*\(/);
  });

  it("keeps profile reads/writes confined to settings, with pure profile composition", () => {
    const files = ["lib", "app", "components"].flatMap((dir) => sources(path.join(root, dir)));
    const callers = files.filter((file) => /(?:from\s*|require\s*\(|import\s*\()['"][^'"]*\/fallback-profile(?:-settings)?['"]/
      .test(fs.readFileSync(file, "utf8")));
    // The profile is now READ to act on, which it was not before: the executor
    // resolves one target from it and `fallback-ports` reads the stored profile
    // through the settings module. Everything else on this list names the lane
    // vocabulary (`FALLBACK_LANE_LABELS`) to render it — including the
    // stickiness section, which renders the lane a sticky session's primary
    // failed on. Note what is NOT here: `lib/llm/fallback-stickiness.ts`, the
    // policy itself. It decides which SESSION the next turn runs on and reads
    // no profile, so no part of lane ranking or lane ordering can come to
    // depend on the stickiness rules. `lib/llm/stall-recovery.ts` is on the
    // list for the narrowest possible reason: ONE type-only import of
    // `FallbackLane`, so a recovery hop's recorded candidate names a lane in
    // the profile's own vocabulary. It reads no profile and resolves no
    // target — the selection is still the executor's single call to
    // `oneHopFallbackTarget` — so the recovery decision cannot come to
    // influence lane ordering either.
    expect(callers.map((file) => path.relative(root, file).replace(/\\/g, "/")).sort()).toEqual([
      "app/fallback-profile.tsx",
      // The thread model picker lists the profile layer's OPTIONS (every
      // runnable installed row per lane, with its capability label) for the
      // user to choose a conversation's model from. It reads no stored profile
      // and writes none.
      "components/ThreadModelPicker.tsx",
      // A type: the option that is asked about before "Use anyway".
      "lib/compute/risk.ts",
      "lib/diagnostics/current-model.ts",
      "lib/diagnostics/fallback-report.ts", "lib/diagnostics/fallback-stickiness.ts",
      // The configured-candidate walk for a primary that could not run: pure,
      // given the frozen profile and resolved choices by the executor. It
      // reads no stored profile and ranks nothing — it keeps the profile's
      // own lane order and stops at a stale saved choice.
      "lib/llm/candidate-chain.ts",
      "lib/llm/fallback-attempt-log.ts", "lib/llm/fallback-executor.ts",
      "lib/llm/fallback-ports.ts", "lib/llm/fallback-session.ts",
      "lib/llm/generation-metadata.ts", "lib/llm/stall-recovery.ts",
      // Thread routing composes the profile layer's OPTIONS to resolve a
      // conversation's saved exact target (`resolveFallbackSelection`, the same
      // exact-or-nothing rule a saved profile choice gets) and names lanes in
      // its vocabulary. Neither reads or writes the stored PROFILE: a thread
      // override is per-conversation routing intent, not fallback policy.
      "lib/llm/thread-target.ts",
      "lib/models/fallback-execution-contract.ts", "lib/models/fallback-profile-settings.ts",
      // Moves choices saved for GenieX to the same model's new modes, through the settings module.
      "lib/models/saved-targets.ts",
      "lib/models/thread-routing.ts",
    ]);
    for (const name of ["lib/llm/thread-target.ts", "lib/models/thread-routing.ts",
      "components/ThreadModelPicker.tsx"]) {
      const source = fs.readFileSync(path.join(root, name), "utf8");
      expect(source).not.toMatch(/getFallbackProfile|setFallbackProfile|fallback-profile-settings/);
    }
    // The profile is still only WRITTEN from the settings module, and the
    // executor's I/O layer never persists one: a fallback is one attempt, not a
    // change to what the user chose. `setActiveModel`/`clearActiveModel` are
    // excluded for the same reason — the registry's selection is the user's.
    const ports = fs.readFileSync(path.join(root, "lib/llm/fallback-ports.ts"), "utf8");
    expect(ports).toMatch(/getFallbackProfile/);
    // Matched as CALLS, not as mentions: the module says in prose that it
    // deliberately does not call `setActiveModel`, and that sentence is the
    // reason this assertion exists rather than something it should trip over.
    expect(ports).not.toMatch(PORTS_FORBIDDEN_CALL);
    expect(ports).not.toMatch(/from "[^"]*store\/model-store"/);
    // And the executor itself reaches no I/O at all: every port is supplied.
    const executor = fs.readFileSync(path.join(root, "lib/llm/fallback-executor.ts"), "utf8");
    const executorImports = [...executor.matchAll(/^import (?!type\b)[\s\S]*?from "([^"]+)";/gm)];
    expect(executorImports.map((m) => m[1]).sort()).toEqual([
      "../models/fallback-execution-contract", "../models/fallback-profile",
      "./attempt-failure", "./cleanup-receipt", "./fallback-attempt-log",
      // The configured-candidate walk: pure over the frozen profile and the
      // resolved choices; no I/O, no state.
      "./candidate-chain",
      // The one-hop-per-session rule, as a pure predicate. The CLAIM it reads
      // arrives through a port (`stickySession`), never by import, so the
      // executor still reaches no process-global state and no I/O.
      "./fallback-stickiness",
      // The zero-output recovery vocabulary: two constants, the response
      // matcher and the button labels. Pure, and the DECISION arrives through
      // a port (`stallRecovery`) exactly as the sticky claim does, so the
      // executor still reaches no store, no screen and no I/O.
      "./stall-recovery",
      // The thread routing identity helpers: pure functions over the profile's
      // own option type (a key, a target, the option list). Persisting the
      // user's thread choice arrives through a port (`noteThreadChoice`).
      "../models/thread-routing",
    ].sort());
    const pure = fs.readFileSync(path.join(root, "lib/models/fallback-profile.ts"), "utf8");
    // Multi-line tolerant: a value import spanning several lines is still a
    // dependency this layer decides with, and must be listed.
    const imports = [...pure.matchAll(/^import (?!type\b)[\s\S]*?from "([^"]+)";/gm)];
    // `./upstream-variants` and `./thinking-capability` are both pure tables
    // and pure functions — asserted below and in thinking-capability.test.ts —
    // so composing a thinking conclusion here does not cost the profile layer
    // its purity.
    expect(imports.map((m) => m[1])).toEqual(["./execution-planner", "../strings", "./compute-evidence",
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
    // "./geniex-gguf-lane" (G22-M1): the quantization → compute-unit rule for path
    // registrations. Pure; its own imports are types only (asserted below).
    const allowed = new Set(["./activation", "./format", "./npu-compat", "./planner-identity", "./catalog",
      "./geniex-gguf-lane", "./memory-fit",
      // The app's texts: a table and a pure lookup.
      "../strings"]);
    // "./memory-fit": arithmetic on sizes. Its one import splits a file name and imports nothing.
    const fit = fs.readFileSync(path.join(root, "lib/models/memory-fit.ts"), "utf8");
    expect([...fit.matchAll(/^import (?!type\b).*?from "([^"]+)";/gm)].map((x) => x[1])).toEqual(["../bigmoe/parts"]);
    const parts = fs.readFileSync(path.join(root, "lib/bigmoe/parts.ts"), "utf8");
    expect(parts).not.toMatch(/^import /m);
    for (const pure of [fit, parts]) expect(pure).not.toMatch(CLOCK_OR_IO);
    const lane = fs.readFileSync(path.join(root, "lib/models/geniex-gguf-lane.ts"), "utf8");
    expect([...lane.matchAll(/^import (?!type\b).*?from "([^"]+)";/gm)]).toEqual([]);
    expect(lane).not.toMatch(/\b(?:fetch|setTimeout|setInterval|require)\s*\(|Date\.now\(|Math\.random\(/);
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
