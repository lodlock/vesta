// The assistant card's layout contract.
//
// The bug this locks out: a long model answer grew the card past the bottom of
// the screen, the answer itself did not scroll, and Done / Open chat went with
// it — leaving the user stuck on a surface whose entire job is to get out of
// the way. So the claims here are structural, not cosmetic:
//
//   • the answer lives in a scroll region that is bounded rather than
//     content-sized, at any response length;
//   • the controls are siblings of that region, never inside it, so nothing
//     the model writes can push them off-screen;
//   • the model's Markdown is rendered rather than shown as syntax, using the
//     same pure-RN renderer the chat bubbles use — no HTML, no web view.

import React from "react";
import renderer, {
  act,
  type ReactTestInstance,
  type ReactTestRenderer,
} from "react-test-renderer";
import { Text, ScrollView, StyleSheet } from "react-native";
import { AssistOverlay } from "../AssistOverlay";
import { useAssistStore } from "../../lib/store/assist-store";

jest.mock("../../lib/orchestrator/orchestrator", () => ({
  processMessage: jest.fn(),
  executeToolCall: jest.fn(),
}));
jest.mock("../../lib/native/assist", () => ({
  startAssistCapture: jest.fn(async () => {}),
  finishAssistantActivity: jest.fn(),
  moveAssistantTaskToBack: jest.fn(),
}));
jest.mock("../../lib/native/speech", () => ({
  speak: jest.fn(async () => "done"),
  stopSpeaking: jest.fn(),
}));
jest.mock("../../lib/storage/database", () => ({
  getConfig: jest.fn(async () => null),
  createConversation: jest.fn(async () => {}),
  saveMessage: jest.fn(async () => {}),
  updateConversationTitle: jest.fn(async () => {}),
  touchConversation: jest.fn(async () => {}),
}));
jest.mock("uuid", () => ({ v4: () => "id" }));
jest.mock("../../lib/store/chat-store", () => ({
  useChatStore: {
    getState: () => ({ language: "en", ensureModelLoaded: jest.fn(async () => {}) }),
  },
}));
jest.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 24, bottom: 48, left: 0, right: 0 }),
}));

/** Every literal string rendered under `node`, in order. */
function textsIn(node: ReactTestInstance): string[] {
  const collect = (children: unknown): string[] => {
    if (typeof children === "string") return [children];
    if (Array.isArray(children)) return children.flatMap(collect);
    return [];
  };
  return node.findAllByType(Text).flatMap((t) => collect(t.props.children));
}

function render(message: string, phase: "answer" | "done" = "answer") {
  useAssistStore.setState({
    active: true,
    sessionId: 1,
    phase,
    transcript: "tell me about the hearth",
    message,
    failed: false,
  });
  let tree!: ReactTestRenderer;
  act(() => {
    tree = renderer.create(<AssistOverlay onOpenChat={async () => {}} />);
  });
  mounted.push(tree);
  return tree;
}

// Unmounted before the store is cleared, so tearing a session down doesn't
// re-render a tree the test has finished with.
const mounted: ReactTestRenderer[] = [];

// Long enough that no phone, at any font scale, fits it on one screen.
const LONG_ANSWER = Array.from(
  { length: 120 },
  (_, i) => `Paragraph ${i + 1}. The hearth fire is tended and never goes out.`,
).join("\n\n");

afterEach(() => {
  act(() => {
    mounted.splice(0).forEach((tree) => tree.unmount());
  });
  useAssistStore.getState().endSession();
});

describe("a long answer cannot take the screen over", () => {
  it("puts the answer in a bounded, scrollable region", () => {
    const tree = render(LONG_ANSWER);
    const body = tree.root.findByType(ScrollView);
    const style = StyleSheet.flatten(body.props.style);

    // flexShrink so the region gives way to the header and controls;
    // flexGrow 0 so a one-line answer still renders a compact card. Together
    // they are what stops arbitrary model output setting the card's height.
    expect(style).toMatchObject({ flexShrink: 1, flexGrow: 0 });
    expect(textsIn(body).join(" ")).toContain("Paragraph 120.");
  });

  it("keeps the controls out of the scroll region, at every length", () => {
    for (const message of ["Yes.", LONG_ANSWER]) {
      const tree = render(message);
      const body = tree.root.findByType(ScrollView);

      expect(textsIn(tree.root)).toEqual(expect.arrayContaining(["Done", "Open chat"]));
      // Rendered as siblings of the answer, so no response length can scroll
      // them away or push them past the bottom of the viewport.
      expect(textsIn(body)).not.toContain("Done");
      expect(textsIn(body)).not.toContain("Open chat");
    }
  });

  it("clips the prompt instead of letting it eat the card", () => {
    const tree = render(LONG_ANSWER);
    const transcript = tree.root
      .findAllByType(Text)
      .find((node: ReactTestInstance) =>
        String(node.props.children).includes("tell me about the hearth"),
      );

    expect(transcript?.props.numberOfLines).toBe(2);
  });
});

