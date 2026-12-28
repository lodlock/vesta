// The assistant's "Keep results on screen" setting: six choices, 10 s selected on an install
// that never chose, a choice persisted through the app's config table and shown again after a
// restart, and a bad stored value shown as the default rather than as nothing selected.

import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { Text, TouchableOpacity } from "react-native";
import SettingsScreen from "../../components/settings/SettingsScreen";
jest.mock("../../lib/orchestrator/background-work", () => ({
  backgroundMemoriesOn: jest.fn(async () => true),
  setBackgroundMemories: jest.fn(async () => {}),
}));
jest.mock("../../lib/models/model-registry", () => ({ getActiveModel: jest.fn(async () => null) }));

const mockPush = jest.fn();

const configStore: Record<string, string> = {};
const KEY = "assist_result_dismiss_seconds";
jest.mock("../../lib/storage/database", () => ({
  getConfig: jest.fn(async (key: string) => configStore[key] ?? null),
  setConfig: jest.fn(async (key: string, value: string) => {
    configStore[key] = value;
  }),
}));
jest.mock("../../lib/llm/llm-engine", () => ({
  loadedBackendId: jest.fn(() => null),
}));
jest.mock("../../lib/store/model-store", () => ({
  useModelStore: (selector: (s: unknown) => unknown) =>
    selector({ reloadActive: jest.fn(async () => {}) }),
}));
jest.mock("../../lib/store/chat-store", () => ({
  useChatStore: (selector: (s: unknown) => unknown) =>
    selector({
      language: "en",
      modelLoaded: false,
      modelPath: null,
      setLanguage: jest.fn(),
      metadataVisibility: "compact",
      setMetadataVisibility: jest.fn(),
    }),
}));
jest.mock("expo-router", () => ({ useRouter: () => ({ navigate: mockPush }) }));
jest.mock("expo-document-picker", () => ({
  getDocumentAsync: jest.fn(async () => ({ canceled: true })),
}));
jest.mock("../../lib/orchestrator/knowledge-manager", () => ({
  importKnowledgeFile: jest.fn(async () => {}),
  removeKnowledgeFile: jest.fn(async () => {}),
  listKnowledgeFiles: jest.fn(async () => []),
  KnowledgeTooLargeError: class extends Error {},
}));
jest.mock("../../lib/native/assist", () => ({
  isDefaultAssistant: jest.fn(async () => false),
  openAssistantSettings: jest.fn(async () => "settings"),
}));

function textOf(node: { props: { children?: unknown } }): string {
  const collect = (children: unknown): string[] => {
    if (typeof children === "string") return [children];
    if (Array.isArray(children)) return children.flatMap(collect);
    return [];
  };
  return collect(node.props.children).join("");
}

async function render(): Promise<ReactTestRenderer> {
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = renderer.create(<SettingsScreen />);
  });
  return tree;
}

beforeEach(() => {
  jest.clearAllMocks();
  for (const k of Object.keys(configStore)) delete configStore[k];
});

const chips = (tree: ReactTestRenderer) =>
  tree.root.findAllByType(TouchableOpacity).filter((n) => /^assist-result-dismiss-\d+$/.test(n.props.testID ?? ""));
const selected = (tree: ReactTestRenderer) =>
  chips(tree).filter((c) => c.props.accessibilityState?.selected).map((c) => c.props.testID);

test("offers 5, 8, 10, 15, 30 and 60 seconds, with 10 selected when nothing was stored", async () => {
  const tree = await render();
  expect(chips(tree).map((c) => c.props.testID)).toEqual(
    [5, 8, 10, 15, 30, 60].map((s) => `assist-result-dismiss-${s}`),
  );
  expect(selected(tree)).toEqual(["assist-result-dismiss-10"]);
  expect(configStore[KEY]).toBeUndefined(); // reading the default writes nothing
});

test("a choice is persisted and is still selected after a restart", async () => {
  const tree = await render();
  const thirty = chips(tree).find((c) => c.props.testID === "assist-result-dismiss-30")!;
  await act(async () => {
    thirty.props.onPress();
  });
  expect(selected(tree)).toEqual(["assist-result-dismiss-30"]);
  expect(configStore[KEY]).toBe("30");

  act(() => tree.unmount());
  const again = await render();
  expect(selected(again)).toEqual(["assist-result-dismiss-30"]);
});

test.each(["0", "7", "abc"])("a stored %p shows the 10-second default", async (raw) => {
  configStore[KEY] = raw;
  const tree = await render();
  expect(selected(tree)).toEqual(["assist-result-dismiss-10"]);
});
