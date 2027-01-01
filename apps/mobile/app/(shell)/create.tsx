// Create ("Workspace" in the workspace-first layout): the workspaces optional modules
// and enabled official add-ons offer.

import { useRouter } from "expo-router";
import { DestinationRow } from "../../components/shell/DestinationRow";
import { ShellEmpty, ShellPage, ShellRow, ShellSection } from "../../components/shell/ShellList";
import { useMusicAddonStore } from "../../lib/music/store";
import { workspaceDestinations } from "../../lib/navigation/destinations";
import { destinationTitle, shellStrings } from "../../lib/navigation/strings";
import { useShellStore } from "../../lib/navigation/shell-store";
import { useChatStore } from "../../lib/store/chat-store";
import { t } from "../../lib/strings";

export default function CreateScreen() {
  const router = useRouter();
  const language = useChatStore((s) => s.language);
  const layout = useShellStore((s) => s.layout);
  const musicEnabled = useMusicAddonStore((s) => s.config.enabled && s.engineAvailable);
  const s = shellStrings(language);
  const workspaces = [
    ...workspaceDestinations(),
    ...(musicEnabled ? [{ id: "official.music", href: "/music" as const, title: t("music.title") }] : []),
    { id: "official.images", href: "/images" as const, title: t("images.title") },
  ];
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
