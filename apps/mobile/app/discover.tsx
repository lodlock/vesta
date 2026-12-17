// Optional modules. There is no module system in this build, so this says so; it lists no
// planned or example modules as if they could be installed.

import { DestinationRow } from "../components/shell/DestinationRow";
import { ShellEmpty, ShellPage, ShellSection } from "../components/shell/ShellList";
import { shellStrings } from "../lib/navigation/strings";
import { useChatStore } from "../lib/store/chat-store";

export default function DiscoverScreen() {
  const s = shellStrings(useChatStore((st) => st.language));
  return (
    <ShellPage>
      <ShellEmpty title={s.discoverEmptyTitle} body={`${s.discoverEmptyBody}\n\n${s.discoverModels}`} />
      <ShellSection title={s.homeGoTo}>
        <DestinationRow id="core.models" />
      </ShellSection>
    </ShellPage>
  );
}
