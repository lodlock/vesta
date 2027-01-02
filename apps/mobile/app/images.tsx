// H7/H8: Images page rendered through PTE (HostedPage).
// Uses the installed module's layout JSON when valid; otherwise uses the built-in layout.
// When no image module is installed, leads the user to Modules.

import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Alert, Image, Modal, ScrollView, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { useRouter } from "expo-router";
import { createDefaultComponentRegistry } from "@postcog/components-react-native";
import type { ActionHandler, AppStateMap, ConfirmationRequest } from "@postcog/core";
import { HostedPage } from "../components/music/HostedPage";
import { resolveThemeAppearance, useAddonThemeStore } from "../lib/pte-theme/store";
import {
  IMAGES_ACTION_PREFIX,
  IMAGES_SCREEN_MAIN,
  resolveImageUiDefinition,
  translateImageKey,
  type ImageGalleryItem,
  type ImageSize,
} from "../lib/engine-modules/image-template";
import { selectActiveImageModule } from "../lib/engine-modules/registry";
import { useModuleHostStore } from "../lib/engine-modules/store";
import { t } from "../lib/strings";
import { colors, radii, spacing, typography } from "../lib/theme";

const ACTION_PREFIXES = [IMAGES_ACTION_PREFIX];
const LOCALIZATION = { locale: "en", fallbackLocale: "en", translate: translateImageKey };

