// How much memory a model may use: a slider up to what this phone can spare, and whether Android may
// close other apps for it.

import { useEffect, useRef, useState } from "react";
import { StyleSheet, Switch, Text, TouchableOpacity, View, type GestureResponderEvent } from "react-native";
import { loadKeepApps, saveKeepApps } from "../lib/bigmoe/settings";
import { gigabytes } from "../lib/bigmoe/memory";
import { mostForNpu } from "../lib/bigmoe/npu-memory";
import { phoneMemory } from "../lib/bigmoe/npu-memory-device";
import { ownLimit, saveLimit } from "../lib/limits";
import { t } from "../lib/strings";
import { colors, radii, spacing, typography } from "../lib/theme";
import { saveOrRevert } from "../lib/ui/save-or-revert";

const MIB = 1024 * 1024;
const STEP = 256;
/** The engine's smallest cache of experts. */
const LEAST = 1536;
/** Below this, models of a usual size get little. A choice, not a measurement. */
const LOW = 3072;
/** Where the phone does not say how much it has. */
const UNKNOWN_MOST = 8192;

const size = (mib: number) => gigabytes(mib * MIB);

export function ModelMemory() {
  const [most, setMost] = useState<number | null>(null);
  const [own, setOwn] = useState<number | null>(ownLimit("modelMemoryMib") ?? null);
  const [keep, setKeep] = useState(false);
  const [width, setWidth] = useState(0);
  const [failed, setFailed] = useState(false);
  const dragStartRef = useRef<number | null>(null);
  useEffect(() => {
    let alive = true;
    void Promise.all([phoneMemory().catch(() => null), loadKeepApps().catch(() => false)]).then(([total, apps]) => {
      if (!alive) return;
      setMost(total ? Math.max(LEAST + STEP, Math.floor(mostForNpu(total) / MIB / STEP) * STEP) : UNKNOWN_MOST);
      setKeep(apps);
    });
    return () => { alive = false; };
  }, []);
  if (most === null) return null;

  const value = Math.min(own ?? most, most);
  const within = (mib: number) => Math.min(most, Math.max(LEAST, Math.round(mib / STEP) * STEP));
  const save = (next: number | null, previous: number | null = own) => {
    void saveOrRevert({
      previous,
      next,
      apply: setOwn,
      persist: (v) => saveLimit("modelMemoryMib", v ?? undefined),
      onSuccess: () => setFailed(false),
      onError: () => setFailed(true),
    });
  };
  const at = (e: GestureResponderEvent) => within(LEAST + (e.nativeEvent.locationX / (width || 1)) * (most - LEAST));
  const step = (by: number) => save(within(value + by));
  const label = own === null ? t("memory.model.automatic", { most: size(most) }) : t("memory.model.own", { size: size(value) });
  const filled = `${((value - LEAST) / (most - LEAST)) * 100}%` as const;
  return (
    <View style={styles.card}>
      <Text style={styles.title}>{t("memory.model.title")}</Text>
      <Text style={styles.hint}>{t("memory.model.help")}</Text>
      <Text style={styles.text} accessibilityLiveRegion="polite">{label}</Text>
      <View style={styles.row}>
        <TouchableOpacity accessibilityRole="button" accessibilityLabel={t("memory.model.less")} onPress={() => step(-STEP)}
          style={styles.button} testID="model-memory-less"><Text style={styles.text}>−</Text></TouchableOpacity>
        <View style={styles.touch} testID="model-memory-slider" accessible accessibilityRole="adjustable"
          accessibilityLabel={t("memory.model.title")} accessibilityValue={{ text: label }}
          accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
          onAccessibilityAction={(e) => step(e.nativeEvent.actionName === "increment" ? STEP : -STEP)}
          onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
          onStartShouldSetResponder={() => true} onResponderTerminationRequest={() => false}
          onResponderGrant={(e) => { dragStartRef.current = own; setOwn(at(e)); }}
          onResponderMove={(e) => setOwn(at(e))}
          onResponderRelease={(e) => { const prev = dragStartRef.current; dragStartRef.current = null; save(at(e), prev); }}>
          <View style={styles.track} pointerEvents="none"><View style={[styles.filled, { width: filled }]} /></View>
        </View>
        <TouchableOpacity accessibilityRole="button" accessibilityLabel={t("memory.model.more")} onPress={() => step(STEP)}
          style={styles.button} testID="model-memory-more"><Text style={styles.text}>+</Text></TouchableOpacity>
      </View>
      {own !== null && value < LOW && <Text style={styles.warning}>{t("memory.model.low")}</Text>}
      {failed && <Text style={styles.warning}>{t("limits.notSaved")}</Text>}
      {own !== null && (
        <TouchableOpacity accessibilityRole="button" onPress={() => save(null)} style={styles.reset} testID="model-memory-reset">
          <Text style={styles.link}>{t("limits.restore")}</Text>
        </TouchableOpacity>
      )}
      <View style={styles.row}>
        <View style={styles.grow}>
          <Text style={styles.text}>{t("memory.model.keepApps")}</Text>
          <Text style={styles.hint}>{t("memory.model.keepAppsHelp")}</Text>
        </View>
        <Switch value={keep} accessibilityLabel={t("memory.model.keepApps")} testID="model-memory-keep-apps"
          onValueChange={(on) => {
            void saveOrRevert({
              previous: keep,
              next: on,
              apply: setKeep,
              persist: saveKeepApps,
              onSuccess: () => setFailed(false),
              onError: () => setFailed(true),
            });
          }} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { gap: spacing.sm },
  title: { ...typography.body, fontWeight: "600", color: colors.textPrimary },
  text: { ...typography.body, color: colors.textPrimary },
  hint: { ...typography.caption, color: colors.textSecondary },
  warning: { ...typography.caption, color: colors.warning },
  row: { flexDirection: "row", alignItems: "center", gap: spacing.md },
  grow: { flex: 1 },
  button: { width: 48, height: 48, alignItems: "center", justifyContent: "center", borderWidth: 1, borderColor: colors.border, borderRadius: radii.md },
  touch: { flex: 1, height: 48, justifyContent: "center" },
  track: { height: 8, borderRadius: radii.full, backgroundColor: colors.border, overflow: "hidden" },
  filled: { height: 8, backgroundColor: colors.accent },
  reset: { minHeight: 48, justifyContent: "center", alignSelf: "flex-start" },
  link: { ...typography.button, color: colors.accent },
});
