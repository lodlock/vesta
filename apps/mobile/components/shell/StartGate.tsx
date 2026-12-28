// Chooses the screen the navigator starts on, and answers later requests for the chat.
//
// Rendered exactly while the navigator is (the assistant surface takes its place and the navigator
// then starts over), so mounting is "the navigator is starting". The first screen is settled in
// the router's state BEFORE the navigator draws: the chat is neither mounted nor left in the back
// history on the way to Home.

import { useEffect, useLayoutEffect, useState, type ReactNode } from "react";
import { View } from "react-native";
import { router, usePathname } from "expo-router";
import { showChat, startScreen } from "../../lib/navigation/launch";
import { firstScreenMounted } from "../../lib/navigation/first-screen";
import { useShellStore } from "../../lib/navigation/shell-store";
import { colors } from "../../lib/theme";

/** The navigator mounts after this even if the router never reports the start screen. */
const START_SCREEN_WAIT_MS = 300;

export function StartGate({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const chatRequested = useShellStore((s) => s.chatRequested);
  const [start] = useState(() => startScreen(useShellStore.getState()));
  const [open, setOpen] = useState(start === null || start === pathname);
  if (!open && start === pathname) setOpen(true);

  useLayoutEffect(() => {
    useShellStore.getState().launchHandled();
    if (open || start === null) return;
    router.replace(start);
    // Never a blank app: at worst the chat is shown.
    const timer = setTimeout(() => setOpen(true), START_SCREEN_WAIT_MS);
    return () => clearTimeout(timer);
    // Mount only: this is the launch decision, not something to repeat.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => { if (open) firstScreenMounted(); }, [open]);

  // A request for the chat while the app is already showing something.
  useEffect(() => {
    if (!open || !chatRequested) return;
    useShellStore.getState().chatShown();
    if (pathname !== "/") showChat(router);
  }, [open, chatRequested, pathname]);

  return open ? children : <View style={{ flex: 1, backgroundColor: colors.bg }} />;
}
