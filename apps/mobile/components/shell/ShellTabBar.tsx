// The shell's bottom bar. LODNARB's own rather than the navigator's, for three reasons: which
// destinations it shows depends on the saved layout, not on which routes exist; it leaves the
// layout completely while the keyboard is open, so the composer's own keyboard padding
// (lib/ui/keyboard.ts) stays correct; and its labels stay whole at large text.
//
// Every tab label is one word, so a label may not wrap: at the largest font size "Workspace"
// used to break mid-word (BUGS.md #139). Each label is one line that shrinks to fit its tab
// instead; at ordinary sizes nothing changes, because a label that fits is not shrunk.

import { useEffect, useState } from "react";
import { Keyboard, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { BAR, DESTINATIONS, type CoreDestinationId, type ShellRoute } from "../../lib/navigation/destinations";
import { destinationTitle } from "../../lib/navigation/strings";
import { useShellStore } from "../../lib/navigation/shell-store";
import { useChatStore } from "../../lib/store/chat-store";
import { colors, spacing } from "../../lib/theme";

// Text glyphs, as the headers use: no icon library is installed. U+FE0E keeps them monochrome.
const GLYPH: Partial<Record<CoreDestinationId, string>> = {
  "core.home": "⌂",
  "core.assistant": "✦",
  "core.create": "+",
  "core.library": "≡",
  "core.manage": "⚙︎",
};

function useKeyboardOpen(): boolean {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const ios = Platform.OS === "ios";
    const show = Keyboard.addListener(ios ? "keyboardWillShow" : "keyboardDidShow", () => setOpen(true));
    const hide = Keyboard.addListener(ios ? "keyboardWillHide" : "keyboardDidHide", () => setOpen(false));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);
  return open;
}

export function ShellTabBar({
  current,
  bottomInset,
  onSelect,
}: {
  /** The shell route in front, which may be one this layout's bar does not show. */
  current: string;
  bottomInset: number;
  onSelect: (route: ShellRoute) => void;
}) {
  const layout = useShellStore((s) => s.layout);
  const language = useChatStore((s) => s.language);
  if (useKeyboardOpen()) return null;

  return (
    <View style={[styles.bar, { paddingBottom: bottomInset }]} accessibilityRole="tablist" testID="shell-bar">
      {BAR[layout].map((id) => {
        const { route } = DESTINATIONS[id];
        if (!route) return null;
        const selected = route === current;
        return (
          <Pressable
            key={id}
            style={styles.item}
            onPress={() => onSelect(route)}
            android_ripple={{ color: colors.accentSoft }}
            accessibilityRole="tab"
            accessibilityState={{ selected }}
            accessibilityLabel={destinationTitle(id, layout, language)}
            testID={`shell-tab-${route}`}
          >
            <View style={[styles.pill, selected && styles.pillOn]}>
              <Text style={[styles.glyph, selected && styles.on]} allowFontScaling={false}>
                {GLYPH[id]}
              </Text>
            </View>
            <Text
              style={[styles.label, selected && styles.on]}
              maxFontSizeMultiplier={1.6}
              numberOfLines={1}
              adjustsFontSizeToFit
              testID={`shell-tab-label-${route}`}
            >
              {destinationTitle(id, layout, language)}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: "row",
    backgroundColor: colors.surface,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
  },
  item: { flex: 1, minHeight: 56, alignItems: "center", justifyContent: "center", paddingVertical: spacing.xs },
  pill: { minWidth: 48, height: 28, borderRadius: 14, alignItems: "center", justifyContent: "center" },
  pillOn: { backgroundColor: colors.accentSoft },
  glyph: { fontSize: 18, lineHeight: 24, color: colors.textSecondary },
  label: { fontSize: 12, fontWeight: "600", color: colors.textSecondary, textAlign: "center" },
  on: { color: colors.accent },
});
