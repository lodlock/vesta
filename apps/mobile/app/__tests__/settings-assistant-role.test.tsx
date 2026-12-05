// "Set LODNARB as assistant" (docs/BUGS.md #100): the chooser returns no result, so the
// outcome is the role re-checked on return. Nothing here sets the role.

import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { AppState, Text, TouchableOpacity } from "react-native";
import SettingsScreen from "../settings";
import { isDefaultAssistant, requestAssistantRole } from "../../lib/native/assist";
import { assistantRequestNote, assistantReturnNote } from "../../lib/assist/role-flow";
jest.mock("../../lib/models/model-registry", () => ({ getActiveModel: jest.fn(async () => null) }));

const mockPush = jest.fn();

const configStore: Record<string, string> = {};
const mockDecodeTps: number | undefined = undefined;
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
jest.mock("expo-router", () => ({ useRouter: () => ({ push: mockPush }) }));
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
  requestAssistantRole: jest.fn(async () => "settings"),
}));

function textOf(node: { props: { children?: unknown } }): string {
  const collect = (children: unknown): string[] => {
    if (typeof children === "string") return [children];
    if (Array.isArray(children)) return children.flatMap(collect);
    return [];
  };
  return collect(node.props.children).join("");
}


let appStateListener: ((s: string) => void) | null = null;
beforeEach(() => {
  jest.clearAllMocks();
  appStateListener = null;
  jest.spyOn(AppState, "addEventListener").mockImplementation(((_: string, fn: (s: string) => void) => {
    appStateListener = fn;
    return { remove: jest.fn() };
  }) as never);
});

async function render(): Promise<ReactTestRenderer> {
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = renderer.create(<SettingsScreen />);
  });
  return tree;
}

const allText = (tree: ReactTestRenderer) => tree.root.findAllByType(Text).map(textOf).join("\n");
const button = (tree: ReactTestRenderer, label: RegExp) =>
  tree.root.findAllByType(TouchableOpacity).find((n) => label.test(n.findAllByType(Text).map(textOf).join("")))!;

async function press(tree: ReactTestRenderer) {
  await act(async () => { button(tree, /as assistant|Assistant settings/).props.onPress(); });
}
async function returnToApp() {
  await act(async () => { appStateListener?.("active"); });
}

test("not held: opens the chooser and says what to do", async () => {
  const tree = await render();
  await press(tree);
  expect(requestAssistantRole).toHaveBeenCalledTimes(1);
  expect(allText(tree)).toContain(assistantRequestNote("settings"));
});

test("selected in the chooser: on return it says so and the button changes", async () => {
  const tree = await render();
  await press(tree);
  (isDefaultAssistant as jest.Mock).mockResolvedValueOnce(true);
  await returnToApp();
  expect(allText(tree)).toContain("LODNARB is now your digital assistant.");
  expect(allText(tree)).toContain("Assistant settings");
});

test("cancelled or another app chosen: on return it says nothing changed", async () => {
  const tree = await render();
  await press(tree);
  (isDefaultAssistant as jest.Mock).mockResolvedValueOnce(false);
  await returnToApp();
  expect(allText(tree)).toContain("LODNARB wasn't selected. Your assistant setting is unchanged.");
  expect(allText(tree)).toContain("Set LODNARB as assistant");
});

test("already held: says so and opens nothing", async () => {
  (requestAssistantRole as jest.Mock).mockResolvedValueOnce("held");
  const tree = await render();
  await press(tree);
  expect(allText(tree)).toContain("LODNARB is already your digital assistant.");
  (isDefaultAssistant as jest.Mock).mockClear();
  await returnToApp();
  expect(isDefaultAssistant).not.toHaveBeenCalled();
});

test("an ordinary foregrounding without a pending chooser re-checks nothing", async () => {
  await render();
  (isDefaultAssistant as jest.Mock).mockClear();
  await returnToApp();
  expect(isDefaultAssistant).not.toHaveBeenCalled();
});

test.each(["no-activity", "unavailable", "something-new"])("outcome %p always produces a visible note", (o) => {
  expect(assistantRequestNote(o).length).toBeGreaterThan(0);
});

test("an unreadable role is not reported as 'not selected'", () => {
  expect(assistantReturnNote(null)).toBe("Couldn't check the assistant setting.");
});
