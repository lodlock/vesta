import { useEffect } from "react";
import { Alert, Linking, ScrollView, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { t } from "../lib/strings";

import { MANAGE_USAGE_URL } from "../lib/chatgpt-plan/contract";
import {
  accountLabel,
  connectionSummary,
  describeDiscovery,
  describeProfileStatus,
  describeSignInResult,
  describeSignOut,
  profileStatus,
} from "../lib/chatgpt-plan/presentation";
import { useChatGptPlanStore, type ProfileView } from "../lib/store/chatgpt-plan-store";
import { colors, radii, spacing, typography } from "../lib/theme";

/**
 * Settings → Frontier providers → ChatGPT plan: sign in with ChatGPT, saved accounts, the
 * selected account, its model list. Nothing here sends a chat turn (a conversation chooses a
 * plan model from its own model picker), and nothing here touches the app handoffs or an API key.
 *
 * "Selected" and "connected" are separate facts and the screen keeps them apart: the selected
 * account is the saved registration LODNARB uses, and its connection line says whether that
 * registration is signed in right now.
 */
export default function ChatGptPlanScreen() {
  const s = useChatGptPlanStore();
  useEffect(() => {
    void s.load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const active = s.profiles.find((v) => v.profile.id === s.activeProfileId) ?? null;
  const others = s.profiles.filter((v) => v.profile.id !== s.activeProfileId);
  const signingIn = s.signIn.kind === "in_progress";

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content}>
      <Text style={styles.title}>ChatGPT plan</Text>
      <Text style={styles.details}>
        Uses your own ChatGPT plan through OpenAI&apos;s official Sign in with ChatGPT. This is separate from the
        ChatGPT app handoffs and from API keys, and LODNARB never moves to another billing mode on its own. To chat
        with a plan model, choose it for a conversation from that chat&apos;s model picker.
      </Text>
      {s.loaded && !s.available && <Text style={styles.error}>Sign in with ChatGPT is not available in this build.</Text>}
      {s.error && <Text style={styles.error} testID="chatgpt-error">{s.error}</Text>}
      {s.lastSignIn && <Text style={styles.body} testID="chatgpt-signin-result">{describeSignInResult(s.lastSignIn)}</Text>}
      {s.lastSignOut && <Text style={styles.body}>{describeSignOut(s.lastSignOut.result)}</Text>}
      {s.lastDiscovery && <Text style={styles.details}>{describeDiscovery(s.lastDiscovery.result)}</Text>}

      {signingIn ? (
        <View style={styles.card} testID="chatgpt-signing-in">
          <Text style={styles.heading}>Signing in…</Text>
          <Text style={styles.details}>Finish in your browser, then return to LODNARB.</Text>
          <Button label="Cancel" testID="chatgpt-cancel" onPress={() => void s.cancelSignIn()} />
        </View>
      ) : (
        s.profiles.length === 0 && s.available && (
          <View style={styles.card}>
            <Text style={styles.heading}>Disconnected</Text>
            <Button label="Continue with ChatGPT" testID="chatgpt-continue" onPress={() => void s.startSignIn({ kind: "new" })} />
          </View>
        )
      )}

      {active && <ActiveAccount view={active} disabled={signingIn || s.busy} />}

      {others.length > 0 && (
        <View style={styles.card}>
          <Text style={styles.heading}>Saved accounts</Text>
          {others.map((v) => (
            <View key={v.profile.id} style={styles.block} testID={`chatgpt-profile-${v.profile.id}`}>
              <Text style={styles.body}>{accountLabel(v.profile)}</Text>
              <Text style={styles.connection}>{connectionSummary(v.profile)}</Text>
              <Text style={styles.details}>{describeProfileStatus(v.profile)}</Text>
              <View style={styles.row}>
                <Button label="Use this account" testID={`chatgpt-use-${v.profile.id}`} disabled={signingIn || s.busy}
                  onPress={() => void s.setActive(v.profile.id)} />
                <AccountActions view={v} disabled={signingIn || s.busy} />
              </View>
            </View>
          ))}
        </View>
      )}

      {s.profiles.length > 0 && s.available && !signingIn && (
        <Button label="Add account" testID="chatgpt-add" disabled={s.busy} onPress={() => void s.startSignIn({ kind: "new" })} />
      )}
    </ScrollView>
  );
}

function AccountActions({ view, disabled }: { view: ProfileView; disabled: boolean }) {
  const s = useChatGptPlanStore();
  const status = profileStatus(view.profile);
  const id = view.profile.id;
  const healthy = status === "using_plan" || status === "usage_limited";
  return (
    <>
      {/* The same reauthorization path either way: this profile's own issued client id, the
          identity must match, and no new registration is created. Only the label differs, so a
          healthy account is not told it needs reconnecting. */}
      {healthy ? (
        <Button label="Reauthorize" testID={`chatgpt-reauthorize-${id}`} disabled={disabled}
          onPress={() => void s.startSignIn({ kind: "reauth", profileId: id })} />
      ) : (
        <Button label="Reconnect" testID={`chatgpt-reconnect-${id}`} disabled={disabled}
          onPress={() => void s.startSignIn({ kind: "reauth", profileId: id })} />
      )}
      {view.profile.credentialState !== "none" && (
        <Button label="Sign out" testID={`chatgpt-signout-${id}`} disabled={disabled} onPress={() => void s.signOut(id)} />
      )}
    </>
  );
}

function ActiveAccount({ view, disabled }: { view: ProfileView; disabled: boolean }) {
  const s = useChatGptPlanStore();
  const p = view.profile;
  const status = profileStatus(p);
  const stale = p.modelsStatus !== null && p.modelsStatus !== "ok";
  return (
    <View style={styles.card} testID="chatgpt-active">
      <Text style={styles.heading}>Selected account · {accountLabel(p)}</Text>
      <Text style={styles.connection} testID="chatgpt-active-connection">{connectionSummary(p)}</Text>
      <Text style={styles.body} testID="chatgpt-active-status">{describeProfileStatus(p)}</Text>
      {(status === "using_plan" || status === "usage_limited") && (
        <View style={styles.block}>
          <Text style={styles.heading}>Model</Text>
          {view.selected.kind === "unavailable" && (
            <Text style={styles.error} testID="chatgpt-model-unavailable">
              The selected model ({view.selected.slug}) is no longer offered by this account. Choose another.
            </Text>
          )}
          {stale && view.listed.length > 0 && <Text style={styles.details}>Showing the last saved list.</Text>}
          {view.listed.length === 0 && <Text style={styles.details}>No models listed yet.</Text>}
          <View style={styles.row}>
            {view.listed.map((m) => {
              const selected = view.selected.kind === "available" && view.selected.model.slug === m.slug;
              return (
                <TouchableOpacity key={m.slug} accessibilityLabel={`chatgpt-model-${m.slug}`} disabled={disabled}
                  style={[styles.control, selected && styles.selected]} onPress={() => void s.selectModel(p.id, m.slug)} activeOpacity={0.7}>
                  <Text style={styles.button}>{m.displayName}</Text>
                </TouchableOpacity>
              );
            })}
          </View>
          <Button label="Refresh models" testID="chatgpt-refresh-models" disabled={disabled} onPress={() => void s.refreshModels(p.id)} />
        </View>
      )}
      <View style={styles.row}>
        <Button label="Manage usage" testID="chatgpt-manage-usage"
          onPress={() => {
            Linking.openURL(MANAGE_USAGE_URL).catch((err: unknown) => {
              const reason = err instanceof Error ? err.message : String(err);
              Alert.alert(t("common.openLinkFailed.title"), t("common.openLinkFailed.body", { reason }));
            });
          }} />
        <AccountActions view={view} disabled={disabled} />
      </View>
      {(status === "using_plan" || status === "usage_limited") && (
        <Text style={styles.details} testID="chatgpt-reauthorize-hint">
          Reauthorize is optional: it repeats the browser sign-in for this same account, for example after
          changing what you allowed. Normal use never needs it.
        </Text>
      )}
    </View>
  );
}

function Button({ label, onPress, testID, disabled = false }: { label: string; onPress: () => void; testID?: string; disabled?: boolean }) {
  return (
    <TouchableOpacity accessibilityLabel={testID ?? label} accessibilityState={{ disabled }} disabled={disabled}
      style={[styles.control, disabled && styles.disabled]} onPress={onPress} activeOpacity={0.7}>
      <Text style={styles.button}>{label}</Text>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bg },
  content: { padding: spacing.lg, gap: spacing.md, paddingBottom: spacing.xxl },
  title: { ...typography.heading, color: colors.textPrimary },
  heading: { ...typography.body, fontWeight: "600", color: colors.textPrimary, marginVertical: spacing.xs },
  body: { ...typography.body, color: colors.textPrimary, flexShrink: 1 },
  connection: { ...typography.bodySmall, fontWeight: "600", color: colors.textSecondary, marginBottom: spacing.xs },
  details: { ...typography.bodySmall, color: colors.textSecondary, marginVertical: spacing.xs },
  error: { ...typography.bodySmall, color: colors.error },
  row: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm, alignItems: "center" },
  card: { backgroundColor: colors.surface, borderRadius: radii.lg, padding: spacing.lg,
    borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border },
  block: { marginTop: spacing.md, paddingTop: spacing.sm, borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.border },
  control: { padding: spacing.md, minHeight: 48, maxWidth: "100%", justifyContent: "center",
    borderRadius: radii.sm, borderWidth: 1, borderColor: colors.border },
  selected: { borderColor: colors.accent, backgroundColor: colors.accentSoft },
  disabled: { opacity: 0.5 },
  button: { ...typography.button, color: colors.textPrimary, flexShrink: 1 },
});
