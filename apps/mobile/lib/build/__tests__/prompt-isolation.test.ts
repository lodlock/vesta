// Build provenance is app-side state. It must never reach the model.
//
// Same rule, and the same reasoning, as generation metadata — see
// lib/orchestrator/__tests__/generation-metadata-isolation.test.ts. Here it
// bites harder in one specific way: the system prompt is required to be
// byte-identical across turns (three invariants in prompt-builder.ts), and a
// commit SHA plus a build timestamp is a string that changes with every build
// and, if it ever reached a per-message annotation, with nothing at all. It
// would cost context on every turn and buy the user nothing, because the
// person reading a bug report has the Diagnostics screen.
//
// This is a structural test rather than a behavioural one because the
// behaviour it wants is an absence, and an absence is best held by the import
// graph: the prompt path does not import the provenance module, and the
// provenance module does not import the prompt path. A future change that
// wires the two together has to delete a test that says why not.

import { readdirSync, readFileSync, statSync } from "fs";
import { join } from "path";
import { buildStablePrefix, annotateUserMessage } from "../../orchestrator/prompt-builder";
import { readBuildProvenance } from "../provenance";

const HERE = join(__dirname, "..", "..");

/** Every .ts/.tsx file under a directory, tests excluded. */
function sources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      if (entry === "__tests__") continue;
      out.push(...sources(path));
    } else if (/\.tsx?$/.test(entry)) {
      out.push(path);
    }
  }
  return out;
}

describe("the prompt path does not know about build provenance", () => {
  // The orchestrator is the only thing that assembles a prompt, and the LLM
  // lane is the only thing that sends one. Neither may reach the module.
  it.each(["orchestrator", "llm", "tools", "scheduling"])(
    "lib/%s imports nothing from lib/build",
    (area) => {
      const offenders = sources(join(HERE, area)).filter((file) =>
        /from\s+["'][^"']*\/build\/provenance["']/.test(readFileSync(file, "utf8")),
      );
      expect(offenders).toEqual([]);
    },
  );

  it.each(["orchestrator", "llm", "tools", "scheduling"])(
    "lib/%s never mentions buildProvenance",
    (area) => {
      const offenders = sources(join(HERE, area)).filter((file) =>
        readFileSync(file, "utf8").includes("buildProvenance"),
      );
      expect(offenders).toEqual([]);
    },
  );

  // The other direction: provenance is a leaf. It reads the embedded config
  // and nothing else, so it cannot acquire a path into the prompt by accident.
  it("lib/build imports nothing from the prompt path", () => {
    const offenders = sources(join(HERE, "build")).filter((file) =>
      /from\s+["']\.\.\/(orchestrator|llm|tools|scheduling)\//.test(
        readFileSync(file, "utf8"),
      ),
    );
    expect(offenders).toEqual([]);
  });
});

describe("no provenance value appears in a prompt", () => {
  const p = readBuildProvenance({
    version: "0.2.0",
    android: { versionCode: 3 },
    extra: {
      buildProvenance: {
        schema: 1,
        commit: "5970b432d76bd24af48eebf554b172b2a582d751",
        dirty: true,
        builtAt: "2026-09-22T11:32:07.000Z",
        builtAtMs: Date.UTC(2026, 8, 22, 11, 32, 7),
      },
    },
  });

  it("is absent from the static system prefix", () => {
    const prefix = buildStablePrefix("en", null, null);
    for (const value of [p.commit!, p.commitShort!, p.builtAt!, "buildProvenance"]) {
      expect(prefix).not.toContain(value);
    }
  });

  // The per-message annotation is the other place a string can enter the
  // prompt. It carries time context and the user's own words, nothing else.
  it("is absent from an annotated user message", () => {
    const annotated = annotateUserMessage(
      "en",
      new Date("2026-09-22T11:32:07.000Z"),
      "remind me Friday at 3",
    );
    for (const value of [p.commit!, p.commitShort!, p.builtAt!]) {
      expect(annotated).not.toContain(value);
    }
  });
});
