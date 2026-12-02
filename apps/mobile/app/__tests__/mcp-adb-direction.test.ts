// The MCP screen's USB instructions. The server runs ON THE PHONE (loopback by default) and the
// client runs on a computer, so the computer's port must be forwarded TO the phone: `adb forward`.
// `adb reverse` (phone → computer) was shown before build 1207 and leaves the server unreachable.
import * as fs from "fs";
import * as path from "path";

const src = fs.readFileSync(path.join(__dirname, "../mcp.tsx"), "utf8");

it("recommends adb forward, never adb reverse", () => {
  expect(src).toMatch(/adb forward tcp:\$\{MCP_PORT\} tcp:\$\{MCP_PORT\}/);
  expect(src).not.toMatch(/adb reverse tcp/);
});
