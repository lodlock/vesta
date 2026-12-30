import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { Alert } from "react-native";
import { press } from "./helpers/press";

const mockGetAll = jest.fn();
const mockLoadConversation = jest.fn();
const mockClearConversation = jest.fn();
const mockDeleteAndSwitch = jest.fn();
const mockShowChat = jest.fn();
let mockCurrentId = "c1";
let mockHeaderRight: (() => React.ReactElement) | null = null;

jest.mock("expo-router", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { useEffect } = require("react") as typeof import("react");
  return {
    useRouter: () => ({ navigate: jest.fn(), replace: jest.fn() }),
    useNavigation: () => ({
      setOptions: (opts: { headerRight?: () => React.ReactElement }) => {
        mockHeaderRight = opts.headerRight ?? null;
      },
    }),
    useFocusEffect: (cb: () => void) => useEffect(cb, [cb]),
  };
});
jest.mock("../../lib/storage/database", () => ({
  getAllConversationsWithPreview: (...args: unknown[]) => mockGetAll(...args),
}));
jest.mock("../../lib/navigation/launch", () => ({
  showChat: (...args: unknown[]) => mockShowChat(...args),
}));
jest.mock("../../lib/store/chat-store", () => ({
  useChatStore: (selector: (s: unknown) => unknown) =>
    selector({
      loadConversation: mockLoadConversation,
      clearConversation: mockClearConversation,
      deleteAndSwitch: mockDeleteAndSwitch,
      conversationId: mockCurrentId,
    }),
}));

import HistoryScreen from "../history";

const CONVS = [
  { id: "c1", title: "Current", preview: "hello", messageCount: 2, updatedAt: Date.now() },
  { id: "c2", title: "Older", preview: "world", messageCount: 1, updatedAt: Date.now() - 86_400_000 },
];

describe("HistoryScreen", () => {
  let tree: ReactTestRenderer;
  let alertSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    mockCurrentId = "c1";
    mockHeaderRight = null;
    mockGetAll.mockResolvedValue(CONVS);
    mockLoadConversation.mockResolvedValue(undefined);
    mockDeleteAndSwitch.mockResolvedValue(undefined);
    alertSpy = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  });

  afterEach(async () => {
    alertSpy.mockRestore();
    if (tree) await act(async () => { tree.unmount(); });
  });

  it("presses new chat, active/inactive conversation rows, and long-press delete", async () => {
    await act(async () => { tree = renderer.create(<HistoryScreen />); });

    expect(mockHeaderRight).not.toBeNull();
    let headerTree!: ReactTestRenderer;
    await act(async () => { headerTree = renderer.create(mockHeaderRight!()); });
    await press(headerTree, "history-new");
    expect(mockClearConversation).toHaveBeenCalledTimes(1);
    expect(mockShowChat).toHaveBeenCalledTimes(1);
    await act(async () => { headerTree.unmount(); });

    await press(tree, "history-item-c1");
    expect(mockLoadConversation).not.toHaveBeenCalled();
    expect(mockShowChat).toHaveBeenCalledTimes(2);

    await press(tree, "history-item-c2");
    expect(mockLoadConversation).toHaveBeenCalledWith("c2", "Older");
    expect(mockShowChat).toHaveBeenCalledTimes(3);

    const row = tree.root.findAll((n) => n.props.testID === "history-item-c2" && typeof n.props.onLongPress === "function")[0];
    await act(async () => { row.props.onLongPress(); });
    expect(alertSpy).toHaveBeenCalledTimes(1);
    await act(async () => { await alertSpy.mock.calls[0][2]![1].onPress!(); });
    expect(mockDeleteAndSwitch).toHaveBeenCalledWith("c2");
  });

  it("alerts when loading, opening, or deleting conversations fails", async () => {
    mockGetAll.mockRejectedValueOnce(new Error("read error"));
    await act(async () => { tree = renderer.create(<HistoryScreen />); });
    expect(alertSpy).toHaveBeenCalledWith("Could not load conversations", "read error");
    await act(async () => { tree.unmount(); });

    alertSpy.mockClear();
    mockGetAll.mockResolvedValue(CONVS);
    mockLoadConversation.mockRejectedValueOnce(new Error("open error"));
    mockDeleteAndSwitch.mockRejectedValueOnce(new Error("delete error"));
    await act(async () => { tree = renderer.create(<HistoryScreen />); });

    await press(tree, "history-item-c2");
    expect(alertSpy).toHaveBeenCalledWith("Could not open conversation", "open error");

    alertSpy.mockClear();
    const row = tree.root.findAll((n) => n.props.testID === "history-item-c2" && typeof n.props.onLongPress === "function")[0];
    await act(async () => { row.props.onLongPress(); });
    const onConfirm = alertSpy.mock.calls[0][2]![1].onPress!;
    alertSpy.mockClear();
    await act(async () => { await onConfirm(); });
    expect(alertSpy).toHaveBeenCalledWith("Could not delete conversation", "delete error");
  });
});
