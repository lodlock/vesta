import { useEffect, useState } from "react";
import { StyleSheet, Switch, Text, View } from "react-native";
import { backgroundMemoriesOn, setBackgroundMemories } from "../../lib/orchestrator/background-work";
import { t } from "../../lib/strings";
import { colors, spacing, typography } from "../../lib/theme";

export function BackgroundMemories() {
  /** Null until it was read: a switch must not show a state nobody knows. */
  const [on, setOn] = useState<boolean | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    backgroundMemoriesOn().then((value) => { if (alive) setOn(value); }, () => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, []);
  const change = (next: boolean) => {
    setBackgroundMemories(next).then(() => { setOn(next); setFailed(false); }, () => setFailed(true));
  };
  return (
    <View style={styles.row}>
      <View style={styles.info}>
        <Text style={styles.title}>{t("background.title")}</Text>
        <Text style={styles.hint}>{t("background.hint")}</Text>
        {failed && <Text style={styles.hint}>{t("background.notSaved")}</Text>}
      </View>
      <Switch value={on ?? false} disabled={on === null} onValueChange={change} testID="background-memories"
        accessibilityLabel={t("background.title")} trackColor={{ false: colors.disabled, true: colors.accent }} />
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", gap: spacing.md, marginTop: spacing.md },
  info: { flex: 1, gap: spacing.xs },
  title: { ...typography.body, fontWeight: "600", color: colors.textPrimary },
  hint: { ...typography.caption, color: colors.textSecondary },
});
