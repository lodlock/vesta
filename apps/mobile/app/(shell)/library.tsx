import { DestinationRow } from "../../components/shell/DestinationRow";
import { ShellPage, ShellSection } from "../../components/shell/ShellList";
import { destinationTitle, shellStrings } from "../../lib/navigation/strings";
import { useChatStore } from "../../lib/store/chat-store";

export default function LibraryScreen() {
  const language = useChatStore((s) => s.language);
  return (
    <ShellPage>
      <ShellSection title={destinationTitle("core.library", "assistant", language)}>
        <DestinationRow id="core.conversations" />
        <DestinationRow id="core.documents" />
        <DestinationRow id="core.memory" />
      </ShellSection>
      <ShellSection title={shellStrings(language).homeGoTo}>
        <DestinationRow id="core.discover" />
      </ShellSection>
    </ShellPage>
  );
}
