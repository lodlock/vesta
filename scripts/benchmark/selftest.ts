#!/usr/bin/env npx tsx
// Self-checks for the benchmark prompt builder. Run: npx tsx selftest.ts
// Not wired into CI (CI covers apps/mobile only) — run manually after editing
// system-prompt.ts or apps/mobile/lib/orchestrator/prompt-builder.ts, before a
// benchmark run. Guards the things jest cannot see from apps/mobile: the
// benchmark copy's date math and its side of the SYNC CONTRACT.

import { strict as assert } from "node:assert";
import {
  buildSystemPrompt,
  buildTurnContext,
  annotateUserMessage,
  needsTimeContext,
  getTomorrow,
} from "./system-prompt.js";

// 1) LOCAL date math near midnight. The old implementation rendered via
// toISOString() (UTC), which was off by a day near midnight in non-UTC zones.
// With local components the result is host-timezone independent.
assert.equal(getTomorrow("2026-03-08T00:30"), "2026-03-09");
assert.equal(getTomorrow("2026-03-08T23:30"), "2026-03-09");
assert.equal(getTomorrow("2026-12-31T23:59"), "2027-01-01");

// 2) SYNC CONTRACT markers shared with the production prompt builder
// (apps/mobile/lib/orchestrator/__tests__/prompt-builder.test.ts asserts the
// same wording on the mobile side).
const it = buildSystemPrompt("it");
const en = buildSystemPrompt("en");
const MARKERS: Array<[string, string]> = [
  [it, "[Contesto temporale: ...]"],
  [it, "SOLO ALCUNI messaggi"],
  [it, "rispondi al messaggio e basta"],
  [it, '"Stanotte" significa'],
  [it, 'formato ISO 8601 "YYYY-MM-DDTHH:MM:SS"'],
  [en, "[Time context: ...]"],
  [en, "ONLY SOME user messages"],
  [en, "just answer the message"],
  [en, '"Late tonight" means'],
  [en, 'ISO 8601 format "YYYY-MM-DDTHH:MM:SS"'],
];
for (const [prompt, marker] of MARKERS) {
  assert.ok(prompt.includes(marker), `missing marker: ${marker}`);
}

// V4 told the model that every user message opens with a time context, and
// sent it to "the MOST RECENT" one for dates. Both are false now, and both
// were part of why small models treated the annotation as subject matter.
for (const prompt of [it, en]) {
  assert.ok(!prompt.includes("MOST RECENT"), "stale V4 rule: MOST RECENT");
  assert.ok(!prompt.includes("PIÙ RECENTE"), "stale V4 rule: PIU RECENTE");
  assert.ok(
    !prompt.includes("- User messages start with a [Time context:") &&
      !prompt.includes(
        "- I messaggi dell'utente iniziano con una riga [Contesto temporale:",
      ),
    "stale V4 rule: the annotation is not on every message any more",
  );
}

// 3) The system prompt must be fully STATIC: no concrete calendar date
// anywhere — neither live (would re-prefill history every clock tick on
// device) nor a stale hardcoded example.
assert.ok(!/\d{4}-\d{2}-\d{2}/.test(it), "date leaked into IT system prompt");
assert.ok(!/\d{4}-\d{2}-\d{2}/.test(en), "date leaked into EN system prompt");

// 4) The time context carries datetime, weekday, today and tomorrow, and no
// time zone (turning "Friday" into a date needs none; get_time owns zones).
const PARAMS = { lang: "it" as const, datetime: "2026-03-08T14:30" };
const ctx = buildTurnContext(PARAMS);
assert.ok(ctx.startsWith("[Contesto temporale: domenica 2026-03-08T14:30."));
assert.ok(ctx.includes("Oggi: 2026-03-08"));
assert.ok(ctx.includes("Domani: 2026-03-09"));
assert.ok(!ctx.includes("/"), "time zone leaked into the turn context");
const ctxEn = buildTurnContext({ ...PARAMS, lang: "en" });
assert.ok(ctxEn.startsWith("[Time context: Sunday 2026-03-08T14:30."));

// 5) THE TIME-CONTEXT GATE. A message that says something temporal gets the context on
// its first line; an ordinary one reaches the model as the user's own words.
// 30 of the 100 dataset prompts are general_chat, so this is a third of the
// benchmark's surface, and the on-device failures it fixes were all there.
assert.equal(
  annotateUserMessage(PARAMS, "svegliami alle 7"),
  `${ctx}\nsvegliami alle 7`,
);
assert.equal(annotateUserMessage(PARAMS, "raccontami una barzelletta"), "raccontami una barzelletta");
assert.equal(
  annotateUserMessage({ ...PARAMS, lang: "en" }, "This is a new message."),
  "This is a new message.",
);
assert.ok(needsTimeContext("remind me tomorrow at 3", "en"));
assert.ok(needsTimeContext("che appuntamenti ho venerdì", "it"));
assert.ok(!needsTimeContext("write me a haiku about the sea", "en"));

console.log("selftest OK");
