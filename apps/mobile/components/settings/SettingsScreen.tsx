import { useState, useEffect, useCallback, useRef } from "react";
import { askRisk } from "../../lib/compute/risk";
import { limit } from "../../lib/limits";
import { saveOrRevert } from "../../lib/ui/save-or-revert";
import {
  AppState,
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  Alert,
  ScrollView,
  Switch,
  TextInput,
} from "react-native";
import * as DocumentPicker from "expo-document-picker";
import { useRouter } from "expo-router";
import { useChatStore } from "../../lib/store/chat-store";
import {
  importKnowledgeFile,
  removeKnowledgeFile,
  listKnowledgeFiles,
  KnowledgeTooLargeError,
} from "../../lib/orchestrator/knowledge-manager";
import { ComputeDefault } from "../ComputeModes";
import { BackgroundMemories } from "./BackgroundMemories";
import { AddOnThemeCard } from "./AddOnThemeCard";
import { CloudBackupSetting } from "./CloudBackupSetting";
import { ShakeReportSettings } from "./ShakeReportSettings";
import { isRouterAvailable } from "../../lib/native/router-spike";
import {
  ROUTER_BACKENDS,
  DEFAULT_ROUTER_BACKEND,
} from "../../lib/router/registry";
import {
  getPreferredRouterBackend,
  setPreferredRouterBackend,
} from "../../lib/router/preference";
import type { RouterBackendId } from "../../lib/router/types";
import { getConfig, setConfig } from "../../lib/storage/database";
import type { KnowledgeFile } from "../../lib/storage/database";
import {
  DEFAULT_RESULT_DISMISS_SECONDS,
  RESULT_DISMISS_CHOICES,
  loadResultDismissSeconds,
  saveResultDismissSeconds,
  type ResultDismissSeconds,
  DEFAULT_LONG_ANSWER_DISMISS_SECONDS,
  LONG_ANSWER_DISMISS_CHOICES,
  loadLongAnswerDismissSeconds,
  saveLongAnswerDismissSeconds,
  type LongAnswerDismissSeconds,
} from "../../lib/assist/result-dismiss";
import {
  ASSIST_OUTPUT_LIMIT_CHOICES,
  ASSIST_OUTPUT_LIMIT_KEY,
  DEFAULT_ASSIST_OUTPUT_TOKENS,
  advisoryAssistLimit,
  estimatedDecodeSeconds,
  MAX_OUTPUT_TOKENS,
  MIN_OUTPUT_TOKENS,
  parseAssistOutputLimit,
  parseCustomOutputLimit,
} from "../../lib/llm/output-limit";
import {
  DEFAULT_MOVE_TO_CHAT_SECONDS,
  loadMoveToChatSeconds,
  MOVE_TO_CHAT_CHOICES,
  saveMoveToChatSeconds,
} from "../../lib/assist/long-answer";
import { getLastRun } from "../../lib/llm/run-record";
import { useModelStore } from "../../lib/store/model-store";
import { GenieXComputeSelector } from "../GenieXComputeSelector";
import { StartScreenCard } from "./StartScreenCard";
import { FollowChoice } from "../FollowChoice";
import { LiveSwitch } from "../LiveSwitch";
import { MusicAddonSwitch } from "../music/MusicAddonSwitch";
import { getActiveModel } from "../../lib/models/model-registry";
import type { InstalledModel } from "../../lib/models/types";
import {
  getPerfSettings,
  setPerfSettings,
  changedPerfKeys,
  perfReloadRequired,
  DEFAULT_PERF,
  type PerfSettings,
  type PerfBackend,
} from "../../lib/llm/perf-config";
import { loadedBackendId } from "../../lib/llm/llm-engine";
import {
  METADATA_VISIBILITY_CHOICES,
  metadataVisibilityLabel,
} from "../../lib/llm/generation-metadata";
import {
  getDownloadRetrySettings,
  setDownloadRetrySettings,
  DEFAULT_DOWNLOAD_RETRY,
  RETRY_LIMIT_CHOICES,
  type DownloadRetrySettings,
  type RetryLimit,
} from "../../lib/models/download-retry";
import {
  isDefaultAssistant,
  openAssistantSettings,
  type AssistantSettingsOutcome,
} from "../../lib/native/assist";
import {
  ASSISTANT_SETUP_STEPS,
  assistantButtonLabel,
  assistantRequestNote,
  assistantReturnNote,
  assistantStatusText,
} from "../../lib/assist/role-flow";
import { colors, spacing, radii, typography } from "../../lib/theme";
import {
  LOCK_CAPABILITIES,
  LOCK_CAPABILITY_SPECS,
  LOCK_OVERRIDES_KEY,
  allowedPolicies,
  parseLockOverrides,
  resolveLockPolicy,
  withLockOverride,
  type LockCapabilityId,
  type LockOverrides,
  type LockPolicy,
} from "../../lib/lockscreen/policy";
import type { Language } from "../../lib/orchestrator/types";
import { PLATFORM } from "../../lib/brand";
import { getBuildProvenance } from "../../lib/build/provenance";
import { displayVersion } from "../../lib/build/version-name";
import { t } from "../../lib/strings";
import {
  openChatStopsSpeech,
  powerButtonSilences,
  saveOpenChatStopsSpeech,
  savePowerButtonSilences,
} from "../../lib/assist/speech-policy";

/** "Unlimited" reads better than the value that encodes it. */
function retryLimitLabel(limit: RetryLimit): string {
  return limit === "unlimited" ? "Unlimited" : String(limit);
}

/**
 * What Save is about to do, said before it does it.
 *
 * The three answers are genuinely different outcomes, and the one that used to
 * be invisible is the middle one: these settings are llama.cpp's, so with a
 * QAIRT or GenieX session loaded a change is saved and nothing reloads.
 */
