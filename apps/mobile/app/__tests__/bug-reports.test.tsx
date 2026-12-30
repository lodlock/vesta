// The screens: what is shown is what goes out, and choices reach the text.

import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { Alert, FlatList, Switch, Text, TextInput, TouchableOpacity } from "react-native";
import { incident, memoryDatabase, SECRETS } from "../../lib/bug-reports/__tests__/fixtures";

const mockDb = memoryDatabase();
const mockParams: Record<string, string> = {};
const mockRouter = { navigate: jest.fn(), back: jest.fn() };
const mockCopy = jest.fn(async (_label: string, _text: string) => undefined);
const mockSave = jest.fn(async (_name: string, _mime: string, _text: string) => true);
let mockId = 0;
let mockFigures: string[] | null = null;
const mockDiagnostics = jest.fn(async () => ({ at: 1_000, afterRestart: false, text: "diagnostics, first" }));
jest.mock("uuid", () => ({ v4: () => `id-${++mockId}` }));
jest.mock("expo-sqlite", () => ({ openDatabaseSync: (...a: [string, unknown, string]) => mockDb.open(...a) }));
jest.mock("expo-router", () => ({
  useRouter: () => mockRouter,
  useLocalSearchParams: () => mockParams,
  useFocusEffect: (f: () => void) => jest.requireActual("react").useEffect(f, [f]),
}));
jest.mock("../../lib/native/bug-reports", () => ({
  noBackupDirectory: () => "/x/no_backup",
  phoneState: async () => { throw new Error("none"); },
  copySensitive: (label: string, text: string) => mockCopy(label, text),
  saveText: (name: string, mime: string, text: string) => mockSave(name, mime, text),
}));
jest.mock("../../lib/bug-reports/capture", () => ({
  reportNow: async () => "new-id",
  readChat: async (_i: unknown, count: number) => Array.from({ length: Math.min(count, 12) }, (_, n) => ({ at: 1, role: "user", text: `chat line ${n}` })),
  readMemories: async () => ["one memory"],
  readLiveFigures: () => mockFigures,
  readDiagnostics: () => mockDiagnostics(),
}));

jest.mock("../../lib/compute/hardware-report", () => ({ collectHardwareReport: async () => "Chip: SM8550" }));

import BugReportScreen from "../bug-report";
import BugReportPreviewScreen from "../bug-report-preview";
import BugReportsScreen from "../bug-reports";
import * as bugStore from "../../lib/bug-reports/store";
import { createReport, getReport, getSettings, listReports, updateReport } from "../../lib/bug-reports/store";

// React Native loads each part at first use; here, so that the first test does not pay for it.
void [FlatList, Switch, Text, TextInput, TouchableOpacity];

let tree: ReactTestRenderer;
const mount = (node: React.ReactElement) => act(async () => { tree = renderer.create(node); });
const node = (testID: string, prop: string) => tree.root.findAll((n) => n.props.testID === testID && !!n.props[prop])[0];
const press = (testID: string) => act(async () => { await node(testID, "onPress").props.onPress(); });
const shown = () => tree.root.findAll((n) => n.props.testID === "bug-preview-text" && typeof n.type === "string").map((n) => n.props.children).join("\n");

beforeEach(() => {
  jest.clearAllMocks();
  listReports();
  mockDb.raw.exec("DELETE FROM reports; DELETE FROM meta");
  for (const k of Object.keys(mockParams)) delete mockParams[k];
});
afterEach(() => act(async () => tree.unmount()));

it("shows the hardware report before it is copied, and copies what it shows", async () => {
  await mount(<BugReportsScreen />);
  await press("hardware-show");
  expect(mockCopy).not.toHaveBeenCalled();
  expect(node("hardware-text", "children").props.children).toBe("Chip: SM8550");
  await press("hardware-copy");
  expect(mockCopy).toHaveBeenCalledWith("Hardware report", "Chip: SM8550");
  expect(node("hardware-note", "children").props.children).toBe("Copied.");
});

