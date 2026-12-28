// Create ("Workspace" in the workspace-first layout): the workspaces optional modules offer.
// None exist in this build, and nothing here stands in for one.

import { useRouter } from "expo-router";
import { DestinationRow } from "../../components/shell/DestinationRow";
import { ShellEmpty, ShellPage, ShellRow, ShellSection } from "../../components/shell/ShellList";
import { workspaceDestinations } from "../../lib/navigation/destinations";
import { destinationTitle, shellStrings } from "../../lib/navigation/strings";
import { useShellStore } from "../../lib/navigation/shell-store";
import { useChatStore } from "../../lib/store/chat-store";

export default function CreateScreen() {
  const router = useRouter();
  const language = useChatStore((s) => s.language);
  const layout = useShellStore((s) => s.layout);
  const s = shellStrings(language);
  const workspaces = workspaceDestinations();
  return (
    <ShellPage>
      {workspaces.length === 0 ? (
        <ShellEmpty title={s.createEmptyTitle} body={s.createEmptyBody} />
      ) : (
        <ShellSection title={destinationTitle("core.create", layout, language)}>
          {workspaces.map((w) => (
            <ShellRow key={w.id} title={w.title} onPress={() => router.navigate(w.href)} />
          ))}
        </ShellSection>
      )}
      <ShellSection title={s.homeGoTo}>
        <DestinationRow id="core.discover" />
      </ShellSection>
    </ShellPage>
  );
}
