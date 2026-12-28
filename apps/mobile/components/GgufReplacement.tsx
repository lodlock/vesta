// On a QAIRT bundle in the app without GenieX: the same model as a GGUF, and then the way to
// delete the bundle. Nothing is downloaded or deleted without a question.

import { Alert, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { replacementFor } from "../lib/bigmoe/replacement";
import { formatBytes } from "../lib/models/format";
import type { InstalledModel } from "../lib/models/types";
import { useModelStore } from "../lib/store/model-store";
import { t } from "../lib/strings";
import { colors, radii, spacing, typography } from "../lib/theme";

export function GgufReplacement({ model, onRemove }: { model: InstalledModel; onRemove: (m: InstalledModel) => void }) {
  const installed = useModelStore((s) => s.installed);
  const download = useModelStore((s) => s.downloadFromCatalog);
  const offer = replacementFor(model, installed);
  if (offer.step === "none") return null;
  if (offer.step === "unknown") return <Text style={styles.hint}>{t("bigmoe.replace.unknown")}</Text>;
  const { entry } = offer;
  const names = { model: `${entry.displayName.replace(` ${entry.quant}`, "")} ${entry.quant}`, size: formatBytes(entry.sizeBytesApprox) };
  const ask = () => Alert.alert(t("bigmoe.replace.title"), t("bigmoe.replace.question", names), [
    { text: t("bigmoe.replace.cancel"), style: "cancel" },
    { text: t("bigmoe.replace.download", names), onPress: () => { void download(entry); } },
  ]);
  const button = (label: string, onPress: () => void, testID: string) => (
    <TouchableOpacity accessibilityRole="button" onPress={onPress} style={styles.button} testID={`${testID}-${model.id}`}>
      <Text style={styles.text}>{label}</Text>
    </TouchableOpacity>
  );
  return (
    <View style={styles.box}>
      <Text style={styles.hint}>
        {offer.step === "ready" ? t(offer.added ? "bigmoe.replace.added" : "bigmoe.replace.ready", names)
          : t(offer.step === "download" ? "bigmoe.replace.offer" : "bigmoe.replace.loading", names)}
      </Text>
      {offer.step === "download" && button(t("bigmoe.replace.download", names), ask, "gguf-download")}
      {offer.step === "ready" && button(t("bigmoe.replace.delete"), () => onRemove(model), "bundle-delete")}
    </View>
  );
}

const styles = StyleSheet.create({
  box: { marginTop: spacing.sm, gap: spacing.sm },
  text: { ...typography.bodySmall, color: colors.textPrimary },
  hint: { ...typography.caption, color: colors.textSecondary },
  button: { minHeight: 48, justifyContent: "center", paddingHorizontal: spacing.md, borderWidth: 1,
    borderColor: colors.border, borderRadius: radii.md },
});
