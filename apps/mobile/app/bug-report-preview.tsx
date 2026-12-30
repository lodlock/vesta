// The exact outgoing text, and the two ways out: clipboard and file. Both take the string shown
// here. Nothing is sent.

import { useMemo, useState } from "react";
import { FlatList, Text, View } from "react-native";
import { useLocalSearchParams } from "expo-router";
import { BugButton, bug, reasonOf } from "../components/BugReportParts";
import { approve, fileNameFor, serialize, splitForClipboard } from "../lib/bug-reports/render";
import { getReport, getSettings, noteHandedOut } from "../lib/bug-reports/store";
import { OUTPUT_FORMATS, type BugReport, type OutputFormat } from "../lib/bug-reports/types";
import { CLIPBOARD_MAX_BYTES, utf8ByteLength } from "../lib/diagnostics/clipboard-safe";
import { copySensitive, saveText } from "../lib/native/bug-reports";
import { t } from "../lib/strings";

const MIME = { markdown: "text/markdown", text: "text/plain", json: "application/json" } as const;
/** Room for the line that numbers a part. */
const PART_BYTES = CLIPBOARD_MAX_BYTES - 200;
const LINES_PER_ROW = 40;

function load(ids: string[]): { reports: BugReport[]; format: OutputFormat; error: string | null } {
  try {
    const reports = ids.map(getReport).filter((r) => r !== null);
    return { reports, format: getSettings().format, error: reports.length === 0 ? t("bug.gone") : null };
  } catch (err) {
    return { reports: [], format: "markdown", error: t("bug.unreadable", { reason: reasonOf(err) }) };
  }
}

export default function BugReportPreviewScreen() {
  const params = useLocalSearchParams<{ ids: string }>();
  const ids = useMemo(() => (params.ids ?? "").split(",").filter(Boolean), [params.ids]);
  const [{ reports, format: preferred, error: loadError }] = useState(() => load(ids));
  const [format, setFormat] = useState(preferred);
  const [note, setNote] = useState<{ text: string; bad?: boolean } | null>(null);
  const [saving, setSaving] = useState(false);

  const text = useMemo(() => (reports.length === 0 ? "" : serialize(reports.map(approve), format)), [reports, format]);
  const bytes = useMemo(() => utf8ByteLength(text), [text]);
  const parts = useMemo(() => (bytes > CLIPBOARD_MAX_BYTES ? splitForClipboard(text, PART_BYTES) : null), [text, bytes]);
  const rows = useMemo(() => {
    const lines = text.split("\n");
    return Array.from({ length: Math.ceil(lines.length / LINES_PER_ROW) }, (_, i) =>
      lines.slice(i * LINES_PER_ROW, (i + 1) * LINES_PER_ROW).join("\n"));
  }, [text]);

  if (loadError) return <View style={[bug.screen, bug.content]}><Text style={bug.error} testID="bug-error">{loadError}</Text></View>;
  const shown = reports.map((r) => r.id);

  const copy = async (content: string, done: string) => {
    try {
      await copySensitive(t("bug.title"), content);
    } catch (err) {
      setNote({ text: reasonOf(err), bad: true });
      return;
    }
    try {
      noteHandedOut(shown, "copied");
    } catch (err) {
      console.warn("[bug-report-preview] noteHandedOut failed after copy:", err);
    }
    setNote({ text: done });
  };
  const save = async () => {
    setSaving(true);
    let saved = false;
    try {
      saved = await saveText(fileNameFor(shown, format, reports.every((r) => r.incident.kind === "wish")), MIME[format], text);
    } catch (err) {
      setNote({ text: reasonOf(err), bad: true });
      return;
    } finally {
      setSaving(false);
    }
    if (!saved) return;
    try {
      noteHandedOut(shown, "exported");
    } catch (err) {
      console.warn("[bug-report-preview] noteHandedOut failed after save:", err);
    }
    setNote({ text: t("bug.saved") });
  };

  const header = (
    <View style={{ gap: 12, marginBottom: 12 }}>
      <Text style={bug.hint}>{t("bug.preview.exact")}</Text>
      <View style={bug.row}>
        {OUTPUT_FORMATS.map((f) => (
          <BugButton key={f} label={t(`bug.format.${f}`)} selected={f === format} onPress={() => { setFormat(f); setNote(null); }} testID={`bug-format-${f}`} />
        ))}
      </View>
      {parts && <Text style={bug.text} testID="bug-too-large">{t("bug.tooLarge", { size: Math.ceil(bytes / 1024), parts: parts.length })}</Text>}
      <View style={bug.row}>
        {parts
          ? parts.map((part, i) => {
            const vars = { n: i + 1, total: parts.length };
            return (
              <BugButton key={i} label={t("bug.copyPart", vars)} testID={`bug-copy-part-${i + 1}`}
                onPress={() => void copy(`${t("bug.partHeader", { ...vars, id: shown[0].slice(0, 8) })}\n${part}`, t("bug.partCopied", vars))} />
            );
          })
          : <BugButton primary label={t("bug.copy")} onPress={() => void copy(text, t("bug.copied"))} testID="bug-copy" />}
        <BugButton label={t("bug.save")} disabled={saving} onPress={() => void save()} testID="bug-save" />
      </View>
      {note && <Text style={note.bad ? bug.error : bug.text} accessibilityLiveRegion="polite" testID="bug-note">{note.text}</Text>}
    </View>
  );

  return (
    <FlatList
      style={bug.screen}
      contentContainerStyle={{ padding: 16, paddingBottom: 48 }}
      data={rows}
      keyExtractor={(_, i) => String(i)}
      ListHeaderComponent={header}
      renderItem={({ item }) => <Text style={bug.mono} selectable testID="bug-preview-text">{item}</Text>}
    />
  );
}
