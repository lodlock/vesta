// The digital-assistant card (docs/BUGS.md #100, G01 round 2): the button always
// opens Android's assistant setting; whether LODNARB holds the role is a separate
// status, re-read on every return to the foreground. Nothing here sets the role.

import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { AppState, Text, TouchableOpacity } from "react-native";
import SettingsScreen from "../../components/settings/SettingsScreen";
import { isDefaultAssistant, openAssistantSettings } from "../../lib/native/assist";
import { ASSISTANT_SETUP_STEPS, assistantRequestNote, assistantReturnNote } from "../../lib/assist/role-flow";
jest.mock("../../lib/orchestrator/background-work", () => ({
  backgroundMemoriesOn: jest.fn(async () => true),
  setBackgroundMemories: jest.fn(async () => {}),
}));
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
// The About footer reads the installed APK's provenance (G01 round 2, BUGS #107).
let mockProvenance: { versionName: string | null; versionCode: number | null } = {
  versionName: "0.4.1",
  versionCode: 1213,
};
jest.mock("../../lib/build/provenance", () => ({
  getBuildProvenance: () => mockProvenance,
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
  await act(async () => { button(tree, /as assistant|Open assistant settings/).props.onPress(); });
}
async function returnToApp() {
  await act(async () => { appStateListener?.("active"); });
}

test("not held: shows the status separately, explains the settings path, and opens settings", async () => {
  const tree = await render();
  expect(allText(tree)).toContain("Status: LODNARB is not your digital assistant.");
  expect(allText(tree)).toContain(ASSISTANT_SETUP_STEPS);
  expect(allText(tree)).toContain("Set LODNARB as assistant");
  await press(tree);
  expect(openAssistantSettings).toHaveBeenCalledTimes(1);
  expect(allText(tree)).toContain(assistantRequestNote("settings"));
});

test("selected in Android settings: on return the status and the button change", async () => {
  const tree = await render();
  await press(tree);
  (isDefaultAssistant as jest.Mock).mockResolvedValueOnce(true);
  await returnToApp();
  expect(allText(tree)).toContain("LODNARB is now your digital assistant.");
  expect(allText(tree)).toContain("Status: LODNARB is your digital assistant.");
  expect(allText(tree)).toContain("Open assistant settings");
});

test("cancelled or another app chosen: on return it says nothing changed", async () => {
  const tree = await render();
  await press(tree);
  (isDefaultAssistant as jest.Mock).mockResolvedValueOnce(false);
  await returnToApp();
  expect(allText(tree)).toContain("LODNARB wasn't selected. Your assistant setting is unchanged.");
  expect(allText(tree)).toContain("Set LODNARB as assistant");
});

test("already held: the settings button still opens settings, not a status message", async () => {
  (isDefaultAssistant as jest.Mock).mockResolvedValue(true);
  try {
    const tree = await render();
    expect(allText(tree)).toContain("Status: LODNARB is your digital assistant.");
    await press(tree);
    expect(openAssistantSettings).toHaveBeenCalledTimes(1);
    expect(allText(tree)).toContain(assistantRequestNote("settings"));
    expect(allText(tree)).not.toContain("already");
    await returnToApp();
    expect(allText(tree)).toContain("LODNARB is still your digital assistant.");
  } finally {
    (isDefaultAssistant as jest.Mock).mockResolvedValue(false);
  }
});

test("held, then switched away in Android settings: on return it says so", async () => {
  (isDefaultAssistant as jest.Mock).mockResolvedValueOnce(true);
  const tree = await render();
  await press(tree);
  (isDefaultAssistant as jest.Mock).mockResolvedValueOnce(false);
  await returnToApp();
  expect(allText(tree)).toContain("LODNARB is no longer your digital assistant.");
  expect(allText(tree)).toContain("Status: LODNARB is not your digital assistant.");
});

test("any return to the foreground refreshes the status, without a change note", async () => {
  const tree = await render();
  (isDefaultAssistant as jest.Mock).mockClear();
  (isDefaultAssistant as jest.Mock).mockResolvedValueOnce(true);
  await returnToApp();
  expect(isDefaultAssistant).toHaveBeenCalledTimes(1);
  expect(allText(tree)).toContain("Status: LODNARB is your digital assistant.");
  expect(allText(tree)).not.toContain("now your digital assistant");
});

test("an unreadable role is shown as unknown, not as 'not selected'", async () => {
  (isDefaultAssistant as jest.Mock).mockRejectedValueOnce(new Error("binder"));
  const tree = await render();
  expect(allText(tree)).toContain("Status: couldn't check the digital assistant setting.");
  expect(assistantReturnNote(false, null)).toBe("Couldn't check the assistant setting.");
});

test.each(["no-activity", "unavailable", "something-new"])("outcome %p always produces a visible note", (o) => {
  expect(assistantRequestNote(o).length).toBeGreaterThan(0);
});

test("About footer: the four-component version from build provenance, never a typed number", async () => {
  const tree = await render();
  expect(allText(tree)).toContain("LODNARB 0.4.1.1213 · PostCog");
  mockProvenance = { versionName: "0.4.1", versionCode: null };
  const unrecorded = await render();
  expect(allText(unrecorded)).toContain("LODNARB 0.4.1 (build not recorded) · PostCog");
  mockProvenance = { versionName: "0.4.1", versionCode: 1213 };
});
