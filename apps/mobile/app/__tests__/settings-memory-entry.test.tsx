// The way into the Memory screen.
//
// A control the user cannot find is a control that does not exist, and this one
// has a specific place it must NOT be: Diagnostics. What LODNARB remembers about
// a person is that person's data, not debug output, so the entry sits with the
// other sections about their own content and routes to /memories.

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

beforeEach(() => jest.clearAllMocks());

test("Settings links to the advisory fallback profile", async () => {
  const tree = await render();
  const button = tree.root.findAllByType(TouchableOpacity).find((b) =>
    b.findAllByType(Text).some((t) => textOf(t) === "Configure Fallback Profile"));
  expect(button).toBeDefined();
  await act(async () => { button!.props.onPress(); });
  expect(mockPush).toHaveBeenCalledWith("/fallback-profile");
});

test("Settings has a Memory section that explains what it is for", async () => {
  const tree = await render();
  const labels = tree.root.findAllByType(Text).map(textOf);
  expect(labels).toContain("Memory");
  expect(
    labels.some((l) => l.includes("Review what LODNARB remembers about you")),
  ).toBe(true);
});

test("its button opens the Memory screen", async () => {
  const tree = await render();
  const button = tree.root
    .findAllByType(TouchableOpacity)
    .find((b) =>
      b.findAllByType(Text).some((t) => textOf(t) === "Review Memories"),
    );
  expect(button).toBeDefined();

  await act(async () => {
    button!.props.onPress();
  });
  expect(mockPush).toHaveBeenCalledWith("/memories");
});

test("it is not buried in Diagnostics", async () => {
  const tree = await render();
  const sections = tree.root.findAllByType(Text).map(textOf);
  // Both sections exist, and Memory comes first — it is the user's own data,
  // so it belongs with the content sections rather than the debug one.
  expect(sections.indexOf("Memory")).toBeGreaterThanOrEqual(0);
  expect(sections.indexOf("Memory")).toBeLessThan(
    sections.indexOf("Diagnostics"),
  );
});
