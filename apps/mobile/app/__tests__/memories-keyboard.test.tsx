// Keeping the edited memory above the keyboard.
//
// The device bug this locks: tapping Edit on a memory far down the list opened
// the keyboard over the editor, and the list could not be scrolled far enough
// to bring it back. The screen was a bare ScrollView with no keyboard
// awareness, so it kept its full height underneath the keyboard — its travel
// ended where the content ended, which was already behind the keys. One
// memory ("comparative differences in sizes between woodchucks and badgers,
// and beavers, and capybaras") was literally uneditable.
//
// react-test-renderer performs no layout, so these tests supply the
// measurements the platform would: the scroll view's height, each card's
// position and height, and the keyboard's overlap. Those four numbers are
// exactly what the screen consumes, so driving them by hand exercises the real
// wiring rather than a mock of it.
//
// The arithmetic itself lives in lib/ui/keyboard and is tested there.

import React from "react";
import renderer, {
  act,
  type ReactTestInstance,
  type ReactTestRenderer,
} from "react-test-renderer";
import {
  Alert,
  Dimensions,
  Keyboard,
  ScrollView,
  StyleSheet,
} from "react-native";
import MemoriesScreen from "../memories";

const mockEdit = jest.fn(async (_id: string, content: string) => content.trim());
const mockForget = jest.fn(async (_id: string) => {});
let mockMemories: unknown[] = [];

jest.mock("../../lib/orchestrator/memory-manager", () => ({
  listMemories: jest.fn(async () => mockMemories),
  editMemory: (...a: unknown[]) => mockEdit(...(a as [string, string])),
  forgetMemory: (...a: unknown[]) => mockForget(...(a as [string])),
  EmptyMemoryError: class EmptyMemoryError extends Error {},
  MemoryTooLongError: class MemoryTooLongError extends Error {},
  MEMORY_CONTENT_MAX: 500,
}));

jest.mock("../../lib/store/chat-store", () => ({
  useChatStore: (selector: (s: unknown) => unknown) =>
    selector({ language: "en" }),
}));

function memory(over: Record<string, unknown>) {
  return {
    id: "m1",
    category: "topic_interest",
    content: "the user is interested in badgers",
    sourceMessageId: null,
    confidence: 1,
    accessCount: 0,
    createdAt: Date.UTC(2026, 2, 12),
    lastAccessed: Date.UTC(2026, 2, 12),
    sourceConversationId: null,
    sourceConversationTitle: null,
    sourceText: null,
    sourceCreatedAt: null,
    ...over,
  };
}

function allText(tree: ReactTestRenderer): string {
  const collect = (node: unknown): string[] => {
    if (typeof node === "string") return [node];
    if (Array.isArray(node)) return node.flatMap(collect);
    if (node && typeof node === "object" && "children" in (node as object)) {
      return collect((node as { children: unknown }).children);
    }
    return [];
  };
  return collect(tree.toJSON()).join(" | ");
}

async function render(): Promise<ReactTestRenderer> {
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = renderer.create(<MemoriesScreen />);
  });
  return tree;
}

async function press(node: ReactTestInstance): Promise<void> {
  await act(async () => {
    node.props.onPress();
  });
}

// ── Stand-ins for the layout pass ──────────────────────────────────────

/** Height of a collapsed card, and of one expanded into edit mode. */
const COLLAPSED = 150;
const EXPANDED = 220;
const CARD_GAP = 10;
/** styles.content paddingBottom, and REVEAL_GAP, from the screen. */
const CONTENT_BOTTOM_PADDING = 24;
const GAP = 16;

function scrollViewOf(tree: ReactTestRenderer) {
  return tree.root.findByType(ScrollView);
}

async function layoutViewport(tree: ReactTestRenderer, height: number) {
  await act(async () => {
    scrollViewOf(tree).props.onLayout({
      nativeEvent: { layout: { x: 0, y: 0, width: 400, height } },
    });
  });
}

