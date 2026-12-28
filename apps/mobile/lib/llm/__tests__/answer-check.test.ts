import { needsMuchThinking, thinksAloud } from "../answer-check";
import { moreThinking, promptAfterThinking, thoughtEnd } from "../thinking-budget";
import { afterThinkingAloud } from "../length-stop";
import type { GenerationMetadata } from "../generation-metadata";

it("tells thinking in an answer from a story, a poem and an explanation", () => {
  expect(thinksAloud("Gloomy days bring no relief\n\nBut wait, let's check:\n\nLine 1 is fine.\n\nWait, line 3 is too long. Let me count again. Hmm, that's 7 words.")).toBe(true);
  expect(thinksAloud("Aspetta, il verso 3 no.\nVediamo di nuovo.\nDevo contare le parole.\nAspetta, sono 7.")).toBe(true);
  expect(thinksAloud("Wait for me, my love\nWait until the morning\nThe tide will turn\nLet me go")).toBe(false);
  expect(thinksAloud("\"Wait!\" she said. \"Wait, please.\" He turned. \"Hmm,\" he said. \"Let me see.\" \"Wait, not that way.\"")).toBe(false);
  expect(thinksAloud("Wait, one more thing: add salt. Actually, sea salt is best.")).toBe(false);
});

it("knows a task with many rules by its list or its length", () => {
  expect(needsMuchThinking("Write a song.\n1. a\n2. b\n3. c\n4. d\n5. e\n6. f")).toBe(true);
  expect(needsMuchThinking("word ".repeat(300))).toBe(true);
  expect(needsMuchThinking("What is the capital of France?")).toBe(false);
});

it("cuts thoughts after a sentence or line, also when its end shows only now", () => {
  expect(thoughtEnd("One. Two is long. Three", 6)).toBe(18);
  expect(thoughtEnd("One. Two\nThree", 6)).toBe(9);
  expect(thoughtEnd("One. Two", 6)).toBeNull();
  expect(thoughtEnd("Version 3.5 of it", 5)).toBeNull();
  expect(thoughtEnd("Done. ", 5)).toBe(6);
});

it("goes on only in a template it knows", () => {
  expect(promptAfterThinking("<|im_start|>assistant\n<think>\n", "Hm. ")).toMatch(/^<\|im_start\|>assistant\n<think>\nHm\.\n\nThe limit .*\n<\/think>\n\n$/);
  expect(promptAfterThinking("<|im_start|>assistant\n", "Hm.")).toContain("assistant\n<think>\nHm.");
  expect(promptAfterThinking("<start_of_turn>model\n", "Hm.")).toBeNull();
  expect(promptAfterThinking(null, "Hm.")).toBeNull();
});

it("offers more thinking only when it was ended early and there is more", () => {
  expect([null, 512, 2048, 8192].map(moreThinking)).toEqual([null, 2048, 4096, null]);
  const meta = (end: string) => ({ outputLimit: { thought: { asked: 512, tokens: 520, end } } }) as GenerationMetadata;
  expect(afterThinkingAloud(meta("limit"))).toEqual(["final-version", "more-thinking"]);
  expect(afterThinkingAloud(meta("model"))).toEqual(["final-version"]);
});
