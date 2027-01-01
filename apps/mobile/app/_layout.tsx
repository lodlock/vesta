import { router, Stack, usePathname } from "expo-router";
import { loadLimits } from "../lib/limits";
import { StatusBar } from "expo-status-bar";
import { useState, useEffect, useRef } from "react";
import {
  View,
  Alert,
  AppState,
  Linking,
  NativeEventEmitter,
  NativeModules,
} from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { saveRunningAnswerNow } from "../lib/chat/running-answer";
import { noteAppState, startMemoryWatch } from "../lib/low-memory/watch";
import { useChatStore } from "../lib/store/chat-store";
import { useAssistStore } from "../lib/store/assist-store";
import { AssistOverlay } from "../components/AssistOverlay";
import { LivePanel } from "../components/LivePanel";
import { ShakeReportPrompt } from "../components/ShakeReportPrompt";
import { StartupSplash } from "../components/StartupSplash";
import { StartGate } from "../components/shell/StartGate";
import {
  consumeAssistRequest,
  onAssistRequest,
  onAssistUserLeave,
  getAssistLaunch,
  getProcessStartMillis,
} from "../lib/native/assist";
import { finishTrace, markStartup, recordNativeToJs } from "../lib/dev/startup-trace";
import { unloadEmbeddingModel, isEmbeddingLoaded } from "../lib/llm/embed-engine";
import { colors } from "../lib/theme";
import { openRequestedConversation, type ChatSurfaceNavigation } from "../lib/lockscreen/continuation";
import { destinationTitle } from "../lib/navigation/strings";
import { within } from "../lib/navigation/launch";
import { useShellStore } from "../lib/navigation/shell-store";
import { takeInitialWidgetLink, takeWidgetLink } from "../lib/navigation/widget-link";
import { openAssistChat } from "../lib/assist/open-chat";
import type { SelectConversation } from "../lib/store/assist-store";
import { resolveAssistLaunch } from "../lib/assist/launch-gate";
import { checkLastRun, installCrashRecorder, offersAfterCrash } from "../lib/bug-reports/crash";
import { reportNow } from "../lib/bug-reports/capture";
import { openReport } from "../lib/bug-reports/open";
import { routeNameOf, shouldListenForShake } from "../lib/bug-reports/shake";
import { DEFAULT_SETTINGS, getSettings, setSettings, subscribeBugReportSettings, type BugReportSettings } from "../lib/bug-reports/store";
import { setShakePromptOpen, setShakeReport, subscribeShakeReport } from "../lib/native/bug-reports";
import { t } from "../lib/strings";
import { installDeviceRouterSessionGate } from "../lib/router-lifecycle/session-device";
import { useMusicAddonStore } from "../lib/music/store";

// Once per JS runtime: routed chat turns are answered only by a prepared router session.
// Registering loads nothing (see lib/router-lifecycle/session-device.ts).
installDeviceRouterSessionGate();
// As early as possible, so that a crash during the start is noted as well.
installCrashRecorder();

// Open chat on the lock-screen surface wrote a conversation for that turn (after the user's
// unlock); show it, on top. Taken once, so an ordinary later launch is unaffected. `navMounted`
// is false on the cold-start path, where the Stack has not rendered: the request then decides the
// screen it starts on, ahead of the saved layout.
const chatSurface: ChatSurfaceNavigation = {
  canDismiss: () => true,
  dismissTo: () => useShellStore.getState().requestChat(),
};
function openContinuedConversation(navMounted: boolean): void {
  const opened = openRequestedConversation(useChatStore.getState(), navMounted ? chatSurface : null);
  if (opened && !navMounted) useShellStore.getState().requestChat();
}

function offerCrashReport(id: string): void {
  Alert.alert(t("bug.crash.title"), t("bug.crash.body"), [
    { text: t("bug.crash.later"), style: "cancel" },
    { text: t("bug.crash.open"), onPress: () => router.navigate({ pathname: "/bug-report", params: { id } }) },
  ]);
}

/** How long a launch waits to learn whether a URL opened it. */
const LAUNCH_URL_WAIT_MS = 500;

// Open chat's app-side step, for the tapped button and the spoken command alike: show the
// conversation the assistant turn was written to (or a new empty chat when nothing could be
// carried over), and prove it before the assistant surface goes. Registered with the store at
// load so a spoken "open chat" does not depend on the overlay having mounted.
const openChatForAssist: SelectConversation = (chatId, extras) =>
  openAssistChat(
    useChatStore.getState(),
    () => {
      const s = useChatStore.getState();
      return { conversationId: s.conversationId, messageCount: s.messages.length };
    },
    chatId,
    extras,
    // Proven: the surface is about to go, and the chat is what must be behind it.
  ).then(() => useShellStore.getState().requestChat());
