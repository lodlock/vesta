import React, { useEffect, useMemo, useRef, useState } from "react";
import { Alert, Modal, Pressable, ScrollView, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import type { Language, Message, ToolCallResult } from "../lib/orchestrator/types";
import { Markdown } from "./Markdown";
import { IconAction, PlayAnswerButton } from "./SpeechControls";
import { playableText } from "../lib/assist/answer-playback";
import { canSpeak } from "../lib/native/speech";
import { splitReasoning } from "../lib/orchestrator/output-channels";
import { GenerationMetadataLine } from "./GenerationMetadataLine";
import { TurnFailureNotice } from "./TurnFailureNotice";
import { PlanFailureNotice } from "./PlanFailureNotice";
import { thinksAloud } from "../lib/llm/answer-check";
import { afterThinkingAloud, lengthStop, unfinishedStop, type LengthAction } from "../lib/llm/length-stop";
import { remoteTerminalNotice, type MetadataVisibility } from "../lib/llm/generation-metadata";
import type { PlanFailureAction } from "../lib/chatgpt-plan/plan-failure";
import {
  actionLifecycle,
  outcomeText,
  successStateOf,
  type ActionLifecycle,
  type StoredActionWording,
} from "../lib/orchestrator/action-wording";
import { markdownToPlainText } from "../lib/markdown/plain-text";
import { copyTextToClipboard } from "../lib/ui/clipboard";
import { t } from "../lib/strings";
import { colors, radii, spacing, typography } from "../lib/theme";

interface Props {
  message: Message;
  awaitingConfirmation?: boolean;
  /** The user confirmed this card and its action is being dispatched right now. */
  dispatching?: boolean;
  onResolve?: (confirmed: boolean) => void;
  /**
   * Explicit provider handoffs only: confirm AND stop asking for this provider transport (it sets
   * the same "Ask before handoff" policy as Settings → Frontier providers). Absent for tool calls.
   */
  onAlwaysAllow?: () => void;
  /**
   * How much generation metadata to show. Defaults to "off" so any caller that
   * does not opt in renders exactly what it rendered before.
   */
  metadataVisibility?: MetadataVisibility;
  /**
   * Which language to render LODNARB's OWN words in — today only the deterministic
   * failure notice, whose text is generated at display time rather than stored.
   * Defaults to "en"; the chat screen passes the store's language.
   */
  language?: Language;
  /** Set on the newest answer only: what can be done after it was cut off. */
  onLength?: (action: LengthAction, message: Message) => void;
  /** A ChatGPT-plan failure's recovery action was pressed on this message. */
  onPlanAction?: (action: Exclude<PlanFailureAction, null>, message: Message) => void;
  /** Offered on every answer of a model, and on a failed one. */
  onReport?: (message: Message) => void;
}

const LENGTH_BUTTON = {
  continue: { label: "chat.continue", testID: "continue-answer" },
  "without-thinking": { label: "chat.withoutThinking", testID: "answer-without-thinking" },
  "larger-context": { label: "chat.largerContext", testID: "larger-context" },
  "final-version": { label: "chat.finalVersion", testID: "final-version" },
  again: { label: "chat.again", testID: "answer-again" },
  "more-thinking": { label: "chat.moreThinking", testID: "more-thinking" },
} as const;

/**
 * LODNARB's own words in this component. Two phrases, both about a channel
 * rather than about content, so neither can be mistaken for model output.
 */
const LABELS = {
  en: { thinking: "Thinking", thinkingOpen: "Thinking...", action: "Preparing an action…", dispatching: "Sending to the device…", cancelled: "cancelled" },
  it: { thinking: "Ragionamento", thinkingOpen: "Ragionamento...", action: "Preparo un'azione…", dispatching: "Invio al dispositivo…", cancelled: "annullata" },
} as const;

/**
 * The display split: reasoning for the Thinking block, prose for the bubble.
 *
 * Delegates to `lib/orchestrator/output-channels`, which is the one place that
 * decides where a reasoning block ends and whether bytes are protocol. The
 * local parser this replaces got two cases wrong, and both reached the user:
 *
 *   - an UNCLOSED `<think>` fell through to `{ thinking: null, content: text }`,
 *     so the raw opening tag was rendered as the answer. While a reply streams
 *     that is every reasoning turn until the close tag arrives, which is why
 *     `docs/BUGS.md` #6 reproduced intermittently.
 *   - a structured tool-call payload was ordinary content, so partial JSON
 *     flashed into the bubble token by token.
 *
 * Both are now withheld up front rather than erased afterwards.
 */
function parseThinking(text: string): {
  thinking: string | null;
  content: string;
  open: boolean;
  protocolWithheld: boolean;
} {
  return splitReasoning(text);
}

export const ChatBubble = React.memo(function ChatBubble({
  message,
  awaitingConfirmation = false,
  dispatching = false,
  onResolve,
  onAlwaysAllow,
  metadataVisibility = "off",
  language = "en",
  onLength,
  onPlanAction,
  onReport,
}: Props) {
  const isUser = message.role === "user";
  const [thinkExpanded, setThinkExpanded] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [selectOpen, setSelectOpen] = useState(false);
  const [actionHint, setActionHint] = useState<string | null>(null);
  const hintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (hintTimerRef.current !== null) clearTimeout(hintTimerRef.current);
    };
  }, []);

  const showActionHint = (label: string) => {
    if (hintTimerRef.current !== null) clearTimeout(hintTimerRef.current);
    setActionHint(label);
    const timer = setTimeout(() => {
      hintTimerRef.current = null;
      setActionHint(null);
    }, 2200);
    timer.unref?.();
    hintTimerRef.current = timer;
  };

  const toolCall = useMemo(() => {
    if (!message.toolCall) return null;
    try { return JSON.parse(message.toolCall); }
    catch { return null; }
  }, [message.toolCall]);

  const toolResult = useMemo((): ToolCallResult | null => {
    if (!message.toolResult) return null;
    try { return JSON.parse(message.toolResult); }
    catch { return null; }
  }, [message.toolResult]);

  // Where this message's action stands (BUGS #123), from what is recorded: the live card, a
  // dispatch in flight, or the stored result. Undefined for a message with no action, and for an
  // old proposal stored before its lifecycle wording was (nothing is inferred for it).
  const wording: StoredActionWording | null =
    toolCall && toolCall.wording && typeof toolCall.wording.pending === "string" ? toolCall.wording : null;
  const actionState: ActionLifecycle | undefined = !toolCall
    ? undefined
    : awaitingConfirmation
      ? "awaiting_confirmation"
      : dispatching
        ? "proposed"
        : toolResult
          ? actionLifecycle(toolResult, { successState: wording?.successState ?? successStateOf(toolCall.tool) })
          : wording
            ? "cancelled"
            : undefined;
  // A proposal's bubble says what became of it. The stored text stays the question the user was
  // asked (it is what history replays); the bubble shows the outcome in its place, worded only
  // from the stored result: never "set" before a successful dispatch.
  const actionText =
    !isUser && wording && !awaitingConfirmation
      ? dispatching
        ? LABELS[language].dispatching
        : outcomeText(wording, toolResult, language)
      : null;

  const { thinking, content } = useMemo(() => {
    if (isUser) return { thinking: null, content: message.content };
    const split = parseThinking(message.content);
    // `message.reasoning` is set only where `content` is NOT the model's own
    // prose — a tool result, a confirm card, a guard's refusal — so there is
    // nothing in `content` for the parser to find and the block would simply
    // not be drawn. It never overrides a block the content carries itself:
    // that one is the answer's own reasoning, byte-for-byte.
    return split.thinking
      ? split
      : { ...split, thinking: message.reasoning ?? null };
  }, [message.content, message.reasoning, isUser]);
  const hasAnswer = !!content?.trim() || !!message.toolCall;
  const cut = isUser ? null : message.unfinished ? unfinishedStop(message.unfinished, language, hasAnswer)
    : message.generation ? lengthStop(message.generation, language, hasAnswer) : null;
  const aloud = useMemo(
    () => !isUser && !message.toolCall && !!message.generation && !message.generation.remote && thinksAloud(content ?? ""),
    [content, isUser, message.toolCall, message.generation],
  );
  // To go on from such an answer would be more of the same.
  const actions = [
    ...(aloud ? afterThinkingAloud(message.generation!) : []),
    ...(cut?.actions.filter((a) => !aloud || a !== "continue") ?? []),
  ];

  const copyableText = useMemo(() => {
    if (actionText) return actionText;
    if (!content) return "";
    return isUser ? content : markdownToPlainText(content);
  }, [actionText, content, isUser]);

  const handleCopyText = (text: string) => {
    const res = copyTextToClipboard(text);
    if (!res.ok) {
      Alert.alert(
        t("chat.copyFailedTitle"),
        t(res.reason === "too_large" ? "chat.copyTooLarge" : "chat.copyFailed"),
      );
      return;
    }
    showActionHint(t("chat.copied"));
  };

  return (
    <View style={[styles.row, isUser ? styles.rowUser : styles.rowAssistant]}>
      <Pressable
        onLongPress={copyableText ? () => setMenuOpen(true) : undefined}
        accessible={false}
        testID="message-bubble-pressable"
        style={[
          styles.bubble,
          isUser ? styles.bubbleUser : styles.bubbleAssistant,
          // The failure notice is its own bordered card, so the bubble around
          // it drops its padding (which would otherwise nest) and takes more
          // width: the explanation is a sentence or two, not a chat line.
          message.failure || (message.planFailure && !message.content.trim()) ? styles.bubbleFailure : null,
        ]}
      >
        {/* Thinking block */}
        {thinking && (
          <View style={styles.thinkBlock}>
            <TouchableOpacity
              onPress={() => setThinkExpanded((v) => !v)}
              activeOpacity={0.7}
            >
              <Text style={styles.thinkLabel}>
                {thinkExpanded
                  ? `▾ ${LABELS[language].thinking}`
                  : `▸ ${LABELS[language].thinkingOpen}`}
              </Text>
            </TouchableOpacity>
            {thinkExpanded && (
              <Text style={styles.thinkText}>{thinking}</Text>
            )}
          </View>
        )}

        {/* A turn that produced no answer. Rendered INSTEAD of content and of
            the tool badge, because there is neither: `content` is empty on such
            a message and no tool ran. Never Markdown — nothing about this may
            read as something a model wrote. See ./TurnFailureNotice. */}
        {message.failure && (
          <TurnFailureNotice failure={message.failure} language={language} />
        )}

        {/* An answered proposal: its outcome, in place of the question it asked. */}
        {actionText ? (
          <Text style={[styles.text, styles.actionOutcome]} testID="action-outcome-text">
            {actionText}
          </Text>
        ) : null}

        {/* Main content — markdown for the assistant, plain text for the user */}
        {!actionText && content ? (
          isUser ? (
            <Text style={[styles.text, styles.textUser]}>{content}</Text>
          ) : (
            <Markdown content={content} color={colors.assistantText} />
          )
        ) : null}

        {/* A remote answer that did not complete says so whatever the metadata setting is:
            partial text must never read as a finished answer, before or after a restart. */}
        {!isUser && message.generation && remoteTerminalNotice(message.generation, language) && (
          <Text style={styles.incomplete} testID="remote-terminal-notice">
            {remoteTerminalNotice(message.generation, language)}
          </Text>
        )}

        {/* A local answer that ended on a length limit says so whatever the metadata setting is:
            it was cut off, not finished. From the message's own stored run record. */}
        {cut && (
          <Text style={styles.incomplete} testID="length-limit-notice">
            {cut.notice}
          </Text>
        )}
        {aloud && <Text style={styles.incomplete} testID="thinks-aloud">{t("chat.thinksAloud")}</Text>}
        {onLength && actions.map((action) => (
          <TouchableOpacity key={action} onPress={() => onLength(action, message)} style={styles.continueBtn} activeOpacity={0.7}
            accessibilityRole="button" testID={LENGTH_BUTTON[action].testID}>
            <Text style={styles.alwaysText}>{t(LENGTH_BUTTON[action].label)}</Text>
          </TouchableOpacity>
        ))}

        {/* A ChatGPT-plan turn that did not complete, with its recovery action. In memory only. */}
        {message.planFailure && message.planFailure.kind !== "stopped" && (
          <PlanFailureNotice
            failure={message.planFailure}
            language={language}
            onAction={onPlanAction ? (a) => onPlanAction(a, message) : undefined}
          />
        )}
        {message.planFailure?.kind === "stopped" && !message.content.trim() && !message.generation && (
          <Text style={styles.incomplete} testID="remote-stopped-notice">
            {language === "it" ? "Interrotta prima che arrivasse una risposta." : "Stopped before any answer arrived."}
          </Text>
        )}

        {/* Tool badge */}
        {toolCall && (() => {
          // Success only for a successful result; a declined or unanswered card is neutral, not
          // an error, and never a tick.
          const done = actionState === "completed" || actionState === "dispatched";
          const bad = actionState === "failed" || actionState === "refused";
          return (
            <View style={[styles.toolBadge, done ? styles.toolSuccess : bad ? styles.toolError : styles.toolPending]}>
              <Text style={[styles.toolBadgeText, done ? styles.toolSuccessText : bad ? styles.toolErrorText : styles.toolPendingText]}>
                {toolCall.tool?.replace(/_/g, " ")}
                {done ? "  ✓" : bad ? "  ✗" : actionState === "cancelled" ? ` · ${LABELS[language].cancelled}` : ""}
              </Text>
            </View>
          );
        })()}

        {/* How this answer was produced. Assistant messages only: a user
            message has no generation behind it, and a timestamp on one is a
            different feature. A deterministic or router answer has no
            generation but does have a producer record, and shows that alone.
            Absent for every message written before either was recorded. */}
        {!isUser && (message.generation || message.producer) && (
          <GenerationMetadataLine
            metadata={message.generation}
            producer={message.producer}
            actionState={actionState === "awaiting_confirmation" || actionState === "proposed" ? undefined : actionState}
            visibility={metadataVisibility}
          />
        )}

        {/* Confirmation prompt for a destructive action awaiting approval */}
        {awaitingConfirmation && (
          <View style={styles.confirmRow}>
            <TouchableOpacity
              style={[styles.confirmBtn, styles.confirmYes]}
              onPress={() => onResolve?.(true)}
              activeOpacity={0.7}
              accessibilityRole="button"
              accessibilityLabel="Confirm action"
            >
              <Text style={styles.confirmYesText}>Confirm</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.confirmBtn, styles.confirmNo]}
              onPress={() => onResolve?.(false)}
              activeOpacity={0.7}
              accessibilityRole="button"
              accessibilityLabel="Cancel action"
            >
              <Text style={styles.confirmNoText}>Cancel</Text>
            </TouchableOpacity>
          </View>
        )}
        {awaitingConfirmation && onAlwaysAllow && (
          <TouchableOpacity
            onPress={onAlwaysAllow}
            activeOpacity={0.7}
            accessibilityRole="button"
            accessibilityLabel="Send and don't ask again for this handoff"
          >
            <Text style={styles.alwaysText}>
              {language === "it" ? "Invia e non chiedere più per questo passaggio" : "Send and don't ask again for this handoff"}
            </Text>
          </TouchableOpacity>
        )}

        {/* Compact icon row at the bottom of the bubble (extensible for future actions). */}
        {(() => {
          const showPlay = !isUser && !actionText && !awaitingConfirmation && Boolean(content) && canSpeak() && Boolean(playableText(content ?? ""));
          const showCopy = !isUser && !awaitingConfirmation && Boolean(copyableText);
          const showReport = Boolean(
            onReport &&
            !isUser &&
            !awaitingConfirmation &&
            !dispatching &&
            (message.failure || message.generation || (message.planFailure && message.planFailure.kind !== "stopped")),
          );
          const showMore = !awaitingConfirmation && Boolean(copyableText);
          const iconItems: React.ReactNode[] = [];
          if (showPlay) {
            iconItems.push(
              <PlayAnswerButton
                key="play"
                content={content}
                language={language}
                onLongPressLabel={showActionHint}
              />,
            );
          }
          if (showCopy) {
            const copyLabel = t("chat.copy");
            iconItems.push(
              <IconAction
                key="copy"
                glyph={"⧉\uFE0E"}
                label={copyLabel}
                onPress={() => handleCopyText(copyableText)}
                onLongPress={() => showActionHint(copyLabel)}
                testID="copy-answer"
              />,
            );
          }
          if (showReport && onReport) {
            const reportLabel = t("bug.report");
            iconItems.push(
              <IconAction
                key="report"
                glyph={"⚑\uFE0E"}
                label={reportLabel}
                onPress={() => onReport(message)}
                onLongPress={() => showActionHint(reportLabel)}
                testID="report-answer"
              />,
            );
          }
          if (showMore) {
            const moreLabel = t("chat.menu.more");
            iconItems.push(
              <IconAction
                key="more"
                glyph={"⋯\uFE0E"}
                label={moreLabel}
                color={isUser ? colors.userText : undefined}
                onPress={() => setMenuOpen(true)}
                onLongPress={() => showActionHint(moreLabel)}
                testID="more-message-actions"
              />,
            );
          }
          if (iconItems.length === 0) return null;
          return (
            <View style={styles.actionIconWrap}>
              <View
                style={styles.actionIconRow}
                accessibilityLabel={t("chat.actionsLabel")}
                testID="bubble-action-row"
              >
                {iconItems}
              </View>
              {actionHint ? (
                <Text style={[styles.actionHint, isUser && styles.textUser]} testID="bubble-action-hint">
                  {actionHint}
                </Text>
              ) : null}
            </View>
          );
        })()}
      </Pressable>

      <Modal
        visible={menuOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setMenuOpen(false)}
      >
        <Pressable
          style={styles.modalBackdrop}
          onPress={() => setMenuOpen(false)}
          accessible={false}
        >
          <Pressable style={styles.modalCard} onPress={() => {}} testID="message-menu">
            <Text style={styles.modalTitle}>{t("chat.menu.title")}</Text>
            <TouchableOpacity
              style={styles.menuItem}
              accessibilityRole="button"
              testID="message-menu-copy"
              onPress={() => {
                setMenuOpen(false);
                handleCopyText(copyableText);
              }}
            >
              <Text style={styles.menuItemText}>{t("chat.copy")}</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.menuItem}
              accessibilityRole="button"
              testID="message-menu-select"
              onPress={() => {
                setMenuOpen(false);
                setSelectOpen(true);
              }}
            >
              <Text style={styles.menuItemText}>{t("chat.selectText")}</Text>
            </TouchableOpacity>
            {Boolean(
              onReport &&
              !isUser &&
              !awaitingConfirmation &&
              !dispatching &&
              (message.failure || message.generation || (message.planFailure && message.planFailure.kind !== "stopped")),
            ) ? (
              <TouchableOpacity
                style={styles.menuItem}
                accessibilityRole="button"
                testID="message-menu-report"
                onPress={() => {
                  setMenuOpen(false);
                  onReport?.(message);
                }}
              >
                <Text style={styles.menuItemText}>{t("chat.menu.report")}</Text>
              </TouchableOpacity>
            ) : null}
            <TouchableOpacity
              style={styles.menuItem}
              accessibilityRole="button"
              testID="message-menu-close"
              onPress={() => setMenuOpen(false)}
            >
              <Text style={styles.menuCloseText}>{t("chat.menu.close")}</Text>
            </TouchableOpacity>
          </Pressable>
        </Pressable>
      </Modal>

      <Modal
        visible={selectOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setSelectOpen(false)}
      >
        <View style={styles.modalBackdrop}>
          <View style={styles.selectCard}>
            <Text style={styles.modalTitle}>{t("chat.selectTextTitle")}</Text>
            <ScrollView style={styles.selectScroll}>
              {thinkExpanded && thinking ? (
                <Text selectable style={styles.selectThinkingText} testID="message-select-thinking">
                  {thinking}
                </Text>
              ) : null}
              <Text selectable style={styles.selectBodyText} testID="message-select-text">
                {copyableText}
              </Text>
            </ScrollView>
            <View style={styles.selectActions}>
              <TouchableOpacity
                style={styles.menuItem}
                accessibilityRole="button"
                testID="message-select-copy"
                onPress={() => {
                  handleCopyText(copyableText);
                }}
              >
                <Text style={styles.alwaysText}>{t("chat.copy")}</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={styles.menuItem}
                accessibilityRole="button"
                testID="message-select-close"
                onPress={() => setSelectOpen(false)}
              >
                <Text style={styles.menuCloseText}>{t("chat.menu.close")}</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
});

