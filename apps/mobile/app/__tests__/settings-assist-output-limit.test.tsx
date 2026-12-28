// The assistant's "Answer length limit": presets for convenience, a custom value above them,
// and the advisory confirmation, which is a suggestion and never a ceiling.

import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { Alert, Text, TextInput, TouchableOpacity } from "react-native";
import SettingsScreen from "../../components/settings/SettingsScreen";
jest.mock("../../lib/orchestrator/background-work", () => ({
  backgroundMemoriesOn: jest.fn(async () => true),
  setBackgroundMemories: jest.fn(async () => {}),
}));
jest.mock("../../lib/models/model-registry", () => ({ getActiveModel: jest.fn(async () => null) }));

const mockPush = jest.fn();

const configStore: Record<string, string> = {};
const KEY = "assist_max_output_tokens";
let mockDecodeTps: number | undefined;
jest.mock("../../lib/llm/run-record", () => ({
  getLastRun: jest.fn(() => (mockDecodeTps === undefined ? undefined : { decodeTokensPerSecond: mockDecodeTps })),
}));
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
  mockDecodeTps = undefined;
  for (const k of Object.keys(configStore)) delete configStore[k];
});

const byId = (tree: ReactTestRenderer, id: string) => tree.root.find((n) => n.props.testID === id && typeof n.type !== "string");
const input = (tree: ReactTestRenderer) => tree.root.findAllByType(TextInput).find((n) => n.props.testID === "assist-output-limit-custom-input")!;
const presetSelected = (tree: ReactTestRenderer) =>
  tree.root.findAllByType(TouchableOpacity)
    .filter((n) => /^assist-output-limit-\d+$/.test(n.props.testID ?? "") && n.props.accessibilityState?.selected)
    .map((n) => n.props.testID);

async function typeCustom(tree: ReactTestRenderer, text: string) {
  await act(async () => { input(tree).props.onChangeText(text); });
  await act(async () => { byId(tree, "assist-output-limit-custom-set").props.onPress(); });
}

test("presets stop at 2048, but a custom value above it is accepted, stored and shown after a restart", async () => {
  const tree = await render();
  expect(presetSelected(tree)).toEqual(["assist-output-limit-320"]);
  await typeCustom(tree, "4096");
  expect(configStore[KEY]).toBe("4096");
  expect(presetSelected(tree)).toEqual([]);
  expect(textOf(byId(tree, "assist-output-limit-custom-current").findByType(Text))).toBe("Custom: 4096");

  act(() => tree.unmount());
  const again = await render();
  expect(textOf(byId(again, "assist-output-limit-custom-current").findByType(Text))).toBe("Custom: 4096");
});

test.each(["abc", "15", "4096.5", "9999999"])("an invalid custom value %p is refused with a message and stores nothing", async (raw) => {
  const tree = await render();
  await typeCustom(tree, raw);
  expect(configStore[KEY]).toBeUndefined();
  expect(textOf(byId(tree, "assist-output-limit-custom-error"))).toMatch(/whole number from 16 to 1048576/);
});

test("above the measured suggestion, a custom value asks once and is saved only on 'Use anyway'", async () => {
  mockDecodeTps = 20; // 600 tokens in 30 s: suggestion 512
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  const tree = await render();
  await typeCustom(tree, "6000");
  expect(configStore[KEY]).toBeUndefined();
  expect(alert).toHaveBeenCalledTimes(1);
  const buttons = alert.mock.calls[0][2] as { text: string; onPress?: () => void }[];
  expect(buttons.map((b) => b.text)).toEqual(["Cancel", "Use anyway"]);
  await act(async () => { buttons[1].onPress!(); });
  expect(configStore[KEY]).toBe("6000");
  alert.mockRestore();
});
