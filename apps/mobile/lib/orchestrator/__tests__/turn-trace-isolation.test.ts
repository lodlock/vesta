// The turn trace is app-side state. It must never reach the model.
//
// Same rule and same reasoning as build provenance and generation metadata —
// see lib/build/__tests__/prompt-isolation.test.ts. Here the stakes are
// specific: the trace holds the RAW text of previous passes, including a
// background extraction pass's JSON. Feeding any of that back into a prompt
// would recreate, in the prompt, exactly the contamination the session fix
// removed from the KV.
//
// It is also a per-turn-changing string, and the system prompt is required to
// be byte-identical across turns (the three invariants in prompt-builder.ts),
// so a trace value in the prefix would re-prefill the whole conversation every
// message.
//
// Structural rather than behavioural, because the property wanted is an
// absence, and an absence is best held by the import graph and by the prompt
// builder's own output.

import { readdirSync, readFileSync, statSync } from "fs";
import { join } from "path";
import { buildStablePrefix, annotateUserMessage } from "../prompt-builder";
import {
  beginTurn,
  finishTurn,
  noteTurnParse,
  noteTurnPass,
  turnTraces,
  __resetTurnTracesForTests,
} from "../turn-trace";

const LIB = join(__dirname, "..", "..");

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

beforeEach(() => {
  __resetTurnTracesForTests();
});

describe("nothing that builds a prompt knows about the trace", () => {
  it.each([
    "prompt-builder.ts",
    "response-parser.ts",
    "memory-manager.ts",
    "knowledge-manager.ts",
  ])("%s imports nothing from turn-trace", (file) => {
    const path = join(LIB, "orchestrator", file);
    const text = readFileSync(path, "utf8");
    expect(text).not.toMatch(/from\s+["'][^"']*turn-trace["']/);
    expect(text).not.toMatch(/require\(\s*["'][^"']*turn-trace["']/);
  });

  it.each(["tools", "scheduling", "guards", "router"])(
    "lib/%s imports nothing from the trace",
    (area) => {
      for (const file of sources(join(LIB, area))) {
        const text = readFileSync(file, "utf8");
        expect(text).not.toMatch(/turn-trace/);
      }
    },
  );

  it("is read only by the orchestrator that writes it and the diagnostics that print it", () => {
    // One writer, one reader. A third importer is how a trace value finds its
    // way into something that renders a prompt.
    const importers = new Set<string>();
    for (const area of readdirSync(LIB)) {
      const dir = join(LIB, area);
      if (!statSync(dir).isDirectory()) continue;
      for (const file of sources(dir)) {
        if (file.endsWith(join("orchestrator", "turn-trace.ts"))) continue;
        if (/from\s+["'][^"']*turn-trace["']/.test(readFileSync(file, "utf8"))) {
          importers.add(area);
        }
      }
    }
    expect([...importers].sort()).toEqual(["diagnostics", "orchestrator"]);
  });
});

describe("the prompt does not contain the trace, even when the trace is full", () => {
  it("keeps raw pass text out of the stable prefix and the message annotation", () => {
    beginTurn({ surface: "chat",
      conversationId: "c1",
      userMessageId: "m1",
      userText: "This is a follow-up message",
    });
    noteTurnPass("chat", {
      kind: "primary",
      // The exact shape the device produced: the extraction prompt's output.
      raw: '[{"turn": 2, "category": "routine", "content": "Fallback failure injection is now disarmed."}]',
    });
    noteTurnParse("chat", null);
    finishTurn("chat", { kind: "text", content: "an answer" });

    const trace = turnTraces()[0];
    const prefix = buildStablePrefix("en");
    const annotated = annotateUserMessage("en", new Date(0), "This is a follow-up message");

    for (const haystack of [prefix, annotated]) {
      expect(haystack).not.toContain(trace.turnId);
      expect(haystack).not.toContain(trace.passes[0].rawFingerprint);
      expect(haystack).not.toContain("category");
      expect(haystack).not.toContain("Fallback failure injection");
    }
  });
});
