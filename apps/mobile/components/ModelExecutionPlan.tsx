import { Text, View, StyleSheet } from "react-native";
import type { ModelExecutionSnapshot } from "../lib/diagnostics/execution-plan-snapshot";
import { EXECUTION_PLAN_TITLE } from "../lib/diagnostics/execution-plan-report";
import { executionPlanGroups } from "../lib/diagnostics/execution-plan-groups";
import { CollapsibleSection } from "./CollapsibleSection";
import { colors, spacing, typography, radii } from "../lib/theme";

/**
 * Presentation only: no action handlers, runtime calls or settings controls.
 *
 * The only press handler in here is section expansion, which is routed back out
 * through `onToggle` — the screen owns that state so "Expand all" can reach
 * these groups. Nothing here activates, loads, probes or writes.
 *
 * The blocks are grouped by lib/diagnostics/execution-plan-groups.ts, never
 * reordered or filtered, and each group's body is built lazily so a closed
 * candidate or receipt list is not constructed at all. The full report is
 * assembled from `executionPlanBlocks` independently of anything here.
 */
export function ModelExecutionPlan({
  snapshot,
  isExpanded,
  onToggle,
}: {
  snapshot: ModelExecutionSnapshot;
  /** Asked per group id, with the group's own default as the fallback. */
  isExpanded: (id: string, defaultExpanded: boolean) => boolean;
  onToggle: (id: string, defaultExpanded: boolean) => void;
}) {
  return (
    <>
      <Text style={styles.heading}>{EXECUTION_PLAN_TITLE}</Text>
      {executionPlanGroups(snapshot).map((group) => (
        <CollapsibleSection
          key={group.id}
          id={group.id}
          title={group.title}
          summary={group.summary}
          attention={group.attention}
          expanded={isExpanded(group.id, group.defaultExpanded)}
          onToggle={() => onToggle(group.id, group.defaultExpanded)}
        >
          {() => (
            <View style={styles.card}>
              {group.blocks.map((block) => (
                <View key={block.key} style={styles.block}>
                  <Text style={styles.title}>{block.title}</Text>
                  <Text style={styles.body} selectable>
                    {block.text}
                  </Text>
                </View>
              ))}
            </View>
          )}
        </CollapsibleSection>
      ))}
    </>
  );
}

const styles = StyleSheet.create({
  heading: {
    ...typography.sectionTitle,
    color: colors.textSecondary,
    marginTop: spacing.lg,
    marginBottom: spacing.sm,
  },
  card: {
    backgroundColor: colors.surface,
    borderRadius: radii.lg,
    padding: spacing.lg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  block: { paddingVertical: spacing.sm },
  title: { ...typography.body, color: colors.textPrimary, marginBottom: spacing.xs },
  body: { ...typography.bodySmall, color: colors.textSecondary },
});