/**
 * The reply as it arrives, by channel.
 *
 * Three states and they are mutually exclusive by construction, because
 * `splitReasoning` never puts protocol bytes in `content`:
 *
 *   reasoning          shown in the Thinking block, live, as LODNARB's policy
 *                      allows. Labelled as still open while it is.
 *   protocol withheld  a structured payload is accumulating. The user is told
 *                      an action is being prepared; the payload itself is NOT
 *                      rendered, not even partially, and so never has to be
 *                      erased. `onStreamReset` only ever covered two of the
 *                      paths that need it.
 *   prose              ordinary text, the only channel that becomes an answer.
 */
export function StreamingBubble({
  text,
  language = "en",
  onFinalVersion,
}: {
  text: string;
  language?: Language;
  /** Ends this answer and asks for the finished text alone. */
  onFinalVersion?: () => void;
}) {
  const { thinking, content, open, protocolWithheld } = parseThinking(text);
  const labels = LABELS[language];

  return (
    <View style={[styles.row, styles.rowAssistant]}>
      <View style={[styles.bubble, styles.bubbleAssistant]}>
        {thinking && (
          <View style={styles.thinkBlock}>
            <Text style={styles.thinkLabel}>
              {open ? `▾ ${labels.thinkingOpen}` : `▾ ${labels.thinking}`}
            </Text>
            <Text style={styles.thinkText}>{thinking}</Text>
          </View>
        )}
        {protocolWithheld ? (
          <Text style={[styles.text, styles.textAssistant, styles.protocolNotice]}>
            {labels.action}
          </Text>
        ) : (
          <Text style={[styles.text, styles.textAssistant]}>{content || "..."}</Text>
        )}
        {onFinalVersion && !protocolWithheld && content && thinksAloud(content) ? (
          <>
            <Text style={styles.incomplete}>{t("chat.thinksAloud")}</Text>
            <TouchableOpacity onPress={onFinalVersion} style={styles.continueBtn} activeOpacity={0.7}
              accessibilityRole="button" testID="final-version-now">
              <Text style={styles.alwaysText}>{t("chat.finalVersion")}</Text>
            </TouchableOpacity>
          </>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    paddingHorizontal: 16,
    marginVertical: 4,
  },
  rowUser: {
    alignItems: "flex-end",
  },
  rowAssistant: {
    alignItems: "flex-start",
  },
  bubble: {
    maxWidth: "82%",
    borderRadius: radii.lg,
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  bubbleUser: {
    backgroundColor: colors.userBubble,
    borderBottomRightRadius: 4,
  },
  bubbleAssistant: {
    backgroundColor: colors.assistantBubble,
    borderBottomLeftRadius: 4,
    borderWidth: 1,
    borderColor: colors.border,
  },
  protocolNotice: {
    fontStyle: "italic",
    opacity: 0.75,
  },
  incomplete: {
    ...typography.caption,
    color: colors.warning,
    marginTop: 6,
  },
  continueBtn: {
    minHeight: 48,
    justifyContent: "center",
    alignSelf: "flex-start",
    paddingRight: 16,
  },
  bubbleFailure: {
    maxWidth: "96%",
    paddingHorizontal: 0,
    paddingVertical: 0,
    backgroundColor: "transparent",
    borderWidth: 0,
  },
  text: {
    ...typography.body,
  },
  actionOutcome: {
    color: colors.assistantText,
  },
  textUser: {
    color: colors.userText,
  },
  textAssistant: {
    color: colors.assistantText,
  },
  // Thinking block
  thinkBlock: {
    marginBottom: 8,
    paddingBottom: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.divider,
  },
  thinkLabel: {
    color: colors.accent,
    fontSize: 12,
    fontWeight: "600",
    letterSpacing: 0.3,
    marginBottom: 4,
  },
  thinkText: {
    color: colors.textMuted,
    ...typography.bodySmall,
    fontStyle: "italic",
  },
  // Tool badge
  toolBadge: {
    marginTop: 8,
    borderRadius: radii.sm,
    paddingHorizontal: 10,
    paddingVertical: 5,
    alignSelf: "flex-start",
  },
  toolSuccess: {
    backgroundColor: colors.successBg,
  },
  toolError: {
    backgroundColor: colors.errorBg,
  },
  toolPending: {
    backgroundColor: colors.accentMuted,
  },
  toolBadgeText: {
    ...typography.caption,
    fontWeight: "600",
  },
  toolSuccessText: {
    color: colors.success,
  },
  toolErrorText: {
    color: colors.error,
  },
  toolPendingText: {
    color: colors.accent,
  },
  // Confirmation buttons
  confirmRow: {
    flexDirection: "row",
    gap: 8,
    marginTop: 10,
  },
  confirmBtn: {
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: radii.sm,
  },
  confirmYes: {
    backgroundColor: colors.accent,
  },
  confirmYesText: {
    color: "#fff",
    fontSize: 14,
    fontWeight: "600",
  },
  confirmNo: {
    backgroundColor: "transparent",
    borderWidth: 1,
    borderColor: colors.border,
  },
  confirmNoText: {
    color: colors.textSecondary,
    fontSize: 14,
    fontWeight: "600",
  },
  alwaysText: {
    color: colors.accent,
    fontSize: 13,
    marginTop: 8,
  },
  actionIconWrap: {
    marginTop: 6,
    gap: 2,
  },
  actionIconRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 20,
  },
  actionHint: {
    ...typography.caption,
    color: colors.textSecondary,
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: colors.overlay,
    justifyContent: "center",
    padding: spacing.lg,
  },
  modalCard: {
    backgroundColor: colors.surface,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.md,
    gap: spacing.xs,
  },
  selectCard: {
    backgroundColor: colors.surface,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.lg,
    maxHeight: "80%",
    gap: spacing.sm,
  },
  modalTitle: {
    ...typography.body,
    fontWeight: "600",
    color: colors.textPrimary,
    marginBottom: spacing.xs,
  },
  menuItem: {
    minHeight: 44,
    justifyContent: "center",
    paddingHorizontal: spacing.sm,
  },
  menuItemText: {
    ...typography.body,
    color: colors.textPrimary,
  },
  menuCloseText: {
    ...typography.body,
    color: colors.textSecondary,
  },
  selectScroll: {
    maxHeight: 360,
  },
  selectThinkingText: {
    ...typography.bodySmall,
    color: colors.textMuted,
    fontStyle: "italic",
    marginBottom: spacing.md,
  },
  selectBodyText: {
    ...typography.body,
    color: colors.textPrimary,
  },
  selectActions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: spacing.md,
  },
});
