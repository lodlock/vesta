import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { Alert, Linking } from "react-native";
import { press } from "./helpers/press";

const mockNavigate = jest.fn();
const mockClearConversation = jest.fn();
const mockEnsureModelLoaded = jest.fn();
const mockDismissNotice = jest.fn();
const mockStopGenerating = jest.fn();
const mockSubmitUserInput = jest.fn();
const mockRetryPlanTurn = jest.fn();
let mockInputDisabled: boolean | null = null;
let mockRouting: Record<string, { kind: string }> = {};
let mockHeaderRight: (() => React.ReactElement) | null = null;
let mockLastPlanAction: ((action: string, msg: { id: string }) => void) | null = null;

const mockChatState = {
  conversationId: "c1",
  conversationTitle: "Test Chat",
  messages: [] as unknown[],
  isGenerating: false,
  respondingConversationId: null as string | null,
  streamingText: "",
  modelLoaded: false,
  modelLoading: false,
  modelResting: "resting" as "resting" | "cancelled" | null,
  modelBlocked: null as string | null,
  modelNotSelected: false,
  modelLoadError: null as string | null,
  error: "Oops" as string | null,
  notice: null as string | null,
  language: "en" as const,
  metadataVisibility: "compact" as const,
  pendingConfirmation: null,
  pendingHandoff: null,
  dispatchingMessageId: null,
  clearConversation: mockClearConversation,
  ensureModelLoaded: mockEnsureModelLoaded,
  updateModelStatus: jest.fn(),
  dismissNotice: mockDismissNotice,
  stopGenerating: mockStopGenerating,
  submitUserInput: mockSubmitUserInput,
  resolveConfirmation: jest.fn(),
  resolveHandoffConfirmation: jest.fn(),
  writeFinalVersion: jest.fn(),
  retryPlanTurn: mockRetryPlanTurn,
  loadConversation: jest.fn(),
  clearThreadModel: jest.fn(),
  setThreadModel: jest.fn(),
};

jest.mock("uuid", () => ({ v4: () => "test-uuid" }));
jest.mock("expo-router", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { useEffect } = require("react") as typeof import("react");
  return {
    useRouter: () => ({ navigate: mockNavigate, replace: jest.fn() }),
    useNavigation: () => ({
      setOptions: (opts: { headerRight?: () => React.ReactElement }) => {
        mockHeaderRight = opts.headerRight ?? null;
      },
    }),
    useFocusEffect: (cb: () => void) => useEffect(cb, [cb]),
  };
});
jest.mock("../../lib/store/chat-store", () => ({
  useChatStore: Object.assign(
    (selector: (s: typeof mockChatState) => unknown) => selector(mockChatState),
    { getState: () => mockChatState, setState: jest.fn() },
  ),
}));
jest.mock("../../lib/store/prompt-store", () => ({
  loadPrompts: jest.fn(async () => {}),
  usePromptStore: Object.assign(
    (selector: (s: unknown) => unknown) => selector({ all: null, presets: [], byConversation: {} }),
    { getState: () => ({ all: null, presets: [], byConversation: {} }) },
  ),
}));
jest.mock("../../lib/store/sampling-store", () => ({
  loadSampling: jest.fn(async () => {}),
  useSamplingStore: Object.assign(
    (selector: (s: unknown) => unknown) => selector({ user: null, presets: [], byConversation: {} }),
    { getState: () => ({ user: null, presets: [], byConversation: {} }) },
  ),
}));
jest.mock("../../lib/store/writing-mode-store", () => ({
  writingModeFor: jest.fn(async () => null),
  useWritingModeStore: Object.assign(
    (selector: (s: unknown) => unknown) => selector({ byConversation: {} }),
    { getState: () => ({ byConversation: {} }) },
  ),
}));
jest.mock("../../lib/store/thread-routing-store", () => ({
  useThreadRoutingStore: Object.assign(
    (selector: (s: unknown) => unknown) => selector({ byConversation: mockRouting }),
    { getState: () => ({ byConversation: mockRouting }) },
  ),
}));
jest.mock("../../lib/llm/load-progress", () => ({
  useLoadProgress: () => ({ running: false, text: "" }),
}));
jest.mock("../../lib/navigation/shell-store", () => ({
  useShellStore: Object.assign(
    (selector: (s: unknown) => unknown) => selector({ pendingWidgetLink: null, takeWidgetLink: jest.fn() }),
    { getState: () => ({ pendingWidgetLink: null, takeWidgetLink: jest.fn() }) },
  ),
}));
jest.mock("../../lib/navigation/first-screen", () => ({ afterFirstScreen: jest.fn(async () => {}) }));
jest.mock("../../lib/bug-reports/open", () => ({ openReport: jest.fn() }));
jest.mock("../../lib/bug-reports/capture", () => ({
  reportError: jest.fn(),
  reportMessage: jest.fn(),
  reportNow: jest.fn(),
}));
jest.mock("../../lib/chat/follow", () => ({
  atEndAfter: () => true,
  loadFollow: jest.fn(async () => "follow"),
  movesWith: () => true,
  useFollow: Object.assign(
    (sel: (s: { away: boolean; follow: string }) => unknown) => sel({ away: false, follow: "follow" }),
    { setState: jest.fn(), getState: () => ({ away: false, follow: "follow" }) },
  ),
}));
jest.mock("../../components/ChatBubble", () => ({
  ChatBubble: ({ onPlanAction }: { onPlanAction?: (a: string, m: { id: string }) => void }) => {
    mockLastPlanAction = onPlanAction ?? null;
    return null;
  },
  StreamingBubble: () => null,
}));
jest.mock("../../components/ChatInput", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const React = require("react") as typeof import("react");
  return {
    ChatInput: React.forwardRef(function ChatInputMock(props: { disabled: boolean }) {
      mockInputDisabled = props.disabled;
      return null;
    }),
  };
});
jest.mock("../../components/ChatTitle", () => ({
  ChatTitle: () => null,
  CHAT_TITLE_HEADER_OPTIONS: {},
}));
jest.mock("../../components/FlameIndicator", () => ({ FlameIndicator: () => null }));
jest.mock("../../components/NoticeBanner", () => ({ NoticeBanner: () => null }));
jest.mock("../../components/FallbackConsentDialog", () => ({ FallbackConsentDialog: () => null }));
jest.mock("../../components/StallRecoveryDialog", () => ({ StallRecoveryDialog: () => null }));
jest.mock("../../components/ThreadModelPicker", () => ({
  ThreadModelBar: () => null,
  ThreadModelPicker: () => null,
}));
jest.mock("../../components/CancelLoad", () => ({ CancelLoad: () => null }));
jest.mock("../../components/ModelLoadingText", () => ({ ModelLoadingText: () => null }));
jest.mock("../../components/SpeechControls", () => ({ SpeechBar: () => null }));
jest.mock("../../components/OwnInstructionsBar", () => ({ OwnInstructionsBar: () => null }));
jest.mock("../../components/WritingModePicker", () => ({
  WritingModeBar: () => null,
  WritingModePicker: () => null,
}));
jest.mock("../../lib/backronyms", () => ({ nextBackronym: jest.fn(async () => "Local assistant") }));

