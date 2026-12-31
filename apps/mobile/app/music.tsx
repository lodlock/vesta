// Official Music add-on page, rendered through PTE with LODNARB's theme.
// Hidden in navigation until enabled in Settings; shows a disabled notice if opened directly.

import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  Alert,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useRouter } from "expo-router";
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
import { useMusicAddonStore } from "../lib/music/store";
import {
  MUSIC_ACTION_PREFIX,
  MUSIC_SCREEN_COMPOSE,
  MUSIC_SCREEN_MODELS,
  MUSIC_SCREEN_SONGS,
  MUSIC_UI_TEMPLATE,
  translateMusicKey,
} from "../lib/music/template";
import { LODNARB_PTE_THEME } from "../lib/music/theme";
import type { MusicModelId, MusicSongRecord } from "../lib/music/types";
import { t } from "../lib/strings";
import { colors, radii, spacing, typography } from "../lib/theme";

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

export default function MusicScreen() {
  const router = useRouter();
  const loaded = useMusicAddonStore((s) => s.loaded);
  const enabled = useMusicAddonStore((s) => s.config.enabled);
  const settings = useMusicAddonStore((s) => s.config.settings);
  const draft = useMusicAddonStore((s) => s.draft);
  const fieldErrors = useMusicAddonStore((s) => s.fieldErrors);
  const models = useMusicAddonStore((s) => s.models.models);
  const freeBytes = useMusicAddonStore((s) => s.models.freeBytes);
  const statusText = useMusicAddonStore((s) => s.statusText);
  const statusTone = useMusicAddonStore((s) => s.statusTone);
  const progressText = useMusicAddonStore((s) => s.progressText);
  const durationStatusText = useMusicAddonStore((s) => s.durationStatusText);
  const memoryEstimateText = useMusicAddonStore((s) => s.memoryEstimateText);
  const preflightText = useMusicAddonStore((s) => s.preflightText);
  const modelsStatusText = useMusicAddonStore((s) => s.modelsStatusText);
  const songsStatusText = useMusicAddonStore((s) => s.songsStatusText);
  const isFakeEngine = useMusicAddonStore((s) => s.isFakeEngine);
  const engineAvailable = useMusicAddonStore((s) => s.engineAvailable);
  const isRunning = useMusicAddonStore((s) => s.isRunning);
  const hydrate = useMusicAddonStore((s) => s.hydrate);
  const updateField = useMusicAddonStore((s) => s.updateField);

  const [activeScreenId, setActiveScreenId] = useState<string>(MUSIC_SCREEN_COMPOSE);
  const [renameTarget, setRenameTarget] = useState<MusicSongRecord | null>(null);
  const [renameText, setRenameText] = useState("");

  useEffect(() => {
    if (!loaded) {
      void hydrate();
    }
  }, [loaded, hydrate]);

  const onRequestRename = useCallback((song: MusicSongRecord) => {
    setRenameTarget(song);
    setRenameText(song.title);
  }, []);

  const selectScreen = useCallback((id: string) => {
    setActiveScreenId(id);
  }, []);

  const handlers = useMemo<Record<string, ActionHandler>>(
    () => ({
      "music.generate": () => useMusicAddonStore.getState().generate(),
      "music.cancel": () => useMusicAddonStore.getState().cancel(),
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
      "music.texts.deleteAll": () => useMusicAddonStore.getState().deleteAllSongTexts(),
    }),
    [selectScreen],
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
    registry.register("music:songs", createMusicSongsComponent(dispatchHostAction, onRequestRename));
    return registry;
  }, [dispatchHostAction, onRequestRename]);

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

  const controlledState = useMemo<AppStateMap>(
    () => ({
      model: settings.model,
      style: draft.style,
      lyrics: draft.lyrics,
      score: settings.score,
      adherenceMode: settings.adherenceMode,
      abc: draft.abc,
      seconds: settings.seconds,
      seed: settings.seed === null ? "" : settings.seed,
      lmSeed: settings.lmSeed === null ? "" : settings.lmSeed,
      steps: settings.steps,
      guidance: settings.guidance === null ? "" : settings.guidance,
      abcTemp: settings.abcTemp === null ? "" : settings.abcTemp,
      abcTopP: settings.abcTopP === null ? "" : settings.abcTopP,
      abcTopK: settings.abcTopK === null ? "" : settings.abcTopK,
      abcRepPenalty: settings.abcRepPenalty === null ? "" : settings.abcRepPenalty,
      abcPenaltyWindow: settings.abcPenaltyWindow === null ? "" : settings.abcPenaltyWindow,
      semTemp: settings.semTemp === null ? "" : settings.semTemp,
      semTopP: settings.semTopP === null ? "" : settings.semTopP,
      semTopK: settings.semTopK === null ? "" : settings.semTopK,
      semRepPenalty: settings.semRepPenalty === null ? "" : settings.semRepPenalty,
      semPenaltyWindow: settings.semPenaltyWindow === null ? "" : settings.semPenaltyWindow,
      format: settings.format,
      device: settings.device,
      power: settings.power,
      npuSessions: settings.npuSessions,
      cpuThreads: settings.cpuThreads,
      heat: settings.heat,
      endWithScore: settings.endWithScore,
      faults: settings.faults,
      keepSongTexts: settings.keepSongTexts,
    }),
    [settings, draft],
  );

  const modelsMissing = useMemo(
    () => !isRunning && engineAvailable && !isRequiredModelSetInstalled(models, settings.model),
    [isRunning, engineAvailable, models, settings.model],
  );

  const scoreWritesOwn =
    (settings.score === "full" || settings.score === "melody") && draft.abc.trim().length === 0;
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
      scoreWritesOwn,
      adherenceNoteText,
      durationStatusText,
      memoryEstimateText,
      preflightText,
      isFakeEngine,
      engineAvailable,
      isRunning,
      modelsMissing,
      freeSpaceText:
        freeBytes !== null
          ? t("music.models.freeSpace", { free: formatBytes(freeBytes) })
          : t("music.models.freeSpaceUnknown"),
      modelsStatusText,
      songsStatusText,
    }),
    [
      statusText,
      statusTone,
      progressText,
      scoreWritesOwn,
      adherenceNoteText,
      durationStatusText,
      memoryEstimateText,
      preflightText,
      isFakeEngine,
      engineAvailable,
      isRunning,
      modelsMissing,
      freeBytes,
      modelsStatusText,
      songsStatusText,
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
    <View style={styles.root} testID="music-page">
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
      <HostedPage
        definition={MUSIC_UI_TEMPLATE}
        hostId="lodnarb"
        profileId="default"
        appearance="light"
        theme={LODNARB_PTE_THEME}
        actionPrefixes={ACTION_PREFIXES}
        handlers={handlers}
        controlledState={controlledState}
        onControlledStateChange={updateField}
        hostState={hostState}
        externalFieldErrors={fieldErrors}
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
        <View style={styles.modalBackdrop}>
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
});
