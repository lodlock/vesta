// The shared keyboard-aware form, as far as Jest can see it.
//
// react-test-renderer performs no layout and has no IME, so these tests supply what the platform
// would — the keyboard's overlap through a Keyboard event, the viewport height through onLayout,
// and the focused field's position through a `measureLayout` node mock — and check the wiring:
// the frame is padded by the overlap, the focused FIELD BLOCK (label + input) is measured and
// scrolled into view, a visible one is left alone, and taps persist. Whether Android actually
// reports those numbers is the physical test's job; this cannot prove it.

import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { Dimensions, Keyboard, ScrollView, StyleSheet, TextInput, View } from "react-native";
import { FormField, FORM_REVEAL_GAP, KeyboardAwareScrollView } from "../KeyboardAwareForm";

type Listener = (e: { endCoordinates: { screenY: number; height: number } }) => void;
const listeners = new Map<string, Listener>();

let fieldLayout = { y: 900, height: 80 };
let scrollTo: jest.Mock = jest.fn();

beforeEach(() => {
  listeners.clear();
  fieldLayout = { y: 900, height: 80 };
  jest.spyOn(Keyboard, "addListener").mockImplementation(((event: string, l: Listener) => {
    listeners.set(event, l);
    return { remove: () => listeners.delete(event) };
  }) as never);
  jest.spyOn(Dimensions, "get").mockReturnValue({ width: 400, height: 800, scale: 1, fontScale: 1 });
});
afterEach(() => jest.restoreAllMocks());

function mount(): ReactTestRenderer {
  let tree!: ReactTestRenderer;
  act(() => {
    tree = renderer.create(
      <KeyboardAwareScrollView testID="form">
        <View style={{ height: 900 }} />
        <FormField label="Display name" placeholder="Living-room LM Studio" testID="name" />
      </KeyboardAwareScrollView>,
    );
  });
  // React Native's View mock is a component instance whose native methods are stubs: the field
  // block reports its position in the scroll content, as the platform's measureLayout would.
  const instanceOf = <T,>(node: unknown) => (node as { instance: T }).instance;
  const block = instanceOf<{
    measureLayout: (rel: unknown, ok: (x: number, y: number, w: number, h: number) => void) => void;
  }>(tree.root.findAllByType(View).find((v) => v.props.testID === "name-field"));
  block.measureLayout = (_rel, ok) => ok(0, fieldLayout.y, 300, fieldLayout.height);
  // React Native's ScrollView mock stubs these instance methods; give the content view an
  // identity and record the scrolls.
  const instance = instanceOf<{ getInnerViewRef: jest.Mock; scrollTo: jest.Mock }>(tree.root.findByType(ScrollView));
  instance.getInnerViewRef.mockReturnValue({});
  scrollTo = instance.scrollTo;
  scrollTo.mockClear();
  return tree;
}

const frame = (t: ReactTestRenderer) => t.root.findByProps({ testID: "form-frame" });
const scrollView = (t: ReactTestRenderer) => t.root.findByType(ScrollView);
const setViewport = (t: ReactTestRenderer, height: number) =>
  act(() => scrollView(t).props.onLayout({ nativeEvent: { layout: { height } } }));
// Jest runs as iOS (the `Will` events); the hook picks the platform's pair itself.
const keyboardEvent = (suffix: "Show" | "Hide") => [...listeners.entries()].find(([k]) => k.endsWith(suffix))![1];
const openKeyboard = (overlap: number) =>
  act(() => keyboardEvent("Show")({ endCoordinates: { screenY: 800 - overlap, height: overlap } }));
const focus = (t: ReactTestRenderer) => act(() => t.root.findByType(TextInput).props.onFocus?.({}));

it("pads the frame by the keyboard's overlap, and removes it when the keyboard hides", () => {
  const t = mount();
  expect(StyleSheet.flatten(frame(t).props.style).paddingBottom).toBe(0);
  openKeyboard(300);
  expect(StyleSheet.flatten(frame(t).props.style).paddingBottom).toBe(300);
  act(() => keyboardEvent("Hide")({ endCoordinates: { screenY: 800, height: 0 } }));
  expect(StyleSheet.flatten(frame(t).props.style).paddingBottom).toBe(0);
});

it("keeps taps for buttons while the keyboard is up", () => {
  expect(scrollView(mount()).props.keyboardShouldPersistTaps).toBe("handled");
});

it("scrolls the focused field block above the keyboard once the viewport shrinks", () => {
  const t = mount();
  setViewport(t, 800);
  focus(t);
  // Below the 800px viewport: revealed even before the keyboard, bottom-aligned.
  expect(scrollTo).toHaveBeenLastCalledWith({ y: 900 + 80 + FORM_REVEAL_GAP - 800, animated: true });
  scrollTo.mockClear();
  openKeyboard(300);
  setViewport(t, 500); // the padded frame leaves 500px of viewport
  expect(scrollTo).toHaveBeenLastCalledWith({ y: 900 + 80 + FORM_REVEAL_GAP - 500, animated: true });
});

it("does not move a field that is already visible", () => {
  fieldLayout = { y: 100, height: 80 };
  const t = mount();
  setViewport(t, 800);
  focus(t);
  openKeyboard(300);
  setViewport(t, 500);
  expect(scrollTo).not.toHaveBeenCalled();
});

it("labels the input persistently and names it by its label", () => {
  const t = mount();
  const input = t.root.findByType(TextInput);
  expect(input.props.accessibilityLabel).toBe("Display name");
  expect(input.props.placeholder).toBe("Living-room LM Studio");
});

it("shows a field's error under its input, inside the field block, and only when there is one", () => {
  let t!: ReactTestRenderer;
  act(() => {
    t = renderer.create(
      <KeyboardAwareScrollView>
        <FormField label="Provider ID" helper="Helper line" error="Provider ID is required." testID="id" />
        <FormField label="Display name" error={null} testID="name" />
      </KeyboardAwareScrollView>,
    );
  });
  const block = t.root.findAllByProps({ testID: "id-field" })[0];
  const line = block.findAll((n) => n.props.testID === "id-error" && typeof n.props.children === "string")[0];
  expect(line.props.children).toBe("Provider ID is required.");
  expect(line.props.accessibilityLiveRegion).toBe("polite");
  const input = block.findByType(TextInput);
  expect(StyleSheet.flatten(input.props.style).borderColor).toBe(StyleSheet.flatten(line.props.style).color);
  // Helper text stays.
  expect(block.findAll((n) => n.props.children === "Helper line").length).toBeGreaterThan(0);
  // No error: no error line and the normal border.
  expect(t.root.findAll((n) => n.props.testID === "name-error")).toHaveLength(0);
  act(() => t.unmount());
});
