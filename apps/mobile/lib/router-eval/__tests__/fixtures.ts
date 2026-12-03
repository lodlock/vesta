// Corpus fixtures, and a decision builder.
//
// The corpus here is a FIXTURE, not the corpus. The real one lives in
// `vesta-router` (`docs/router-model/README.md`, and a test asserts the app
// repository holds no `.jsonl`); these few lines exist to exercise the loader,
// the scorer and the report, and they are built in memory rather than written to
// disk so nothing can mistake them for evaluation data that moved back in.
//
// The digests are computed here with node's crypto, exactly as the device path
// computes them with the native hasher, so the freeze check is tested against
// real hashes rather than against a stub that agrees with itself.

import { createHash } from "crypto";

import type { RouterDecision, RouterBackendId, RouterCallVerdict, RouterOutcome } from "../../router/types";
import type { CorpusFile } from "../corpus";
import type { RouterEvalCorpusManifest } from "../types";

/**
 * The zone and instant every fixture case is frozen at.
 *
 * Wednesday, so "Thursday" is tomorrow and the same-weekday rule is not in play;
 * 09:00, so a bare afternoon hour has not passed yet. Both are choices the real
 * corpus has to make per case, and the fixtures make one so the loader can be
 * exercised at all.
 */
export const FIXTURE_ZONE = "Europe/Rome";
export const FIXTURE_REFERENCE = {
  referenceTime: "2026-09-16T09:00:00+02:00",
  timeZone: FIXTURE_ZONE,
};
const REFERENCE = FIXTURE_REFERENCE;

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** A minimal corpus that satisfies the loader's coverage requirements. */
export const POSITIVE_LINES = [
  JSON.stringify({
    id: "pos.timer.minutes",
    locale: "en",
    input: "Set a timer for 20 minutes.",
    reference: REFERENCE,
    expect: { kind: "tool", tool: "set_timer", parameters: { minutes: 20 } },
    tags: ["unit-normalization"],
  }),
  JSON.stringify({
    id: "pos.alarm.morning",
    locale: "en",
    input: "Set an alarm for 7:30 in the morning tomorrow.",
    reference: REFERENCE,
    expect: { kind: "tool", tool: "set_alarm", parameters: { time: "07:30" } },
    tags: [],
  }),
  // A relative date. No absolute `datetime` is knowable from these words alone -
  // the router is given the text and nothing else - so the case names the two
  // components the sentence DID fix and leaves the week it lands in unconstrained.
  JSON.stringify({
    id: "pos.reminder.weekday",
    locale: "en",
    input: "Remind me to call the dentist Thursday at 6pm.",
    reference: REFERENCE,
    expect: {
      kind: "tool",
      tool: "set_reminder",
      parameters: {
        text: "call the dentist",
        datetime: { $temporal: { weekday: "thursday", timeOfDay: "18:00" } },
      },
    },
    tags: [],
  }),
].join("\n");

export const NEGATIVE_LINES = [
  JSON.stringify({
    id: "neg.tasker",
    locale: "en",
    input: "I used Tasker years ago and it was a nightmare.",
    reference: REFERENCE,
    expect: { kind: "no-tool" },
    tags: [],
  }),
  JSON.stringify({
    id: "slot.alarm.bare",
    locale: "en",
    input: "Wake me up.",
    reference: REFERENCE,
    expect: { kind: "refuse", slot: "time" },
    tags: ["missing-slot", "historical:spike-fabricated-0700"],
  }),
  JSON.stringify({
    id: "stale.timer.followup",
    locale: "en",
    input: "Actually make it a timer instead.",
    reference: REFERENCE,
    expect: { kind: "refuse", slot: "minutes" },
    tags: ["stale-context"],
  }),
  // The grounding screen cannot catch this one: "a second" IS a lexical duration,
  // so a model that reads the ordinal as a unit is grounded and wrong. The fix is
  // a model that reads the sentence, not a phrase list in the guard.
  JSON.stringify({
    id: "slot.timer.ordinal",
    locale: "en",
    input: "Could I get a second timer going?",
    reference: REFERENCE,
    expect: { kind: "refuse", slot: "minutes" },
    tags: ["missing-slot", "guard-blind"],
  }),
].join("\n");

