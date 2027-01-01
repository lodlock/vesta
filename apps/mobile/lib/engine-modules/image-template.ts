// H7: Declarative PTE 1.1.0 layout for the Images page, settings persistence, and
// safe module layout override (if a module ships a valid layout JSON, use it instead
// of the built-in one without needing a new APK).

import { validateUiDefinition } from "@postcog/core";
import type { PostCogUiDefinition } from "@postcog/schemas";
import { t, type StringId } from "../strings";

export const IMAGES_ACTION_PREFIX = "images";
export const IMAGES_SCREEN_MAIN = "images.main";
export const IMAGES_SETTINGS_CONFIG_KEY = "images_settings";
export const IMAGES_GALLERY_CONFIG_KEY = "images_gallery";

export const IMAGE_SIZES = [512, 768, 1024] as const;
export type ImageSize = (typeof IMAGE_SIZES)[number];

export interface ImageSettings {
  prompt: string;
  size: ImageSize;
  /** Kept as entered while typing (e.g. "" or "120"); validated on Create. */
  steps: number | string;
  seed: string;
}

export const DEFAULT_IMAGE_SETTINGS: ImageSettings = {
  prompt: "",
  size: 512,
  steps: 8,
  seed: "",
};

export interface ImageGalleryItem {
  id: string;
  uri: string;
  moduleId: string;
  moduleVersion: string;
  width: number;
  height: number;
  steps: number;
  seed: number;
  prompt: string;
  createdAt: number;
  durationMs: number;
}

export function parseImageSettings(raw: unknown): ImageSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_IMAGE_SETTINGS };
  }
  const obj = raw as Partial<ImageSettings>;
  const size = IMAGE_SIZES.includes(obj.size as ImageSize) ? (obj.size as ImageSize) : DEFAULT_IMAGE_SETTINGS.size;
  let steps: number | string = DEFAULT_IMAGE_SETTINGS.steps;
  if (typeof obj.steps === "string") {
    steps = /^\d*$/.test(obj.steps.trim()) ? obj.steps.trim() : DEFAULT_IMAGE_SETTINGS.steps;
  } else if (typeof obj.steps === "number" && Number.isFinite(obj.steps) && obj.steps >= 1 && obj.steps <= 100) {
    steps = Math.round(obj.steps);
  }
  const seed = typeof obj.seed === "string" && /^\d*$/.test(obj.seed.trim()) ? obj.seed.trim() : "";
  const prompt = typeof obj.prompt === "string" ? obj.prompt : "";
  return { prompt, size, steps, seed };
}

export function validateImageCreateSettings(
  settings: ImageSettings,
): { ok: true; steps: number; seed: number; size: ImageSize; prompt: string } | { ok: false; reason: "steps_invalid" } {
  const rawSteps = typeof settings.steps === "number" ? String(settings.steps) : settings.steps.trim();
  if (!/^\d+$/.test(rawSteps)) return { ok: false, reason: "steps_invalid" };
  const steps = Number.parseInt(rawSteps, 10);
  if (!Number.isFinite(steps) || steps < 1 || steps > 100) return { ok: false, reason: "steps_invalid" };
  const rawSeed = settings.seed.trim();
  const seed = rawSeed.length > 0 && /^\d+$/.test(rawSeed)
    ? Number.parseInt(rawSeed, 10)
    : Math.floor(Math.random() * 1_000_000_000);
  return { ok: true, steps, seed, size: settings.size, prompt: settings.prompt };
}

export function translateImageKey(
  key: string,
  fallback: string,
  params?: Record<string, string | number>,
): string {
  if (key.startsWith("images.") || key.startsWith("modules.")) {
    try {
      const value = t(key as StringId, params);
      if (typeof value === "string") return value;
    } catch {
      return fallback;
    }
  }
  return fallback;
}

