// Tests for shake-to-report: route allowlist for every file under app/, exclusions,
// listening rules, event-log area matching, ShakeReportPrompt, and settings.

import fs from "fs";
import path from "path";
import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import {
  APP_ROUTE_NAMES,
  eventMatchesRouteArea,
  isBugReportRoute,
  routeNameOf,
  shouldListenForShake,
} from "../shake";
import { ShakeReportPrompt } from "../../../components/ShakeReportPrompt";
import {
  DEFAULT_SETTINGS,
  getSettings,
  setSettings,
  subscribeBugReportSettings,
  __forgetForTests,
} from "../store";

const mockMeta = new Map<string, string>();
jest.mock("uuid", () => ({ v4: () => "shake-test-uuid" }));
jest.mock("expo-sqlite", () => ({
  openDatabaseSync: () => ({
    execSync: () => undefined,
    getFirstSync: (sql: string, key?: string) => {
      if (sql.includes("PRAGMA user_version")) return { user_version: 2 };
      if (sql.includes("SELECT value FROM meta") && key !== undefined) {
        const value = mockMeta.get(key);
        return value === undefined ? null : { value };
      }
      return null;
    },
    runSync: (sql: string, ...args: unknown[]) => {
      if (sql.includes("INSERT OR REPLACE INTO meta")) {
        mockMeta.set(String(args[0]), String(args[1]));
      }
    },
    getAllSync: () => [],
    withTransactionSync: (fn: () => void) => fn(),
  }),
}));

jest.mock("../../native/bug-reports", () => ({
  noBackupDirectory: () => "/data/user/0/com.postcog.lodnarb/no_backup",
}));

function listAppRoutes(dir: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "__tests__") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listAppRoutes(full, `${prefix}/${entry.name}`));
      continue;
    }
    if (!/\.(tsx|ts)$/.test(entry.name)) continue;
    if (entry.name.startsWith("_") || entry.name.startsWith("+")) continue;
    const stem = entry.name.replace(/\.(tsx|ts)$/, "");
    const raw = `${prefix}/${stem}`;
    const normalized = raw.replace(/\/\([^/]+\)/g, "").replace(/\/index$/, "") || "/";
    out.push(normalized);
  }
  return out;
}

describe("route allowlist and privacy", () => {
  const appDir = path.resolve(__dirname, "../../../app");
  const routes = listAppRoutes(appDir);

  it("maps every route file in app/ to a non-unknown route name", () => {
    expect(routes.length).toBeGreaterThan(15);
    for (const route of routes) {
      expect(APP_ROUTE_NAMES[route]).toBeDefined();
      expect(routeNameOf(route)).not.toBe("unknown");
    }
  });

  it("strips route groups, query parameters, hashes, and trailing slashes", () => {
    expect(routeNameOf("/(shell)")).toBe("chat");
    expect(routeNameOf("/(shell)/index")).toBe("chat");
    expect(routeNameOf("/(shell)/settings")).toBe("settings");
    expect(routeNameOf("/music?songId=secret-123&title=PrivateSong#verse")).toBe("music");
    expect(routeNameOf("/bug-report?id=abc")).toBe("bug-report");
    expect(routeNameOf("/models/")).toBe("models");
    expect(routeNameOf("/unlisted/secret-param")).toBe("unknown");
    expect(routeNameOf(null)).toBe("unknown");
    expect(routeNameOf(undefined)).toBe("unknown");
  });

  it("excludes all bug report screens and honors app/assist/switch state", () => {
    expect(isBugReportRoute("/bug-report")).toBe(true);
    expect(isBugReportRoute("/bug-reports")).toBe(true);
    expect(isBugReportRoute("/bug-report-preview")).toBe(true);
    expect(isBugReportRoute("/music")).toBe(false);

    expect(shouldListenForShake({ enabled: true, appActive: true, assistActive: false, route: "/music" })).toBe(true);
    expect(shouldListenForShake({ enabled: false, appActive: true, assistActive: false, route: "/music" })).toBe(false);
    expect(shouldListenForShake({ enabled: true, appActive: false, assistActive: false, route: "/music" })).toBe(false);
    expect(shouldListenForShake({ enabled: true, appActive: true, assistActive: true, route: "/music" })).toBe(false);
    expect(shouldListenForShake({ enabled: true, appActive: true, assistActive: false, route: "/bug-report" })).toBe(false);
    expect(shouldListenForShake({ enabled: true, appActive: true, assistActive: false, route: "/bug-reports" })).toBe(false);
    expect(shouldListenForShake({ enabled: true, appActive: true, assistActive: false, route: "/bug-report-preview" })).toBe(false);
  });

  it("matches event log areas for the originating screen", () => {
    expect(eventMatchesRouteArea({ category: "action", event: "music.start_failed" }, "/music")).toBe(true);
    expect(eventMatchesRouteArea({ category: "chat", event: "turn_start" }, "/music")).toBe(false);
    expect(eventMatchesRouteArea({ category: "lifecycle", event: "bigmoe_engine_start" }, "/models")).toBe(true);
    expect(eventMatchesRouteArea({ category: "lifecycle", event: "bigmoe_load" }, "/diagnostics")).toBe(true);
    expect(eventMatchesRouteArea({ category: "chat", event: "turn_end" }, "/")).toBe(true);
    expect(eventMatchesRouteArea({ category: "navigation", event: "tab_open" }, "/settings")).toBe(true);
  });
});

describe("shake settings and prompt", () => {
  beforeEach(() => {
    mockMeta.clear();
    __forgetForTests();
  });

  it("defaults shake to on with normal strength and notifies listeners on change", () => {
    expect(getSettings()).toMatchObject({ shakeToReport: true, shakeSensitivity: "normal" });
    const seen: unknown[] = [];
    const unsub = subscribeBugReportSettings((s) => seen.push(s));
    setSettings({ ...DEFAULT_SETTINGS, shakeToReport: false, shakeSensitivity: "strong" });
    expect(getSettings()).toMatchObject({ shakeToReport: false, shakeSensitivity: "strong" });
    expect(seen).toHaveLength(1);
    unsub();

    // Invalid persisted values fall back to safe defaults.
    mockMeta.set("settings", JSON.stringify({ shakeToReport: "yes", shakeSensitivity: "extreme" }));
    expect(getSettings()).toMatchObject({ shakeToReport: true, shakeSensitivity: "normal" });
  });

  it("renders Report, Not now, and Turn off shaking", () => {
    const onReport = jest.fn();
    const onNotNow = jest.fn();
    const onTurnOff = jest.fn();
    let tree!: ReactTestRenderer;
    act(() => {
      tree = create(React.createElement(ShakeReportPrompt, { visible: true, onReport, onNotNow, onTurnOff }));
    });
    const press = (id: string) => {
      const node = tree.root.findByProps({ testID: id });
      act(() => node.props.onPress());
    };
    press("shake-report-confirm");
    press("shake-report-not-now");
    press("shake-report-turn-off");
    expect(onReport).toHaveBeenCalledTimes(1);
    expect(onNotNow).toHaveBeenCalledTimes(1);
    expect(onTurnOff).toHaveBeenCalledTimes(1);
    act(() => tree.unmount());
  });
});
