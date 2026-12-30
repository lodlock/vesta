import { useCallback, useRef, useState } from "react";
import { Alert, View, Text, TouchableOpacity, StyleSheet } from "react-native";
import { t } from "../lib/strings";
import { useFocusEffect, useRouter } from "expo-router";
import {
  createCustomProvider,
  deleteCustomModel,
  deleteCustomProvider,
  editProviderOverride,
  getEffectiveCatalog,
  readCustomModel,
  readCustomProvider,
  resetProviderOverride,
  updateCustomProvider,
  upsertCustomModel,
} from "../lib/frontier/catalog-store";
import { setProviderToggle, setTransportToggle, type TransportToggleField } from "../lib/frontier/overrides";
import { describeEligibility, describeFact, describeToggle } from "../lib/frontier/presentation";
import type { EffectiveCatalog, EffectiveProvider, EffectiveToggle, EffectiveTransport } from "../lib/frontier/resolver";
import {
  CUSTOM_TEMPLATES,
  customModelStub,
  customProviderFromTemplate,
  templateFormCopy,
  templateFormErrors,
  type TemplateFormErrors,
  type TemplateFormField,
} from "../lib/frontier/templates";
import type { CustomTemplateId } from "../lib/frontier/records";
import type { TriState } from "../lib/frontier/types";
import { getActiveProfileId, listProfiles } from "../lib/chatgpt-plan/profiles";
import { planAccountSummary, type PlanAccountSummary } from "../lib/chatgpt-plan/presentation";
import { FormField, KeyboardAwareScrollView } from "../components/KeyboardAwareForm";
import { colors, spacing, radii, typography } from "../lib/theme";

/** A provider whose catalog record has a plan-account transport has runtime account state to show. */
const hasPlanAccount = (p: EffectiveProvider) => p.transports.some((t) => t.kind === "account_plan_api");

/**
 * Advanced editor for the frontier provider catalog. Writes only the USER layer: overrides of
 * shipped providers (tri-state, resettable) and user-created providers/models. The shipped base
 * is shown, never edited. Nothing here routes, hands off or calls a provider.
 */
