import { ACTION_GROUPS, actionGroupsFor, actionGroupsIn } from "../prompt-actions";
import { buildStablePrefix, promptSections } from "../prompt-builder";
import { LIMITS } from "../../limits";
import { memoriesOfChat, selectMemories } from "../memory-selection";
import { splitPrompt } from "../../diagnostics/prompt-parts";
import { writingSections } from "../writing-prompt";

const memory = (id: string, content: string) => ({ id, content });

describe("the actions a chat needs", () => {
  it.each([
    ["Tell me a story about a fox", "en", []],
    ["What is recursion?", "en", []],
    ["Remind me to water the plants", "en", ["schedule"]],
    ["Svegliami alle 7", "it", ["schedule"]],
    ["Svegliami alle 7", "en", ["schedule"]],
    ["Call Mario", "en", ["people"]],
    ["How far ahead of us are the clocks in Tokyo?", "en", ["clock"]],
    ["Portami in stazione", "it", ["places"]],
    ["What does the contract say?", "en", ["documents"]],
  ] as const)("%s (%s)", (text, lang, groups) => {
    expect(actionGroupsIn(text, lang)).toEqual(expect.arrayContaining([...groups]));
    if (groups.length === 0) expect(actionGroupsIn(text, lang)).toEqual([]);
  });

  it("stay for the rest of the chat, in a fixed order", () => {
    const chat = ["Call Mario", "Set an alarm for 7", "Tell me a story"];
    const groups = actionGroupsFor(chat, "en");
    expect(groups).toEqual(actionGroupsFor([...chat, "And another one"], "en"));
    expect(groups).toEqual(ACTION_GROUPS.filter((g) => groups.includes(g)));
  });

  it("a chat without a request carries no action, and the full prompt is what it was", () => {
    for (const lang of ["en", "it"] as const) {
      const bare = buildStablePrefix(lang, null, null, []);
      expect(bare).not.toMatch(/set_alarm|"tool"/);
      const full = buildStablePrefix(lang, null, null);
      for (const tool of ["set_alarm", "get_time", "send_sms", "navigate_to", "query_document"]) expect(full).toContain(tool);
      expect(bare.length).toBeLessThan(full.length / 5);
      expect(buildStablePrefix(lang, null, null, ["people"])).not.toContain("set_alarm");
    }
  });

  it("writing mode carries none", () => {
    for (const lang of ["en", "it"] as const) {
      expect(writingSections(lang).map((s) => s.text).join("\n")).not.toMatch(/set_alarm|"tool"/);
    }
  });
});

describe("the memories a chat needs", () => {
  const ranked = [
    ...Array.from({ length: 20 }, (_, i) => memory(`m${i}`, `fact number ${i}`)),
    memory("dog", "The user has two dogs called Rex and Bo"),
  ];
  it("prefers those on the topic, and is limited", () => {
    const picked = selectMemories(ranked, "What do dogs eat?");
    expect(picked[0].id).toBe("dog");
    expect(picked).toHaveLength(LIMITS.memories.standard);
    expect(selectMemories([memory("a", "x".repeat(800)), memory("b", "y".repeat(800))], "")).toHaveLength(1);
  });
  it("stays the same for the chat, without one that was deleted", () => {
    const first = memoriesOfChat("c1", ranked, "What do dogs eat?").map((m) => m.id);
    const later = [memory("new", "The user likes dogs"), ...ranked];
    expect(memoriesOfChat("c1", later, "What do dogs eat?").map((m) => m.id).sort()).toEqual([...first].sort());
    expect(memoriesOfChat("c1", ranked.filter((m) => m.id !== "dog"), "").map((m) => m.id)).not.toContain("dog");
  });
});

it("the list for the diagnostics adds up to what the engine counted, and holds no text", () => {
  const list = splitPrompt([
    ...promptSections("en", "- likes tea", null, ["clock"]),
    { id: "history", text: "secret one" }, { id: "history", text: "secret two" }, { id: "message", text: "hello" },
  ], 700);
  expect(Math.abs(list.parts.reduce((n, p) => n + p.tokens, 0) - 700)).toBeLessThanOrEqual(list.parts.length);
  expect(list.parts.filter((p) => p.id === "history")).toHaveLength(1);
  expect(JSON.stringify(list)).not.toContain("secret");
});
