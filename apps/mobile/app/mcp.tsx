import { useCallback, useEffect, useRef, useState } from "react";
import {
  View, Text, TextInput, TouchableOpacity, Switch, Alert, StyleSheet,
} from "react-native";
import {
  enableMcpServer, disableMcpServer, isMcpEnabled, isMcpLanBindEnabled,
  setMcpLanBind, MCP_PORT, MCP_LOOPBACK,
} from "../lib/mcp/mcp-lifecycle";
import {
  createClient, listClients, revokeClient, type McpClient,
} from "../lib/mcp/pairing-store";
import { t } from "../lib/strings";
import { KeyboardAwareScrollView } from "../components/KeyboardAwareForm";
import { colors, spacing, typography, radii } from "../lib/theme";

export default function McpScreen() {
  const [enabled, setEnabled] = useState(false);
  const [lanBind, setLanBind] = useState(false);
  const [ip, setIp] = useState<string | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);
  const [clients, setClients] = useState<McpClient[]>([]);
  const [clientsError, setClientsError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const addingRef = useRef(false);
  const [newName, setNewName] = useState("");

  const loadClients = useCallback(async () => {
    try {
      setClients(await listClients());
      setClientsError(null);
    } catch (e) {
      setClientsError(t("mcp.clients.loadFailed", { reason: e instanceof Error ? e.message : String(e) }));
    }
  }, []);

  const refresh = useCallback(() => {
    (async () => {
      try {
        const [on, lan] = await Promise.all([isMcpEnabled(), isMcpLanBindEnabled()]);
        setLanBind(lan);
        if (on) {
          try {
            // Enabled in a previous session/visit: ensure the server is running
            // this session (enableMcpServer is idempotent) and capture the LAN IP
            // so the pairing command shows a real address, not the placeholder.
            const res = await enableMcpServer();
            setIp(res.ip);
            setEnabled(true);
            setServerError(null);
          } catch (e) {
            setEnabled(false);
            setIp(null);
            setServerError(t("mcp.server.startFailed", { reason: e instanceof Error ? e.message : String(e) }));
          }
        } else {
          setEnabled(false);
          setIp(null);
          setServerError(null);
        }
      } catch (e) {
        setEnabled(false);
        setIp(null);
        setServerError(t("mcp.server.readFailed", { reason: e instanceof Error ? e.message : String(e) }));
      }
    })();
    void loadClients();
  }, [loadClients]);
  useEffect(refresh, [refresh]);

  const toggle = async (on: boolean) => {
    setBusy(true);
    try {
      if (on) {
        const res = await enableMcpServer();
        setIp(res.ip);
        setEnabled(true);
        setServerError(null);
      } else {
        await disableMcpServer();
        setIp(null);
        setEnabled(false);
        setServerError(null);
      }
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      if (on) {
        setEnabled(false);
        setIp(null);
        setServerError(t("mcp.server.startFailed", { reason }));
      }
      Alert.alert("MCP", reason);
    } finally {
      setBusy(false);
    }
  };

  // LAN exposure is a separate, explicit opt-in from the on/off switch: the
  // transport is plaintext and the exposed tools read calendar/contacts/docs,
  // so turning it on is confirmed, never a silent side effect of enabling MCP.
  const applyLanBind = async (on: boolean) => {
    setBusy(true);
    try {
      const res = await setMcpLanBind(on);
      setLanBind(on);
      if (res) setIp(res.ip);
      else if (!on) setIp(MCP_LOOPBACK);
    } catch (e) {
      Alert.alert("MCP", e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const toggleLan = (on: boolean) => {
    if (!on) {
      applyLanBind(false);
      return;
    }
    Alert.alert(
      "Expose on Wi-Fi?",
      "LODNARB will accept MCP requests from any device on this network. The connection is plain HTTP, so the client token travels unencrypted and the exposed tools return your calendar, contacts and document text." +
        "\n\nLeave this off to keep the server on the phone only (127.0.0.1) and connect over adb.",
      [
        { text: "Cancel", style: "cancel" },
        { text: "Expose", style: "destructive", onPress: () => applyLanBind(true) },
      ],
    );
  };

  const addClient = async () => {
    const name = newName.trim();
    if (!name || addingRef.current) return;
    addingRef.current = true;
    setAdding(true);
    try {
      const c = await createClient(name);
      setNewName("");
      await loadClients();
      if (!enabled) {
        Alert.alert(c.name, t("mcp.pair.serverOff"));
        return;
      }
      if (lanBind && !ip) {
        Alert.alert(c.name, t("mcp.pair.noLanIp"));
        return;
      }
      const host = lanBind ? ip! : MCP_LOOPBACK;
      const url = `http://${host}:${MCP_PORT}/mcp`;
      // Loopback binding is unreachable from the laptop until the port is
      // forwarded, so the pairing text leads with that step. `adb forward` (computer -> phone):
      // `adb reverse` is the other direction and leaves the phone's server unreachable.
      const prefix = lanBind
        ? ""
        : `First forward the computer's port to the phone over USB:\n\nadb forward tcp:${MCP_PORT} tcp:${MCP_PORT}\n\n`;
      Alert.alert(
        c.name,
        `${prefix}Add to your MCP client:\n\nclaude mcp add --transport http lodnarb ${url} --header "Authorization: Bearer ${c.token}"`,
      );
    } catch (e) {
      Alert.alert("MCP", e instanceof Error ? e.message : String(e));
    } finally {
      addingRef.current = false;
      setAdding(false);
    }
  };

  const revoke = (c: McpClient) =>
    Alert.alert("Revoke", `Revoke "${c.name}"? Its token stops working immediately.`, [
      { text: "Cancel", style: "cancel" },
      {
        text: "Revoke",
        style: "destructive",
        onPress: async () => {
          try {
            await revokeClient(c.id);
            setClients(await listClients());
          } catch (e) {
            Alert.alert("MCP", e instanceof Error ? e.message : String(e));
          }
        },
      },
    ]);

  return (
    <KeyboardAwareScrollView style={styles.container} contentContainerStyle={styles.content}>
      <Text style={styles.sectionTitle}>Server</Text>
      <View style={styles.card}>
        <View style={styles.row}>
          <Text style={styles.label}>Enabled</Text>
          <Switch value={enabled} onValueChange={toggle} disabled={busy} testID="mcp-enabled"
            trackColor={{ false: colors.disabled, true: colors.accent }} />
        </View>
        {serverError && <Text style={styles.revoke} testID="mcp-server-error">{serverError}</Text>}
        {enabled && (
          <Text style={styles.hint}>
            {`http://${lanBind ? (ip ?? "…") : MCP_LOOPBACK}:${MCP_PORT}/mcp`}
            {"\n"}
            {lanBind
              ? "Reachable from any device on this Wi-Fi over plain HTTP. Data stays on the phone."
              : `On-device only (loopback). Connect a computer over USB with: adb forward tcp:${MCP_PORT} tcp:${MCP_PORT}`}
          </Text>
        )}
        <View style={styles.row}>
          <Text style={styles.label}>Allow access from Wi-Fi</Text>
          <Switch value={lanBind} onValueChange={toggleLan} disabled={busy} testID="mcp-lan"
            trackColor={{ false: colors.disabled, true: colors.accent }} />
        </View>
        <Text style={styles.hint}>
          Off = the server binds 127.0.0.1 and nothing on the network can reach it.
        </Text>
      </View>

      <Text style={styles.sectionTitle}>Clients</Text>
      <View style={styles.card}>
        {clientsError ? (
          <View style={styles.row}>
            <Text style={[styles.revoke, { flex: 1 }]} testID="mcp-clients-error">{clientsError}</Text>
            <TouchableOpacity onPress={() => void loadClients()} testID="mcp-clients-retry">
              <Text style={styles.label}>{t("mcp.clients.retry")}</Text>
            </TouchableOpacity>
          </View>
        ) : clients.length === 0 ? (
          <Text style={styles.hint}>No clients yet.</Text>
        ) : null}
        {!clientsError && clients.map((c) => (
          <View key={c.id} style={styles.row}>
            <Text style={styles.label} numberOfLines={1}>{c.name}</Text>
            <TouchableOpacity onPress={() => revoke(c)} testID={`mcp-revoke-${c.id}`}>
              <Text style={styles.revoke}>Revoke</Text>
            </TouchableOpacity>
          </View>
        ))}
        <TextInput
          style={styles.input}
          value={newName}
          onChangeText={setNewName}
          placeholder="Name this client (e.g. MacBook — Claude Code)"
          placeholderTextColor={colors.textPlaceholder}
          testID="mcp-client-name"
        />
        <TouchableOpacity
          style={[styles.btn, styles.btnPrimary, (!newName.trim() || adding) && { opacity: 0.5 }]}
          onPress={addClient}
          activeOpacity={0.8}
          disabled={!newName.trim() || adding}
          testID="mcp-add-client"
        >
          <Text style={styles.btnPrimaryText}>Add client</Text>
        </TouchableOpacity>
      </View>
    </KeyboardAwareScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bg },
  content: { padding: spacing.lg, paddingBottom: spacing.xxl },
  sectionTitle: { ...typography.sectionTitle, color: colors.textSecondary, marginTop: spacing.lg, marginBottom: spacing.sm },
  card: { backgroundColor: colors.surface, borderRadius: radii.lg, padding: spacing.lg, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border },
  row: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", paddingVertical: spacing.sm, gap: spacing.md },
  label: { ...typography.body, color: colors.textPrimary, flexShrink: 1 },
  hint: { ...typography.caption, color: colors.textMuted, marginTop: spacing.sm },
  revoke: { ...typography.body, color: colors.error, fontWeight: "600" },
  input: { ...typography.body, color: colors.textPrimary, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border, borderRadius: radii.md, paddingHorizontal: spacing.md, paddingVertical: spacing.sm, marginTop: spacing.md },
  btn: { borderRadius: radii.md, paddingVertical: spacing.md, alignItems: "center", marginTop: spacing.md },
  btnPrimary: { backgroundColor: colors.accent },
  btnPrimaryText: { ...typography.button, color: colors.userText },
});
