// Whether the chat moves with an answer while it is written (lib/chat/follow.ts).

import { useEffect, useState } from "react";
import { StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { FOLLOW, loadFollow, saveFollow, useFollow } from "../lib/chat/follow";
import { t } from "../lib/strings";
import { colors, radii, spacing, typography } from "../lib/theme";

export function FollowChoice() {
  const follow = useFollow((s) => s.follow);
  const [failed, setFailed] = useState(false);
  useEffect(() => { loadFollow().catch(() => {}); }, []);
  return (
    <View style={styles.list} accessibilityRole="radiogroup">
      {FOLLOW.map((f) => (
        <TouchableOpacity key={f} style={[styles.choice, f === follow && styles.chosen]} accessibilityRole="radio"
          accessibilityState={{ selected: f === follow }} testID={`follow-${f}`}
          onPress={() => { saveFollow(f).then(() => setFailed(false), () => setFailed(true)); }}>
          <Text style={styles.text}>{t(`follow.${f}`)}</Text>
        </TouchableOpacity>
      ))}
      <Text style={styles.hint}>{t("follow.hint")}</Text>
      {failed && <Text style={styles.error}>{t("follow.notSaved")}</Text>}
    </View>
  );
}

const styles = StyleSheet.create({
  list: { gap: spacing.sm },
  text: { ...typography.bodySmall, color: colors.textPrimary },
  hint: { ...typography.caption, color: colors.textSecondary },
  error: { ...typography.caption, color: colors.error },
  choice: { minHeight: 48, justifyContent: "center", paddingHorizontal: spacing.md, borderWidth: 1, borderRadius: radii.md, borderColor: colors.border },
  chosen: { borderColor: colors.accent, backgroundColor: colors.accentMuted },
});
