// The navigation shell: one set of screens, two arrangements (lib/navigation/destinations.ts).
// The group name does not appear in URLs, so the chat is still `/` and Settings `/settings`.

import { Tabs, useRouter } from "expo-router";
import { Pressable, StyleSheet, Text } from "react-native";
import { ShellTabBar } from "../../components/shell/ShellTabBar";
import {
  BAR,
  DESTINATIONS,
  shellRouteOrder,
  type CoreDestinationId,
  type ShellRoute,
} from "../../lib/navigation/destinations";
import { destinationTitle, shellStrings } from "../../lib/navigation/strings";
import { useShellStore } from "../../lib/navigation/shell-store";
import { useChatStore } from "../../lib/store/chat-store";
import { colors } from "../../lib/theme";

const ID_OF: Record<ShellRoute, CoreDestinationId> = {
  home: "core.home",
  index: "core.assistant",
  create: "core.create",
  library: "core.library",
  settings: "core.manage",
};

export default function ShellLayoutScreen() {
  const router = useRouter();
  const layout = useShellStore((s) => s.layout);
  const language = useChatStore((s) => s.language);

  return (
    <Tabs
      // Back goes to the layout's start screen, then leaves the app.
      backBehavior="firstRoute"
      // The chat draws two dialogs about a model run that is in flight now (fallback consent,
      // stall recovery). They must be able to appear while another tab is in front, as they did
      // over a pushed screen. Detaching the inactive tab would take them down with it.
      detachInactiveScreens={false}
      screenOptions={{
        headerStyle: { backgroundColor: colors.surface },
        headerTintColor: colors.textPrimary,
        headerTitleStyle: { fontWeight: "600", fontSize: 17 },
        headerTitleAlign: "left",
        headerShadowVisible: false,
        sceneStyle: { backgroundColor: colors.bg },
      }}
      tabBar={({ state, insets }) => (
        <ShellTabBar
          current={state.routes[state.index].name}
          bottomInset={insets.bottom}
          onSelect={(route) => router.navigate(DESTINATIONS[ID_OF[route]].href)}
        />
      )}
    >
      {shellRouteOrder(layout).map((route) => {
        const id = ID_OF[route];
        // Reachable, but not in this layout's bar: the header offers the way back.
        const offBar = !BAR[layout].includes(id);
        return (
          <Tabs.Screen
            key={route}
            name={route}
            options={{
              title: route === "index" ? "LODNARB" : destinationTitle(id, layout, language),
              ...(offBar
                ? {
                    headerLeft: () => (
                      <Pressable
                        style={styles.back}
                        onPress={() => router.back()}
                        accessibilityRole="button"
                        accessibilityLabel={shellStrings(language).back}
                        testID="shell-back"
                      >
                        <Text style={styles.backGlyph}>{"‹"}</Text>
                      </Pressable>
                    ),
                  }
                : {}),
            }}
          />
        );
      })}
    </Tabs>
  );
}

const styles = StyleSheet.create({
  back: { width: 48, height: 48, alignItems: "center", justifyContent: "center" },
  backGlyph: { fontSize: 28, color: colors.accent },
});
