import { useState, useEffect, useCallback, useMemo } from "react";
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  Switch,
  StyleSheet,
  ActivityIndicator,
  Alert,
} from "react-native";
import * as DocumentPicker from "expo-document-picker";
import { ModelName } from "../components/ModelName";
import { GenieXComputeSelector } from "../components/GenieXComputeSelector";
import { GenieXAlternateAction, GenieXAlternateFacts } from "../components/GenieXAlternateAction";
import { confirmNpuActivation } from "../lib/models/npu-fit-prompt";
import { genieXOffersForQuant } from "../lib/models/geniex-gguf-lane";
import { catalogCardRows, needsQuantCheck } from "../lib/models/catalog-identity";
import { ComputeChooser, downloadLaneOptions, genieXRuntimeState, laneForKey } from "../components/ComputeChooser";
import { isNpuBuild } from "../lib/native/npu";
import { useModelStore, type NpuStatus } from "../lib/store/model-store";
import { CATALOG } from "../lib/models/catalog";
import { upstreamVariantEvidence } from "../lib/models/upstream-variants";
import { ThinkingBadge } from "../components/ThinkingBadge";
import { ThinkingSwitch } from "../components/ThinkingSwitch";
import { GgufReplacement } from "../components/GgufReplacement";
import { ComputeCard } from "../components/ComputeModes";
import { ContextCard } from "../components/ContextCard";
import { BigMoeAction, BigMoeCard, BigMoeDenseSwitch, BigMoeWaitLimit } from "../components/BigMoeModel";
import {
  describeThinkingCapability,
  thinkingCapabilityFor,
  thinkingScopeKey,
  thinkingSwitchControl,
  type ThinkingPreference,
} from "../lib/models/thinking-capability";
import { listGgufFiles, type HfFile } from "../lib/models/hf-client";
import {
  pullIdentifier,
  type NpuCatalogModel,
} from "../lib/models/npu-catalog";
import {
  breakDownHubModels,
  hubAvailability,
  hubModelLabel,
  isVisionType,
  type HubState,
  type HubAvailability,
  type CompatibleHubModel,
  type HubBreakdown,
} from "../lib/models/npu-hub";
import { isNpuModel } from "../lib/models/npu-compat";
import { importedBundleSpec } from "../lib/models/npu-bundle-identity";
import type {
  CatalogModel,
  DownloadProgress,
  InstalledModel,
  RetryState,
} from "../lib/models/types";
import { AddFromAddress } from "../components/AddFromAddress";
import { describeProvenance } from "../lib/models/integrity";
import { describeRetry } from "../lib/models/download-retry";
import {
  pullabilityIndex,
  pullabilityOf,
  hubRowAction,
  countPullability,
  describePullabilityCounts,
  NOT_DISTRIBUTED_LABEL,
  NOT_DISTRIBUTED_EXPLANATION,
  CHECK_AVAILABILITY_LABEL,
  CHECK_AVAILABILITY_EXPLANATION,
} from "../lib/models/npu-pullability";
import { formatBytes, formatDuration, percent, fitLabel, type FitLabel } from "../lib/models/format";
import { t } from "../lib/strings";
import { MemoryFit, useWithMemoryQuestion } from "../components/MemoryFit";
import { canVerify } from "../lib/models/activation";
import { isUnfinishedDownload } from "../lib/models/unfinished-download";
import { canActivateHere, missingEngine } from "../lib/models/engine-in-build";
import { deleteConfirmText } from "../lib/models/delete-confirm";
import { KeyboardAwareScrollView } from "../components/KeyboardAwareForm";
import { NpuWindowCard } from "../components/NpuWindowCard";
import { colors, spacing, radii, typography } from "../lib/theme";

