// Opt-in Android cloud backup toggle for Privacy & Safety settings (brief 046).
// Default is OFF (also for upgraders and after Restore defaults).

import React, { useCallback, useEffect, useState } from "react";
import { StyleSheet, Switch, Text, TouchableOpacity, View } from "react-native";
import {
  getAndroidBackupStatus,
  isAndroidBackupSupported,
  isBackupOverCloudLimit,
  setAndroidCloudBackupEnabled,
  type AndroidBackupStatus,
} from "../../lib/native/backup";
import { formatBytes } from "../../lib/models/format";
import { t } from "../../lib/strings";
import { colors, radii, spacing, typography } from "../../lib/theme";

export function CloudBackupSetting() {
  const supported = isAndroidBackupSupported();
  const [status, setStatus] = useState<AndroidBackupStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const next = await getAndroidBackupStatus();
    setStatus(next);
  }, []);

  useEffect(() => {
    if (supported) {
      void refresh();
    }
  }, [supported, refresh]);

  const toggle = useCallback(async (nextValue: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const saved = await setAndroidCloudBackupEnabled(nextValue);
      setStatus((prev) => (prev ? { ...prev, cloudBackupEnabled: saved } : prev));
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("backup.saveFailed"));
    } finally {
      setBusy(false);
    }
  }, [refresh]);

  const overLimit = status ? isBackupOverCloudLimit(status) : false;
  const enabled = status?.cloudBackupEnabled === true;

  return (
    <View style={styles.container} testID="cloud-backup-setting">
      <View style={styles.row}>
        <View style={styles.info}>
          <Text style={styles.title}>{t("backup.title")}</Text>
          <Text style={styles.hint}>{t("backup.description")}</Text>
          <Text style={styles.hint}>{t("backup.neverList")}</Text>
          <Text style={styles.hint}>{t("backup.offNote")}</Text>
          <Text style={styles.hint}>{t("backup.d2dNote")}</Text>
        </View>
        <Switch
          value={enabled}
          disabled={!supported || busy}
          onValueChange={(v) => void toggle(v)}
          trackColor={{ false: colors.disabled, true: colors.accent }}
          testID="cloud-backup-switch"
        />
      </View>

      {!supported ? (
        <Text style={styles.hint}>{t("backup.unavailable")}</Text>
      ) : null}

      {overLimit && status ? (
        <Text style={styles.warning} testID="cloud-backup-over-limit">
          {t("backup.tooLarge", {
            size: formatBytes(status.databaseBytes),
            limit: formatBytes(status.limitBytes),
          })}
        </Text>
      ) : null}

      {enabled && !overLimit && status?.lastStatus === "handed_to_android" ? (
        <Text style={styles.status}>
          {t("backup.lastHanded", { size: formatBytes(status.lastBytes) })}
        </Text>
      ) : null}

      {status?.lastStatus === "unsupported_android_version" ? (
        <Text style={styles.warning} testID="cloud-backup-unsupported-android">
          {t("backup.unsupportedAndroid")}
        </Text>
      ) : null}

      {error ? <Text style={styles.warning}>{error}</Text> : null}

      {supported ? (
        <TouchableOpacity
          style={styles.resetBtn}
          disabled={busy}
          onPress={() => void toggle(false)}
          accessibilityRole="button"
          testID="cloud-backup-restore-default"
        >
          <Text style={styles.resetText}>{t("backup.restoreDefault")}</Text>
        </TouchableOpacity>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    marginTop: spacing.md,
    paddingTop: spacing.md,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
    gap: spacing.xs,
  },
  row: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: spacing.md,
  },
  info: { flex: 1, gap: 4 },
  title: { ...typography.body, fontWeight: "600", color: colors.textPrimary },
  hint: { ...typography.caption, color: colors.textSecondary },
  warning: { ...typography.caption, color: colors.error, fontWeight: "600" },
  status: { ...typography.caption, color: colors.textMuted },
  resetBtn: {
    alignSelf: "flex-start",
    paddingHorizontal: spacing.sm,
    paddingVertical: 6,
    borderRadius: radii.sm,
    borderWidth: 1,
    borderColor: colors.border,
    marginTop: 4,
  },
  resetText: { ...typography.caption, color: colors.textPrimary, fontWeight: "600" },
});
