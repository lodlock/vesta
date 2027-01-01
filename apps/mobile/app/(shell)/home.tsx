// Home: the start screen of the workspace-first layout. What is open, what is actually
// configured, and where to go.

import { useCallback, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { useFocusEffect, useRouter } from "expo-router";
import { DestinationRow } from "../../components/shell/DestinationRow";
import { ShellPage, ShellRow, ShellSection } from "../../components/shell/ShellList";
import { isMcpEnabled, isMcpLanBindEnabled } from "../../lib/mcp/mcp-lifecycle";
import { useMusicAddonStore } from "../../lib/music/store";
import { mcpExposure, replyLocation, type McpExposure } from "../../lib/navigation/connectivity";
import { workspaceDestinations } from "../../lib/navigation/destinations";
import { shellStrings } from "../../lib/navigation/strings";
import { t } from "../../lib/strings";
import { useChatStore } from "../../lib/store/chat-store";
import { useThreadRoutingStore } from "../../lib/store/thread-routing-store";
import { colors, spacing, typography } from "../../lib/theme";

export default function HomeScreen() {
  const router = useRouter();
  const s = shellStrings(useChatStore((st) => st.language));
  const conversationId = useChatStore((st) => st.conversationId);
  const title = useChatStore((st) => st.conversationTitle);
  const modelLoaded = useChatStore((st) => st.modelLoaded);
  const modelLoading = useChatStore((st) => st.modelLoading);
  const routing = useThreadRoutingStore((st) => st.byConversation[conversationId]);
  const musicEnabled = useMusicAddonStore((st) => st.config.enabled && st.engineAvailable);
  const [mcp, setMcp] = useState<McpExposure>(null);

  useFocusEffect(
    useCallback(() => {
      let live = true;
      useChatStore.getState().updateModelStatus();
      Promise.all([isMcpEnabled(), isMcpLanBindEnabled()])
        .then(([on, lan]) => {
          if (live) setMcp(mcpExposure(on, lan));
        })
        .catch(() => {
          if (live) setMcp(null);
        });
      return () => {
        live = false;
      };
    }, []),
  );

  return (
    <ShellPage>
      <ShellSection title={s.homeContinue}>
        <ShellRow title={title || s.untitledChat} onPress={() => router.navigate("/")} testID="home-continue" />
      </ShellSection>

      <ShellSection title={s.homeStatus}>
        <View style={styles.status}>
          <Text style={styles.line}>{s.reply[replyLocation(routing)]}</Text>
          <Text style={styles.line}>{modelLoaded ? s.modelLoaded : modelLoading ? s.modelLoading : s.modelNotLoaded}</Text>
          {mcp === "device" || mcp === "network" ? <Text style={styles.line}>{s.mcp[mcp]}</Text> : null}
        </View>
      </ShellSection>

      <ShellSection title={s.homeGoTo}>
        {workspaceDestinations().map((w) => (
          <ShellRow key={w.id} title={w.title} onPress={() => router.navigate(w.href)} />
        ))}
        {musicEnabled ? (
          <ShellRow title={t("music.title")} onPress={() => router.navigate("/music")} testID="home-music" />
        ) : null}
        <ShellRow title={t("images.title")} onPress={() => router.navigate("/images")} testID="home-images" />
        <ShellRow title={t("modules.title")} onPress={() => router.navigate("/modules")} testID="home-modules" />
        <DestinationRow id="core.library" />
        <DestinationRow id="core.models" />
        <DestinationRow id="core.discover" />
      </ShellSection>
    </ShellPage>
  );
}

const styles = StyleSheet.create({
  status: { paddingHorizontal: spacing.lg, paddingVertical: spacing.md, gap: spacing.xs },
  line: { ...typography.bodySmall, color: colors.textPrimary },
});
