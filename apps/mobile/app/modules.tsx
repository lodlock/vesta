// H5: Modules management page.
// Install .lodmod from a file (with H4 warning + SHA-256 for unsigned/unknown key),
// list installed modules with version/size/state/licence, go back, remove, and manage models needed.

import React, { useEffect } from "react";
import { Alert, ScrollView, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import * as DocumentPicker from "expo-document-picker";
import { useRouter } from "expo-router";
import { listInstalledModules } from "../lib/engine-modules/registry";
import { useModuleHostStore } from "../lib/engine-modules/store";
import { formatBytes } from "../lib/models/format";
import { t } from "../lib/strings";
import { colors, radii, spacing, typography } from "../lib/theme";

export default function ModulesScreen() {
  const router = useRouter();
  const load = useModuleHostStore((s) => s.load);
  const workerAvailable = useModuleHostStore((s) => s.workerAvailable);
  const registry = useModuleHostStore((s) => s.registry);
  const pending = useModuleHostStore((s) => s.pendingInspection);
  const busy = useModuleHostStore((s) => s.busyMessage);
  const lastError = useModuleHostStore((s) => s.lastError);
  const modelStates = useModuleHostStore((s) => s.modelStates);
  const inspectPackageUri = useModuleHostStore((s) => s.inspectPackageUri);
  const clearPendingInspection = useModuleHostStore((s) => s.clearPendingInspection);
  const confirmInstallPending = useModuleHostStore((s) => s.confirmInstallPending);
  const rollback = useModuleHostStore((s) => s.rollback);
  const remove = useModuleHostStore((s) => s.remove);
  const importModelFile = useModuleHostStore((s) => s.importModelFile);
  const startModelDownload = useModuleHostStore((s) => s.startModelDownload);
  const cancelModelDownload = useModuleHostStore((s) => s.cancelModelDownload);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!pending) return;
    if (!pending.requiresWarning) {
      void confirmInstallPending(false).then((res) => {
        if (res.ok) {
          Alert.alert(t("modules.title"), t("modules.installSuccess", {
            id: pending.manifest.id,
            version: pending.manifest.version,
          }));
        } else {
          Alert.alert(t("modules.title"), t("modules.installRolledBack", { reason: res.error ?? "" }));
        }
      });
      return;
    }
    const trustLabel = pending.trustState === "unsigned"
      ? t("modules.state.unsigned")
      : t("modules.state.untrusted");
    Alert.alert(
      t("modules.warning.title"),
      t("modules.warning.body", { state: trustLabel, sha256: pending.packageSha256 }),
      [
        { text: t("modules.cancel"), style: "cancel", onPress: () => clearPendingInspection() },
        {
          text: t("modules.warning.install"),
          style: "destructive",
          onPress: () => {
            void confirmInstallPending(true).then((res) => {
              if (res.ok) {
                Alert.alert(t("modules.title"), t("modules.installSuccess", {
                  id: pending.manifest.id,
                  version: pending.manifest.version,
                }));
              } else {
                Alert.alert(t("modules.title"), t("modules.installRolledBack", { reason: res.error ?? "" }));
              }
            });
          },
        },
      ],
      { cancelable: true, onDismiss: () => clearPendingInspection() },
    );
  }, [pending, clearPendingInspection, confirmInstallPending]);

  const handlePickModule = async () => {
    const pick = await DocumentPicker.getDocumentAsync({ copyToCacheDirectory: true });
    if (pick.canceled || !pick.assets?.[0]?.uri) return;
    await inspectPackageUri(pick.assets[0].uri);
  };

  const modules = listInstalledModules(registry);

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Text style={styles.subtitle}>{t("modules.subtitle")}</Text>

      {!workerAvailable ? (
        <View style={styles.card}>
          <Text style={styles.muted}>{t("modules.hostUnavailable")}</Text>
        </View>
      ) : null}

      <View style={styles.row}>
        <TouchableOpacity
          style={styles.primaryBtn}
          onPress={() => void handlePickModule()}
          disabled={busy !== null}
          testID="modules-install-btn"
        >
          <Text style={styles.primaryBtnText}>{t("modules.install")}</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={styles.secondaryBtn}
          onPress={() => router.navigate("/images")}
          testID="modules-open-images-btn"
        >
          <Text style={styles.secondaryBtnText}>{t("modules.openImages")}</Text>
        </TouchableOpacity>
      </View>

      {lastError ? (
        <View style={styles.errorCard}>
          <Text style={styles.errorText}>{t("modules.installFailed", { reason: lastError })}</Text>
        </View>
      ) : null}

      {modules.length === 0 ? (
        <View style={styles.card}>
          <Text style={styles.muted}>{t("modules.empty")}</Text>
        </View>
      ) : (
        modules.map((entry) => {
          const active = entry.currentVersion ? entry.versions[entry.currentVersion] : null;
          if (!active) return null;
          return (
            <View key={entry.id} style={styles.card} testID={`module-card-${entry.id}`}>
              <Text style={styles.title}>{entry.id}</Text>
              <Text style={styles.body}>{t("modules.version", { version: active.version })}</Text>
              <Text style={styles.body}>{t("modules.size", { size: formatBytes(active.sizeBytes) })}</Text>
              <Text style={styles.body}>{t("modules.license", { license: active.licenseSpdx })}</Text>
              <Text style={styles.muted}>
                {t("modules.state.active")} · {active.trustState === "signed_trusted"
                  ? t("modules.state.trusted")
                  : active.trustState === "unsigned"
                    ? t("modules.state.unsigned")
                    : t("modules.state.untrusted")}
              </Text>
              {entry.previousVersion ? (
                <Text style={styles.muted}>{t("modules.previousVersion", { version: entry.previousVersion })}</Text>
              ) : null}

              <View style={styles.row}>
                {entry.previousVersion ? (
                  <TouchableOpacity
                    style={styles.secondaryBtn}
                    onPress={() => void rollback(entry.id)}
                    disabled={busy !== null}
                  >
                    <Text style={styles.secondaryBtnText}>
                      {t("modules.rollback", { version: entry.previousVersion })}
                    </Text>
                  </TouchableOpacity>
                ) : null}
                <TouchableOpacity
                  style={styles.dangerBtn}
                  onPress={() => {
                    if (active.modelsNeeded.length > 0) {
                      Alert.alert(
                        t("modules.removeTitle"),
                        t("modules.removeModelsPrompt", { id: entry.id, version: active.version }),
                        [
                          { text: t("modules.cancel"), style: "cancel" },
                          {
                            text: t("modules.removeKeepModels"),
                            onPress: () => void remove(entry.id, undefined, { removeModels: false }),
                          },
                          {
                            text: t("modules.removeDeleteModels"),
                            style: "destructive",
                            onPress: () => void remove(entry.id, undefined, { removeModels: true }),
                          },
                        ],
                      );
                    } else {
                      Alert.alert(
                        t("modules.removeTitle"),
                        t("modules.removeBody", { id: entry.id, version: active.version }),
                        [
                          { text: t("modules.cancel"), style: "cancel" },
                          {
                            text: t("modules.remove"),
                            style: "destructive",
                            onPress: () => void remove(entry.id, undefined, { removeModels: false }),
                          },
                        ],
                      );
                    }
                  }}
                  disabled={busy !== null}
                >
                  <Text style={styles.dangerBtnText}>{t("modules.remove")}</Text>
                </TouchableOpacity>
              </View>

              {active.modelsNeeded.length > 0 ? (
                <View style={styles.modelsBox}>
                  <Text style={styles.sectionTitle}>{t("modules.models.title")}</Text>
                  {active.modelsNeeded.map((m) => {
                    const st = modelStates[m.id] ?? { status: "missing", bytesWritten: 0, totalBytes: m.sizeBytes };
                    const pct = st.totalBytes > 0 ? Math.min(100, Math.round((st.bytesWritten / st.totalBytes) * 100)) : 0;
                    return (
                      <View key={m.id} style={styles.modelRow}>
                        <Text style={styles.body}>{m.label ?? m.fileName}</Text>
                        <Text style={styles.muted}>
                          {formatBytes(m.sizeBytes)} · {t("modules.models.license", { license: m.licenseSpdx })}
                        </Text>
                        {st.status === "installed" ? (
                          <Text style={styles.okText}>{t("modules.models.installed")}</Text>
                        ) : st.status === "downloading" ? (
                          <>
                            <Text style={styles.muted}>
                              {t("modules.models.progress", {
                                percent: pct,
                                done: formatBytes(st.bytesWritten),
                                total: formatBytes(st.totalBytes),
                              })}
                            </Text>
                            <TouchableOpacity style={styles.secondaryBtn} onPress={() => void cancelModelDownload(m)}>
                              <Text style={styles.secondaryBtnText}>{t("modules.models.cancel")}</Text>
                            </TouchableOpacity>
                          </>
                        ) : (
                          <View style={styles.row}>
                            <TouchableOpacity
                              style={styles.secondaryBtn}
                              onPress={async () => {
                                const pick = await DocumentPicker.getDocumentAsync({ copyToCacheDirectory: true });
                                if (!pick.canceled && pick.assets?.[0]?.uri) {
                                  await importModelFile(m, pick.assets[0].uri);
                                }
                              }}
                            >
                              <Text style={styles.secondaryBtnText}>{t("modules.models.import")}</Text>
                            </TouchableOpacity>
                            <TouchableOpacity
                              style={styles.primaryBtn}
                              onPress={() => void startModelDownload(m)}
                            >
                              <Text style={styles.primaryBtnText}>
                                {st.status === "paused" ? t("modules.models.resume") : t("modules.models.download")}
                              </Text>
                            </TouchableOpacity>
                          </View>
                        )}
                        {st.error ? (
                          <Text style={styles.errorText}>{t("modules.models.failed", { reason: st.error })}</Text>
                        ) : null}
                      </View>
                    );
                  })}
                </View>
              ) : null}
            </View>
          );
        })
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: spacing.lg, gap: spacing.md },
  subtitle: { ...typography.bodySmall, color: colors.textSecondary },
  card: {
    backgroundColor: colors.surface,
    borderRadius: radii.md,
    padding: spacing.md,
    gap: spacing.xs,
    borderWidth: 1,
    borderColor: colors.border,
  },
  errorCard: {
    backgroundColor: colors.surface,
    borderRadius: radii.md,
    padding: spacing.md,
    borderWidth: 1,
    borderColor: colors.error,
  },
  title: { ...typography.body, color: colors.textPrimary, fontWeight: "600" },
  sectionTitle: { ...typography.bodySmall, color: colors.textPrimary, fontWeight: "600", marginTop: spacing.xs },
  body: { ...typography.bodySmall, color: colors.textPrimary },
  muted: { ...typography.caption, color: colors.textSecondary },
  okText: { ...typography.caption, color: colors.success },
  errorText: { ...typography.caption, color: colors.error },
  row: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm, marginTop: spacing.xs },
  primaryBtn: {
    backgroundColor: colors.accent,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radii.sm,
  },
  primaryBtnText: { ...typography.bodySmall, color: colors.textPrimary, fontWeight: "600" },
  secondaryBtn: {
    backgroundColor: colors.surfaceMuted,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radii.sm,
    borderWidth: 1,
    borderColor: colors.border,
  },
  secondaryBtnText: { ...typography.bodySmall, color: colors.textPrimary },
  dangerBtn: {
    backgroundColor: colors.surfaceMuted,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radii.sm,
    borderWidth: 1,
    borderColor: colors.error,
  },
  dangerBtnText: { ...typography.bodySmall, color: colors.error },
  modelsBox: { marginTop: spacing.sm, gap: spacing.xs },
  modelRow: { paddingTop: spacing.xs, gap: 4 },
});
