// A settings form that keeps the field being typed in above the soft keyboard.
//
// The device bug: Frontier providers → Add custom provider → OpenAI-compatible API, tap a field,
// and the keyboard covered all three inputs. The screen was a bare ScrollView: it kept its full
// height under the keyboard, so the furthest it could scroll still left the fields behind the
// keys. The memories screen had the same bug and fixed it locally; this is that fix made shared,
// built on the same two pieces in lib/ui/keyboard:
//
//   • the keyboard's OVERLAP is padding on the frame, so the scroll view's own viewport ends at
//     the top of the keys and the last field becomes reachable;
//   • the focused field is measured against the scroll content and scrolled into view with
//     `revealOffset`, which declines to move when it is already visible.
//
// No Android manifest or window-mode change: `useKeyboardHeight` measures the overlap, which is
// zero where the window did resize and the keyboard's height where it did not.
//
// A `FormField` inside this view reveals its whole block — label, input and helper — so the user
// sees what they are typing into, not only the input line. A bare TextInput inside it is still
// revealed (the focused input itself) when the keyboard opens.

import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, type ComponentRef } from "react";
import {
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type StyleProp,
  type TextInputProps,
  type ViewStyle,
} from "react-native";
import { revealOffset, useKeyboardHeight } from "../lib/ui/keyboard";
import { colors, radii, spacing, typography } from "../lib/theme";

// RN 0.88 types ScrollView and View as function components, so the component
// name is no longer its instance type. The ref type is what the ref holds.
type ScrollViewRef = ComponentRef<typeof ScrollView>;
type ViewRef = ComponentRef<typeof View>;

/** Room left between a revealed field and the viewport edge. The content's bottom padding must be at least this. */
export const FORM_REVEAL_GAP = spacing.lg;

interface FormReveal {
  focus(target: ViewRef | null): void;
  blur(target: ViewRef | null): void;
}

const FormRevealContext = createContext<FormReveal | null>(null);

/** Something `measureLayout` can be called on — a host component instance. */
type Measurable = {
  measureLayout?: (
    relativeTo: unknown,
    onSuccess: (x: number, y: number, width: number, height: number) => void,
    onFail?: () => void,
  ) => void;
};

interface Props {
  children: React.ReactNode;
  style?: StyleProp<ViewStyle>;
  contentContainerStyle?: StyleProp<ViewStyle>;
  testID?: string;
}

export function KeyboardAwareScrollView({ children, style, contentContainerStyle, testID }: Props) {
  const keyboardHeight = useKeyboardHeight();
  const scrollRef = useRef<ScrollViewRef>(null);
  const viewportHeight = useRef(0);
  const scrollY = useRef(0);
  /** The FormField block being edited, while its input has focus. */
  const target = useRef<ViewRef | null>(null);

  /**
   * Scroll the field being edited into view, if it is not already. Asked on focus, when the
   * keyboard reports a new overlap, and when the viewport shrinks under the new padding — any of
   * the three can be the one that leaves the field covered, and asking is free when nothing moves.
   */
  const reveal = useCallback(() => {
    const scroll = scrollRef.current as (ScrollViewRef & { getInnerViewRef?: () => unknown }) | null;
    const field = (target.current ?? TextInput.State?.currentlyFocusedInput?.() ?? null) as Measurable | null;
    const content = scroll?.getInnerViewRef?.();
    if (!scroll || !field || !content || typeof field.measureLayout !== "function") return;
    field.measureLayout(
      content,
      (_x, y, _w, height) => {
        const offset = revealOffset({
          cardTop: y,
          cardHeight: height,
          viewportHeight: viewportHeight.current,
          scrollY: scrollY.current,
          gap: FORM_REVEAL_GAP,
        });
        if (offset !== null) scroll.scrollTo({ y: offset, animated: true });
      },
      () => undefined,
    );
  }, []);

  useEffect(() => {
    if (keyboardHeight > 0) reveal();
  }, [keyboardHeight, reveal]);

  const onLayout = useCallback(
    (e: LayoutChangeEvent) => {
      const height = e.nativeEvent.layout.height;
      if (height === viewportHeight.current) return;
      viewportHeight.current = height;
      reveal();
    },
    [reveal],
  );

  const onScroll = useCallback((e: NativeSyntheticEvent<NativeScrollEvent>) => {
    scrollY.current = e.nativeEvent.contentOffset.y;
  }, []);

  const ctx = useMemo<FormReveal>(
    () => ({
      focus(t) {
        target.current = t;
        reveal();
      },
      blur(t) {
        if (target.current === t) target.current = null;
      },
    }),
    [reveal],
  );

  return (
    <View style={[styles.frame, { paddingBottom: keyboardHeight }]} testID={testID ? `${testID}-frame` : undefined}>
      <FormRevealContext.Provider value={ctx}>
        <ScrollView
          ref={scrollRef}
          style={style}
          contentContainerStyle={contentContainerStyle}
          onLayout={onLayout}
          onScroll={onScroll}
          scrollEventThrottle={16}
          // The first tap on Save/Create while the keyboard is up must reach the button, not
          // only dismiss the keyboard.
          keyboardShouldPersistTaps="handled"
          testID={testID}
        >
          {children}
        </ScrollView>
      </FormRevealContext.Provider>
    </View>
  );
}

interface FormFieldProps extends Omit<TextInputProps, "accessibilityLabel"> {
  /** Persistent: shown above the input whether or not it has a value. */
  label: string;
  optional?: boolean;
  /** One short line under the input, only where the label and placeholder are not enough. */
  helper?: string;
  /** Why the last submit refused this field, shown under the input; null/undefined when it is fine. */
  error?: string | null;
}

/** A labelled input. The label, not the placeholder, says what the field is. */
export function FormField({ label, optional = false, helper, error, style, onFocus, onBlur, testID, ...input }: FormFieldProps) {
  const ctx = useContext(FormRevealContext);
  const block = useRef<ViewRef>(null);
  return (
    <View ref={block} collapsable={false} style={styles.field} testID={testID ? `${testID}-field` : undefined}>
      <Text style={styles.label}>
        {label}
        {optional ? <Text style={styles.optional}> (optional)</Text> : null}
      </Text>
      <TextInput
        {...input}
        testID={testID}
        accessibilityLabel={optional ? `${label} (optional)` : label}
        placeholderTextColor={colors.textPlaceholder}
        style={[styles.input, error ? styles.inputError : null, style]}
        onFocus={(e) => {
          ctx?.focus(block.current);
          onFocus?.(e);
        }}
        onBlur={(e) => {
          ctx?.blur(block.current);
          onBlur?.(e);
        }}
      />
      {error ? (
        <Text style={styles.error} accessibilityLiveRegion="polite" testID={testID ? `${testID}-error` : undefined}>
          {error}
        </Text>
      ) : null}
      {helper ? <Text style={styles.helper}>{helper}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  frame: { flex: 1, backgroundColor: colors.bg },
  field: { marginVertical: spacing.xs },
  label: { ...typography.bodySmall, fontWeight: "600", color: colors.textPrimary, marginBottom: spacing.xs },
  optional: { fontWeight: "400", color: colors.textMuted },
  input: {
    ...typography.body,
    color: colors.textPrimary,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.sm,
    padding: spacing.md,
  },
  inputError: { borderColor: colors.error },
  error: { ...typography.bodySmall, color: colors.error, marginTop: spacing.xs },
  helper: { ...typography.caption, color: colors.textMuted, marginTop: spacing.xs },
});
