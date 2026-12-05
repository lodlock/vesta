import { ActivityIndicator, Image, StyleSheet, View } from "react-native";
import { colors } from "../lib/theme";
import { PLATFORM } from "../lib/brand";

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
 */
export const SPLASH = {
  image: "./assets/brand/lodnarb-splash-icon.png",
  imageWidth: 240,
  backgroundColor: "#F8F5F0",
} as const;

export function StartupSplash() {
  return (
    <View style={styles.root} testID="startup-splash" accessibilityLabel={`${PLATFORM.productName} is starting`}>
      <Image source={require("../assets/brand/lodnarb-splash-icon.png")} style={styles.mark} />
      {/* Absolutely placed so the mark sits exactly where the native splash drew it. */}
      <View style={styles.indicator} pointerEvents="none">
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
});
