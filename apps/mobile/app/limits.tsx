// The numbers LODNARB sets, with a field for the user's own.

import { Fragment, useCallback, useEffect, useState } from "react";
import { StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { FormField, KeyboardAwareScrollView } from "../components/KeyboardAwareForm";
import { LIMIT_NAMES, LIMITS, loadLimits, ownLimit, parseLimit, saveLimit, type LimitName } from "../lib/limits";
import { ACTIONS, loadLowMemoryAction, saveLowMemoryAction, useLowMemory } from "../lib/low-memory/choice";
import { ModelMemory } from "../components/ModelMemory";
import { NpuWindowCard } from "../components/NpuWindowCard";
import { t } from "../lib/strings";
import { colors, spacing, typography } from "../lib/theme";

const count = (n: number) => n.toLocaleString("en-US");

/** The memory for a model has a slider of its own. */
type Typed = Exclude<LimitName, "modelMemoryMib">;

function Row({ name }: { name: Typed }) {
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

function LowMemoryChoice() {
  const action = useLowMemory((s) => s.action);
  const [failed, setFailed] = useState(false);
  return (
    <View style={styles.row} accessibilityRole="radiogroup">
      <Text style={styles.text}>{t("lowMemory.action")}</Text>
      {ACTIONS.map((a) => (
        <TouchableOpacity key={a} style={[styles.choice, a === action && styles.chosen]} accessibilityRole="radio"
          accessibilityState={{ selected: a === action }} testID={`low-memory-${a}`}
          onPress={() => { saveLowMemoryAction(a).then(() => setFailed(false), () => setFailed(true)); }}>
          <Text style={styles.text}>{t(`lowMemory.action.${a}`)}</Text>
        </TouchableOpacity>
      ))}
      {failed && <Text style={styles.warning}>{t("limits.notSaved")}</Text>}
    </View>
  );
}

export default function LimitsScreen() {
  const [ready, setReady] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const load = useCallback(() => {
    void Promise.all([loadLimits(), loadLowMemoryAction()]).then(
      () => { setLoadError(null); setReady(true); },
      (err: unknown) => {
        setLoadError(err instanceof Error ? err.message : String(err));
      },
    );
  }, []);
  useEffect(() => {
    let alive = true;
    void Promise.all([loadLimits(), loadLowMemoryAction()]).then(
      () => { if (alive) { setLoadError(null); setReady(true); } },
      (err: unknown) => {
        if (alive) setLoadError(err instanceof Error ? err.message : String(err));
      },
    );
    return () => { alive = false; };
  }, []);
  if (loadError !== null) {
    return (
      <View style={[styles.screen, styles.content]}>
        <Text style={styles.warning} testID="limits-error">
          {t("limits.loadFailed", { reason: loadError })}
        </Text>
        <TouchableOpacity
          style={styles.reset}
          accessibilityRole="button"
          onPress={load}
          testID="limits-retry"
        >
          <Text style={styles.link}>{t("common.retry")}</Text>
        </TouchableOpacity>
      </View>
    );
  }
  if (!ready) return <View style={styles.screen} />;
  return (
    <KeyboardAwareScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Text style={styles.text}>{t("limits.intro")}</Text>
      {LIMIT_NAMES.map((name) => (
        <Fragment key={name}>
          {name === "modelMemoryMib" ? <><ModelMemory /><NpuWindowCard /></> : <Row name={name} />}
          {name === "memorySecondMb" && <LowMemoryChoice />}
        </Fragment>
      ))}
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
  choice: { minHeight: 48, justifyContent: "center", paddingHorizontal: spacing.md, borderWidth: 1, borderRadius: 8, borderColor: colors.border },
  chosen: { borderColor: colors.accent, borderWidth: 2 },
  reset: { minHeight: 48, justifyContent: "center", alignSelf: "flex-start" },
});