it.each(["markdown", "text", "json"])("copies and saves exactly the shown %s", async (format) => {
  const { id } = createReport(incident(), "draft", "A title");
  mockParams.ids = id;
  await mount(<BugReportPreviewScreen />);
  await press(`bug-format-${format}`);
  await press("bug-copy");
  await press("bug-save");
  const text = shown();
  expect(text).toContain(format === "text" ? "A TITLE" : "A title");
  expect(mockCopy.mock.calls[0][1]).toBe(text);
  expect(mockSave.mock.calls[0][2]).toBe(text);
  for (const secret of SECRETS) expect(text).not.toContain(secret);
  expect(getReport(id)).toMatchObject({ status: "draft", copiedAt: expect.any(Number), exportedAt: expect.any(Number) });
});

it("offers numbered parts or a file for a large text, and loses nothing", async () => {
  mockParams.ids = createReport(incident({ log: Array.from({ length: 3000 }, (_, i) => `a rather long line of the log, number ${i}`) }), "draft", "").id;
  await mount(<BugReportPreviewScreen />);
  expect(node("bug-copy", "onPress")).toBeUndefined();
  const total = tree.root.findAll((n) => /^bug-copy-part-/.test(n.props.testID ?? "") && typeof n.type === "string").length;
  expect(total).toBeGreaterThan(1);
  for (let i = 1; i <= total; i++) await press(`bug-copy-part-${i}`);
  const parts = mockCopy.mock.calls.map(([, text]) => text);
  expect(parts[0]).toContain(`part 1 of ${total}]`);
  await press("bug-save");
  expect(parts.map((p) => p.slice(p.indexOf("\n") + 1)).join("")).toBe(mockSave.mock.calls[0][2]);
});

it("a closed file picker is not noted as saved", async () => {
  mockSave.mockResolvedValueOnce(false);
  const { id } = createReport(incident(), "draft", "");
  mockParams.ids = id;
  await mount(<BugReportPreviewScreen />);
  await press("bug-save");
  expect(getReport(id)!.exportedAt).toBeNull();
});

it("saves edits at once, and a private part only while it is switched on", async () => {
  const { id } = createReport(incident(), "captured", "");
  mockParams.id = id;
  await mount(<BugReportScreen />);
  await act(async () => node("bug-field-title", "onChangeText").props.onChangeText("New title"));
  expect(getReport(id)).toMatchObject({ status: "draft", text: { title: "New title" } });
  const flip = (on: boolean) => act(async () => node("bug-include-chat", "onValueChange").props.onValueChange(on));
  await flip(true);
  expect(getReport(id)!.attached.chat).toHaveLength(2);
  await press("bug-chat-10");
  expect(getReport(id)!.attached.chat).toHaveLength(10);
  await flip(false);
  expect(getReport(id)).toMatchObject({ attached: { chat: null }, include: { chat: false } });
  await press("bug-ready");
  expect(getReport(id)!.status).toBe("ready");
});

it("makes the diagnostic report when it is switched on, again when asked, and removes it when switched off", async () => {
  const { id } = createReport(incident(), "draft", "");
  mockParams.id = id;
  await mount(<BugReportScreen />);
  const turn = (on: boolean) => act(async () => { await node("bug-include-diagnostics", "onValueChange").props.onValueChange(on); });
  expect(mockDiagnostics).not.toHaveBeenCalled();
  expect(node("bug-diagnostics-again", "onPress")).toBeUndefined();
  await turn(true);
  expect(getReport(id)!.attached.diagnostics!.text).toBe("diagnostics, first");
  expect(node("bug-diagnostics-made", "children").props.children).toContain("It stays as it was then");
  mockDiagnostics.mockResolvedValueOnce({ at: 2_000, afterRestart: true, text: "diagnostics, second" });
  await press("bug-diagnostics-again");
  expect(getReport(id)!.attached.diagnostics!.text).toBe("diagnostics, second");
  expect(node("bug-diagnostics-made", "children").props.children).toContain("started again after the fault");
  await turn(false);
  expect(getReport(id)).toMatchObject({ include: { diagnostics: false }, attached: { diagnostics: null } });
});

