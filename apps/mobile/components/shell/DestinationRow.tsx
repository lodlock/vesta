import { useRouter } from "expo-router";
import { DESTINATIONS, type CoreDestinationId } from "../../lib/navigation/destinations";
import { destinationTitle, shellStrings } from "../../lib/navigation/strings";
import { useShellStore } from "../../lib/navigation/shell-store";
import { useChatStore } from "../../lib/store/chat-store";
import { ShellRow } from "./ShellList";

/** A row that opens a core destination, titled for the current layout and language. */
export function DestinationRow({ id }: { id: CoreDestinationId }) {
  const router = useRouter();
  const layout = useShellStore((s) => s.layout);
  const language = useChatStore((s) => s.language);
  const { href } = DESTINATIONS[id];
  return (
    <ShellRow
      title={destinationTitle(id, layout, language)}
      detail={shellStrings(language).detail[id]}
      // Switches to a tab, or opens the screen above the shell. Never twice, see open-once.test.ts.
      onPress={() => router.navigate(href)}
      testID={`go-${id}`}
    />
  );
}