describe("the model's answer is rendered, not shown as syntax", () => {
  it("renders emphasis, lists and inline code without their markers", () => {
    const tree = render(
      "This is **strong** and *soft*.\n\n- first item\n- second item\n\nUse `lodnarb()`.",
    );
    const body = tree.root.findByType(ScrollView);
    const text = textsIn(body).join(" ");

    expect(text).toContain("strong");
    expect(text).toContain("first item");
    expect(text).toContain("lodnarb()");
    // The syntax itself never reaches the user.
    expect(text).not.toContain("**strong**");
    expect(text).not.toContain("- first item");
    expect(text).not.toContain("`lodnarb()`");
  });

  it("leaves our own confirmation strings alone", () => {
    // A deterministic confirmation is a literal string LODNARB wrote; a label
    // like "2 * 3" is not emphasis and must survive verbatim.
    const tree = render("Timer set: 2 * 3 minutes", "done");
    const body = tree.root.findByType(ScrollView);

    expect(textsIn(body)).toContain("Timer set: 2 * 3 minutes");
  });
});

describe("the full transcript can be inspected", () => {
  const LONG_PROMPT =
    "remind me on thursday afternoon to call the plumber about the leak under " +
    "the kitchen sink and also to ask whether the part he ordered last week " +
    "has finally arrived at the depot";

  function renderWith(transcript: string) {
    useAssistStore.setState({
      active: true,
      sessionId: 1,
      phase: "answer",
      transcript,
      message: "Reminder set.",
      failed: false,
    });
    let tree!: ReactTestRenderer;
    act(() => {
      tree = renderer.create(<AssistOverlay onOpenChat={async () => {}} />);
    });
    mounted.push(tree);
    return tree;
  }

  const transcriptNode = (tree: ReactTestRenderer) =>
    tree.root
      .findAllByType(Text)
      .find((node: ReactTestInstance) =>
        String(node.props.children).includes("plumber"),
      );

  it("shows two lines by default, outside the scroll region", () => {
    const tree = renderWith(LONG_PROMPT);

    expect(transcriptNode(tree)?.props.numberOfLines).toBe(2);
    // Collapsed, it is header furniture and must not scroll with the answer.
    expect(textsIn(tree.root.findByType(ScrollView)).join(" ")).not.toContain("plumber");
  });

  it("expands into the scroll region when tapped, unclipped", () => {
    const tree = renderWith(LONG_PROMPT);
    const toggle = tree.root.findByProps({
      accessibilityLabel: "Show what LODNARB heard in full",
    });

    act(() => toggle.props.onPress());

    const expanded = transcriptNode(tree);
    // The whole utterance, so a misheard word is actually checkable...
    expect(expanded?.props.numberOfLines).toBeUndefined();
    // ...and it lives in the bounded, scrollable region, so however long the
    // dictation was it still cannot push Done and Open chat off screen.
    const body = tree.root.findByType(ScrollView);
    expect(textsIn(body).join(" ")).toContain("plumber");
    expect(textsIn(body)).not.toContain("Done");
    expect(textsIn(tree.root)).toEqual(expect.arrayContaining(["Done", "Open chat"]));
  });

  it("collapses again on a second tap", () => {
    const tree = renderWith(LONG_PROMPT);
    act(() =>
      tree.root
        .findByProps({ accessibilityLabel: "Show what LODNARB heard in full" })
        .props.onPress(),
    );
    act(() =>
      tree.root
        .findByProps({ accessibilityLabel: "Collapse what LODNARB heard" })
        .props.onPress(),
    );

    expect(transcriptNode(tree)?.props.numberOfLines).toBe(2);
  });
});

// The answer from the device screenshot that still showed its asterisks. The
// parser was never at fault: a model answer was reaching the branch that
// renders our own literal strings as plain text, because a chat-path response
// was being filed as the parser's clarification question. This renders the real
// output through the real surface.
describe("a real model answer, rendered on the assistant surface", () => {
  const ANSWER = [
    "Dwarves changed a lot between editions:",
    "",
    "**Original D&D (OD&D) – 1974:**",
    "- Dwarves were a *class*, not a race.",
    "- Capped at 6th level.",
    "",
    "**AD&D 1st Edition (1977–1979):** Race and class split, with level limits.",
    "",
    "**3rd Edition (2000):** Level limits dropped entirely.",
  ].join("\n");

  it("shows the words and none of the markers", () => {
    const tree = render(ANSWER);
    const text = textsIn(tree.root.findByType(ScrollView)).join(" ");

    expect(text).toContain("Original D&D (OD&D) – 1974:");
    expect(text).toContain("AD&D 1st Edition (1977–1979):");
    expect(text).toContain("Capped at 6th level.");
    expect(text).not.toContain("**");
    expect(text).not.toContain("- Dwarves");
  });

  it("keeps Done and Open chat reachable under all of it", () => {
    const tree = render(ANSWER);

    expect(textsIn(tree.root)).toEqual(expect.arrayContaining(["Done", "Open chat"]));
    expect(textsIn(tree.root.findByType(ScrollView))).not.toContain("Done");
  });
});

