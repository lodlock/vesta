// The test of the NPU's memory: offered once on the Models screen, and always there in Limits.

import { useCallback, useEffect, useState } from "react";
import { Alert, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { modelInMemory } from "../lib/bigmoe/exclusive";
import { gigabytes } from "../lib/bigmoe/memory";
import { ASSUMED_WINDOW_BYTES } from "../lib/bigmoe/npu-memory";
import { loadWindowState, runWindowTest, skipWindowTest, type WindowResult, type WindowState } from "../lib/bigmoe/window-test";
import { t } from "../lib/strings";
import { colors, radii, spacing, typography } from "../lib/theme";

const assumed = () => gigabytes(ASSUMED_WINDOW_BYTES);

function resultText({ outcome, windowBytes, at }: WindowResult): string {
  const date = new Date(at).toLocaleDateString("en-GB");
  if (outcome === "measured") return t("npuWindow.measured", { size: gigabytes(windowBytes ?? 0), date, assumed: assumed() });
  if (outcome === "atLeast") return t("npuWindow.atLeast", { size: gigabytes(windowBytes ?? 0), date, assumed: assumed() });
  return t("npuWindow.notMeasured", { reason: t(`npuWindow.why.${outcome}`), date, assumed: assumed() });
}

/** Resolves to true when nothing is loaded, or the user agrees that it is closed. */
export function mayCloseModel(title: string): Promise<boolean> {
  if (!modelInMemory()) return Promise.resolve(true);
  return new Promise((resolve) => Alert.alert(title, t("phoneTest.close"), [
    { text: t("bigmoe.replace.cancel"), style: "cancel", onPress: () => resolve(false) },
    { text: t("phoneTest.closeYes"), onPress: () => resolve(true) },
  ], { cancelable: true, onDismiss: () => resolve(false) }));
}

/** `offer`: shown only until the user has tested or declined. */
export function NpuWindowCard({ offer = false }: { offer?: boolean }) {
  const [state, setState] = useState<WindowState | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const fail = (err: unknown) => setError(err instanceof Error ? err.message : String(err));
  const reload = useCallback(() => {
    let alive = true;
    loadWindowState().then(
      (s) => {
        if (alive) {
          setReadError(null);
          setState(s);
        }
      },
      (err: unknown) => {
        if (alive) setReadError(err instanceof Error ? err.message : String(err));
      },
    );
    return () => { alive = false; };
  }, []);
  useEffect(() => reload(), [reload]);
  if (readError !== null && !state) {
    return (
      <View style={styles.card} testID="npu-window-error">
        <Text style={styles.title}>{t("npuWindow.title")}</Text>
        <Text style={styles.error}>{t("npuWindow.loadFailed", { reason: readError })}</Text>
        <View style={styles.row}>
          <TouchableOpacity
            accessibilityRole="button"
            onPress={() => { setReadError(null); reload(); }}
            style={styles.button}
            testID="npu-window-retry"
          >
            <Text style={styles.text}>{t("common.retry")}</Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  }
  if (!state?.possible || (offer && !state.offer && !busy && !done)) return null;
  const run = async () => {
    if (busy || !(await mayCloseModel(t("npuWindow.title")))) return;
    setBusy(true);
    setError(null);
    try {
      await runWindowTest();
      setDone(true);
    } catch (err) {
      fail(err);
    }
    await loadWindowState().then(setState, fail);
    setBusy(false);
  };
  const skip = () => { skipWindowTest().then(() => setState({ ...state, offer: false })).catch(fail); };
  return (
    <View style={styles.card} testID="npu-window">
      <Text style={styles.title}>{t("npuWindow.title")}</Text>
      <Text style={styles.hint}>{t("npuWindow.body")}</Text>
      <Text style={styles.text} accessibilityLiveRegion="polite">
        {busy ? t("npuWindow.running") : state.last ? resultText(state.last) : t("npuWindow.never", { assumed: assumed() })}
      </Text>
      {!busy && state.outdated && <Text style={styles.hint}>{t("npuWindow.outdated")}</Text>}
      {error && <Text style={styles.error}>{error}</Text>}
      <View style={styles.row}>
        {offer && state.offer && (
          <TouchableOpacity accessibilityRole="button" disabled={busy} onPress={skip} style={styles.button} testID="npu-window-skip">
            <Text style={styles.text}>{t("phoneTest.notNow")}</Text>
          </TouchableOpacity>
        )}
        <TouchableOpacity accessibilityRole="button" disabled={busy} accessibilityState={{ disabled: busy }} onPress={() => void run()}
          style={[styles.button, busy && styles.disabled]} testID="npu-window-run">
          <Text style={styles.text}>{t(state.last ? "npuWindow.again" : "npuWindow.run")}</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { gap: spacing.sm, padding: spacing.md, borderWidth: 1, borderColor: colors.border, borderRadius: radii.md, backgroundColor: colors.surface },
  title: { ...typography.body, fontWeight: "600", color: colors.textPrimary },
  text: { ...typography.bodySmall, color: colors.textPrimary },
  hint: { ...typography.caption, color: colors.textSecondary },
  error: { ...typography.caption, color: colors.error },
  row: { flexDirection: "row", justifyContent: "flex-end", gap: spacing.sm },
  button: { minHeight: 48, justifyContent: "center", paddingHorizontal: spacing.md, borderWidth: 1, borderColor: colors.border, borderRadius: radii.md },
  disabled: { opacity: 0.5 },
});
