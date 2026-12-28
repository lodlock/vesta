// #138: the chat header title is one ellipsized line; a tap opens the whole title, Back closes it.

import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { Modal, Text } from "react-native";
import { ChatTitle, CHAT_TITLE_HEADER_OPTIONS } from "../ChatTitle";

const LONG = "We are going to fall back to the CPU model when the NPU bundle cannot load";

function byTestId(tree: ReactTestRenderer, id: string) {
  return tree.root.findAll((n) => n.props.testID === id && typeof n.type !== "string")[0];
}

it("draws one ellipsized line labelled with the whole title", () => {
  let tree!: ReactTestRenderer;
  act(() => {
    tree = renderer.create(<ChatTitle title={LONG} />);
  });
  const button = byTestId(tree, "chat-title");
  expect(button.props.accessibilityLabel).toBe(LONG);
  expect(button.props.accessibilityRole).toBe("button");
  const line = button.findAllByType(Text)[0];
  expect(line.props.numberOfLines).toBe(1);
  expect(line.props.ellipsizeMode).toBe("tail");
  expect(tree.root.findByType(Modal).props.visible).toBe(false);
});

it("opens the full title on tap and closes it with Back or Close", () => {
  let tree!: ReactTestRenderer;
  act(() => {
    tree = renderer.create(<ChatTitle title={LONG} />);
  });
  act(() => byTestId(tree, "chat-title").props.onPress());
  const modal = tree.root.findByType(Modal);
  expect(modal.props.visible).toBe(true);
  expect(byTestId(tree, "chat-title-full").props.children).toBe(LONG);

  act(() => modal.props.onRequestClose()); // Android Back
  expect(tree.root.findByType(Modal).props.visible).toBe(false);

  act(() => byTestId(tree, "chat-title").props.onPress());
  act(() => byTestId(tree, "chat-title-close").props.onPress());
  expect(tree.root.findByType(Modal).props.visible).toBe(false);
});

it("lets the header buttons keep their width and the title shrink", () => {
  expect(CHAT_TITLE_HEADER_OPTIONS.headerRightContainerStyle).toMatchObject({ flexGrow: 0, flexShrink: 0 });
  expect(CHAT_TITLE_HEADER_OPTIONS.headerTitleContainerStyle).toMatchObject({ flexShrink: 1 });
});
