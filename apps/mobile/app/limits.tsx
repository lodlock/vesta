// The numbers LODNARB sets, with a field for the user's own.

import { Fragment, useCallback, useEffect, useState } from "react";
import { StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { FormField, KeyboardAwareScrollView } from "../components/KeyboardAwareForm";
import { LIMIT_NAMES, LIMITS, ownLimit, parseLimit, reloadLimits, saveLimit, type LimitName } from "../lib/limits";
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

function LowMemoryChoice({
  loadError,
  onRetry,
}: {
  loadError: string | null;
  onRetry: () => void;
}) {
  const action = useLowMemory((s) => s.action);
  const [failed, setFailed] = useState(false);
  if (loadError !== null) {
    return (
      <View style={styles.row}>
        <Text style={styles.text}>{t("lowMemory.action")}</Text>
        <Text style={styles.warning} testID="low-memory-error">
          {t("lowMemory.loadFailed", { reason: loadError })}
        </Text>
        <TouchableOpacity
          style={styles.reset}
          accessibilityRole="button"
          onPress={onRetry}
          testID="low-memory-retry"
        >
          <Text style={styles.link}>{t("common.retry")}</Text>
        </TouchableOpacity>
      </View>
    );
  }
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
  const [lowMemoryError, setLowMemoryError] = useState<string | null>(null);
  const loadLowMemory = useCallback(() => {
    void loadLowMemoryAction().then(
      () => setLowMemoryError(null),
      (err: unknown) => {
        setLowMemoryError(err instanceof Error ? err.message : String(err));
      },
    );
  }, []);
  const load = useCallback(() => {
    void Promise.allSettled([reloadLimits(), loadLowMemoryAction()]).then(([limitsRes, lowRes]) => {
      if (limitsRes.status === "rejected") {
        setLoadError(limitsRes.reason instanceof Error ? limitsRes.reason.message : String(limitsRes.reason));
      } else {
        setLoadError(null);
        setReady(true);
      }
      if (lowRes.status === "rejected") {
        setLowMemoryError(lowRes.reason instanceof Error ? lowRes.reason.message : String(lowRes.reason));
      } else {
        setLowMemoryError(null);
      }
    });
  }, []);
  useEffect(() => {
    let alive = true;
    void Promise.allSettled([reloadLimits(), loadLowMemoryAction()]).then(([limitsRes, lowRes]) => {
      if (!alive) return;
      if (limitsRes.status === "rejected") {
        setLoadError(limitsRes.reason instanceof Error ? limitsRes.reason.message : String(limitsRes.reason));
      } else {
        setLoadError(null);
        setReady(true);
      }
      if (lowRes.status === "rejected") {
        setLowMemoryError(lowRes.reason instanceof Error ? lowRes.reason.message : String(lowRes.reason));
      } else {
        setLowMemoryError(null);
      }
    });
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
          {name === "memorySecondMb" && (
            <LowMemoryChoice loadError={lowMemoryError} onRetry={loadLowMemory} />
          )}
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
