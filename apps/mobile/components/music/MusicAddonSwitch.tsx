// Reusable switch to enable or disable the official Music add-on (Settings and Discover).

import { useEffect, useState } from "react";
import { StyleSheet, Switch, Text, TouchableOpacity, View } from "react-native";
import { useRouter } from "expo-router";
import { useMusicAddonStore } from "../../lib/music/store";
import { t } from "../../lib/strings";
import { colors, radii, spacing, typography } from "../../lib/theme";

export function MusicAddonSwitch() {
  const router = useRouter();
  const loaded = useMusicAddonStore((s) => s.loaded);
  const enabled = useMusicAddonStore((s) => s.config.enabled);
  const engineAvailable = useMusicAddonStore((s) => s.engineAvailable);
  const hydrate = useMusicAddonStore((s) => s.hydrate);
  const setEnabled = useMusicAddonStore((s) => s.setEnabled);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!loaded) {
      hydrate().catch((err) => {
        setError(t("music.addons.saveFailed", { reason: err instanceof Error ? err.message : String(err) }));
      });
    }
  }, [loaded, hydrate]);

  const onToggle = (value: boolean) => {
    setError(null);
    setEnabled(value).catch((err) => {
      setError(t("music.addons.saveFailed", { reason: err instanceof Error ? err.message : String(err) }));
    });
  };

  return (
    <View style={styles.root}>
      <View style={styles.row}>
        <View style={styles.copy}>
          <Text style={styles.title}>{t("music.addons.enable")}</Text>
          <Text style={styles.hint}>
            {engineAvailable ? t("music.addons.enableHint") : t("music.addons.engineMissing")}
          </Text>
        </View>
        <Switch
          value={enabled}
          disabled={!loaded || (!engineAvailable && !enabled)}
          onValueChange={onToggle}
          accessibilityLabel={t("music.addons.enable")}
          testID="music-addon-toggle"
        />
      </View>
      {enabled && engineAvailable ? (
        <TouchableOpacity
          style={styles.openBtn}
          onPress={() => router.navigate("/music")}
          accessibilityRole="button"
          testID="music-addon-open"
        >
          <Text style={styles.openText}>{t("music.addons.openPage")}</Text>
        </TouchableOpacity>
      ) : null}
      {error ? <Text style={styles.error}>{error}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { gap: spacing.sm },
  row: { flexDirection: "row", alignItems: "center", gap: spacing.md },
  copy: { flex: 1, gap: 2 },
  title: { ...typography.body, color: colors.textPrimary, fontWeight: "600" },
  hint: { ...typography.bodySmall, color: colors.textSecondary },
  openBtn: {
    alignSelf: "flex-start",
    backgroundColor: colors.accent,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    borderRadius: radii.sm,
  },
  openText: { ...typography.button, color: colors.onAccent },
  error: { ...typography.bodySmall, color: colors.error },
});
