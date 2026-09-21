// Keeping the thing the user is typing in visible above the soft keyboard.
//
// Two pieces, deliberately separated: a hook that says how much of the app the
// keyboard is covering, and a pure function that says where to scroll. The
// second is the arithmetic that can be wrong, so it takes numbers and returns a
// number and is tested on its own.

import { useEffect, useState } from "react";
import { Dimensions, Keyboard, Platform } from "react-native";

/**
 * How many pixels of the app window the soft keyboard is currently covering.
 *
 * Reported as an OVERLAP rather than as the keyboard's own height, and the
 * difference is the whole reason this is a shared hook instead of one line at
 * each call site.
 *
 * MainActivity declares `windowSoftInputMode="adjustResize"`, so in principle
 * Android shrinks the window and the app never has to think about it. In
 * practice it often does not — under edge-to-edge (enforced from API 35) and in
 * the dev client the window keeps its full height and the keyboard is simply
 * drawn over the bottom of it, which is what the chat screen's local copy of
 * this hook was written for. Both worlds are real on different devices and OS
 * versions, and a screen cannot know which one it is in.
 *
 * `windowHeight - keyboardTop` answers that without asking. When the window did
 * not resize it equals the keyboard's height, exactly what the old
 * `endCoordinates.height` returned. When the window DID resize, its bottom edge
 * is already at the top of the keyboard, so the overlap is zero and a caller
 * padding by this value adds nothing — where padding by the keyboard's height
 * would have subtracted the keyboard twice and left a dead band the size of it.
 *
 * iOS listens to the `Will` events so the inset animates with the keyboard
 * rather than snapping after it; Android only emits the `Did` pair.
 */
export function useKeyboardHeight(): number {
  const [height, setHeight] = useState(0);

  useEffect(() => {
    const ios = Platform.OS === "ios";
    const showEvent = ios ? "keyboardWillShow" : "keyboardDidShow";
    const hideEvent = ios ? "keyboardWillHide" : "keyboardDidHide";

    const showSub = Keyboard.addListener(showEvent, (e) => {
      const keyboardTop = e.endCoordinates?.screenY;
      const windowHeight = Dimensions.get("window").height;
      // `screenY` is the only field that locates the keyboard rather than
      // measuring it. Where it is missing (older or stubbed event payloads),
      // fall back to the height — the pre-existing behaviour, and correct on
      // every window that does not resize.
      const overlap =
        typeof keyboardTop === "number"
          ? windowHeight - keyboardTop
          : (e.endCoordinates?.height ?? 0);
      setHeight(Math.max(0, overlap));
    });
    const hideSub = Keyboard.addListener(hideEvent, () => setHeight(0));

    return () => {
      showSub.remove();
      hideSub.remove();
    };
  }, []);

  return height;
}

/** What `revealOffset` needs to know, all of it in content-container pixels. */
export interface RevealInput {
  /** The card's `y` within the scroll content, from its own onLayout. */
  cardTop: number;
  /** The card's measured height — AFTER it expanded into edit mode. */
  cardHeight: number;
  /** The scroll view's own height, which shrinks as the keyboard opens. */
  viewportHeight: number;
  /** The current scroll offset. */
  scrollY: number;
  /** Breathing room to leave between the card and the viewport edge. */
  gap: number;
}

/**
 * Where to scroll so an expanded card is fully visible, or null to stay put.
 *
 * Null rather than "the current offset" on purpose: a caller that scrolls to
 * where it already is still animates, and a card that is comfortably on screen
 * must not twitch when the keyboard's height is re-reported. Requirement 7 —
 * "closing editing should not jump the list somewhere surprising" — is mostly
 * this function declining to move.
 *
 * When the card is off the bottom it is aligned to the BOTTOM of the viewport.
 * That is the half that matters: Save and Cancel live at the foot of the card,
 * and so does the end of the text being typed. A card taller than the viewport
 * therefore keeps its bottom and lets its badge scroll off the top, which is
 * the right trade — the buttons stay reachable.
 */
export function revealOffset({
  cardTop,
  cardHeight,
  viewportHeight,
  scrollY,
  gap,
}: RevealInput): number | null {
  // Layout has not happened yet. Scrolling against a zero-height viewport would
  // slam the list to the top.
  if (viewportHeight <= 0) return null;

  const cardBottom = cardTop + cardHeight;
  const visibleBottom = scrollY + viewportHeight;

  // Clamp to the top of the list, then decline anything that is not actually a
  // move. The top-most card is the case that needs this: it wants `0 - gap`,
  // which clamps to 0, which is where the list already is — and scrolling to
  // where you are still animates.
  const settle = (y: number): number | null => {
    const clamped = Math.max(0, y);
    return clamped === scrollY ? null : clamped;
  };

  if (cardBottom + gap > visibleBottom) {
    return settle(cardBottom + gap - viewportHeight);
  }
  if (cardTop - gap < scrollY) {
    return settle(cardTop - gap);
  }
  return null;
}
