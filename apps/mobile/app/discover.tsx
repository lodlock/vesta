// Optional modules and official add-ons.

import { MusicAddonSwitch } from "../components/music/MusicAddonSwitch";
import { DestinationRow } from "../components/shell/DestinationRow";
import { ShellEmpty, ShellPage, ShellSection } from "../components/shell/ShellList";
import { shellStrings } from "../lib/navigation/strings";
import { useChatStore } from "../lib/store/chat-store";
import { t } from "../lib/strings";
import { View } from "react-native";
import { spacing } from "../lib/theme";

export default function DiscoverScreen() {
  const s = shellStrings(useChatStore((st) => st.language));
  return (
    <ShellPage>
      <ShellSection title={t("music.addons.section")}>
        <View style={{ padding: spacing.lg }}>
          <MusicAddonSwitch />
        </View>
      </ShellSection>
      <ShellEmpty title={s.discoverEmptyTitle} body={`${s.discoverEmptyBody}\n\n${s.discoverModels}`} />
      <ShellSection title={s.homeGoTo}>
        <DestinationRow id="core.models" />
      </ShellSection>
    </ShellPage>
  );
}
