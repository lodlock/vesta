// The arithmetic behind "keep the thing I am typing in above the keyboard".
//
// This is the half of the fix that can be silently wrong, so it is tested as
// numbers rather than through a rendered screen. The case that motivated all of
// it is `the bottom-most card is reachable` below: on device, tapping Edit on a
// memory near the end of the list opened the keyboard over the editor and no
// amount of scrolling could expose it again, because the scroll view kept its
// full height underneath the keyboard and its travel ended before the card did.

import React, { useEffect } from "react";
import renderer, { act } from "react-test-renderer";
import { Dimensions, Keyboard, Platform } from "react-native";
import { revealOffset, useKeyboardHeight } from "../keyboard";

describe("revealOffset", () => {
  const base = { viewportHeight: 400, scrollY: 0, gap: 16 };

  test("does nothing before layout has happened", () => {
    // A zero-height viewport is "not measured yet", not "nothing is visible".
    // Scrolling against it would slam the list to the top on first render.
    expect(
      revealOffset({ ...base, viewportHeight: 0, cardTop: 900, cardHeight: 100 }),
    ).toBeNull();
  });

  test("does nothing when the card is already comfortably in view", () => {
    expect(revealOffset({ ...base, cardTop: 50, cardHeight: 100 })).toBeNull();
  });

  test("scrolls down just enough to clear a card hanging off the bottom", () => {
    // Card occupies 350..550; viewport shows 0..400. Bottom + gap = 566, so the
    // list must travel 166 to put the card's foot 16 above the fold.
    expect(revealOffset({ ...base, cardTop: 350, cardHeight: 200 })).toBe(166);
  });

  test("scrolls up when the card is off the top", () => {
    expect(
      revealOffset({ ...base, scrollY: 500, cardTop: 450, cardHeight: 100 }),
    ).toBe(434);
  });

  test("declines to scroll to where the list already is", () => {
    // The top-most card asks for `0 - gap`, which clamps to 0 — and the list
    // is at 0. Returning it would animate a move of nothing every time the
    // first memory is edited.
    expect(revealOffset({ ...base, cardTop: 0, cardHeight: 220 })).toBeNull();
  });

  test("never returns a negative offset", () => {
    expect(
      revealOffset({ ...base, scrollY: 10, cardTop: 5, cardHeight: 50 }),
    ).toBe(0);
  });

  test("a card taller than the viewport keeps its BOTTOM visible", () => {
    // Save and Cancel live at the foot of the card, and so does the end of the
    // text being typed. Showing the top instead would look tidier and leave
    // the buttons under the keyboard, which is the bug.
    const offset = revealOffset({ ...base, cardTop: 100, cardHeight: 600 })!;
    const cardBottom = 100 + 600;
    expect(offset + base.viewportHeight).toBe(cardBottom + base.gap);
  });

  test("the gap is respected exactly, not approximately", () => {
    const offset = revealOffset({ ...base, cardTop: 380, cardHeight: 100 })!;
    const visibleBottom = offset + base.viewportHeight;
    expect(visibleBottom - (380 + 100)).toBe(16);
  });

  describe("the bottom-most card is reachable", () => {
    // The regression case. A scroll view can only travel
    // `contentHeight - viewportHeight`; if revealing the last card asks for
    // more than that, the platform clamps and the card stays under the
    // keyboard — which is exactly what made one memory impossible to edit.
    //
    // The screen's contract is that the content container's bottom padding is
    // at least REVEAL_GAP, which is what makes the ask satisfiable.
    const CONTENT_BOTTOM_PADDING = 24; // styles.content paddingBottom
    const GAP = 16; // REVEAL_GAP

    test.each([
      ["keyboard closed", 700],
      ["keyboard open", 380],
      ["a short keyboard-squeezed viewport", 240],
    ])("%s", (_label, viewportHeight) => {
      const cardTop = 1800;
      const cardHeight = 220; // expanded into edit mode
      const contentHeight = cardTop + cardHeight + CONTENT_BOTTOM_PADDING;
      const maxOffset = contentHeight - viewportHeight;

      const offset = revealOffset({
        cardTop,
        cardHeight,
        viewportHeight,
        scrollY: 0,
        gap: GAP,
      })!;

      expect(offset).not.toBeNull();
      // The ask is inside what the list can actually do...
      expect(offset).toBeLessThanOrEqual(maxOffset);
      // ...and once there, the whole card — Save and Cancel included — is above
      // the fold rather than behind the keys.
      expect(cardTop + cardHeight).toBeLessThanOrEqual(offset + viewportHeight);
    });

    test("would be unreachable if the content padding were smaller than the gap", () => {
      // Pins WHY styles.content keeps paddingBottom >= REVEAL_GAP. With no
      // padding the reveal asks past the end of the scroll and the platform
      // clamps, leaving the card short of clear.
      const cardTop = 1800;
      const cardHeight = 220;
      const viewportHeight = 380;
      const contentHeight = cardTop + cardHeight; // no bottom padding
      const maxOffset = contentHeight - viewportHeight;
      const offset = revealOffset({
        cardTop,
        cardHeight,
        viewportHeight,
        scrollY: 0,
        gap: GAP,
      })!;
      expect(offset).toBeGreaterThan(maxOffset);
    });
  });
});

