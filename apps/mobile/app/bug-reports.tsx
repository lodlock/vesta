// The collected bug reports: list, several at once, and the settings for them.

import { limit } from "../lib/limits";
import { useCallback, useState } from "react";
import { Alert, FlatList, Switch, Text, TouchableOpacity, View } from "react-native";
import { useFocusEffect, useRouter } from "expo-router";
import { BugButton, bug, reasonOf } from "../components/BugReportParts";
import { ShakeReportSettings } from "../components/settings/ShakeReportSettings";
import { reportNow } from "../lib/bug-reports/capture";
import { collectHardwareReport } from "../lib/compute/hardware-report";
import { copySensitive } from "../lib/native/bug-reports";
import { openReport } from "../lib/bug-reports/open";
import {
  DEFAULT_SETTINGS, deleteReports, getSettings, listReports, setSettings,
  type BugReportSettings, type ReportListItem,
} from "../lib/bug-reports/store";
import { OUTPUT_FORMATS } from "../lib/bug-reports/types";
import { t } from "../lib/strings";

const time = (at: number) => new Date(at).toLocaleString();

export default function BugReportsScreen() {
  const router = useRouter();
  const [reports, setReports] = useState<ReportListItem[]>([]);
  const [settings, setSettingsState] = useState<BugReportSettings>(DEFAULT_SETTINGS);
  const [selected, setSelected] = useState<string[] | null>(null);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hardware, setHardware] = useState<{ text: string; note: string | null } | null>(null);

  const refresh = useCallback(() => {
    try {
      setReports(listReports());
      setSettingsState(getSettings());
      setError(null);
    } catch (err) {
      setError(t("bug.unreadable", { reason: reasonOf(err) }));
    }
  }, []);
  useFocusEffect(refresh);

  const change = (next: BugReportSettings) => {
    try {
      setSettings(next);
      setSettingsState(next);
    } catch (err) {
      setError(t("bug.unreadable", { reason: reasonOf(err) }));
    }
  };
  const create = async (kind: "manual" | "wish") => {
    setWorking(true);
    await openReport(router, () => reportNow({ kind }));
    setWorking(false);
  };
  const showHardware = () =>
    collectHardwareReport().then((text) => setHardware({ text, note: null })).catch((err) => setError(reasonOf(err)));
  const copyHardware = (text: string) =>
    copySensitive(t("hardware.heading"), text).then(() => setHardware({ text, note: t("hardware.copied") }))
      .catch((err) => setHardware({ text, note: reasonOf(err) }));
  const remove = (ids: string[]) =>
    Alert.alert(t("bug.delete.title", { count: ids.length }), t("bug.delete.body"), [
      { text: t("bug.cancel"), style: "cancel" },
      { text: t("bug.delete.confirm"), style: "destructive", onPress: () => {
        try {
          deleteReports(ids);
          setSelected(null);
          refresh();
        } catch (err) {
          setError(t("bug.unreadable", { reason: reasonOf(err) }));
        }
      } },
    ]);
  const toggle = (id: string) =>
    setSelected((ids) => (ids === null ? [id] : ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]));

  const header = (
    <View style={{ gap: 12, marginBottom: 12 }}>
      <Text style={bug.hint}>{t("bug.intro")}</Text>
      {error && <Text style={bug.error} testID="bug-error">{error}</Text>}
      {reports.filter((r) => r.status === "captured").length >= limit("bugReports") && (
        <Text style={bug.error} testID="bug-full">{t("bug.full", { max: limit("bugReports") })}</Text>
      )}
      <View style={bug.row}>
        <BugButton primary label={working ? t("bug.working") : t("bug.new")} disabled={working} onPress={() => void create("manual")} testID="bug-new" />
        <BugButton primary label={t("wish.new")} disabled={working} onPress={() => void create("wish")} testID="wish-new" />
        {reports.length > 0 && (
          <BugButton label={t(selected ? "bug.selectDone" : "bug.select")} onPress={() => setSelected(selected ? null : [])} testID="bug-select" />
        )}
        {selected && <BugButton label={t("bug.selectAll")} onPress={() => setSelected(reports.map((r) => r.id))} testID="bug-select-all" />}
        {selected && selected.length > 0 && (
          <>
            <BugButton label={t("bug.previewSelected", { count: selected.length })} testID="bug-preview-selected"
              onPress={() => router.navigate({ pathname: "/bug-report-preview", params: { ids: selected.join(",") } })} />
            <BugButton danger label={t("bug.deleteSelected", { count: selected.length })} onPress={() => remove(selected)} testID="bug-delete-selected" />
          </>
        )}
      </View>
      <View style={bug.card}>
        <Text style={bug.heading}>{t("hardware.heading")}</Text>
        <Text style={bug.hint}>{t("hardware.hint")}</Text>
        {hardware && <Text style={bug.mono} selectable testID="hardware-text">{hardware.text}</Text>}
        <View style={bug.row}>
          {hardware
            ? <BugButton label={t("hardware.copy")} onPress={() => void copyHardware(hardware.text)} testID="hardware-copy" />
            : <BugButton label={t("hardware.show")} onPress={() => void showHardware()} testID="hardware-show" />}
        </View>
        {hardware?.note && <Text style={bug.text} accessibilityLiveRegion="polite" testID="hardware-note">{hardware.note}</Text>}
      </View>
    </View>
  );

  const footer = (
    <View style={[bug.card, { marginTop: 12 }]}>
      <Text style={bug.heading}>{t("bug.options.title")}</Text>
      {([["autoCapture", "bug.options.capture", "bug.options.captureHint"], ["offerAfterCrash", "bug.options.offer", "bug.options.offerHint"],
        ["diagnostics", "bug.options.diagnostics", "bug.options.diagnosticsHint"]] as const)
        .map(([key, title, hint]) => (
          <View key={key} style={bug.switchRow}>
            <View style={bug.grow}>
              <Text style={bug.text}>{t(title)}</Text>
              <Text style={bug.hint}>{t(hint)}</Text>
            </View>
            <Switch value={settings[key]} onValueChange={(on) => change({ ...settings, [key]: on })} accessibilityLabel={t(title)} testID={`bug-option-${key}`} />
          </View>
        ))}
      <Text style={bug.text}>{t("bug.options.format")}</Text>
      <View style={bug.row}>
        {OUTPUT_FORMATS.map((format) => (
          <BugButton key={format} label={t(`bug.format.${format}`)} selected={settings.format === format}
            onPress={() => change({ ...settings, format })} testID={`bug-option-${format}`} />
        ))}
      </View>
      <ShakeReportSettings />
      <BugButton label={t("bug.options.reset")} onPress={() => change(DEFAULT_SETTINGS)} testID="bug-options-reset" />
    </View>
  );

  return (
    <FlatList
      style={bug.screen}
      contentContainerStyle={{ padding: 16, paddingBottom: 48 }}
      data={reports}
      extraData={selected}
      keyExtractor={(r) => r.id}
      ListHeaderComponent={header}
      ListFooterComponent={footer}
      ListEmptyComponent={error ? undefined : <Text style={bug.text}>{t("bug.none")}</Text>}
      renderItem={({ item }) => {
        const on = selected?.includes(item.id) ?? false;
        const notes = [
          t(`bug.status.${item.status}`),
          item.repeats > 0 ? t("bug.repeats", { count: item.repeats }) : null,
          item.copiedAt ? t("bug.copiedAt", { time: time(item.copiedAt) }) : null,
          item.exportedAt ? t("bug.exportedAt", { time: time(item.exportedAt) }) : null,
        ].filter(Boolean);
        return (
          <TouchableOpacity
            style={[bug.card, { marginBottom: 8 }, on && bug.selectedCard]}
            onPress={() => (selected ? toggle(item.id) : router.navigate({ pathname: "/bug-report", params: { id: item.id } }))}
            onLongPress={() => toggle(item.id)}
            activeOpacity={0.7}
            accessibilityRole={selected ? "checkbox" : "button"}
            accessibilityState={selected ? { checked: on } : undefined}
            testID={`bug-row-${item.id}`}
          >
            <Text style={bug.heading} numberOfLines={2}>{item.title || t("bug.untitled")}</Text>
            <Text style={bug.hint}>{t(`bug.kind.${item.kind}`)} · {time(item.incidentAt)}</Text>
            <Text style={bug.hint}>{notes.join(" · ")}</Text>
          </TouchableOpacity>
        );
      }}
    />
  );
}
