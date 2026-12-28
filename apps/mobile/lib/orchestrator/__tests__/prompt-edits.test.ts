// The user's own version of the instructions: which sections, in which order, restore, and what
// happens when an update of the app changes a default.

import { ACTION_GROUPS } from "../prompt-actions";
import { buildStablePrefix, promptSections } from "../prompt-builder";
import {
  addSection, defaultSections, defaultText, joinSections, keepText, NO_EDIT, parsePromptEdits, parsePromptPresets, PROMPT_KINDS,
  restore, sameEdit, serializePromptEdits, setText, shownSections, switchSection, withEdit, type PromptEdit,
} from "../prompt-edits";

const sentText = (edit: PromptEdit | null, actions = ACTION_GROUPS as readonly (typeof ACTION_GROUPS)[number][]) =>
  joinSections("assistant", withEdit(promptSections("en", "- likes tea", "notes", actions), edit, "en"));

it("without an edit the prompt is byte for byte the default", () => {
  for (const actions of [[], ACTION_GROUPS]) {
    expect(sentText(null, actions)).toBe(buildStablePrefix("en", "- likes tea", "notes", actions));
    expect(sentText(NO_EDIT, actions)).toBe(buildStablePrefix("en", "- likes tea", "notes", actions));
  }
});

it("the editor shows what is sent, for every kind, with and without actions", () => {
  const edit = switchSection(addSection(setText(NO_EDIT, "assistant", "en", "identity", "You are Max."), "Be brief."), "knowledge", false);
  for (const actions of [[], ["clock"], ACTION_GROUPS] as const) {
    const shown = shownSections("assistant", "en", edit, { actions, memories: "- likes tea", knowledge: "notes" });
    expect(joinSections("assistant", shown.filter((s) => s.used && !s.off))).toBe(sentText(edit, actions));
    expect(new Set(shown.map((s) => s.id)).size).toBe(shown.length);
    expect(shown.map((s) => s.id)).toEqual(expect.arrayContaining(["noActions", "format", "rules", "tools", "closing"]));
  }
  for (const kind of PROMPT_KINDS) {
    const shown = shownSections(kind, "en", NO_EDIT, { actions: [], memories: null, knowledge: null });
    expect(shown.map((s) => s.id).sort()).toEqual(defaultSections(kind, "en").map((s) => s.id).sort());
  }
});

it("own sections stand before the memories, in the order in which they were added", () => {
  const text = sentText(addSection(addSection(NO_EDIT, "First."), "Second."));
  expect(text.indexOf("First.")).toBeGreaterThan(text.indexOf("Available tools"));
  expect(text.indexOf("Second.")).toBeGreaterThan(text.indexOf("First."));
  expect(text.indexOf("likes tea")).toBeGreaterThan(text.indexOf("Second."));
});

it("restores one section, and typing the default again is a restore", () => {
  const two = switchSection(setText(setText(NO_EDIT, "story", "en", "craft", "A."), "story", "en", "continuity", "B."), "craft", false);
  expect(restore(two, "en", "craft")).toEqual(setText(NO_EDIT, "story", "en", "continuity", "B."));
  expect(setText(two, "story", "en", "continuity", defaultText("story", "en", "continuity")!).texts).not.toHaveProperty("en:continuity");
  expect(sameEdit(restore(restore(two, "en", "craft"), "en", "continuity"), NO_EDIT)).toBe(true);
  expect(restore(addSection(NO_EDIT, "Mine."), "en", "own:1")).toEqual(NO_EDIT);
});

it("a wording belongs to its language", () => {
  const edit = setText(NO_EDIT, "assistant", "en", "identity", "You are Max.");
  expect(withEdit(promptSections("it", null, null, []), edit, "it")[0].text).toBe(promptSections("it", null, null, [])[0].text);
});

it("after an update the user's wording stays, the new default is shown, and they choose", () => {
  const edit = setText(NO_EDIT, "story", "en", "craft", "Mine.");
  const before: PromptEdit = { ...edit, texts: { "en:craft": { text: "Mine.", was: "The default of an older version." } } };
  const craft = (e: PromptEdit) =>
    shownSections("story", "en", e, { actions: [], memories: null, knowledge: null }).find((s) => s.id === "craft")!;
  expect(craft(edit).newDefault).toBeNull();
  expect(craft(before)).toMatchObject({ text: "Mine.", newDefault: defaultText("story", "en", "craft") });
  expect(craft(keepText(before, "story", "en", "craft"))).toMatchObject({ text: "Mine.", newDefault: null });
  expect(craft(restore(before, "en", "craft"))).toMatchObject({ text: defaultText("story", "en", "craft"), state: "default" });
});

it("stores and reads edits and presets, and does not take broken text for an empty one", () => {
  const edits = { story: addSection(NO_EDIT, "Mine."), assistant: NO_EDIT };
  expect(parsePromptEdits(serializePromptEdits(edits))).toEqual(edits);
  expect(serializePromptEdits({})).toBeNull();
  expect(parsePromptEdits(null)).toEqual({});
  expect(parsePromptEdits('{"story":{"texts":{"en:craft":5},"off":[1],"own":"x"},"opera":{}}')).toEqual({ story: NO_EDIT });
  expect(() => parsePromptEdits("{broken")).toThrow();
  expect(parsePromptPresets('[{"name":"Noir","kind":"story","edit":{}},{"name":"x","kind":"opera"}]'))
    .toEqual([{ name: "Noir", kind: "story", edit: NO_EDIT }]);
});