useAssistStore.getState().setOpenChatSelector(openChatForAssist);

export default function RootLayout() {
  const init = useChatStore((s) => s.init);
  const language = useChatStore((s) => s.language);
  const [ready, setReady] = useState(false);
  const assistActive = useAssistStore((s) => s.active);
  const assistLeaving = useAssistStore((s) => s.leaving);
  const pathname = usePathname();
  const pathnameRef = useRef(pathname);
  const [appActive, setAppActive] = useState(AppState.currentState === "active");
  const [bugSettings, setBugSettings] = useState<BugReportSettings>(() => {
    try { return getSettings(); } catch { return DEFAULT_SETTINGS; }
  });
  const [shakeRoute, setShakeRoute] = useState<string | null>(null);
  const shakeRouteRef = useRef<string | null>(null);
  // Set once init has restored a conversation, so a continuation opened on resume is not then
  // replaced by init's own restore.
  const initDone = useRef(false);

  useEffect(() => {
    pathnameRef.current = pathname;
  }, [pathname]);

  useEffect(() => {
    shakeRouteRef.current = shakeRoute;
  }, [shakeRoute]);

  useEffect(() => subscribeBugReportSettings(setBugSettings), []);

  useEffect(() => {
    const listen = shouldListenForShake({
      enabled: bugSettings.shakeToReport,
      appActive,
      assistActive: assistActive || assistLeaving,
      route: pathname,
    });
    setShakeReport(listen, bugSettings.shakeSensitivity);
  }, [bugSettings.shakeToReport, bugSettings.shakeSensitivity, appActive, assistActive, assistLeaving, pathname]);

  useEffect(() => {
    const sub = subscribeShakeReport(() => {
      if (shakeRouteRef.current !== null) return;
      const current = pathnameRef.current;
      const active = AppState.currentState === "active";
      const assist = useAssistStore.getState();
      let settings = DEFAULT_SETTINGS;
      try { settings = getSettings(); } catch { /* ignore */ }
      if (!shouldListenForShake({
        enabled: settings.shakeToReport,
        appActive: active,
        assistActive: assist.active || assist.leaving,
        route: current,
      })) return;
      setShakePromptOpen(true);
      setShakeRoute(routeNameOf(current));
    });
    return () => {
      sub();
      setShakeReport(false, DEFAULT_SETTINGS.shakeSensitivity);
    };
  }, []);

  const closeShakePrompt = () => {
    setShakePromptOpen(false);
    setShakeRoute(null);
  };

  const handleShakeReport = () => {
    const route = shakeRouteRef.current;
    closeShakePrompt();
    void openReport(router, () => reportNow({ kind: "manual", route: route ?? "unknown" }));
  };

  const handleShakeTurnOff = () => {
    try {
      const next = { ...getSettings(), shakeToReport: false };
      setSettings(next);
      setBugSettings(next);
    } catch {
      setBugSettings((prev) => ({ ...prev, shakeToReport: false }));
    }
    closeShakePrompt();
  };

  useEffect(() => {
    (async () => {
      // Assistant invocation? The transcript is waiting in the native bridge.
      // Reading it BEFORE init decides whether this launch loads the model at
      // all: a spoken timer is handled by the parser, so an assistant boot
      // skips the GGUF (and the keep-alive service) entirely.
      const startedAt = Date.now();
      // Read once per root. The widget's payload is held for the chat screen, which may not be the
      // first one shown; the ledger in widget-link.ts makes a re-read of the same intent a no-op.
      const launchUrl = Linking.getInitialURL();
      launchUrl
        .then((url) => {
          const link = takeInitialWidgetLink(url);
          if (link) useShellStore.getState().deliverWidgetLink(link);
        })
        .catch(() => {});
      // The part of the wait that happened before any JS ran. Recorded, not
      // guessed: it is the half LODNARB cannot shorten.
      getProcessStartMillis().then(recordNativeToJs).catch(() => {});

      // The launch origin is what decides whether the assistant surface is
      // allowed on screen at all. The store is module state and the React root
      // is rebuilt per Activity, so without this an abandoned turn — Android
      // does not reliably kill the process on a swipe from Recents — would put
      // its overlay back up on an ordinary launch from the app icon.
      //
      // No pending invocation does NOT by itself mean an ordinary launch: the
      // invocation may already have been read by an earlier root (a new
      // MainActivity instance created while the previous one was finishing).
      // The native invocation contract says what THIS Activity is for: an
      // ordinary launch ends anything left over (transient state only — a
      // written answer stays in the chat list); this invocation's own Activity
      // keeps its card; one bound to an invocation not read yet reads it here;
      // anything else is closed, never shown as the full app — and an Activity
      // that is already gone ends nothing (lib/assist/launch-gate.ts).
      const { assist, adopted } = await resolveAssistLaunch({
        consume: consumeAssistRequest,
        getLaunch: getAssistLaunch,
        adopt: (launch) => useAssistStore.getState().adoptLaunch(launch),
      });
      const appLaunch = adopted === "app";
      try {
        await init({ loadModel: appLaunch });
      } catch (err) {
        console.error("Init failed:", err);
      }
      finishTrace(Date.now() - startedAt);
      initDone.current = true;
      await useShellStore.getState().hydrate();
      void useMusicAddonStore.getState().hydrate().catch(() => {});
      useShellStore.setState({ openedByUrl: (await within(LAUNCH_URL_WAIT_MS, launchUrl)) !== null });
      if (appLaunch) openContinuedConversation(false);
      setReady(true);
      void checkLastRun().then((ids) => {
        // Asked only where the user opened the app itself, never over the assistant or the lock screen.
        if (appLaunch && ids.length > 0 && offersAfterCrash()) offerCrashReport(ids[0]);
      });
      if (assist) {
        useAssistStore.getState().handle(assist.text, assist.invocationId, {
          foreground: AppState.currentState === "active",
          token: assist.token,
        });
      }
    })();
  }, []);

  // The user's own numbers, for the readers that cannot wait for them.
  useEffect(() => { void loadLimits(); void startMemoryWatch(); }, []);

  // Warm launch / backgrounded app: every `url` event is its own delivery.
  useEffect(() => {
    const sub = Linking.addEventListener("url", ({ url }) => {
      const link = takeWidgetLink(url);
      if (link) useShellStore.getState().deliverWidgetLink(link);
    });
    return () => sub.remove();
  }, []);

  useEffect(() => {
    // A later invocation while the app is already running. The event is only a
    // signal; the transcript is read back the same way as on a cold start, so
    // it is acted on exactly once. The bridge signals BEFORE MainActivity has
    // resumed, so the foreground state at hand-over is recorded: that
    // invocation's own arrival is then not mistaken for the user returning.
    return onAssistRequest(() => {
      consumeAssistRequest().then((assist) => {
        if (assist) {
          useAssistStore.getState().handle(assist.text, assist.invocationId, {
            foreground: AppState.currentState === "active",
            token: assist.token,
          });
        }
      });
    });
  }, []);

  useEffect(
    // The user's own departure from a live card (Home, Recents). Only a positive signal acts;
    // its absence is not taken as the user staying, and LODNARB's own action intents raise none.
    () => onAssistUserLeave((token) => useAssistStore.getState().userLeft(token)),
    [],
  );

  useEffect(() => {
    // Reclaim the embedding model's RAM when the app is backgrounded; it
    // lazy-reloads on the next document import/query.
    const sub = AppState.addEventListener("change", (state) => {
      setAppActive(state === "active");
      if (state !== "active") void saveRunningAnswerNow();
      noteAppState(state);
      // Unloaded while nobody looked: back as at a start. After a shortage only a message loads it.
      if (state === "active" && useChatStore.getState().modelResting === "background" && !useAssistStore.getState().active) {
        useChatStore.getState().ensureModelLoaded().catch(() => {});
      }
      if (state === "background") {
        unloadEmbeddingModel().catch(() => {});
      }
      // A settled assistant turn does not survive the app leaving the
      // foreground, and does not come back with it. Checked on the way out AND
      // on the way in because the Activity is not always destroyed in between:
      // a resume without a remount skips the launch-origin gate above.
      // Turns that are legitimately waiting on something off-screen (the
      // system recognizer is its own Activity) are left alone.
      if (state === "background" || state === "active") {
        useAssistStore.getState().endIfSettled(state);
      }
      if (state === "active" && initDone.current) openContinuedConversation(true);
    });
    return () => sub.remove();
  }, []);

  useEffect(() => {
    // Android low-memory pressure. RN's AppState `memoryWarning` never fires on
    // Android, so SystemActionsModule hooks native onTrimMemory and forwards it
    // here (already filtered to real pressure). Since Android 14 it hardly ever comes; the chat
    // model is the business of LODNARB's own watch (lib/low-memory/watch.ts).
    const mod = NativeModules.SystemActionsModule;
    if (!mod) return;
    const emitter = new NativeEventEmitter<{ memoryWarning: [level: number] }>(mod);
    const sub = emitter.addListener("memoryWarning", (level: number) => {
      if (isEmbeddingLoaded()) {
        console.log(`[MemoryPressure] releasing embed context (trim level ${level})`);
      }
      unloadEmbeddingModel().catch(() => {});
    });
    return () => sub.remove();
  }, []);

  if (!ready) {
    // Continues the native splash for as long as init really runs (BUGS #101).
    return <StartupSplash />;
  }

  // Back or Done, with the Activity on its way out. Rendering the navigator
  // here would mount the whole chat screen — and start loading the model —
  // for the moments before the Activity actually goes, which is exactly the
  // stutter that made Back feel unresponsive. A bare background instead, so
  // the surface disappears on the very next frame. The store arms a fallback
  // that clears this if the finish never lands.
  if (assistLeaving) {
    return <View style={{ flex: 1, backgroundColor: colors.bg }} />;
  }

  // The assistant surface replaces the navigator rather than sitting on top of
  // it: the chat screen never mounts, so nothing in it can pull the model in.
  // Leaving it (Open chat) loads the model in the background, since the chat is
  // useless without one.
  if (assistActive) {
    return (
      <SafeAreaProvider>
        <StatusBar style="dark" />
        <AssistOverlay
          // Open the conversation this assistant turn produced, and prove it is
          // the one selected before the overlay goes. Without this the chat
          // screen would show whatever was open before the assistant was
          // invoked, which has nothing to do with what the user just asked.
          onOpenChat={openChatForAssist}
        />
      </SafeAreaProvider>
    );
  }

  return (
    <SafeAreaProvider>
      <StatusBar style="dark" />
      <StartGate>
        {/* Only notes that the first touch was handled; it never takes one. */}
        <View style={{ flex: 1 }} onStartShouldSetResponderCapture={() => { markStartup("firstTouch"); return false; }}>
          <Stack
            screenOptions={{
              headerStyle: { backgroundColor: colors.surface },
              headerTintColor: colors.textPrimary,
              headerTitleStyle: { fontWeight: "600", fontSize: 17 },
              headerShadowVisible: false,
              contentStyle: { backgroundColor: colors.bg },
            }}
          >
            <Stack.Screen name="(shell)" options={{ headerShown: false }} />
            <Stack.Screen name="discover" options={{ title: destinationTitle("core.discover", "assistant", language) }} />
            <Stack.Screen
              name="history"
              options={{ title: "Conversations" }}
            />
            <Stack.Screen name="fallback-profile" options={{ title: "Fallback Profile" }} />
            <Stack.Screen name="frontier-providers" options={{ title: "Frontier Providers" }} />
            <Stack.Screen name="chatgpt-plan" options={{ title: "ChatGPT Plan" }} />
            <Stack.Screen
              name="models"
              options={{ title: "Models" }}
            />
            <Stack.Screen
              name="documents"
              options={{ title: "Documents" }}
            />
            <Stack.Screen
              name="memories"
              options={{ title: "Memory" }}
            />
            <Stack.Screen
              name="diagnostics"
              options={{ title: "Diagnostics" }}
            />
            <Stack.Screen name="sampling" options={{ title: t("sampling.title") }} />
            <Stack.Screen name="limits" options={{ title: t("limits.title") }} />
            <Stack.Screen name="prompt" options={{ title: t("prompts.title") }} />
            <Stack.Screen name="live-figures" options={{ title: t("live.title") }} />
            <Stack.Screen name="bug-reports" options={{ title: t("bug.title") }} />
            <Stack.Screen name="bug-report" options={{ title: t("bug.report") }} />
            <Stack.Screen name="bug-report-preview" options={{ title: t("bug.preview.title") }} />
            <Stack.Screen name="mcp" options={{ title: "MCP Server" }} />
            <Stack.Screen name="router-spike" options={{ title: "Router Spike" }} />
            <Stack.Screen name="music" options={{ title: t("music.title") }} />
            <Stack.Screen name="modules" options={{ title: t("modules.title") }} />
            <Stack.Screen name="images" options={{ title: t("images.title") }} />
          </Stack>
          <LivePanel />
        </View>
      </StartGate>
      <ShakeReportPrompt
        visible={shakeRoute !== null}
        onReport={handleShakeReport}
        onNotNow={closeShakePrompt}
        onTurnOff={handleShakeTurnOff}
      />
    </SafeAreaProvider>
  );
}
