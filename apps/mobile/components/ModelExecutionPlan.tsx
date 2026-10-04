import { Text, View, StyleSheet } from "react-native";
import type { ModelExecutionSnapshot } from "../lib/diagnostics/execution-plan-snapshot";
import { executionPlanBlocks, EXECUTION_PLAN_TITLE } from "../lib/diagnostics/execution-plan-report";
import { colors, spacing, typography, radii } from "../lib/theme";

/** Presentation only: no action handlers, runtime calls or settings controls. */
export function ModelExecutionPlan({ snapshot }: { snapshot: ModelExecutionSnapshot }) {
  return <>
    <Text style={styles.heading}>{EXECUTION_PLAN_TITLE}</Text>
    <View style={styles.card}>
      {executionPlanBlocks(snapshot).map((block) => <View key={block.key} style={styles.block}>
        <Text style={styles.title}>{block.title}</Text>
        <Text style={styles.body} selectable>{block.text}</Text>
      </View>)}
    </View>
  </>;
}

const styles = StyleSheet.create({
  heading: { ...typography.sectionTitle, color: colors.textSecondary, marginTop: spacing.lg, marginBottom: spacing.sm },
  card: { backgroundColor: colors.surface, borderRadius: radii.lg, padding: spacing.lg,
    borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border },
  block: { paddingVertical: spacing.sm },
  title: { ...typography.body, color: colors.textPrimary, marginBottom: spacing.xs },
  body: { ...typography.bodySmall, color: colors.textSecondary },
});
