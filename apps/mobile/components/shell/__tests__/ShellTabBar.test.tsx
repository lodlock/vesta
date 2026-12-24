// #139: a tab label is one line that shrinks to fit, never a word broken over two lines.

import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { Text } from "react-native";
import { ShellTabBar } from "../ShellTabBar";
import { useShellStore } from "../../../lib/navigation/shell-store";

jest.mock("../../../lib/store/chat-store", () => ({
  useChatStore: (sel: (s: { language: string }) => unknown) => sel({ language: "en" }),
}));

it("draws every workspace tab label on one line that shrinks to fit", () => {
  act(() => useShellStore.setState({ layout: "workspace" }));
  let tree!: ReactTestRenderer;
  act(() => {
    tree = renderer.create(<ShellTabBar current="/" bottomInset={0} onSelect={() => {}} />);
  });
  const labels = tree.root
    .findAllByType(Text)
    .filter((n) => String(n.props.testID ?? "").startsWith("shell-tab-label-"));
  expect(labels.length).toBe(4);
  expect(labels.map((n) => n.props.children)).toContain("Workspace");
  for (const label of labels) {
    expect(label.props.numberOfLines).toBe(1);
    expect(label.props.adjustsFontSizeToFit).toBe(true);
  }
});
