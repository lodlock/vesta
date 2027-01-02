// H5: Modules management page.
// Install .lodmod from a file (with H4 warning + SHA-256 for unsigned/unknown key),
// list installed modules with version/size/state/licence, go back, remove, and manage models needed.

import React, { useEffect, useState } from "react";
import { Alert, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from "react-native";
import * as DocumentPicker from "expo-document-picker";
import { useRouter } from "expo-router";
import {
  OFFICIAL_SOURCE_ID,
  checkCatalogModuleStatus,
  resolveCatalogTrust,
} from "../lib/engine-modules/catalog";
import { listInstalledModules, removedVersionsText } from "../lib/engine-modules/registry";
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
  const catalogSources = useModuleHostStore((s) => s.catalogSources);
  const catalogAllowPrerelease = useModuleHostStore((s) => s.catalogAllowPrerelease);
  const catalogCache = useModuleHostStore((s) => s.catalogCache);
  const catalogLastAnswerAt = useModuleHostStore((s) => s.catalogLastAnswerAt);
  const catalogChecking = useModuleHostStore((s) => s.catalogChecking);
  const catalogErrors = useModuleHostStore((s) => s.catalogErrors);
  const exploreDetails = useModuleHostStore((s) => s.exploreDetails);
  const exploreLoading = useModuleHostStore((s) => s.exploreLoading);
  const exploreErrors = useModuleHostStore((s) => s.exploreErrors);
  const packageDownloads = useModuleHostStore((s) => s.packageDownloads);
  const checkCatalog = useModuleHostStore((s) => s.checkCatalog);
  const loadExploreDetails = useModuleHostStore((s) => s.loadExploreDetails);
  const addCatalogSource = useModuleHostStore((s) => s.addCatalogSource);
  const toggleCatalogSource = useModuleHostStore((s) => s.toggleCatalogSource);
  const removeCatalogSource = useModuleHostStore((s) => s.removeCatalogSource);
  const restoreDefaultCatalogSources = useModuleHostStore((s) => s.restoreDefaultCatalogSources);
  const setCatalogAllowPrerelease = useModuleHostStore((s) => s.setCatalogAllowPrerelease);
  const downloadCatalogPackage = useModuleHostStore((s) => s.downloadCatalogPackage);
  const cancelCatalogPackageDownload = useModuleHostStore((s) => s.cancelCatalogPackageDownload);

  const [newSourceName, setNewSourceName] = useState("");
  const [newSourceUrl, setNewSourceUrl] = useState("");
  const [sourceError, setSourceError] = useState<string | null>(null);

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
                        t("modules.removeModelsPrompt", { id: entry.id, versions: removedVersionsText(entry) }),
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
                        t("modules.removeBody", { id: entry.id, versions: removedVersionsText(entry) }),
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

      <View style={styles.card}>
        <Text style={styles.title}>{t("modules.catalog.title")}</Text>
        <View style={styles.row}>
          <TouchableOpacity
            style={styles.primaryBtn}
            onPress={() => void checkCatalog()}
            disabled={catalogChecking}
            testID="modules-catalog-check-btn"
          >
            <Text style={styles.primaryBtnText}>
              {catalogChecking ? t("modules.catalog.checking") : t("modules.catalog.check")}
            </Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.secondaryBtn}
            onPress={() => void restoreDefaultCatalogSources()}
          >
            <Text style={styles.secondaryBtnText}>{t("modules.catalog.sourceRestoreDefault")}</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.secondaryBtn}
            onPress={() => void setCatalogAllowPrerelease(!catalogAllowPrerelease)}
          >
            <Text style={styles.secondaryBtnText}>
              {catalogAllowPrerelease ? t("modules.catalog.prereleaseOn") : t("modules.catalog.prereleaseOff")}
            </Text>
          </TouchableOpacity>
        </View>

        <Text style={styles.sectionTitle}>{t("modules.catalog.sourcesTitle")}</Text>
        {catalogSources.map((source) => {
          const cached = catalogCache[source.id];
          const err = catalogErrors[source.id];
          const lastCheckedAt = catalogLastAnswerAt[source.id] || (cached?.fetchedAt ?? 0);
          return (
            <View key={source.id} style={styles.modelRow}>
              <Text style={styles.body}>
                {source.name} · {source.id === OFFICIAL_SOURCE_ID ? t("modules.catalog.official") : t("modules.catalog.community")}
              </Text>
              <Text style={styles.muted}>
                {lastCheckedAt > 0
                  ? t("modules.catalog.lastChecked", { date: new Date(lastCheckedAt).toLocaleString() })
                  : t("modules.catalog.neverChecked")}
              </Text>
              <View style={styles.row}>
                <TouchableOpacity
                  style={styles.secondaryBtn}
                  onPress={() => void toggleCatalogSource(source.id, !source.enabled)}
                >
                  <Text style={styles.secondaryBtnText}>
                    {source.enabled ? t("modules.catalog.sourceEnabled") : t("modules.catalog.sourceDisabled")}
                  </Text>
                </TouchableOpacity>
                {source.id !== OFFICIAL_SOURCE_ID ? (
                  <TouchableOpacity
                    style={styles.dangerBtn}
                    onPress={() => void removeCatalogSource(source.id)}
                  >
                    <Text style={styles.dangerBtnText}>{t("modules.catalog.sourceRemove")}</Text>
                  </TouchableOpacity>
                ) : null}
              </View>
              {err ? <Text style={styles.errorText}>{err}</Text> : null}
            </View>
          );
        })}

        <View style={styles.modelRow}>
          <TextInput
            style={styles.input}
            value={newSourceName}
            onChangeText={setNewSourceName}
            placeholder={t("modules.catalog.sourceNamePlaceholder")}
            placeholderTextColor={colors.textSecondary}
          />
          <TextInput
            style={styles.input}
            value={newSourceUrl}
            onChangeText={setNewSourceUrl}
            placeholder={t("modules.catalog.sourceUrlPlaceholder")}
            placeholderTextColor={colors.textSecondary}
            autoCapitalize="none"
            autoCorrect={false}
          />
          {sourceError ? <Text style={styles.errorText}>{sourceError}</Text> : null}
          <TouchableOpacity
            style={styles.secondaryBtn}
            onPress={async () => {
              const res = await addCatalogSource(newSourceName, newSourceUrl);
              if (res.ok) {
                setNewSourceName("");
                setNewSourceUrl("");
                setSourceError(null);
              } else {
                setSourceError(res.error ?? t("modules.catalog.invalidUrl"));
              }
            }}
          >
            <Text style={styles.secondaryBtnText}>{t("modules.catalog.sourceAdd")}</Text>
          </TouchableOpacity>
        </View>
      </View>

      {catalogSources.map((source) => {
        const cached = catalogCache[source.id];
        const entries = cached?.index.modules ?? [];
        if (entries.length === 0) {
          return (
            <View key={`cat-empty-${source.id}`} style={styles.card}>
              <Text style={styles.muted}>{source.name}: {t("modules.catalog.empty")}</Text>
            </View>
          );
        }
        return entries.map((entry) => {
          const status = checkCatalogModuleStatus(entry, source, registry, {
            includePrerelease: catalogAllowPrerelease,
          });
          const rel = status.latestRelease;
          const trust = rel ? resolveCatalogTrust(rel, source, []) : null;
          const expKey = `${source.id}:${entry.id}`;
          const details = exploreDetails[expKey];
          const dlState = rel ? packageDownloads[rel.sha256] : undefined;
          const host = (() => {
            try {
              return rel ? new URL(rel.packageUrl).host : "";
            } catch {
              return "";
            }
          })();
          const confirmDownload = () => {
            if (!rel) return;
            const title =
              status.state === "other_source"
                ? t("modules.catalog.otherSourceConfirmTitle")
                : t("modules.catalog.downloadConfirmTitle");
            const body =
              status.state === "other_source"
                ? t("modules.catalog.otherSourceConfirmBody", { id: entry.id, source: source.name })
                : t("modules.catalog.downloadConfirmBody", {
                    name: entry.name,
                    version: rel.version,
                    size: formatBytes(rel.sizeBytes),
                    host,
                    source: trust?.isOfficial
                      ? t("modules.catalog.official")
                      : `${source.name} · ${t("modules.catalog.community")}`,
                  });
            Alert.alert(title, body, [
              { text: t("modules.cancel"), style: "cancel" },
              {
                text: t("modules.catalog.downloadConfirmBtn"),
                onPress: () => void downloadCatalogPackage(source, entry, rel),
              },
            ]);
          };
          return (
            <View key={`${source.id}:${entry.id}`} style={styles.card}>
              <Text style={styles.title}>{entry.name}</Text>
              <Text style={styles.muted}>
                {trust?.isOfficial
                  ? t("modules.catalog.official")
                  : `${source.name} · ${t("modules.catalog.community")}`}
                {" · "}
                {trust?.trustState === "signed_trusted"
                  ? t("modules.state.trusted")
                  : t("modules.catalog.notSigned")}
              </Text>
              {entry.shortDescription ? <Text style={styles.body}>{entry.shortDescription}</Text> : null}
              <Text style={styles.muted}>{t("modules.license", { license: entry.license })}</Text>
              {status.state === "installed" && status.installedVersion ? (
                <Text style={styles.okText}>{t("modules.catalog.status.installed", { version: status.installedVersion })}</Text>
              ) : status.state === "update_available" && rel ? (
                <Text style={styles.okText}>{t("modules.catalog.status.updateAvailable", { version: rel.version })}</Text>
              ) : status.state === "other_source" && status.installedVersion ? (
                <Text style={styles.errorText}>{t("modules.catalog.status.otherSource", { version: status.installedVersion })}</Text>
              ) : status.state === "incompatible" ? (
                <Text style={styles.errorText}>
                  {t("modules.catalog.status.incompatible")}: {status.compatibility?.blockers.join(" ")}
                </Text>
              ) : null}
              {status.compatibility?.warnings.map((w, idx) => (
                <Text key={idx} style={styles.muted}>{w}</Text>
              ))}
              {status.newerIncompatible ? (
                <Text style={styles.muted}>
                  {t("modules.catalog.newerIncompatible", {
                    version: status.newerIncompatible.release.version,
                    reason: status.newerIncompatible.blockers.join(" "),
                  })}
                </Text>
              ) : null}
              <View style={styles.row}>
                {entry.exploreUrl ? (
                  <TouchableOpacity
                    style={styles.secondaryBtn}
                    onPress={() => void loadExploreDetails(source.id, entry)}
                    disabled={exploreLoading[expKey]}
                  >
                    <Text style={styles.secondaryBtnText}>
                      {exploreLoading[expKey]
                        ? t("modules.catalog.loadingDetails")
                        : t("modules.catalog.loadDetails")}
                    </Text>
                  </TouchableOpacity>
                ) : null}
                {rel && status.compatibility?.runnable && dlState?.status === "downloading" ? (
                  <TouchableOpacity
                    style={styles.secondaryBtn}
                    onPress={() => void cancelCatalogPackageDownload(rel.sha256)}
                  >
                    <Text style={styles.secondaryBtnText}>{t("modules.models.cancel")}</Text>
                  </TouchableOpacity>
                ) : rel && status.compatibility?.runnable ? (
                  <TouchableOpacity style={styles.primaryBtn} onPress={confirmDownload}>
                    <Text style={styles.primaryBtnText}>
                      {t("modules.catalog.download", { size: formatBytes(rel.sizeBytes) })}
                    </Text>
                  </TouchableOpacity>
                ) : null}
              </View>
              {exploreErrors[expKey] ? <Text style={styles.errorText}>{exploreErrors[expKey]}</Text> : null}
              {details ? (
                <View style={styles.modelsBox}>
                  {details.description ? <Text style={styles.body}>{details.description}</Text> : null}
                  {details.permissionInfo ? (
                    <Text style={styles.muted}>
                      {t("modules.catalog.permissions", {
                        info: [
                          details.permissionInfo.networkClass ? `network=${details.permissionInfo.networkClass}` : "",
                          details.permissionInfo.storageAccess ? `storage=${details.permissionInfo.storageAccess}` : "",
                          ...details.permissionInfo.requested,
                        ]
                          .filter(Boolean)
                          .join(", "),
                      })}
                    </Text>
                  ) : details.permissions.length > 0 ? (
                    <Text style={styles.muted}>
                      {t("modules.catalog.permissions", { info: details.permissions.join(", ") })}
                    </Text>
                  ) : null}
                  {details.source ? (
                    <Text style={styles.muted}>{t("modules.catalog.sourceRepo", { url: details.source })}</Text>
                  ) : null}
                  {details.dependencies.length > 0 ? (
                    <>
                      <Text style={styles.sectionTitle}>{t("modules.catalog.dependencies")}</Text>
                      {details.dependencies.map((d) => {
                        const depInstalled = Boolean(registry.modules[d.moduleId]?.currentVersion);
                        const depEntry = catalogCache[source.id]?.index.modules.find((m) => m.id === d.moduleId);
                        return (
                          <View key={d.moduleId} style={styles.modelRow}>
                            <Text style={styles.muted}>
                              {d.moduleId} ({d.versionRange}) ·{" "}
                              {depInstalled ? t("modules.models.installed") : t("modules.models.missing")}
                              {d.reason ? ` — ${d.reason}` : ""}
                            </Text>
                            {!depInstalled && depEntry?.exploreUrl ? (
                              <TouchableOpacity
                                style={styles.secondaryBtn}
                                onPress={() => void loadExploreDetails(source.id, depEntry)}
                              >
                                <Text style={styles.secondaryBtnText}>{t("modules.catalog.loadDetails")}</Text>
                              </TouchableOpacity>
                            ) : null}
                          </View>
                        );
                      })}
                    </>
                  ) : null}
                  {details.models.length > 0 ? (
                    <>
                      <Text style={styles.sectionTitle}>{t("modules.models.title")}</Text>
                      {details.models.map((m) => {
                        const st = modelStates[m.id] ?? { status: "missing", bytesWritten: 0, totalBytes: m.sizeBytes };
                        return (
                          <View key={m.id} style={styles.modelRow}>
                            <Text style={styles.muted}>
                              {m.label ?? m.fileName} · {formatBytes(m.sizeBytes)} ·{" "}
                              {st.status === "installed"
                                ? t("modules.models.installed")
                                : t("modules.models.missing")}
                            </Text>
                            {st.status === "downloading" ? (
                              <TouchableOpacity
                                style={styles.secondaryBtn}
                                onPress={() => void cancelModelDownload(m)}
                              >
                                <Text style={styles.secondaryBtnText}>{t("modules.models.cancel")}</Text>
                              </TouchableOpacity>
                            ) : st.status !== "installed" ? (
                              <TouchableOpacity
                                style={styles.primaryBtn}
                                onPress={() => void startModelDownload(m)}
                              >
                                <Text style={styles.primaryBtnText}>
                                  {st.status === "paused"
                                    ? t("modules.models.resume")
                                    : t("modules.models.download")}
                                </Text>
                              </TouchableOpacity>
                            ) : null}
                          </View>
                        );
                      })}
                    </>
                  ) : null}
                </View>
              ) : null}
            </View>
          );
        });
      })}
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
  input: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    color: colors.textPrimary,
    backgroundColor: colors.bg,
  },
});
