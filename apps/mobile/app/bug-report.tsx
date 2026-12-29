// One bug report: the user's words and the choice of private information. Every change is saved
// at once, so nothing is lost when Android ends the app.

import { useState } from "react";
import { Alert, Switch, Text, View } from "react-native";
import { useLocalSearchParams, useRouter } from "expo-router";
import { BugButton, bug, reasonOf } from "../components/BugReportParts";
import { FormField, KeyboardAwareScrollView } from "../components/KeyboardAwareForm";
import { readChat, readDiagnostics, readLiveFigures, readMemories, readPrompts } from "../lib/bug-reports/capture";
import { deleteReports, getReport, updateReport } from "../lib/bug-reports/store";
import { categoriesOf, fieldName, fieldsOf, type BugReport, type Category } from "../lib/bug-reports/types";
import { t } from "../lib/strings";

const CHAT_CHOICES = [2, 10, Number.MAX_SAFE_INTEGER];

function read(id: string): { report: BugReport | null; error: string | null } {
  try {
    const report = getReport(id);
    return { report, error: report ? null : t("bug.gone") };
  } catch (err) {
    return { report: null, error: t("bug.unreadable", { reason: reasonOf(err) }) };
  }
}

export default function BugReportScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const [{ report, error }, setState] = useState(() => read(id));
  const [busy, setBusy] = useState(false);

  if (!report) return <View style={[bug.screen, bug.content]}><Text style={bug.error} testID="bug-error">{error}</Text></View>;

  const save = (change: Parameters<typeof updateReport>[1]) => {
    try {
      updateReport(id, change);
      setState(read(id));
    } catch (err) {
      setState((s) => ({ ...s, error: reasonOf(err) }));
    }
  };
  const include = async (category: Category, on: boolean, chatCount = CHAT_CHOICES[0]) => {
    setBusy(true);
    try {
      const attached = { ...report.attached };
      if (category === "chat") attached.chat = on ? await readChat(report.incident, chatCount) : null;
      if (category === "memories") attached.memories = on ? await readMemories() : null;
      if (category === "prompts") attached.prompts = on ? await readPrompts(report.incident) : null;
      if (category === "figures") {
        attached.figures = on ? readLiveFigures(report.incident) : null;
        if (on && !attached.figures) throw new Error(t("bug.figures.none"));
      }
      if (category === "diagnostics") attached.diagnostics = on ? await readDiagnostics(report.incident) : null;
      save({ include: { ...report.include, [category]: on }, attached });
    } catch (err) {
      setState((s) => ({ ...s, error: t("bug.include.failed", { reason: reasonOf(err) }) }));
    } finally {
      setBusy(false);
    }
  };
  const remove = () =>
    Alert.alert(t("bug.delete.title", { count: 1 }), t("bug.delete.body"), [
      { text: t("bug.cancel"), style: "cancel" },
      { text: t("bug.delete.confirm"), style: "destructive", onPress: () => {
        try {
          deleteReports([id]);
          router.back();
        } catch (err) {
          setState((s) => ({ ...s, error: reasonOf(err) }));
        }
      } },
    ]);

  const { kind } = report.incident;
  const hasChat = report.incident.conversationId !== null;
  return (
    <KeyboardAwareScrollView contentContainerStyle={bug.content}>
      <Text style={bug.hint}>
        {t(`bug.kind.${report.incident.kind}`)} · {new Date(report.incident.at).toLocaleString()} · {t(`bug.status.${report.status}`)}
      </Text>
      {error && <Text style={bug.error} testID="bug-error">{error}</Text>}
      {fieldsOf(kind).map((field) => (
        <FormField
          key={field}
          label={t(fieldName(kind, field))}
          value={report.text[field]}
          onChangeText={(value) => save({ text: { ...report.text, [field]: value } })}
          multiline={field !== "title"}
          testID={`bug-field-${field}`}
        />
      ))}

      <View style={bug.card}>
        <Text style={bug.heading}>{t(kind === "wish" ? "wish.include.title" : "bug.include.title")}</Text>
        <Text style={bug.hint}>{t(kind === "wish" ? "wish.include.hint" : "bug.include.hint")}</Text>
        {categoriesOf(kind).map((category) => {
          const on = report.include[category];
          // Maker and more log lines belong to the technical part.
          const waits = kind === "wish" && category !== "technical" && !report.include.technical;
          const off = waits || (category === "chat" && !hasChat);
          return (
            <View key={category}>
              <View style={bug.switchRow}>
                <View style={bug.grow}>
                  <Text style={bug.text}>{t(`bug.category.${category}`)}</Text>
                  {off && !waits && <Text style={bug.hint}>{t("bug.include.noChat")}</Text>}
                  {on && category === "chat" && <Text style={bug.hint}>{t("bug.chat.copied", { count: report.attached.chat?.length ?? 0 })}</Text>}
                  {on && category === "memories" && <Text style={bug.hint}>{t("bug.memories.copied", { count: report.attached.memories?.length ?? 0 })}</Text>}
                  {category === "diagnostics" && <Text style={bug.hint}>{t("bug.diagnostics.hint")}</Text>}
                  {on && category === "diagnostics" && report.attached.diagnostics && (
                    <Text style={bug.hint} testID="bug-diagnostics-made">
                      {t(report.attached.diagnostics.afterRestart ? "bug.diagnostics.afterRestart" : "bug.diagnostics.made",
                        { time: new Date(report.attached.diagnostics.at).toLocaleString() })}
                    </Text>
                  )}
                  {category === "figures" && <Text style={bug.hint}>{t("bug.figures.hint")}</Text>}
                </View>
                <Switch value={on && !waits} disabled={off || busy} onValueChange={(next) => void include(category, next)}
                  accessibilityLabel={t(`bug.category.${category}`)} testID={`bug-include-${category}`} />
              </View>
              {on && category === "diagnostics" && (
                <View style={bug.row}>
                  <BugButton label={t("bug.diagnostics.again")} disabled={busy} onPress={() => void include("diagnostics", true)} testID="bug-diagnostics-again" />
                </View>
              )}
              {on && category === "chat" && (
                <View style={bug.row}>
                  {CHAT_CHOICES.map((count) => (
                    <BugButton key={count} disabled={busy} onPress={() => void include("chat", true, count)} testID={`bug-chat-${count}`}
                      label={count === Number.MAX_SAFE_INTEGER ? t("bug.chat.all") : t("bug.chat.last", { count })} />
                  ))}
                </View>
              )}
            </View>
          );
        })}
      </View>

      <View style={bug.row}>
        <BugButton primary label={t("bug.preview")} testID="bug-preview"
          onPress={() => router.navigate({ pathname: "/bug-report-preview", params: { ids: id } })} />
        <BugButton label={t(report.status === "ready" ? "bug.markDraft" : "bug.markReady")} testID="bug-ready"
          onPress={() => save({ status: report.status === "ready" ? "draft" : "ready" })} />
        <BugButton danger label={t("bug.delete.confirm")} onPress={remove} testID="bug-delete" />
      </View>
    </KeyboardAwareScrollView>
  );
}