it("a diagnostic report too large for the clipboard goes out in parts or as a file, whole", async () => {
  const { id, include, attached } = createReport(incident(), "draft", "");
  const text = Array.from({ length: 6_000 }, (_, i) => `diagnostic line ${i}`).join("\n");
  updateReport(id, { include: { ...include, diagnostics: true }, attached: { ...attached, diagnostics: { at: 1, afterRestart: false, text } } });
  mockParams.ids = id;
  await mount(<BugReportPreviewScreen />);
  expect(node("bug-too-large", "children")).toBeDefined();
  await press("bug-save");
  expect(mockSave.mock.calls[0][2].match(/diagnostic line \d+/g)).toHaveLength(6_000);
});

it("the setting for the diagnostic report is off, can be switched on, and is restored", async () => {
  await mount(<BugReportsScreen />);
  expect(getSettings().diagnostics).toBe(false);
  await act(async () => node("bug-option-diagnostics", "onValueChange").props.onValueChange(true));
  expect(getSettings().diagnostics).toBe(true);
  await press("bug-options-reset");
  expect(getSettings().diagnostics).toBe(false);
});

it("lists reports, takes several to the preview, and deletes only after a question", async () => {
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
  const ids = [createReport(incident({ at: 2 }), "draft", "a").id, createReport(incident({ at: 1 }), "draft", "b").id];
  await mount(<BugReportsScreen />);
  await press("bug-select");
  await press("bug-select-all");
  await press("bug-preview-selected");
  expect(mockRouter.navigate).toHaveBeenCalledWith({ pathname: "/bug-report-preview", params: { ids: ids.join(",") } });
  await press("bug-delete-selected");
  expect(listReports()).toHaveLength(2);
  await act(async () => alert.mock.calls[0][2]![1].onPress!());
  expect(listReports()).toHaveLength(0);
  await press("bug-option-json");
  await press("bug-options-reset");
  await press("bug-new");
  expect(mockRouter.navigate).toHaveBeenLastCalledWith({ pathname: "/bug-report", params: { id: "new-id" } });
});

it("offers the live figures around the fault, and says so when there are none", async () => {
  const { id } = createReport(incident(), "draft", "x");
  mockParams.id = id;
  await mount(<BugReportScreen />);
  const add = () => act(async () => { await node("bug-include-figures", "onValueChange").props.onValueChange(true); });
  mockFigures = null;
  await add();
  expect(getReport(id)!.include.figures).toBe(false);
  expect(JSON.stringify(tree.toJSON())).toContain("no live figures were recorded");
  mockFigures = ["utc,batteryC", "x,41"];
  await add();
  expect(getReport(id)).toMatchObject({ include: { figures: true }, attached: { figures: ["utc,batteryC", "x,41"] } });
});

it("still reports saved or copied when recording the hand-out fails afterwards", async () => {
  const { id } = createReport(incident(), "draft", "details");
  mockParams.ids = id;
  const noteSpy = jest.spyOn(bugStore, "noteHandedOut").mockImplementation(() => {
    throw new Error("sqlite busy");
  });
  const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
  const textOfTree = () => tree.root.findAllByType(Text).map((x) => [x.props.children].flat().join("")).join(" | ");
  try {
    await mount(<BugReportPreviewScreen />);
    await press("bug-save");
    expect(textOfTree()).toContain("Saved.");
    expect(textOfTree()).not.toContain("sqlite busy");

    await press("bug-copy");
    expect(textOfTree()).toContain("Copied.");
    expect(textOfTree()).not.toContain("sqlite busy");
  } finally {
    noteSpy.mockRestore();
    warnSpy.mockRestore();
  }
});
