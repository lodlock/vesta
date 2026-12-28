// The composer's Stop button once a Stop has been ACCEPTED (build 1094: it was
// pressed ~7 times during a model load because the first press looked ignored).
// While `stopping`, the button stays drawn — the turn is still in flight — but
// is disabled and says so; a press then reaches nothing.

import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { TouchableOpacity } from "react-native";
import { ChatInput } from "../ChatInput";

jest.mock("../../lib/orchestrator/background-work", () => ({
  pauseBackgroundWork: jest.fn(),
}));
jest.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

function stopButton(tree: ReactTestRenderer) {
  return tree.root
    .findAllByType(TouchableOpacity)
    .find((n) => String(n.props.testID ?? "").startsWith("chat-stop"))!;
}

it("offers an active Stop while the turn runs, and a disabled 'Stopping' one once a Stop was accepted", () => {
  const onStop = jest.fn();
  let tree!: ReactTestRenderer;
  act(() => {
    tree = renderer.create(
      <ChatInput onSend={() => {}} onStop={onStop} isGenerating canStop disabled={false} />,
    );
  });
  let button = stopButton(tree);
  expect(button.props.testID).toBe("chat-stop");
  expect(button.props.disabled).toBe(false);
  act(() => button.props.onPress());
  expect(onStop).toHaveBeenCalledTimes(1);

  act(() => {
    tree.update(
      <ChatInput onSend={() => {}} onStop={onStop} isGenerating canStop stopping disabled={false} />,
    );
  });
  button = stopButton(tree);
  expect(button.props.testID).toBe("chat-stop-pending");
  expect(button.props.disabled).toBe(true);
  expect(button.props.accessibilityLabel).toBe("Stopping");
  expect(button.props.accessibilityState).toMatchObject({ disabled: true, busy: true });
});