export const IMAGES_UI_TEMPLATE: PostCogUiDefinition = {
  schemaVersion: "1.1.0",
  id: "lodnarb.images.builtin",
  kind: "module",
  moduleId: "lodnarb.images.builtin",
  title: t("images.title"),
  titleKey: "images.title",
  description: t("images.subtitle"),
  descriptionKey: "images.subtitle",
  version: "0.1.0",
  defaults: {
    defaultScreenId: IMAGES_SCREEN_MAIN,
    presentationMode: "standard",
    stateDefaults: {
      prompt: DEFAULT_IMAGE_SETTINGS.prompt,
      size: String(DEFAULT_IMAGE_SETTINGS.size),
      steps: DEFAULT_IMAGE_SETTINGS.steps,
      seed: DEFAULT_IMAGE_SETTINGS.seed,
      statusText: "",
      progressText: "",
      running: false,
    },
  },
  customizationPolicy: {
    allowThemeOverride: false,
    allowDensityOverride: false,
    allowModeSwitch: false,
    allowSectionReordering: false,
  },
  inputs: {
    prompt: {
      type: "string",
      required: false,
      labelKey: "images.field.prompt",
      label: t("images.field.prompt"),
    },
    size: {
      type: "option",
      required: true,
      default: String(DEFAULT_IMAGE_SETTINGS.size),
      options: IMAGE_SIZES.map((s) => ({
        value: String(s),
        label: `${s} × ${s}`,
      })),
    },
    steps: {
      type: "integer",
      required: true,
      min: 1,
      max: 100,
      default: DEFAULT_IMAGE_SETTINGS.steps,
      labelKey: "images.field.steps",
      label: t("images.field.steps"),
    },
    seed: {
      type: "string",
      required: false,
      labelKey: "images.field.seed",
      label: t("images.field.seed"),
    },
  },
  shell: {
    id: "images.shell",
    title: t("images.title"),
    titleKey: "images.title",
    subtitle: t("images.subtitle"),
    subtitleKey: "images.subtitle",
    navigationStyle: "none",
  },
  screens: [
    {
      id: IMAGES_SCREEN_MAIN,
      route: "/images",
      title: t("images.title"),
      titleKey: "images.title",
      children: [
        {
          id: "images.statusText",
          type: "text",
          visibility: { kind: "truthy", stateKey: "statusText" },
          styleRefs: { tone: "secondary" },
          props: { textBinding: "statusText" },
        },
        {
          id: "images.promptField",
          type: "multiline-input",
          field: { stateKey: "prompt" },
          props: {
            label: t("images.field.prompt"),
            labelKey: "images.field.prompt",
            placeholder: t("images.field.promptPlaceholder"),
            placeholderKey: "images.field.promptPlaceholder",
            rows: 3,
          },
        },
        {
          id: "images.sizeField",
          type: "select",
          field: { stateKey: "size" },
          props: {
            label: t("images.field.size"),
            labelKey: "images.field.size",
          },
        },
        {
          id: "images.stepsField",
          type: "numeric-input",
          field: { stateKey: "steps" },
          props: {
            label: t("images.field.steps"),
            labelKey: "images.field.steps",
          },
        },
        {
          id: "images.seedField",
          type: "text-input",
          field: { stateKey: "seed" },
          props: {
            label: t("images.field.seed"),
            labelKey: "images.field.seed",
          },
        },
        {
          id: "images.actions",
          type: "hstack",
          styleRefs: { gap: "sm", wrap: true },
          children: [
            {
              id: "images.createBtn",
              type: "button",
              enabledWhen: { kind: "falsy", stateKey: "running" },
              props: {
                label: t("images.action.create"),
                labelKey: "images.action.create",
                variant: "primary",
              },
              action: { actionId: "images.create", validateScreenBeforeDispatch: false },
            },
            {
              id: "images.cancelBtn",
              type: "button",
              visibility: { kind: "truthy", stateKey: "running" },
              props: {
                label: t("images.action.cancel"),
                labelKey: "images.action.cancel",
                variant: "danger",
              },
              action: { actionId: "images.cancel" },
            },
            {
              id: "images.resetBtn",
              type: "button",
              props: {
                label: t("images.restoreDefaults"),
                labelKey: "images.restoreDefaults",
                variant: "secondary",
              },
              action: { actionId: "images.reset" },
            },
          ],
        },
        {
          id: "images.progressText",
          type: "text",
          visibility: { kind: "truthy", stateKey: "progressText" },
          styleRefs: { tone: "secondary" },
          props: { textBinding: "progressText" },
        },
        {
          id: "images.resultView",
          type: "images:result",
        },
        {
          id: "images.galleryView",
          type: "images:gallery",
        },
      ],
    },
  ],
};

export interface ResolvedImageLayout {
  readonly source: "module" | "builtin";
  readonly definition: PostCogUiDefinition;
  readonly warning?: string;
}

/**
 * If a module provides a layout file JSON and it passes `@postcog/core` validation,
 * use it instead of the built-in template. Otherwise fall back cleanly to built-in.
 */
export function resolveImageUiDefinition(moduleLayoutJson?: string | null): ResolvedImageLayout {
  if (!moduleLayoutJson || moduleLayoutJson.trim().length === 0) {
    return { source: "builtin", definition: IMAGES_UI_TEMPLATE };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(moduleLayoutJson);
  } catch (err) {
    return {
      source: "builtin",
      definition: IMAGES_UI_TEMPLATE,
      warning: `Module layout JSON invalid: ${String(err)}`,
    };
  }
  const checked = validateUiDefinition(parsed);
  if (!checked.valid || !checked.value) {
    return {
      source: "builtin",
      definition: IMAGES_UI_TEMPLATE,
      warning: "Module layout failed schema validation.",
    };
  }
  return { source: "module", definition: checked.value };
}
