import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { Alert, Clipboard, Text } from "react-native";
import { ModelName } from "../ModelName";

const NAME = "Qwen3-4B-Instruct-2507 — Qualcomm Snapdragon 8 Elite Gen 5 For Galaxy (NPU, chipset override)";

describe("model card name access", () => {
  let tree: ReactTestRenderer;

  beforeEach(() => {
    jest.spyOn(Alert, "alert").mockImplementation(() => {});
    jest.spyOn(Clipboard, "setString").mockImplementation(() => {});
    act(() => { tree = renderer.create(<ModelName name={NAME} />); });
  });

  afterEach(() => {
    act(() => tree.unmount());
    jest.restoreAllMocks();
  });

  it.each(["onPress", "onLongPress"])("%s exposes the complete name with Copy", (event) => {
    const title = tree.root.findByType(Text);
    expect(title.props.numberOfLines).toBe(3);
    expect(title.props.ellipsizeMode).toBe("tail");
    expect(title.props.adjustsFontSizeToFit).toBeUndefined();
    expect(title.props.accessibilityLabel).toBe(NAME);
    act(() => title.props[event]());
    expect(Alert.alert).toHaveBeenCalledWith("Model name", NAME, expect.any(Array));
    const copy = jest.mocked(Alert.alert).mock.calls[0][2]?.find((button) => button.text === "Copy");
    expect(copy).toBeDefined();
    act(() => copy!.onPress!());
    expect(Clipboard.setString).toHaveBeenCalledWith(NAME);
  });

  it("reports a failed copy", () => {
    jest.mocked(Clipboard.setString).mockImplementation(() => { throw new Error("Clipboard unavailable"); });
    act(() => tree.root.findByType(Text).props.onPress());
    const copy = jest.mocked(Alert.alert).mock.calls[0][2]?.find((button) => button.text === "Copy");
    act(() => copy!.onPress!());
    expect(Alert.alert).toHaveBeenLastCalledWith("Could not copy model name", "Clipboard unavailable");
  });
});