function confirmWithAlert(request: ConfirmationRequest): Promise<boolean> {
  return new Promise((resolve) => {
    Alert.alert(
      request.title,
      request.message,
      [
        { text: request.cancelLabel ?? t("modules.cancel"), style: "cancel", onPress: () => resolve(false) },
        { text: request.confirmLabel ?? t("images.action.delete"), style: "destructive", onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });
}

export default function ImagesScreen() {
  const router = useRouter();
  const load = useModuleHostStore((s) => s.load);
  const registry = useModuleHostStore((s) => s.registry);
  const layoutJson = useModuleHostStore((s) => s.activeModuleLayoutJson);
  const settings = useModuleHostStore((s) => s.imageSettings);
  const gallery = useModuleHostStore((s) => s.gallery);
  const lastImage = useModuleHostStore((s) => s.lastImage);
  const running = useModuleHostStore((s) => s.imageRunning);
  const progress = useModuleHostStore((s) => s.imageProgress);
  const statusText = useModuleHostStore((s) => s.imageStatusText);
  const warningText = useModuleHostStore((s) => s.imageWarningText);
  const lastError = useModuleHostStore((s) => s.lastError);
  const galleryReadFailed = useModuleHostStore((s) => s.galleryReadFailed);
  const gallerySavePending = useModuleHostStore((s) => s.gallerySavePending);
  const retrySaveGallery = useModuleHostStore((s) => s.retrySaveGallery);
  const updateImageSettings = useModuleHostStore((s) => s.updateImageSettings);
  const resetImageSettings = useModuleHostStore((s) => s.resetImageSettings);
  const applySettingsFromGallery = useModuleHostStore((s) => s.applySettingsFromGallery);
  const createImage = useModuleHostStore((s) => s.createImage);
  const cancelImage = useModuleHostStore((s) => s.cancelImage);
  const saveGalleryItem = useModuleHostStore((s) => s.saveGalleryItem);
  const shareGalleryItem = useModuleHostStore((s) => s.shareGalleryItem);
  const deleteGalleryItem = useModuleHostStore((s) => s.deleteGalleryItem);

  const activeTheme = useAddonThemeStore((s) => s.activeTheme);
  const themeLoaded = useAddonThemeStore((s) => s.loaded);
  const hydrateTheme = useAddonThemeStore((s) => s.hydrate);
  useEffect(() => {
    if (!themeLoaded) {
      void hydrateTheme();
    }
  }, [themeLoaded, hydrateTheme]);
  const [selected, setSelected] = useState<ImageGalleryItem | null>(null);

  useEffect(() => {
    void load();
  }, [load]);

  const activeModule = selectActiveImageModule(registry);
  const resolved = useMemo(() => resolveImageUiDefinition(layoutJson), [layoutJson]);

  const handleDelete = useCallback(
    (item: ImageGalleryItem) => {
      Alert.alert(t("images.gallery.deleteTitle"), t("images.gallery.deleteBody"), [
        { text: t("modules.cancel"), style: "cancel" },
        {
          text: t("images.action.delete"),
          style: "destructive",
          onPress: () => {
            void deleteGalleryItem(item.id);
            if (selected?.id === item.id) setSelected(null);
          },
        },
      ]);
    },
    [deleteGalleryItem, selected],
  );

  const handleSave = useCallback(
    async (item: ImageGalleryItem) => {
      const ok = await saveGalleryItem(item);
      Alert.alert(
        t("images.title"),
        ok ? t("images.gallery.saved") : t("images.gallery.saveFailed", { reason: "" }),
      );
    },
    [saveGalleryItem],
  );

  const handleShare = useCallback(async (item: ImageGalleryItem) => {
    await shareGalleryItem(item);
  }, [shareGalleryItem]);

  const componentRegistry = useMemo(() => {
    const reg = createDefaultComponentRegistry();
    reg.register("images:result", () =>
      lastImage ? (
        <View style={styles.card}>
          <TouchableOpacity onPress={() => setSelected(lastImage)}>
            <Image source={{ uri: lastImage.uri }} style={styles.previewImg} resizeMode="contain" />
          </TouchableOpacity>
          <Text style={styles.body}>
            {lastImage.width} × {lastImage.height} · seed {lastImage.seed}
          </Text>
          <View style={styles.row}>
            <TouchableOpacity style={styles.secondaryBtn} onPress={() => void handleSave(lastImage)}>
              <Text style={styles.secondaryBtnText}>{t("images.action.save")}</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.secondaryBtn} onPress={() => applySettingsFromGallery(lastImage)}>
              <Text style={styles.secondaryBtnText}>{t("images.action.useAgain")}</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.secondaryBtn} onPress={() => void handleShare(lastImage)}>
              <Text style={styles.secondaryBtnText}>{t("images.action.share")}</Text>
            </TouchableOpacity>
          </View>
        </View>
      ) : null,
    );
    reg.register("images:gallery", () => (
      <View style={styles.card}>
        <Text style={styles.sectionTitle}>{t("images.gallery.title")}</Text>
        {gallery.length === 0 ? (
          <Text style={styles.muted}>{t("images.gallery.empty")}</Text>
        ) : (
          gallery.map((item) => (
            <View key={item.id} style={styles.galleryRow}>
              <TouchableOpacity onPress={() => setSelected(item)}>
                <Image source={{ uri: item.uri }} style={styles.thumbImg} resizeMode="cover" />
              </TouchableOpacity>
              <Text style={styles.body}>
                {item.width} × {item.height} · {item.moduleId} {item.moduleVersion}
              </Text>
              <View style={styles.row}>
                <TouchableOpacity style={styles.secondaryBtn} onPress={() => void handleSave(item)}>
                  <Text style={styles.secondaryBtnText}>{t("images.action.save")}</Text>
                </TouchableOpacity>
                <TouchableOpacity style={styles.secondaryBtn} onPress={() => applySettingsFromGallery(item)}>
                  <Text style={styles.secondaryBtnText}>{t("images.action.useAgain")}</Text>
                </TouchableOpacity>
                <TouchableOpacity style={styles.dangerBtn} onPress={() => handleDelete(item)}>
                  <Text style={styles.dangerBtnText}>{t("images.action.delete")}</Text>
                </TouchableOpacity>
              </View>
            </View>
          ))
        )}
      </View>
    ));
    return reg;
  }, [applySettingsFromGallery, gallery, handleDelete, handleSave, handleShare, lastImage]);

  const handlers = useMemo<Record<string, ActionHandler>>(
    () => ({
      "images.create": async () => { await createImage(); },
      "images.cancel": async () => { await cancelImage(); },
      "images.reset": async () => { resetImageSettings(); },
    }),
    [cancelImage, createImage, resetImageSettings],
  );

  if (!activeModule) {
    return (
      <View style={styles.emptyWrap}>
        <Text style={styles.title}>{t("images.noModule.title")}</Text>
        <Text style={styles.muted}>{t("images.noModule.body")}</Text>
        <TouchableOpacity
          style={styles.primaryBtn}
          onPress={() => router.navigate("/modules")}
          testID="images-open-modules-btn"
        >
          <Text style={styles.primaryBtnText}>{t("images.noModule.openModules")}</Text>
        </TouchableOpacity>
      </View>
    );
  }

  const controlledState: AppStateMap = {
    prompt: settings.prompt,
    size: String(settings.size),
    steps: settings.steps,
    seed: settings.seed,
  };

  const hostState: AppStateMap = {
    running,
    statusText: [
      t("images.status.ready", { id: activeModule.id, version: activeModule.version }),
      resolved.warning ? t("images.status.layoutFallback") : "",
      warningText ?? "",
      lastError ?? "",
      statusText,
    ]
      .filter(Boolean)
      .join("\n"),
    progressText: progress
      ? t("images.progress.phase", { phase: progress.phase, step: progress.step, total: progress.totalSteps })
      : running
        ? t("images.progress.starting")
        : "",
  };

  return (
    <View style={styles.screen}>
      <ScrollView contentContainerStyle={styles.content}>
        <HostedPage
          definition={resolved.definition}
          hostId="lodnarb"
          profileId="default"
          appearance={resolveThemeAppearance(activeTheme, "light")}
          theme={activeTheme}
          actionPrefixes={ACTION_PREFIXES}
          handlers={handlers}
          controlledState={controlledState}
          onControlledStateChange={(key, value) => {
            if (key === "prompt" && typeof value === "string") {
              updateImageSettings({ prompt: value });
            } else if (key === "size") {
              const rawSize = Number(value);
              const size: ImageSize = rawSize === 768 || rawSize === 1024 ? rawSize : 512;
              updateImageSettings({ size });
            } else if (key === "steps") {
              if (typeof value === "string" || typeof value === "number") {
                updateImageSettings({ steps: value });
              }
            } else if (key === "seed" && typeof value === "string") {
              updateImageSettings({ seed: value });
            }
          }}
          hostState={hostState}
          activeScreenId={IMAGES_SCREEN_MAIN}
          componentRegistry={componentRegistry}
          localization={LOCALIZATION}
          scrollMode="host"
          confirm={confirmWithAlert}
          onProblem={() => undefined}
        />
        {gallerySavePending && !galleryReadFailed ? (
          <View style={styles.row}>
            <TouchableOpacity style={styles.secondaryBtn} onPress={() => void retrySaveGallery()}>
              <Text style={styles.secondaryBtnText}>{t("images.gallery.retrySave")}</Text>
            </TouchableOpacity>
          </View>
        ) : null}
      </ScrollView>

      <Modal visible={selected !== null} transparent animationType="fade" onRequestClose={() => setSelected(null)}>
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            {selected ? (
              <>
                <Image source={{ uri: selected.uri }} style={styles.fullImg} resizeMode="contain" />
                <Text style={styles.title}>{selected.width} × {selected.height}</Text>
                <Text style={styles.muted}>{selected.moduleId} {selected.moduleVersion} · seed {selected.seed}</Text>
                <View style={styles.row}>
                  <TouchableOpacity style={styles.secondaryBtn} onPress={() => void handleSave(selected)}>
                    <Text style={styles.secondaryBtnText}>{t("images.action.save")}</Text>
                  </TouchableOpacity>
                  <TouchableOpacity style={styles.secondaryBtn} onPress={() => applySettingsFromGallery(selected)}>
                    <Text style={styles.secondaryBtnText}>{t("images.action.useAgain")}</Text>
                  </TouchableOpacity>
                  <TouchableOpacity style={styles.secondaryBtn} onPress={() => void handleShare(selected)}>
                    <Text style={styles.secondaryBtnText}>{t("images.action.share")}</Text>
                  </TouchableOpacity>
                  <TouchableOpacity style={styles.dangerBtn} onPress={() => handleDelete(selected)}>
                    <Text style={styles.dangerBtnText}>{t("images.action.delete")}</Text>
                  </TouchableOpacity>
                  <TouchableOpacity style={styles.primaryBtn} onPress={() => setSelected(null)}>
                    <Text style={styles.primaryBtnText}>{t("images.action.close")}</Text>
                  </TouchableOpacity>
                </View>
              </>
            ) : null}
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: spacing.lg },
  emptyWrap: {
    flex: 1,
    backgroundColor: colors.bg,
    padding: spacing.xl,
    justifyContent: "center",
    alignItems: "center",
    gap: spacing.md,
  },
  card: {
    backgroundColor: colors.surface,
    borderRadius: radii.md,
    padding: spacing.md,
    gap: spacing.xs,
    borderWidth: 1,
    borderColor: colors.border,
  },
  galleryRow: { paddingTop: spacing.xs, gap: 4 },
  previewImg: { width: "100%", height: 220, borderRadius: radii.sm, backgroundColor: colors.bg },
  thumbImg: { width: 88, height: 88, borderRadius: radii.sm, backgroundColor: colors.bg },
  fullImg: { width: "100%", height: 340, borderRadius: radii.sm, backgroundColor: colors.bg },
  title: { ...typography.body, color: colors.textPrimary, fontWeight: "600" },
  sectionTitle: { ...typography.bodySmall, color: colors.textPrimary, fontWeight: "600" },
  body: { ...typography.bodySmall, color: colors.textPrimary },
  muted: { ...typography.caption, color: colors.textSecondary, textAlign: "center" },
  row: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm, marginTop: spacing.xs },
  primaryBtn: {
    backgroundColor: colors.accent,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radii.sm,
  },
  primaryBtnText: { ...typography.bodySmall, color: colors.textPrimary, fontWeight: "600" },
  secondaryBtn: {
    backgroundColor: colors.surfaceMuted,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radii.sm,
    borderWidth: 1,
    borderColor: colors.border,
  },
  secondaryBtnText: { ...typography.bodySmall, color: colors.textPrimary },
  dangerBtn: {
    backgroundColor: colors.surfaceMuted,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radii.sm,
    borderWidth: 1,
    borderColor: colors.error,
  },
  dangerBtnText: { ...typography.bodySmall, color: colors.error },
  modalBackdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.75)",
    justifyContent: "center",
    padding: spacing.lg,
  },
  modalCard: {
    backgroundColor: colors.surface,
    borderRadius: radii.md,
    padding: spacing.lg,
    gap: spacing.md,
  },
});
