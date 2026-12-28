// The levels, the reset, the presets, and what each engine is offered.

import {
  applied, chosenSampling, isUnusual, matchesPreset, parseControl, parsePresets, parseSampling, PRESETS,
  serializeSampling, takesControl, withPreset, WRITING_PRESETS, CHAT_CONTROLS,
} from "../chat-sampling";

const none = { user: {}, chat: {} };

it("applies the chat before the writing mode, the user's default and LODNARB's value", () => {
  const all = { user: { temperature: 0.6 }, chat: { temperature: 0.9 }, writingTemperature: 1.2 };
  expect(applied("temperature", all, "llama_cpp")).toEqual({ value: 0.9, source: "chat" });
  expect(applied("temperature", { ...all, chat: {} }, "llama_cpp")).toEqual({ value: 1.2, source: "writing" });
  expect(applied("temperature", { user: all.user, chat: {} }, "llama_cpp")).toEqual({ value: 0.6, source: "user" });
  expect(applied("temperature", none, "llama_cpp")).toEqual({ value: 0.3, source: "lodnarb" });
  expect(applied("topK", none, "llama_cpp")).toEqual({ value: null, source: "engine" });
  expect(applied("topP", none, "llama_cpp").value).toBe(0.95);
  expect(applied("topP", none, "qualcomm_npu").source).toBe("engine");
});

it("gives a turn only what the user set, mixed from both levels", () => {
  expect(chosenSampling(none)).toBeUndefined();
  expect(chosenSampling({ user: { topK: 50, topP: 0.8 }, chat: { topK: 20 } })).toEqual({ topK: 20, topP: 0.8 });
  // A user's default does not change how a writing chat writes.
  expect(chosenSampling({ user: { temperature: 0.1 }, chat: {}, writingTemperature: 0.8 })).toBeUndefined();
});

it("offers each engine what it takes", () => {
  const missing = (lane: Parameters<typeof takesControl>[0]) => CHAT_CONTROLS.filter((c) => !takesControl(lane, c));
  expect(missing("llama_cpp")).toEqual([]);
  expect(missing("bigmoe")).toEqual([]);
  expect(missing("geniex_llama_cpp")).toEqual(["penaltyLastN"]);
  expect(missing("qualcomm_npu")).toEqual(["minP", "penaltyLastN"]);
});

it("reads typed values, warns about extreme ones and refuses impossible ones", () => {
  expect(parseControl("temperature", " 0,8 ")).toBe(0.8);
  expect(isUnusual("temperature", 2)).toBe(true);
  expect(parseControl("temperature", "2")).toBe(2);
  for (const bad of ["", "0", "-1", "101", "1e3", "x"]) expect(parseControl("temperature", bad)).toBeNull();
  expect(parseControl("topK", "1.5")).toBeNull();
});

it("survives anything in storage", () => {
  expect(parseSampling('{"temperature":0.5,"topP":7,"topK":"3","other":1}')).toEqual({ temperature: 0.5 });
  expect(parseSampling("{broken")).toEqual({});
  expect(serializeSampling({})).toBeNull();
  expect(parsePresets('[{"name":"A","values":{"topK":5}},{"name":""},3,null]')).toEqual([{ name: "A", values: { topK: 5 } }]);
});

it("a preset replaces the style and leaves seed and length", () => {
  const next = withPreset({ minP: 0.1, seed: 4, maxTokens: 900 }, PRESETS.creative);
  expect(next).toEqual({ temperature: 1, topP: 0.95, seed: 4, maxTokens: 900 });
  expect(matchesPreset(next, PRESETS.creative)).toBe(true);
  expect(matchesPreset(next, PRESETS.precise)).toBe(false);
  expect(WRITING_PRESETS.map((p) => p.temperature)).toEqual([0.5, 0.8, 1, 1.2]);
});
