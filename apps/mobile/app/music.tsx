// Official Music add-on page, rendered through PTE with LODNARB's theme.
// Hidden in navigation until enabled in Settings; shows a disabled notice if opened directly.

import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  Alert,
  AppState,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useFocusEffect, useRouter } from "expo-router";
import { createDefaultComponentRegistry } from "@postcog/components-react-native";
import {
  createDispatchGuard,
  type ActionHandler,
  type AppStateMap,
  type ConfirmationRequest,
  type PteDiagnostic,
} from "@postcog/core";
import { HostedPage, type HostedPageProblemContext } from "../components/music/HostedPage";
import {
  createMusicModelsComponent,
  createMusicPlayerComponent,
  createMusicSongsComponent,
  type MusicHostActionDispatcher,
} from "../components/music/MusicComponents";
import { formatBytes } from "../lib/models/format";
import { isRequiredModelSetInstalled } from "../lib/music/fake-engine";
import { checkStartWarnings, useMusicAddonStore } from "../lib/music/store";
import {
  MUSIC_ACTION_PREFIX,
  MUSIC_SCREEN_COMPOSE,
  MUSIC_SCREEN_MODELS,
  MUSIC_SCREEN_SONGS,
  MUSIC_UI_TEMPLATE,
  translateMusicKey,
} from "../lib/music/template";
import type { MusicAbcConvertResult, MusicSongTags } from "../lib/music/engine";
import { resolveThemeAppearance, useAddonThemeStore } from "../lib/pte-theme/store";
import { semanticSamplingPresetForMode, type MusicModelId, type MusicNumericSettingKey, type MusicSongRecord } from "../lib/music/types";
import { t } from "../lib/strings";
import { colors, radii, spacing, typography } from "../lib/theme";

type SongTextModalState = {
  kind: "details" | "lyrics" | "score" | "compare";
  song: MusicSongRecord;
  title: string;
  body: string;
  copyable: boolean;
  inputAbc?: string | null;
};

const STANDARD_TAG_FIELDS: ReadonlyArray<{
  key: Exclude<keyof MusicSongTags, "custom">;
  labelId:
    | "music.songs.tagTitle"
    | "music.songs.tagArtist"
    | "music.songs.tagAlbum"
    | "music.songs.tagAlbumArtist"
    | "music.songs.tagTrack"
    | "music.songs.tagDisc"
    | "music.songs.tagYear"
    | "music.songs.tagGenre"
    | "music.songs.tagComposer"
    | "music.songs.tagComment";
  multiline?: boolean;
}> = [
  { key: "title", labelId: "music.songs.tagTitle" },
  { key: "artist", labelId: "music.songs.tagArtist" },
  { key: "album", labelId: "music.songs.tagAlbum" },
  { key: "albumArtist", labelId: "music.songs.tagAlbumArtist" },
  { key: "track", labelId: "music.songs.tagTrack" },
  { key: "disc", labelId: "music.songs.tagDisc" },
  { key: "year", labelId: "music.songs.tagYear" },
  { key: "genre", labelId: "music.songs.tagGenre" },
  { key: "composer", labelId: "music.songs.tagComposer" },
  { key: "comment", labelId: "music.songs.tagComment", multiline: true },
];

const ACTION_PREFIXES = [MUSIC_ACTION_PREFIX];

const MUSIC_LOCALIZATION = {
  locale: "en",
  fallbackLocale: "en",
  translate: translateMusicKey,
};

