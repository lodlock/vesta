import React, { useRef, useEffect, useLayoutEffect, useCallback, useState } from "react";
import {
  View,
  FlatList,
  Text,
  Image,
  StyleSheet,
  TouchableOpacity,
  KeyboardAvoidingView,
  Platform,
  Alert,
  Linking,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import { useRouter, useNavigation, useFocusEffect } from "expo-router";
import { offerLargerContext } from "../../lib/context/offer";
import type { LengthAction } from "../../lib/llm/length-stop";
import { useChatStore } from "../../lib/store/chat-store";
import { ChatBubble, StreamingBubble } from "../../components/ChatBubble";
import { ChatInput } from "../../components/ChatInput";
import { ChatTitle, CHAT_TITLE_HEADER_OPTIONS } from "../../components/ChatTitle";
import type { ChatInputHandle } from "../../components/ChatInput";
import { FlameIndicator } from "../../components/FlameIndicator";
import { NoticeBanner } from "../../components/NoticeBanner";
import { FallbackConsentDialog } from "../../components/FallbackConsentDialog";
import { StallRecoveryDialog } from "../../components/StallRecoveryDialog";
import { ThreadModelBar, ThreadModelPicker } from "../../components/ThreadModelPicker";
import { CancelLoad } from "../../components/CancelLoad";
import { ModelLoadingText } from "../../components/ModelLoadingText";
import { useLoadProgress } from "../../lib/llm/load-progress";
import { NEW_CHAT_DRAFT } from "../../lib/chat/drafts";
import { keepPlace } from "../../lib/chat/place";
import { measureRoom } from "../../lib/context/room-device";
import { afterFirstScreen } from "../../lib/navigation/first-screen";
import { SpeechBar } from "../../components/SpeechControls";
import { OwnInstructionsBar } from "../../components/OwnInstructionsBar";
import { WritingModeBar, WritingModePicker } from "../../components/WritingModePicker";
import { loadPrompts, usePromptStore } from "../../lib/store/prompt-store";
import { loadSampling, useSamplingStore } from "../../lib/store/sampling-store";
import { useWritingModeStore, writingModeFor } from "../../lib/store/writing-mode-store";
import { useThreadRoutingStore } from "../../lib/store/thread-routing-store";
import { DEFAULT_THREAD_ROUTING } from "../../lib/models/thread-routing";
import { confirmNpuTarget } from "../../lib/models/npu-fit-prompt";
import { t } from "../../lib/strings";
import { moreThinking } from "../../lib/llm/thinking-budget";
import { CONTINUE_PROMPT } from "../../lib/assist/long-answer";
import {
  widgetPromptNeedsFreshConversation,
  type WidgetLink,
} from "../../lib/navigation/widget-link";
import { useShellStore } from "../../lib/navigation/shell-store";
import { useKeyboardHeight } from "../../lib/ui/keyboard";
import { reportError, reportMessage, reportNow } from "../../lib/bug-reports/capture";
import { openReport } from "../../lib/bug-reports/open";
import { atEndAfter, loadFollow, movesWith, useFollow } from "../../lib/chat/follow";
import { colors, spacing, typography, radii } from "../../lib/theme";
import { PLATFORM } from "../../lib/brand";
import { nextBackronym } from "../../lib/backronyms";
import type { Language, Message } from "../../lib/orchestrator/types";
import { stopAcknowledgement } from "../../lib/chat/stop-acknowledgement";
import { MANAGE_USAGE_URL } from "../../lib/chatgpt-plan/contract";

/**
 * The "assistant is responding" placeholder, and WHOSE thread it belongs to.
 *
 * `responding` is not `isGenerating`. The engine is process-global and the
 * composer's Stop button is drawn from the global flag on purpose — a turn is
 * in flight whichever conversation is on screen. But a placeholder bubble is a
 * claim about THIS conversation, and drawing it from the global flag meant
 * that leaving a thread mid-turn showed every other thread a response in
 * progress that it was never going to get. Observed while a fallback turn was
 * stranded, which is only the case that held the flag long enough to notice.
 *
 * So the caller passes a boolean that already has the conversation in it, and
 * this component cannot accidentally widen it again.
 */
const StreamingFooter = React.memo(function StreamingFooter({
  responding,
  streamingText,
  language,
  onFinalVersion,
}: {
  responding: boolean;
  streamingText: string;
  language: Language;
  onFinalVersion?: () => void;
}) {
  if (!responding) return null;

  // Show flame indicator when waiting for first token, streaming bubble once text arrives
  if (!streamingText) return <FlameIndicator />;
  // The language is LODNARB's own, for the two channel labels the bubble draws
  // ("Thinking...", "Preparing an action…") — never for model output.
  return <StreamingBubble text={streamingText} language={language} onFinalVersion={onFinalVersion} />;
});

/** An answer is being written in the chat on screen. */
function writingHere(): boolean {
  const s = useChatStore.getState();
  return s.isGenerating && s.generatingConversationId === s.conversationId;
}

export default function ChatScreen() {
  const router = useRouter();
  const navigation = useNavigation();
  const flatListRef = useRef<FlatList<Message>>(null);
  const lastScrollRef = useRef(0);
  const chatInputRef = useRef<ChatInputHandle>(null);
  const keyboardHeight = useKeyboardHeight();

  const messages = useChatStore((s) => s.messages);
  const isGenerating = useChatStore((s) => s.isGenerating);
  // Whether the in-flight turn is THIS conversation's. The composer still reads
  // the global flag below — a second send must be refused and Stop must be
  // reachable wherever the user is — but the placeholder bubble does not.
  const responding = useChatStore(
    (s) => s.isGenerating && s.generatingConversationId === s.conversationId,
  );
  // The thread on screen, for the one component that must be scoped to it by
  // construction rather than by its own reading of the store.
  const conversationId = useChatStore((s) => s.conversationId);
  const streamingText = useChatStore((s) => s.streamingText);
  // An accepted Stop for THIS conversation's turn, acknowledged until the turn
  // ends — the first press latches; a load in progress cannot be interrupted.
  const stopRequested = useChatStore((s) => s.stopRequested);
  const modelLoaded = useChatStore((s) => s.modelLoaded);
  const modelBlocked = useChatStore((s) => s.modelBlocked);
  const modelNotSelected = useChatStore((s) => s.modelNotSelected);
  const modelLoadError = useChatStore((s) => s.modelLoadError);
  const modelLoading = useChatStore((s) => s.modelLoading);
  const modelResting = useChatStore((s) => s.modelResting);
  // Also a load inside an answer: this chat's own model, or a step of the list of fallbacks.
  const loadRunning = useLoadProgress((s) => s.startedAt !== null);
  const error = useChatStore((s) => s.error);
  const notice = useChatStore((s) => s.notice);
  const dismissNotice = useChatStore((s) => s.dismissNotice);
  // The composer's submit handler, not `sendMessage`: this is the one path
  // whose text a person just typed, and the only one that recognizes a slash
  // command. See chat-store.submitUserInput.
  const submitUserInput = useChatStore((s) => s.submitUserInput);
  const answerWithoutThinking = useChatStore((s) => s.answerWithoutThinking);
  const answerAgain = useChatStore((s) => s.answerAgain);
  const writeFinalVersion = useChatStore((s) => s.writeFinalVersion);
  const stopGenerating = useChatStore((s) => s.stopGenerating);
  const conversationTitle = useChatStore((s) => s.conversationTitle);
  const clearConversation = useChatStore((s) => s.clearConversation);
  const pendingConfirmation = useChatStore((s) => s.pendingConfirmation);
  const dispatchingMessageId = useChatStore((s) => s.dispatchingMessageId);
  const metadataVisibility = useChatStore((s) => s.metadataVisibility);
  // LODNARB's OWN words inside a bubble — today the deterministic failure notice
  // — are rendered at display time rather than stored, so the bubble needs the
  // language. It joins extraData below for the same reason the visibility
  // setting does: ChatBubble is memoized on its props.
  const language = useChatStore((s) => s.language);
  const stopLine = stopAcknowledgement(stopRequested, conversationId, responding, language);

  // One backronym per empty conversation: drawn when an empty thread appears, not
  // on every render, so the line does not change under the user while they type.
  const [tagline, setTagline] = useState<string | null>(null);
  const isEmpty = messages.length === 0;
  useEffect(() => {
    if (!isEmpty) return;
    let live = true;
    nextBackronym()
      .then((line) => {
        if (live) setTagline(line);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [isEmpty, conversationId]);
  const resolveConfirmation = useChatStore((s) => s.resolveConfirmation);
  // An explicit provider handoff ("Ask ChatGPT …") awaiting a yes/no. Drawn with
  // the same Confirm/Cancel row, answered by its own resolver: it is not a tool
  // call and never goes through the dispatcher.
  const pendingHandoff = useChatStore((s) => s.pendingHandoff);
  const resolveHandoffConfirmation = useChatStore((s) => s.resolveHandoffConfirmation);
  // THIS conversation's own model choice, if it has one. Per thread, durable,
  // and never the global selection — see lib/models/thread-routing.ts.
  const threadRouting =
    useThreadRoutingStore((s) => s.byConversation[conversationId]) ?? DEFAULT_THREAD_ROUTING;
  const setThreadModel = useChatStore((s) => s.setThreadModel);
  const setThreadPlanModel = useChatStore((s) => s.setThreadPlanModel);
  const retryPlanTurn = useChatStore((s) => s.retryPlanTurn);
  const clearThreadModel = useChatStore((s) => s.clearThreadModel);
  // A remote ChatGPT-plan thread needs no local model: the composer is usable and the
  // "no model" banner is not this conversation's problem.
  const remoteThread = threadRouting.kind === "chatgpt_plan";
  // A local model of its own: it loads with the next message, whatever is selected for all chats.
  const threadOwnModel = threadRouting.kind === "override";
  const [pickerOpen, setPickerOpen] = useState(false);
  // This conversation's writing mode. A remote thread sends its own prompt, so it has none.
  const storedWriting = useWritingModeStore((s) => s.byConversation[conversationId]) ?? null;
  const writing = remoteThread ? null : storedWriting;
  const [writingOpen, setWritingOpen] = useState(false);
  const writingKind = writing?.kind ?? "mixed";
  const chatPrompt = usePromptStore((s) => s.byConversation[conversationId]?.[writingKind] ?? s.all?.[writingKind]) ?? null;
  const chatSampling = useSamplingStore((s) => s.byConversation[conversationId]);
  useEffect(() => {
    // A failed read is not shown here; sending a message reports it.
    writingModeFor(conversationId).catch(() => {});
    loadSampling(conversationId).catch(() => {});
    loadPrompts(conversationId).catch(() => {});
  }, [conversationId]);

  // Dynamic header with history + new chat buttons
  useLayoutEffect(() => {
    navigation.setOptions({
      title: conversationTitle || "LODNARB",
      // #138: one line with an ellipsis beside the buttons; a tap shows the whole title.
      headerTitle: ({ children, tintColor }: { children: string; tintColor?: string }) => (
        <ChatTitle
          title={children}
          color={tintColor}
          onStyle={remoteThread ? undefined : () => router.navigate({ pathname: "/sampling", params: { conversationId: useChatStore.getState().conversationId } })}
          onPrompt={remoteThread ? undefined : () => router.navigate({ pathname: "/prompt", params: { conversationId: useChatStore.getState().conversationId } })}
          onReport={() => openReport(router, () => reportNow({ kind: "chat", conversationId: useChatStore.getState().conversationId }))}
          onWish={() => openReport(router, () => reportNow({ kind: "wish" }))}
        />
      ),
      ...CHAT_TITLE_HEADER_OPTIONS,
      headerLeft: () => (
        <TouchableOpacity
          onPress={() => router.navigate("/history")}
          style={styles.headerBtn}
          activeOpacity={0.7}
        >
          <Text style={styles.headerBtnText}>&#9776;</Text>
        </TouchableOpacity>
      ),
      headerRight: () => (
        <View style={styles.headerRight}>
          {/* This conversation's model. Opens the picker whether or not the
              thread has a choice yet: it is the one route to giving it one. */}
          <TouchableOpacity
            onPress={() => setPickerOpen(true)}
            style={styles.headerBtn}
            activeOpacity={0.7}
            accessibilityLabel="Model for this conversation"
            testID="thread-model-header"
          >
            <Text style={styles.headerBtnText}>&#8644;</Text>
          </TouchableOpacity>
          {!remoteThread && (
            <TouchableOpacity
              onPress={() => setWritingOpen(true)}
              style={styles.headerBtn}
              activeOpacity={0.7}
              accessibilityRole="button"
              accessibilityLabel={t("writing.open")}
              testID="writing-mode-header"
            >
              <Text style={styles.headerBtnText}>&#9998;</Text>
            </TouchableOpacity>
          )}
          <TouchableOpacity
            onPress={clearConversation}
            style={styles.headerBtn}
            activeOpacity={0.7}
            testID="chat-new-header"
          >
            <Text style={styles.headerBtnText}>+</Text>
          </TouchableOpacity>
          <TouchableOpacity
            onPress={() => router.navigate("/settings")}
            style={styles.headerBtn}
            activeOpacity={0.7}
            testID="chat-settings-header"
          >
            <Text style={styles.headerBtnText}>&#9881;</Text>
          </TouchableOpacity>
        </View>
      ),
    });
  }, [navigation, conversationTitle, clearConversation, remoteThread]);

  // The home-screen widget's links (lib/navigation/widget-link.ts). The root layout receives them,
  // because this screen may not be mounted when one arrives, and brings this screen to the front. A voice prompt is PRE-FILLED, never sent: the scheme is BROWSABLE, so any app or web
  // page can fire it. It goes into a fresh default-routed conversation unless the one on screen
  // is already an empty default draft, so it never lands in a thread routed to another model or
  // profile.
  const handleWidgetLink = (link: WidgetLink) => {
    if (link.kind === "voice") {
      const chat = useChatStore.getState();
      const routing = useThreadRoutingStore.getState().byConversation[chat.conversationId] ?? DEFAULT_THREAD_ROUTING;
      if (widgetPromptNeedsFreshConversation({ messageCount: chat.messages.length, routingKind: routing.kind, writing: !!useWritingModeStore.getState().byConversation[chat.conversationId] })) {
        chat.clearConversation();
      }
      setTimeout(() => {
        chatInputRef.current?.addText(link.text);
        chatInputRef.current?.focus();
      }, 300);
    } else {
      setTimeout(() => chatInputRef.current?.focus(), 300);
    }
  };

  // A link waiting since before this screen mounted, or one that arrived since. Taken once.
  const waitingLink = useShellStore((s) => s.widgetLink);
  useEffect(() => {
    const link = useShellStore.getState().takeWidgetLink();
    if (link) handleWidgetLink(link);
  }, [waitingLink]);

  // Where the user is in the chat. At its end the list stays at the end, however long it takes to
  // lay out; elsewhere it stays where it is.
  const atEnd = useRef(true);
  const away = useFollow((s) => s.away);
  const setAtEnd = useCallback((is: boolean) => { atEnd.current = is; useFollow.setState({ away: !is }); }, []);
  const follow = useFollow((s) => s.follow);
  useEffect(() => { loadFollow().catch(() => {}); }, []);
  /** Where a finger took hold of the list, until the app itself scrolls. */
  const heldAt = useRef<number | null>(null);
  const holding = useRef(false);
  const toEnd = useCallback((animated: boolean) => {
    heldAt.current = null;
    flatListRef.current?.scrollToEnd({ animated });
  }, []);
  const firstShown = useRef<string | null>(null);
  const wanted = useRef<string | null>(null);
  const place = useCallback(() => {
    const id = useChatStore.getState().conversationId;
    keepPlace({ conversationId: id, messageId: atEnd.current ? null : firstShown.current });
  }, []);
  const noteScroll = useCallback((e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
    holding.current = false;
    setAtEnd(atEndAfter({ offset: contentOffset.y, height: layoutMeasurement.height, content: contentSize.height,
      from: heldAt.current, writing: writingHere() }));
    wanted.current = null;
    place();
  }, [place, setAtEnd]);
  const noteShown = useCallback(({ viewableItems }: { viewableItems: { item: Message }[] }) => {
    firstShown.current = viewableItems[0]?.item.id ?? null;
  }, []);
  const toWanted = useCallback(() => {
    const index = useChatStore.getState().messages.findIndex((m) => m.id === wanted.current);
    if (index >= 0) flatListRef.current?.scrollToIndex({ index, animated: false });
    else wanted.current = null;
  }, []);
  useEffect(() => {
    const restored = useChatStore.getState().restoredPlace;
    useChatStore.setState({ restoredPlace: null });
    if (restored?.messageId && restored.conversationId === conversationId) {
      setAtEnd(false);
      wanted.current = restored.messageId;
      setTimeout(toWanted, 100);
      return;
    }
    setAtEnd(true);
    wanted.current = null;
    place();
  }, [conversationId, place, toWanted, setAtEnd]);

  // A new message: the user's own is always shown, an answer only where the list follows.
  useEffect(() => {
    if (messages.length === 0 || wanted.current) return;
    if (messages[messages.length - 1].role !== "user" && follow !== "always" && !atEnd.current) return;
    setAtEnd(true);
    setTimeout(() => toEnd(true), 100);
  }, [messages.length]);

  // Throttled scroll during streaming (max once per 500ms)
  useEffect(() => {
    if (responding && streamingText) {
      if (follow === "never") setAtEnd(false);
      if (holding.current || !movesWith(follow, atEnd.current)) return;
      const now = Date.now();
      if (now - lastScrollRef.current > 500) {
        lastScrollRef.current = now;
        toEnd(false);
      }
    }
  }, [responding, streamingText]);

  // Scroll when keyboard opens
  useEffect(() => {
    if (keyboardHeight > 0 && messages.length > 0 && atEnd.current) {
      setTimeout(() => toEnd(true), 100);
    }
  }, [keyboardHeight]);

  // `modelLoaded` is a MIRROR of the engine's own state, refreshed at only a
  // few call sites — so it can lag behind reality, and the banner then tells
  // the user they have no model while inference is plainly working. The engine
  // (getModelInfo, via updateModelStatus) is the authority; this re-reads it
  // whenever the screen is shown rather than adding a second cache.
  //
  // It also loads the active model if one is selected but not loaded, which is
  // the case after an assistant-only launch (that boots with loadModel: false).
  // Telling someone to download a model they already have, and have chosen, is
  // worse than spending the load on the screen that needs it. Both calls are
  // no-ops when a model is already loaded.
  useFocusEffect(
    useCallback(() => {
      const chat = useChatStore.getState();
      chat.updateModelStatus();
      // Unloaded for lack of memory, or cancelled: only a message, or a tap, brings it back.
      const { modelResting } = useChatStore.getState();
      if (modelResting === "memory" || modelResting === "cancelled") return;
      // At a start only once this screen reacts (#152); later at once.
      void afterFirstScreen().then(() => chat.ensureModelLoaded()).catch(() => {});
    }, []),
  );

  const afterLength = (action: LengthAction, message: Message) => {
    if (action === "continue") void submitUserInput(CONTINUE_PROMPT[language]);
    else if (action === "without-thinking") void answerWithoutThinking(message.id);
    else if (action === "again") void answerAgain(message.id);
    else if (action === "final-version") void writeFinalVersion();
    else if (action === "more-thinking") void answerAgain(message.id, moreThinking(message.generation?.outputLimit?.thought?.asked ?? null) ?? "on");
    else void offerLargerContext();
  };

  const chatContent = (
    <>
      {/* Loading is not "no model": the chat is usable, and a message that needs the model waits
          for it (#131). */}
      {((!modelLoaded && modelLoading) || loadRunning) && !remoteThread && (
        <View style={styles.banner} testID="model-loading">
          <ModelLoadingText style={styles.bannerText} suffix={t("chat.model.loading.hint")} />
          <CancelLoad />
        </View>
      )}

      {!modelLoaded && !modelLoading && !remoteThread && (
        <TouchableOpacity
          style={styles.banner}
          onPress={() => modelResting || threadOwnModel ? void useChatStore.getState().ensureModelLoaded().catch(() => {}) : router.navigate("/models")}
          activeOpacity={0.8}
          testID="model-banner"
        >
          <Text style={styles.bannerText}>
            {modelResting
              ? t(modelResting === "cancelled" ? "chat.model.cancelled" : "chat.model.resting")
              : threadOwnModel
                ? modelLoadError ?? t("chat.model.threadOwn")
                : modelBlocked ?? modelLoadError ?? t(modelNotSelected ? "chat.model.notSelected" : "chat.model.none")}
          </Text>
        </TouchableOpacity>
      )}

      {error && (
        <View style={styles.errorBanner}>
          <Text style={styles.errorText}>{error}</Text>
          <TouchableOpacity
            onPress={() => openReport(router, () => reportError(error, conversationId))}
            accessibilityRole="button"
            style={styles.errorReport}
            testID="report-error"
          >
            <Text style={styles.errorText}>{t("bug.report")}</Text>
          </TouchableOpacity>
        </View>
      )}

      <NoticeBanner message={notice} onDismiss={dismissNotice} />

      <ThreadModelBar
        routing={threadRouting}
        onChange={() => setPickerOpen(true)}
        onReturnToDefault={() => void clearThreadModel()}
      />
      <SpeechBar />
      <WritingModeBar mode={writing} onPress={() => setWritingOpen(true)} />
      <OwnInstructionsBar edit={remoteThread ? null : chatPrompt}
        onPress={() => router.navigate({ pathname: "/prompt", params: { conversationId, sent: "1" } })} />

      <FlatList
        ref={flatListRef}
        data={messages}
        onScrollBeginDrag={(e) => { holding.current = true; heldAt.current = e.nativeEvent.contentOffset.y; }}
        onScrollEndDrag={noteScroll}
        onMomentumScrollEnd={noteScroll}
        onViewableItemsChanged={noteShown}
        onContentSizeChange={() => { if (atEnd.current && !responding && !holding.current) toEnd(false); }}
        // Not laid out yet: go near it, and again once it is.
        onScrollToIndexFailed={({ averageItemLength, index }) => {
          flatListRef.current?.scrollToOffset({ offset: averageItemLength * index, animated: false });
          setTimeout(toWanted, 100);
        }}
        // ChatBubble is memoized on its props, so the visibility setting has to
        // be part of extraData or flipping it in Settings would leave an open
        // chat rendering the previous choice until something else re-rendered.
        extraData={`${pendingConfirmation?.messageId}|${dispatchingMessageId}|${pendingHandoff?.messageId}|${metadataVisibility}|${language}|${isGenerating}|${messages.length}`}
        keyExtractor={(item) => item.id}
        renderItem={({ item }) => {
          const awaitingTool = pendingConfirmation?.messageId === item.id;
          const awaitingHandoff = pendingHandoff?.messageId === item.id;
          const awaiting = awaitingTool || awaitingHandoff;
          return (
            <ChatBubble
              message={item}
              awaitingConfirmation={awaiting}
              dispatching={dispatchingMessageId === item.id}
              onResolve={awaitingTool ? resolveConfirmation : awaitingHandoff ? resolveHandoffConfirmation : undefined}
              onAlwaysAllow={awaitingHandoff ? () => resolveHandoffConfirmation("always") : undefined}
              metadataVisibility={metadataVisibility}
              language={language}
              onLength={!isGenerating && item.id === messages[messages.length - 1]?.id ? afterLength : undefined}
              onReport={(message) => openReport(router, () => reportMessage(message))}
              onPlanAction={(action, message) => {
                switch (action) {
                  case "manage_usage":
                    Linking.openURL(MANAGE_USAGE_URL).catch((err: unknown) => {
                      const reason = err instanceof Error ? err.message : String(err);
                      Alert.alert(t("common.openLinkFailed.title"), t("common.openLinkFailed.body", { reason }));
                    });
                    return;
                  case "try_again":
                    void retryPlanTurn(message.id, { clearUsageLimit: true });
                    return;
                  case "retry":
                    void retryPlanTurn(message.id);
                    return;
                  case "reconnect":
                    router.navigate("/chatgpt-plan");
                    return;
                  case "choose_model":
                    setPickerOpen(true);
                    return;
                }
              }}
            />
          );
        }}
        contentContainerStyle={styles.list}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
        ListEmptyComponent={
          <View style={styles.empty}>
            {/* The approved transparent emblem itself (848x1087, tight alpha bounds),
                not the padded 1024 square icon art, and on the surface directly rather
                than inside a second circular background. */}
            <Image
              source={require("../../assets/brand/lodnarb-dragon-master.png")}
              style={styles.emptyEmblem}
              accessible={false}
            />
            {/* The wordmark is artwork; the name stays readable to screen readers. */}
            <Image
              source={require("../../assets/brand/lodnarb-wordmark-light-surface.png")}
              style={styles.emptyWordmark}
              accessible
              accessibilityRole="header"
              accessibilityLabel={PLATFORM.productName}
            />
            {/* An approved LODNARB backronym (lib/backronyms.ts). Blank, at the same
                height, until the draw returns, so the layout does not jump. */}
            <Text style={styles.emptySubtitle}>{tagline ?? " "}</Text>
          </View>
        }
        ListFooterComponent={
          <StreamingFooter
            responding={responding}
            streamingText={streamingText}
            language={language}
            onFinalVersion={remoteThread ? undefined : () => void writeFinalVersion()}
          />
        }
      />

      {away && messages.length > 0 && (
        <View pointerEvents="box-none">
          <TouchableOpacity style={styles.toEnd} accessibilityRole="button" accessibilityLabel={t("follow.toEnd")} testID="chat-to-end"
            onPress={() => { wanted.current = null; setAtEnd(true); place(); toEnd(true); }}>
            <Text style={styles.toEndText}>↓</Text>
          </TouchableOpacity>
        </View>
      )}
      {stopLine && (
        <Text style={styles.stopAck} testID="stop-acknowledgement" accessibilityLiveRegion="polite">
          {stopLine}
        </Text>
      )}
      <ChatInput
        ref={chatInputRef}
        draftId={isEmpty ? NEW_CHAT_DRAFT : conversationId}
        measure={measureRoom}
        onLargerContext={() => void offerLargerContext()}
        onNewChat={isEmpty ? undefined : clearConversation}
        onSend={(text, options) => {
          // Kept in the box when a turn got in first.
          if (useChatStore.getState().isGenerating) return false;
          void submitUserInput(text, options);
          return true;
        }}
        onStop={stopGenerating}
        isGenerating={isGenerating}
        // The two halves of #68, now used for the two different questions
        // they answer: the global flag refuses a second send (one engine), and
        // the conversation-scoped claim decides whether a Stop drawn HERE
        // could reach the turn that is running. Offering Stop from the global
        // flag put a button in every thread that the engine's own authority
        // check then refused — while it still answered that turn's hidden
        // stall-recovery prompt (`docs/BUGS.md` #71).
        canStop={responding}
        stopping={stopLine !== null}
        // Never locked for want of a model (#177): the deterministic layers need none, and a
        // message that does need one loads this chat's model or says what is missing.
        disabled={false}
        // The shell's bar is below the composer and clears the system inset itself. It is gone
        // while the keyboard is open, when the padding below spans to the window's edge.
        bottomInset={keyboardHeight > 0 ? undefined : 0}
      />

      {/* Only renders when the fallback executor has parked a proposal, which
          is the only thing that can open it. Mounted here rather than at the
          root because this is the surface that declared itself interactive to
          the executor — the spoken assistant does not draw it and is declined
          instead of waiting. */}
      {/* Drawn only in the conversation whose turn asked: the answer becomes
          that conversation's thread model. Elsewhere it is still pending. */}
      <FallbackConsentDialog conversationId={conversationId} />

      {/* The zero-output recovery prompt, drawn only in the thread whose turn
          owns the stalled generation — the conversation id goes IN, so the
          component cannot widen the scope the way `isGenerating` once did for
          the responding placeholder (`docs/BUGS.md` #68). Leaving this screen
          unmounts it without resolving the parked decision; coming back
          re-renders the same still-pending prompt. */}
      <StallRecoveryDialog conversationId={conversationId} />

      <WritingModePicker
        visible={writingOpen}
        mode={writing}
        chatTemperature={chatSampling?.temperature}
        language={language}
        prompt={chatPrompt}
        onEditPrompt={() => {
          setWritingOpen(false);
          router.navigate({ pathname: "/prompt", params: { conversationId } });
        }}
        onChange={(mode, newCreativity) => {
          useWritingModeStore
            .getState()
            .setMode(conversationId, mode)
            .then(() => {
              // The creativity just chosen is this chat's temperature now.
              const { temperature, ...rest } = useSamplingStore.getState().byConversation[conversationId] ?? {};
              return newCreativity && temperature !== undefined ? useSamplingStore.getState().setChat(conversationId, rest) : undefined;
            })
            .catch(() => useChatStore.setState({ notice: t("writing.notSaved") }));
        }}
        onClose={() => setWritingOpen(false)}
      />

      <ThreadModelPicker
        visible={pickerOpen}
        routing={threadRouting}
        onChoose={async (target) => {
          // Saved only if it is not already known to be unusable; a refusal
          // keeps the picker open with the reason.
          if (!(await confirmNpuTarget(target.selection.model.id, target.selection.computeUnit))) {
            return { ok: false, reason: t("npuFit.notChosen") };
          }
          const result = await setThreadModel(target);
          if (result.ok) setPickerOpen(false);
          return result;
        }}
        onChoosePlan={async (target) => {
          const result = await setThreadPlanModel(target);
          if (result.ok) setPickerOpen(false);
          return result;
        }}
        onReturnToDefault={() => {
          setPickerOpen(false);
          void clearThreadModel();
        }}
        onClose={() => setPickerOpen(false)}
      />
    </>
  );

  // Android: manually pad for keyboard since adjustResize may not work in dev client
  if (Platform.OS === "android") {
    return (
      <View style={[styles.container, { paddingBottom: keyboardHeight }]}>
        {chatContent}
      </View>
    );
  }

  // iOS: standard KeyboardAvoidingView
  return (
    <KeyboardAvoidingView
      style={styles.container}
      behavior="padding"
      keyboardVerticalOffset={90}
    >
      {chatContent}
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  toEnd: { position: "absolute", right: spacing.lg, bottom: spacing.sm, width: 48, height: 48, borderRadius: 24, alignItems: "center",
    justifyContent: "center", backgroundColor: colors.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border, elevation: 4 },
  toEndText: { fontSize: 22, color: colors.accent },
  stopAck: {
    ...typography.caption,
    color: colors.textSecondary,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.xs,
    backgroundColor: colors.surface,
  },
  container: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  banner: {
    backgroundColor: colors.accentSoft,
    paddingVertical: 10,
    paddingHorizontal: spacing.lg,
    alignItems: "center",
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  bannerText: {
    color: colors.accent,
    fontWeight: "600",
    fontSize: 14,
  },
  errorBanner: {
    backgroundColor: colors.errorBg,
    paddingVertical: 8,
    paddingHorizontal: spacing.lg,
    alignItems: "center",
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.error,
  },
  errorReport: { minHeight: 48, justifyContent: "center", paddingHorizontal: spacing.md },
  errorText: {
    color: colors.error,
    fontSize: 13,
    fontWeight: "500",
  },
  list: {
    paddingVertical: spacing.md,
    flexGrow: 1,
  },
  empty: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    paddingTop: 120,
  },
  // lodnarb-dragon-master.png is 848x1087: the emblem's own aspect ratio, never
  // stretched or re-padded. 112 dp tall is about four wordmark heights.
  emptyEmblem: {
    height: 112,
    aspectRatio: 848 / 1087,
    resizeMode: "contain",
    marginBottom: 20,
  },
  // lodnarb-wordmark-light-surface.png is 1338x205; keep that aspect ratio.
  emptyWordmark: {
    width: 176,
    height: 27,
    resizeMode: "contain",
  },
  emptySubtitle: {
    color: colors.textMuted,
    fontSize: 15,
    marginTop: 8,
    fontStyle: "italic",
    textAlign: "center",
    paddingHorizontal: spacing.lg,
  },
  // Header buttons
  headerBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: colors.accentMuted,
    alignItems: "center",
    justifyContent: "center",
    marginHorizontal: 4,
  },
  headerBtnText: {
    fontSize: 18,
    color: colors.accent,
    fontWeight: "600",
  },
  headerRight: {
    flexDirection: "row",
    alignItems: "center",
  },
});
