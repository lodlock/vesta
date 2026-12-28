import { cleanSampling, chosenSampling, withPreset } from "../chat-sampling";
import { lengthStop } from "../length-stop";
import { makerSampling } from "../maker-sampling";
import { isThinkingChoice, parseThinkingLimit, planThinking, thinkingRequest } from "../thinking-budget";
import type { GenerationMetadata } from "../generation-metadata";

describe("the room for thinking", () => {
  it.each([
    [{ answer: 2048, room: 14_000, limit: 2048, reasons: true }, { maxTokens: 4096, thinking: 2048 }],
    // Near the end of the context both get half.
    [{ answer: 2048, room: 1000, limit: 2048, reasons: true }, { maxTokens: 1000, thinking: 500 }],
    // Not yet seen thinking: the limit of the user holds for both together.
    [{ answer: 2048, room: 14_000, limit: 2048, reasons: false }, { maxTokens: 2048, thinking: 1024 }],
  ])("%j", (input, plan) => { expect(planThinking(input)).toEqual(plan); });

  it("always leaves the answer a share", () => {
    for (const room of [2, 64, 333, 2048, 5000, 30_000]) {
      for (const limit of [1, 64, 2048, 131_072]) {
        for (const reasons of [true, false]) {
          const { maxTokens, thinking } = planThinking({ answer: 2048, room, limit, reasons });
          expect(maxTokens).toBeLessThanOrEqual(room);
          expect(maxTokens - thinking).toBeGreaterThanOrEqual(Math.min(1024, Math.floor(room / 2)));
        }
      }
    }
  });
});

describe("the choice", () => {
  it("off, on, a limit, or none with the default limit", () => {
    expect(thinkingRequest("off")).toEqual({ enable: false, limit: null });
    expect(thinkingRequest("on")).toEqual({ enable: true, limit: null });
    expect(thinkingRequest(512)).toEqual({ enable: true, limit: 512 });
    expect(thinkingRequest(undefined)).toEqual({ limit: 2048 });
    for (const bad of ["yes", 0, 1.5, null, {}]) expect(isThinkingChoice(bad)).toBe(false);
    expect(["3", "12,000", "12.000", "0", "", "a lot", "-5"].map(parseThinkingLimit)).toEqual([3, 12_000, 12_000, null, null, null, null]);
  });
  it("is stored with the sampling, the chat's before the one for all, and survives a preset", () => {
    expect(cleanSampling({ thinking: "off", temperature: 0.5 })).toEqual({ thinking: "off", temperature: 0.5 });
    expect(cleanSampling({ thinking: "maybe" })).toEqual({});
    expect(chosenSampling({ user: { thinking: "on" }, chat: { thinking: 512 } })).toEqual({ thinking: 512 });
    expect(withPreset({ thinking: "off", topK: 5 }, { temperature: 1 })).toEqual({ thinking: "off", temperature: 1 });
  });
});

it("the maker's sampling differs for thinking, and is known only for its own architecture", () => {
  expect(makerSampling("qwen35moe", true)).toEqual({ temperature: 1, topP: 0.95, topK: 20, penaltyRepeat: 1 });
  expect(makerSampling("qwen35moe", false)).toEqual({ temperature: 0.7, topP: 0.8, topK: 20, penaltyRepeat: 1 });
  expect(makerSampling("llama", true)).toBeNull();
});

describe("why an answer was cut off", () => {
  const meta = (limit: object, generatedTokens: number) =>
    ({ stopReason: "length", generatedTokens, outputLimit: { requested: 2048, effective: 2048, ...limit } }) as GenerationMetadata;
  it("only thinking", () => {
    expect(lengthStop(meta({}, 2048), "en", false)).toMatchObject({ cause: "thinking", actions: ["without-thinking"] });
    expect(lengthStop(meta({ effective: 900, clampedBy: "remaining_context" }, 900), "en", false))
      .toMatchObject({ actions: ["without-thinking", "larger-context"] });
  });
  it("the context is full", () => {
    const stop = lengthStop(meta({ effective: 900, clampedBy: "remaining_context", contextCapacity: 4096 }, 900), "en", true);
    expect(stop).toMatchObject({ cause: "context", actions: ["continue", "larger-context"] });
    expect(stop!.notice).toContain("4096");
  });
  it("the answer limit, an unknown limit, and an answer that ended by itself", () => {
    expect(lengthStop(meta({}, 2048), "it", true)).toMatchObject({ cause: "answer-limit", actions: ["continue"] });
    expect(lengthStop(meta({}, 100), "en", true)).toMatchObject({ cause: "unknown" });
    expect(lengthStop({ ...meta({}, 2048), stopReason: "stop" } as GenerationMetadata, "en", true)).toBeNull();
  });
});
