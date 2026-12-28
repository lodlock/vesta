import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const plugin = require("../with-local-network");
const app = (attrs: Record<string, string> = {}) => ({ manifest: { application: [{ $: { ...attrs } }] } });
const rule = (m: ReturnType<typeof app>) => m.manifest.application[0].$["android:networkSecurityConfig"];

it("a build without the BigMoE engine may talk to this phone unencrypted, and to nothing else", () => {
  const android = fs.mkdtempSync(path.join(os.tmpdir(), "lodnarb-net-"));
  try {
    plugin.syncFiles(android, true);
    const file = path.join(android, "app/src/main/res/xml/lodnarb_local_network.xml");
    const xml = fs.readFileSync(file, "utf8");
    expect(xml).toContain('<base-config cleartextTrafficPermitted="false" />');
    expect(xml.match(/<domain [^>]*>([^<]*)</g)).toEqual(['<domain includeSubdomains="false">127.0.0.1<']);
    expect(xml).not.toMatch(/bigmoe/);
    plugin.syncFiles(android, false);
    expect(fs.existsSync(file)).toBe(false);
  } finally {
    fs.rmSync(android, { recursive: true, force: true });
  }
});

it("sets the reference once, stands back for the engine's own rule and replaces nobody else's", () => {
  expect(rule(plugin.applyManifest(plugin.applyManifest(app(), true), true))).toBe(plugin.REFERENCE);
  expect(rule(plugin.applyManifest(app({ "android:networkSecurityConfig": plugin.REFERENCE }), false))).toBeUndefined();
  const engine = "@xml/lodnarb_bigmoe_network";
  expect(rule(plugin.applyManifest(app({ "android:networkSecurityConfig": engine }), false))).toBe(engine);
  expect(() => plugin.applyManifest(app({ "android:networkSecurityConfig": "@xml/other" }), true)).toThrow(/already has/);
});

it("is registered in the app", () => {
  expect(require("../../app.json").expo.plugins).toContain("./plugins/with-local-network");
});
