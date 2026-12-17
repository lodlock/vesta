import { useEffect, useState } from "react";
import { ActivityIndicator, Image, StyleSheet, Text, View } from "react-native";
import { colors, spacing } from "../lib/theme";
import { PLATFORM } from "../lib/brand";
import { nextBackronym } from "../lib/backronyms";

/**
 * What the app shows while `init()` runs on a cold launch (docs/BUGS.md #101).
 *
 * The native splash (expo-splash-screen, app.json) is dismissed on React's first
 * frame, and init can take seconds after that. This used to be a bare spinner, so
 * the dragon flashed for a fraction of a second and then disappeared. This screen
 * continues the native splash exactly — same image, same 240 dp width, same
 * background, centred — and adds a small activity indicator below it. It is
 * shown only while initialization is genuinely running: nothing here waits.
 *
 * `SPLASH` must match the expo-splash-screen entry in app.json; a test checks it.
 *
 * The loading line (G01 round 2) is one draw from the same persisted backronym
 * shuffle bag the empty chat uses (lib/backronyms.ts), so it never repeats the
 * line shown next. It appears when the draw resolves — the draw waits for the
 * database init is opening anyway — and if init finishes first, it simply never
 * appears. Nothing waits for it; the native splash is untouched.
 */
export const SPLASH = {
  image: "./assets/brand/lodnarb-splash-icon.png",
  imageWidth: 240,
  backgroundColor: "#F8F5F0",
} as const;

export function StartupSplash() {
  const [line, setLine] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    nextBackronym()
      .then((l) => {
        if (live) setLine(l);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);

  return (
    <View style={styles.root} testID="startup-splash" accessibilityLabel={`${PLATFORM.productName} is starting`}>
      <Image source={require("../assets/brand/lodnarb-splash-icon.png")} style={styles.mark} />
      {/* Absolutely placed so the mark sits exactly where the native splash drew it. */}
      <View style={styles.indicator} pointerEvents="none">
        {line !== null && (
          <Text style={styles.line} testID="startup-backronym">
            {line}
          </Text>
        )}
        <ActivityIndicator size="small" color={colors.accent} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: SPLASH.backgroundColor,
    justifyContent: "center",
    alignItems: "center",
  },
  mark: {
    width: SPLASH.imageWidth,
    height: SPLASH.imageWidth,
    resizeMode: "contain",
  },
  indicator: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: "22%",
    alignItems: "center",
  },
  // Same voice as the empty chat's backronym line (app/(shell)/index.tsx emptySubtitle).
  line: {
    color: colors.textMuted,
    fontSize: 15,
    fontStyle: "italic",
    textAlign: "center",
    paddingHorizontal: spacing.lg,
    marginBottom: spacing.md,
  },
});
