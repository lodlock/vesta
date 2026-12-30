// Declarative PTE 1.1.0 template for the official Music add-on.
// Every user-facing string comes from lib/strings/index.ts (English only, by ID).
// Action prefix: "music". Progress is shown as text; audio playback uses the registered
// host component "music:player"; model management and song list use "music:models" and "music:songs".

import type { PostCogUiDefinition } from "@postcog/schemas";
import { t, type StringId } from "../strings";
import {
  DEFAULT_MUSIC_SETTINGS,
  MUSIC_BACKBONE_IDS,
  MUSIC_DEVICES,
  MUSIC_FAULT_MODES,
  MUSIC_FORMATS,
  MUSIC_HEAT_MODES,
  MUSIC_LIMITS,
  MUSIC_NPU_SESSIONS,
  MUSIC_POWER_MODES,
  MUSIC_SCORES,
} from "./types";

export const MUSIC_ACTION_PREFIX = "music";
export const MUSIC_SCREEN_COMPOSE = "music.compose";
export const MUSIC_SCREEN_MODELS = "music.models";
export const MUSIC_SCREEN_SONGS = "music.songs";

const LABEL_MAP: Readonly<Record<string, StringId>> = {
  "music.model.yue2-3b-q5_k_m": "music.field.model",
};

const POWER_LABEL_KEYS: Readonly<Record<(typeof MUSIC_POWER_MODES)[number], StringId>> = {
  sustained_high_performance: "music.field.power.sustained",
  burst: "music.field.power.burst",
  balanced: "music.field.power.balanced",
};

const MODEL_LABELS: Readonly<Record<(typeof MUSIC_BACKBONE_IDS)[number], string>> = {
  "yue2-3b-q5_k_m": "YuE2-3B Q5_K_M (recommended)",
  "yue2-3b-q6_k": "YuE2-3B Q6_K",
  "yue2-3b-q8_0": "YuE2-3B Q8_0 (largest)",
};

export function musicTemplateText(id: StringId): string {
  return t(id);
}

/**
 * Host translation helper passed to PteRenderer's `localization.translate`.
 * Resolves any `music.*` key from LODNARB's English string table.
 */
export function translateMusicKey(
  key: string,
  fallback: string,
  params?: Record<string, string | number>,
): string {
  if (key.startsWith("music.")) {
    const id = LABEL_MAP[key] ?? (key as StringId);
    try {
      const value = t(id, params);
      if (typeof value === "string") return value;
    } catch {
      return fallback;
    }
  }
  return fallback;
}