import ChatScreen from "../(shell)/index";

describe("ChatScreen", () => {
  let tree: ReactTestRenderer;
  let alertSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    mockHeaderRight = null;
    mockLastPlanAction = null;
    mockChatState.modelLoaded = false;
    mockChatState.modelLoading = false;
    mockChatState.modelResting = "resting";
    mockChatState.modelNotSelected = false;
    mockRouting = {};
    mockInputDisabled = null;
    mockChatState.messages = [];
    mockChatState.error = "Oops";
    mockEnsureModelLoaded.mockResolvedValue(undefined);
    alertSpy = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  });

  afterEach(async () => {
    alertSpy.mockRestore();
    if (tree) await act(async () => { tree.unmount(); });
  });

  it("presses model banner, error report, and header controls", async () => {
    await act(async () => { tree = renderer.create(<ChatScreen />); });

    mockEnsureModelLoaded.mockClear();
    await press(tree, "model-banner");
    expect(mockEnsureModelLoaded).toHaveBeenCalledTimes(1);

    await press(tree, "report-error");

    expect(mockHeaderRight).not.toBeNull();
    let headerTree!: ReactTestRenderer;
    await act(async () => { headerTree = renderer.create(mockHeaderRight!()); });
    await press(headerTree, "writing-mode-header");
    await press(headerTree, "chat-new-header");
    expect(mockClearConversation).toHaveBeenCalledTimes(1);
    await press(headerTree, "chat-settings-header");
    expect(mockNavigate).toHaveBeenCalledWith("/settings");
    await act(async () => { headerTree.unmount(); });
  });

  // BUGS #177: the field was locked and the banner said that there was no model.
  it.each([
    ["nothing installed", false, {}, "No model yet", "/models"],
    ["installed, none selected", true, {}, "No model is selected", "/models"],
    ["this chat has its own model", true, { c1: { kind: "override" } }, "This chat's own model", null],
  ] as const)("can be written in without a loaded model: %s", async (_name, notSelected, routing, text, opens) => {
    mockChatState.modelResting = null;
    mockChatState.modelNotSelected = notSelected;
    mockRouting = routing;
    await act(async () => { tree = renderer.create(<ChatScreen />); });
    expect(mockInputDisabled).toBe(false);
    const banner = tree.root.findAll((n) => n.props.testID === "model-banner")[0]!;
    expect(banner.findAll((n) => typeof n.props.children === "string").map((n) => n.props.children).join()).toContain(text);

    mockEnsureModelLoaded.mockClear();
    await press(tree, "model-banner");
    if (opens) {
      expect(mockNavigate).toHaveBeenCalledWith(opens);
      expect(mockEnsureModelLoaded).not.toHaveBeenCalled();
    } else {
      expect(mockEnsureModelLoaded).toHaveBeenCalledTimes(1);
    }
  });

  it("handles failing ensureModelLoaded on banner tap and alerts on failed manage_usage link", async () => {
    mockEnsureModelLoaded.mockRejectedValueOnce(new Error("no weights"));
    mockChatState.messages = [{ id: "m1", role: "assistant", content: "hi", createdAt: 1 }];
    const linkSpy = jest.spyOn(Linking, "openURL").mockRejectedValueOnce(new Error("offline"));

    try {
      await act(async () => { tree = renderer.create(<ChatScreen />); });
      mockEnsureModelLoaded.mockClear();
      await press(tree, "model-banner");
      expect(mockEnsureModelLoaded).toHaveBeenCalledTimes(1);

      expect(mockLastPlanAction).not.toBeNull();
      await act(async () => {
        mockLastPlanAction!("manage_usage", { id: "m1" });
      });
      expect(alertSpy).toHaveBeenCalledWith(
        "Could not open link",
        "No browser opened this page. offline",
      );
    } finally {
      linkSpy.mockRestore();
    }
  });
});
