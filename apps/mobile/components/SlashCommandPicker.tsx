// The tappable command rows above the chat composer.
//
// Presentation only. It holds no state, recognizes nothing and submits nothing:
// it renders whatever `lib/chat/slash-commands` says to render and reports a
// tap back as a complete replacement for the composer's text. The user still
// presses Send, which is what keeps the one path into `submitUserInput` — and
// therefore the one place `"user-typed-input"` is claimed — a single path.
//
// It exists because the thing it completes cannot reasonably be typed: the
// injection case names are long and hyphenated, a release APK gives no log for
// a typo, and the composer's `autoCapitalize="sentences"` fights the leading
// slash. Recall replaced by recognition.

import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import {
  completeSlashParameter,
  insertSlashCommand,
  type SlashPickerState,
} from "../lib/chat/slash-commands";
import { colors, radii, spacing, typography } from "../lib/theme";

export function SlashCommandPicker({
  state,
  onPick,
}: {
  state: SlashPickerState;
  /** The composer's new text in full. Never a fragment to append. */
  onPick: (text: string) => void;
}) {
  if (state.kind === "hidden") return null;

  const rows =
    state.kind === "commands"
      ? state.matches.map((command) => ({
          key: command.name,
          title: command.name,
          description: command.summary,
          text: insertSlashCommand(command),
        }))
      : state.matches.map((parameter) => ({
          key: parameter.value,
          title: parameter.value,
          description: parameter.description,
          text: completeSlashParameter(state.command, parameter),
        }));

  return (
    <View style={styles.wrap} testID="slash-command-picker">
      {/* The command's own name while its arguments are being chosen: the
          composer shows it too, but the header is what says WHICH command's
          arguments these are once the list is the only thing being read. */}
      {state.kind === "parameters" && (
        <Text style={styles.header}>{state.command.name}</Text>
      )}
      {/* Bounded height: the picker sits above the keyboard, and a list that
          grew with the catalog would push the composer off the screen. */}
      <ScrollView style={styles.list} keyboardShouldPersistTaps="handled">
        {rows.map((row) => (
          <TouchableOpacity
            key={row.key}
            style={styles.row}
            activeOpacity={0.6}
            onPress={() => onPick(row.text)}
            accessibilityRole="button"
            accessibilityLabel={`${row.title}. ${row.description}`}
            testID={`slash-command-row/${row.key}`}
          >
            <Text style={styles.title}>{row.title}</Text>
            {/* Never ellipsized: these lines say what a row will DO, and the
                clipped half is regularly the half that distinguishes two
                similar cases from each other. */}
            <Text style={styles.description}>{row.description}</Text>
          </TouchableOpacity>
        ))}
      </ScrollView>
      <Text style={styles.footnote}>
        Tapping fills the composer. Nothing is sent until you press Send.
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    marginBottom: spacing.sm,
    borderRadius: radii.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    backgroundColor: colors.bg,
    overflow: "hidden",
  },
  header: {
    ...typography.caption,
    color: colors.textMuted,
    paddingHorizontal: spacing.md,
    paddingTop: spacing.sm,
  },
  list: { maxHeight: 220 },
  row: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.divider,
  },
  title: { ...typography.body, color: colors.textPrimary },
  description: { ...typography.caption, color: colors.textMuted, marginTop: 2 },
  footnote: {
    ...typography.caption,
    color: colors.textMuted,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
});
