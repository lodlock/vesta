// BUGS #101: the startup screen continues the native splash, so its constants must be the
// expo-splash-screen entry in app.json, and it must show the same image.
import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { Image, Text } from "react-native";
import { SPLASH, StartupSplash } from "../StartupSplash";
import { BACKRONYMS, BACKRONYM_BAG_KEY, BACKRONYM_LAST_KEY } from "../../lib/backronyms";

// The persisted shuffle bag lives in SQLite config; an in-memory stand-in here.
const mockConfig: Record<string, string> = {};
jest.mock("../../lib/storage/database", () => ({
  getConfig: jest.fn(async (key: string) => mockConfig[key] ?? null),
  setConfig: jest.fn(async (key: string, value: string) => {
    mockConfig[key] = value;
  }),
}));

const appJson = require("../../app.json");

test("matches the expo-splash-screen configuration in app.json", () => {
  const entry = (appJson.expo.plugins as unknown[]).find(
    (p): p is [string, Record<string, unknown>] => Array.isArray(p) && p[0] === "expo-splash-screen",
  );
  expect(entry).toBeDefined();
  expect(entry![1].image).toBe(SPLASH.image);
  expect(entry![1].imageWidth).toBe(SPLASH.imageWidth);
  expect(entry![1].backgroundColor).toBe(SPLASH.backgroundColor);
});

test("renders the splash image at the splash width on the splash background", async () => {
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = renderer.create(<StartupSplash />);
  });
  const image = tree.root.findByType(Image);
  expect(image.props.source).toBe(require("../../assets/brand/lodnarb-splash-icon.png"));
  const style = Array.isArray(image.props.style) ? Object.assign({}, ...image.props.style) : image.props.style;
  expect(style.width).toBe(SPLASH.imageWidth);
  const root = tree.root.findByProps({ testID: "startup-splash" });
  const rootStyle = Array.isArray(root.props.style) ? Object.assign({}, ...root.props.style) : root.props.style;
  expect(rootStyle.backgroundColor).toBe(SPLASH.backgroundColor);
});

test("shows the next line from the shared backronym bag, and takes it out of the bag", async () => {
  const bag = [BACKRONYMS[3], BACKRONYMS[7], BACKRONYMS[9]];
  mockConfig[BACKRONYM_BAG_KEY] = JSON.stringify(bag);
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = renderer.create(<StartupSplash />);
  });
  const line = tree.root.findByProps({ testID: "startup-backronym" });
  expect(line.findByType(Text).props.children ?? line.props.children).toBe(BACKRONYMS[3]);
  // The empty chat draws next from the same bag, so it shows a different line.
  expect(JSON.parse(mockConfig[BACKRONYM_BAG_KEY])).toEqual([BACKRONYMS[7], BACKRONYMS[9]]);
  expect(mockConfig[BACKRONYM_LAST_KEY]).toBe(BACKRONYMS[3]);
});

test("before the draw resolves there is no line and nothing waits for one", () => {
  let tree!: ReactTestRenderer;
  act(() => {
    tree = renderer.create(<StartupSplash />);
  });
  expect(tree.root.findAllByProps({ testID: "startup-backronym" })).toHaveLength(0);
  expect(tree.root.findAllByType(Image)).toHaveLength(1);
  // Init finished first: the screen goes away and the late draw sets nothing.
  act(() => tree.unmount());
});
