// On the card of a model that is too large for the engine it is on: why LODNARB did not load it,
// and what to do instead. The offer itself is the BigMoE button on the same card.

import { useEffect, useState } from "react";
import { Alert, StyleSheet, Text } from "react-native";
import { previewRegistration, registrationOffer } from "../lib/bigmoe/registration";
import { formatBytes } from "../lib/models/format";
import { tooLargeForMemory, wholeModelBytes } from "../lib/models/memory-fit";
import type { InstalledModel } from "../lib/models/types";
import { isBigMoeBuild } from "../lib/native/bigmoe";
import { useModelStore } from "../lib/store/model-store";
import { t } from "../lib/strings";
import { colors, spacing, typography } from "../lib/theme";

export function MemoryFit({ model }: { model: InstalledModel }) {
  const installed = useModelStore((s) => s.installed);
  const totalRamMb = useModelStore((s) => s.caps?.totalRamMb);
  const tooLarge = model.state === "ready" && tooLargeForMemory(model, installed, totalRamMb);
  const offer = tooLarge ? registrationOffer(model, installed, isBigMoeBuild()).show : "none";
  const [expert, setExpert] = useState<boolean | null>(null);
  useEffect(() => {
    if (offer !== "action") return;
    let alive = true;
    previewRegistration(model.id)
      .then((plan) => { if (alive) setExpert(plan.ok && !plan.dense); })
      .catch(() => { if (alive) setExpert(false); });
    return () => { alive = false; };
  }, [offer, model.id]);
  if (!tooLarge) return null;
  const advice = offer === "already" ? t("models.fit.useBigMoe")
    : offer === "takeover" ? t("models.fit.offerTakeover")
    : offer === "action" && expert === null ? null
    : offer === "action" && expert ? t("models.fit.offerBigMoe") : t("models.fit.smaller");
  const size = formatBytes(wholeModelBytes(model, installed) ?? model.sizeBytes);
  return <Text style={styles.hint}>{[t("models.fit.tooLarge", { size }), advice].filter(Boolean).join(" ")}</Text>;
}

/** "Use" on such a model asks first; on any other it loads at once. */
export function useWithMemoryQuestion(model: InstalledModel, load: () => void): () => void {
  const tooLarge = useModelStore((s) => tooLargeForMemory(model, s.installed, s.caps?.totalRamMb));
  return () => {
    if (!tooLarge) return load();
    Alert.alert(t("models.fit.askTitle"), t("models.fit.askBody", { model: model.displayName }), [
      { text: t("models.fit.leave"), style: "cancel" },
      { text: t("models.fit.loadAnyway"), onPress: load },
    ]);
  };
}

const styles = StyleSheet.create({
  hint: { ...typography.caption, color: colors.textSecondary, marginTop: spacing.xs },
});
