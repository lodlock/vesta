// "Test this model" on the card of an ordinary model: what it will do, how far it is, what it found.

import { Alert, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { computeLabel } from "../lib/bigmoe/compute";
import { modelInMemory } from "../lib/bigmoe/exclusive";
import type { Fits } from "../lib/bigmoe/fits";
import { gigabytes } from "../lib/bigmoe/memory";
import { expectedMinutes, runModelTest, RUN_LIMIT_MINUTES, stopModelTest, TEST_LIMIT_MINUTES, useModelTest, type ModelTestState, type TestedWay } from "../lib/bigmoe/model-test";
import { speedLine } from "../lib/bigmoe/speed-line";
import type { InstalledModel } from "../lib/models/types";
import { t } from "../lib/strings";
import { colors, radii, spacing, typography } from "../lib/theme";

function wayText({ compute, outcome, reason, seen, at, lowestFree, fromC, toC }: TestedWay): string {
  const mode = computeLabel(compute);
  if (!seen) return outcome === "time" ? t("modelTest.time", { mode, minutes: RUN_LIMIT_MINUTES }) : t("modelTest.failed", { mode, reason: reason ?? "" });
  return [
    speedLine(compute, { ...seen, at }),
    outcome === "careful" && t("modelTest.careful"),
    outcome === "short" && t("modelTest.short"),
    lowestFree !== null && t("modelTest.free", { size: gigabytes(lowestFree) }),
    fromC !== null && toC !== null && t("modelTest.heat", { from: fromC.toFixed(0), to: toC.toFixed(0) }),
  ].filter(Boolean).join(" ");
}

function endText({ best, kept, ways, error }: ModelTestState): string {
  if (error) return error;
  if (!best) return t(ways.length > 0 ? "modelTest.none" : "modelTest.stopped");
  const today = ways.some((w) => w.compute === best && w.seen && !w.seen.lasting);
  return `${t(kept ? "modelTest.best" : today ? "modelTest.bestToday" : "modelTest.bestOnly", { mode: computeLabel(best) })} ${t("modelTest.note")}`;
}

/** `reason`: why this model cannot run on the NPU here at all, or null. */
export function ModelTest({ model, fits, reason, disabled, onDone }: {
  model: InstalledModel;
  fits: Fits;
  reason: string | null;
  disabled: boolean;
  onDone: () => void;
}) {
  const test = useModelTest();
  const mine = test?.modelId === model.id ? test : null;
  const off = disabled || reason !== null || !!test?.running;
  const ask = () => {
    const minutes = expectedMinutes(fits);
    const body = [
      t("modelTest.body", { model: model.displayName }),
      minutes === null ? t("modelTest.most", { minutes: TEST_LIMIT_MINUTES }) : t("modelTest.takes", { minutes }),
      modelInMemory() && t("phoneTest.close"),
    ].filter(Boolean).join(" ");
    Alert.alert(t("modelTest.run"), body, [
      { text: t("phoneTest.notNow"), style: "cancel" },
      { text: t("modelTest.start"), onPress: () => void runModelTest(model).then(onDone) },
    ]);
  };
  return (
    <View style={styles.box}>
      {mine?.running ? (
        <>
          <Text style={styles.hint} accessibilityLiveRegion="polite">
            {mine.stopping ? t("modelTest.stopping") : mine.now ? t("modelTest.now", { step: mine.now.step, mode: computeLabel(mine.now.compute) }) : "..."}
          </Text>
          <TouchableOpacity accessibilityRole="button" disabled={mine.stopping} accessibilityState={{ disabled: mine.stopping }} onPress={stopModelTest}
            style={[styles.button, mine.stopping && styles.disabled]} testID={`model-test-stop-${model.id}`}>
            <Text style={styles.text}>{t("modelTest.stop")}</Text>
          </TouchableOpacity>
        </>
      ) : (
        <>
          <TouchableOpacity accessibilityRole="button" disabled={off} accessibilityState={{ disabled: off }} onPress={ask}
            style={[styles.button, off && styles.disabled]} testID={`model-test-${model.id}`}>
            <Text style={styles.text}>{t("modelTest.run")}</Text>
          </TouchableOpacity>
          <Text style={styles.hint}>{reason ?? t("modelTest.hint")}</Text>
        </>
      )}
      {mine?.ways.map((way, i) => <Text key={i} style={styles.hint}>{wayText(way)}</Text>)}
      {mine && !mine.running && <Text style={styles.text} testID={`model-test-result-${model.id}`}>{endText(mine)}</Text>}
    </View>
  );
}

const styles = StyleSheet.create({
  box: { gap: spacing.sm },
  text: { ...typography.bodySmall, color: colors.textPrimary },
  hint: { ...typography.caption, color: colors.textSecondary },
  button: { minHeight: 48, justifyContent: "center", paddingHorizontal: spacing.md, borderWidth: 1, borderColor: colors.border, borderRadius: radii.md },
  disabled: { opacity: 0.5 },
});
