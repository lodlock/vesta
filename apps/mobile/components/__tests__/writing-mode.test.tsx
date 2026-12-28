import React from "react";
import { act, create } from "react-test-renderer";
import { WritingModeBar, WritingModePicker } from "../WritingModePicker";
import { addSection, NO_EDIT, type PromptEdit } from "../../lib/orchestrator/prompt-edits";
import type { WritingMode } from "../../lib/orchestrator/writing-prompt";
import { t } from "../../lib/strings";

const press = (tree: ReturnType<typeof create>, id: string) =>
  act(() => tree.root.findAll((n) => n.props.testID === id && n.props.onPress)[0].props.onPress());

it("turns on with a kind, sets the creativity, turns off, and shows the text the model gets", () => {
  const onChange = jest.fn();
  let tree!: ReturnType<typeof create>;
  const onEditPrompt = jest.fn();
  const at = (mode: WritingMode | null, prompt: PromptEdit | null = null) => (
    <WritingModePicker visible mode={mode} language="en" prompt={prompt} onEditPrompt={onEditPrompt} onChange={onChange} onClose={jest.fn()} />
  );
  act(() => { tree = create(at(null)); });
  expect(tree.root.findAllByProps({ testID: "writing-mode-off" })).toHaveLength(0);
  press(tree, "writing-kind-lyrics");
  expect(onChange).toHaveBeenLastCalledWith({ temperature: 0.8, kind: "lyrics" }, false);
  act(() => tree.update(at({ temperature: 0.8, kind: "lyrics" }, addSection(NO_EDIT, "Rhyme."))));
  const told = JSON.stringify(tree.toJSON());
  expect(told).toContain("writing together with the user");
  expect(told).toContain("Rhyme.");
  expect(told).not.toContain("never decide what the user's character");
  press(tree, "writing-temperature-1.2");
  expect(onChange).toHaveBeenLastCalledWith({ temperature: 1.2, kind: "lyrics" }, true);
  press(tree, "writing-edit-prompt");
  expect(onEditPrompt).toHaveBeenCalled();
  // A chat from before there were kinds keeps its instruction until one is picked.
  act(() => tree.update(at({ temperature: 1.2 })));
  expect(JSON.stringify(tree.toJSON())).toContain("stories, roleplay, song lyrics and music planning");
  press(tree, "writing-mode-off");
  expect(onChange).toHaveBeenLastCalledWith(null, false);
});

it("the bar is there only while the mode is on, and says that actions do not run", () => {
  let tree!: ReturnType<typeof create>;
  act(() => { tree = create(<WritingModeBar mode={null} onPress={jest.fn()} />); });
  expect(tree.toJSON()).toBeNull();
  act(() => tree.update(<WritingModeBar mode={{ temperature: 1 }} onPress={jest.fn()} />));
  expect(JSON.stringify(tree.toJSON())).toContain(t("writing.bar"));
});
