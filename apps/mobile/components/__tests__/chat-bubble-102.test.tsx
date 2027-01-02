// Failing-first tests for brief 102:
// 1. Metadata summary column must not use flex: 1 (flexBasis: 0) inside an auto-width bubble.
// 2. Play and Report sit in one compact icon row (18-20 dp, accent color, >=44 dp hitSlop,
//    accessibility label, long-press label, playing state).

import React from "react";
import { StyleSheet, Text, View } from "react-native";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";

jest.mock("../../lib/native/speech", () => ({
  canSpeak: () => true,
  speak: jest.fn(),
  stopSpeaking: jest.fn(),
  pauseSpeaking: jest.fn(),
  resumeSpeaking: jest.fn(),
  setSpeechPowerButtonSilences: jest.fn(),
}));

jest.mock("../../lib/storage/database", () => ({
  getConfig: jest.fn(async () => null),
  setConfig: jest.fn(),
}));

/* eslint-disable import/first */
import { ChatBubble } from "../ChatBubble";
import { GenerationMetadataLine } from "../GenerationMetadataLine";
import { useSpeechState } from "../../lib/native/speech-state";
import { colors } from "../../lib/theme";
import type { GenerationMetadata } from "../../lib/llm/generation-metadata";
import type { Message } from "../../lib/orchestrator/types";
/* eslint-enable import/first */

const THREAD_META: GenerationMetadata = {
  v: 1,
  generatedAt: 1,
  backend: "bigmoe",
  backendLabel: "BigMoE",
  computeLabel: "NPU only",
  modelName: "Qwen3 4B Instruct (2507)",
  artifactLabel: "Q4_0",
  totalMs: 1200,
  generatedTokens: 2,
  decodeTokensPerSecond: 12.5,
  threadRouting: {
    targetLabel: "Qwen3 4B Instruct (2507) Q4_0 (BigMoE) · NPU only",
  },
};

const shortMsg: Message = {
  id: "m1",
  conversationId: "c1",
  role: "assistant",
  content: "Lantern",
  createdAt: 1,
  generation: THREAD_META,
};

const longMsg: Message = {
  id: "m2",
  conversationId: "c1",
  role: "assistant",
  content:
    "This is a much longer assistant reply that spans multiple lines across the full 82% width of the bubble so we can verify metadata stretches cleanly under wide answers too.",
  createdAt: 2,
  generation: THREAD_META,
};

const nextMsg: Message = {
  id: "m3",
  conversationId: "c1",
  role: "user",
  content: "Thanks!",
  createdAt: 3,
};

let tree: ReactTestRenderer | null = null;

beforeEach(() => {
  jest.useFakeTimers();
  useSpeechState.setState({ status: "idle", text: "", language: "en" });
});

afterEach(() => {
  if (tree) {
    act(() => {
      tree?.unmount();
    });
    tree = null;
  }
  jest.useRealTimers();
});

describe("Brief 102 §1: metadata layout inside short and long bubbles", () => {
  it("sizes the metadata summary column with flexShrink: 1 (not flex: 1) and stretches wrap with no fixed height", () => {
    act(() => {
      tree = renderer.create(
        <View>
          <ChatBubble message={shortMsg} metadataVisibility="compact" onReport={jest.fn()} />
          <ChatBubble message={longMsg} metadataVisibility="compact" onReport={jest.fn()} />
          <ChatBubble message={nextMsg} metadataVisibility="compact" />
        </View>,
      );
    });

    const columns = tree!.root.findAllByProps({ testID: "metadata-summary-lines" });
    expect(columns.length).toBeGreaterThanOrEqual(2);
    for (const col of columns) {
      const style = StyleSheet.flatten(col.props.style);
      expect(style.flex).toBeUndefined();
      expect(style.flexShrink).toBe(1);
      expect(style.minWidth).toBe(0);
      expect(style.height).toBeUndefined();
    }

    const wraps = tree!.root.findAllByType(GenerationMetadataLine);
    expect(wraps.length).toBe(2);
    const wrapView = wraps[0]!.findAllByType(View)[0]!;
    const wrapStyle = StyleSheet.flatten(wrapView.props.style);
    expect(wrapStyle.alignSelf).toBe("stretch");
    expect(wrapStyle.height).toBeUndefined();
  });

  it("keeps expanded metadata row values shrinkable with minWidth: 0 and no fixed height", () => {
    act(() => {
      tree = renderer.create(
        <GenerationMetadataLine metadata={THREAD_META} visibility="detailed" />,
      );
    });
    const modelLabel = tree!.root.findAllByType(Text).find((n) => n.props.children === "Model");
    expect(modelLabel).toBeDefined();
    const row = tree!.root
      .findAllByType(Text)
      .find((n) => n.props.selectable && n.props.children === "Qwen3 4B Instruct (2507)");
    expect(row).toBeDefined();
    const valStyle = StyleSheet.flatten(row!.props.style);
    expect(valStyle.flexShrink).toBe(1);
    expect(valStyle.minWidth).toBe(0);
  });
});

