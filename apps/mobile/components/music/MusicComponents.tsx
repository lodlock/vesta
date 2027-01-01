// Registered host components for the Music PTE template:
// - music:models  (model download, resume, SHA-256 verify, delete)
// - music:player  (audio playback controls for the selected/current song)
// - music:songs   (saved song list with play, rename, share, delete)
// Colours come exclusively from the resolved PTE theme provided by LODNARB.

import React, { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { PteComponentProps } from "@postcog/components-react-native";
import { formatBytes, formatDuration } from "../../lib/models/format";
import {
  formatMusicModelStatus,
  formatMusicSongMeta,
  useMusicAddonStore,
} from "../../lib/music/store";
import type { MusicSongRecord } from "../../lib/music/types";
import { t } from "../../lib/strings";
import {
  ACTION_MENU_MIN_TARGET,
  ActionMenuButton,
  ActionMenuModal,
  type ActionMenuItem,
} from "./ActionMenuModal";

export interface MusicHostActionRequest {
  actionId: string;
  staticParams?: Record<string, string | number | boolean | null>;
  guardKey: string;
  confirmationRequired?: {
    title: string;
    message: string;
    confirmLabel?: string;
    cancelLabel?: string;
    titleKey?: string;
    messageKey?: string;
  };
}

export type MusicHostActionDispatcher = (req: MusicHostActionRequest) => Promise<void> | void;

function ActionButton(props: {
  label: string;
  onPress: () => void;
  bg: string;
  fg: string;
  disabledBg: string;
  disabledFg: string;
  disabledBorder: string;
  borderColor?: string;
  testID?: string;
  disabled?: boolean;
}) {
  return (
    <Pressable
      onPress={props.onPress}
      disabled={props.disabled}
      accessibilityRole="button"
      testID={props.testID}
      style={[
        styles.btn,
        {
          backgroundColor: props.disabled ? props.disabledBg : props.bg,
          borderColor: props.disabled ? props.disabledBorder : (props.borderColor ?? props.bg),
        },
      ]}
    >
      <Text style={[styles.btnText, { color: props.disabled ? props.disabledFg : props.fg }]}>
        {props.label}
      </Text>
    </Pressable>
  );
}

export function createMusicModelsComponent(
  dispatchHostAction: MusicHostActionDispatcher,
): React.FC<PteComponentProps> {
  const MusicModelsView: React.FC<PteComponentProps> = ({ theme }) => {
    const models = useMusicAddonStore((s) => s.models.models);
    const activeTransferId = useMusicAddonStore((s) => s.models.activeTransferId);
    const c = theme.colors;

    if (models.length === 0) {
      return <Text style={{ color: c.textSecondary }}>{t("music.models.empty")}</Text>;
    }

    const activeModel =
      models.find((m) => m.status === "downloading" || m.status === "verifying") ??
      (activeTransferId ? models.find((m) => m.asset.id === activeTransferId) : undefined) ??
      null;

    return (
      <View style={styles.list} testID="music-models-list">
        {models.map((item) => {
          const roleLabel =
            item.asset.role === "vae" ? t("music.models.roleVae") : t("music.models.roleBackbone");
          const blockedByTransfer =
            activeModel !== null && activeModel.asset.id !== item.asset.id;
          const canStartTransfer =
            item.status === "not_installed" ||
            item.status === "failed" ||
            (item.status === "paused" && item.resumable);
          return (
            <View
              key={item.asset.id}
              style={[styles.card, { backgroundColor: c.surface, borderColor: c.border }]}
              testID={`music-model-${item.asset.id}`}
            >
              <Text style={[styles.title, { color: c.textPrimary }]}>{item.asset.fileName}</Text>
              <Text style={[styles.meta, { color: c.textSecondary }]}>
                {roleLabel} · {formatBytes(item.asset.sizeBytes)}
              </Text>
              <Text style={[styles.meta, { color: item.status === "failed" ? c.danger : c.textMuted }]}>
                {formatMusicModelStatus(item)}
              </Text>
              {blockedByTransfer && canStartTransfer ? (
                <Text
                  style={[styles.meta, { color: c.textSecondary }]}
                  testID={`music-model-wait-${item.asset.id}`}
                >
                  {t("music.models.waitForTransfer", { file: activeModel.asset.fileName })}
                </Text>
              ) : null}
              <View style={styles.actions}>
                {item.status === "not_installed" || item.status === "failed" ? (
                  <ActionButton
                    label={t("music.action.downloadModel")}
                    bg={c.accent}
                    fg={c.textOnAccent}
                    disabledBg={c.disabledSurface}
                    disabledFg={c.disabledText}
                    disabledBorder={c.disabledBorder}
                    disabled={blockedByTransfer}
                    testID={`music-model-download-${item.asset.id}`}
                    onPress={() => {
                      void dispatchHostAction({
                        actionId: "music.models.download",
                        staticParams: { modelId: item.asset.id },
                        guardKey: `music.model.${item.asset.id}.download`,
                      });
                    }}
                  />
                ) : null}
                {item.status === "paused" && item.resumable ? (
                  <ActionButton
                    label={t("music.action.resumeModel")}
                    bg={c.accent}
                    fg={c.textOnAccent}
                    disabledBg={c.disabledSurface}
                    disabledFg={c.disabledText}
                    disabledBorder={c.disabledBorder}
                    disabled={blockedByTransfer}
                    testID={`music-model-resume-${item.asset.id}`}
                    onPress={() => {
                      void dispatchHostAction({
                        actionId: "music.models.resume",
                        staticParams: { modelId: item.asset.id },
                        guardKey: `music.model.${item.asset.id}.resume`,
                      });
                    }}
                  />
                ) : null}
                {item.status === "downloading" ? (
                  <ActionButton
                    label={t("music.action.cancelTransfer")}
                    bg={c.dangerSurface}
                    fg={c.danger}
                    disabledBg={c.disabledSurface}
                    disabledFg={c.disabledText}
                    disabledBorder={c.disabledBorder}
                    borderColor={c.danger}
                    testID={`music-model-cancel-${item.asset.id}`}
                    onPress={() => {
                      void dispatchHostAction({
                        actionId: "music.models.cancelTransfer",
                        guardKey: `music.model.${item.asset.id}.cancel`,
                      });
                    }}
                  />
                ) : null}
                {item.filePath ? (
                  <ActionButton
                    label={t("music.action.verifyModel")}
                    bg={c.surfaceMuted}
                    fg={c.textPrimary}
                    disabledBg={c.disabledSurface}
                    disabledFg={c.disabledText}
                    disabledBorder={c.disabledBorder}
                    borderColor={c.border}
                    testID={`music-model-verify-${item.asset.id}`}
                    onPress={() => {
                      void dispatchHostAction({
                        actionId: "music.models.verify",
                        staticParams: { modelId: item.asset.id },
                        guardKey: `music.model.${item.asset.id}.verify`,
                      });
                    }}
                  />
                ) : null}
                {item.filePath || (item.status === "paused" && item.resumable) ? (
                  <ActionButton
                    label={t("music.action.deleteModel")}
                    bg={c.surface}
                    fg={c.danger}
                    disabledBg={c.disabledSurface}
                    disabledFg={c.disabledText}
                    disabledBorder={c.disabledBorder}
                    borderColor={c.danger}
                    testID={`music-model-delete-${item.asset.id}`}
                    onPress={() => {
                      void dispatchHostAction({
                        actionId: "music.models.delete",
                        staticParams: { modelId: item.asset.id },
                        guardKey: `music.model.${item.asset.id}.delete`,
                        confirmationRequired: {
                          title: t("music.action.deleteModelTitle"),
                          titleKey: "music.action.deleteModelTitle",
                          message: t("music.action.deleteModelMessage"),
                          messageKey: "music.action.deleteModelMessage",
                          confirmLabel: t("music.action.deleteModel"),
                          cancelLabel: t("music.action.cancelLabel"),
                        },
                      });
                    }}
                  />
                ) : null}
              </View>
            </View>
          );
        })}
      </View>
    );
  };
  return MusicModelsView;
}

export function createMusicPlayerComponent(
  dispatchHostAction: MusicHostActionDispatcher,
): React.FC<PteComponentProps> {
  const MusicPlayerView: React.FC<PteComponentProps> = ({ theme }) => {
    const playback = useMusicAddonStore((s) => s.playback);
    const songs = useMusicAddonStore((s) => s.songs);
    const isFakePlayer = useMusicAddonStore((s) => s.isFakePlayer);
    const c = theme.colors;

    const currentSong = playback.songId ? songs.find((s) => s.id === playback.songId) : undefined;
    const label = !currentSong
      ? t("music.songs.playerIdle")
      : playback.playing
        ? t("music.songs.playerPlaying", { title: currentSong.title })
        : t("music.songs.playerPaused", { title: currentSong.title });

    return (
      <View
        style={[styles.card, { backgroundColor: c.surface, borderColor: c.border }]}
        testID="music-player"
      >
        <Text style={[styles.title, { color: c.textPrimary }]}>{label}</Text>
        {isFakePlayer ? (
          <Text style={[styles.meta, { color: c.warning }]}>{t("music.songs.playerFakeNote")}</Text>
        ) : null}
        {currentSong ? (
          <>
            <Text style={[styles.meta, { color: c.textSecondary }]} testID="music-player-position">
              {t("music.songs.playerPosition", {
                pos: formatDuration(playback.positionSeconds),
                dur: formatDuration(playback.durationSeconds || currentSong.durationSeconds),
              })}
            </Text>
            <View style={styles.actions}>
              <ActionButton
                label={playback.playing ? t("music.action.pause") : t("music.action.play")}
                bg={c.accent}
                fg={c.textOnAccent}
                disabledBg={c.disabledSurface}
                disabledFg={c.disabledText}
                disabledBorder={c.disabledBorder}
                testID="music-player-toggle"
                onPress={() => {
                  void dispatchHostAction({
                    actionId: playback.playing ? "music.song.pause" : "music.song.play",
                    staticParams: { songId: currentSong.id },
                    guardKey: "music.player.toggle",
                  });
                }}
              />
              <ActionButton
                label={t("music.songs.playerSeekBack")}
                bg={c.surfaceMuted}
                fg={c.textPrimary}
                disabledBg={c.disabledSurface}
                disabledFg={c.disabledText}
                disabledBorder={c.disabledBorder}
                borderColor={c.border}
                testID="music-player-seek-back"
                onPress={() => {
                  void dispatchHostAction({
                    actionId: "music.song.seek",
                    staticParams: { positionSeconds: Math.max(0, playback.positionSeconds - 10) },
                    guardKey: "music.player.seekBack",
                  });
                }}
              />
              <ActionButton
                label={t("music.songs.playerSeekForward")}
                bg={c.surfaceMuted}
                fg={c.textPrimary}
                disabledBg={c.disabledSurface}
                disabledFg={c.disabledText}
                disabledBorder={c.disabledBorder}
                borderColor={c.border}
                testID="music-player-seek-forward"
                onPress={() => {
                  void dispatchHostAction({
                    actionId: "music.song.seek",
                    staticParams: {
                      positionSeconds: Math.min(
                        playback.durationSeconds || currentSong.durationSeconds,
                        playback.positionSeconds + 10,
                      ),
                    },
                    guardKey: "music.player.seekForward",
                  });
                }}
              />
              <ActionButton
                label={t("music.action.stop")}
                bg={c.surfaceMuted}
                fg={c.textPrimary}
                disabledBg={c.disabledSurface}
                disabledFg={c.disabledText}
                disabledBorder={c.disabledBorder}
                borderColor={c.border}
                testID="music-player-stop"
                onPress={() => {
                  void dispatchHostAction({
                    actionId: "music.song.stop",
                    guardKey: "music.player.stop",
                  });
                }}
              />
            </View>
          </>
        ) : null}
      </View>
    );
  };
  return MusicPlayerView;
}

function buildSongMenuItems(
  song: MusicSongRecord,
  dispatchHostAction: MusicHostActionDispatcher,
  onRequestRename: (song: MusicSongRecord) => void,
  callbacks?: {
    onRequestDetails?: (song: MusicSongRecord) => void;
    onRequestLyrics?: (song: MusicSongRecord) => void;
    onRequestScore?: (song: MusicSongRecord) => void;
    onRequestEditTags?: (song: MusicSongRecord) => void;
    extraMenuItems?: (song: MusicSongRecord) => ActionMenuItem[];
  },
): ActionMenuItem[] {
  const items: ActionMenuItem[] = [];
  if (callbacks?.onRequestDetails) {
    items.push({
      id: "details",
      label: t("music.songs.details"),
      testID: `music-song-details-${song.id}`,
      onPress: () => callbacks.onRequestDetails?.(song),
    });
  }
  if (callbacks?.extraMenuItems) {
    items.push(...callbacks.extraMenuItems(song));
  }
  items.push({
    id: "openAgain",
    label: t("music.songs.openAgain"),
    testID: `music-song-open-again-${song.id}`,
    onPress: () => {
      void dispatchHostAction({
        actionId: "music.song.openAgain",
        staticParams: { songId: song.id },
        guardKey: `music.song.${song.id}.openAgain`,
        confirmationRequired: {
          title: t("music.songs.openAgainTitle"),
          titleKey: "music.songs.openAgainTitle",
          message: t("music.songs.openAgainMessage"),
          messageKey: "music.songs.openAgainMessage",
          confirmLabel: t("music.songs.openAgainConfirm"),
          cancelLabel: t("music.action.cancelLabel"),
        },
      });
    },
  });
  if (callbacks?.onRequestEditTags) {
    items.push({
      id: "editTags",
      label: t("music.songs.editTags"),
      testID: `music-song-tags-${song.id}`,
      onPress: () => callbacks.onRequestEditTags?.(song),
    });
  }
  if (callbacks?.onRequestScore) {
    items.push({
      id: "score",
      label: t("music.songs.score"),
      testID: `music-song-score-${song.id}`,
      onPress: () => callbacks.onRequestScore?.(song),
    });
  }
  if (callbacks?.onRequestLyrics) {
    items.push({
      id: "lyrics",
      label: t("music.songs.lyrics"),
      testID: `music-song-lyrics-${song.id}`,
      onPress: () => callbacks.onRequestLyrics?.(song),
    });
  }
  items.push(
    {
      id: "rename",
      label: t("music.action.rename"),
      testID: `music-song-rename-${song.id}`,
      onPress: () => onRequestRename(song),
    },
    {
      id: "save",
      label: t("music.action.saveSong"),
      testID: `music-song-save-${song.id}`,
      onPress: () => {
        void dispatchHostAction({
          actionId: "music.song.save",
          staticParams: { songId: song.id },
          guardKey: `music.song.${song.id}.save`,
        });
      },
    },
    {
      id: "share",
      label: t("music.action.share"),
      testID: `music-song-share-${song.id}`,
      onPress: () => {
        void dispatchHostAction({
          actionId: "music.song.share",
          staticParams: { songId: song.id },
          guardKey: `music.song.${song.id}.share`,
        });
      },
    },
    {
      id: "delete",
      label: t("music.action.deleteSong"),
      destructive: true,
      separatorBefore: true,
      testID: `music-song-delete-${song.id}`,
      onPress: () => {
        void dispatchHostAction({
          actionId: "music.song.delete",
          staticParams: { songId: song.id },
          guardKey: `music.song.${song.id}.delete`,
          confirmationRequired: {
            title: t("music.action.deleteSongTitle"),
            titleKey: "music.action.deleteSongTitle",
            message: t("music.action.deleteSongMessage"),
            messageKey: "music.action.deleteSongMessage",
            confirmLabel: t("music.action.deleteSong"),
            cancelLabel: t("music.action.cancelLabel"),
          },
        });
      },
    },
  );
  return items;
}

export function createMusicSongsComponent(
  dispatchHostAction: MusicHostActionDispatcher,
  onRequestRename: (song: MusicSongRecord) => void,
  callbacks?: {
    onRequestDetails?: (song: MusicSongRecord) => void;
    onRequestLyrics?: (song: MusicSongRecord) => void;
    onRequestScore?: (song: MusicSongRecord) => void;
    onRequestEditTags?: (song: MusicSongRecord) => void;
    onRequestFix?: (song: MusicSongRecord, newEnding: boolean) => void;
    onRequestTranscribe?: (song: MusicSongRecord) => void;
    extraMenuItems?: (song: MusicSongRecord) => ActionMenuItem[];
  },
): React.FC<PteComponentProps> {
  const MusicSongsView: React.FC<PteComponentProps> = ({ theme }) => {
    const songs = useMusicAddonStore((s) => s.songs);
    const unfinishedSongs = useMusicAddonStore((s) => s.unfinishedSongs);
    const queue = useMusicAddonStore((s) => s.queue);
    const waitingForImage = useMusicAddonStore((s) => s.waitingForImage);
    const fixInfoBySongId = useMusicAddonStore((s) => s.fixInfoBySongId);
    const playback = useMusicAddonStore((s) => s.playback);
    const isRunning = useMusicAddonStore((s) => s.isRunning);
    const [menuSongId, setMenuSongId] = useState<string | null>(null);
    const [menuQueueId, setMenuQueueId] = useState<string | null>(null);
    const c = theme.colors;

    if (songs.length === 0 && unfinishedSongs.length === 0 && queue.items.length === 0) {
      return (
        <Text style={[styles.meta, { color: c.textSecondary }]} testID="music-songs-empty">
          {t("music.songs.empty")}
        </Text>
      );
    }

    const menuSong = menuSongId ? songs.find((s) => s.id === menuSongId) ?? null : null;
    const fixInfo = menuSong ? fixInfoBySongId[menuSong.id] : undefined;
    const fixExtra: ActionMenuItem[] =
      menuSong && callbacks?.onRequestFix
        ? [
            {
              id: "fix",
              label: t("music.songs.fix"),
              disabled: fixInfo ? !fixInfo.canFix : false,
              disabledReason: fixInfo && !fixInfo.canFix ? (fixInfo.fixReason ?? undefined) : undefined,
              testID: `music-song-fix-${menuSong.id}`,
              onPress: () => callbacks.onRequestFix?.(menuSong, false),
            },
            {
              id: "newEnding",
              label: t("music.songs.newEnding"),
              disabled: fixInfo ? !fixInfo.canNewEnding : false,
              disabledReason:
                fixInfo && !fixInfo.canNewEnding ? (fixInfo.newEndingReason ?? undefined) : undefined,
              testID: `music-song-new-ending-${menuSong.id}`,
              onPress: () => callbacks.onRequestFix?.(menuSong, true),
            },
          ]
        : [];
    const transcribeExtra: ActionMenuItem[] =
      menuSong && callbacks?.onRequestTranscribe && menuSong.abcBytes === 0
        ? [
            {
              id: "transcribe",
              label: t("music.songs.transcribe"),
              disabled: isRunning,
              testID: `music-song-transcribe-${menuSong.id}`,
              onPress: () => callbacks.onRequestTranscribe?.(menuSong),
            },
          ]
        : [];
    const mergedCallbacks = callbacks
      ? {
          ...callbacks,
          extraMenuItems: (song: MusicSongRecord) => [
            ...fixExtra,
            ...transcribeExtra,
            ...(callbacks.extraMenuItems?.(song) ?? []),
          ],
        }
      : undefined;
    const menuItems = menuSong
      ? buildSongMenuItems(menuSong, dispatchHostAction, onRequestRename, mergedCallbacks)
      : [];
    const menuQueued = menuQueueId ? queue.items.find((q) => q.id === menuQueueId) ?? null : null;
    const queueMenuItems: ActionMenuItem[] = menuQueued
      ? [
          {
            id: "startNow",
            label: t("music.queue.startNow"),
            disabled: isRunning,
            testID: `music-queue-start-${menuQueued.id}`,
            onPress: () => {
              void dispatchHostAction({
                actionId: "music.queue.startNow",
                staticParams: { libraryId: menuQueued.id },
                guardKey: `music.queue.${menuQueued.id}.startNow`,
              });
            },
          },
          {
            id: "remove",
            label: t("music.queue.remove"),
            destructive: true,
            separatorBefore: true,
            testID: `music-queue-remove-${menuQueued.id}`,
            onPress: () => {
              void dispatchHostAction({
                actionId: "music.queue.remove",
                staticParams: { libraryId: menuQueued.id },
                guardKey: `music.queue.${menuQueued.id}.remove`,
                confirmationRequired: {
                  title: t("music.queue.removeTitle"),
                  titleKey: "music.queue.removeTitle",
                  message: t("music.queue.removeMessage"),
                  messageKey: "music.queue.removeMessage",
                  confirmLabel: t("music.queue.remove"),
                  cancelLabel: t("music.action.cancelLabel"),
                },
              });
            },
          },
        ]
      : [];

    const queueStatus =
      queue.items.length === 0
        ? t("music.queue.empty")
        : queue.held
          ? t("music.queue.held")
          : waitingForImage
            ? t("music.queue.waitingImage", { count: queue.items.length })
          : queue.hostWait
            ? t("music.queue.waitingChat", { count: queue.items.length })
            : t("music.queue.waitingCool", { count: queue.items.length });

    return (
      <View style={styles.list} testID="music-songs-list">
        {queue.items.length > 0 ? (
          <View
            style={[styles.card, { backgroundColor: c.surface, borderColor: c.border }]}
            testID="music-queue-section"
          >
            <Text style={[styles.title, { color: c.textPrimary }]}>{t("music.queue.title")}</Text>
            <Text style={[styles.meta, { color: c.textSecondary }]}>{queueStatus}</Text>
            {queue.note ? (
              <Text style={[styles.meta, { color: c.danger }]} testID="music-queue-note">
                {queue.note}
              </Text>
            ) : null}
            <View style={styles.actions}>
              <ActionButton
                label={queue.held ? t("music.queue.resume") : t("music.queue.hold")}
                bg={c.surfaceMuted}
                fg={c.textPrimary}
                disabledBg={c.disabledSurface}
                disabledFg={c.disabledText}
                disabledBorder={c.disabledBorder}
                borderColor={c.border}
                testID="music-queue-hold-toggle"
                onPress={() => {
                  void dispatchHostAction({
                    actionId: "music.queue.hold",
                    staticParams: { hold: !queue.held },
                    guardKey: "music.queue.hold",
                  });
                }}
              />
            </View>
            {queue.items.map((q, idx) => {
              const suffix = q.isFix
                ? ` · ${q.newEnding ? t("music.queue.itemNewEnding") : t("music.queue.itemFix")}`
                : "";
              return (
                <View
                  key={`queue-${q.id}`}
                  style={styles.songRowActions}
                  testID={`music-queue-item-${q.id}`}
                >
                  <Text style={[styles.meta, { color: c.textPrimary, flex: 1 }]}>
                    {t("music.queue.itemLabel", { index: idx + 1, duration: formatDuration(q.seconds) })}
                    {suffix}
                  </Text>
                  <ActionMenuButton
                    accessibilityLabel={t("music.queue.menuLabel", { id: q.id })}
                    testID={`music-queue-menu-${q.id}`}
                    colors={{
                      surfaceMuted: c.surfaceMuted,
                      border: c.border,
                      textPrimary: c.textPrimary,
                    }}
                    onPress={() => setMenuQueueId(q.id)}
                  />
                </View>
              );
            })}
          </View>
        ) : null}
        {unfinishedSongs.map((u) => (
          <View
            key={`unfinished-${u.id}`}
            style={[styles.card, { backgroundColor: c.surface, borderColor: c.border }]}
            testID={`music-unfinished-${u.id}`}
          >
            <Text style={[styles.title, { color: c.textPrimary }]}>
              {t("music.songs.unfinishedTitle")} · {u.id}
            </Text>
            <Text style={[styles.meta, { color: c.textSecondary }]}>{u.progressText}</Text>
            <View style={styles.actions}>
              <ActionButton
                label={t("music.songs.continue")}
                bg={c.accent}
                fg={c.textOnAccent}
                disabledBg={c.disabledSurface}
                disabledFg={c.disabledText}
                disabledBorder={c.disabledBorder}
                disabled={isRunning}
                testID={`music-unfinished-continue-${u.id}`}
                onPress={() => {
                  void dispatchHostAction({
                    actionId: "music.unfinished.resume",
                    staticParams: { libraryId: u.id },
                    guardKey: `music.unfinished.${u.id}.resume`,
                  });
                }}
              />
              <ActionButton
                label={t("music.action.deleteSong")}
                bg={c.surface}
                fg={c.danger}
                disabledBg={c.disabledSurface}
                disabledFg={c.disabledText}
                disabledBorder={c.disabledBorder}
                borderColor={c.danger}
                testID={`music-unfinished-delete-${u.id}`}
                onPress={() => {
                  void dispatchHostAction({
                    actionId: "music.unfinished.delete",
                    staticParams: { libraryId: u.id },
                    guardKey: `music.unfinished.${u.id}.delete`,
                    confirmationRequired: {
                      title: t("music.songs.deleteUnfinishedTitle"),
                      titleKey: "music.songs.deleteUnfinishedTitle",
                      message: t("music.songs.deleteUnfinishedMessage"),
                      messageKey: "music.songs.deleteUnfinishedMessage",
                      confirmLabel: t("music.action.deleteSong"),
                      cancelLabel: t("music.action.cancelLabel"),
                    },
                  });
                }}
              />
            </View>
          </View>
        ))}
        {songs.map((song) => {
          const isPlayingThis = playback.songId === song.id && playback.playing;
          return (
            <View
              key={song.id}
              style={[styles.card, { backgroundColor: c.surface, borderColor: c.border }]}
              testID={`music-song-${song.id}`}
            >
              <Text style={[styles.title, { color: c.textPrimary }]}>{song.title}</Text>
              <Text style={[styles.meta, { color: c.textSecondary }]}>{formatMusicSongMeta(song)}</Text>
              {song.faultCount > 0 ? (
                <Text style={[styles.meta, { color: c.warning }]}>
                  {t("music.songs.faults", { count: song.faultCount })}
                </Text>
              ) : null}
              <View style={styles.songRowActions}>
                <Pressable
                  onPress={() => {
                    void dispatchHostAction(
                      isPlayingThis
                        ? {
                            actionId: "music.song.pause",
                            guardKey: `music.song.${song.id}.pause`,
                          }
                        : {
                            actionId: "music.song.play",
                            staticParams: { songId: song.id },
                            guardKey: `music.song.${song.id}.play`,
                          },
                    );
                  }}
                  accessibilityRole="button"
                  testID={`music-song-play-${song.id}`}
                  style={[
                    styles.songPlayBtn,
                    { backgroundColor: c.accent, borderColor: c.accent },
                  ]}
                >
                  <Text style={[styles.btnText, { color: c.textOnAccent }]}>
                    {isPlayingThis ? t("music.action.pause") : t("music.action.play")}
                  </Text>
                </Pressable>
                <ActionMenuButton
                  accessibilityLabel={t("music.songs.menuLabel", { title: song.title })}
                  testID={`music-song-menu-${song.id}`}
                  colors={{
                    surfaceMuted: c.surfaceMuted,
                    border: c.border,
                    textPrimary: c.textPrimary,
                  }}
                  onPress={() => {
                    void useMusicAddonStore.getState().loadFixInfo(song);
                    setMenuSongId(song.id);
                  }}
                />
              </View>
            </View>
          );
        })}
        <ActionMenuModal
          visible={menuSong !== null}
          title={menuSong ? t("music.songs.menuTitle", { title: menuSong.title }) : ""}
          items={menuItems}
          onClose={() => setMenuSongId(null)}
          closeLabel={t("music.songs.close")}
          testID="music-song-action-menu"
          onTouch={() => {
            void useMusicAddonStore.getState().noteScreenTouch();
          }}
          colors={{
            surface: c.surface,
            surfaceMuted: c.surfaceMuted,
            border: c.border,
            textPrimary: c.textPrimary,
            textSecondary: c.textSecondary,
            disabledText: c.disabledText,
            danger: c.danger,
            overlay: "rgba(0,0,0,0.45)",
          }}
        />
        <ActionMenuModal
          visible={menuQueued !== null}
          title={menuQueued ? menuQueued.id : ""}
          items={queueMenuItems}
          onClose={() => setMenuQueueId(null)}
          closeLabel={t("music.songs.close")}
          testID="music-queue-action-menu"
          onTouch={() => {
            void useMusicAddonStore.getState().noteScreenTouch();
          }}
          colors={{
            surface: c.surface,
            surfaceMuted: c.surfaceMuted,
            border: c.border,
            textPrimary: c.textPrimary,
            textSecondary: c.textSecondary,
            disabledText: c.disabledText,
            danger: c.danger,
            overlay: "rgba(0,0,0,0.45)",
          }}
        />
      </View>
    );
  };
  return MusicSongsView;
}

const styles = StyleSheet.create({
  list: { gap: 10 },
  card: {
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    gap: 6,
  },
  title: { fontSize: 15, fontWeight: "600" },
  meta: { fontSize: 13 },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 4 },
  songRowActions: { flexDirection: "row", alignItems: "center", gap: 8, marginTop: 4 },
  songPlayBtn: {
    minHeight: ACTION_MENU_MIN_TARGET,
    minWidth: ACTION_MENU_MIN_TARGET,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 14,
    justifyContent: "center",
    alignItems: "center",
  },
  btn: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  btnText: { fontSize: 13, fontWeight: "600" },
});
