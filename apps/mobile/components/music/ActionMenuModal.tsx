// Reusable accessible action menu (three-dot trigger + modal sheet).
// Designed cleanly with no music-specific imports so it can later move into PTE.

import React from "react";
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";

export interface ActionMenuItem {
  id: string;
  label: string;
  onPress: () => void;
  disabled?: boolean;
  /** Shown directly under the label when disabled so impossible actions explain why. */
  disabledReason?: string;
  /** Rendered with danger tint (e.g., Delete). */
  destructive?: boolean;
  /** Draws a divider above this item (e.g., separating Delete from safe actions). */
  separatorBefore?: boolean;
  testID?: string;
}

export interface ActionMenuColors {
  surface: string;
  surfaceMuted: string;
  border: string;
  textPrimary: string;
  textSecondary: string;
  disabledText: string;
  danger: string;
  overlay: string;
}

export const ACTION_MENU_MIN_TARGET = 48;

export function ActionMenuButton(props: {
  accessibilityLabel: string;
  onPress: () => void;
  colors: Pick<ActionMenuColors, "surfaceMuted" | "border" | "textPrimary">;
  testID?: string;
  disabled?: boolean;
}) {
  return (
    <Pressable
      onPress={props.onPress}
      disabled={props.disabled}
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel}
      testID={props.testID}
      style={[
        styles.triggerBtn,
        {
          backgroundColor: props.colors.surfaceMuted,
          borderColor: props.colors.border,
        },
      ]}
    >
      <Text style={[styles.triggerDots, { color: props.colors.textPrimary }]}>{"\u22EE"}</Text>
    </Pressable>
  );
}

export function ActionMenuModal(props: {
  visible: boolean;
  title: string;
  items: readonly ActionMenuItem[];
  onClose: () => void;
  closeLabel: string;
  colors: ActionMenuColors;
  testID?: string;
  onTouch?: () => void;
}) {
  const { visible, title, items, onClose, closeLabel, colors, testID, onTouch } = props;
  if (!visible) return null;

  return (
    <Modal visible transparent animationType="fade" onRequestClose={onClose}>
      <Pressable
        style={[styles.backdrop, { backgroundColor: colors.overlay }]}
        onPress={onClose}
        onTouchStart={onTouch}
        accessibilityRole="button"
        accessibilityLabel={closeLabel}
      >
        <View
          style={[styles.sheet, { backgroundColor: colors.surface, borderColor: colors.border }]}
          testID={testID ?? "action-menu-modal"}
          onStartShouldSetResponder={() => true}
          onTouchStart={onTouch}
        >
          <Text style={[styles.title, { color: colors.textPrimary }]} numberOfLines={2}>
            {title}
          </Text>
          <ScrollView style={styles.scroll} accessibilityRole="menu">
            {items.map((item) => {
              const isDisabled = Boolean(item.disabled);
              const labelColor = isDisabled
                ? colors.disabledText
                : item.destructive
                  ? colors.danger
                  : colors.textPrimary;
              const a11yLabel =
                isDisabled && item.disabledReason
                  ? `${item.label}. ${item.disabledReason}`
                  : item.label;
              return (
                <View key={item.id}>
                  {item.separatorBefore ? (
                    <View
                      style={[styles.divider, { backgroundColor: colors.border }]}
                      testID={`action-menu-divider-${item.id}`}
                    />
                  ) : null}
                  <Pressable
                    onPress={() => {
                      if (isDisabled) return;
                      onClose();
                      item.onPress();
                    }}
                    disabled={isDisabled}
                    accessibilityRole="menuitem"
                    accessibilityLabel={a11yLabel}
                    accessibilityState={{ disabled: isDisabled }}
                    testID={item.testID ?? `action-menu-item-${item.id}`}
                    style={styles.row}
                  >
                    <Text style={[styles.rowLabel, { color: labelColor }]}>{item.label}</Text>
                    {isDisabled && item.disabledReason ? (
                      <Text style={[styles.reason, { color: colors.textSecondary }]}>
                        {item.disabledReason}
                      </Text>
                    ) : null}
                  </Pressable>
                </View>
              );
            })}
          </ScrollView>
          <Pressable
            onPress={onClose}
            accessibilityRole="button"
            testID="action-menu-close"
            style={[
              styles.closeBtn,
              { backgroundColor: colors.surfaceMuted, borderColor: colors.border },
            ]}
          >
            <Text style={[styles.closeText, { color: colors.textPrimary }]}>{closeLabel}</Text>
          </Pressable>
        </View>
      </Pressable>
    </Modal>
  );
}

const styles = StyleSheet.create({
  triggerBtn: {
    minWidth: ACTION_MENU_MIN_TARGET,
    minHeight: ACTION_MENU_MIN_TARGET,
    borderWidth: 1,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 10,
  },
  triggerDots: {
    fontSize: 20,
    fontWeight: "700",
    lineHeight: 22,
  },
  backdrop: {
    flex: 1,
    justifyContent: "center",
    padding: 16,
  },
  sheet: {
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    maxHeight: "88%",
    gap: 8,
  },
  title: {
    fontSize: 15,
    fontWeight: "600",
    paddingHorizontal: 4,
  },
  scroll: {
    maxHeight: 420,
  },
  divider: {
    height: 1,
    marginVertical: 4,
  },
  row: {
    minHeight: ACTION_MENU_MIN_TARGET,
    justifyContent: "center",
    paddingHorizontal: 8,
    paddingVertical: 10,
    borderRadius: 8,
    gap: 2,
  },
  rowLabel: {
    fontSize: 15,
    fontWeight: "500",
  },
  reason: {
    fontSize: 12,
  },
  closeBtn: {
    minHeight: ACTION_MENU_MIN_TARGET,
    borderWidth: 1,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 12,
  },
  closeText: {
    fontSize: 14,
    fontWeight: "600",
  },
});
