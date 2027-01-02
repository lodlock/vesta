// Settings card: "Look of add-on pages" (brief 090).
// Manages user-imported PTE theme JSON files for add-on pages (Music, Images).

import React, { useEffect, useState } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { LODNARB_PTE_THEME } from "../../lib/music/theme";
import { exportThemeJsonFile, pickThemeJsonFile } from "../../lib/pte-theme/files";
import {
  useAddonThemeStore,
  type ThemeImportPreviewResult,
} from "../../lib/pte-theme/store";
import { t } from "../../lib/strings";
import { colors, radii, spacing, typography } from "../../lib/theme";

type ValidPreview = Extract<ThemeImportPreviewResult, { ok: true }>;

export function AddOnThemeCard() {
  const loaded = useAddonThemeStore((s) => s.loaded);
  const activeTheme = useAddonThemeStore((s) => s.activeTheme);
  const activeThemeId = useAddonThemeStore((s) => s.activeThemeId);
  const themes = useAddonThemeStore((s) => s.themes);
  const warning = useAddonThemeStore((s) => s.warning);
  const notice = useAddonThemeStore((s) => s.notice);
  const noticeTone = useAddonThemeStore((s) => s.noticeTone);
  const hydrate = useAddonThemeStore((s) => s.hydrate);
  const previewThemeImport = useAddonThemeStore((s) => s.previewThemeImport);
  const commitThemeImport = useAddonThemeStore((s) => s.commitThemeImport);
  const selectTheme = useAddonThemeStore((s) => s.selectTheme);
  const removeTheme = useAddonThemeStore((s) => s.removeTheme);
  const restoreDefaultTheme = useAddonThemeStore((s) => s.restoreDefaultTheme);
  const exportActiveThemeJson = useAddonThemeStore((s) => s.exportActiveThemeJson);

  const [preview, setPreview] = useState<ValidPreview | null>(null);
  const [localError, setLocalError] = useState("");
  const [localNotice, setLocalNotice] = useState("");

  useEffect(() => {
    if (!loaded) {
      void hydrate();
    }
  }, [loaded, hydrate]);

  const handleImport = async () => {
    setLocalError("");
    setLocalNotice("");
    const picked = await pickThemeJsonFile();
    if (!picked.ok) {
      if (!picked.cancelled) setLocalError(picked.errorMessage);
      return;
    }
    const checked = previewThemeImport(picked.rawJson);
    if (!checked.ok) {
      setLocalError(checked.errorMessage);
      return;
    }
    setPreview(checked);
  };

  const handleConfirmPreview = async () => {
    if (!preview) return;
    const res = await commitThemeImport(preview.rawJson, {
      activate: true,
      allowReplace: preview.replacesExisting,
    });
    if (res.ok) {
      setPreview(null);
      setLocalError("");
    } else if (res.errorMessage) {
      setLocalError(res.errorMessage);
      setPreview(null);
    }
  };

  const handleExport = async () => {
    setLocalError("");
    setLocalNotice("");
    const json = exportActiveThemeJson();
    const res = await exportThemeJsonFile(json, activeTheme.name);
    if (res.ok) {
      setLocalNotice(t("addonTheme.status.exported"));
    } else if (res.errorMessage) {
      setLocalError(res.errorMessage);
    }
  };

  return (
    <View style={styles.root} testID="addon-theme-card">
      <Text style={styles.title}>{t("addonTheme.sectionTitle")}</Text>
      <Text style={styles.note}>{t("addonTheme.scopeNote")}</Text>
      <Text style={styles.activeRow}>
        {t("addonTheme.activeLabel", { name: activeTheme.name })}
      </Text>

      {warning ? <Text style={styles.warningText}>{warning}</Text> : null}
      {localError ? <Text style={styles.errorText}>{localError}</Text> : null}
      {localNotice ? <Text style={styles.successText}>{localNotice}</Text> : null}
      {!localError && notice ? (
        <Text
          style={
            noticeTone === "danger"
              ? styles.errorText
              : noticeTone === "warning"
                ? styles.warningText
                : styles.successText
          }
        >
          {notice}
        </Text>
      ) : null}

      <View style={styles.buttonRow}>
        <Pressable
          style={styles.btnPrimary}
          accessibilityRole="button"
          testID="addon-theme-import"
          onPress={() => {
            void handleImport();
          }}
        >
          <Text style={styles.btnPrimaryText}>{t("addonTheme.action.import")}</Text>
        </Pressable>
        <Pressable
          style={styles.btnSecondary}
          accessibilityRole="button"
          testID="addon-theme-export"
          onPress={() => {
            void handleExport();
          }}
        >
          <Text style={styles.btnSecondaryText}>{t("addonTheme.action.export")}</Text>
        </Pressable>
        <Pressable
          style={styles.btnSecondary}
          accessibilityRole="button"
          testID="addon-theme-restore"
          onPress={() => {
            setLocalError("");
            setLocalNotice("");
            void restoreDefaultTheme();
          }}
        >
          <Text style={styles.btnSecondaryText}>{t("addonTheme.action.restoreDefault")}</Text>
        </Pressable>
      </View>

      <View style={styles.list}>
        {themes.map((entry) => {
          const isActive = entry.id === activeThemeId;
          const isBuiltin = entry.id === LODNARB_PTE_THEME.id || entry.origin !== "imported";
          const isUsable = entry.usable !== false;
          return (
            <View key={entry.id} style={styles.listRow}>
              <Pressable
                style={[styles.themeChoice, isActive && styles.themeChoiceActive]}
                accessibilityRole="button"
                accessibilityState={{ selected: isActive, disabled: !isUsable }}
                disabled={!isUsable}
                testID={`addon-theme-select-${entry.id}`}
                onPress={() => {
                  setLocalError("");
                  setLocalNotice("");
                  void selectTheme(entry.id);
                }}
              >
                <Text style={[styles.themeName, isActive && styles.themeNameActive]}>
                  {entry.name}
                </Text>
                <Text style={styles.themeOrigin}>
                  {!isUsable
                    ? entry.reason
                      ? `${t("addonTheme.origin.unusable")} · ${entry.reason}`
                      : t("addonTheme.origin.unusable")
                    : isBuiltin
                      ? t("addonTheme.origin.builtin")
                      : t("addonTheme.origin.imported")}
                </Text>
              </Pressable>
              {!isBuiltin ? (
                <Pressable
                  style={styles.btnRemove}
                  accessibilityRole="button"
                  testID={`addon-theme-remove-${entry.id}`}
                  onPress={() => {
                    setLocalError("");
                    setLocalNotice("");
                    void removeTheme(entry.id);
                  }}
                >
                  <Text style={styles.btnRemoveText}>{t("addonTheme.action.remove")}</Text>
                </Pressable>
              ) : null}
            </View>
          );
        })}
      </View>

      <Modal
        visible={preview !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setPreview(null)}
      >
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <ScrollView>
              <Text style={styles.modalTitle}>{t("addonTheme.preview.title")}</Text>
              {preview ? (
                <>
                  <Text style={styles.previewName}>{preview.name}</Text>
                  <Text style={styles.note}>{preview.id}</Text>

                  <View style={[styles.swatchFrame, { backgroundColor: preview.swatches.canvas }]}>
                    <View style={[styles.swatchSurface, { backgroundColor: preview.swatches.surface }]}>
                      <Text style={{ color: preview.swatches.textPrimary, fontSize: 13 }}>
                        {t("addonTheme.preview.sampleText")}
                      </Text>
                      <View style={[styles.swatchButton, { backgroundColor: preview.swatches.accent }]}>
                        <Text style={{ color: preview.swatches.textOnAccent, fontSize: 12, fontWeight: "600" }}>
                          {t("addonTheme.preview.sampleButton")}
                        </Text>
                      </View>
                    </View>
                  </View>

                  {preview.contrastWarnings.length > 0 ? (
                    <Text style={styles.warningText}>
                      {t("addonTheme.preview.contrastWarning", {
                        count: preview.contrastWarnings.length,
                      })}
                    </Text>
                  ) : null}

                  {preview.replacesExisting ? (
                    <Text style={styles.warningText}>
                      {t("addonTheme.preview.replacePrompt", { name: preview.name })}
                    </Text>
                  ) : null}
                </>
              ) : null}
            </ScrollView>

            <View style={styles.modalActions}>
              <Pressable
                style={styles.btnSecondary}
                accessibilityRole="button"
                testID="addon-theme-preview-cancel"
                onPress={() => setPreview(null)}
              >
                <Text style={styles.btnSecondaryText}>{t("addonTheme.action.cancel")}</Text>
              </Pressable>
              <Pressable
                style={styles.btnPrimary}
                accessibilityRole="button"
                testID="addon-theme-preview-apply"
                onPress={() => {
                  void handleConfirmPreview();
                }}
              >
                <Text style={styles.btnPrimaryText}>
                  {preview?.replacesExisting
                    ? t("addonTheme.action.replace")
                    : t("addonTheme.action.apply")}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    marginTop: spacing.md,
    paddingTop: spacing.md,
    borderTopWidth: 1,
    borderTopColor: colors.divider,
    gap: spacing.xs,
  },
  title: {
    ...typography.body,
    fontWeight: "600",
    color: colors.textPrimary,
  },
  note: {
    ...typography.caption,
    color: colors.textSecondary,
  },
  activeRow: {
    ...typography.bodySmall,
    color: colors.textPrimary,
    fontWeight: "500",
  },
  warningText: {
    ...typography.bodySmall,
    color: colors.warning,
  },
  errorText: {
    ...typography.bodySmall,
    color: colors.error,
  },
  successText: {
    ...typography.bodySmall,
    color: colors.success,
  },
  buttonRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: spacing.xs,
    marginTop: spacing.xs,
  },
  btnPrimary: {
    backgroundColor: colors.accent,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    borderRadius: radii.sm,
  },
  btnPrimaryText: {
    ...typography.button,
    color: colors.onAccent,
  },
  btnSecondary: {
    backgroundColor: colors.surfaceMuted,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    borderRadius: radii.sm,
  },
  btnSecondaryText: {
    ...typography.button,
    color: colors.textPrimary,
  },
  list: {
    marginTop: spacing.xs,
    gap: spacing.xs,
  },
  listRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.xs,
  },
  themeChoice: {
    flex: 1,
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    borderRadius: radii.sm,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  themeChoiceActive: {
    borderColor: colors.accent,
    backgroundColor: colors.accentMuted,
  },
  themeName: {
    ...typography.bodySmall,
    color: colors.textPrimary,
  },
  themeNameActive: {
    fontWeight: "700",
  },
  themeOrigin: {
    ...typography.caption,
    color: colors.textMuted,
  },
  btnRemove: {
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    borderRadius: radii.sm,
    borderWidth: 1,
    borderColor: colors.error,
  },
  btnRemoveText: {
    ...typography.caption,
    color: colors.error,
    fontWeight: "600",
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: colors.overlay,
    justifyContent: "center",
    padding: spacing.lg,
  },
  modalCard: {
    backgroundColor: colors.surface,
    borderRadius: radii.md,
    padding: spacing.lg,
    maxHeight: "80%",
    gap: spacing.sm,
  },
  modalTitle: {
    ...typography.body,
    fontWeight: "700",
    color: colors.textPrimary,
  },
  previewName: {
    ...typography.body,
    fontWeight: "600",
    color: colors.textPrimary,
    marginTop: spacing.xs,
  },
  swatchFrame: {
    marginTop: spacing.sm,
    marginBottom: spacing.sm,
    padding: spacing.sm,
    borderRadius: radii.sm,
    borderWidth: 1,
    borderColor: colors.border,
  },
  swatchSurface: {
    padding: spacing.sm,
    borderRadius: radii.sm,
    gap: spacing.xs,
  },
  swatchButton: {
    alignSelf: "flex-start",
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    borderRadius: radii.sm,
  },
  modalActions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: spacing.sm,
    marginTop: spacing.sm,
  },
});
