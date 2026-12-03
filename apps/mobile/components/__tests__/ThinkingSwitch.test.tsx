import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { Text, TouchableOpacity } from "react-native";

import { ThinkingSwitch } from "../ThinkingSwitch";
import {
  resolveThinkingCapability,
  thinkingSwitchControl,
  type ThinkingEvidenceItem,
  type ThinkingPreference,
} from "../../lib/models/thinking-capability";

/** Qwen3's hybrid shape, as the artifact's OWN template. */
const switchItem: ThinkingEvidenceItem = {
  source: "gguf-chat-template", capability: "OPTIONAL_THINKING",
  detail: "fixture", weak: false, switchNames: ["enable_thinking"],
};
/** OPTIONAL because the PUBLISHER says so, with no template read. */
const publisherItem: ThinkingEvidenceItem = {
  source: "upstream-variant", capability: "OPTIONAL_THINKING",
  detail: "fixture", weak: false, switchNames: ["enable_thinking"],
};
const alwaysItem: ThinkingEvidenceItem = {
  source: "gguf-chat-template", capability: "CONFIRMED_THINKING",
  detail: "fixture", weak: false,
};

const control = (items: ThinkingEvidenceItem[], backend = "llama_cpp") =>
  thinkingSwitchControl(resolveThinkingCapability(items, null), backend);

function render(props: Partial<Parameters<typeof ThinkingSwitch>[0]> = {}) {
  const onChange = jest.fn();
  let tree!: ReactTestRenderer;
  act(() => {
    tree = renderer.create(
      <ThinkingSwitch
        control={props.control ?? control([switchItem])}
        preference={props.preference ?? null}
        onChange={props.onChange ?? onChange}
        disabled={props.disabled}
      />,
    );
  });
  return { tree, onChange };
}

const texts = (tree: ReactTestRenderer) =>
  tree.root.findAllByType(Text).map((n) => String(n.props.children));

it("offers three choices, with the model's own default among them", () => {
  // Two buttons would have to start with one of them selected, which would
  // silently make every switchable model LODNARB's choice rather than the
  // model's.
  const { tree } = render();
  const pills = tree.root.findAllByType(TouchableOpacity);
  expect(pills.map((p) => p.props.accessibilityLabel)).toEqual([
    "Reasoning: Model default", "Reasoning: Thinking on", "Reasoning: Thinking off",
  ]);
  expect(pills.map((p) => p.props.accessibilityState.checked)).toEqual([true, false, false]);
  act(() => tree.unmount());
});

it("marks the stored choice, and reports a new one without storing it itself", () => {
  const { tree, onChange } = render({ preference: "off" });
  const pills = tree.root.findAllByType(TouchableOpacity);
  expect(pills.map((p) => p.props.accessibilityState.checked)).toEqual([false, false, true]);
  act(() => pills[1].props.onPress());
  expect(onChange).toHaveBeenCalledWith<[ThinkingPreference]>("on");
  act(() => pills[0].props.onPress());
  expect(onChange).toHaveBeenLastCalledWith(null);
  act(() => tree.unmount());
});

it("says what the value does and when it takes effect", () => {
  const { tree } = render();
  const note = texts(tree).join(" ");
  expect(note).toContain("enable_thinking");
  expect(note).toContain("next message");
  expect(note).toContain("not reloaded");
  act(() => tree.unmount());
});

it("renders NOTHING on a GenieX lane, where the control is not attested", () => {
  // The lane does forward the flag, and that is not enough: nothing in the
  // build can show what the runtime did with it, so there is no reliable
  // control to offer. The reason is still readable on the control object, and
  // the detail line under the badge is where the user is told.
  const unattested = control([switchItem], "qualcomm_npu");
  expect(unattested.exposed).toBe(false);
  expect(unattested.blocked).toBe("control-not-attested");
  expect(unattested.applied).toBe(true);
  expect(unattested.note).toContain("cannot confirm");
  const { tree } = render({ control: unattested });
  expect(tree.toJSON()).toBeNull();
  act(() => tree.unmount());
});

it("renders NOTHING when the control is not exposed", () => {
  // Each of these is a reason the value could not reach the model, and the
  // decision belongs to `thinkingSwitchControl` rather than here — a component
  // that can be handed a reason and ignore it is a fake control.
  for (const notExposed of [
    control([alwaysItem]), // thinking-only: no fake disable
    control([]), // UNKNOWN: nothing was established
    control([publisherItem]), // optional upstream, no template of our own
    control([switchItem], "some_future_backend"), // a lane that cannot apply it
  ]) {
    expect(notExposed.exposed).toBe(false);
    const { tree } = render({ control: notExposed });
    expect(tree.toJSON()).toBeNull();
    act(() => tree.unmount());
  }
});

it("still shows the choice while disabled, and refuses to change it", () => {
  const { tree, onChange } = render({ disabled: true, preference: "on" });
  const pills = tree.root.findAllByType(TouchableOpacity);
  expect(pills.every((p) => p.props.accessibilityState.disabled)).toBe(true);
  expect(pills.every((p) => p.props.disabled)).toBe(true);
  expect(onChange).not.toHaveBeenCalled();
  act(() => tree.unmount());
});
