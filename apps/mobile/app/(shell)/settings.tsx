// Settings inside the shell. A tab stays mounted once visited, but the settings screen is written
// for a screen that goes away when it is left: it reads its values as it mounts, and unsaved
// performance edits are deliberately discarded on leaving. So its content is unmounted when the
// user switches to another tab. Screens pushed on top (Models, Diagnostics) do not count as
// leaving, exactly as before.

import { useState } from "react";
import { usePathname } from "expo-router";
import SettingsScreen from "../../components/settings/SettingsScreen";
import { DESTINATIONS } from "../../lib/navigation/destinations";

const OTHER_TABS = new Set<unknown>(
  Object.values(DESTINATIONS).filter((d) => d.route && d.route !== "settings").map((d) => d.href),
);

export default function SettingsTab() {
  const pathname = usePathname();
  const inFront = pathname === DESTINATIONS["core.manage"].href;
  const [open, setOpen] = useState(inFront);

  if (inFront && !open) setOpen(true);
  if (open && OTHER_TABS.has(pathname)) setOpen(false);

  return open ? <SettingsScreen /> : null;
}