describe("Brief 102 §2-3: compact icon action row at bottom of bubble", () => {
  it("renders Play and Report in one row of 18-20 dp accent icons with >=44 dp touch targets", () => {
    const onReport = jest.fn();
    act(() => {
      tree = renderer.create(
        <ChatBubble message={shortMsg} metadataVisibility="compact" onReport={onReport} />,
      );
    });

    const row = tree!.root.findByProps({ testID: "bubble-action-row" });
    const rowStyle = StyleSheet.flatten(row.props.style);
    expect(rowStyle.flexDirection).toBe("row");

    const playBtn = row.findAll((n) => n.props.testID === "play-answer" && n.props.hitSlop)[0]!;
    const reportBtn = row.findAll((n) => n.props.testID === "report-answer" && n.props.hitSlop)[0]!;
    expect(playBtn.props.accessibilityRole).toBe("button");
    expect(playBtn.props.accessibilityLabel).toBe("Play");
    expect(reportBtn.props.accessibilityRole).toBe("button");
    expect(reportBtn.props.accessibilityLabel).toBe("Report a problem");

    for (const btn of [playBtn, reportBtn]) {
      const s = StyleSheet.flatten(btn.props.style);
      const hs = btn.props.hitSlop ?? { top: 0, bottom: 0, left: 0, right: 0 };
      const w = (s.width ?? s.minWidth ?? 0) + (hs.left ?? 0) + (hs.right ?? 0);
      const h = (s.height ?? s.minHeight ?? 0) + (hs.top ?? 0) + (hs.bottom ?? 0);
      expect(w).toBeGreaterThanOrEqual(44);
      expect(h).toBeGreaterThanOrEqual(44);

      const glyph = btn.findByType(Text);
      const gs = StyleSheet.flatten(glyph.props.style);
      expect(gs.fontSize).toBeGreaterThanOrEqual(18);
      expect(gs.fontSize).toBeLessThanOrEqual(20);
      expect(gs.color).toBe(colors.accent);
    }

    // Pressing Report calls onReport with the message.
    act(() => {
      reportBtn.props.onPress();
    });
    expect(onReport).toHaveBeenCalledWith(shortMsg);
  });

  it("shows playing state on Play icon and displays icon name on long press", () => {
    act(() => {
      tree = renderer.create(
        <ChatBubble message={shortMsg} metadataVisibility="compact" onReport={jest.fn()} />,
      );
    });

    const playBefore = tree!.root.findAll((n) => n.props.testID === "play-answer" && n.props.hitSlop)[0]!;
    const idleGlyph = playBefore.findByType(Text).props.children;
    expect(playBefore.props.accessibilityState?.selected).toBe(false);

    act(() => {
      useSpeechState.setState({ status: "playing", text: "Lantern", language: "en" });
    });

    const playActive = tree!.root.findAll((n) => n.props.testID === "play-answer" && n.props.hitSlop)[0]!;
    expect(playActive.props.accessibilityLabel).toBe("Pause");
    expect(playActive.props.accessibilityState?.selected).toBe(true);
    expect(playActive.findByType(Text).props.children).not.toBe(idleGlyph);

    // Long press on Report shows its name briefly.
    const reportBtn = tree!.root.findAll((n) => n.props.testID === "report-answer" && n.props.hitSlop)[0]!;
    act(() => {
      reportBtn.props.onLongPress();
    });
    const hint = tree!.root.findByProps({ testID: "bubble-action-hint" });
    expect(hint.props.children).toBe("Report a problem");

    act(() => {
      jest.advanceTimersByTime(2500);
    });
    expect(tree!.root.findAllByProps({ testID: "bubble-action-hint" })).toHaveLength(0);
  });

  it("shows only the More icon on user messages and keeps length/confirmation buttons as text buttons", () => {
    act(() => {
      tree = renderer.create(<ChatBubble message={nextMsg} onReport={jest.fn()} />);
    });
    expect(tree!.root.findAllByProps({ testID: "more-message-actions" }).length).toBeGreaterThan(0);
    expect(tree!.root.findAllByProps({ testID: "play-answer" })).toHaveLength(0);
    expect(tree!.root.findAllByProps({ testID: "report-answer" })).toHaveLength(0);
    expect(tree!.root.findAllByProps({ testID: "copy-answer" })).toHaveLength(0);

    const cutMsg: Message = {
      id: "m4",
      conversationId: "c1",
      role: "assistant",
      content: "Half an answer",
      createdAt: 4,
      generation: {
        ...THREAD_META,
        stopReason: "length",
        outputLimit: { requested: 100, effective: 100, hit: true, end: "limit" },
      } as unknown as GenerationMetadata,
    };
    act(() => {
      tree!.update(
        <ChatBubble
          message={cutMsg}
          onLength={jest.fn()}
          onReport={jest.fn()}
          awaitingConfirmation
          onResolve={jest.fn()}
        />,
      );
    });
    expect(tree!.root.findAllByProps({ testID: "bubble-action-row" })).toHaveLength(0);
    const confirmText = tree!.root.findAllByType(Text).some((n) => n.props.children === "Confirm");
    expect(confirmText).toBe(true);
  });
});
