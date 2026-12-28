// The numbers LODNARB sets, with a field for the user's own.

import { useEffect, useState } from "react";
import { StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { FormField, KeyboardAwareScrollView } from "../components/KeyboardAwareForm";
import { LIMIT_NAMES, LIMITS, loadLimits, ownLimit, parseLimit, saveLimit, type LimitName } from "../lib/limits";
import { t } from "../lib/strings";
import { colors, spacing, typography } from "../lib/theme";

const count = (n: number) => n.toLocaleString("en-US");

function Row({ name }: { name: LimitName }) {
  const { standard, min, usual } = LIMITS[name];
  const [text, setText] = useState(String(ownLimit(name) ?? ""));
  const [error, setError] = useState(false);
  const typed = parseLimit(name, text);
  const save = (next: string) => {
    setText(next);
    const value = parseLimit(name, next);
    if (value === null && next.trim() !== "") return;
    saveLimit(name, value ?? undefined).then(() => setError(false), () => setError(true));
  };
  return (
    <View style={styles.row}>
      <FormField label={t(`limits.name.${name}`)} value={text} onChangeText={save} keyboardType="number-pad"
        placeholder={name === "npuThreads" ? t("compute.automatic") : count(standard)} helper={t(`limits.help.${name}`)}
        error={error ? t("limits.notSaved") : text.trim() !== "" && typed === null ? t("limits.min", { min: count(min) }) : null}
        testID={`limit-${name}`} />
      {typed !== null && typed > usual && (
        <Text style={styles.warning} testID={`limit-warning-${name}`}>{t(`limits.risk.${name}`, { usual: count(usual) })}</Text>
      )}
      {text !== "" && (
        <TouchableOpacity onPress={() => save("")} style={styles.reset} accessibilityRole="button" testID={`limit-reset-${name}`}>
          <Text style={styles.link}>{t("limits.restore")}</Text>
        </TouchableOpacity>
      )}
    </View>
  );
}

export default function LimitsScreen() {
  const [ready, setReady] = useState(false);
  useEffect(() => { void loadLimits().then(() => setReady(true)); }, []);
  if (!ready) return <View style={styles.screen} />;
  return (
    <KeyboardAwareScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Text style={styles.text}>{t("limits.intro")}</Text>
      {LIMIT_NAMES.map((name) => <Row key={name} name={name} />)}
    </KeyboardAwareScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: spacing.lg, gap: spacing.lg },
  row: { gap: spacing.xs },
  text: { ...typography.body, color: colors.textPrimary },
  warning: { ...typography.caption, color: colors.warning },
  link: { ...typography.button, color: colors.accent },
  reset: { minHeight: 48, justifyContent: "center", alignSelf: "flex-start" },
});
