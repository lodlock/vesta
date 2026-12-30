import React from "react";
import { Alert } from "react-native";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { expectDisabled, press, toggle, typeText } from "./helpers/press";

const mockEnable = jest.fn();
const mockDisable = jest.fn();
const mockIsEnabled = jest.fn();
const mockIsLan = jest.fn();
const mockSetLan = jest.fn();
const mockListClients = jest.fn();
const mockCreateClient = jest.fn();
const mockRevokeClient = jest.fn();

jest.mock("../../lib/mcp/mcp-lifecycle", () => ({
  enableMcpServer: (...a: unknown[]) => mockEnable(...a),
  disableMcpServer: (...a: unknown[]) => mockDisable(...a),
  isMcpEnabled: (...a: unknown[]) => mockIsEnabled(...a),
  isMcpLanBindEnabled: (...a: unknown[]) => mockIsLan(...a),
  setMcpLanBind: (...a: unknown[]) => mockSetLan(...a),
  MCP_PORT: 8765,
  MCP_LOOPBACK: "127.0.0.1",
}));
jest.mock("../../lib/mcp/pairing-store", () => ({
  createClient: (...a: unknown[]) => mockCreateClient(...a),
  listClients: (...a: unknown[]) => mockListClients(...a),
  revokeClient: (...a: unknown[]) => mockRevokeClient(...a),
}));

import McpScreen from "../mcp";

let tree: ReactTestRenderer;
const mount = async () => {
  await act(async () => { tree = renderer.create(<McpScreen />); });
  await act(async () => { await Promise.resolve(); });
};
const text = () => JSON.stringify(tree.toJSON());

beforeEach(() => {
  jest.spyOn(Alert, "alert").mockReset();
  mockEnable.mockReset().mockResolvedValue({ ip: "127.0.0.1" });
  mockDisable.mockReset().mockResolvedValue(undefined);
  mockIsEnabled.mockReset().mockResolvedValue(false);
  mockIsLan.mockReset().mockResolvedValue(false);
  mockSetLan.mockReset().mockResolvedValue({ ip: "192.168.1.2" });
  mockListClients.mockReset().mockResolvedValue([]);
  mockCreateClient.mockReset().mockResolvedValue({ id: "c1", name: "Laptop", token: "tok123" });
  mockRevokeClient.mockReset().mockResolvedValue(undefined);
});
afterEach(() => act(() => tree.unmount()));

it("shows real server state when auto-start fails and surfaces listClients failures", async () => {
  mockIsEnabled.mockResolvedValue(true);
  mockEnable.mockRejectedValue(new Error("port busy"));
  mockListClients.mockRejectedValue(new Error("db locked"));
  await mount();
  expect(tree.root.findByProps({ testID: "mcp-enabled" }).props.value).toBe(false);
  expect(text()).toContain("port busy");
  expect(text()).toContain("db locked");
  expect(text()).not.toContain("No clients yet.");

  mockListClients.mockResolvedValue([{ id: "c1", name: "Laptop", token: "t" }]);
  await press(tree, "mcp-clients-retry");
  expect(text()).toContain("Laptop");
});

it("enables/disables server, toggles LAN with confirm, adds client once without fake command, and revokes", async () => {
  await mount();
  expectDisabled(tree, "mcp-add-client");

  // Adding a client while server is off creates nothing, keeps typed name, and explains what to do.
  await typeText(tree, "mcp-client-name", "Laptop");
  await press(tree, "mcp-add-client");
  expect(mockCreateClient).not.toHaveBeenCalled();
  expect(tree.root.findByProps({ testID: "mcp-client-name" }).props.value).toBe("Laptop");
  expect((Alert.alert as jest.Mock).mock.calls[0][1]).toContain("Enable the MCP server first");
  expect((Alert.alert as jest.Mock).mock.calls[0][1]).not.toContain("Client added");

  // Enable server, double-tap add client -> creates one client and shows working loopback adb forward command.
  (Alert.alert as jest.Mock).mockReset();
  let resolveCreate!: (v: unknown) => void;
  mockCreateClient.mockReturnValue(new Promise((r) => { resolveCreate = r; }));
  mockListClients.mockResolvedValue([{ id: "c2", name: "Laptop", token: "tok2" }]);
  await toggle(tree, "mcp-enabled", true);
  expect(tree.root.findByProps({ testID: "mcp-enabled" }).props.value).toBe(true);
  const addNode = tree.root.findByProps({ testID: "mcp-add-client" });
  await act(async () => {
    const p1 = addNode.props.onPress();
    const p2 = addNode.props.onPress();
    resolveCreate({ id: "c2", name: "Laptop", token: "tok2" });
    await Promise.all([p1, p2]);
  });
  expect(mockCreateClient).toHaveBeenCalledTimes(1);
  expect((Alert.alert as jest.Mock).mock.calls[0][1]).toContain("adb forward tcp:8765 tcp:8765");

  // LAN toggle on asks first; without Wi-Fi IP creates nothing, keeps typed name, and does NOT print <phone-ip>.
  (Alert.alert as jest.Mock).mockReset();
  mockCreateClient.mockClear();
  mockSetLan.mockResolvedValue({ ip: null });
  await toggle(tree, "mcp-lan", true);
  const lanButtons = (Alert.alert as jest.Mock).mock.calls[0][2] as { text: string; onPress?: () => void }[];
  await act(async () => { await lanButtons.find((b) => b.text === "Expose")!.onPress!(); });
  (Alert.alert as jest.Mock).mockReset();
  await typeText(tree, "mcp-client-name", "Tablet");
  await press(tree, "mcp-add-client");
  expect(mockCreateClient).not.toHaveBeenCalled();
  expect(tree.root.findByProps({ testID: "mcp-client-name" }).props.value).toBe("Tablet");
  expect((Alert.alert as jest.Mock).mock.calls[0][1]).not.toContain("Client added");
  expect((Alert.alert as jest.Mock).mock.calls[0][1]).not.toContain("<phone-ip>");
  expect((Alert.alert as jest.Mock).mock.calls[0][1]).toContain("no Wi-Fi address");

  // Revoke client.
  (Alert.alert as jest.Mock).mockReset();
  await press(tree, "mcp-revoke-c2");
  const revokeButtons = (Alert.alert as jest.Mock).mock.calls[0][2] as { text: string; onPress?: () => void }[];
  await act(async () => { await revokeButtons.find((b) => b.text === "Revoke")!.onPress!(); });
  expect(mockRevokeClient).toHaveBeenCalledWith("c2");
});