describe("useKeyboardHeight", () => {
  let handlers: Record<string, (e: unknown) => void>;
  let seen: number;

  // Renders nothing: the hook's value is the whole subject, and a host element
  // here would only add a way for the test to fail for unrelated reasons.
  function Probe({ onValue }: { onValue: (n: number) => void }) {
    const height = useKeyboardHeight();
    useEffect(() => {
      onValue(height);
    }, [height, onValue]);
    return null;
  }

  async function mount() {
    await act(async () => {
      renderer.create(<Probe onValue={(n) => (seen = n)} />);
    });
  }

  // The hook picks its event pair by platform — iOS gets the `Will` events so
  // the inset animates with the keyboard, Android only emits the `Did` pair.
  // Tests drive whichever pair was actually registered, so this file asserts
  // behaviour on the platform it is running as rather than hard-coding one.
  async function fire(kind: "show" | "hide", payload: unknown) {
    const name = Object.keys(handlers).find((k) =>
      k.toLowerCase().endsWith(kind),
    );
    if (!name) throw new Error(`no ${kind} listener registered`);
    await act(async () => {
      handlers[name](payload);
    });
  }

  beforeEach(() => {
    handlers = {};
    seen = -1;
    jest
      .spyOn(Keyboard, "addListener")
      .mockImplementation((event, cb) => {
        handlers[event] = cb as unknown as (e: unknown) => void;
        return { remove: jest.fn() } as never;
      });
    jest.spyOn(Dimensions, "get").mockReturnValue({
      height: 800,
      width: 400,
      scale: 2,
      fontScale: 2,
    });
  });

  afterEach(() => jest.restoreAllMocks());

  test("starts at zero", async () => {
    await mount();
    expect(seen).toBe(0);
  });

  test("subscribes to the event pair its platform actually emits", async () => {
    await mount();
    const expected =
      Platform.OS === "ios"
        ? ["keyboardWillShow", "keyboardWillHide"]
        : ["keyboardDidShow", "keyboardDidHide"];
    expect(Object.keys(handlers).sort()).toEqual([...expected].sort());
  });

  test("reports how much of the window the keyboard covers", async () => {
    await mount();
    // 800-tall window, keyboard top at 500 → it covers the bottom 300.
    await fire("show", { endCoordinates: { screenY: 500, height: 300 } });
    expect(seen).toBe(300);
  });

  test("reports zero when the window already resized above the keyboard", async () => {
    // adjustResize did its job: the window bottom IS the keyboard top. Padding
    // by the keyboard's own height here would subtract it twice and leave a
    // dead band the size of the keyboard.
    await mount();
    await fire("show", { endCoordinates: { screenY: 800, height: 300 } });
    expect(seen).toBe(0);
  });

  test("falls back to the keyboard's height when it reports no position", async () => {
    await mount();
    await fire("show", { endCoordinates: { height: 275 } });
    expect(seen).toBe(275);
  });

  test("never reports a negative overlap", async () => {
    await mount();
    await fire("show", { endCoordinates: { screenY: 900, height: 300 } });
    expect(seen).toBe(0);
  });

  test("returns to zero when the keyboard goes away", async () => {
    await mount();
    await fire("show", { endCoordinates: { screenY: 500, height: 300 } });
    await fire("hide", {});
    expect(seen).toBe(0);
  });
});