function confirmWithAlert(request: ConfirmationRequest): Promise<boolean> {
  return new Promise((resolve) => {
    Alert.alert(
      request.title,
      request.message,
      [
        {
          text: request.cancelLabel ?? t("music.action.cancelLabel"),
          style: "cancel",
          onPress: () => resolve(false),
        },
        {
          text: request.confirmLabel ?? t("music.action.save"),
          style: "destructive",
          onPress: () => resolve(true),
        },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });
}

let converterReqSeq = 0;

export default function MusicScreen() {
  const router = useRouter();
  const loaded = useMusicAddonStore((s) => s.loaded);
  const enabled = useMusicAddonStore((s) => s.config.enabled);
  const settings = useMusicAddonStore((s) => s.config.settings);
  const draft = useMusicAddonStore((s) => s.draft);
  const numericDrafts = useMusicAddonStore((s) => s.numericDrafts);
  const fieldErrors = useMusicAddonStore((s) => s.fieldErrors);
  const revealNodeIds = useMusicAddonStore((s) => s.revealNodeIds);
  const models = useMusicAddonStore((s) => s.models.models);
  const freeBytes = useMusicAddonStore((s) => s.models.freeBytes);
  const statusText = useMusicAddonStore((s) => s.statusText);
  const statusTone = useMusicAddonStore((s) => s.statusTone);
  const progressText = useMusicAddonStore((s) => s.progressText);
  const durationStatusText = useMusicAddonStore((s) => s.durationStatusText);
  const autoLengthText = useMusicAddonStore((s) => s.autoLengthText);
  const memoryEstimateText = useMusicAddonStore((s) => s.memoryEstimateText);
  const preflightText = useMusicAddonStore((s) => s.preflightText);
  const heatStatusText = useMusicAddonStore((s) => s.heatStatusText);
  const scoreSourceText = useMusicAddonStore((s) => s.scoreSourceText);
  const abcInLyricsDetected = useMusicAddonStore((s) => s.abcInLyricsDetected);
  const hasPreviousAbc = useMusicAddonStore((s) => s.previousAbc !== null);
  const lastTranscribedScore = useMusicAddonStore((s) => s.lastTranscribedScore);
  const stopUnconfirmed = useMusicAddonStore((s) => s.stopUnconfirmed);
  const modelsStatusText = useMusicAddonStore((s) => s.modelsStatusText);
  const songsStatusText = useMusicAddonStore((s) => s.songsStatusText);
  const unsavedSongs = useMusicAddonStore((s) => s.unsavedSongs);
  const isFakeEngine = useMusicAddonStore((s) => s.isFakeEngine);
  const engineAvailable = useMusicAddonStore((s) => s.engineAvailable);
  const isRunning = useMusicAddonStore((s) => s.isRunning);
  const isPausable = useMusicAddonStore((s) => s.isPausable);
  const hydrate = useMusicAddonStore((s) => s.hydrate);
  const updateField = useMusicAddonStore((s) => s.updateField);
  const clearRevealForPanel = useMusicAddonStore((s) => s.clearRevealForPanel);

  const activeTheme = useAddonThemeStore((s) => s.activeTheme);
  const themeLoaded = useAddonThemeStore((s) => s.loaded);
  const hydrateTheme = useAddonThemeStore((s) => s.hydrate);
  const [activeScreenId, setActiveScreenId] = useState<string>(MUSIC_SCREEN_COMPOSE);
  const [renameTarget, setRenameTarget] = useState<MusicSongRecord | null>(null);
  const [renameText, setRenameText] = useState("");
  const [textModal, setTextModal] = useState<SongTextModalState | null>(null);
  const [tagsTarget, setTagsTarget] = useState<MusicSongRecord | null>(null);
  const [tagsDraft, setTagsDraft] = useState<MusicSongTags | null>(null);
  const [tagsError, setTagsError] = useState("");
  const [tagsLoadError, setTagsLoadError] = useState("");
  const [converterOpen, setConverterOpen] = useState(false);
  const [converterSrc, setConverterSrc] = useState("");
  const [converterArrangement, setConverterArrangement] = useState<"INSTRUMENTAL" | "VOCAL_MELODY" | "PRESERVE_VOICES">("INSTRUMENTAL");
  const [converterPolicy, setConverterPolicy] = useState<"STRICT" | "BEST_EFFORT">("STRICT");
  const [converterOutro, setConverterOutro] = useState<"NONE" | "MARK_FINAL_GROUP" | "MARK_ENTIRE_PIECE">("NONE");
  const [converterStatus, setConverterStatus] = useState("");
  const [converterResult, setConverterResult] = useState<MusicAbcConvertResult | null>(null);
  const invalidateConverter = useCallback(() => {
    converterReqSeq += 1;
    setConverterResult(null);
    setConverterStatus("");
  }, []);

  useEffect(() => {
    if (!themeLoaded) {
      void hydrateTheme();
    }
  }, [themeLoaded, hydrateTheme]);

  useEffect(() => {
    if (!loaded) {
      void hydrate();
    } else {
      void useMusicAddonStore.getState().refreshHeat();
      void useMusicAddonStore.getState().refreshScoreSource();
    }
    return () => {
      void useMusicAddonStore.getState().updateRestingDim(false);
    };
  }, [loaded, hydrate]);

  useFocusEffect(
    useCallback(() => {
      void useMusicAddonStore.getState().setMusicPageFocused(true);
      return () => {
        void useMusicAddonStore.getState().setMusicPageFocused(false);
      };
    }, []),
  );

  useEffect(() => {
    void useMusicAddonStore.getState().setAppForeground(AppState.currentState === "active");
    if (typeof AppState?.addEventListener !== "function") return;
    const sub = AppState.addEventListener("change", (next) => {
      void useMusicAddonStore.getState().setAppForeground(next === "active");
    });
    return () => sub.remove();
  }, []);

  const onRequestRename = useCallback((song: MusicSongRecord) => {
    setRenameTarget(song);
    setRenameText(song.title);
  }, []);

  const onRequestDetails = useCallback(async (song: MusicSongRecord) => {
    const res = await useMusicAddonStore.getState().loadSongDetails(song);
    setTextModal({
      kind: "details",
      song,
      title: t("music.songs.details"),
      body: res.text || t("music.songs.textsMissing"),
      copyable: res.text.length > 0,
    });
  }, []);

  const onRequestLyrics = useCallback(async (song: MusicSongRecord) => {
    const res = await useMusicAddonStore.getState().loadSongLyrics(song);
    setTextModal({
      kind: "lyrics",
      song,
      title: t("music.songs.lyrics"),
      body: res.lyrics ?? res.notice,
      copyable: Boolean(res.lyrics),
    });
  }, []);

  const onRequestScore = useCallback(async (song: MusicSongRecord) => {
    const res = await useMusicAddonStore.getState().loadSongScore(song);
    setTextModal({
      kind: "score",
      song,
      title: t("music.songs.score"),
      body: res.abc ?? res.notice,
      copyable: Boolean(res.abc),
      inputAbc: res.inputAbc,
    });
  }, []);

  const onRequestEditTags = useCallback(async (song: MusicSongRecord) => {
    const res = await useMusicAddonStore.getState().loadSongTags(song);
    setTagsTarget(song);
    if (res.ok && res.tags) {
      setTagsDraft(res.tags);
      setTagsLoadError("");
      setTagsError("");
    } else {
      setTagsDraft(null);
      setTagsLoadError(res.errorMessage ?? t("music.error.engineFailed"));
      setTagsError("");
    }
  }, []);

  const selectScreen = useCallback((id: string) => {
    setActiveScreenId(id);
  }, []);

  const onRequestFix = useCallback(
    (song: MusicSongRecord, newEnding: boolean) => {
      const state = useMusicAddonStore.getState();
      if (state.isRunning || state.queue.items.length > 0) {
        void state.queueFix(song, newEnding);
        return;
      }
      void state.fixSong(song, newEnding).then(() => {
        selectScreen(MUSIC_SCREEN_COMPOSE);
      });
    },
    [selectScreen, invalidateConverter],
  );

  const onRequestTranscribe = useCallback(
    (song: MusicSongRecord) => {
      Alert.alert(
        t("music.songs.transcribeTitle"),
        t("music.songs.transcribeBody"),
        [
          { text: t("music.action.cancelLabel"), style: "cancel" },
          {
            text: t("music.songs.transcribeStart"),
            onPress: () => {
              void useMusicAddonStore
                .getState()
                .transcribeSong(song)
                .then((abc) => {
                  selectScreen(MUSIC_SCREEN_COMPOSE);
                  if (abc) {
                    setTextModal({
                      kind: "score",
                      song,
                      title: t("music.songs.score"),
                      body: abc,
                      copyable: true,
                    });
                  }
                });
            },
          },
        ],
      );
    },
    [selectScreen, invalidateConverter],
  );

  const handlers = useMemo<Record<string, ActionHandler>>(
    () => ({
      "music.generate": async () => {
        const store = useMusicAddonStore.getState();
        const heat = await store.refreshHeat();
        const { device, power, seconds } = store.config.settings;
        const warnings = checkStartWarnings({ heat, device, power, seconds });
        const proceedHotCheck = (): Promise<void> => {
          if (!warnings.hotStart) {
            return store.generate().then(() => undefined);
          }
          return new Promise<void>((resolve) => {
            Alert.alert(
              t("music.warning.hotTitle"),
              t("music.warning.hotBody", { thermal: heat.thermalLabel }),
              [
                { text: t("music.action.cancelLabel"), style: "cancel", onPress: () => resolve() },
                {
                  text: t("music.warning.hotQueue"),
                  onPress: () => {
                    void store.addToQueue().finally(resolve);
                  },
                },
                {
                  text: t("music.warning.hotStartAnyway"),
                  onPress: () => {
                    void store.generate().finally(resolve);
                  },
                },
              ],
              { cancelable: true, onDismiss: () => resolve() },
            );
          });
        };
        if (warnings.chargingLongBurst) {
          return new Promise<void>((resolve) => {
            Alert.alert(
              t("music.warning.chargingBurstTitle"),
              t("music.warning.chargingBurstBody"),
              [
                { text: t("music.action.cancelLabel"), style: "cancel", onPress: () => resolve() },
                {
                  text: t("music.warning.useSustained"),
                  onPress: () => {
                    void store
                      .updateSetting("power", "sustained_high_performance")
                      .then(() => proceedHotCheck())
                      .finally(resolve);
                  },
                },
                {
                  text: t("music.warning.startOnBurst"),
                  onPress: () => {
                    void proceedHotCheck().finally(resolve);
                  },
                },
              ],
              { cancelable: true, onDismiss: () => resolve() },
            );
          });
        }
        return proceedHotCheck();
      },
      "music.speedTest": () => useMusicAddonStore.getState().runSpeedTest(),
      "music.abc.moveFromLyrics": () =>
        new Promise<void>((resolve) => {
          Alert.alert(
            t("music.scoreSource.abcInLyricsTitle"),
            t("music.scoreSource.abcInLyricsBody"),
            [
              { text: t("music.action.cancelLabel"), style: "cancel", onPress: () => resolve() },
              { text: t("music.scoreSource.keepInLyrics"), onPress: () => resolve() },
              {
                text: t("music.scoreSource.moveToScore"),
                onPress: () => {
                  void useMusicAddonStore.getState().moveAbcFromLyricsToScore().finally(resolve);
                },
              },
            ],
            { cancelable: true, onDismiss: () => resolve() },
          );
        }),
      "music.abc.restorePrevious": () => useMusicAddonStore.getState().restorePreviousAbc(),
      "music.abc.openConverter": () => {
        invalidateConverter();
        setConverterSrc(useMusicAddonStore.getState().draft.abc);
        setConverterOpen(true);
      },
      "music.transcribe.recording": () =>
        useMusicAddonStore
          .getState()
          .transcribeRecording()
          .then((abc) => {
            if (abc) {
              setTextModal({
                kind: "score",
                song: {
                  id: "transcribed",
                  title: t("music.songs.score"),
                  filePath: "",
                  format: "mp3",
                  durationSeconds: 0,
                  sizeBytes: 0,
                  createdAt: Date.now(),
                  updatedAt: Date.now(),
                  deviceUsed: "cpu",
                  modelId: useMusicAddonStore.getState().config.settings.model,
                  seed: -1,
                  steps: 0,
                  score: "melody",
                  guidance: null,
                  faultCount: 0,
                  styleBytes: 0,
                  lyricsBytes: 0,
                  abcBytes: abc.length,
                },
                title: t("music.songs.score"),
                body: abc,
                copyable: true,
              });
            }
          }),
      "music.queue.add": () => useMusicAddonStore.getState().addToQueue(),
      "music.queue.hold": ({ staticParams }) => {
        const hold = staticParams?.hold;
        if (typeof hold === "boolean") {
          return useMusicAddonStore.getState().holdQueue(hold);
        }
      },
      "music.queue.startNow": ({ staticParams }) => {
        const libraryId = staticParams?.libraryId;
        if (typeof libraryId === "string") {
          return useMusicAddonStore.getState().startQueuedNow(libraryId).then(() => {
            selectScreen(MUSIC_SCREEN_COMPOSE);
          });
        }
      },
      "music.queue.remove": ({ staticParams }) => {
        const libraryId = staticParams?.libraryId;
        if (typeof libraryId === "string") {
          return useMusicAddonStore.getState().removeFromQueue(libraryId);
        }
      },
      "music.pause": () => useMusicAddonStore.getState().pause(),
      "music.cancel": () => useMusicAddonStore.getState().cancel(),
      "music.unfinished.resume": ({ staticParams }) => {
        const libraryId = staticParams?.libraryId;
        if (typeof libraryId === "string") {
          return useMusicAddonStore.getState().resumeUnfinished(libraryId).then(() => {
            selectScreen(MUSIC_SCREEN_COMPOSE);
          });
        }
      },
      "music.unfinished.delete": ({ staticParams }) => {
        const libraryId = staticParams?.libraryId;
        if (typeof libraryId === "string") {
          return useMusicAddonStore.getState().deleteUnfinished(libraryId);
        }
      },
      "music.duration.fromScore": () => useMusicAddonStore.getState().useScoreLength(),
      "music.memory.estimate": () => useMusicAddonStore.getState().estimateMemory(),
      "music.preflight.check": () => useMusicAddonStore.getState().checkSong(),
      "music.sampling.reset": () => useMusicAddonStore.getState().resetSamplingDefaults(),
      "music.settings.restore": () => useMusicAddonStore.getState().restoreDefaults(),
      "music.models.import": () => useMusicAddonStore.getState().importModel(),
      "music.models.open": () => {
        selectScreen(MUSIC_SCREEN_MODELS);
      },
      "music.models.cancelTransfer": () => useMusicAddonStore.getState().cancelModelTransfer(),
      "music.models.download": ({ staticParams }) => {
        const modelId = staticParams?.modelId;
        if (typeof modelId === "string") {
          return useMusicAddonStore.getState().downloadModel(modelId as MusicModelId);
        }
      },
      "music.models.resume": ({ staticParams }) => {
        const modelId = staticParams?.modelId;
        if (typeof modelId === "string") {
          return useMusicAddonStore.getState().resumeModel(modelId as MusicModelId);
        }
      },
      "music.models.verify": ({ staticParams }) => {
        const modelId = staticParams?.modelId;
        if (typeof modelId === "string") {
          return useMusicAddonStore.getState().verifyModel(modelId as MusicModelId);
        }
      },
      "music.models.delete": ({ staticParams }) => {
        const modelId = staticParams?.modelId;
        if (typeof modelId === "string") {
          return useMusicAddonStore.getState().deleteModel(modelId as MusicModelId);
        }
      },
      "music.song.play": ({ staticParams }) => {
        const songId = staticParams?.songId;
        const song = useMusicAddonStore.getState().songs.find((s) => s.id === songId);
        if (song) return useMusicAddonStore.getState().playSong(song);
      },
      "music.song.pause": () => useMusicAddonStore.getState().pausePlayback(),
      "music.song.seek": ({ staticParams }) => {
        const positionSeconds = staticParams?.positionSeconds;
        if (typeof positionSeconds === "number") {
          return useMusicAddonStore.getState().seekPlayback(positionSeconds);
        }
      },
      "music.song.stop": () => useMusicAddonStore.getState().stopPlayback(),
      "music.song.openAgain": ({ staticParams }) => {
        const songId = staticParams?.songId;
        const song = useMusicAddonStore.getState().songs.find((s) => s.id === songId);
        if (song) {
          return useMusicAddonStore.getState().openSongAgain(song).then(() => {
            selectScreen(MUSIC_SCREEN_COMPOSE);
          });
        }
      },
      "music.song.share": ({ staticParams }) => {
        const songId = staticParams?.songId;
        const song = useMusicAddonStore.getState().songs.find((s) => s.id === songId);
        if (song) return useMusicAddonStore.getState().shareSong(song);
      },
      "music.song.save": ({ staticParams }) => {
        const songId = staticParams?.songId;
        const song = useMusicAddonStore.getState().songs.find((s) => s.id === songId);
        if (song) return useMusicAddonStore.getState().saveSong(song);
      },
      "music.song.delete": ({ staticParams }) => {
        const songId = staticParams?.songId;
        if (typeof songId === "string") {
          return useMusicAddonStore.getState().deleteSong(songId);
        }
      },
      "music.songs.retryUnsaved": () => useMusicAddonStore.getState().retryUnsavedSongs(),
      "music.texts.deleteAll": () => useMusicAddonStore.getState().deleteAllSongTexts(),
    }),
    [selectScreen, invalidateConverter],
  );

  const showTabNotice = useCallback(
    (notice: string) => {
      if (activeScreenId === MUSIC_SCREEN_MODELS) {
        useMusicAddonStore.setState({ modelsStatusText: notice });
      } else if (activeScreenId === MUSIC_SCREEN_SONGS) {
        useMusicAddonStore.setState({ songsStatusText: notice });
      } else {
        useMusicAddonStore.setState({ statusText: notice, statusTone: "warning" });
      }
    },
    [activeScreenId],
  );

  const hostGuard = useMemo(() => createDispatchGuard(), []);

  // Host components call the same shared handler map directly with double-press guarding
  // and confirmation dialogs, instead of passing invented node IDs through PTE's dispatcher.
  const dispatchHostAction = useCallback<MusicHostActionDispatcher>(
    async (req) => {
      const handler = handlers[req.actionId];
      if (!handler) return;
      if (!hostGuard.tryAcquire(req.guardKey)) return;
      try {
        if (req.confirmationRequired) {
          const confirmed = await confirmWithAlert({
            actionId: req.actionId,
            sourceNodeId: req.guardKey,
            screenId: activeScreenId,
            title: req.confirmationRequired.title,
            message: req.confirmationRequired.message,
            titleKey: req.confirmationRequired.titleKey,
            messageKey: req.confirmationRequired.messageKey,
            confirmLabel: req.confirmationRequired.confirmLabel,
            cancelLabel: req.confirmationRequired.cancelLabel,
          });
          if (!confirmed) return;
        }
        await handler({
          actionId: req.actionId,
          uiId: MUSIC_UI_TEMPLATE.id,
          sourceNodeId: req.guardKey,
          screenId: activeScreenId,
          profileId: "default",
          mode: "hosted",
          staticParams: req.staticParams ?? {},
          state: {},
        });
      } catch {
        // Never surface or log thrown error text here; it could contain user song texts.
        showTabNotice(t("music.error.actionRefused"));
        try {
          const { emit } = require("../lib/diagnostics/event-log") as typeof import("../lib/diagnostics/event-log");
          emit({
            category: "action",
            event: "music.host_action_failed",
            outcome: "failed",
            actionId: req.actionId,
            fields: {
              code: "HANDLER_FAILED",
              actionId: req.actionId,
            },
          });
        } catch {
          // Diagnostic logging must never break music flows.
        }
      } finally {
        hostGuard.release(req.guardKey);
      }
    },
    [activeScreenId, handlers, hostGuard, showTabNotice],
  );

  const componentRegistry = useMemo(() => {
    const registry = createDefaultComponentRegistry();
    registry.register("music:models", createMusicModelsComponent(dispatchHostAction));
    registry.register("music:player", createMusicPlayerComponent(dispatchHostAction));
    registry.register(
      "music:songs",
      createMusicSongsComponent(dispatchHostAction, onRequestRename, {
        onRequestDetails,
        onRequestLyrics,
        onRequestScore,
        onRequestEditTags,
        onRequestFix,
        onRequestTranscribe,
      }),
    );
    return registry;
  }, [dispatchHostAction, onRequestRename, onRequestDetails, onRequestLyrics, onRequestScore, onRequestEditTags, onRequestFix, onRequestTranscribe]);

  const onProblem = useCallback((problems: PteDiagnostic[], context?: HostedPageProblemContext) => {
    // Structural PTE diagnostics only: never state values, messages, style, lyrics, or ABC.
    if (problems.length === 0) return;
    showTabNotice(t("music.error.actionRefused"));
    try {
      const { emit } = require("../lib/diagnostics/event-log") as typeof import("../lib/diagnostics/event-log");
      for (const problem of problems) {
        emit({
          category: "action",
          event: "music.pte_refused",
          outcome: "refused",
          actionId: context?.actionId ?? null,
          fields: {
            code: String(problem.code),
            ...(context?.actionId ? { actionId: context.actionId } : {}),
            ...(context?.sourceNodeId ? { sourceId: context.sourceNodeId } : {}),
          },
        });
      }
    } catch {
      // Diagnostic logging must never break music flows.
    }
  }, [showTabNotice]);

  useEffect(() => {
    if (!loaded || !enabled || settings.lengthMode !== "auto") return;
    const timer = setTimeout(() => {
      void useMusicAddonStore.getState().refreshAutoLengthEstimate();
    }, 350);
    return () => clearTimeout(timer);
  }, [
    loaded,
    enabled,
    settings.lengthMode,
    settings.model,
    settings.score,
    settings.device,
    settings.npuSessions,
    settings.adherenceMode,
    draft.style,
    draft.lyrics,
    draft.abc,
  ]);

  const controlledState = useMemo<AppStateMap>(() => {
    const numVal = (key: MusicNumericSettingKey): string | number => {
      if (Object.prototype.hasOwnProperty.call(numericDrafts, key)) {
        return numericDrafts[key]!;
      }
      const v = settings[key];
      return v === null ? "" : v;
    };
    return {
      model: settings.model,
      style: draft.style,
      lyrics: draft.lyrics,
      score: settings.score,
      adherenceMode: settings.adherenceMode,
      lengthMode: settings.lengthMode,
      abc: draft.abc,
      seconds: numVal("seconds"),
      seed: numVal("seed"),
      lmSeed: numVal("lmSeed"),
      steps: numVal("steps"),
      guidance: numVal("guidance"),
      abcTemp: numVal("abcTemp"),
      abcTopP: numVal("abcTopP"),
      abcTopK: numVal("abcTopK"),
      abcRepPenalty: numVal("abcRepPenalty"),
      abcPenaltyWindow: numVal("abcPenaltyWindow"),
      semTemp: numVal("semTemp"),
      semTopP: numVal("semTopP"),
      semTopK: numVal("semTopK"),
      semRepPenalty: numVal("semRepPenalty"),
      semPenaltyWindow: numVal("semPenaltyWindow"),
      format: settings.format,
      device: settings.device,
      power: settings.power,
      npuSessions: settings.npuSessions,
      cpuThreads: numVal("cpuThreads"),
      heat: settings.heat,
      dimWhileResting: settings.dimWhileResting,
      endWithScore: settings.endWithScore,
      faults: settings.faults,
      keepSongTexts: settings.keepSongTexts,
    };
  }, [settings, numericDrafts, draft]);

  const modelsMissing = useMemo(
    () => !isRunning && engineAvailable && !isRequiredModelSetInstalled(models, settings.model),
    [isRunning, engineAvailable, models, settings.model],
  );

  const activeSemPreset = semanticSamplingPresetForMode(settings.adherenceMode);
  const semSamplingPresetNoteText = t("music.compose.semSamplingPresetNote", {
    temp: activeSemPreset.temperature,
    topP: activeSemPreset.topP,
    topK: activeSemPreset.topK,
    rep: activeSemPreset.repetitionPenalty,
    win: activeSemPreset.penaltyWindow,
  });
  const adherenceNoteText =
    settings.adherenceMode === "score_fidelity"
      ? t("music.field.adherenceNote.scoreFidelity")
      : settings.adherenceMode === "guided"
        ? t("music.field.adherenceNote.guided")
        : t("music.field.adherenceNote.creative");

  const hostState = useMemo<AppStateMap>(
    () => ({
      statusText,
      statusTone,
      progressText,
      adherenceNoteText,
      semSamplingPresetNoteText,
      durationStatusText,
      autoLengthText,
      memoryEstimateText,
      preflightText,
      heatStatusText,
      scoreSourceText,
      abcInLyricsDetected,
      lyricsEmpty: draft.lyrics.trim().length === 0,
      hasPreviousAbc,
      isFakeEngine,
      engineAvailable,
      isRunning,
      isPausable,
      modelsMissing,
      freeSpaceText:
        freeBytes !== null
          ? t("music.models.freeSpace", { free: formatBytes(freeBytes) })
          : t("music.models.freeSpaceUnknown"),
      modelsStatusText,
      songsStatusText,
      hasUnsavedSongs: unsavedSongs.length > 0,
      unsavedWarningText:
        unsavedSongs.length > 0
          ? t("music.songs.unsavedWarning", {
              count: unsavedSongs.length,
              reason: unsavedSongs[0].saveError,
            })
          : "",
    }),
    [
      statusText,
      statusTone,
      progressText,
      adherenceNoteText,
      semSamplingPresetNoteText,
      durationStatusText,
      autoLengthText,
      memoryEstimateText,
      preflightText,
      heatStatusText,
      scoreSourceText,
      abcInLyricsDetected,
      draft.lyrics,
      hasPreviousAbc,
      isFakeEngine,
      engineAvailable,
      isRunning,
      isPausable,
      modelsMissing,
      freeBytes,
      modelsStatusText,
      songsStatusText,
      unsavedSongs,
    ],
  );

  const handleRenameSave = async () => {
    if (!renameTarget) return;
    const ok = await useMusicAddonStore.getState().renameSong(renameTarget.id, renameText);
    if (ok) {
      setRenameTarget(null);
      setRenameText("");
    }
  };

  const handleTagsSave = async () => {
    if (!tagsTarget || !tagsDraft || tagsLoadError) return;
    const res = await useMusicAddonStore.getState().saveSongTags(tagsTarget, tagsDraft);
    if (res.ok) {
      setTagsTarget(null);
      setTagsDraft(null);
      setTagsLoadError("");
      setTagsError("");
    } else {
      setTagsError(res.errorMessage ?? t("music.error.engineFailed"));
    }
  };

  const tabs = useMemo(
    () => [
      { id: MUSIC_SCREEN_COMPOSE, label: t("music.tab.compose") },
      { id: MUSIC_SCREEN_MODELS, label: t("music.tab.models") },
      { id: MUSIC_SCREEN_SONGS, label: t("music.tab.songs") },
    ],
    [],
  );

  if (!loaded || !enabled) {
    return (
      <View style={styles.disabledRoot} testID="music-disabled">
        <Text style={styles.disabledTitle}>{t("music.addons.disabledTitle")}</Text>
        <Text style={styles.disabledBody}>{t("music.addons.disabledBody")}</Text>
        <Pressable
          style={styles.disabledBtn}
          accessibilityRole="button"
          testID="music-open-settings"
          onPress={() => router.navigate("/settings")}
        >
          <Text style={styles.disabledBtnText}>{t("music.addons.openSettings")}</Text>
        </Pressable>
      </View>
    );
  }

  return (
    <View
      style={styles.root}
      testID="music-page"
      onTouchStart={() => {
        void useMusicAddonStore.getState().noteScreenTouch();
      }}
    >
      <View style={styles.tabBar} accessibilityRole="tablist">
        {tabs.map((tab) => {
          const selected = activeScreenId === tab.id;
          return (
            <Pressable
              key={tab.id}
              onPress={() => selectScreen(tab.id)}
              accessibilityRole="tab"
              accessibilityState={{ selected }}
              testID={`music-tab-${tab.id}`}
              style={[styles.tab, selected && styles.tabSelected]}
            >
              <Text style={[styles.tabText, selected && styles.tabTextSelected]}>{tab.label}</Text>
            </Pressable>
          );
        })}
      </View>
      {stopUnconfirmed ? (
        <View
          style={[styles.tabBar, { justifyContent: "space-between", alignItems: "center", gap: spacing.sm }]}
          testID="music-stop-unconfirmed-banner"
        >
          <Text style={[styles.modalNoteText, { flex: 1, color: colors.textPrimary }]}>
            {t("music.status.stopUnconfirmed")}
          </Text>
          <Pressable
            style={styles.modalBtnSecondary}
            accessibilityRole="button"
            testID="music-retry-stop"
            onPress={() => {
              void useMusicAddonStore.getState().retryStopAndRelease({ sendCancel: false });
            }}
          >
            <Text style={styles.modalBtnSecondaryText}>{t("music.action.retryStop")}</Text>
          </Pressable>
        </View>
      ) : null}
      {lastTranscribedScore ? (
        <View style={[styles.tabBar, { justifyContent: "space-between", alignItems: "center" }]}>
          <Pressable
            style={styles.modalBtnSecondary}
            accessibilityRole="button"
            testID="music-view-last-transcription"
            onPress={() => {
              setTextModal({
                kind: "score",
                song: {
                  id: "transcribed",
                  title: t("music.songs.score"),
                  filePath: "",
                  format: "mp3",
                  durationSeconds: 0,
                  sizeBytes: 0,
                  createdAt: Date.now(),
                  updatedAt: Date.now(),
                  deviceUsed: "cpu",
                  modelId: useMusicAddonStore.getState().config.settings.model,
                  seed: -1,
                  steps: 0,
                  score: "melody",
                  guidance: null,
                  faultCount: 0,
                  styleBytes: 0,
                  lyricsBytes: 0,
                  abcBytes: lastTranscribedScore.length,
                },
                title: t("music.songs.score"),
                body: lastTranscribedScore,
                copyable: true,
              });
            }}
          >
            <Text style={styles.modalBtnSecondaryText}>{t("music.action.viewLastTranscription")}</Text>
          </Pressable>
          <Pressable
            style={styles.modalBtnSecondary}
            accessibilityRole="button"
            testID="music-discard-last-transcription"
            onPress={() => {
              void useMusicAddonStore.getState().discardLastTranscribedScore();
            }}
          >
            <Text style={styles.modalBtnSecondaryText}>{t("music.action.discardTranscription")}</Text>
          </Pressable>
        </View>
      ) : null}
      <HostedPage
        definition={MUSIC_UI_TEMPLATE}
        hostId="lodnarb"
        profileId="default"
        appearance={resolveThemeAppearance(activeTheme, "light")}
        theme={activeTheme}
        actionPrefixes={ACTION_PREFIXES}
        handlers={handlers}
        controlledState={controlledState}
        onControlledStateChange={updateField}
        hostState={hostState}
        externalFieldErrors={fieldErrors}
        externalRevealNodeIds={revealNodeIds}
        onTogglePanelCollapse={(nodeId, nextCollapsed) => {
          if (nextCollapsed) clearRevealForPanel(nodeId);
        }}
        activeScreenId={activeScreenId}
        onSelectScreen={selectScreen}
        componentRegistry={componentRegistry}
        localization={MUSIC_LOCALIZATION}
        confirm={confirmWithAlert}
        onProblem={onProblem}
      />

      <Modal
        visible={renameTarget !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setRenameTarget(null)}
      >
        <View
          style={styles.modalBackdrop}
          onTouchStart={() => {
            void useMusicAddonStore.getState().noteScreenTouch();
          }}
        >
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>{t("music.songs.renameTitle")}</Text>
            <TextInput
              value={renameText}
              onChangeText={setRenameText}
              placeholder={t("music.songs.renamePlaceholder")}
              placeholderTextColor={colors.textPlaceholder}
              style={styles.modalInput}
              testID="music-rename-input"
              autoFocus
            />
            <View style={styles.modalActions}>
              <Pressable
                style={styles.modalBtnSecondary}
                accessibilityRole="button"
                testID="music-rename-cancel"
                onPress={() => setRenameTarget(null)}
              >
                <Text style={styles.modalBtnSecondaryText}>{t("music.action.cancelLabel")}</Text>
              </Pressable>
              <Pressable
                style={styles.modalBtnPrimary}
                accessibilityRole="button"
                testID="music-rename-save"
                onPress={() => {
                  void handleRenameSave();
                }}
              >
                <Text style={styles.modalBtnPrimaryText}>{t("music.action.save")}</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>

      <Modal
        visible={textModal !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setTextModal(null)}
      >
        <View
          style={styles.modalBackdrop}
          onTouchStart={() => {
            void useMusicAddonStore.getState().noteScreenTouch();
          }}
        >
          <View style={[styles.modalCard, styles.tallModalCard]}>
            <Text style={styles.modalTitle}>{textModal?.title ?? ""}</Text>
            {textModal?.copyable ? (
              <View style={styles.modalWrapActions}>
                <Pressable
                  style={styles.modalBtnSecondary}
                  accessibilityRole="button"
                  testID="music-viewer-copy"
                  onPress={() => {
                    void useMusicAddonStore.getState().copySongText(textModal.title, textModal.body);
                  }}
                >
                  <Text style={styles.modalBtnSecondaryText}>{t("music.songs.copy")}</Text>
                </Pressable>
                <Pressable
                  style={styles.modalBtnSecondary}
                  accessibilityRole="button"
                  testID="music-viewer-share"
                  onPress={() => {
                    void useMusicAddonStore.getState().shareSongText(textModal.title, textModal.body);
                  }}
                >
                  <Text style={styles.modalBtnSecondaryText}>{t("music.action.share")}</Text>
                </Pressable>
                {textModal.kind === "score" ? (
                  <>
                    <Pressable
                      style={styles.modalBtnSecondary}
                      accessibilityRole="button"
                      testID="music-viewer-copy-melody"
                      onPress={() => {
                        void useMusicAddonStore.getState().copyMelodyOnly(textModal.body);
                      }}
                    >
                      <Text style={styles.modalBtnSecondaryText}>{t("music.songs.copyMelodyOnly")}</Text>
                    </Pressable>
                    <Pressable
                      style={styles.modalBtnSecondary}
                      accessibilityRole="button"
                      testID="music-viewer-play-melody"
                      onPress={() => {
                        void useMusicAddonStore.getState().playScoreMelody(textModal.song, textModal.body);
                      }}
                    >
                      <Text style={styles.modalBtnSecondaryText}>{t("music.songs.playMelody")}</Text>
                    </Pressable>
                    {textModal.inputAbc && textModal.inputAbc !== textModal.body ? (
                      <Pressable
                        style={styles.modalBtnSecondary}
                        accessibilityRole="button"
                        testID="music-viewer-compare"
                        onPress={() => {
                          const inputAbc = textModal.inputAbc;
                          if (!inputAbc) return;
                          void useMusicAddonStore
                            .getState()
                            .compareScoreWithPasted(inputAbc, textModal.body)
                            .then((cmp) => {
                              setTextModal({
                                kind: "compare",
                                song: textModal.song,
                                title: t("music.songs.compareTitle"),
                                body: cmp.ok ? cmp.summary : (cmp.errorMessage ?? t("music.songs.compareUnavailable")),
                                copyable: cmp.ok,
                              });
                            });
                        }}
                      >
                        <Text style={styles.modalBtnSecondaryText}>{t("music.songs.compareWithPasted")}</Text>
                      </Pressable>
                    ) : null}
                  </>
                ) : null}
              </View>
            ) : null}
            <ScrollView style={styles.modalScroll}>
              <Text selectable style={styles.modalBodyText}>
                {textModal?.body ?? ""}
              </Text>
            </ScrollView>
            <View style={styles.modalWrapActions}>
              {textModal?.copyable && textModal.kind === "lyrics" ? (
                <Pressable
                  style={styles.modalBtnPrimary}
                  accessibilityRole="button"
                  testID="music-viewer-use-lyrics"
                  onPress={() => {
                    useMusicAddonStore.getState().useSongLyricsInCreate(textModal.body);
                    setTextModal(null);
                    selectScreen(MUSIC_SCREEN_COMPOSE);
                  }}
                >
                  <Text style={styles.modalBtnPrimaryText}>{t("music.songs.useInCreate")}</Text>
                </Pressable>
              ) : null}
              {textModal?.copyable && textModal.kind === "score" ? (
                <Pressable
                  style={styles.modalBtnPrimary}
                  accessibilityRole="button"
                  testID="music-viewer-use-score"
                  onPress={() => {
                    useMusicAddonStore.getState().useSongScoreInCreate(textModal.body);
                    setTextModal(null);
                    selectScreen(MUSIC_SCREEN_COMPOSE);
                  }}
                >
                  <Text style={styles.modalBtnPrimaryText}>{t("music.songs.useInCreate")}</Text>
                </Pressable>
              ) : null}
              <Pressable
                style={styles.modalBtnSecondary}
                accessibilityRole="button"
                testID="music-viewer-close"
                onPress={() => setTextModal(null)}
              >
                <Text style={styles.modalBtnSecondaryText}>{t("music.songs.close")}</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>

      <Modal
        visible={tagsTarget !== null}
        transparent
        animationType="fade"
        onRequestClose={() => {
          setTagsTarget(null);
          setTagsDraft(null);
          setTagsLoadError("");
        }}
      >
        <View
          style={styles.modalBackdrop}
          onTouchStart={() => {
            void useMusicAddonStore.getState().noteScreenTouch();
          }}
        >
          <View style={[styles.modalCard, styles.tallModalCard]}>
            <Text style={styles.modalTitle}>{t("music.songs.tagsTitle")}</Text>
            <Text style={styles.modalNoteText}>{t("music.songs.tagsNote")}</Text>
            {tagsLoadError ? (
              <View>
                <Text style={styles.modalErrorText}>{t("music.songs.tagsLoadFailed", { reason: tagsLoadError })}</Text>
                <Pressable
                  style={styles.modalBtnSecondary}
                  accessibilityRole="button"
                  testID="music-tags-retry"
                  onPress={() => {
                    if (tagsTarget) void onRequestEditTags(tagsTarget);
                  }}
                >
                  <Text style={styles.modalBtnSecondaryText}>{t("music.songs.tagsRetry")}</Text>
                </Pressable>
              </View>
            ) : null}
            {tagsError ? <Text style={styles.modalErrorText}>{tagsError}</Text> : null}
            <ScrollView style={styles.modalScroll}>
              {tagsDraft ? (
                <View style={styles.tagsForm}>
                  {STANDARD_TAG_FIELDS.map((field) => (
                    <View key={field.key} style={styles.tagField}>
                      <Text style={styles.tagLabel}>{t(field.labelId)}</Text>
                      <TextInput
                        value={tagsDraft[field.key]}
                        onChangeText={(value) => {
                          setTagsDraft((prev) => (prev ? { ...prev, [field.key]: value } : prev));
                        }}
                        multiline={field.multiline}
                        style={styles.modalInput}
                        testID={`music-tag-${field.key}`}
                      />
                    </View>
                  ))}
                  <Text style={styles.modalNoteText}>{t("music.songs.tagsCustomHint")}</Text>
                  {tagsDraft.custom.map((row, idx) => (
                    <View key={idx} style={styles.customTagRow}>
                      <TextInput
                        value={row.key}
                        placeholder={t("music.songs.tagsFieldName")}
                        placeholderTextColor={colors.textPlaceholder}
                        onChangeText={(value) => {
                          setTagsDraft((prev) => {
                            if (!prev) return prev;
                            const next = prev.custom.map((c, i) => (i === idx ? { ...c, key: value } : c));
                            return { ...prev, custom: next };
                          });
                        }}
                        style={[styles.modalInput, styles.customTagInput]}
                      />
                      <TextInput
                        value={row.value}
                        placeholder={t("music.songs.tagsFieldValue")}
                        placeholderTextColor={colors.textPlaceholder}
                        onChangeText={(value) => {
                          setTagsDraft((prev) => {
                            if (!prev) return prev;
                            const next = prev.custom.map((c, i) => (i === idx ? { ...c, value } : c));
                            return { ...prev, custom: next };
                          });
                        }}
                        style={[styles.modalInput, styles.customTagValue]}
                      />
                      <Pressable
                        style={styles.modalBtnSecondary}
                        accessibilityRole="button"
                        onPress={() => {
                          setTagsDraft((prev) =>
                            prev ? { ...prev, custom: prev.custom.filter((_, i) => i !== idx) } : prev,
                          );
                        }}
                      >
                        <Text style={styles.modalBtnSecondaryText}>{t("music.songs.tagsRemoveField")}</Text>
                      </Pressable>
                    </View>
                  ))}
                  <Pressable
                    style={styles.modalBtnSecondary}
                    accessibilityRole="button"
                    testID="music-tags-add-field"
                    onPress={() => {
                      setTagsDraft((prev) =>
                        prev ? { ...prev, custom: [...prev.custom, { key: "", value: "" }] } : prev,
                      );
                    }}
                  >
                    <Text style={styles.modalBtnSecondaryText}>{t("music.songs.tagsAddField")}</Text>
                  </Pressable>
                </View>
              ) : null}
            </ScrollView>
            <View style={styles.modalActions}>
              <Pressable
                style={styles.modalBtnSecondary}
                accessibilityRole="button"
                testID="music-tags-cancel"
                onPress={() => {
                  setTagsTarget(null);
                  setTagsDraft(null);
                  setTagsLoadError("");
                }}
              >
                <Text style={styles.modalBtnSecondaryText}>{t("music.action.cancelLabel")}</Text>
              </Pressable>
              <Pressable
                style={styles.modalBtnPrimary}
                accessibilityRole="button"
                testID="music-tags-save"
                disabled={Boolean(tagsLoadError) || !tagsDraft}
                onPress={() => {
                  void handleTagsSave();
                }}
              >
                <Text style={styles.modalBtnPrimaryText}>{t("music.action.save")}</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>

      <Modal
        visible={converterOpen}
        transparent
        animationType="fade"
        onRequestClose={() => {
          invalidateConverter();
          setConverterOpen(false);
        }}
      >
        <View
          style={styles.modalBackdrop}
          onTouchStart={() => {
            void useMusicAddonStore.getState().noteScreenTouch();
          }}
        >
          <View style={[styles.modalCard, styles.tallModalCard]}>
            <Text style={styles.modalTitle}>{t("music.converter.title")}</Text>
            <Text style={styles.modalNoteText}>{t("music.converter.intro")}</Text>
            <ScrollView style={styles.modalScroll}>
              <Text style={styles.tagLabel}>{t("music.converter.sourceLabel")}</Text>
              <TextInput
                value={converterSrc}
                onChangeText={(value) => {
                  setConverterSrc(value);
                  invalidateConverter();
                }}
                multiline
                style={[styles.modalInput, styles.modalBodyText]}
                testID="music-converter-source"
              />
              <View style={styles.modalActions}>
                {(["INSTRUMENTAL", "VOCAL_MELODY", "PRESERVE_VOICES"] as const).map((m) => (
                  <Pressable
                    key={m}
                    style={converterArrangement === m ? styles.modalBtnPrimary : styles.modalBtnSecondary}
                    onPress={() => {
                      setConverterArrangement(m);
                      invalidateConverter();
                    }}
                  >
                    <Text style={converterArrangement === m ? styles.modalBtnPrimaryText : styles.modalBtnSecondaryText}>
                      {m === "INSTRUMENTAL"
                        ? t("music.converter.arrangement.instrumental")
                        : m === "VOCAL_MELODY"
                          ? t("music.converter.arrangement.vocalMelody")
                          : t("music.converter.arrangement.preserveVoices")}
                    </Text>
                  </Pressable>
                ))}
              </View>
              <View style={styles.modalActions}>
                {(["STRICT", "BEST_EFFORT"] as const).map((p) => (
                  <Pressable
                    key={p}
                    style={converterPolicy === p ? styles.modalBtnPrimary : styles.modalBtnSecondary}
                    onPress={() => {
                      setConverterPolicy(p);
                      invalidateConverter();
                    }}
                  >
                    <Text style={converterPolicy === p ? styles.modalBtnPrimaryText : styles.modalBtnSecondaryText}>
                      {p === "STRICT"
                        ? t("music.converter.policy.strict")
                        : t("music.converter.policy.bestEffort")}
                    </Text>
                  </Pressable>
                ))}
                {(["NONE", "MARK_FINAL_GROUP"] as const).map((o) => (
                  <Pressable
                    key={o}
                    style={converterOutro === o ? styles.modalBtnPrimary : styles.modalBtnSecondary}
                    onPress={() => {
                      setConverterOutro(o);
                      invalidateConverter();
                    }}
                  >
                    <Text style={converterOutro === o ? styles.modalBtnPrimaryText : styles.modalBtnSecondaryText}>
                      {o === "NONE"
                        ? t("music.converter.outro.none")
                        : t("music.converter.outro.finalGroup")}
                    </Text>
                  </Pressable>
                ))}
              </View>
              <View style={styles.modalActions}>
                <Pressable
                  style={styles.modalBtnSecondary}
                  accessibilityRole="button"
                  testID="music-converter-validate"
                  onPress={() => {
                    const reqId = ++converterReqSeq;
                    void useMusicAddonStore
                      .getState()
                      .validateAbc(converterSrc, {
                        arrangement: converterArrangement,
                        policy: converterPolicy,
                        outro: converterOutro,
                      })
                      .then((res) => {
                        if (converterReqSeq !== reqId) return;
                        setConverterStatus(res.summary);
                      });
                  }}
                >
                  <Text style={styles.modalBtnSecondaryText}>{t("music.converter.validate")}</Text>
                </Pressable>
                <Pressable
                  style={styles.modalBtnPrimary}
                  accessibilityRole="button"
                  testID="music-converter-convert"
                  onPress={() => {
                    const reqId = ++converterReqSeq;
                    void useMusicAddonStore
                      .getState()
                      .convertAbc(converterSrc, {
                        arrangement: converterArrangement,
                        policy: converterPolicy,
                        outro: converterOutro,
                      })
                      .then((res) => {
                        if (converterReqSeq !== reqId) return;
                        setConverterResult(res);
                        setConverterStatus(res.summary);
                      });
                  }}
                >
                  <Text style={styles.modalBtnPrimaryText}>{t("music.converter.convert")}</Text>
                </Pressable>
              </View>
              {converterStatus ? <Text style={styles.modalBodyText}>{converterStatus}</Text> : null}
              {converterResult?.convertedAbc ? (
                <>
                  <Text style={styles.tagLabel}>{t("music.converter.outputLabel")}</Text>
                  <Text selectable style={styles.modalBodyText}>
                    {converterResult.convertedAbc}
                  </Text>
                </>
              ) : null}
            </ScrollView>
            <View style={styles.modalActions}>
              <Pressable
                style={styles.modalBtnSecondary}
                accessibilityRole="button"
                testID="music-converter-close"
                onPress={() => {
                  invalidateConverter();
                  setConverterOpen(false);
                }}
              >
                <Text style={styles.modalBtnSecondaryText}>{t("music.songs.close")}</Text>
              </Pressable>
              {converterResult?.convertedAbc && converterResult.nativeValidationPassed ? (
                <Pressable
                  style={styles.modalBtnPrimary}
                  accessibilityRole="button"
                  testID="music-converter-apply"
                  onPress={() => {
                    const abc = converterResult.convertedAbc!;
                    const cot = converterResult.suggestedCot;
                    const apply = () => {
                      void useMusicAddonStore
                        .getState()
                        .applyConvertedAbc(abc, cot)
                        .then(() => setConverterOpen(false));
                    };
                    if (!converterResult.lossless) {
                      Alert.alert(
                        t("music.converter.notLosslessTitle"),
                        t("music.converter.notLosslessBody"),
                        [
                          { text: t("music.action.cancelLabel"), style: "cancel" },
                          { text: t("music.converter.applyAnyway"), onPress: apply },
                        ],
                      );
                    } else {
                      apply();
                    }
                  }}
                >
                  <Text style={styles.modalBtnPrimaryText}>{t("music.converter.apply")}</Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
  tabBar: {
    flexDirection: "row",
    gap: spacing.xs,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    backgroundColor: colors.surface,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  tab: {
    flex: 1,
    alignItems: "center",
    paddingVertical: spacing.sm,
    borderRadius: radii.sm,
    backgroundColor: colors.surfaceMuted,
  },
  tabSelected: {
    backgroundColor: colors.accent,
  },
  tabText: {
    ...typography.button,
    color: colors.textSecondary,
  },
  tabTextSelected: {
    color: colors.onAccent,
  },
  disabledRoot: {
    flex: 1,
    backgroundColor: colors.bg,
    justifyContent: "center",
    alignItems: "center",
    padding: spacing.xxl,
    gap: spacing.md,
  },
  disabledTitle: { ...typography.heading, fontSize: 20, color: colors.textPrimary, textAlign: "center" },
  disabledBody: { ...typography.body, color: colors.textSecondary, textAlign: "center" },
  disabledBtn: {
    backgroundColor: colors.accent,
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.md,
    borderRadius: radii.sm,
  },
  disabledBtnText: { ...typography.button, color: colors.onAccent },
  modalBackdrop: {
    flex: 1,
    backgroundColor: colors.overlay,
    justifyContent: "center",
    padding: spacing.xl,
  },
  modalCard: {
    backgroundColor: colors.surface,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.lg,
    gap: spacing.md,
  },
  modalTitle: { ...typography.body, fontWeight: "600", color: colors.textPrimary },
  modalInput: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    color: colors.textPrimary,
    backgroundColor: colors.bg,
  },
  modalActions: { flexDirection: "row", justifyContent: "flex-end", gap: spacing.sm },
  modalBtnSecondary: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.sm,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
  },
  modalBtnSecondaryText: { ...typography.button, color: colors.textSecondary },
  modalBtnPrimary: {
    backgroundColor: colors.accent,
    borderRadius: radii.sm,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
  },
  modalBtnPrimaryText: { ...typography.button, color: colors.onAccent },
  tallModalCard: { maxHeight: "88%" },
  modalScroll: { maxHeight: 380 },
  modalWrapActions: { flexDirection: "row", flexWrap: "wrap", gap: spacing.xs },
  modalBodyText: { ...typography.body, color: colors.textPrimary },
  modalNoteText: { ...typography.caption, color: colors.textSecondary },
  modalErrorText: { ...typography.caption, color: colors.error },
  tagsForm: { gap: spacing.sm },
  tagField: { gap: 4 },
  tagLabel: { ...typography.caption, fontWeight: "600", color: colors.textSecondary },
  customTagRow: { flexDirection: "row", flexWrap: "wrap", gap: spacing.xs, alignItems: "center" },
  customTagInput: { minWidth: 100, flex: 1 },
  customTagValue: { minWidth: 120, flex: 2 },
});