export default function FrontierProvidersScreen() {
  const [catalog, setCatalog] = useState<EffectiveCatalog | null>(null);
  const [planSummary, setPlanSummary] = useState<PlanAccountSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const busy = useRef(false);

  const refresh = useCallback(async () => {
    try {
      const next = await getEffectiveCatalog();
      setCatalog(next);
      // Operational account state, read from the plan profile store: a separate fact from the
      // catalog policy above it. Read only when some provider has a plan-account transport.
      if (next.providers.some(hasPlanAccount)) {
        try {
          setPlanSummary(planAccountSummary(await listProfiles(), await getActiveProfileId()));
        } catch {
          // An unreadable account store says nothing rather than something false.
          setPlanSummary(null);
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);
  // On focus, not only on mount: returning from the ChatGPT plan screen after signing in or out
  // must show the account's new state.
  useFocusEffect(useCallback(() => { void refresh(); }, [refresh]));

  /** Runs one write; a refused write shows its validation error and leaves the stored config as it was. */
  const run = async (fn: () => Promise<unknown>) => {
    if (busy.current) return;
    busy.current = true;
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      busy.current = false;
      await refresh();
    }
  };

  return (
    <KeyboardAwareScrollView style={styles.container} contentContainerStyle={styles.content} testID="frontier-scroll">
      <Text style={styles.title}>Frontier providers</Text>
      <Text style={styles.details}>
        Advanced. Shipped records are read-only; your changes are stored as overrides you can reset. Provider
        capabilities never authorize device actions. Automatic routing to these providers is not enabled.
      </Text>
      {error && <Text style={styles.error} testID="frontier-error">{error}</Text>}
      {catalog?.invalidRecords.map((r) => (
        <Text key={`${r.kind}:${r.providerId}:${r.modelId ?? ""}`} style={styles.error}>
          Unreadable {r.kind === "custom_provider" ? "provider" : "model"} {r.providerId}{r.modelId ? `/${r.modelId}` : ""}: {r.error}
        </Text>
      ))}
      {catalog?.providers.map((p) => (
        <ProviderCard key={p.id} provider={p} open={open === p.id} onToggleOpen={() => setOpen(open === p.id ? null : p.id)} run={run}
          account={hasPlanAccount(p) ? planSummary : null} />
      ))}
      <AddProvider run={run} />
    </KeyboardAwareScrollView>
  );
}

type Run = (fn: () => Promise<unknown>) => Promise<void>;

function TriStateControl({ label, toggle, onSet, testID, inherit = true }: {
  label: string; toggle: EffectiveToggle; onSet: (s: TriState) => void; testID: string;
  /** A user-created record has no base to inherit from. */
  inherit?: boolean;
}) {
  return (
    <View testID={testID}>
      <Text style={styles.body}>{label}</Text>
      <Text style={styles.details}>{describeToggle(toggle)}</Text>
      <View style={styles.row}>
        {(inherit ? (["inherit", "enabled", "disabled"] as const) : (["enabled", "disabled"] as const)).map((s) => (
          <TouchableOpacity key={s} accessibilityLabel={`${testID}-${s}`} style={[styles.control, (inherit ? toggle.override === s : toggle.effective === (s === "enabled")) && styles.selected]}
            onPress={() => onSet(s)} activeOpacity={0.7}>
            <Text style={styles.button}>{s === "inherit" ? "Default" : s === "enabled" ? "On" : "Off"}</Text>
          </TouchableOpacity>
        ))}
      </View>
    </View>
  );
}

function Button({ label, onPress, testID }: { label: string; onPress: () => void; testID?: string }) {
  return (
    <TouchableOpacity accessibilityLabel={testID ?? label} style={styles.control} onPress={onPress} activeOpacity={0.7}>
      <Text style={styles.button}>{label}</Text>
    </TouchableOpacity>
  );
}

function TransportBlock({ provider, t, run }: { provider: EffectiveProvider; t: EffectiveTransport; run: Run }) {
  const shipped = provider.origin === "shipped";
  const set = (field: TransportToggleField) => (s: TriState) =>
    run(() => editProviderOverride(provider.id, (p) => setTransportToggle(p, t.id, field, s)));
  const setCustomConfirm = (s: TriState) => run(async () => {
    const record = await readCustomProvider(provider.id);
    if (!record) return;
    await updateCustomProvider({ ...record, transports: record.transports.map((x) =>
      x.id === t.id ? { ...x, requireConfirmation: s === "enabled" } : x) });
  });
  return (
    <View style={styles.block} testID={`frontier-transport-${provider.id}-${t.id}`}>
      <Text style={styles.heading}>{t.label} · {t.kind}</Text>
      {t.intent && <Text style={styles.details}>Intent: {t.intent.action} · package {describeFact(t.intent.packageName)}</Text>}
      {t.intent?.dataUri.fact.state === "known" && <Text style={styles.details}>URI: {describeFact(t.intent.dataUri)}</Text>}
      {t.http && <Text style={styles.details}>Endpoint: {describeFact(t.http.baseUrl)} · {describeFact(t.http.protocol)}</Text>}
      <Text style={styles.details}>Prompt: {describeFact(t.facts.prompt)}</Text>
      <Text style={styles.details}>Submission: {describeFact(t.facts.submission)}</Text>
      <Text style={styles.details}>Response: {describeFact(t.facts.response)}</Text>
      <Text style={styles.details}>{describeEligibility(t.eligibility)}</Text>
      {t.kind === "account_plan_api" ? (
        // A plan-billed account API is not a handoff: no "ask before handoff" here. Its
        // account, sign-in and model list live on their own screen; only on/off is catalog policy.
        <>
          <TriStateControl label="Enabled" toggle={t.policy.enabled} onSet={set("enabled")} testID={`tri-${provider.id}-${t.id}-enabled`} />
          <PlanAccountLink />
        </>
      ) : shipped ? (
        <>
          <TriStateControl label="Enabled" toggle={t.policy.enabled} onSet={set("enabled")} testID={`tri-${provider.id}-${t.id}-enabled`} />
          <TriStateControl label="Ask before handoff" toggle={t.policy.requireConfirmation} onSet={set("requireConfirmation")}
            testID={`tri-${provider.id}-${t.id}-confirm`} />
        </>
      ) : (
        <>
          <Text style={styles.details}>{describeToggle(t.policy.enabled)}</Text>
          {/* A user-created record has no base to inherit: the record itself is edited. */}
          <TriStateControl label="Ask before handoff" toggle={t.policy.requireConfirmation} inherit={false}
            onSet={setCustomConfirm} testID={`tri-${provider.id}-${t.id}-confirm`} />
        </>
      )}
    </View>
  );
}

function PlanAccountLink() {
  const router = useRouter();
  return <Button label="ChatGPT plan account" testID="open-chatgpt-plan" onPress={() => router.navigate("/chatgpt-plan")} />;
}

function ProviderCard({ provider: p, open, onToggleOpen, run, account }: {
  provider: EffectiveProvider; open: boolean; onToggleOpen: () => void; run: Run;
  /** Runtime account state, only for a provider that has one. Null = no account concept, or unread. */
  account: PlanAccountSummary | null;
}) {
  const [confirmDelete, setConfirmDelete] = useState(false);
  const shipped = p.origin === "shipped";
  const setEnabled = (s: TriState) => shipped
    ? run(() => editProviderOverride(p.id, (patch) => setProviderToggle(patch, "enabled", s)))
    : run(async () => {
        const r = await readCustomProvider(p.id);
        if (r && s !== "inherit") await updateCustomProvider({ ...r, enabled: s === "enabled" });
      });
  return (
    <View style={styles.card} testID={`frontier-provider-${p.id}`}>
      <TouchableOpacity onPress={onToggleOpen} accessibilityLabel={`open-${p.id}`} activeOpacity={0.7}>
        <Text style={styles.heading}>{p.displayName.value} · {shipped ? "Shipped" : "Custom"}</Text>
        <Text style={styles.details}>{describeEligibility(p.eligibility)}</Text>
        {account && (
          <Text style={[styles.account, account.attention && styles.accountAttention]} testID={"frontier-account-" + p.id}>
            Account: {account.text}
          </Text>
        )}
        {p.override.kind === "applied" && <Text style={styles.details}>Has user overrides</Text>}
      </TouchableOpacity>
      {open && (
        <>
          <Text style={styles.details}>Android package: {describeFact(p.androidPackage)}</Text>
          {p.quirks.map((q) => <Text key={q.id} style={styles.details}>Quirk: {q.description} ({q.provenance.source})</Text>)}
          <TriStateControl label="Provider enabled" toggle={p.policy.enabled} onSet={setEnabled} testID={`tri-${p.id}-enabled`}
            inherit={shipped} />
          {p.transports.map((t) => <TransportBlock key={t.id} provider={p} t={t} run={run} />)}
          {shipped ? (
            <Button label="Reset all overrides" testID={`reset-${p.id}`} onPress={() => run(() => resetProviderOverride(p.id))} />
          ) : (
            <>
              <ModelsEditor provider={p} run={run} />
              {confirmDelete ? (
                <Button label={`Confirm delete ${p.id}${p.models.length ? ` and ${p.models.length} model(s)` : ""}`}
                  testID={`confirm-delete-${p.id}`} onPress={() => run(() => deleteCustomProvider(p.id, { cascade: true }))} />
              ) : (
                <Button label="Delete provider" testID={`delete-${p.id}`} onPress={() => setConfirmDelete(true)} />
              )}
            </>
          )}
        </>
      )}
    </View>
  );
}

function ModelsEditor({ provider: p, run }: { provider: EffectiveProvider; run: Run }) {
  const [id, setId] = useState("");
  const [name, setName] = useState("");
  const [context, setContext] = useState("");
  const save = () => run(async () => {
    const record = await readCustomProvider(p.id);
    if (!record) throw new Error(`Provider ${p.id} is missing`);
    const existing = await readCustomModel(p.id, id.trim());
    const tokens = context.trim() ? Number(context.trim()) : null;
    if (existing && !name.trim()) {
      throw new Error(t("frontier.modelNameRequired"));
    }
    const draft = existing
      ? { ...existing, displayName: name.trim(), contextWindowTokens: tokens }
      : customModelStub(record, { id: id.trim(), displayName: name.trim(), contextWindowTokens: tokens });
    await upsertCustomModel(draft);
    setId(""); setName(""); setContext("");
  });
  const confirmDeleteModel = (m: EffectiveProvider["models"][number]) => {
    Alert.alert(
      t("frontier.deleteModel.title"),
      t("frontier.deleteModel.body", { name: m.displayName }),
      [
        { text: t("frontier.deleteModel.cancel"), style: "cancel" },
        {
          text: t("frontier.deleteModel.confirm"),
          style: "destructive",
          onPress: () => run(() => deleteCustomModel(p.id, m.id)),
        },
      ],
    );
  };
  return (
    <View style={styles.block}>
      <Text style={styles.heading}>Models</Text>
      {p.models.map((m) => (
        <View key={m.id} style={styles.row}>
          <Text style={styles.body}>{m.displayName} ({m.id}) · context {describeFact(m.contextWindowTokens)}</Text>
          <Button label="Edit" testID={`edit-model-${p.id}-${m.id}`} onPress={() => {
            setId(m.id); setName(m.displayName);
            setContext(m.contextWindowTokens.fact.state === "known" ? String(m.contextWindowTokens.fact.value) : "");
          }} />
          <Button label="Delete" testID={`delete-model-${p.id}-${m.id}`} onPress={() => confirmDeleteModel(m)} />
        </View>
      ))}
      <FormField label="Model ID" placeholder="qwen3-8b" value={id} onChangeText={setId} autoCapitalize="none" autoCorrect={false}
        helper="The exact model name the server expects. Saving an existing ID updates that model." testID={`model-id-${p.id}`} />
      <FormField label="Display name" placeholder="Qwen3 8B" value={name} onChangeText={setName} testID={`model-name-${p.id}`} />
      <FormField label="Context window (tokens)" optional placeholder="32768" value={context} onChangeText={setContext}
        keyboardType="number-pad" testID={`model-context-${p.id}`} />
      <Button label="Save model" testID={`save-model-${p.id}`} onPress={save} />
    </View>
  );
}

function AddProvider({ run }: { run: Run }) {
  const [template, setTemplate] = useState<CustomTemplateId | null>(null);
  const [id, setId] = useState("");
  const [name, setName] = useState("");
  const [extra, setExtra] = useState("");
  const [errors, setErrors] = useState<TemplateFormErrors | null>(null);
  const spec = CUSTOM_TEMPLATES.find((t) => t.id === template);
  const copy = template ? templateFormCopy(template) : null;
  /** Editing a field retires only that field's error; the others still describe what was refused. */
  const edit = (field: TemplateFormField, set: (v: string) => void) => (v: string) => {
    set(v);
    setErrors((e) => e && e.fields[field] ? { ...e, fields: { ...e.fields, [field]: undefined } } : e);
  };
  const create = () => run(async () => {
    if (!template) return;
    setErrors(null);
    const input = { id: id.trim(), name: name.trim(), extra: extra.trim() };
    try {
      await createCustomProvider(customProviderFromTemplate(template, {
        id: input.id, displayName: input.name,
        ...(spec?.needs === "packageName" ? { packageName: input.extra } : {}),
        ...(spec?.needs === "url" ? { url: input.extra } : {}),
      }));
    } catch (err) {
      // A refused record is shown at its fields; anything else (storage) still reaches the screen banner.
      const friendly = templateFormErrors(template, input, err);
      if (!friendly) throw err;
      setErrors(friendly);
      return;
    }
    setTemplate(null); setId(""); setName(""); setExtra("");
  });
  return (
    <View style={styles.card} testID="frontier-add">
      <Text style={styles.heading}>Add custom provider</Text>
      <View style={styles.row}>
        {CUSTOM_TEMPLATES.map((t) => (
          <TouchableOpacity key={t.id} accessibilityLabel={`template-${t.id}`} style={[styles.control, template === t.id && styles.selected]}
            onPress={() => { setTemplate(t.id); setErrors(null); }} activeOpacity={0.7}>
            <Text style={styles.button}>{t.label}</Text>
          </TouchableOpacity>
        ))}
      </View>
      {spec && copy && (
        <>
          <Text style={styles.details}>{spec.description}</Text>
          <FormField label={copy.id.label} placeholder={copy.id.placeholder} helper={copy.id.helper} value={id} onChangeText={edit("id", setId)}
            error={errors?.fields.id} autoCapitalize="none" autoCorrect={false} testID="add-id" />
          <FormField label={copy.name.label} placeholder={copy.name.placeholder} value={name} onChangeText={edit("name", setName)}
            error={errors?.fields.name} testID="add-name" />
          {spec.needs && copy.extra && (
            <FormField label={copy.extra.label} placeholder={copy.extra.placeholder} helper={copy.extra.helper} value={extra}
              onChangeText={edit("extra", setExtra)} error={errors?.fields.extra} autoCapitalize="none" autoCorrect={false}
              keyboardType={spec.needs === "url" ? "url" : "default"} testID="add-extra" />
          )}
          {(spec.id === "openai_compatible_api" || spec.id === "anthropic_messages_api" || spec.id === "generic_json_http") && (
            <Text style={styles.details}>Models are added after the provider is created, from its card.</Text>
          )}
          {errors?.form && <Text style={styles.error} testID="add-form-error">{errors.form}</Text>}
          <Button label="Create" testID="add-create" onPress={create} />
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bg },
  content: { padding: spacing.lg, gap: spacing.md, paddingBottom: spacing.xxl },
  title: { ...typography.heading, color: colors.textPrimary },
  heading: { ...typography.body, fontWeight: "600", color: colors.textPrimary, marginVertical: spacing.xs },
  body: { ...typography.body, color: colors.textPrimary, flexShrink: 1 },
  details: { ...typography.bodySmall, color: colors.textSecondary, marginVertical: spacing.xs },
  error: { ...typography.bodySmall, color: colors.error },
  row: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm, alignItems: "center" },
  card: { backgroundColor: colors.surface, borderRadius: radii.lg, padding: spacing.lg,
    borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border },
  block: { marginTop: spacing.md, paddingTop: spacing.sm, borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.border },
  control: { padding: spacing.md, minHeight: 48, maxWidth: "100%", justifyContent: "center",
    borderRadius: radii.sm, borderWidth: 1, borderColor: colors.border },
  selected: { borderColor: colors.accent, backgroundColor: colors.accentSoft },
  button: { ...typography.button, color: colors.textPrimary, flexShrink: 1 },
  account: { ...typography.bodySmall, fontWeight: "600", color: colors.textSecondary, marginVertical: spacing.xs },
  accountAttention: { color: colors.warning },
});
