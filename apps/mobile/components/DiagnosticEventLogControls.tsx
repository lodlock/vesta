// The diagnostic event log's controls (G24-M1), on the Diagnostics screen.
//
// Four actions and two switches, none of which sends anything anywhere:
//   - operational logging on/off (on by default during development);
//   - interaction content, a separate opt-in that expires after 24 hours;
//   - mark a reproduction start, so an export can be read from that point;
//   - clear the log.
// Export is the screen's existing Copy summary / Share full report, which carry the log as the
// "assistant interactions (event log)" section.

import { useState } from "react";
import { Alert, StyleSheet, Switch, Text, TouchableOpacity, View } from "react-native";
import { colors, radii, spacing, typography } from "../lib/theme";
import {
  clearEventLog,
  contentOptInLive,
  markReproductionStart,
  setContentOptIn,
  setEventLogEnabled,
  type EventLogSnapshot,
} from "../lib/diagnostics/event-log";

function until(at: number): string {
  const d = new Date(at);
  return `${d.toLocaleDateString()} ${d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
}

export function DiagnosticEventLogControls({
  snapshot,
  onChanged,
}: {
  snapshot: EventLogSnapshot;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const enabled = snapshot.settings.enabled;
  const content = contentOptInLive(snapshot.settings);

  const run = async (fn: () => Promise<void> | void, done: string) => {
    setBusy(true);
    try {
      await fn();
      setNote(done);
    } catch {
      setNote("That did not work; the log is unchanged.");
    } finally {
      setBusy(false);
      onChanged();
    }
  };

  const confirmClear = () =>
    Alert.alert("Clear the event log?", "Every recorded event is deleted from this device.", [
      { text: "Cancel", style: "cancel" },
      { text: "Clear", style: "destructive", onPress: () => void run(clearEventLog, "Event log cleared.") },
    ]);

  return (
    <>
      <Text style={styles.sectionTitle}>Event log</Text>
      <View style={styles.card} testID="diag-event-log">
        <View style={styles.row}>
          <Text style={styles.label}>Record diagnostic events</Text>
          <Switch
            value={enabled}
            disabled={busy}
            onValueChange={(v) => void run(() => setEventLogEnabled(v), v ? "Logging on." : "Logging off.")}
            testID="diag-event-log-enabled"
          />
        </View>
        <Text style={styles.hint}>
          Stored only on this device, kept for 7 days or 5,000 events. Codes, counts and timings
          — never credentials, never sent anywhere. Off: no new diagnostic records of any kind.
          {" "}{snapshot.total} events stored.
        </Text>
        <View style={styles.row}>
          <Text style={styles.label}>Include what I say (24 h)</Text>
          <Switch
            value={content}
            disabled={busy || !enabled}
            onValueChange={(v) =>
              void run(() => setContentOptIn(v), v ? "Content recorded for 24 hours." : "Content removed.")
            }
            testID="diag-event-log-content"
          />
        </View>
        <Text style={styles.hint}>
          {content
            ? `What you say, model output and action details are recorded until ${until(snapshot.settings.contentUntil)} and included in exports. Turning this off deletes them from every diagnostic record.`
            : "Off: diagnostics keep lengths, shapes (for example “W W W for N3 MER”), timings and outcomes. Your words, model output and action details are not kept. Your chat history is not affected."}
        </Text>
        <View style={styles.actions}>
          <TouchableOpacity
            style={styles.btn}
            disabled={busy || !enabled}
            onPress={() => void run(markReproductionStart, "Reproduction start marked.")}
            accessibilityRole="button"
            testID="diag-event-log-mark"
          >
            <Text style={styles.btnText}>Mark reproduction start</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.btn}
            disabled={busy}
            onPress={confirmClear}
            accessibilityRole="button"
            testID="diag-event-log-clear"
          >
            <Text style={styles.btnText}>Clear log</Text>
          </TouchableOpacity>
        </View>
        {note && <Text style={styles.hint}>{note}</Text>}
        {snapshot.error && <Text style={styles.hint}>Could not read the log: {snapshot.error}</Text>}
      </View>
    </>
  );
}

const styles = StyleSheet.create({
  sectionTitle: {
    ...typography.sectionTitle,
    color: colors.textSecondary,
    marginTop: spacing.lg,
    marginBottom: spacing.sm,
  },
  card: {
    backgroundColor: colors.surface,
    borderRadius: radii.md,
    padding: spacing.md,
    gap: spacing.sm,
  },
  row: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: spacing.sm },
  label: { ...typography.body, color: colors.textPrimary, flexShrink: 1 },
  hint: { ...typography.caption, color: colors.textSecondary },
  actions: { flexDirection: "row", gap: spacing.sm, flexWrap: "wrap" },
  btn: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radii.sm,
    borderWidth: 1,
    borderColor: colors.border,
  },
  btnText: { ...typography.bodySmall, color: colors.textPrimary },
});