describe("Open chat fails closed on the card", () => {
  it("hands the app's selector to the store, and never opens the app on its own", () => {
    const openChat = jest.fn(async () => null);
    useAssistStore.setState({ active: true, sessionId: 1, phase: "done", message: "Timer set.", openChat });
    const select = jest.fn(async () => {});
    let tree!: ReactTestRenderer;
    act(() => {
      tree = renderer.create(<AssistOverlay onOpenChat={select} />);
    });
    mounted.push(tree);

    const link = tree.root
      .findAllByType(Text)
      .find((t: ReactTestInstance) => t.props.children === "Open chat")!;
    // The nearest pressable ancestor of the label.
    let pressable: ReactTestInstance | null = link;
    while (pressable && typeof pressable.props.onPress !== "function") pressable = pressable.parent;
    act(() => {
      pressable!.props.onPress();
    });

    // With the invocation the tap was made on, so a tap landing on a replaced card opens nothing.
    expect(openChat).toHaveBeenCalledWith(select, 1);
    // The overlay does not select anything itself: only the store, once ownership is proven.
    expect(select).not.toHaveBeenCalled();
  });

  it("shows the store's notice when this invocation's conversation could not be opened", () => {
    useAssistStore.setState({ openChatError: "Couldn't open this request in a chat." });
    const tree = render("Timer set.", "done");
    expect(textsIn(tree.root.findByType(ScrollView))).toContain("Couldn't open this request in a chat.");
    expect(textsIn(tree.root)).toEqual(expect.arrayContaining(["Done", "Open chat"]));
  });
});

describe("the result card reports itself as presented", () => {
  // The store counts a completed result's dismissal window from this report (and from speech
  // ending), not from the turn finishing — so it must come from the overlay's own commit.
  const realResultPresented = useAssistStore.getState().resultPresented;
  afterEach(() => useAssistStore.setState({ resultPresented: realResultPresented }));

  it("reports a completed result once it is drawn, and a re-render does not report it again", () => {
    const resultPresented = jest.fn();
    useAssistStore.setState({ resultPresented });
    const tree = render("Timer set.", "done");
    expect(resultPresented).toHaveBeenCalledTimes(1);
    expect(resultPresented).toHaveBeenCalledWith(1);

    // An unrelated store change re-renders the card: the effect's keys did not change.
    act(() => useAssistStore.setState({ openChatError: "Couldn't open this request in a chat." }));
    act(() => tree.update(<AssistOverlay onOpenChat={async () => {}} />));
    expect(resultPresented).toHaveBeenCalledTimes(1);

    // A newer invocation's result is its own report.
    act(() => useAssistStore.setState({ sessionId: 2, phase: "done", message: "Timer set for 5 minutes." }));
    expect(resultPresented).toHaveBeenCalledTimes(2);
    expect(resultPresented).toHaveBeenLastCalledWith(2);
  });

  it("reports a model's answer card the same way, once", () => {
    const resultPresented = jest.fn();
    useAssistStore.setState({ resultPresented });
    const tree = render("It is quarter past four.", "answer");
    expect(resultPresented).toHaveBeenCalledTimes(1);
    expect(resultPresented).toHaveBeenCalledWith(1);
    act(() => tree.update(<AssistOverlay onOpenChat={async () => {}} />));
    expect(resultPresented).toHaveBeenCalledTimes(1);
  });

  it.each(["working", "thinking", "confirm", "clarify", "fallback"] as const)("does not report a %s card", (phase) => {
    const resultPresented = jest.fn();
    useAssistStore.setState({ resultPresented });
    useAssistStore.setState({ active: true, sessionId: 1, phase, message: "…", failed: false });
    let tree!: ReactTestRenderer;
    act(() => {
      tree = renderer.create(<AssistOverlay onOpenChat={async () => {}} />);
    });
    mounted.push(tree);
    expect(resultPresented).not.toHaveBeenCalled();
  });
});

