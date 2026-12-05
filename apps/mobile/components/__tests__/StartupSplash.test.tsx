// BUGS #101: the startup screen continues the native splash, so its constants must be the
// expo-splash-screen entry in app.json, and it must show the same image.
import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { Image } from "react-native";
import { SPLASH, StartupSplash } from "../StartupSplash";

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

test("renders the splash image at the splash width on the splash background", () => {
  let tree!: ReactTestRenderer;
  act(() => {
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
