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
  const { href, route } = DESTINATIONS[id];
  return (
    <ShellRow
      title={destinationTitle(id, layout, language)}
      detail={shellStrings(language).detail[id]}
      // A shell route is a tab to switch to; anything else is pushed above the shell.
      onPress={() => (route ? router.navigate(href) : router.push(href))}
      testID={`go-${id}`}
    />
  );
}