export const MUSIC_UI_TEMPLATE: PostCogUiDefinition = {
  schemaVersion: "1.1.0",
  id: "lodnarb.addon.music",
  kind: "module",
  moduleId: "lodnarb.addon.music",
  title: t("music.title"),
  titleKey: "music.title",
  description: t("music.subtitle"),
  descriptionKey: "music.subtitle",
  version: "0.1.0",
  defaults: {
    defaultScreenId: MUSIC_SCREEN_COMPOSE,
    presentationMode: "standard",
    stateDefaults: {
      model: DEFAULT_MUSIC_SETTINGS.model,
      style: "",
      lyrics: "",
      score: DEFAULT_MUSIC_SETTINGS.score,
      abc: "",
      seconds: DEFAULT_MUSIC_SETTINGS.seconds,
      seed: "",
      steps: DEFAULT_MUSIC_SETTINGS.steps,
      guidance: "",
      format: DEFAULT_MUSIC_SETTINGS.format,
      device: DEFAULT_MUSIC_SETTINGS.device,
      power: DEFAULT_MUSIC_SETTINGS.power,
      npuSessions: DEFAULT_MUSIC_SETTINGS.npuSessions,
      cpuThreads: DEFAULT_MUSIC_SETTINGS.cpuThreads,
      heat: DEFAULT_MUSIC_SETTINGS.heat,
      endWithScore: DEFAULT_MUSIC_SETTINGS.endWithScore,
      faults: DEFAULT_MUSIC_SETTINGS.faults,
      keepSongTexts: DEFAULT_MUSIC_SETTINGS.keepSongTexts,
    },
  },
  customizationPolicy: {
    allowThemeOverride: false,
    allowDensityOverride: false,
    allowModeSwitch: false,
    allowSectionReordering: false,
  },
  inputs: {
    model: {
      type: "option",
      required: true,
      default: DEFAULT_MUSIC_SETTINGS.model,
      options: MUSIC_BACKBONE_IDS.map((id) => ({ value: id, label: MODEL_LABELS[id] })),
    },
    style: {
      type: "string",
      required: true,
      minLength: 1,
      labelKey: "music.field.style",
      label: t("music.field.style"),
    },
    lyrics: {
      type: "string",
      required: true,
      minLength: 1,
      labelKey: "music.field.lyrics",
      label: t("music.field.lyrics"),
    },
    score: {
      type: "option",
      required: true,
      default: DEFAULT_MUSIC_SETTINGS.score,
      options: MUSIC_SCORES.map((v) => ({
        value: v,
        label: t(`music.field.score.${v}` as StringId),
        labelKey: `music.field.score.${v}`,
      })),
    },
    abc: {
      type: "string",
      required: false,
      labelKey: "music.field.abc",
      label: t("music.field.abc"),
    },
    seconds: {
      type: "number",
      required: true,
      default: DEFAULT_MUSIC_SETTINGS.seconds,
      min: MUSIC_LIMITS.seconds.min,
      max: MUSIC_LIMITS.seconds.max,
      labelKey: "music.field.seconds",
      label: t("music.field.seconds"),
    },
    seed: {
      type: "integer",
      required: false,
      min: MUSIC_LIMITS.seed.min,
      max: MUSIC_LIMITS.seed.max,
      labelKey: "music.field.seed",
      label: t("music.field.seed"),
    },
    steps: {
      type: "integer",
      required: true,
      default: DEFAULT_MUSIC_SETTINGS.steps,
      min: MUSIC_LIMITS.steps.min,
      max: MUSIC_LIMITS.steps.max,
      labelKey: "music.field.steps",
      label: t("music.field.steps"),
    },
    guidance: {
      type: "number",
      required: false,
      min: MUSIC_LIMITS.guidance.min,
      max: MUSIC_LIMITS.guidance.max,
      labelKey: "music.field.guidance",
      label: t("music.field.guidance"),
    },
    format: {
      type: "option",
      required: true,
      default: DEFAULT_MUSIC_SETTINGS.format,
      options: MUSIC_FORMATS.map((v) => ({
        value: v,
        label: t(`music.field.format.${v}` as StringId),
        labelKey: `music.field.format.${v}`,
      })),
    },
    device: {
      type: "option",
      required: true,
      default: DEFAULT_MUSIC_SETTINGS.device,
      options: MUSIC_DEVICES.map((v) => ({
        value: v,
        label: t(`music.field.device.${v}` as StringId),
        labelKey: `music.field.device.${v}`,
      })),
    },
    power: {
      type: "option",
      required: true,
      default: DEFAULT_MUSIC_SETTINGS.power,
      options: MUSIC_POWER_MODES.map((v) => ({
        value: v,
        label: t(POWER_LABEL_KEYS[v]),
        labelKey: POWER_LABEL_KEYS[v],
      })),
    },
    npuSessions: {
      type: "option",
      required: true,
      default: DEFAULT_MUSIC_SETTINGS.npuSessions,
      options: MUSIC_NPU_SESSIONS.map((v) => ({
        value: v,
        label: t(`music.field.npuSessions.${v}` as StringId),
        labelKey: `music.field.npuSessions.${v}`,
      })),
    },
    cpuThreads: {
      type: "integer",
      required: true,
      default: DEFAULT_MUSIC_SETTINGS.cpuThreads,
      min: MUSIC_LIMITS.cpuThreads.min,
      max: MUSIC_LIMITS.cpuThreads.max,
      labelKey: "music.field.cpuThreads",
      label: t("music.field.cpuThreads"),
    },
    heat: {
      type: "option",
      required: true,
      default: DEFAULT_MUSIC_SETTINGS.heat,
      options: MUSIC_HEAT_MODES.map((v) => ({
        value: v,
        label: t(`music.field.heat.${v}` as StringId),
        labelKey: `music.field.heat.${v}`,
      })),
    },
    endWithScore: {
      type: "boolean",
      required: false,
      default: DEFAULT_MUSIC_SETTINGS.endWithScore,
      labelKey: "music.field.endWithScore",
      label: t("music.field.endWithScore"),
    },
    keepSongTexts: {
      type: "boolean",
      required: false,
      default: DEFAULT_MUSIC_SETTINGS.keepSongTexts,
      labelKey: "music.field.keepSongTexts",
      label: t("music.field.keepSongTexts"),
    },
    faults: {
      type: "option",
      required: true,
      default: DEFAULT_MUSIC_SETTINGS.faults,
      options: MUSIC_FAULT_MODES.map((v) => ({
        value: v,
        label: t(`music.field.faults.${v}` as StringId),
        labelKey: `music.field.faults.${v}`,
      })),
    },
  },
  shell: {
    id: "music.shell",
    title: t("music.title"),
    titleKey: "music.title",
    subtitle: t("music.subtitle"),
    subtitleKey: "music.subtitle",
    navigationStyle: "tabs",
  },
  navigation: {
    tabs: [
      { id: "tab.compose", label: t("music.tab.compose"), labelKey: "music.tab.compose", screenId: MUSIC_SCREEN_COMPOSE },
      { id: "tab.models", label: t("music.tab.models"), labelKey: "music.tab.models", screenId: MUSIC_SCREEN_MODELS },
      { id: "tab.songs", label: t("music.tab.songs"), labelKey: "music.tab.songs", screenId: MUSIC_SCREEN_SONGS },
    ],
  },
  screens: [
    {
      id: MUSIC_SCREEN_COMPOSE,
      route: "/compose",
      title: t("music.tab.compose"),
      titleKey: "music.tab.compose",
      children: [
        {
          id: "music.compose.fakeBanner",
          type: "text",
          visibility: { kind: "truthy", stateKey: "isFakeEngine" },
          styleRefs: { tone: "warning" },
          props: {
            text: t("music.fakeNotice"),
            textKey: "music.fakeNotice",
          },
        },
        {
          id: "music.compose.statusCard",
          type: "card",
          styleRefs: { gap: "sm", padding: "md", surface: "surface" },
          children: [
            {
              id: "music.compose.statusIndicator",
              type: "status-indicator",
              props: {
                label: t("music.compose.statusTitle"),
                labelKey: "music.compose.statusTitle",
                textBinding: "statusText",
                statusToneBinding: "statusTone",
              },
            },
            {
              id: "music.compose.progressText",
              type: "text",
              visibility: { kind: "truthy", stateKey: "progressText" },
              styleRefs: { tone: "secondary" },
              props: {
                textBinding: "progressText",
              },
            },
            {
              id: "music.compose.actions",
              type: "hstack",
              styleRefs: { gap: "sm", wrap: true },
              children: [
                {
                  id: "music.compose.generateBtn",
                  type: "button",
                  enabledWhen: {
                    kind: "and",
                    conditions: [
                      { kind: "falsy", stateKey: "isRunning" },
                      { kind: "truthy", stateKey: "engineAvailable" },
                    ],
                  },
                  props: {
                    label: t("music.action.generate"),
                    labelKey: "music.action.generate",
                    variant: "primary",
                  },
                  action: {
                    actionId: "music.generate",
                    validateScreenBeforeDispatch: false,
                  },
                },
                {
                  id: "music.compose.cancelBtn",
                  type: "button",
                  enabledWhen: { kind: "truthy", stateKey: "isRunning" },
                  props: {
                    label: t("music.action.cancel"),
                    labelKey: "music.action.cancel",
                    variant: "danger",
                  },
                  action: {
                    actionId: "music.cancel",
                  },
                },
                {
                  id: "music.compose.openModelsBtn",
                  type: "button",
                  visibility: { kind: "truthy", stateKey: "modelsMissing" },
                  props: {
                    label: t("music.action.openModels"),
                    labelKey: "music.action.openModels",
                    variant: "secondary",
                  },
                  action: {
                    actionId: "music.models.open",
                  },
                },
              ],
            },
          ],
        },
        {
          id: "music.compose.promptSection",
          type: "section",
          styleRefs: { gap: "sm" },
          props: {
            label: t("music.compose.promptTitle"),
            labelKey: "music.compose.promptTitle",
          },
          children: [
            {
              id: "music.field.model",
              type: "select",
              field: { stateKey: "model" },
              props: {
                label: t("music.field.model"),
                labelKey: "music.field.model",
                helperText: t("music.field.modelHelper"),
                helperTextKey: "music.field.modelHelper",
              },
            },
            {
              id: "music.field.style",
              type: "multiline-input",
              field: { stateKey: "style" },
              props: {
                label: t("music.field.style"),
                labelKey: "music.field.style",
                placeholder: t("music.field.stylePlaceholder"),
                placeholderKey: "music.field.stylePlaceholder",
                rows: 3,
              },
            },
            {
              id: "music.field.lyrics",
              type: "multiline-input",
              field: { stateKey: "lyrics" },
              props: {
                label: t("music.field.lyrics"),
                labelKey: "music.field.lyrics",
                placeholder: t("music.field.lyricsPlaceholder"),
                placeholderKey: "music.field.lyricsPlaceholder",
                rows: 5,
              },
            },
            {
              id: "music.field.score",
              type: "select",
              field: { stateKey: "score" },
              props: {
                label: t("music.field.score"),
                labelKey: "music.field.score",
              },
            },
            {
              id: "music.field.abc",
              type: "multiline-input",
              visibility: { kind: "notEquals", stateKey: "score", value: "off" },
              field: { stateKey: "abc" },
              props: {
                label: t("music.field.abc"),
                labelKey: "music.field.abc",
                placeholder: t("music.field.abcPlaceholder"),
                placeholderKey: "music.field.abcPlaceholder",
                helperText: t("music.field.abcHelper"),
                helperTextKey: "music.field.abcHelper",
                rows: 4,
              },
            },
            {
              id: "music.compose.lengthSeedRow",
              type: "hstack",
              styleRefs: { gap: "sm" },
              responsive: {
                columns: { compact: 1, regular: 2, expanded: 2 },
              },
              children: [
                {
                  id: "music.field.seconds",
                  type: "numeric-input",
                  field: { stateKey: "seconds" },
                  props: {
                    label: t("music.field.seconds"),
                    labelKey: "music.field.seconds",
                    helperText: t("music.field.secondsHelper"),
                    helperTextKey: "music.field.secondsHelper",
                  },
                },
                {
                  id: "music.field.seed",
                  type: "numeric-input",
                  field: { stateKey: "seed" },
                  props: {
                    label: t("music.field.seed"),
                    labelKey: "music.field.seed",
                    helperText: t("music.field.seedHelper"),
                    helperTextKey: "music.field.seedHelper",
                  },
                },
              ],
            },
          ],
        },
        {
          id: "music.compose.optionsPanel",
          type: "collapsible-panel",
          customization: { collapsible: true, defaultCollapsed: true },
          props: {
            label: t("music.compose.optionsTitle"),
            labelKey: "music.compose.optionsTitle",
          },
          children: [
            {
              id: "music.field.steps",
              type: "numeric-input",
              field: { stateKey: "steps" },
              props: {
                label: t("music.field.steps"),
                labelKey: "music.field.steps",
                helperText: t("music.field.stepsHelper"),
                helperTextKey: "music.field.stepsHelper",
              },
            },
            {
              id: "music.field.guidance",
              type: "numeric-input",
              field: { stateKey: "guidance" },
              props: {
                label: t("music.field.guidance"),
                labelKey: "music.field.guidance",
                helperText: t("music.field.guidanceHelper"),
                helperTextKey: "music.field.guidanceHelper",
              },
            },
            {
              id: "music.field.format",
              type: "select",
              field: { stateKey: "format" },
              props: {
                label: t("music.field.format"),
                labelKey: "music.field.format",
              },
            },
            {
              id: "music.field.device",
              type: "select",
              field: { stateKey: "device" },
              props: {
                label: t("music.field.device"),
                labelKey: "music.field.device",
                helperText: t("music.field.deviceHelper"),
                helperTextKey: "music.field.deviceHelper",
              },
            },
            {
              id: "music.field.power",
              type: "select",
              field: { stateKey: "power" },
              props: {
                label: t("music.field.power"),
                labelKey: "music.field.power",
              },
            },
            {
              id: "music.field.npuSessions",
              type: "select",
              field: { stateKey: "npuSessions" },
              props: {
                label: t("music.field.npuSessions"),
                labelKey: "music.field.npuSessions",
              },
            },
            {
              id: "music.field.cpuThreads",
              type: "numeric-input",
              field: { stateKey: "cpuThreads" },
              props: {
                label: t("music.field.cpuThreads"),
                labelKey: "music.field.cpuThreads",
                helperText: t("music.field.cpuThreadsHelper"),
                helperTextKey: "music.field.cpuThreadsHelper",
              },
            },
            {
              id: "music.field.heat",
              type: "select",
              field: { stateKey: "heat" },
              props: {
                label: t("music.field.heat"),
                labelKey: "music.field.heat",
              },
            },
            {
              id: "music.field.endWithScore",
              type: "toggle",
              field: { stateKey: "endWithScore" },
              props: {
                label: t("music.field.endWithScore"),
                labelKey: "music.field.endWithScore",
              },
            },
            {
              id: "music.field.faults",
              type: "select",
              visibility: { kind: "truthy", stateKey: "endWithScore" },
              field: { stateKey: "faults" },
              props: {
                label: t("music.field.faults"),
                labelKey: "music.field.faults",
              },
            },
            {
              id: "music.field.keepSongTexts",
              type: "toggle",
              field: { stateKey: "keepSongTexts" },
              props: {
                label: t("music.field.keepSongTexts"),
                labelKey: "music.field.keepSongTexts",
                helperText: t("music.field.keepSongTextsHelper"),
                helperTextKey: "music.field.keepSongTextsHelper",
              },
            },
            {
              id: "music.compose.deleteTextsBtn",
              type: "button",
              enabledWhen: { kind: "falsy", stateKey: "isRunning" },
              props: {
                label: t("music.action.deleteSavedTexts"),
                labelKey: "music.action.deleteSavedTexts",
                variant: "secondary",
              },
              action: {
                actionId: "music.texts.deleteAll",
                confirmationRequired: {
                  title: t("music.action.deleteSavedTextsTitle"),
                  titleKey: "music.action.deleteSavedTextsTitle",
                  message: t("music.action.deleteSavedTextsMessage"),
                  messageKey: "music.action.deleteSavedTextsMessage",
                  confirmLabel: t("music.action.deleteSavedTexts"),
                  confirmLabelKey: "music.action.deleteSavedTexts",
                  cancelLabel: t("music.action.cancelLabel"),
                  cancelLabelKey: "music.action.cancelLabel",
                },
              },
            },
            {
              id: "music.compose.restoreBtn",
              type: "button",
              props: {
                label: t("music.action.restoreDefaults"),
                labelKey: "music.action.restoreDefaults",
                variant: "secondary",
              },
              action: {
                actionId: "music.settings.restore",
                confirmationRequired: {
                  title: t("music.action.restoreDefaultsTitle"),
                  titleKey: "music.action.restoreDefaultsTitle",
                  message: t("music.action.restoreDefaultsMessage"),
                  messageKey: "music.action.restoreDefaultsMessage",
                  confirmLabel: t("music.action.restoreDefaults"),
                  confirmLabelKey: "music.action.restoreDefaults",
                  cancelLabel: t("music.action.cancelLabel"),
                  cancelLabelKey: "music.action.cancelLabel",
                },
              },
            },
          ],
        },
      ],
    },
    {
      id: MUSIC_SCREEN_MODELS,
      route: "/models",
      title: t("music.tab.models"),
      titleKey: "music.tab.models",
      children: [
        {
          id: "music.models.freeSpace",
          type: "text",
          styleRefs: { tone: "secondary" },
          props: {
            textBinding: "freeSpaceText",
          },
        },
        {
          id: "music.models.neededNote",
          type: "text",
          styleRefs: { tone: "secondary" },
          props: {
            text: t("music.models.neededNote"),
            textKey: "music.models.neededNote",
          },
        },
        {
          id: "music.models.statusText",
          type: "text",
          visibility: { kind: "truthy", stateKey: "modelsStatusText" },
          styleRefs: { tone: "default" },
          props: {
            textBinding: "modelsStatusText",
          },
        },
        {
          id: "music.models.importBtn",
          type: "button",
          props: {
            label: t("music.action.importModel"),
            labelKey: "music.action.importModel",
            variant: "secondary",
          },
          action: {
            actionId: "music.models.import",
          },
        },
        {
          id: "music.models.list",
          type: "music:models",
        },
        {
          id: "music.models.license",
          type: "text",
          styleRefs: { tone: "muted" },
          props: {
            text: t("music.models.license"),
            textKey: "music.models.license",
          },
        },
      ],
    },
    {
      id: MUSIC_SCREEN_SONGS,
      route: "/songs",
      title: t("music.tab.songs"),
      titleKey: "music.tab.songs",
      children: [
        {
          id: "music.songs.statusText",
          type: "text",
          visibility: { kind: "truthy", stateKey: "songsStatusText" },
          styleRefs: { tone: "default" },
          props: {
            textBinding: "songsStatusText",
          },
        },
        {
          id: "music.songs.player",
          type: "music:player",
        },
        {
          id: "music.songs.list",
          type: "music:songs",
        },
      ],
    },
  ],
};
