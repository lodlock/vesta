import type { ReactNode } from "react";
import { Text, View, TouchableOpacity, StyleSheet } from "react-native";
import { colors, spacing, typography, radii } from "../lib/theme";

/**
 * One collapsible diagnostics section: a header that is always readable, and a
 * body that exists only while it is open.
 *
 * Presentation only. It holds no state, gathers nothing, and calls nothing but
 * `onToggle` — the diagnostics screen owns the expansion state so that "Expand
 * all" can reach sections derived from the snapshot (see lib/diagnostics/
 * collapse.ts). Toggling cannot mutate a snapshot, run a probe, load a model or
 * write to the database, because there is nothing here to do it with.
 *
 * Two things it is careful about:
 *
 *  - **A closed section still says what it found.** `summary` is the one line
 *    that replaces the body, and `attention` — a failure the section is
 *    reporting — is rendered conspicuously whether the section is open or not.
 *    A collapsed card that hid a runtime error would be worse than a long one.
 *  - **The body is not built while closed.** `children` may be a function, and
 *    it is called only when `expanded`. That is what keeps a section holding
 *    hundreds of native log lines or a per-candidate dump from constructing
 *    them at all. Passing a plain node is fine for a handful of rows.
 *
 * Text selectability is the caller's: this wraps the body in a plain View and
 * changes nothing about it, so a `selectable` Text stays selectable when open.
 */
export function CollapsibleSection({
  id,
  title,
  summary,
  expanded,
  onToggle,
  attention = false,
  children,
}: {
  /** Stable id, passed back to `onToggle`. */
  id: string;
  title: string;
  /** The one line shown in place of the body. Omitted when none is useful. */
  summary?: string;
  expanded: boolean;
  onToggle: (id: string) => void;
  /** This section is reporting a failure; keep it conspicuous when closed. */
  attention?: boolean;
  children: ReactNode | (() => ReactNode);
}) {
  // Always when closed, because it is standing in for the body. Also when open
  // and the section is reporting a failure, so scrolling past an expanded card
  // does not lose the one line that named it.
  const showSummary = Boolean(summary) && (!expanded || attention);
  return (
    <View style={styles.section}>
      <TouchableOpacity
        onPress={() => onToggle(id)}
        activeOpacity={0.6}
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={`${title}${expanded ? ", expanded" : ", collapsed"}`}
        testID={`diag-section-toggle/${id}`}
        style={styles.header}
      >
        <View style={styles.headerText}>
          <View style={styles.titleRow}>
            <Text style={[styles.title, attention && styles.titleAttention]}>{title}</Text>
            {attention && (
              <View style={styles.badge}>
                <Text style={styles.badgeText}>!</Text>
              </View>
            )}
          </View>
          {showSummary && (
            <Text
              style={[styles.summary, attention && styles.summaryAttention]}
              // Bounded only while CLOSED. Closed, this line stands in for the
              // body and the header has to stay short, so two lines — not one,
              // because most backend errors do not fit on a phone in one.
              //
              // Open, it is shown only when the section is reporting a failure,
              // and there it is the sentence naming the failure with the whole
              // body underneath it: clipping it with an ellipsis hid the half
              // that said what was wrong, in the one state where it matters
              // most. An expanded section has room, so it wraps in full.
              numberOfLines={expanded ? undefined : 2}
            >
              {summary}
            </Text>
          )}
        </View>
        {/* A caret, not an icon font: this screen has no icon dependency and a
            rotated glyph is one less thing to fail to load on a device whose
            diagnostics are already being read because something went wrong. */}
        <Text style={styles.caret}>{expanded ? "⌃" : "⌄"}</Text>
      </TouchableOpacity>
      {expanded && (
        <View style={styles.body} testID={`diag-section-body/${id}`}>
          {typeof children === "function" ? children() : children}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  section: { marginTop: spacing.lg },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
    backgroundColor: colors.surface,
    borderRadius: radii.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  headerText: { flex: 1, minWidth: 0 },
  titleRow: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
  title: { ...typography.sectionTitle, color: colors.textSecondary },
  titleAttention: { color: colors.error },
  badge: {
    minWidth: 18,
    paddingHorizontal: 5,
    borderRadius: radii.full,
    backgroundColor: colors.errorBg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.error,
    alignItems: "center",
  },
  badgeText: { ...typography.caption, color: colors.error, fontWeight: "700" },
  summary: { ...typography.caption, color: colors.textMuted, marginTop: 2 },
  summaryAttention: { color: colors.error },
  caret: { ...typography.body, color: colors.textMuted },
  body: { marginTop: spacing.sm },
});
