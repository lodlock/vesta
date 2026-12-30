import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { Alert } from "react-native";
import { press, toggle } from "./helpers/press";

const mockSetConfig = jest.fn();
const mockSetLanguage = jest.fn();
const mockSetMetadata = jest.fn();
const mockSaveOpenChatStops = jest.fn();
const mockSaveMoveToChat = jest.fn();
const mockRemoveKnowledge = jest.fn();

jest.mock("../../lib/storage/database", () => ({
  getConfig: jest.fn(async () => null),
  setConfig: (...args: unknown[]) => mockSetConfig(...args),
}));
jest.mock("../../lib/orchestrator/background-work", () => ({
  backgroundMemoriesOn: jest.fn(async () => true),
  setBackgroundMemories: jest.fn(async () => {}),
}));
jest.mock("../../lib/models/model-registry", () => ({
  getActiveModel: jest.fn(async () => null),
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
      setLanguage: mockSetLanguage,
      metadataVisibility: "compact",
      setMetadataVisibility: mockSetMetadata,
    }),
}));
jest.mock("expo-router", () => ({ useRouter: () => ({ navigate: jest.fn() }) }));
jest.mock("expo-document-picker", () => ({
  getDocumentAsync: jest.fn(async () => ({ canceled: true })),
}));
jest.mock("../../lib/orchestrator/knowledge-manager", () => ({
  importKnowledgeFile: jest.fn(async () => {}),
  removeKnowledgeFile: (...args: unknown[]) => mockRemoveKnowledge(...args),
  listKnowledgeFiles: jest.fn(async () => [{ id: "k1", filename: "notes.md", sizeChars: 100 }]),
  KnowledgeTooLargeError: class extends Error {},
}));
jest.mock("../../lib/native/assist", () => ({
  isDefaultAssistant: jest.fn(async () => false),
  openAssistantSettings: jest.fn(async () => "settings"),
  openChatStopsSpeech: jest.fn(async () => false),
  saveOpenChatStopsSpeech: (...args: unknown[]) => mockSaveOpenChatStops(...args),
  powerButtonSilences: jest.fn(async () => false),
  savePowerButtonSilences: jest.fn(async () => {}),
  loadResultDismissSeconds: jest.fn(async () => 8),
  saveResultDismissSeconds: jest.fn(async () => {}),
  loadLongAnswerDismissSeconds: jest.fn(async () => 60),
  saveLongAnswerDismissSeconds: jest.fn(async () => {}),
  loadMoveToChatSeconds: jest.fn(async () => 0),
  saveMoveToChatSeconds: (...args: unknown[]) => mockSaveMoveToChat(...args),
}));

import SettingsScreen from "../../components/settings/SettingsScreen";

describe("SettingsScreen failed writes revert and alert", () => {
  let tree: ReactTestRenderer;
  let alertSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    mockSetConfig.mockRejectedValue(new Error("write failed"));
    mockSetLanguage.mockRejectedValue(new Error("lang failed"));
    mockSetMetadata.mockRejectedValue(new Error("meta failed"));
    mockSaveOpenChatStops.mockRejectedValue(new Error("stops failed"));
    mockSaveMoveToChat.mockRejectedValue(new Error("move failed"));
    mockRemoveKnowledge.mockRejectedValue(new Error("rm failed"));
    alertSpy = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  });

  afterEach(async () => {
    alertSpy.mockRestore();
    if (tree) {
      await act(async () => { tree.unmount(); });
    }
  });

  it("reverts switch and chip values and alerts when persistence rejects", async () => {
    await act(async () => {
      tree = renderer.create(<SettingsScreen />);
    });

    await toggle(tree, "assist-open-chat-stops-speech", true);
    const sw = tree.root.findAll((n) => n.props.testID === "assist-open-chat-stops-speech")[0];
    expect(sw.props.value).toBe(false);
    expect(alertSpy).toHaveBeenCalledWith(
      "Could not save setting",
      "The previous value was restored. write failed",
    );

    alertSpy.mockClear();
    const moveBefore = tree.root
      .findAll((n) => typeof n.props.testID === "string" && n.props.testID.startsWith("assist-move-to-chat-") && n.props.accessibilityState?.selected === true)[0]
      ?.props.testID as string;
    expect(moveBefore).toBeDefined();
    const moveTarget = moveBefore === "assist-move-to-chat-0" ? "assist-move-to-chat-10" : "assist-move-to-chat-0";
    await press(tree, moveTarget);
    const chipBefore = tree.root.findAll((n) => n.props.testID === moveBefore)[0];
    const chipTarget = tree.root.findAll((n) => n.props.testID === moveTarget)[0];
    expect(chipBefore.props.accessibilityState?.selected).toBe(true);
    expect(chipTarget.props.accessibilityState?.selected).toBe(false);
    expect(alertSpy).toHaveBeenCalledWith(
      "Could not save setting",
      "The previous value was restored. write failed",
    );

    alertSpy.mockClear();
    await press(tree, "lock-timers_alarms-require_unlock");
    const lockReq = tree.root.findAll((n) => n.props.testID === "lock-timers_alarms-require_unlock")[0];
    expect(lockReq.props.accessibilityState?.selected).toBe(false);
    expect(alertSpy).toHaveBeenCalledWith(
      "Could not save setting",
      "The previous value was restored. write failed",
    );
  });
});
