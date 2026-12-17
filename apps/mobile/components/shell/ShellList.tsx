// The parts the shell's own screens share: a scrolling page, a section heading, a card of rows
// that go somewhere, and an empty state.

import type { ReactNode } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { colors, radii, spacing, typography } from "../../lib/theme";

export function ShellPage({ children }: { children: ReactNode }) {
  return (
    <ScrollView style={styles.page} contentContainerStyle={styles.pageContent}>
      {children}
    </ScrollView>
  );
}

export function ShellSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <View style={styles.section}>
      <Text style={styles.sectionTitle} accessibilityRole="header">
        {title}
      </Text>
      <View style={styles.card}>{children}</View>
    </View>
  );
}

export function ShellRow({
  title,
  detail,
  onPress,
  testID,
}: {
  title: string;
  detail?: string;
  onPress: () => void;
  testID?: string;
}) {
  return (
    <Pressable
      style={styles.row}
      onPress={onPress}
      android_ripple={{ color: colors.accentMuted }}
      accessibilityRole="button"
      accessibilityLabel={detail ? `${title}. ${detail}` : title}
      testID={testID}
    >
      <View style={styles.rowText}>
        <Text style={styles.rowTitle}>{title}</Text>
        {detail ? <Text style={styles.rowDetail}>{detail}</Text> : null}
      </View>
      <Text style={styles.chevron}>{"›"}</Text>
    </Pressable>
  );
}

export function ShellEmpty({ title, body }: { title: string; body: string }) {
  return (
    <View style={styles.empty}>
      <Text style={styles.emptyTitle} accessibilityRole="header">
        {title}
      </Text>
      <Text style={styles.emptyBody}>{body}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: colors.bg },
  pageContent: { padding: spacing.lg, paddingBottom: 40, flexGrow: 1 },
  section: { marginBottom: spacing.xl },
  sectionTitle: { ...typography.sectionTitle, color: colors.textSecondary, marginBottom: spacing.sm, marginLeft: spacing.xs },
  card: {
    backgroundColor: colors.surface,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    overflow: "hidden",
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 56,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  rowText: { flex: 1 },
  rowTitle: { ...typography.body, fontWeight: "600", color: colors.textPrimary },
  rowDetail: { ...typography.bodySmall, color: colors.textSecondary, marginTop: 2 },
  chevron: { fontSize: 22, color: colors.textSecondary, marginLeft: spacing.sm },
  empty: { alignItems: "center", paddingVertical: 48, paddingHorizontal: spacing.lg },
  emptyTitle: { fontSize: 18, fontWeight: "600", color: colors.textPrimary, textAlign: "center" },
  emptyBody: { ...typography.body, color: colors.textSecondary, textAlign: "center", marginTop: spacing.sm },
});