function perfSaveHint(
  dirty: boolean,
  willReload: boolean,
  loaded: PerfBackend | null,
): string {
  if (!dirty) return "Changes apply when you save them.";
  if (willReload) return "Saving reloads the model once to apply these.";
  if (!loaded) {
    return "No model is loaded. Saving stores these for the next model you load — it will not load one now.";
  }
  return "These apply to models running on the CPU (llama.cpp). The model loaded now does not use them, so nothing will reload.";
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export default function SettingsScreen() {
  const router = useRouter();
  const language = useChatStore((s) => s.language);
  const modelLoaded = useChatStore((s) => s.modelLoaded);
  const modelLoading = useChatStore((s) => s.modelLoading);
  const modelPath = useChatStore((s) => s.modelPath);
  const setLanguage = useChatStore((s) => s.setLanguage);
  const metadataVisibility = useChatStore((s) => s.metadataVisibility);
  const setMetadataVisibility = useChatStore((s) => s.setMetadataVisibility);

  const [knowledgeFiles, setKnowledgeFiles] = useState<KnowledgeFile[]>([]);
  const [confirmActions, setConfirmActions] = useState(true);

  useEffect(() => {
    getConfig("confirm_destructive_actions")
      .then((v) => setConfirmActions(v !== "false"))
      .catch(() => {});
  }, []);

  // Which routing backend the user picked. Read once on mount and written on tap:
  // the control is the only writer, so there is no draft/saved split to keep —
  // unlike the perf settings, changing this costs nothing and reloads nothing.
  const [routerBackend, setRouterBackend] = useState<RouterBackendId>(DEFAULT_ROUTER_BACKEND);

  useEffect(() => {
    // `unknown` — a stored id this build no longer carries — deliberately leaves
    // the control showing the default WITHOUT writing it back, so the row does not
    // claim the user picked Needle and the stored choice survives a downgrade.
    getPreferredRouterBackend()
      .then((preference) => {
        if (preference.kind !== "unknown") setRouterBackend(preference.id);
      })
      .catch(() => {});
  }, []);

  const chooseRouterBackend = (id: RouterBackendId) => {
    void saveOrRevert({
      previous: routerBackend,
      next: id,
      apply: setRouterBackend,
      persist: setPreferredRouterBackend,
    });
  };

  const toggleConfirmActions = (value: boolean) => {
    void saveOrRevert({
      previous: confirmActions,
      next: value,
      apply: setConfirmActions,
      persist: (v) => setConfig("confirm_destructive_actions", v ? "true" : "false"),
    });
  };

  const reloadActive = useModelStore((s) => s.reloadActive);
  const installedModels = useModelStore((s) => s.installed);
  const [restoredPrimary, setRestoredPrimary] = useState<InstalledModel | null>(null);
  const [primaryReadError, setPrimaryReadError] = useState<string | null>(null);
  const primaryModel = installedModels?.length
    ? installedModels.find((m) => m.isActive)
    : restoredPrimary;
  useEffect(() => {
    // Cold-starting Settings need not have visited Models or populated its store.
    if (installedModels?.length) return;
    let alive = true;
    getActiveModel().then((model) => {
      if (alive) { setRestoredPrimary(model); setPrimaryReadError(null); }
    }).catch((e) => { if (alive) setPrimaryReadError(`Could not read selected model: ${String(e)}`); });
    return () => { alive = false; };
  }, [installedModels]);
  // Two copies on purpose. `savedPerf` is what the config table holds;
  // `draftPerf` is what the controls show. They diverge until Save, so moving
  // the thread count from 4 to 7 costs one write and at most one model load —
  // the controls used to persist and reload on every single tap, which is three
  // full reloads for one decision.
  const [savedPerf, setSavedPerf] = useState<PerfSettings>(DEFAULT_PERF);
  const [draftPerf, setDraftPerf] = useState<PerfSettings>(DEFAULT_PERF);
  const [perfBusy, setPerfBusy] = useState(false);

  useEffect(() => {
    getPerfSettings()
      .then((s) => {
        setSavedPerf(s);
        setDraftPerf(s);
      })
      .catch(() => {});
  }, []);

  // Download recovery. No reload and no busy flag: the store re-reads this at
  // the moment it decides whether to retry, so a change reaches a download that
  // is backing off right now.
  const [retry, setRetry] = useState<DownloadRetrySettings>(
    DEFAULT_DOWNLOAD_RETRY,
  );
  const [showRetryAdvanced, setShowRetryAdvanced] = useState(false);

  useEffect(() => {
    getDownloadRetrySettings().then(setRetry).catch(() => {});
  }, []);

  const updateRetry = (next: DownloadRetrySettings) => {
    void saveOrRevert({
      previous: retry,
      next,
      apply: setRetry,
      persist: setDownloadRetrySettings,
    });
  };

  const perfChanged = changedPerfKeys(savedPerf, draftPerf);
  const perfDirty = perfChanged.length > 0;
  // The ENGINE's answer, not the registry's `is_active` row. "A model is
  // selected" and "a session is loaded" are different facts, and confusing them
  // is what used to make a CPU-threads tap load a model on a device the user
  // had deliberately left empty.
  const perfLoadedBackend = loadedBackendId();
  const perfWillReload = perfReloadRequired(perfChanged, perfLoadedBackend);

  // Unsaved edits are DISCARDED when this screen goes away — nothing is written
  // and nothing is reloaded. Draft state lives in the component and dies with
  // it, which is the honest behaviour for a form whose only commit is a button,
  // so the dirty banner and Discard below exist to make sure that is never a
  // surprise rather than to prevent it.
  const discardPerf = () => setDraftPerf(savedPerf);

  // Persist every changed setting in one write, then reload ONLY if the session
  // that is loaded right now actually reads one of them.
  const savePerf = async () => {
    if (!perfDirty) return;
    const next = draftPerf;
    const prev = savedPerf;
    const changed = perfChanged;
    setPerfBusy(true);

    // PerfSettings is a single JSON value in `config`, so the whole set lands
    // or none of it does — three changed keys can never be half-saved.
    try {
      await setPerfSettings(next);
    } catch (e) {
      setPerfBusy(false);
      Alert.alert(
        "Performance",
        `Could not save settings: ${e instanceof Error ? e.message : String(e)}`,
      );
      return;
    }
    setSavedPerf(next);

    try {
      // Re-asked after the write rather than reused from render: the save is
      // async, and the session can have gone away underneath it.
      if (perfReloadRequired(changed, loadedBackendId())) {
        await reloadActive();
      }
    } catch (e) {
      // The settings STAY saved. They are what the user asked for, they are
      // already on screen, and the selection still points at the model, so the
      // next launch or the next visit to the chat loads it with them. Nothing
      // is re-loaded here either: a reload that failed leaves the runtime
      // empty, and quietly filling it again is the one thing a user who is
      // looking at an error does not want.
      //
      // The case that argues the other way is a setting the backend refuses
      // outright — a KV-quant combination it will not take — which would fail
      // identically on every later load. So the way back is offered, not taken.
      const msg = e instanceof Error ? e.message : String(e);
      Alert.alert(
        "Performance",
        `Settings saved, but the model could not be reloaded: ${msg}`,
        [
          { text: "Keep", style: "cancel" },
          {
            text: "Revert settings",
            onPress: () => {
              void saveOrRevert({
                previous: savedPerf,
                next: prev,
                apply: (p) => { setSavedPerf(p); setDraftPerf(p); },
                persist: setPerfSettings,
              });
            },
          },
        ],
      );
    } finally {
      setPerfBusy(false);
    }
  };

  const refreshKnowledgeFiles = useCallback(async () => {
    try {
      const files = await listKnowledgeFiles();
      setKnowledgeFiles(files);
    } catch (err) {
      console.warn("Failed to load knowledge files:", err);
    }
  }, []);

  useEffect(() => {
    refreshKnowledgeFiles();
  }, [refreshKnowledgeFiles]);

  const handleAddKnowledgeFile = async () => {
    try {
      const result = await DocumentPicker.getDocumentAsync({
        type: "text/*",
        copyToCacheDirectory: false,
      });

      if (result.canceled || !result.assets?.[0]) return;
      const asset = result.assets[0];
      const name = asset.name ?? "unknown.md";

      if (!name.endsWith(".md") && !name.endsWith(".txt")) {
        if (!(await askRisk(t("knowledge.type.title"), t("knowledge.type", { file: name })))) return;
      }

      try {
        await importKnowledgeFile(asset.uri, name);
      } catch (err) {
        if (!(err instanceof KnowledgeTooLargeError)) throw err;
        const size = Math.round(err.bytes / 1024);
        if (!(await askRisk(t("knowledge.big.title"), t("knowledge.big", { size, used: limit("knowledgeChars").toLocaleString("en-US") })))) return;
        await importKnowledgeFile(asset.uri, name, true);
      }
      await refreshKnowledgeFiles();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      Alert.alert("Error", `Failed to import file: ${msg}`);
    }
  };

  const handleRemoveKnowledgeFile = (file: KnowledgeFile) => {
    Alert.alert(
      "Remove file",
      `Remove "${file.filename}" from LODNARB's context?`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Remove",
          style: "destructive",
          onPress: async () => {
            try {
              await removeKnowledgeFile(file.id);
              await refreshKnowledgeFiles();
            } catch (err) {
              const reason = err instanceof Error ? err.message : String(err);
              Alert.alert(t("settings.saveFailed.title"), t("settings.removeFailed.body", { reason }));
            }
          },
        },
      ],
    );
  };

  const toggleLanguage = () => {
    const next: Language = language === "it" ? "en" : "it";
    void saveOrRevert({
      previous: language,
      next,
      apply: () => {},
      persist: setLanguage,
    });
  };

  const shortPath = modelPath
    ? modelPath.split("/").pop() || modelPath
    : "None";

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content}>
      <StartScreenCard />

      {/* Model section */}
      <Text style={styles.sectionTitle}>Model</Text>
      <View style={styles.card}>
        <View style={styles.statusRow}>
          <Text style={styles.label}>Status</Text>
          <View style={[styles.statusBadge, modelLoaded ? styles.statusLoaded : styles.statusNotLoaded]}>
            <View style={[styles.statusDot, modelLoaded ? styles.dotLoaded : styles.dotNotLoaded]} />
            <Text style={[styles.statusText, modelLoaded ? styles.statusLoadedText : styles.statusNotLoadedText]}>
              {modelLoaded ? "Loaded" : modelLoading ? "Loading…" : "Not loaded"}
            </Text>
          </View>
        </View>

        {modelLoaded && (
          <View style={styles.fileRow}>
            <Text style={styles.label}>File</Text>
            <Text style={styles.fileValue} numberOfLines={1}>
              {shortPath}
            </Text>
          </View>
        )}

        <View style={styles.btnRow}>
          <TouchableOpacity
            style={[styles.btn, styles.btnPrimary]}
            onPress={() => router.navigate("/models")}
            activeOpacity={0.7}
          >
            <Text style={styles.btnPrimaryText}>
              {modelLoaded ? "Manage Models" : "Get a Model"}
            </Text>
          </TouchableOpacity>
        </View>
        {primaryModel && (
          <>
            <Text style={[styles.fileValue, styles.primaryModelName]}>{primaryModel.displayName}</Text>
            <GenieXComputeSelector model={primaryModel} />
          </>
        )}
        {primaryReadError && <Text style={styles.toggleHint}>{primaryReadError}</Text>}
      </View>

      <Text style={styles.sectionTitle}>Fallback profile</Text>
      <View style={styles.card}>
        <Text style={styles.knowledgeDesc}>Choose an advisory profile for installed models in each compute lane. Automatic fallback is not enabled.</Text>
        <TouchableOpacity style={[styles.btn, styles.btnPrimary]} onPress={() => router.navigate("/fallback-profile")} activeOpacity={0.7}>
          <Text style={styles.btnPrimaryText}>Configure Fallback Profile</Text>
        </TouchableOpacity>
      </View>

      <Text style={styles.sectionTitle}>Frontier providers (advanced)</Text>
      <View style={styles.card}>
        <Text style={styles.knowledgeDesc}>View the provider catalog, override defaults, and add custom providers. Automatic routing to these providers is not enabled.</Text>
        <TouchableOpacity style={[styles.btn, styles.btnPrimary]} onPress={() => router.navigate("/frontier-providers")} activeOpacity={0.7}>
          <Text style={styles.btnPrimaryText}>Configure Frontier Providers</Text>
        </TouchableOpacity>
      </View>

      {/* Language section */}
      <Text style={styles.sectionTitle}>Language</Text>
      <View style={styles.card}>
        <TouchableOpacity style={styles.langBtn} onPress={toggleLanguage} activeOpacity={0.7}>
          <View>
            <Text style={styles.langText}>
              {language === "it" ? "Italiano" : "English"}
            </Text>
            <Text style={styles.langHint}>Tap to switch</Text>
          </View>
          <View style={styles.langArrow}>
            <Text style={styles.langArrowText}>⇄</Text>
          </View>
        </TouchableOpacity>
      </View>

      {/* Privacy & Safety section */}
      <Text style={styles.sectionTitle}>Privacy & Safety</Text>
      <View style={styles.card}>
        <View style={styles.toggleRow}>
          <View style={styles.toggleInfo}>
            <Text style={styles.toggleTitle}>Confirm actions</Text>
            <Text style={styles.toggleHint}>
              Ask before LODNARB sets alarms, creates events or reminders, or
              opens a call or text.
            </Text>
          </View>
          <Switch
            value={confirmActions}
            onValueChange={toggleConfirmActions}
            trackColor={{ false: colors.disabled, true: colors.accent }}
          />
        </View>
        <CloudBackupSetting />
      </View>

      {/* Memory section — the user's own data, not debug output, so it sits
          with Privacy & Safety and Documents rather than under Diagnostics. */}
      <Text style={styles.sectionTitle}>Memory</Text>
      <View style={styles.card}>
        <Text style={styles.knowledgeDesc}>
          Review what LODNARB remembers about you. Correct anything it
          misunderstood, delete anything you&apos;d rather it forgot.
        </Text>
        <TouchableOpacity
          style={[styles.btn, styles.btnPrimary, styles.knowledgeAddBtn]}
          onPress={() => router.navigate("/memories")}
          activeOpacity={0.7}
        >
          <Text style={styles.btnPrimaryText}>Review Memories</Text>
        </TouchableOpacity>
        <BackgroundMemories />
      </View>

      {/* Documents section */}
      <Text style={styles.sectionTitle}>Documents</Text>
      <View style={styles.card}>
        <Text style={styles.knowledgeDesc}>
          Import PDFs, Word, or text files and ask LODNARB about their contents —
          indexed and searched on-device (RAG), fully offline.
        </Text>
        <TouchableOpacity
          style={[styles.btn, styles.btnPrimary, styles.knowledgeAddBtn]}
          onPress={() => router.navigate("/documents")}
          activeOpacity={0.7}
        >
          <Text style={styles.btnPrimaryText}>Manage Documents</Text>
        </TouchableOpacity>
      </View>

      {/* Knowledge Files section */}
      <Text style={styles.sectionTitle}>Knowledge Files</Text>
      <View style={styles.card}>
        <Text style={styles.knowledgeDesc}>
          Upload .md files with personal context — preferences, routines, notes. LODNARB uses them to know you better, fully offline.
        </Text>

        {knowledgeFiles.map((file) => (
          <View key={file.id} style={styles.knowledgeFileRow}>
            <View style={styles.knowledgeFileInfo}>
              <Text style={styles.knowledgeFileName} numberOfLines={1}>
                {file.filename}
              </Text>
              <Text style={styles.knowledgeFileSize}>
                {formatFileSize(file.fileSize)}
              </Text>
            </View>
            <TouchableOpacity
              onPress={() => handleRemoveKnowledgeFile(file)}
              style={styles.knowledgeRemoveBtn}
              activeOpacity={0.7}
            >
              <Text style={styles.knowledgeRemoveText}>Remove</Text>
            </TouchableOpacity>
          </View>
        ))}

        <TouchableOpacity
          style={[styles.btn, styles.btnPrimary, styles.knowledgeAddBtn]}
          onPress={handleAddKnowledgeFile}
          activeOpacity={0.7}
        >
          <Text style={styles.btnPrimaryText}>Add File</Text>
        </TouchableOpacity>
      </View>

      <Text style={styles.sectionTitle}>{t("sampling.title")}</Text>
      <View style={styles.card}>
        <Text style={styles.knowledgeDesc}>{t("sampling.settingsHint")}</Text>
        <TouchableOpacity
          style={[styles.btn, styles.btnPrimary, styles.knowledgeAddBtn]}
          onPress={() => router.navigate("/sampling")}
          activeOpacity={0.8}
          accessibilityRole="button"
          testID="open-sampling"
        >
          <Text style={styles.btnPrimaryText}>{t("sampling.openAll")}</Text>
        </TouchableOpacity>
      </View>

      <Text style={styles.sectionTitle}>{t("prompts.title")}</Text>
      <View style={styles.card}>
        <Text style={styles.knowledgeDesc}>{t("prompts.settingsHint")}</Text>
        <TouchableOpacity
          style={[styles.btn, styles.btnPrimary, styles.knowledgeAddBtn]}
          onPress={() => router.navigate("/prompt")}
          activeOpacity={0.8}
          accessibilityRole="button"
          testID="open-prompts"
        >
          <Text style={styles.btnPrimaryText}>{t("prompts.openAll")}</Text>
        </TouchableOpacity>
      </View>

      <Text style={styles.sectionTitle}>{t("follow.title")}</Text>
      <View style={styles.card}><FollowChoice /></View>

      <Text style={styles.sectionTitle}>{t("limits.title")}</Text>
      <View style={styles.card}>
        <Text style={styles.knowledgeDesc}>{t("limits.settingsHint")}</Text>
        <TouchableOpacity
          style={[styles.btn, styles.btnPrimary, styles.knowledgeAddBtn]}
          onPress={() => router.navigate("/limits")}
          activeOpacity={0.8}
          accessibilityRole="button"
          testID="open-limits"
        >
          <Text style={styles.btnPrimaryText}>{t("limits.open")}</Text>
        </TouchableOpacity>
      </View>

      <Text style={styles.sectionTitle}>{t("compute.default.title")}</Text>
      <View style={styles.card}>
        <ComputeDefault />
      </View>

      {/* Performance section. The controls edit a DRAFT; nothing is written
          and nothing is reloaded until Save. */}
      <Text style={styles.sectionTitle}>Performance</Text>
      <View style={styles.card}>
        <View style={styles.toggleRow}>
          <View style={styles.toggleInfo}>
            <Text style={styles.toggleTitle}>CPU threads</Text>
            <Text style={styles.toggleHint}>
              More threads can speed up generation on multi-core phones.
            </Text>
          </View>
          <View style={styles.stepperRow}>
            <TouchableOpacity
              style={styles.stepperBtn}
              disabled={perfBusy || draftPerf.threads <= 1}
              onPress={() =>
                setDraftPerf((p) => ({
                  ...p,
                  threads: Math.max(1, p.threads - 1),
                }))
              }
              activeOpacity={0.7}
            >
              <Text style={styles.stepperText}>−</Text>
            </TouchableOpacity>
            <Text style={styles.stepperValue}>{draftPerf.threads}</Text>
            <TouchableOpacity
              style={styles.stepperBtn}
              disabled={perfBusy || draftPerf.threads >= 8}
              onPress={() =>
                setDraftPerf((p) => ({
                  ...p,
                  threads: Math.min(8, p.threads + 1),
                }))
              }
              activeOpacity={0.7}
            >
              <Text style={styles.stepperText}>+</Text>
            </TouchableOpacity>
          </View>
        </View>

        <View style={styles.toggleRow}>
          <View style={styles.toggleInfo}>
            <Text style={styles.toggleTitle}>Quantize KV cache (q8_0)</Text>
            <Text style={styles.toggleHint}>
              Halves context memory so longer chats fit. Slower on CPU (~1.5x
              measured) — use only if you need the RAM.
            </Text>
          </View>
          <Switch
            value={draftPerf.kvQuant}
            onValueChange={(v) => setDraftPerf((p) => ({ ...p, kvQuant: v }))}
            disabled={perfBusy}
            trackColor={{ false: colors.disabled, true: colors.accent }}
          />
        </View>

        <View style={styles.toggleRow}>
          <View style={styles.toggleInfo}>
            <Text style={styles.toggleTitle}>Keep model in RAM (mlock)</Text>
            <Text style={styles.toggleHint}>
              Pins weights so Android cannot page them out. Faster, more RAM.
            </Text>
          </View>
          <Switch
            value={draftPerf.useMlock}
            onValueChange={(v) => setDraftPerf((p) => ({ ...p, useMlock: v }))}
            disabled={perfBusy}
            trackColor={{ false: colors.disabled, true: colors.accent }}
          />
        </View>

        <Text style={styles.toggleHint}>
          {perfBusy
            ? perfWillReload
              ? "Reloading model to apply…"
              : "Saving…"
            : perfSaveHint(perfDirty, perfWillReload, perfLoadedBackend)}
        </Text>

        {perfDirty && (
          <View style={[styles.btnRow, styles.perfBtnRow]}>
            <TouchableOpacity
              style={[styles.btn, styles.btnPrimary]}
              disabled={perfBusy}
              onPress={savePerf}
              activeOpacity={0.8}
            >
              <Text style={styles.btnPrimaryText}>Save changes</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.btn, styles.btnMuted]}
              disabled={perfBusy}
              onPress={discardPerf}
              activeOpacity={0.8}
            >
              <Text style={styles.btnMutedText}>Discard</Text>
            </TouchableOpacity>
          </View>
        )}
      </View>

      {/* Downloads section. One switch by default; the cap is behind Advanced,
          because "how many times" is a question almost nobody has and the
          answer that matters — whether to recover at all — is the toggle. */}
      <Text style={styles.sectionTitle}>Downloads</Text>
      <View style={styles.card}>
        <View style={styles.toggleRow}>
          <View style={styles.toggleInfo}>
            <Text style={styles.toggleTitle}>
              Automatically retry interrupted model downloads
            </Text>
            <Text style={styles.toggleHint}>
              A multi-gigabyte model download can be cut short by a brief
              network problem. LODNARB waits and asks for the rest — it resumes
              where it stopped and never starts the download again from zero.
            </Text>
          </View>
          <Switch
            value={retry.autoRetry}
            onValueChange={(v) => updateRetry({ ...retry, autoRetry: v })}
            trackColor={{ false: colors.disabled, true: colors.accent }}
          />
        </View>

        <TouchableOpacity
          onPress={() => setShowRetryAdvanced((v) => !v)}
          activeOpacity={0.7}
        >
          <Text style={styles.advancedToggle}>
            {showRetryAdvanced ? "Hide advanced" : "Advanced"}
          </Text>
        </TouchableOpacity>

        {showRetryAdvanced && (
          <View style={styles.toggleRow}>
            <View style={styles.toggleInfo}>
              <Text style={styles.toggleTitle}>Maximum retries</Text>
              <Text style={styles.toggleHint}>
                How many times to try again before leaving it to you. Unlimited
                keeps waiting between attempts and stays cancellable.
              </Text>
            </View>
            <View style={styles.choiceRow}>
              {RETRY_LIMIT_CHOICES.map((choice) => (
                <TouchableOpacity
                  key={String(choice)}
                  style={[
                    styles.choiceChip,
                    retry.maxRetries === choice && styles.choiceChipOn,
                  ]}
                  disabled={!retry.autoRetry}
                  onPress={() => updateRetry({ ...retry, maxRetries: choice })}
                  activeOpacity={0.7}
                >
                  <Text
                    style={[
                      styles.choiceChipText,
                      retry.maxRetries === choice && styles.choiceChipTextOn,
                    ]}
                  >
                    {retryLimitLabel(choice)}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>
          </View>
        )}
      </View>

      {/* Generation metadata. Written for every assistant turn regardless; this
          only decides how much of it the chat shows. Sits next to Diagnostics
          because they answer related questions — this one per message and
          permanently, that one about the runtime right now. */}
      <Text style={styles.sectionTitle}>Generation metadata</Text>
      {/* Stacked, not the side-by-side `toggleRow` the other cards use. That
          layout gives the explanation whatever is left beside the controls,
          which is fine for "Maximum retries" and its one-line hint and was not
          fine here: three chips left this four-line paragraph in a column a few
          words wide on a narrow Android screen. Title, then the explanation at
          full card width, then the controls under it. */}
      <View style={styles.card}>
        <Text style={styles.toggleTitle}>Show under replies</Text>
        <Text style={styles.toggleHint}>
          Which model and runtime produced each answer, and how fast. Compact is
          one muted line you can tap to expand; Detailed opens expanded.
          Recorded either way — turning this off hides it, and turning it back
          on shows the whole history again.
        </Text>
        <View style={[styles.choiceRow, styles.choiceRowStacked]}>
          {METADATA_VISIBILITY_CHOICES.map((choice) => (
            <TouchableOpacity
              key={choice}
              style={[
                styles.choiceChip,
                metadataVisibility === choice && styles.choiceChipOn,
              ]}
              onPress={() => {
                void saveOrRevert({
                  previous: metadataVisibility,
                  next: choice,
                  apply: () => {},
                  persist: setMetadataVisibility,
                });
              }}
              activeOpacity={0.7}
              accessibilityRole="button"
              accessibilityState={{ selected: metadataVisibility === choice }}
            >
              <Text
                style={[
                  styles.choiceChipText,
                  metadataVisibility === choice && styles.choiceChipTextOn,
                ]}
              >
                {metadataVisibilityLabel(choice)}
              </Text>
            </TouchableOpacity>
          ))}
        </View>
      </View>

      {/* Diagnostics section */}
      <Text style={styles.sectionTitle}>Diagnostics</Text>
      <View style={styles.card}>
        <Text style={styles.knowledgeDesc}>
          On-device status: model, last-turn prefill, database and prefix-cache
          size. Everything stays local.
        </Text>
        <TouchableOpacity
          style={[styles.btn, styles.btnPrimary, styles.knowledgeAddBtn]}
          onPress={() => router.navigate("/diagnostics")}
          activeOpacity={0.8}
        >
          <Text style={styles.btnPrimaryText}>Open Diagnostics</Text>
        </TouchableOpacity>
      </View>

      <Text style={styles.sectionTitle}>{t("live.title")}</Text>
      <View style={styles.card}>
        <Text style={styles.knowledgeDesc}>{t("live.hint")}</Text>
        <LiveSwitch />
        <TouchableOpacity
          style={[styles.btn, styles.btnPrimary, styles.knowledgeAddBtn]}
          onPress={() => router.navigate("/live-figures")}
          activeOpacity={0.8}
          accessibilityRole="button"
          testID="open-live-figures"
        >
          <Text style={styles.btnPrimaryText}>{t("live.open")}</Text>
        </TouchableOpacity>
      </View>

      <Text style={styles.sectionTitle}>{t("bug.title")}</Text>
      <View style={styles.card}>
        <Text style={styles.knowledgeDesc}>{t("bug.settings.hint")}</Text>
        <TouchableOpacity
          style={[styles.btn, styles.btnPrimary, styles.knowledgeAddBtn]}
          onPress={() => router.navigate("/bug-reports")}
          activeOpacity={0.8}
          accessibilityRole="button"
          testID="open-bug-reports"
        >
          <Text style={styles.btnPrimaryText}>{t("bug.open")}</Text>
        </TouchableOpacity>
        <ShakeReportSettings showReset />
      </View>

      {/* Tool routing — developer only, and gated for one honest reason.
          Chat does call the router on every local turn, but no normal-chat code
          binds, loads or initializes it: only the developer screen does, so in
          ordinary use every turn escalates to the chat model. It is hidden with
          the rest of the router surface (LODNARB_ENABLE_ROUTER=1), so a normal
          build's Settings is unchanged, and it moves out of this gate when the
          router lifecycle is wired — which is one condition, not a redesign.

          Neither backend is labelled best, recommended or default-because-good.
          They have not been benchmarked against each other. */}
      {isRouterAvailable() && (
        <>
          <Text style={styles.sectionTitle}>Tool routing (developer)</Text>
          <View style={styles.card}>
            <Text style={styles.toggleTitle}>Tool-routing model</Text>
            {/* Stacked rather than side-by-side, for the same reason the
                generation-metadata card is: two chips plus a paragraph in a
                shared row leaves the paragraph a few words wide. */}
            <Text style={styles.toggleHint}>
              Which model decides that a request is an action and which tool it
              maps to. LODNARB screens whatever it proposes against your own words
              before anything runs, whichever one you pick.
            </Text>
            <View style={[styles.choiceRow, styles.choiceRowStacked]}>
              {ROUTER_BACKENDS.map((backend) => (
                <TouchableOpacity
                  key={backend.id}
                  style={[
                    styles.choiceChip,
                    routerBackend === backend.id && styles.choiceChipOn,
                  ]}
                  onPress={() => chooseRouterBackend(backend.id)}
                  activeOpacity={0.7}
                  accessibilityRole="button"
                  accessibilityState={{ selected: routerBackend === backend.id }}
                >
                  <Text
                    style={[
                      styles.choiceChipText,
                      routerBackend === backend.id && styles.choiceChipTextOn,
                    ]}
                  >
                    {backend.label}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>
            <Text style={styles.toggleHint}>
              {ROUTER_BACKENDS.find((b) => b.id === routerBackend)?.description}
            </Text>
            <TouchableOpacity
              style={[styles.btn, styles.btnPrimary, styles.knowledgeAddBtn]}
              onPress={() => router.navigate("/router-spike")}
              activeOpacity={0.8}
            >
              <Text style={styles.btnPrimaryText}>Open Router Developer Screen</Text>
            </TouchableOpacity>
            <Text style={styles.toggleHint}>
              Chat tries the selected router on each local message, but it only
              answers after the developer screen has bound, loaded and
              initialized it; otherwise the chat model replies.
            </Text>
          </View>
        </>
      )}

      {/* Assistant section */}
      <Text style={styles.sectionTitle}>Digital assistant</Text>
      <AssistantCard />

      <Text style={styles.sectionTitle}>Lock screen</Text>
      <LockScreenCard />

      {/* MCP Server section */}
      <Text style={styles.sectionTitle}>MCP Server</Text>
      <View style={styles.card}>
        <Text style={styles.knowledgeDesc}>
          Let a laptop agent (Claude Code / Desktop) call LODNARB&apos;s read tools
          over your Wi-Fi. Your data stays on the phone.
        </Text>
        <TouchableOpacity
          style={[styles.btn, styles.btnPrimary, styles.knowledgeAddBtn]}
          onPress={() => router.navigate("/mcp")}
          activeOpacity={0.8}
        >
          <Text style={styles.btnPrimaryText}>Configure MCP</Text>
        </TouchableOpacity>
      </View>

      <Text style={styles.sectionTitle}>{t("music.addons.section")}</Text>
      <View style={styles.card}>
        <MusicAddonSwitch />
        <AddOnThemeCard />
      </View>

      {/* About section */}
      <Text style={styles.sectionTitle}>About</Text>
      <View style={styles.card}>
        <Text style={styles.aboutText}>
          {PLATFORM.productName} is a privacy-first AI assistant platform designed to run locally on your device. You choose when to use external models, services and tools, and what information you allow them to access.
        </Text>
        <Text style={styles.versionText}>
          {PLATFORM.productName} {aboutVersion()} · {PLATFORM.publisher}
        </Text>
      </View>
    </ScrollView>
  );
}

// The About footer's version: MAJOR.MINOR.PATCH.BUILD from the same embedded
// build provenance Diagnostics → Build reads (never a typed number), so the
// footer, Diagnostics and Android App Info name one build.
function aboutVersion(): string {
  const p = getBuildProvenance();
  return displayVersion(p.versionName, p.versionCode);
}

// Lets the user make LODNARB the system assistant, so the assistant gesture
// goes straight to a spoken scheduling command. Opens a SYSTEM screen and
// nothing more — an app cannot, and should not, make itself the default.
function AssistantCard() {
  // The role as the system reports it; null until read, or when unreadable.
  const [isDefault, setIsDefault] = useState<boolean | null>(null);
  const [note, setNote] = useState<string | null>(null);
  // Both default ON: the assistant is meant to be a catch-all that answers out
  // loud. Unset reads as on, so an existing install needs no migration.
  const [autoModel, setAutoModel] = useState(true);
  const [speakAloud, setSpeakAloud] = useState(true);
  // #141: both default OFF; unset reads as off.
  const [openChatStops, setOpenChatStops] = useState(false);
  const [powerSilences, setPowerSilences] = useState(false);
  const [resultSeconds, setResultSeconds] = useState<ResultDismissSeconds>(
    DEFAULT_RESULT_DISMISS_SECONDS,
  );
  const [longSeconds, setLongSeconds] = useState<LongAnswerDismissSeconds>(
    DEFAULT_LONG_ANSWER_DISMISS_SECONDS,
  );
  const [moveSeconds, setMoveSeconds] = useState<number>(DEFAULT_MOVE_TO_CHAT_SECONDS);
  const [outputTokens, setOutputTokens] = useState<number>(DEFAULT_ASSIST_OUTPUT_TOKENS);
  const [customTokens, setCustomTokens] = useState("");
  const [customError, setCustomError] = useState<string | null>(null);

  const refresh = useCallback(() => {
    loadResultDismissSeconds().then(setResultSeconds);
    loadLongAnswerDismissSeconds().then(setLongSeconds);
    loadMoveToChatSeconds().then(setMoveSeconds);
    getConfig(ASSIST_OUTPUT_LIMIT_KEY)
      .then((v) => setOutputTokens(parseAssistOutputLimit(v)))
      .catch(() => setOutputTokens(DEFAULT_ASSIST_OUTPUT_TOKENS));
    isDefaultAssistant().then(setIsDefault).catch(() => setIsDefault(null));
    getConfig("assist_auto_model")
      .then((v) => setAutoModel(v !== "false"))
      .catch(() => setAutoModel(true));
    getConfig("assist_speak")
      .then((v) => setSpeakAloud(v !== "false"))
      .catch(() => setSpeakAloud(true));
    openChatStopsSpeech().then(setOpenChatStops);
    powerButtonSilences().then(setPowerSilences);
  }, []);
  useEffect(refresh, [refresh]);

  const toggleAutoModel = (on: boolean) => {
    void saveOrRevert({
      previous: autoModel,
      next: on,
      apply: setAutoModel,
      persist: (v) => setConfig("assist_auto_model", v ? "true" : "false"),
    });
  };
  const toggleSpeak = (on: boolean) => {
    void saveOrRevert({
      previous: speakAloud,
      next: on,
      apply: setSpeakAloud,
      persist: (v) => setConfig("assist_speak", v ? "true" : "false"),
    });
  };
  const toggleOpenChatStops = (on: boolean) => {
    void saveOrRevert({
      previous: openChatStops,
      next: on,
      apply: setOpenChatStops,
      persist: saveOpenChatStopsSpeech,
    });
  };
  const togglePowerSilences = (on: boolean) => {
    void saveOrRevert({
      previous: powerSilences,
      next: on,
      apply: setPowerSilences,
      persist: savePowerButtonSilences,
    });
  };
  const chooseResultSeconds = (seconds: ResultDismissSeconds) => {
    void saveOrRevert({
      previous: resultSeconds,
      next: seconds,
      apply: setResultSeconds,
      persist: saveResultDismissSeconds,
    });
  };
  const chooseLongSeconds = (seconds: LongAnswerDismissSeconds) => {
    void saveOrRevert({
      previous: longSeconds,
      next: seconds,
      apply: setLongSeconds,
      persist: saveLongAnswerDismissSeconds,
    });
  };
  // The advisory comes from THIS device's last measured foreground decode speed — never from a
  // model or device name. Without a measurement there is no recommendation, and nothing to
  // confirm. Choosing above it asks once, and the user's answer stands.
  const lastDecode = getLastRun("foreground")?.decodeTokensPerSecond;
  const recommended = advisoryAssistLimit(lastDecode);
  const saveOutputTokens = (tokens: number) => {
    void saveOrRevert({
      previous: outputTokens,
      next: tokens,
      apply: setOutputTokens,
      persist: (v) => setConfig(ASSIST_OUTPUT_LIMIT_KEY, String(v)),
    });
  };
  const chooseOutputTokens = (tokens: number) => {
    if (recommended === null || tokens <= recommended || tokens <= outputTokens) {
      saveOutputTokens(tokens);
      return;
    }
    const secs = estimatedDecodeSeconds(tokens, lastDecode);
    Alert.alert(
      "Use a longer answer limit?",
      `${tokens} tokens is above the ${recommended} suggested for this device` +
        (secs !== null ? ` (about ${Math.round(secs)} s at the last measured ${lastDecode!.toFixed(1)} tokens/s)` : "") +
        ". Longer answers take longer, use more memory and more battery. This is only a suggestion.",
      [
        { text: "Cancel", style: "cancel" },
        { text: "Use anyway", onPress: () => saveOutputTokens(tokens) },
      ],
    );
  };

  const applyCustomTokens = () => {
    const n = parseCustomOutputLimit(customTokens);
    if (n === null) {
      setCustomError(`Enter a whole number from ${MIN_OUTPUT_TOKENS} to ${MAX_OUTPUT_TOKENS}.`);
      return;
    }
    setCustomError(null);
    setCustomTokens("");
    chooseOutputTokens(n);
  };

  // The role is re-read every time LODNARB comes back to the foreground, so a
  // change made in Android settings (from this button or not) shows up on
  // return. `openedFrom` is the role when the button opened the system setting;
  // it is set only then, and it decides whether a note about the change is
  // shown. The setting returns no result: cancelling, choosing another app and
  // choosing "None" all read as "not selected". Nothing here changes the role.
  const openedFrom = useRef<boolean | null | undefined>(undefined);
  useEffect(() => {
    const sub = AppState.addEventListener("change", (state) => {
      if (state !== "active") return;
      const before = openedFrom.current;
      openedFrom.current = undefined;
      isDefaultAssistant()
        .then((held) => {
          setIsDefault(held);
          if (before !== undefined) setNote(assistantReturnNote(before, held));
        })
        .catch(() => {
          setIsDefault(null);
          if (before !== undefined) setNote(assistantReturnNote(before, null));
        });
    });
    return () => sub.remove();
  }, []);

  const openSettings = async () => {
    try {
      const outcome: AssistantSettingsOutcome = await openAssistantSettings();
      openedFrom.current = outcome === "settings" ? isDefault : undefined;
      setNote(assistantRequestNote(outcome));
    } catch (e) {
      openedFrom.current = undefined;
      setNote(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <View style={styles.card}>
      <Text style={styles.knowledgeDesc}>
        {isDefault
          ? "LODNARB is your digital assistant. The assistant gesture starts voice input and runs timers, alarms and reminders without loading the model."
          : "Make LODNARB your digital assistant, and the assistant gesture will start voice input and run timers, alarms and reminders straight away."}
      </Text>
      <Text style={styles.toggleTitle}>{assistantStatusText(isDefault)}</Text>
      <Text style={styles.toggleHint}>{ASSISTANT_SETUP_STEPS}</Text>
      {note && <Text style={styles.knowledgeDesc}>{note}</Text>}
      <TouchableOpacity
        style={[styles.btn, styles.btnPrimary, styles.knowledgeAddBtn]}
        onPress={openSettings}
        activeOpacity={0.8}
      >
        <Text style={styles.btnPrimaryText}>{assistantButtonLabel(isDefault)}</Text>
      </TouchableOpacity>

      <View style={[styles.toggleRow, { marginTop: spacing.lg }]}>
        <View style={styles.toggleInfo}>
          <Text style={styles.toggleTitle}>Answer anything</Text>
          <Text style={styles.toggleHint}>
            Requests that aren’t a timer, alarm, reminder or event go to the
            local model. Off keeps the assistant scheduling-only and never loads
            it.
          </Text>
        </View>
        <Switch
          value={autoModel}
          onValueChange={toggleAutoModel}
          trackColor={{ false: colors.disabled, true: colors.accent }}
        />
      </View>

      <View style={[styles.toggleRow, { marginTop: spacing.lg }]}>
        <View style={styles.toggleInfo}>
          <Text style={styles.toggleTitle}>Speak answers</Text>
          <Text style={styles.toggleHint}>
            Reads confirmations and answers aloud with your device’s voice.
          </Text>
        </View>
        <Switch
          value={speakAloud}
          onValueChange={toggleSpeak}
          trackColor={{ false: colors.disabled, true: colors.accent }}
        />
      </View>

      <View style={[styles.toggleRow, { marginTop: spacing.lg }]}>
        <View style={styles.toggleInfo}>
          <Text style={styles.toggleTitle}>{t("settings.assist.openChatStopsSpeech.title")}</Text>
          <Text style={styles.toggleHint}>{t("settings.assist.openChatStopsSpeech.hint")}</Text>
        </View>
        <Switch
          value={openChatStops}
          onValueChange={toggleOpenChatStops}
          trackColor={{ false: colors.disabled, true: colors.accent }}
          accessibilityLabel={t("settings.assist.openChatStopsSpeech.title")}
          testID="assist-open-chat-stops-speech"
        />
      </View>

      <View style={[styles.toggleRow, { marginTop: spacing.lg }]}>
        <View style={styles.toggleInfo}>
          <Text style={styles.toggleTitle}>{t("settings.assist.powerButtonSilences.title")}</Text>
          <Text style={styles.toggleHint}>{t("settings.assist.powerButtonSilences.hint")}</Text>
        </View>
        <Switch
          value={powerSilences}
          onValueChange={togglePowerSilences}
          trackColor={{ false: colors.disabled, true: colors.accent }}
          accessibilityLabel={t("settings.assist.powerButtonSilences.title")}
          testID="assist-power-button-silences"
        />
      </View>

      <View style={{ marginTop: spacing.lg }} testID="assist-result-dismiss">
        <Text style={styles.toggleTitle}>Keep results on screen</Text>
        <Text style={styles.toggleHint}>
          After a timer, alarm or other completed action has been read aloud, how long its
          result stays up so you can tap Open chat or Done.
        </Text>
        <View style={styles.lockRow}>
          {RESULT_DISMISS_CHOICES.map((s) => (
            <TouchableOpacity key={s} testID={`assist-result-dismiss-${s}`} accessibilityRole="button"
              accessibilityState={{ selected: resultSeconds === s }} onPress={() => chooseResultSeconds(s)}
              style={[styles.lockChip, resultSeconds === s && styles.lockChipSelected]} activeOpacity={0.7}>
              <Text style={styles.toggleHint}>{s} s</Text>
            </TouchableOpacity>
          ))}
        </View>
      </View>

      <View style={{ marginTop: spacing.lg }} testID="assist-long-answer-dismiss">
        <Text style={styles.toggleTitle}>Keep long answers on screen</Text>
        <Text style={styles.toggleHint}>
          An answer long enough to scroll stays up this long after it has been read aloud. A
          countdown shows the time left, and scrolling starts it over.
        </Text>
        <View style={styles.lockRow}>
          {LONG_ANSWER_DISMISS_CHOICES.map((s) => (
            <TouchableOpacity key={s} testID={`assist-long-answer-dismiss-${s}`} accessibilityRole="button"
              accessibilityState={{ selected: longSeconds === s }} onPress={() => chooseLongSeconds(s)}
              style={[styles.lockChip, longSeconds === s && styles.lockChipSelected]} activeOpacity={0.7}>
              <Text style={styles.toggleHint}>{s < 60 ? `${s} s` : `${s / 60} min`}</Text>
            </TouchableOpacity>
          ))}
        </View>
      </View>

      <View style={{ marginTop: spacing.lg }} testID="assist-move-to-chat">
        <Text style={styles.toggleTitle}>{t("settings.assist.moveToChat.title")}</Text>
        <Text style={styles.toggleHint}>{t("settings.assist.moveToChat.hint")}</Text>
        <View style={styles.lockRow}>
          {MOVE_TO_CHAT_CHOICES.map((s) => (
            <TouchableOpacity key={s} testID={`assist-move-to-chat-${s}`} accessibilityRole="button"
              accessibilityState={{ selected: moveSeconds === s }}
              onPress={() => {
                void saveOrRevert({
                  previous: moveSeconds,
                  next: s,
                  apply: setMoveSeconds,
                  persist: saveMoveToChatSeconds,
                });
              }}
              style={[styles.lockChip, moveSeconds === s && styles.lockChipSelected]} activeOpacity={0.7}>
              <Text style={styles.toggleHint}>{s === 0 ? t("settings.assist.moveToChat.off") : `${s} s`}</Text>
            </TouchableOpacity>
          ))}
        </View>
      </View>

      <View style={{ marginTop: spacing.lg }} testID="assist-output-limit">
        <Text style={styles.toggleTitle}>Answer length limit</Text>
        <Text style={styles.toggleHint}>
          The most tokens the model may write for one assistant answer (default{" "}
          {DEFAULT_ASSIST_OUTPUT_TOKENS}). Higher limits can take longer, use more memory and more
          battery. An answer that reaches the limit is marked as cut off. The limit never exceeds
          the loaded model’s context, nor the room this prompt leaves in it; Diagnostics shows the
          limit asked for and the one actually used.
        </Text>
        {recommended !== null && (
          <Text style={styles.toggleHint} testID="assist-output-limit-advice">
            Suggested for this device: up to {recommended} (last measured {lastDecode!.toFixed(1)}{" "}
            tokens/s). A suggestion only.
          </Text>
        )}
        <View style={styles.lockRow}>
          {ASSIST_OUTPUT_LIMIT_CHOICES.map((n) => (
            <TouchableOpacity key={n} testID={`assist-output-limit-${n}`} accessibilityRole="button"
              accessibilityState={{ selected: outputTokens === n }} onPress={() => chooseOutputTokens(n)}
              style={[styles.lockChip, outputTokens === n && styles.lockChipSelected]} activeOpacity={0.7}>
              <Text style={styles.toggleHint}>{n}</Text>
            </TouchableOpacity>
          ))}
          {!ASSIST_OUTPUT_LIMIT_CHOICES.includes(outputTokens) && (
            <View testID="assist-output-limit-custom-current" accessibilityState={{ selected: true }}
              style={[styles.lockChip, styles.lockChipSelected]}>
              <Text style={styles.toggleHint}>{`Custom: ${outputTokens}`}</Text>
            </View>
          )}
        </View>
        <View style={[styles.lockRow, { alignItems: "center" }]}>
          <TextInput
            testID="assist-output-limit-custom-input"
            accessibilityLabel="Custom answer length limit in tokens"
            value={customTokens}
            onChangeText={(t) => { setCustomTokens(t); setCustomError(null); }}
            onSubmitEditing={applyCustomTokens}
            keyboardType="number-pad"
            placeholder="Custom tokens"
            placeholderTextColor={colors.textPlaceholder}
            style={styles.customTokensInput}
          />
          <TouchableOpacity testID="assist-output-limit-custom-set" accessibilityRole="button"
            onPress={applyCustomTokens} style={styles.lockChip} activeOpacity={0.7}>
            <Text style={styles.toggleHint}>Set</Text>
          </TouchableOpacity>
        </View>
        {customError !== null && (
          <Text style={styles.toggleHint} testID="assist-output-limit-custom-error">{customError}</Text>
        )}
      </View>
    </View>
  );
}

const LOCK_LABELS: Record<LockCapabilityId, string> = {
  timers_alarms: "Timers and alarms",
  general_questions: "General questions",
  provider_handoff: "Handoffs to other AI apps",
  private_actions: "Messages, calls, calendar, reminders, documents",
  lodnarb_app: "LODNARB chats and settings",
};
const POLICY_LABELS: Record<LockPolicy, string> = {
  allow_locked: "Allow",
  allow_locked_redacted: "Allow, hide details",
  defer_until_unlock: "Hold until unlock",
  require_unlock: "Require unlock",
};

/**
 * What the assistant may do while the phone is locked, per kind of action. Only choices at or
 * above each kind's floor are offered: a choice can make an action stricter, never weaker
 * than the kind itself allows (see lib/lockscreen/policy.ts).
 */
function LockScreenCard() {
  const [overrides, setOverrides] = useState<LockOverrides>({});
  useEffect(() => {
    getConfig(LOCK_OVERRIDES_KEY).then((raw) => setOverrides(parseLockOverrides(raw))).catch(() => setOverrides({}));
  }, []);
  const choose = (capability: LockCapabilityId, policy: LockPolicy) => {
    const next = withLockOverride(overrides, capability,
      policy === LOCK_CAPABILITY_SPECS[capability].default ? null : policy);
    void saveOrRevert({
      previous: overrides,
      next,
      apply: setOverrides,
      persist: (v) => setConfig(LOCK_OVERRIDES_KEY, JSON.stringify(v)),
    });
  };
  return (
    <View style={styles.card}>
      <Text style={styles.knowledgeDesc}>
        What the assistant may do when you invoke it on the lock screen. “Allow” shows the
        result there; “Allow, hide details” runs it and shows the result only after you unlock;
        “Hold until unlock” keeps the request and continues when you next open LODNARB unlocked;
        “Require unlock” asks you to unlock first. Questions on the lock screen are answered
        without your chats, memories or documents. Another app is never opened while locked.
      </Text>
      {LOCK_CAPABILITIES.map((c) => {
        const current = resolveLockPolicy(c, overrides).policy;
        return (
          <View key={c} style={{ marginTop: spacing.md }} testID={`lock-${c}`}>
            <Text style={styles.toggleTitle}>{LOCK_LABELS[c]}</Text>
            <View style={styles.lockRow}>
              {allowedPolicies(c).map((p) => (
                <TouchableOpacity key={p} testID={`lock-${c}-${p}`} accessibilityRole="button"
                  accessibilityState={{ selected: current === p }} onPress={() => choose(c, p)}
                  style={[styles.lockChip, current === p && styles.lockChipSelected]} activeOpacity={0.7}>
                  <Text style={styles.toggleHint}>{POLICY_LABELS[p]}</Text>
                </TouchableOpacity>
              ))}
            </View>
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  lockRow: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm, marginTop: spacing.xs },
  lockChip: {
    paddingHorizontal: spacing.md, paddingVertical: spacing.xs, borderRadius: radii.full,
    borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border,
  },
  lockChipSelected: { borderColor: colors.accent, backgroundColor: colors.accentMuted },
  customTokensInput: {
    minWidth: 140, paddingHorizontal: spacing.md, paddingVertical: spacing.xs, borderRadius: radii.md,
    borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border, color: colors.textPrimary, fontSize: 14,
  },
  container: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  content: {
    padding: spacing.lg,
    paddingBottom: 40,
  },
  sectionTitle: {
    color: colors.textMuted,
    ...typography.sectionTitle,
    marginBottom: 10,
    marginTop: 20,
    marginLeft: 4,
  },
  card: {
    backgroundColor: colors.surface,
    borderRadius: radii.md,
    padding: spacing.lg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  // Status
  statusRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: spacing.md,
  },
  label: {
    color: colors.textSecondary,
    fontSize: 14,
    fontWeight: "500",
  },
  statusBadge: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radii.full,
  },
  statusLoaded: {
    backgroundColor: colors.successBg,
  },
  statusNotLoaded: {
    backgroundColor: colors.accentMuted,
  },
  statusDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
    marginRight: 6,
  },
  dotLoaded: {
    backgroundColor: colors.success,
  },
  dotNotLoaded: {
    backgroundColor: colors.accent,
  },
  statusText: {
    fontSize: 13,
    fontWeight: "600",
  },
  statusLoadedText: {
    color: colors.success,
  },
  statusNotLoadedText: {
    color: colors.accent,
  },
  // Toggle
  toggleRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  toggleInfo: {
    flex: 1,
    marginRight: 12,
  },
  toggleTitle: {
    color: colors.textPrimary,
    fontSize: 16,
    fontWeight: "600",
  },
  toggleHint: {
    color: colors.textMuted,
    fontSize: 13,
    marginTop: 3,
    lineHeight: 18,
  },
  advancedToggle: {
    color: colors.accent,
    fontSize: 13,
    fontWeight: "600",
    marginBottom: spacing.md,
  },
  choiceRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: spacing.sm,
    justifyContent: "flex-end",
  },
  // The same chips, under their explanation instead of beside it. Left-aligned
  // because they now start a line of their own rather than being pushed to the
  // far edge of a row, and they wrap rather than shrink on a narrow screen.
  choiceRowStacked: {
    justifyContent: "flex-start",
    marginTop: spacing.md,
  },
  choiceChip: {
    paddingHorizontal: spacing.md,
    paddingVertical: 6,
    borderRadius: radii.sm,
    backgroundColor: colors.accentMuted,
  },
  choiceChipOn: {
    backgroundColor: colors.accent,
  },
  choiceChipText: {
    fontSize: 13,
    fontWeight: "600",
    color: colors.accent,
  },
  choiceChipTextOn: {
    color: colors.surface,
  },
  stepperRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
  },
  stepperBtn: {
    width: 34,
    height: 34,
    borderRadius: 8,
    backgroundColor: colors.accentMuted,
    alignItems: "center",
    justifyContent: "center",
  },
  stepperText: {
    fontSize: 20,
    color: colors.accent,
    fontWeight: "600",
  },
  stepperValue: {
    fontSize: 16,
    fontWeight: "600",
    color: colors.textPrimary,
    minWidth: 16,
    textAlign: "center",
  },
  // File
  fileRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: spacing.md,
  },
  fileValue: {
    color: colors.textPrimary,
    fontSize: 14,
    fontWeight: "500",
    maxWidth: "60%",
  },
  primaryModelName: { maxWidth: "100%", marginTop: spacing.md },
  // Progress
  progressContainer: {
    marginBottom: spacing.md,
  },
  progressTrack: {
    height: 4,
    backgroundColor: colors.borderLight,
    borderRadius: 2,
    overflow: "hidden",
    marginBottom: 8,
  },
  progressFill: {
    height: "100%",
    backgroundColor: colors.accent,
    borderRadius: 2,
  },
  progressText: {
    color: colors.textMuted,
    fontSize: 13,
  },
  // Buttons
  btnRow: {
    flexDirection: "row",
    gap: 10,
    marginTop: 4,
  },
  btn: {
    borderRadius: radii.sm,
    paddingHorizontal: 18,
    paddingVertical: 11,
  },
  btnPrimary: {
    backgroundColor: colors.accent,
  },
  btnPrimaryText: {
    color: "#fff",
    ...typography.button,
  },
  perfBtnRow: {
    marginTop: spacing.md,
  },
  btnMuted: {
    backgroundColor: "transparent",
    borderWidth: 1,
    borderColor: colors.border,
  },
  btnMutedText: {
    color: colors.textSecondary,
    ...typography.button,
  },
  btnOutline: {
    backgroundColor: "transparent",
    borderWidth: 1,
    borderColor: colors.error,
  },
  btnOutlineText: {
    color: colors.error,
    ...typography.button,
  },
  // Language
  langBtn: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
  },
  langText: {
    color: colors.textPrimary,
    fontSize: 17,
    fontWeight: "600",
  },
  langHint: {
    color: colors.textMuted,
    fontSize: 13,
    marginTop: 2,
  },
  langArrow: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: colors.accentMuted,
    alignItems: "center",
    justifyContent: "center",
  },
  langArrowText: {
    fontSize: 16,
    color: colors.accent,
  },
  // Knowledge files
  knowledgeDesc: {
    color: colors.textSecondary,
    ...typography.bodySmall,
    marginBottom: spacing.md,
    lineHeight: 20,
  },
  knowledgeFileRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingVertical: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.borderLight,
  },
  knowledgeFileInfo: {
    flex: 1,
    marginRight: 12,
  },
  knowledgeFileName: {
    color: colors.textPrimary,
    fontSize: 14,
    fontWeight: "500",
  },
  knowledgeFileSize: {
    color: colors.textMuted,
    fontSize: 12,
    marginTop: 2,
  },
  knowledgeRemoveBtn: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: radii.sm,
    borderWidth: 1,
    borderColor: colors.error,
  },
  knowledgeRemoveText: {
    color: colors.error,
    fontSize: 13,
    fontWeight: "500",
  },
  knowledgeAddBtn: {
    marginTop: spacing.md,
    alignSelf: "flex-start",
  },
  // About
  aboutText: {
    color: colors.textSecondary,
    ...typography.body,
    marginBottom: 8,
  },
  versionText: {
    color: colors.textMuted,
    ...typography.caption,
  },
});
