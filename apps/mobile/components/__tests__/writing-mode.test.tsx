import React from "react";
import { act, create } from "react-test-renderer";
import { WritingModeBar, WritingModePicker } from "../WritingModePicker";
import { t } from "../../lib/strings";

const press = (tree: ReturnType<typeof create>, id: string) =>
  act(() => tree.root.findAll((n) => n.props.testID === id && n.props.onPress)[0].props.onPress());

it("turns on with a value, turns off, and shows the text the model gets", () => {
  const onChange = jest.fn();
  let tree!: ReturnType<typeof create>;
  const at = (mode: { temperature: number } | null) => (
    <WritingModePicker visible mode={mode} language="en" onChange={onChange} onClose={jest.fn()} />
  );
  act(() => { tree = create(at(null)); });
  expect(JSON.stringify(tree.toJSON())).toContain("writing together with the user");
  expect(tree.root.findAllByProps({ testID: "writing-mode-off" })).toHaveLength(0);
  press(tree, "writing-temperature-1.2");
  expect(onChange).toHaveBeenLastCalledWith({ temperature: 1.2 });
  act(() => tree.update(at({ temperature: 1.2 })));
  press(tree, "writing-mode-off");
  expect(onChange).toHaveBeenLastCalledWith(null);
});

it("the bar is there only while the mode is on, and says that actions do not run", () => {
  let tree!: ReturnType<typeof create>;
  act(() => { tree = create(<WritingModeBar mode={null} onPress={jest.fn()} />); });
  expect(tree.toJSON()).toBeNull();
  act(() => tree.update(<WritingModeBar mode={{ temperature: 1 }} onPress={jest.fn()} />));
  expect(JSON.stringify(tree.toJSON())).toContain(t("writing.bar"));
});