async function layoutCard(
  tree: ReactTestRenderer,
  id: string,
  top: number,
  height: number,
) {
  const card = tree.root
    .findAllByProps({ testID: `memory-${id}` })
    .find((n) => typeof n.props.onLayout === "function")!;
  await act(async () => {
    card.props.onLayout({
      nativeEvent: { layout: { x: 0, y: top, width: 400, height } },
    });
  });
}

/** Lay every visible card out end to end, collapsed, from the top. */
async function layoutAll(tree: ReactTestRenderer, ids: string[]) {
  let top = 0;
  for (const id of ids) {
    await layoutCard(tree, id, top, COLLAPSED);
    top += COLLAPSED + CARD_GAP;
  }
  return top - CARD_GAP;
}

function cardTop(index: number): number {
  return index * (COLLAPSED + CARD_GAP);
}

describe("keeping the edited card above the keyboard", () => {
  let scrollTo: jest.SpyInstance;
  let keyboard: Record<string, (e: unknown) => void>;

  /** Where the last scrollTo asked the list to go, or null if it never did. */
  const lastScrollY = (): number | null => {
    const calls = scrollTo.mock.calls;
    if (calls.length === 0) return null;
    return (calls[calls.length - 1][0] as { y: number }).y;
  };

  beforeEach(() => {
    jest.clearAllMocks();
    scrollTo = jest
      .spyOn(ScrollView.prototype, "scrollTo")
      .mockImplementation(() => {});
    keyboard = {};
    jest
      .spyOn(Keyboard, "addListener")
      .mockImplementation((event, cb) => {
        keyboard[event] = cb as unknown as (e: unknown) => void;
        return { remove: jest.fn() } as never;
      });
    jest.spyOn(Dimensions, "get").mockReturnValue({
      height: 800,
      width: 400,
      scale: 2,
      fontScale: 2,
    });
    mockMemories = ["m1", "m2", "m3", "m4", "m5"].map((id, i) =>
      memory({ id, content: `memory number ${i + 1}` }),
    );
  });

  afterEach(() => jest.restoreAllMocks());

  function keyboardEvent(kind: "show" | "hide") {
    const name = Object.keys(keyboard).find((k) =>
      k.toLowerCase().endsWith(kind),
    );
    if (!name) throw new Error(`no keyboard ${kind} listener registered`);
    return keyboard[name];
  }

  /** Raise the keyboard, then shrink the viewport the way the frame padding does. */
  async function openKeyboard(
    tree: ReactTestRenderer,
    overlap: number,
    viewportAfter: number,
  ) {
    await act(async () => {
      keyboardEvent("show")({
        endCoordinates: { screenY: 800 - overlap, height: overlap },
      });
    });
    await layoutViewport(tree, viewportAfter);
  }

  test("the first visible card needs no scrolling at all", async () => {
    const tree = await render();
    await layoutViewport(tree, 600);
    await layoutAll(tree, ["m1", "m2", "m3", "m4", "m5"]);

    await press(tree.root.findByProps({ testID: "memory-edit-m1" }));
    await layoutCard(tree, "m1", cardTop(0), EXPANDED);

    // Already fully on screen — moving would be the surprise, not the fix.
    expect(lastScrollY()).toBeNull();
  });

  test("a middle card below the fold is brought up", async () => {
    const tree = await render();
    await layoutViewport(tree, 400);
    await layoutAll(tree, ["m1", "m2", "m3", "m4", "m5"]);

    await press(tree.root.findByProps({ testID: "memory-edit-m3" }));
    await layoutCard(tree, "m3", cardTop(2), EXPANDED);

    // Card occupies 320..540 in a 400-tall viewport: its foot ends up GAP
    // above the fold.
    expect(lastScrollY()).toBe(cardTop(2) + EXPANDED + GAP - 400);
  });

  test("the BOTTOM-most card is brought fully into view — the device bug", async () => {
    const tree = await render();
    await layoutViewport(tree, 400);
    const collapsedEnd = await layoutAll(tree, ["m1", "m2", "m3", "m4", "m5"]);

    await press(tree.root.findByProps({ testID: "memory-edit-m5" }));
    await layoutCard(tree, "m5", cardTop(4), EXPANDED);
    // ...and then the keyboard arrives and takes 300px of the viewport.
    await openKeyboard(tree, 300, 100);

    const offset = lastScrollY()!;
    const viewport = 100;
    const cardBottom = cardTop(4) + EXPANDED;

    // The whole card — Save and Cancel with it — ends up above the fold.
    expect(cardBottom).toBeLessThanOrEqual(offset + viewport);

    // And the ask is inside what the list can actually travel, which is the
    // half that was impossible before: the content grew by the card's
    // expansion plus the container's bottom padding, while the viewport shrank
    // by the keyboard's overlap. Ask for more than this and the platform
    // clamps, which is exactly how the card used to stay hidden.
    const contentHeight =
      collapsedEnd + (EXPANDED - COLLAPSED) + CONTENT_BOTTOM_PADDING;
    expect(offset).toBeLessThanOrEqual(contentHeight - viewport);
  });

  test("the keyboard opening re-reveals a card that was fine before it", async () => {
    const tree = await render();
    await layoutViewport(tree, 600);
    await layoutAll(tree, ["m1", "m2", "m3", "m4", "m5"]);

    await press(tree.root.findByProps({ testID: "memory-edit-m3" }));
    await layoutCard(tree, "m3", cardTop(2), EXPANDED);
    // 320..540 fits inside 600 — nothing to do yet.
    expect(lastScrollY()).toBeNull();

    // Now the keyboard takes half the screen. The card did not move, the
    // window did — and no card's onLayout fires for that.
    await openKeyboard(tree, 300, 300);
    expect(lastScrollY()).toBe(cardTop(2) + EXPANDED + GAP - 300);
  });

  test("the frame is padded by the keyboard's overlap, so the list can travel further", async () => {
    const tree = await render();
    await layoutViewport(tree, 600);
    await layoutAll(tree, ["m1", "m2", "m3", "m4", "m5"]);

    const before = tree.root.findByProps({ testID: "memory-screen" });
    expect(StyleSheet.flatten(before.props.style).paddingBottom).toBe(0);

    await openKeyboard(tree, 300, 300);
    const after = tree.root.findByProps({ testID: "memory-screen" });
    expect(StyleSheet.flatten(after.props.style).paddingBottom).toBe(300);
  });

  test("Save and Cancel take the FIRST tap while the keyboard is up", async () => {
    // Without keyboardShouldPersistTaps the first press is swallowed to
    // dismiss the keyboard, and the button needs pressing twice.
    const tree = await render();
    expect(scrollViewOf(tree).props.keyboardShouldPersistTaps).toBe("handled");
  });

  test("dragging the list does not dismiss the keyboard", async () => {
    // Manual scrolling with the keyboard open is the user's fallback, and it
    // is worthless if the drag blurs the field being edited.
    const tree = await render();
    const dismiss = scrollViewOf(tree).props.keyboardDismissMode;
    expect(dismiss === undefined || dismiss === "none").toBe(true);
  });

  test("manual scrolling is tracked, so a later reveal starts from where the user is", async () => {
    const tree = await render();
    await layoutViewport(tree, 400);
    await layoutAll(tree, ["m1", "m2", "m3", "m4", "m5"]);

    // The user drags the list down themselves.
    await act(async () => {
      scrollViewOf(tree).props.onScroll({
        nativeEvent: { contentOffset: { y: 400 } },
      });
    });

    // m3 sits at 320..540 against a visible 400..800: it is off the TOP now,
    // so the reveal goes up rather than down.
    await press(tree.root.findByProps({ testID: "memory-edit-m3" }));
    await layoutCard(tree, "m3", cardTop(2), EXPANDED);
    expect(lastScrollY()).toBe(cardTop(2) - GAP);
  });

  test("editing a lower card while a filter is active still reveals it", async () => {
    mockMemories = [
      memory({ id: "p1", category: "preference", content: "coffee black" }),
      memory({ id: "f1", category: "fact", content: "lives in Turin" }),
      memory({ id: "f2", category: "fact", content: "works from home" }),
      memory({ id: "f3", category: "fact", content: "speaks Italian" }),
    ];
    const tree = await render();
    await layoutViewport(tree, 400);
    await press(tree.root.findByProps({ testID: "memory-filter-fact" }));
    // Filtering re-lays the list out: the three facts now start at the top.
    await layoutAll(tree, ["f1", "f2", "f3"]);

    await press(tree.root.findByProps({ testID: "memory-edit-f3" }));
    await layoutCard(tree, "f3", cardTop(2), EXPANDED);

    expect(lastScrollY()).toBe(cardTop(2) + EXPANDED + GAP - 400);
    // ...and the filter is still doing its job.
    expect(allText(tree)).not.toContain("coffee black");
  });

  test("cancelling restores the normal row and moves the list nowhere", async () => {
    const tree = await render();
    await layoutViewport(tree, 400);
    await layoutAll(tree, ["m1", "m2", "m3", "m4", "m5"]);

    await press(tree.root.findByProps({ testID: "memory-edit-m5" }));
    await layoutCard(tree, "m5", cardTop(4), EXPANDED);
    const afterReveal = scrollTo.mock.calls.length;

    await press(tree.root.findByProps({ testID: "memory-cancel-m5" }));
    await layoutCard(tree, "m5", cardTop(4), COLLAPSED);
    await act(async () => {
      keyboardEvent("hide")({});
    });
    await layoutViewport(tree, 400);

    // The row is an ordinary card again...
    expect(tree.root.findAllByProps({ testID: "memory-input-m5" })).toHaveLength(
      0,
    );
    expect(allText(tree)).toContain("memory number 5");
    // ...and nothing scrolled on the way out. Leaving the list where the user
    // left it is the whole of "do not jump somewhere surprising".
    expect(scrollTo.mock.calls.length).toBe(afterReveal);
  });

  test("saving from a revealed bottom card still persists the edit", async () => {
    const tree = await render();
    await layoutViewport(tree, 400);
    await layoutAll(tree, ["m1", "m2", "m3", "m4", "m5"]);

    await press(tree.root.findByProps({ testID: "memory-edit-m5" }));
    await layoutCard(tree, "m5", cardTop(4), EXPANDED);
    await openKeyboard(tree, 300, 100);

    await act(async () => {
      tree.root
        .findByProps({ testID: "memory-input-m5" })
        .props.onChangeText("corrected at the bottom of the list");
    });
    await press(tree.root.findByProps({ testID: "memory-save-m5" }));

    expect(mockEdit).toHaveBeenCalledWith(
      "m5",
      "corrected at the bottom of the list", false,
    );
  });

  test("a deleted card's position is forgotten, so nothing scrolls to a ghost", async () => {
    const tree = await render();
    await layoutViewport(tree, 400);
    await layoutAll(tree, ["m1", "m2", "m3", "m4", "m5"]);

    // The list comes back without m5.
    mockMemories = ["m1", "m2", "m3", "m4"].map((id, i) =>
      memory({ id, content: `memory number ${i + 1}` }),
    );
    let buttons: { style?: string; onPress?: () => void }[] = [];
    const alert = jest.spyOn(Alert, "alert").mockImplementation((_t, _m, b) => {
      buttons = (b ?? []) as typeof buttons;
    });
    await press(tree.root.findByProps({ testID: "memory-delete-m5" }));
    await act(async () => {
      buttons.find((b) => b.style === "destructive")!.onPress?.();
    });
    alert.mockRestore();

    scrollTo.mockClear();
    // Editing something else must not consult the dead card's old geometry.
    await press(tree.root.findByProps({ testID: "memory-edit-m4" }));
    await layoutCard(tree, "m4", cardTop(3), EXPANDED);
    expect(lastScrollY()).toBe(cardTop(3) + EXPANDED + GAP - 400);
  });
});