export default function ModelsScreen() {
  const installed = useModelStore((s) => s.installed);
  const progress = useModelStore((s) => s.progress);
  const freeBytes = useModelStore((s) => s.freeBytes);
  const caps = useModelStore((s) => s.caps);
  const error = useModelStore((s) => s.error);
  const busy = useModelStore((s) => s.busy);
  const refresh = useModelStore((s) => s.refresh);
  const loadThinkingEvidence = useModelStore((s) => s.loadThinkingEvidence);
  const downloadFromCatalog = useModelStore((s) => s.downloadFromCatalog);
  const checkCatalogQuant = useModelStore((s) => s.checkCatalogQuant);
  const downloadFromRepo = useModelStore((s) => s.downloadFromRepo);
  const downloadFromAddress = useModelStore((s) => s.downloadFromAddress);
  const activateNow = useModelStore((s) => s.activate);
  const activate = useCallback(
    async (id: string) => {
      if (await confirmNpuActivation(id)) await activateNow(id);
    },
    [activateNow],
  );
  const unload = useModelStore((s) => s.unload);
  const remove = useModelStore((s) => s.remove);
  const cancel = useModelStore((s) => s.cancel);
  const importLocalModel = useModelStore((s) => s.importLocalModel);
  const deleteOriginal = useModelStore((s) => s.deleteOriginal);
  const importing = useModelStore((s) => s.importing);
  const cancelImport = useModelStore((s) => s.cancelImport);
  const verifyIntegrity = useModelStore((s) => s.verifyIntegrity);
  const clearError = useModelStore((s) => s.clearError);
  const runtimeFault = useModelStore((s) => s.runtimeFault);
  const unloading = useModelStore((s) => s.unloading);
  const npu = useModelStore((s) => s.npu);
  const npuCatalog = useModelStore((s) => s.npuCatalog);
  const installNpuModel = useModelStore((s) => s.installNpuModel);
  const importNpuBundle = useModelStore((s) => s.importNpuBundle);
  const npuHub = useModelStore((s) => s.npuHub);
  const loadNpuHub = useModelStore((s) => s.loadNpuHub);
  const loadCachedNpuHub = useModelStore((s) => s.loadCachedNpuHub);
  const installHubModel = useModelStore((s) => s.installHubModel);
  const npuInstallErrors = useModelStore((s) => s.npuInstallErrors);
  const verifyNpuBundle = useModelStore((s) => s.verifyNpuBundle);
  // Optional: a SHA-256 the user has for the file they are about to import.
  // Left empty, the import still works — see importLocalModel's policy.
  const [importChecksum, setImportChecksum] = useState("");
  // The target chipset for a bundle whose file name does not carry one, or
  // carries a spelling this runtime's table does not answer to. A declaration,
  // not a bypass: it is screened by the same guard a curated download runs.
  const [bundleChipset, setBundleChipset] = useState("");
  // Why a picked archive was never handed to the store at all. Store errors
  // already have the banner; this one happens before the store is involved.
  const [bundleNotice, setBundleNotice] = useState<string | null>(null);
  // "Try anyway": import this LOCAL bundle even though its declared target is
  // not this device's chipset. Default off, never persisted, and scoped to
  // this one picker — the hub download and the curated cards never see it.
  // It waives the mismatch refusal; it does not rewrite the bundle's target.
  const [bundleTryAnyway, setBundleTryAnyway] = useState(false);

  useEffect(() => {
    refresh();
    // The runtime half of thinking capability. Its own read, not part of
    // refresh(): refresh is awaited by the NPU install flow, and this answers
    // nothing an install depends on.
    void loadThinkingEvidence();
    // The last catalogue and its pullability, both from disk. Deliberately NOT
    // loadNpuHub(): opening Models must not decide on the user's behalf to go
    // to Qualcomm. Without this the rows arrived only if Diagnostics had been
    // opened first, and they arrived with pullability unknown.
    void loadCachedNpuHub();
  }, [refresh, loadCachedNpuHub, loadThinkingEvidence]);

  // G22-M2: which row each catalog card shows, by (repository, file,
  // metadata quantization, provenance) — never by repository alone
  // (lib/models/catalog-identity.ts). An alternate GenieX registration
  // (G22-M1) is never a card's row; it is its own entry under Installed.
  const cardRows = useMemo(() => catalogCardRows(CATALOG, installed), [installed]);
  const cardRowIds = useMemo(() => new Set([...cardRows.values()].map((m) => m.id)), [cardRows]);
  // Rows the Installed section lists: every GGUF no catalog card shows.
  const listedAsInstalled = useCallback(
    (m: InstalledModel) => !isNpuModel(m) && !cardRowIds.has(m.id),
    [cardRowIds],
  );
  // A ready file that is exactly a strict entry's (an earlier "Add from
  // HuggingFace" of the Q4_0, say) is claimed by its card only once its own
  // metadata has been read; until then it stays under Installed.
  useEffect(() => {
    installed.filter((m) => needsQuantCheck(m, CATALOG)).forEach((m) => { void checkCatalogQuant(m.id); });
  }, [installed, checkCatalogQuant]);
  // The entry whose runtime / compute choice is open (G22-M2, D-M2-2).
  const [laneFor, setLaneFor] = useState<CatalogModel | null>(null);
  const startCatalogDownload = useCallback((m: CatalogModel) => {
    // One runtime in a build without GenieX, and embeddings stay on llama.cpp:
    // nothing to choose.
    if (isNpuBuild() && m.role === "primary") setLaneFor(m);
    else void downloadFromCatalog(m);
  }, [downloadFromCatalog]);

  // A bundle and a GGUF are verified against different things, so the row's
  // Verify button dispatches on the artifact rather than the two sharing one
  // handler that would have to re-derive it.
  const verify = useCallback(
    (m: InstalledModel) =>
      isNpuModel(m) ? verifyNpuBundle(m.id) : verifyIntegrity(m.id),
    [verifyIntegrity, verifyNpuBundle],
  );

  const installedNpu = useCallback(
    (modelName: string): InstalledModel | undefined =>
      installed.find((m) => m.runtimeModelName === modelName),
    [installed],
  );

  // A curated entry can describe a generic bundle installed under the Hub's
  // catalog key before its pull key changed. Match only recorded keys plus
  // the exact target/artifact; never adopt a Galaxy import or rewrite identity.
  // The SAME lookup supplies the card's management actions and deduplication.
  const installedCuratedNpu = useCallback(
    (entry: NpuCatalogModel): InstalledModel | undefined => {
      const matches = (row: InstalledModel, key: string) =>
        isNpuModel(row) && row.runtimeModelName === key &&
        row.targetSoc === entry.targetSoc && row.artifact === entry.artifact;
      return installed.find((row) => matches(row, pullIdentifier(entry))) ??
        installed.find((row) => matches(row, entry.modelName));
    },
    [installed],
  );

  // unload() and remove() REJECT on their refusal paths (a runtime left in an
  // unknown state, a backend still holding the file). Both write the reason to
  // `error` before throwing, so the banner already says it — the rejection
  // itself has no reader, and an unhandled one is a LogBox warning on top of a
  // message the user has already been given. Swallowed once, here, rather than
  // at each of the five call sites.
  const handleUnload = useCallback(() => {
    void unload().catch(() => {});
  }, [unload]);

  const confirmRemove = (m: InstalledModel) => {
    Alert.alert("Delete model", deleteConfirmText(m, installed), [
      { text: "Cancel", style: "cancel" },
      {
        text: "Delete",
        style: "destructive",
        onPress: () => {
          void remove(m.id).catch(() => {});
        },
      },
    ]);
  };

  const handleImport = async () => {
    try {
      const result = await DocumentPicker.getDocumentAsync({
        type: "*/*",
        copyToCacheDirectory: false,
      });
      if (result.canceled || !result.assets?.[0]) return;
      const asset = result.assets[0];
      const name = asset.name ?? "";
      if (!name.toLowerCase().endsWith(".gguf")) {
        Alert.alert("Invalid file", "Please select a .gguf model file.");
        return;
      }
      await importLocalModel(asset.uri, name, importChecksum.trim() || null, (original) => {
        Alert.alert(t("models.import.originalTitle"),
          t("models.import.originalBody", { file: original.name, size: formatBytes(original.sizeBytes) }), [
            { text: t("models.import.originalKeep"), style: "cancel" },
            {
              text: t("models.import.originalDelete"),
              style: "destructive",
              onPress: () => {
                void deleteOriginal(original)
                  .then(() => {
                    const err = useModelStore.getState().error;
                    if (err) Alert.alert(t("models.import.originalTitle"), err);
                  })
                  .catch((err) => {
                    Alert.alert(t("models.import.originalTitle"), err instanceof Error ? err.message : String(err));
                  });
              },
            },
          ]);
      });
      const importErr = useModelStore.getState().error;
      if (importErr) {
        Alert.alert("Import failed", importErr);
      } else {
        setImportChecksum("");
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      useModelStore.setState({ error: message });
      Alert.alert("Import failed", message);
    }
  };

  // Where LODNARB's preferred model stands against the last hub answer. One
  // curated entry today, so the first is the one the card describes.
  const preferred = npuCatalog[0];
  const qwenAvailability = useMemo(
    () =>
      preferred
        ? hubAvailability(npuHub, preferred.modelName, npu.soc, npu.chipsets)
        : ({ status: "unchecked" } as HubAvailability),
    [npuHub, preferred, npu.soc, npu.chipsets],
  );

  // Always a fresh query when the user asks for one: the whole point of the
  // button is that Qualcomm's answer can have changed since last time.
  const refreshHub = useCallback(() => {
    void loadNpuHub(true);
  }, [loadNpuHub]);

  // An AI Hub bundle the user exported themselves. A .zip because that is one
  // of the three layouts the runtime accepts and the only one a file picker can
  // return — Android's picker hands back a single document, not a directory.
  //
  // ## One local-import entry point, and it never carries a catalog entry
  //
  // There used to be two. The curated card's *Import bundle* handed its OWN
  // `NpuCatalogModel` to `importNpuBundle`, so a local ZIP was installed under
  // the entry's routing identifier — `pullModelName:
  // "ai-hub-models/Qwen3-4B-Instruct-2507"` with `hub: "AUTO"`, which is
  // precisely the combination Qualcomm documents as routing the prefix to AI
  // HUB (see npu-catalog). The archive on disk was then beside the point: the
  // request named a hub model, GenieX resolved it as one, and the failure was
  // a manifest-inference failure before any transfer — `rc=-100000`, reported
  // through the shared pull vocabulary as "geniex_model_pull failed", with the
  // local .zip never unpacked. It also silently dropped the chipset override
  // and substituted the ENTRY's target for the archive's own.
  //
  // So identity now always comes from the archive's own published file name,
  // whichever button was tapped. `importedBundleSpec` yields an `imported/…`
  // name with no hub org in it and the target the archive itself declares.
  const importLocalBundle = useCallback(async () => {
    setBundleNotice(null);
    try {
      const result = await DocumentPicker.getDocumentAsync({
        type: ["application/zip", "application/octet-stream", "*/*"],
        copyToCacheDirectory: false,
      });
      if (result.canceled) return;
      const asset = result.assets?.[0];
      if (!asset) return;
      const derived = importedBundleSpec(
        asset.name ?? asset.uri,
        bundleChipset.trim() || null,
      );
      if (!derived.ok) {
        setBundleNotice(derived.message);
        // Said twice on purpose: the inline notice lives in the import section,
        // and this is reachable from the curated card further up the screen.
        Alert.alert("Can't import that bundle", derived.message);
        return;
      }
      await importNpuBundle(derived.spec, asset.uri, {
        chipsetOverride: bundleTryAnyway,
      });
      const bundleErr = useModelStore.getState().error;
      if (bundleErr) {
        setBundleNotice(bundleErr);
        Alert.alert("Can't import that bundle", bundleErr);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setBundleNotice(message);
      Alert.alert("Can't import that bundle", message);
    }
  }, [bundleChipset, bundleTryAnyway, importNpuBundle]);

  // Share the exact Hub card list with installed-row deduplication. This is
  // still the existing fresh-install compatibility filter, not an admission
  // rule for managing models already in LODNARB's registry.
  const hubBreakdown = useMemo(
    () => npuHub.snapshot
      ? breakDownHubModels(npuHub.snapshot.models, npu.soc, npu.chipsets)
      : null,
    [npuHub.snapshot, npu.soc, npu.chipsets],
  );
  const curatedManagedIds = useMemo(() => {
    const ids = new Set<string>();
    if (npu.inBuild && npu.available) {
      npuCatalog.forEach((entry) => {
        const row = installedCuratedNpu(entry);
        if (row) ids.add(row.id);
      });
    }
    return ids;
  }, [npu.inBuild, npu.available, npuCatalog, installedCuratedNpu]);
  const installedNpuRows = useMemo(() => {
    const representedIds = new Set<string>();
    const represented = (row: InstalledModel | undefined) => {
      if (row) representedIds.add(row.id);
    };
    cardRows.forEach((row) => represented(row));
    if (npu.inBuild && npu.available) {
      // These visible cards all render InstalledActions for this exact row.
      // Catalog presence or Hub availability alone never owns an installation.
      curatedManagedIds.forEach((id) => representedIds.add(id));
      hubBreakdown?.compatible.forEach((m) => represented(installedNpu(m.entry.name)));
    }
    return installed.filter((m) => isNpuModel(m) && !representedIds.has(m.id));
  }, [installed, cardRows, installedNpu, curatedManagedIds, npu.inBuild, npu.available, hubBreakdown]);

  return (
    <KeyboardAwareScrollView style={styles.container} contentContainerStyle={styles.content}>
      <Text style={styles.notice}>
        Browsing or downloading a model is the only time LODNARB uses the network, and only when you tap. Everything else stays on your device.
      </Text>
      <View style={styles.deviceRow}>
        <Text style={styles.deviceText}>
          {caps?.deviceName ?? "Your device"}
          {caps?.totalRamMb ? ` · ${(caps.totalRamMb / 1024).toFixed(0)} GB RAM` : ""}
          {freeBytes != null ? ` · ${formatBytes(freeBytes)} free` : ""}
        </Text>
      </View>

      {error && (
        <TouchableOpacity style={styles.errorBanner} onPress={clearError} activeOpacity={0.8}>
          <Text style={styles.errorText}>{error}</Text>
          <Text style={styles.errorDismiss}>Tap to dismiss</Text>
        </TouchableOpacity>
      )}

      {runtimeFault && (
        <View style={[styles.errorBanner, { borderColor: colors.error, borderWidth: 1 }]}>
          {/* The fault is raised only when the engine still reported a
              session after the release, so this says "is", not "may be". A
              teardown that threw on its way out but did free the weights, and
              a database write that failed afterwards, are both errors and
              neither is a fault — they surface in the banner above. */}
          <Text style={styles.errorText}>
            The model is still loaded: unloading it failed ({runtimeFault}).
            Activating or deleting it is blocked until an unload succeeds.
          </Text>
          <TouchableOpacity
            style={[styles.btn, styles.btnOutline, { marginTop: spacing.sm, alignSelf: "flex-start" }]}
            onPress={handleUnload}
            disabled={unloading}
            activeOpacity={0.7}
          >
            <Text style={styles.btnOutlineText}>
              {unloading ? "Retrying unload…" : "Retry unload / clear fault"}
            </Text>
          </TouchableOpacity>
        </View>
      )}

      {/* Recommended catalog */}
      <NpuWindowCard offer />
      <Text style={styles.sectionTitle}>Recommended</Text>
      {CATALOG.map((m) => (
        <CatalogRow
          key={m.id}
          model={m}
          installed={cardRows.get(m.id)}
          progress={progress}
          fit={fitLabel(m.minRamMb, caps?.totalRamMb ?? null, m.sizeBytesApprox, freeBytes)}
          onDownload={() => startCatalogDownload(m)}
          onActivate={activate}
          onUnload={handleUnload}
          onCancel={cancel}
          onRemove={confirmRemove}
          onVerify={verify}
        />
      ))}

      <ComputeChooser
        visible={!!laneFor}
        title={laneFor ? `Download ${laneFor.displayName}` : ""}
        lines={laneFor ? downloadChooserLines(laneFor) : []}
        options={laneFor ? downloadLaneOptions(genieXOffersForQuant(laneFor.quant), genieXRuntimeState(npu)) : []}
        confirmLabel="Download"
        onCancel={() => setLaneFor(null)}
        onConfirm={(key) => {
          const entry = laneFor;
          setLaneFor(null);
          const lane = laneForKey(key);
          if (entry && lane) void downloadFromCatalog(entry, lane);
        }}
        testID="catalog-lane-chooser"
      />

      {/* Qualcomm NPU.
          A whole separate section rather than another row in Recommended, and
          the reason is not cosmetic: the two Qwen3 4B entries are the same
          model in two incompatible artifacts, and a user who cannot tell them
          apart will delete the wrong one. This section states the backend, the
          chipset and the quantization on every card, and appears at all only
          on hardware that can run it. */}
      <NpuSection
        npu={npu}
        hub={npuHub}
        availability={qwenAvailability}
        errors={npuInstallErrors}
        onCheckHub={refreshHub}
        onImport={importLocalBundle}
        catalog={npuCatalog}
        installedFor={installedCuratedNpu}
        progress={progress}
        onInstall={installNpuModel}
        onActivate={activate}
        onUnload={handleUnload}
        onCancel={cancel}
        onRemove={confirmRemove}
        onVerify={verify}
      />

      {/* Qualcomm's own catalogue. Rendered only where the runtime works,
          because a list of NPU bundles is meaningless on a device that cannot
          load one. */}
      {npu.inBuild && npu.available && (
        <HubCatalogSection
          hub={npuHub}
          soc={npu.soc}
          breakdown={hubBreakdown}
          installed={installedNpu}
          managedByCurated={curatedManagedIds}
          progress={progress}
          errors={npuInstallErrors}
          onRefresh={refreshHub}
          onInstall={installHubModel}
          onActivate={activate}
          onUnload={handleUnload}
          onCancel={cancel}
          onRemove={confirmRemove}
          onVerify={verify}
        />
      )}

      {installedNpuRows.length > 0 && (
        <>
          <Text style={styles.sectionTitle}>Installed NPU models</Text>
          {installedNpuRows.map((m) => (
            <InstalledRow
              key={m.id}
              model={m}
              progress={progress[m.id]}
              onActivate={activate}
              onUnload={handleUnload}
              onCancel={cancel}
              onRemove={confirmRemove}
              onVerify={verify}
            />
          ))}
        </>
      )}

      {/* Installed (non-catalog, e.g. imported or ad-hoc HF) */}
      {installed.filter(listedAsInstalled).length > 0 && (
        <>
          <Text style={styles.sectionTitle}>Installed</Text>
          {installed
            .filter(listedAsInstalled)
            .map((m) => (
              <InstalledRow
                key={m.id}
                model={m}
                progress={progress[m.id]}
                onActivate={activate}
                onUnload={handleUnload}
                onCancel={cancel}
                onRemove={confirmRemove}
                onVerify={verify}
              />
            ))}
        </>
      )}

      {/* Add from HuggingFace */}
      <BigMoeDenseSwitch />
      <BigMoeWaitLimit />
      <Text style={styles.sectionTitle}>Add from HuggingFace</Text>
      <AddFromHuggingFace onDownload={downloadFromRepo} />

      <Text style={styles.sectionTitle}>{t("models.address.title")}</Text>
      <AddFromAddress onDownload={(file, choice) => void downloadFromAddress(file, choice)} />

      {/* Import local file */}
      <Text style={styles.sectionTitle}>Import local file</Text>
      <View style={styles.card}>
        <Text style={styles.rowDesc}>
          {t("models.import.about")}
        </Text>
        <TextInput
          style={[styles.hfInput, { marginTop: spacing.md }]}
          value={importChecksum}
          onChangeText={setImportChecksum}
          placeholder="Expected SHA-256 (optional)"
          placeholderTextColor={colors.textPlaceholder}
          autoCapitalize="none"
          autoCorrect={false}
        />
        <Text style={styles.rowHint}>
          Given one, the file must match it or nothing is imported. Left empty,
          LODNARB hashes the file at import and remembers it, so a later change is
          detectable. A `.sha256` next to the file is picked up automatically.
        </Text>
        {importing ? (
          <View style={{ marginTop: spacing.md }}>
            <Text style={styles.rowHint}>{t(`models.import.${importing.phase}`, { file: importing.name })}</Text>
            {importing.phase !== "finishing" && (
              <>
                <ProgressBar written={importing.bytesWritten} total={importing.bytesTotal} etaSeconds={importing.etaSeconds} />
                <TouchableOpacity style={[styles.btn, styles.btnOutline, { marginTop: spacing.sm, alignSelf: "flex-start" }]}
                  accessibilityRole="button" onPress={cancelImport} activeOpacity={0.7}>
                  <Text style={styles.btnOutlineText}>{t("models.import.cancel")}</Text>
                </TouchableOpacity>
              </>
            )}
          </View>
        ) : (
        <TouchableOpacity
          style={[styles.btn, styles.btnOutline, { marginTop: spacing.md, alignSelf: "flex-start" }]}
          onPress={handleImport}
          disabled={busy}
          activeOpacity={0.7}
        >
          {busy ? (
            <ActivityIndicator size="small" color={colors.accent} />
          ) : (
            <Text style={styles.btnOutlineText}>Choose .gguf file</Text>
          )}
        </TouchableOpacity>
        )}
      </View>

      {/* Import Qualcomm NPU bundle — independent of any catalog card, because
          the case it exists for is a bundle no card describes: Qualcomm can
          delist a target while an already-exported bundle for it stays valid
          and usable. */}
      {npu.inBuild && (
        <>
          <Text style={styles.sectionTitle}>Import Qualcomm NPU bundle</Text>
          <View style={styles.card}>
            <Text style={styles.rowDesc}>
              Import a local GenieX/QAIRT bundle ZIP. LODNARB verifies its runtime,
              target chipset, files and metadata before installing it.
            </Text>
            <Text style={styles.rowHint}>
              The model, precision and target are read from the archive&rsquo;s own
              exported file name. An imported bundle is installed alongside the
              others — it never replaces one.
            </Text>
            <TextInput
              style={[styles.hfInput, { marginTop: spacing.md }]}
              value={bundleChipset}
              onChangeText={setBundleChipset}
              placeholder="Target chipset (only if the file name omits it)"
              placeholderTextColor={colors.textPlaceholder}
              autoCapitalize="characters"
              autoCorrect={false}
            />
            <Text style={styles.rowHint}>
              Left empty, the file name decides. Either way the target must match
              this device{npu.soc ? ` (${npu.soc})` : ""} — an NPU bundle built
              for another chipset is refused, not run slowly.
            </Text>
            {/* The one deliberate exception, and only for a file already on
                this phone: a bundle exported for a near-identical target
                (an "-AD"/"For Galaxy" variant of this very chipset) that the
                runtime's table does not declare equivalent. The bundle's own
                declared target is kept exactly as it is — nothing is renamed
                to match this device — and a load the runtime refuses still
                fails with the runtime's own error. */}
            <View style={[styles.toggleRow, { marginTop: spacing.md }]}>
              <View style={styles.toggleInfo}>
                <Text style={styles.rowDesc}>Try anyway on a chipset mismatch</Text>
                <Text style={styles.rowHint}>
                  Local imports only. Keeps the bundle&rsquo;s declared target and
                  marks the model as an override. The bundle must still say what
                  it was built for, and QAIRT may still refuse to load it.
                </Text>
              </View>
              <Switch
                value={bundleTryAnyway}
                onValueChange={setBundleTryAnyway}
                trackColor={{ false: colors.disabled, true: colors.accent }}
              />
            </View>
            {bundleNotice && <Text style={styles.rowError}>{bundleNotice}</Text>}
            <TouchableOpacity
              style={[styles.btn, styles.btnOutline, { marginTop: spacing.md, alignSelf: "flex-start" }]}
              onPress={importLocalBundle}
              disabled={!npu.available}
              activeOpacity={0.7}
            >
              <Text style={styles.btnOutlineText}>Choose NPU bundle</Text>
            </TouchableOpacity>
          </View>
        </>
      )}
    </KeyboardAwareScrollView>
  );
}

/** What the download chooser says before the user picks a runtime. Pure. */
function downloadChooserLines(m: CatalogModel): string[] {
  return [
    `Choose how ${m.displayName} will run. The file is downloaded once either way.`,
    "llama.cpp runs it on the CPU with llama.rn.",
    "GenieX llama.cpp runs the same file with Qualcomm's runtime, on the compute mode you choose. " +
      "It is downloaded as a llama.cpp model and, once verified, registered for GenieX — no second download.",
    m.strictFile
      ? `Quantization: ${m.quant}. Only the exact file ${m.preferredFile}, with the SHA-256 HuggingFace publishes for it, is downloaded, and its own GGUF metadata must declare ${m.quant}.`
      : `Quantization: ${m.quant}.`,
    "Every GenieX mode is experimental until it has generated successfully on this device. Nothing falls back to another runtime automatically.",
  ];
}

function fitStyle(level: FitLabel["level"]) {
  switch (level) {
    case "ok":
      return styles.fitOk;
    case "tight":
      return styles.fitTight;
    case "insufficient":
      return styles.fitBad;
    default:
      return styles.fitUnknown;
  }
}

/**
 * The one control that stops a download, and the one place that says a stop has
 * been ASKED FOR but not yet finished.
 *
 * Those are two different moments and the screen used to show only the first
 * one — which is to say, neither. On device: tap Cancel, nothing changes, tap
 * it four more times, and about thirty seconds later "Download canceled"
 * appears. GenieX unwinds a pull at its own pace and cannot be hurried; what it
 * cannot do is stay silent about it.
 *
 * Reads `npuCanceling` from the store rather than taking a prop, for the same
 * reason ActivateControl reads `activating`: every card that can start a
 * download can cancel one, and a flag threaded through four call sites is four
 * chances to forget it.
 */
function CancelControl({ id, onCancel }: { id: string; onCancel: (id: string) => void }) {
  const canceling = useModelStore((s) => s.npuCanceling[id] === true);
  return (
    <TouchableOpacity
      style={[styles.btn, styles.btnOutline, canceling && styles.btnDisabled]}
      onPress={() => onCancel(id)}
      disabled={canceling}
      activeOpacity={0.7}
    >
      <Text style={styles.btnOutlineText}>
        {canceling ? "Canceling…" : "Cancel"}
      </Text>
    </TouchableOpacity>
  );
}

/**
 * Download progress, or — while an automatic retry is waiting — the retry
 * instead of it.
 *
 * Not both, and never a bar on top of a retry line. When a pull fails the last
 * byte count it reported is stale and nothing is transferring; a bar frozen at
 * 97% reads as a hung download rather than a waiting one, and the whole point
 * of saying "Retrying 2 of 3" is that the user can tell those apart. The bar
 * returns the moment the next attempt starts, because the retry field is
 * cleared then.
 */
function ProgressBar({
  written,
  total,
  etaSeconds,
  retry,
  rowId,
}: {
  written: number;
  total: number;
  etaSeconds: number | null;
  retry?: RetryState;
  /** The registry row, so this can ask the store whether it is being canceled. */
  rowId?: string;
}) {
  // Read here rather than threaded through four call sites, same reasoning as
  // CancelControl. A `useModelStore` selector with no row id is a constant.
  const canceling = useModelStore((s) => (rowId ? s.npuCanceling[rowId] === true : false));
  if (canceling) {
    // No bar, and no byte count. Nothing is being written any more, and a bar
    // sitting still is exactly what made the first tap look ignored.
    return (
      <View style={styles.progressContainer}>
        <Text style={styles.retryText}>Canceling…</Text>
        <Text style={styles.retryReason}>
          Waiting for the Qualcomm runtime to stop the download. This can take
          up to a minute.
        </Text>
      </View>
    );
  }
  if (retry) {
    return (
      <View style={styles.progressContainer}>
        <Text style={styles.retryText}>{describeRetry(retry)}</Text>
        {/* The runtime's own words for what went wrong, kept: a retry that
            hid the reason would make a repeating failure unreadable. */}
        <Text style={styles.retryReason} numberOfLines={2}>
          {retry.reason}
        </Text>
      </View>
    );
  }
  const pct = percent(written, total);
  return (
    <View style={styles.progressContainer}>
      <View style={styles.progressTrack}>
        <View style={[styles.progressFill, { width: `${pct}%` }]} />
      </View>
      <Text style={styles.progressText}>
        {total > 0 ? `${formatBytes(written)} / ${formatBytes(total)} · ${Math.round(pct)}%` : formatBytes(written)}
        {etaSeconds != null && etaSeconds > 0 ? ` · ${formatDuration(etaSeconds)} left` : ""}
      </Text>
    </View>
  );
}

/**
 * The one control that starts a model activation, and the one place that says
 * what an activation is doing.
 *
 * It reads `activating` from the store rather than taking it as a prop, and
 * that is the point rather than a shortcut: the load belongs to the store, not
 * to this screen. A card unmounted mid-load — the user leaves Models and comes
 * back during the ~14 s a QAIRT session takes to build — re-renders straight
 * back into "Loading model…", because none of the pending state was ever held
 * in a component.
 */
function ActivateControl({
  model,
  onActivate,
  onUnload,
}: {
  model: InstalledModel;
  onActivate: (id: string) => void;
  onUnload?: () => void;
}) {
  const activating = useModelStore((s) => s.activating);
  const unloading = useModelStore((s) => s.unloading);
  const runtimeFault = useModelStore((s) => s.runtimeFault);
  const use = useWithMemoryQuestion(model, () => onActivate(model.id));

  // This model is loading. Its own state is the only thing worth saying, even
  // on a row that is already active.
  if (activating === model.id) {
    return (
      <View style={[styles.btn, styles.btnPrimary, styles.btnBusy]}>
        <ActivityIndicator size="small" color="#fff" />
        {/* A spinner, never a percentage. GenieX reports no progress at all
            while it creates a model, so a bar here would be a number LODNARB
            made up — and a made-up bar that sits still reads as a hang. */}
        <Text style={styles.btnPrimaryText}>Loading model…</Text>
      </View>
    );
  }
  // Selected, but this app has no engine for it: nothing is loaded, and nothing can be.
  if (missingEngine(model)) return null;
  if (model.isActive) {
    if (unloading) {
      return (
        <View style={[styles.btn, styles.btnOutline, styles.btnBusy]}>
          <ActivityIndicator size="small" color={colors.accent} />
          <Text style={styles.btnOutlineText}>Unloading…</Text>
        </View>
      );
    }
    return (
      <>
        <View style={[styles.btn, styles.btnActive]}>
          <Text style={styles.btnActiveText}>● Active</Text>
        </View>
        {onUnload && (
          <TouchableOpacity
            style={[styles.btn, styles.btnOutline, activating !== null && styles.btnBlocked]}
            onPress={onUnload}
            disabled={activating !== null}
            activeOpacity={0.7}
          >
            <Text style={styles.btnOutlineText}>Unload</Text>
          </TouchableOpacity>
        )}
      </>
    );
  }
  if (!canActivateHere(model).ok) return null;
  // Another model is loading, an unload is running, or the runtime is in a fault state:
  // the store would refuse this tap anyway, so the button says so before it is pressed instead of after.
  const blocked = activating !== null || unloading || Boolean(runtimeFault);
  return (
    <TouchableOpacity
      style={[styles.btn, styles.btnPrimary, blocked && styles.btnBlocked]}
      onPress={use}
      disabled={blocked}
      activeOpacity={0.7}
    >
      <Text style={styles.btnPrimaryText}>Use this model</Text>
    </TouchableOpacity>
  );
}

/** Why the last activation of this row failed, in the backend's own words. */
function ActivationError({ modelId }: { modelId: string }) {
  const message = useModelStore((s) => s.activationErrors[modelId]);
  if (!message) return null;
  return <Text style={styles.rowError}>{message}</Text>;
}

function CatalogRow({
  model,
  installed,
  progress,
  fit,
  onDownload,
  onActivate,
  onUnload,
  onCancel,
  onRemove,
  onVerify,
}: {
  model: CatalogModel;
  installed: InstalledModel | undefined;
  progress: Record<string, DownloadProgress>;
  fit: FitLabel;
  onDownload: () => void;
  onActivate: (id: string) => void;
  onUnload: () => void;
  onCancel: (id: string) => void;
  onRemove: (m: InstalledModel) => void;
  onVerify: (m: InstalledModel) => void;
}) {
  const prog = installed ? progress[installed.id] : undefined;
  const downloading = prog?.status === "downloading";
  const activation = installed ? canActivateHere(installed) : null;
  const continueDownload = useModelStore((s) => s.continueDownload);
  // Verify and Delete both move or re-read the file a load is using. They go
  // away for as long as that load is running rather than failing underneath it.
  const loading = useModelStore((s) => s.activating) === installed?.id;
  const unloading = useModelStore((s) => s.unloading);

  return (
    <View style={[styles.card, installed?.isActive && styles.cardActive]}>
      <View style={styles.rowHeader}>
        <ModelName style={styles.rowTitle} name={model.displayName} />
        <Text style={styles.rowMeta}>
          {model.quant} · {formatBytes(model.sizeBytesApprox)}
        </Text>
      </View>
      <Text style={styles.rowDesc}>{model.description}</Text>
      <View style={styles.fitRow}>
        {fit.text !== "" && (
          <Text style={[styles.fitBadge, fitStyle(fit.level)]}>{fit.text}</Text>
        )}
        <Text style={styles.rowHint}>
          ~{Math.round(model.minRamMb / 1024)} GB RAM · {model.license}
        </Text>
      </View>

      {installed && !downloading && (
        <>
          <Provenance model={installed} />
          <Thinking model={installed} />
        </>
      )}
      {/* Why a downloaded model can't be selected. Without this the row simply
          lost its button and the only visible difference was a trust label —
          which is not the reason, and looked like it was. */}
      {installed && !downloading && activation && !activation.ok && (
        <Text style={styles.rowError}>{isUnfinishedDownload(installed) ? t("models.download.stopped") : activation.message}</Text>
      )}
      {installed && <ActivationError modelId={installed.id} />}
      {/* G22-M1: a catalog download is the commonest installed GGUF, and this
          card — not InstalledRow — is the only place it is drawn. Without this
          line the action existed only for imports and ad-hoc HF downloads. */}
      {installed && !downloading && <GenieXAlternateAction model={installed} />}
      {installed && !downloading && <MemoryFit model={installed} />}
      {installed && !downloading && <ComputeCard model={installed} />}
      {installed && !downloading && <BigMoeCard model={installed} />}
      {installed && !downloading && <BigMoeAction model={installed} />}

      {downloading && prog && (
        <ProgressBar
          written={prog.bytesWritten}
          total={prog.bytesTotal}
          etaSeconds={prog.etaSeconds}
          retry={prog.retry}
          rowId={installed?.id}
        />
      )}

      <View style={styles.btnRow}>
        {!installed && (
          <TouchableOpacity style={[styles.btn, styles.btnPrimary]} onPress={onDownload} activeOpacity={0.7}>
            <Text style={styles.btnPrimaryText}>Download</Text>
          </TouchableOpacity>
        )}
        {installed && !downloading && isUnfinishedDownload(installed) && (
          <TouchableOpacity style={[styles.btn, styles.btnPrimary]} onPress={() => void continueDownload(installed.id)} activeOpacity={0.7}>
            <Text style={styles.btnPrimaryText}>{t("models.download.continue")}</Text>
          </TouchableOpacity>
        )}
        {downloading && installed && (
          <CancelControl id={installed.id} onCancel={onCancel} />
        )}
        {installed && <ActivateControl model={installed} onActivate={onActivate} onUnload={onUnload} />}
        {installed && !downloading && !loading && !unloading && !isUnfinishedDownload(installed) && canVerify(installed) && (
          <TouchableOpacity style={[styles.btn, styles.btnOutline]} onPress={() => onVerify(installed)} activeOpacity={0.7}>
            <Text style={styles.btnOutlineText}>Verify</Text>
          </TouchableOpacity>
        )}
        {installed && !downloading && !loading && !unloading && (
          <TouchableOpacity style={[styles.btn, styles.btnGhost]} onPress={() => onRemove(installed)} activeOpacity={0.7}>
            <Text style={styles.btnGhostText}>Delete</Text>
          </TouchableOpacity>
        )}
      </View>
    </View>
  );
}

/**
 * A model's thinking capability: the compact badge, then the evidence.
 *
 * Both halves come from one resolved report, so the badge and the sentence
 * under it can never describe different conclusions. The detail line is shown
 * for ALL FOUR states — including the two that get no badge — because it is
 * the place with room for the qualifier that makes "No thinking mode" and
 * "unknown" honest rather than a verdict.
 *
 * The observation is looked up by ARTIFACT SCOPE, which is what keeps a row
 * whose bytes were replaced from inheriting a reasoning block that a different
 * file produced.
 */
function Thinking({ model }: { model: InstalledModel }) {
  // Tolerant of an absent map on purpose: this is a diagnostics line, and the
  // whole Models screen must not fail to render because one evidence read did.
  const observations = useModelStore((s) => s.thinkingObservations) ?? {};
  const setThinkingPreference = useModelStore((s) => s.setThinkingPreference);
  const [prefError, setPrefError] = useState<string | null>(null);
  const report = useMemo(
    () => thinkingCapabilityFor(model, model.thinking,
      observations[thinkingScopeKey(model) ?? ""] ?? null,
      // Which published model this artifact is, from provenance the publisher
      // wrote. It is what gives a QAIRT bundle with no readable template an
      // answer, and what stops a repacked hybrid template claiming a reasoning
      // channel its variant does not have.
      upstreamVariantEvidence(model, model.thinking?.provenance)),
    [model, observations],
  );
  const control = useMemo(
    () => thinkingSwitchControl(report, model.backend),
    [report, model.backend],
  );
  const choose = (next: ThinkingPreference) => {
    setPrefError(null);
    void setThinkingPreference(model.id, next).catch((err: unknown) =>
      setPrefError(`Could not save the reasoning setting: ${String(err)}`),
    );
  };
  // An embedding model has no chat format, so it has no thinking mode to have
  // or lack. "Thinking mode unknown" there is a sentence about a question that
  // does not apply.
  if (model.role === "embedding") return null;
  return (
    <>
      {report.capability !== "UNKNOWN" && (
        <View style={styles.fitRow}>
          <ThinkingBadge report={report} backend={model.backend} />
        </View>
      )}
      <Text style={styles.rowHint} selectable>
        {describeThinkingCapability(report, model.backend)}
      </Text>
      {/* Renders only where the switch can reach the model AND the lane can
          attest what the runtime did with it: see `thinkingSwitchControl`. A
          thinking-only model gets no fake disable, a model that is switchable
          upstream but whose artifact exposed no template gets no control it
          cannot honour, and an unattested lane gets none either — a value
          being passed in is not a control the user can rely on. */}
      <ThinkingSwitch
        control={control}
        preference={model.thinkingPreference}
        onChange={choose}
      />
      {prefError && <Text style={styles.rowError}>{prefError}</Text>}
    </>
  );
}

/**
 * What is actually known about a model's bytes, in three lines.
 *
 * One line could not do it. The single label this replaces put "verified
 * against a repository digest" and "we have no digest at all" on the same
 * footing as claims — one sentence each, same styling — and the weakest of
 * them, "No checksum on record", read as a verdict on the model rather than a
 * statement about a missing EXTERNAL digest. A locally imported GGUF is the
 * case where that reading is both most likely and most wrong: there is no
 * source digest for one and there never can be, so the sentence described a
 * permanent, unavoidable condition as though it were a fault.
 *
 * Splitting source / integrity / authenticity fixes that by making the
 * authenticity line say "Not independently verified" explicitly, for almost
 * everything — at which point it stops reading as this particular model's
 * problem, which is exactly what it is not.
 *
 * The wording lives in lib/models/integrity.ts so it is testable; this draws it.
 */
function Provenance({ model }: { model: InstalledModel }) {
  const p = describeProvenance(model);
  return (
    <>
      <Text style={styles.rowHint}>Source: {p.source}</Text>
      <Text style={styles.rowHint}>Integrity: {p.integrity}</Text>
      <Text style={styles.rowHint}>Authenticity: {p.authenticity}</Text>
    </>
  );
}

/** Complete installed management, independent of acquisition availability.
 * Every NPU card claiming an installed row must render this control set.
 * Lifecycle gates still hide/block actions during downloads, loads or unloads.
 */
function InstalledActions({
  model, downloading, onActivate, onUnload, onCancel, onRemove, onVerify,
}: {
  model: InstalledModel;
  downloading: boolean;
  onActivate: (id: string) => void;
  onUnload: () => void;
  onCancel: (id: string) => void;
  onRemove: (m: InstalledModel) => void;
  onVerify: (m: InstalledModel) => void;
}) {
  const loading = useModelStore((s) => s.activating) === model.id;
  const continueDownload = useModelStore((s) => s.continueDownload);
  const unloading = useModelStore((s) => s.unloading);
  return (
    <View style={styles.btnRow}>
      {!downloading && isUnfinishedDownload(model) && (
        <TouchableOpacity style={[styles.btn, styles.btnPrimary]} onPress={() => void continueDownload(model.id)} activeOpacity={0.7}>
          <Text style={styles.btnPrimaryText}>{t("models.download.continue")}</Text>
        </TouchableOpacity>
      )}
      {downloading && <CancelControl id={model.id} onCancel={onCancel} />}
      <ActivateControl model={model} onActivate={onActivate} onUnload={onUnload} />
      {!downloading && !loading && !unloading && !missingEngine(model) && !isUnfinishedDownload(model) && canVerify(model) && (
        <TouchableOpacity style={[styles.btn, styles.btnOutline]} onPress={() => onVerify(model)} activeOpacity={0.7}>
          <Text style={styles.btnOutlineText}>Verify</Text>
        </TouchableOpacity>
      )}
      {!downloading && !loading && !unloading && (
        <TouchableOpacity style={[styles.btn, styles.btnGhost]} onPress={() => onRemove(model)} activeOpacity={0.7}>
          <Text style={styles.btnGhostText}>Delete</Text>
        </TouchableOpacity>
      )}
    </View>
  );
}

function InstalledRow({
  model,
  progress,
  onActivate,
  onUnload,
  onCancel,
  onRemove,
  onVerify,
}: {
  model: InstalledModel;
  progress?: DownloadProgress;
  onActivate: (id: string) => void;
  onUnload: () => void;
  onCancel: (id: string) => void;
  onRemove: (m: InstalledModel) => void;
  onVerify: (m: InstalledModel) => void;
}) {
  const downloading = progress?.status === "downloading";
  const activation = canActivateHere(model);
  return (
    <View style={[styles.card, model.isActive && styles.cardActive]}>
      <View style={styles.rowHeader}>
        <ModelName style={styles.rowTitle} name={model.displayName} />
        <Text style={styles.rowMeta}>{formatBytes(model.sizeBytes)}</Text>
      </View>
      {isNpuModel(model) && (
        <>
          <Text style={styles.rowHint}>Backend: Qualcomm Hexagon NPU · {model.artifact}</Text>
          <Text style={styles.rowHint}>Target: {model.targetSoc ?? "not recorded"}</Text>
          <Text style={styles.rowHint}>Quantization: {model.quant ?? "not recorded"}</Text>
          <Text style={styles.rowHint}>Manager key: {model.runtimeModelName ?? "not recorded"}</Text>
          <Text style={styles.rowHint}>
            Chipset override: {model.chipsetOverride ? "recorded for local import" : "none"}
          </Text>
        </>
      )}
      {/* Mid-download the repo is all that can honestly be said: the bytes are
          still arriving, so no claim about them is meaningful yet. Once they
          have landed, Provenance says where they came from and what is known. */}
      {downloading && model.hfRepo && (
        <Text style={styles.rowHint}>{model.hfRepo}</Text>
      )}
      {!downloading && <Provenance model={model} />}
      {!downloading && <Thinking model={model} />}
      {!downloading && <GenieXAlternateFacts model={model} />}
      {!downloading && !missingEngine(model) && <GenieXComputeSelector model={model} />}
      {!downloading && <GenieXAlternateAction model={model} />}
      {!downloading && <MemoryFit model={model} />}
      {!downloading && <ComputeCard model={model} />}
      {!downloading && <BigMoeCard model={model} />}
      {!downloading && <ContextCard model={model} />}
      {!downloading && <BigMoeAction model={model} />}
      {!downloading && <GgufReplacement model={model} onRemove={onRemove} />}
      {!downloading && !activation.ok && (
        <Text style={styles.rowError}>{isUnfinishedDownload(model) ? t("models.download.stopped") : activation.message}</Text>
      )}
      <ActivationError modelId={model.id} />

      {downloading && progress && (
        <ProgressBar
          written={progress.bytesWritten}
          total={progress.bytesTotal}
          etaSeconds={progress.etaSeconds}
          retry={progress.retry}
          rowId={model.id}
        />
      )}

      <InstalledActions model={model} downloading={downloading}
        onActivate={onActivate} onUnload={onUnload} onCancel={onCancel}
        onRemove={onRemove} onVerify={onVerify} />
    </View>
  );
}

/**
 * The Qualcomm NPU section.
 *
 * Shows one of three things, never a blank space:
 *   - nothing at all, on a build with no NPU bridge in it. There is no point
 *     telling a user about hardware this APK cannot reach.
 *   - a plain explanation, when the bridge is present but the runtime did not
 *     start here — including the runtime's OWN words for why, because
 *     "unavailable" is not a thing anyone can act on.
 *   - the curated entries for this exact chipset.
 */
function NpuSection({
  npu,
  hub,
  availability,
  errors,
  catalog,
  installedFor,
  progress,
  onCheckHub,
  onImport,
  onInstall,
  onActivate,
  onUnload,
  onCancel,
  onRemove,
  onVerify,
}: {
  npu: NpuStatus;
  hub: HubState;
  availability: HubAvailability;
  errors: Record<string, string>;
  catalog: NpuCatalogModel[];
  installedFor: (entry: NpuCatalogModel) => InstalledModel | undefined;
  progress: Record<string, DownloadProgress>;
  onCheckHub: () => void;
  // Takes NO model. A local ZIP's identity comes from the archive, never from
  // the card it was launched from — see importLocalBundle.
  onImport: () => void;
  onInstall: (m: NpuCatalogModel) => void;
  onActivate: (id: string) => void;
  onUnload: () => void;
  onCancel: (id: string) => void;
  onRemove: (m: InstalledModel) => void;
  onVerify: (m: InstalledModel) => void;
}) {
  if (!npu.inBuild) return null;

  return (
    <>
      <Text style={styles.sectionTitle}>Qualcomm NPU</Text>
      {!npu.available ? (
        <View style={styles.card}>
          <Text style={styles.rowDesc}>
            This build can use the Hexagon NPU, but the runtime did not start on
            this device.
          </Text>
          {npu.reason && <Text style={styles.rowError}>{npu.reason}</Text>}
          <Text style={styles.rowHint}>
            Everything still runs on llama.cpp, exactly as before.
          </Text>
        </View>
      ) : catalog.length === 0 ? (
        <View style={styles.card}>
          <Text style={styles.rowDesc}>
            The Hexagon runtime is ready
            {npu.runtimeVersion ? ` (QAIRT ${npu.runtimeVersion})` : ""}, but
            LODNARB has no NPU model compiled for{" "}
            {npu.soc ?? "this device's chipset"} yet.
          </Text>
          <Text style={styles.rowHint}>
            An NPU model is compiled ahead of time for one chipset. It is not
            slower on another — it does not run at all, which is why one is
            never offered speculatively.
          </Text>
        </View>
      ) : (
        <>
          {/* LODNARB's preferred model keeps its card whatever the hub says —
              it is a recommendation, not an offer. The Hub answer only
              controls acquisition; installed management needs no Hub offer. */}
          {catalog.map((m) => {
          const row = installedFor(m);
          const prog = row ? progress[row.id] : undefined;
          const downloading = prog?.status === "downloading" || row?.state === "downloading";
          const activation = row ? canActivateHere(row) : null;
          return (
            <View key={m.id} style={[styles.card, row?.isActive && styles.cardActive]}>
              <View style={styles.rowHeader}>
                <ModelName style={styles.rowTitle} name={m.displayName} />
                <Text style={styles.rowMeta}>
                  {formatBytes(row && row.sizeBytes > 0 ? row.sizeBytes : m.sizeBytesApprox)}
                  {row && row.sizeBytes > 0 ? "" : " approx."}
                </Text>
              </View>
              {/* The three facts that distinguish this from the GGUF entry of
                  the same model. Spelled out on the card rather than hidden
                  behind a badge, because mixing them up is the expensive
                  mistake here. */}
              <Text style={styles.rowHint}>Backend: Qualcomm Hexagon NPU</Text>
              <Text style={styles.rowHint}>
                Target: {m.targetSoc} ({m.socName})
              </Text>
              <Text style={styles.rowHint}>
                Quantization: {m.precision ?? "as published"}
              </Text>
              <Text style={styles.rowDesc}>{m.description}</Text>
              <Text style={styles.rowHint}>
                ~{Math.round(m.minRamMb / 1024)} GB RAM · {m.license}
              </Text>

              {/* LODNARB's recommendation, stated as one. It stays on the card
                  whether or not Qualcomm currently ships it. */}
              <Text style={styles.rowHint}>LODNARB&rsquo;s preferred NPU model</Text>

              {row && !downloading && (
                <>
                  <Provenance model={row} />
                  {/* The same line the GGUF entry and an imported bundle get.
                      Without it this card was the one representation of a
                      model that said nothing about its reasoning channel,
                      while the other two said "No thinking mode" — and three
                      packagings of one upstream model must not disagree about
                      a property of the model. */}
                  <Thinking model={row} />
                </>
              )}
              {row && !downloading && activation && !activation.ok && (
                <Text style={styles.rowError}>{activation.message}</Text>
              )}
              {row && <ActivationError modelId={row.id} />}

              {/* The hub's verdict on THIS model, in words. `absent` carries a
                  timestamp because it is a claim about a moment, never about
                  the future — Qualcomm can publish at any time. */}
              {!row && availability.status === "absent" && (
                <Text style={styles.rowError}>
                  Not currently available from Qualcomm Hub
                  {availability.cached ? " (as of a cached check" : " (checked"}{" "}
                  {new Date(availability.checkedAt).toLocaleString()})
                </Text>
              )}
              {!row && availability.status === "unchecked" && (
                <Text style={styles.rowHint}>
                  Check the hub to see whether Qualcomm is publishing this model
                  for {m.targetSoc} right now.
                </Text>
              )}
              {errors[m.id] && <Text style={styles.rowError}>{errors[m.id]}</Text>}

              {downloading && prog && (
                <ProgressBar
                  written={prog.bytesWritten}
                  total={prog.bytesTotal}
                  etaSeconds={prog.etaSeconds}
                  retry={prog.retry}
                  rowId={row?.id}
                />
              )}
              {downloading && !prog && (
                <Text style={styles.rowHint}>Starting download…</Text>
              )}

              {!row && <View style={styles.btnRow}>
                {/* Install appears only when the hub has SAID it can work.
                    Leaving a known-doomed button active after a successful
                    check is how a user spends a progress bar to learn what the
                    app already knew. */}
                {!row && availability.status === "listed" && (
                  <TouchableOpacity
                    style={[styles.btn, styles.btnPrimary]}
                    onPress={() => onInstall(m)}
                    activeOpacity={0.7}
                  >
                    <Text style={styles.btnPrimaryText}>Install</Text>
                  </TouchableOpacity>
                )}
                {/* Before any answer exists, checking IS the primary action. */}
                {!row && availability.status === "unchecked" && (
                  <TouchableOpacity
                    style={[styles.btn, styles.btnPrimary, hub.checking && styles.btnDisabled]}
                    onPress={onCheckHub}
                    disabled={hub.checking}
                    activeOpacity={0.7}
                  >
                    <Text style={styles.btnPrimaryText}>Check hub</Text>
                  </TouchableOpacity>
                )}
                {!row && availability.status === "absent" && (
                  <TouchableOpacity
                    style={[styles.btn, styles.btnOutline]}
                    onPress={onCheckHub}
                    disabled={hub.checking}
                    activeOpacity={0.7}
                  >
                    <Text style={styles.btnOutlineText}>Check again</Text>
                  </TouchableOpacity>
                )}
                {/* Always offered. Whether Qualcomm has published this asset is
                    not something the user should have to discover by waiting
                    for a 404, and an exported bundle needs no hub at all. */}
                {!row && (
                  <TouchableOpacity
                    style={[styles.btn, styles.btnOutline]}
                    onPress={onImport}
                    activeOpacity={0.7}
                  >
                    <Text style={styles.btnOutlineText}>Import bundle</Text>
                  </TouchableOpacity>
                )}
              </View>}
              {row && <InstalledActions model={row} downloading={downloading}
                onActivate={onActivate} onUnload={onUnload} onCancel={onCancel}
                onRemove={onRemove} onVerify={onVerify} />}
            </View>
          );
          })}
        </>
      )}
    </>
  );
}

/**
 * Qualcomm's own catalogue, rendered.
 *
 * The list is NOT hard-coded and must never become so: it is whatever
 * `listHubModels()` returned, filtered to this device through the same
 * canonical chipset machinery the load-time guard uses. Qualcomm publishes and
 * unpublishes; a copy of their list kept here would be wrong on a schedule we
 * do not control, which is exactly how the Qwen card ended up promising a
 * download that could only 404.
 *
 * Only facts the PUBLIC GenieX API actually returns are shown. `HubModel`
 * carries a name, a model type and a chipset list — so there is no size and no
 * precision on these cards, because inventing either would be worse than the
 * blank space.
 */
function HubCatalogSection({
  hub,
  soc,
  breakdown,
  installed,
  managedByCurated,
  progress,
  errors,
  onRefresh,
  onInstall,
  onActivate,
  onUnload,
  onCancel,
  onRemove,
  onVerify,
}: {
  hub: HubState;
  soc: string | null;
  breakdown: HubBreakdown | null;
  installed: (modelName: string) => InstalledModel | undefined;
  managedByCurated: ReadonlySet<string>;
  progress: Record<string, DownloadProgress>;
  errors: Record<string, string>;
  onRefresh: () => void;
  onInstall: (m: CompatibleHubModel) => void;
  onActivate: (id: string) => void;
  onUnload: () => void;
  onCancel: (id: string) => void;
  onRemove: (m: InstalledModel) => void;
  onVerify: (m: InstalledModel) => void;
}) {
  const snapshot = hub.snapshot;
  // Which of those the hub will actually hand over. Null until the cached
  // manifest has been read, and null means "unknown" — which is its own state
  // with its own control, never a download offer and never a refusal on no
  // evidence. See npu-pullability.ts.
  const pullReport = useModelStore((s) => s.npuPullability);
  const pullIndex = useMemo(() => pullabilityIndex(pullReport), [pullReport]);

  return (
    <>
      <View style={styles.card}>
        <View style={styles.rowHeader}>
          <Text style={styles.rowTitle}>Qualcomm Hub</Text>
          <Text style={styles.rowMeta}>
            {hub.checking
              ? "checking…"
              : snapshot
                ? `${snapshot.models.length} models`
                : "not checked"}
          </Text>
        </View>

        {snapshot && breakdown && (
          <>
            <Text style={styles.rowHint}>
              {breakdown.compatible.length} compatible with {soc ?? "this chipset"}
              {breakdown.otherChipsets > 0
                ? ` · ${breakdown.otherChipsets} for other chipsets`
                : ""}
              {/* Named on its own card below, never folded into a bare count —
                  the count this replaces hid five installable models. */}
              {breakdown.excluded.length > 0
                ? ` · ${breakdown.excluded.length} LODNARB cannot load`
                : ""}
            </Text>
            {/* "14 compatible" alone was a claim this screen could not support:
                four of those fourteen cannot be downloaded by anybody, because
                Qualcomm publishes no bundle for them. Split out rather than
                folded in, and only when the manifest has actually been read. */}
            <Text style={styles.rowHint}>
              {describePullabilityCounts(
                countPullability(
                  breakdown.compatible.map((c) => c.entry.name),
                  pullIndex,
                ),
              )}
            </Text>
          </>
        )}

        {/* The age of the answer, always. "Not listed" is a claim about a
            moment, never about the future — Qualcomm can publish at any time
            and the refresh below is how that gets noticed. */}
        {snapshot && (
          <Text style={styles.rowHint}>
            {snapshot.cached ? "Cached from " : "Checked "}
            {new Date(snapshot.checkedAt).toLocaleString()}
          </Text>
        )}

        {/* Kept beside the catalogue, not instead of it: a failed refresh must
            not cost the user the answer they already had. */}
        {hub.error && <Text style={styles.rowError}>{hub.error}</Text>}

        <TouchableOpacity
          style={[styles.btn, styles.btnOutline, { marginTop: spacing.sm }]}
          onPress={onRefresh}
          disabled={hub.checking}
          activeOpacity={0.7}
        >
          <Text style={styles.btnOutlineText}>
            {snapshot ? "Refresh hub" : "Check hub"}
          </Text>
        </TouchableOpacity>
      </View>

      {breakdown && breakdown.compatible.length === 0 && (
        <View style={styles.card}>
          <Text style={styles.rowDesc}>
            Qualcomm&rsquo;s hub lists nothing for {soc ?? "this chipset"} right now.
          </Text>
          <Text style={styles.rowHint}>
            This changes as Qualcomm publishes. You can also import a bundle you
            exported yourself.
          </Text>
        </View>
      )}

      {/* Named, not counted. These are for this silicon and the runtime would
          take them; it is LODNARB that has nowhere to put them, so the row says
          which type it was and leaves the model identifiable. */}
      {breakdown && breakdown.excluded.length > 0 && (
        <View style={styles.card}>
          <Text style={styles.rowTitle}>Listed, but LODNARB cannot load them</Text>
          <Text style={styles.rowHint}>
            Qualcomm lists these for {soc ?? "this chipset"}. This build has no
            wrapper for their model type, so they are not offered here.
          </Text>
          {breakdown.excluded.map((m) => (
            <Text key={m.entry.name} style={styles.rowHint}>
              {m.entry.name} — model type {m.modelType}
            </Text>
          ))}
        </View>
      )}

      {breakdown?.compatible.map((m) => {
        const row = installed(m.entry.name);
        const prog = row ? progress[row.id] : undefined;
        const downloading =
          prog?.status === "downloading" || row?.state === "downloading";
        const activation = row ? canActivateHere(row) : null;
        const error = errors[m.entry.name];
        // Derived once, rendered by name. See hubRowAction for why this is not
        // three inline comparisons.
        const action = hubRowAction(pullabilityOf(m.entry.name, pullIndex));
        return (
          <View
            key={m.entry.name}
            style={[styles.card, row?.isActive && styles.cardActive]}
          >
            <View style={styles.rowHeader}>
              <ModelName style={styles.rowTitle} name={hubModelLabel(m.entry.name)} />
              <Text style={styles.rowMeta}>
                {row && row.sizeBytes > 0 ? formatBytes(row.sizeBytes) : ""}
              </Text>
            </View>
            {/* The identifier that actually gets pulled, verbatim. The pretty
                name above is for reading; this is the fact. */}
            <Text style={styles.rowHint}>{m.entry.name}</Text>
            <Text style={styles.rowHint}>
              {m.entry.modelType} · Qualcomm Hexagon NPU
            </Text>
            {/* The one claim LODNARB can make about a vision bundle, made before
                the download rather than after it. The text half of these
                bundles is an ordinary Genie dialog — the vision encoder ships
                beside it and LODNARB does not drive it. See RUNNABLE_TYPES. */}
            {isVisionType(m.entry.modelType) && (
              <Text style={styles.rowHint}>
                Vision model. LODNARB loads the text half only, and that has not
                been verified on this device yet.
              </Text>
            )}
            {/* Both vocabularies, labelled, because they are not the same
                thing: the SoC id is what the pull and the compatibility guard
                use, the catalogue key is AI Hub's manifest metadata. */}
            <Text style={styles.rowHint}>Target: {m.canonicalSoc}</Text>
            <Text style={styles.rowHint}>
              Hub catalog key: {m.hubChipsetKey}
            </Text>
            {/* No quality ranking is offered or implied. Availability is the
                only claim the hub makes, so availability is the only claim
                repeated here. */}
            <Text style={styles.rowHint}>Available from Qualcomm Hub</Text>

            {error && <Text style={styles.rowError}>{error}</Text>}
            {row && !downloading && activation && !activation.ok && (
              <Text style={styles.rowError}>{activation.message}</Text>
            )}
            {row && <ActivationError modelId={row.id} />}

            {downloading && prog && (
              <ProgressBar
                written={prog.bytesWritten}
                total={prog.bytesTotal}
                etaSeconds={prog.etaSeconds}
                retry={prog.retry}
                rowId={row?.id}
              />
            )}
            {downloading && !prog && (
              <Text style={styles.rowHint}>Starting download…</Text>
            )}

            {/* Not hidden. It is compatible, the user may export it
                themselves, and Import bundle is right there. It just cannot be
                downloaded from here, and saying so beats an Install button
                that can only fail. */}
            {!row && action === "not-distributed" && (
              <Text style={styles.rowHint}>{NOT_DISTRIBUTED_EXPLANATION}</Text>
            )}
            {/* And the state that is neither. Nobody has established anything
                about this model yet, which is not the same as being able to
                download it — the sentence says so before the button does. */}
            {!row && action === "check-availability" && (
              <Text style={styles.rowHint}>{CHECK_AVAILABILITY_EXPLANATION}</Text>
            )}

            {!row && <View style={styles.btnRow}>
              {/* Every state names itself. There is no `!== something` here on
                  purpose: that test drew Install for "unknown" too. */}
              {!row && action === "install" && (
                <TouchableOpacity
                  style={[styles.btn, styles.btnPrimary]}
                  onPress={() => onInstall(m)}
                  activeOpacity={0.7}
                >
                  <Text style={styles.btnPrimaryText}>Install</Text>
                </TouchableOpacity>
              )}
              {!row && action === "check-availability" && (
                <TouchableOpacity
                  style={[styles.btn, styles.btnOutline]}
                  onPress={onRefresh}
                  disabled={hub.checking}
                  activeOpacity={0.7}
                >
                  <Text style={styles.btnOutlineText}>
                    {CHECK_AVAILABILITY_LABEL}
                  </Text>
                </TouchableOpacity>
              )}
              {!row && action === "not-distributed" && (
                <View style={[styles.btn, styles.btnDisabledSolid]}>
                  <Text style={styles.btnDisabledText}>{NOT_DISTRIBUTED_LABEL}</Text>
                </View>
              )}
            </View>}
            {row && managedByCurated.has(row.id) && (
              <Text style={styles.rowHint}>Manage this installed model in the Qualcomm NPU card above.</Text>
            )}
            {row && !managedByCurated.has(row.id) && <InstalledActions model={row} downloading={downloading}
              onActivate={onActivate} onUnload={onUnload} onCancel={onCancel}
              onRemove={onRemove} onVerify={onVerify} />}
          </View>
        );
      })}
    </>
  );
}

function AddFromHuggingFace({
  onDownload,
}: {
  onDownload: (repo: string, file: HfFile, displayName: string) => void;
}) {
  const [repo, setRepo] = useState("");
  const [files, setFiles] = useState<HfFile[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const browse = async () => {
    const trimmed = repo.trim();
    if (!trimmed.includes("/")) {
      setErr("Enter a repo id like 'Qwen/Qwen3-4B-GGUF'.");
      return;
    }
    setLoading(true);
    setErr(null);
    setFiles(null);
    try {
      const found = await listGgufFiles(trimmed);
      if (found.length === 0) setErr("No .gguf files in this repo.");
      setFiles(found);
    } catch (e) {
      const ex = e as Error & { code?: string };
      setErr(ex.code === "GATED" ? "This repo is gated (login required) — not supported yet." : ex.message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <View style={styles.card}>
      <Text style={styles.rowDesc}>
        Paste any public HuggingFace GGUF repo to list its files and download the quant you want.
      </Text>
      <View style={styles.hfInputRow}>
        <TextInput
          style={styles.hfInput}
          value={repo}
          onChangeText={setRepo}
          placeholder="org/repo-GGUF"
          placeholderTextColor={colors.textMuted}
          autoCapitalize="none"
          autoCorrect={false}
        />
        <TouchableOpacity style={[styles.btn, styles.btnPrimary]} onPress={browse} disabled={loading} activeOpacity={0.7}>
          {loading ? <ActivityIndicator size="small" color="#fff" /> : <Text style={styles.btnPrimaryText}>Browse</Text>}
        </TouchableOpacity>
      </View>
      {err && <Text style={styles.rowError}>{err}</Text>}
      {files?.map((f) => (
        <View key={f.path} style={styles.fileRow}>
          <View style={{ flex: 1, marginRight: 10 }}>
            <Text style={styles.fileName} numberOfLines={1}>{f.path.split("/").pop()}</Text>
            <Text style={styles.fileSize}>{formatBytes(f.sizeBytes)}</Text>
          </View>
          <TouchableOpacity
            style={[styles.btn, styles.btnPrimary]}
            onPress={() => onDownload(repo.trim(), f, repo.trim().split("/").pop() ?? "Model")}
            activeOpacity={0.7}
          >
            <Text style={styles.btnPrimaryText}>Download</Text>
          </TouchableOpacity>
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bg },
  content: { padding: spacing.lg, paddingBottom: 48 },
  notice: { color: colors.textMuted, ...typography.caption, lineHeight: 18, marginBottom: 6 },
  deviceRow: { marginBottom: 8 },
  deviceText: { color: colors.textSecondary, fontSize: 13, fontWeight: "500" },
  fitRow: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8, marginTop: 8 },
  fitBadge: {
    fontSize: 12,
    fontWeight: "600",
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: radii.full,
    overflow: "hidden",
  },
  fitOk: { color: colors.success, backgroundColor: colors.successBg },
  fitTight: { color: colors.accent, backgroundColor: colors.accentMuted },
  fitBad: { color: colors.error, backgroundColor: colors.accentMuted },
  fitUnknown: { color: colors.textMuted },
  sectionTitle: { color: colors.textMuted, ...typography.sectionTitle, marginBottom: 10, marginTop: 20, marginLeft: 4 },
  card: {
    backgroundColor: colors.surface,
    borderRadius: radii.md,
    padding: spacing.lg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    marginBottom: 12,
  },
  cardActive: { borderColor: colors.success, borderWidth: 1 },
  rowHeader: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  rowTitle: { color: colors.textPrimary, fontSize: 16, fontWeight: "600", flex: 1, minWidth: 0, marginRight: 8 },
  rowMeta: { color: colors.textMuted, fontSize: 12 },
  rowDesc: { color: colors.textSecondary, ...typography.bodySmall, lineHeight: 19, marginTop: 6 },
  rowHint: { color: colors.textMuted, fontSize: 12, marginTop: 6 },
  rowError: { color: colors.error, fontSize: 13, marginTop: 8 },
  toggleRow: { flexDirection: "row", alignItems: "center", gap: 12 },
  toggleInfo: { flex: 1 },
  btnRow: { flexDirection: "row", gap: 10, marginTop: 14, flexWrap: "wrap" },
  btn: { borderRadius: radii.sm, paddingHorizontal: 16, paddingVertical: 10, justifyContent: "center" },
  btnPrimary: { backgroundColor: colors.accent },
  btnPrimaryText: { color: "#fff", ...typography.button },
  btnOutline: { backgroundColor: "transparent", borderWidth: 1, borderColor: colors.accent },
  btnOutlineText: { color: colors.accent, ...typography.button },
  // A cancel already asked for. Dimmed and inert rather than gone: the button
  // disappearing would read as "it worked", and it has not finished yet.
  btnDisabled: { opacity: 0.5 },
  // Not a button. A model with no published bundle has nothing to press, and a
  // greyed-out TouchableOpacity invites the press anyway.
  btnDisabledSolid: { backgroundColor: colors.borderLight },
  btnDisabledText: { color: colors.textMuted, ...typography.button },
  btnGhost: { backgroundColor: "transparent", borderWidth: 1, borderColor: colors.error },
  btnGhostText: { color: colors.error, ...typography.button },
  // The activation in progress: the spinner sits beside the label, so the
  // button keeps its shape and the row does not reflow on every tap.
  btnBusy: { flexDirection: "row", alignItems: "center", gap: 8 },
  // An activation this row could start, but not while another one is running.
  btnBlocked: { opacity: 0.45 },
  btnActive: { backgroundColor: colors.successBg },
  btnActiveText: { color: colors.success, ...typography.button },
  progressContainer: { marginTop: 14 },
  progressTrack: { height: 4, backgroundColor: colors.borderLight, borderRadius: 2, overflow: "hidden", marginBottom: 8 },
  progressFill: { height: "100%", backgroundColor: colors.accent, borderRadius: 2 },
  progressText: { color: colors.textMuted, fontSize: 12 },
  retryText: { color: colors.textPrimary, fontSize: 13, fontWeight: "600" },
  retryReason: { color: colors.textMuted, fontSize: 12, marginTop: 2 },
  hfInputRow: { flexDirection: "row", gap: 10, marginTop: spacing.md, alignItems: "center" },
  hfInput: {
    flex: 1,
    backgroundColor: colors.bg,
    borderRadius: radii.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    paddingHorizontal: 12,
    paddingVertical: 10,
    color: colors.textPrimary,
    fontSize: 14,
  },
  fileRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.borderLight,
    marginTop: 10,
  },
  fileName: { color: colors.textPrimary, fontSize: 13, fontWeight: "500" },
  fileSize: { color: colors.textMuted, fontSize: 12, marginTop: 2 },
  errorBanner: {
    backgroundColor: colors.accentMuted,
    borderRadius: radii.sm,
    padding: spacing.md,
    marginBottom: 12,
  },
  errorText: { color: colors.error, fontSize: 13, fontWeight: "500" },
  errorDismiss: { color: colors.textMuted, fontSize: 11, marginTop: 4 },
});