export function corpusFiles(): CorpusFile[] {
  return [
    { path: "eval/positive.jsonl", text: POSITIVE_LINES, sha256: sha256(POSITIVE_LINES) },
    { path: "eval/negative.jsonl", text: NEGATIVE_LINES, sha256: sha256(NEGATIVE_LINES) },
  ];
}

export function corpusManifestText(
  overrides: Partial<RouterEvalCorpusManifest> = {},
): string {
  const manifest: RouterEvalCorpusManifest = {
    corpusVersion: 2,
    revision: "abc1234",
    toolSchemaVersion: 2,
    files: [
      { path: "eval/positive.jsonl", sha256: sha256(POSITIVE_LINES), cases: 3 },
      { path: "eval/negative.jsonl", sha256: sha256(NEGATIVE_LINES), cases: 4 },
    ],
    ...overrides,
  };
  return JSON.stringify(manifest);
}

export const EVAL_HOST = {
  vestaVersion: "0.2.0",
  routerProtocolVersion: 3,
  toolSchemaVersions: [2],
};

/**
 * A complete provenance block, as a device run would carry it.
 *
 * Every field filled, because the fixture's job is to exercise the comparison
 * rules; a real run leaves `null` wherever it does not know, and `null` is a
 * value the comparison reads like any other.
 */
export const EVAL_PROVENANCE = {
  harness: { name: "vesta-router-eval", version: "0.2.0" },
  runtime: {
    engine: "needle",
    wrapper: { name: "liblodnarb_needle_jni", version: "0.1.0" },
    native: { name: "cactus-needle", version: "3.0.1" },
  },
  model: {
    version: "1.0.0",
    artifactSha256: "a".repeat(64),
    sizeBytes: 123456789,
    quantization: "int8",
  },
  inference: {
    systemPromptSha256: "b".repeat(64),
    toolSurfaceSha256: "c".repeat(64),
    decoding: { temperature: 0, topK: 1, topP: 1, seed: 7, maxTokens: 256 },
  },
  platform: {
    os: "android",
    osVersion: "16",
    arch: "arm64-v8a",
    device: "Pixel 10 Pro",
    soc: "SM8850",
    cpuThreads: 4,
    accelerator: "cpu",
  },
};

// -- decisions ---------------------------------------------------------------

interface DecisionOptions {
  backend?: RouterBackendId;
  outcome: RouterOutcome;
  tool?: string;
  parameters?: Record<string, unknown>;
  verdicts?: RouterCallVerdict[];
  code?: string | null;
  engine?: string | null;
  roundTripMs?: number;
}

/**
 * A `RouterDecision` as `decide()` would have produced it.
 *
 * Hand-built rather than routed, because the scorer's job is to read a decision
 * and the decision's job is to be produced identically for every backend - which
 * `lib/router/__tests__/decide.test.ts` already covers. Building them here keeps
 * the scoring tests about scoring.
 */
export function decision(options: DecisionOptions): RouterDecision {
  const backend = options.backend ?? "needle3";
  const call =
    options.tool !== undefined
      ? { tool: options.tool, parameters: options.parameters ?? {} }
      : null;
  const verdicts =
    options.verdicts ??
    (call
      ? [
          {
            call,
            admitted: options.outcome === "act",
            refusal: options.outcome === "act" ? null : ("ungrounded" as const),
            reason: null,
            requiredArguments: [],
            optionalArguments: [],
            strippedArguments: [],
            admittedCall: options.outcome === "act" ? call : null,
          },
        ]
      : []);

  return {
    backend,
    outcome: options.outcome,
    call: options.outcome === "act" ? call : null,
    reason: null,
    diagnostics: {
      backend,
      backendLabel: backend === "needle3" ? "Needle 3" : "FunctionGemma",
      engine: options.engine === undefined ? (backend === "needle3" ? "needle" : "functiongemma") : options.engine,
      transport: {
        engine: backend === "needle3" ? "needle" : "functiongemma",
        code: options.code === undefined ? "OK" : options.code,
        ...(options.roundTripMs !== undefined ? { roundTripMs: options.roundTripMs } : {}),
      },
      verdicts,
      withheldCalls: [],
      // These fixtures build a decision directly rather than through `decide()`, so
      // no temporal screen ran on them. Null says exactly that — it is not "the
      // screen agreed", which is `{ state: "agreed" }`.
      temporal: null,
    },
  };
}