describe("the result countdown displays the store's own deadline", () => {
  // A display only: the auto-finish timer in the store is the one authority. These tests set
  // `resultDeadline` as the store publishes it and check what the card shows, and when.
  const countdown = (tree: ReactTestRenderer) =>
    tree.root.findAll((n) => n.props.testID === "assist-result-countdown" && n.type === Text);
  const shown = (tree: ReactTestRenderer): string | null => {
    const [node] = countdown(tree);
    if (!node) return null;
    const children = node.props.children;
    return Array.isArray(children) ? children.join("") : String(children);
  };

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(1_000_000);
  });
  afterEach(() => jest.useRealTimers());

  it("shows nothing until the store arms the window (speech, or the card not yet drawn)", () => {
    const tree = render("Timer set.", "done");
    expect(shown(tree)).toBeNull();
  });

  it("shows the whole seconds left on a completed action and on a short answer", () => {
    for (const phase of ["done", "answer"] as const) {
      const tree = render(phase === "done" ? "Timer set." : "It is four.", phase);
      act(() => useAssistStore.setState({ resultDeadline: { sessionId: 1, deadline: Date.now() + 15_000, ms: 15_000, kind: "result" } }));
      expect(shown(tree)).toBe("Auto-dismiss in 15s");
      act(() => tree.unmount());
      mounted.splice(mounted.indexOf(tree), 1);
    }
  });

  it("ticks once per displayed second, never dismisses, and stops at 0", () => {
    const tree = render("Timer set.", "done");
    act(() => useAssistStore.setState({ resultDeadline: { sessionId: 1, deadline: Date.now() + 5_000, ms: 5_000, kind: "result" } }));
    const seen: (string | null)[] = [shown(tree)];
    for (let i = 0; i < 12; i++) {
      // At most one pending timer at any time: the countdown's next tick.
      expect(jest.getTimerCount()).toBeLessThanOrEqual(1);
      act(() => {
        jest.advanceTimersByTime(500);
      });
      seen.push(shown(tree));
    }
    expect([...new Set(seen)]).toEqual([
      "Auto-dismiss in 5s", "Auto-dismiss in 4s", "Auto-dismiss in 3s",
      "Auto-dismiss in 2s", "Auto-dismiss in 1s", "Auto-dismiss in 0s",
    ]);
    // Nothing left scheduled, and the card is still there: the store's timer dismisses, not this.
    expect(jest.getTimerCount()).toBe(0);
    expect(useAssistStore.getState().active).toBe(true);
  });

  it("re-reads a reset deadline at once (a short answer scrolled)", () => {
    const tree = render("It is four.", "answer");
    act(() => useAssistStore.setState({ resultDeadline: { sessionId: 1, deadline: Date.now() + 10_000, ms: 10_000, kind: "result" } }));
    act(() => {
      jest.advanceTimersByTime(7_000);
    });
    expect(shown(tree)).toBe("Auto-dismiss in 3s");
    act(() => useAssistStore.setState({ resultDeadline: { sessionId: 1, deadline: Date.now() + 10_000, ms: 10_000, kind: "result" } }));
    expect(shown(tree)).toBe("Auto-dismiss in 10s");
  });

  it("disappears when the deadline is cleared, and never shows another invocation's deadline", () => {
    const tree = render("Timer set.", "done");
    act(() => useAssistStore.setState({ resultDeadline: { sessionId: 1, deadline: Date.now() + 10_000, ms: 10_000, kind: "result" } }));
    expect(shown(tree)).toBe("Auto-dismiss in 10s");
    act(() => useAssistStore.setState({ resultDeadline: null }));
    expect(shown(tree)).toBeNull();
    // A newer card, and a deadline still named for the older one: not this card's.
    act(() => useAssistStore.setState({
      sessionId: 2,
      message: "Timer set for 5 minutes.",
      resultDeadline: { sessionId: 1, deadline: Date.now() + 10_000, ms: 10_000, kind: "result" },
    }));
    expect(shown(tree)).toBeNull();
  });

  it("is absent on a failed result", () => {
    const tree = render("Couldn't set the timer.", "done");
    act(() => useAssistStore.setState({
      failed: true,
      resultDeadline: { sessionId: 1, deadline: Date.now() + 10_000, ms: 10_000, kind: "result" },
    }));
    expect(shown(tree)).toBeNull();
  });

  it("gives screen readers a stable label, not a per-second live announcement", () => {
    const tree = render("Timer set.", "done");
    act(() => useAssistStore.setState({ resultDeadline: { sessionId: 1, deadline: Date.now() + 8_000, ms: 8_000, kind: "result" } }));
    const label = () => countdown(tree)[0].props.accessibilityLabel;
    const first = label();
    expect(first).toBe("Closes automatically 8 seconds after the result appears");
    expect(countdown(tree)[0].props.accessibilityLiveRegion).toBe("none");
    act(() => {
      jest.advanceTimersByTime(3_000);
    });
    expect(shown(tree)).toBe("Auto-dismiss in 5s");
    expect(label()).toBe(first);
  });
});
