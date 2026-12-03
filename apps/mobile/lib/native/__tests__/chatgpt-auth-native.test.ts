// The ChatGPT sign-in native layer, asserted two ways:
//
//  1. The TS bridge (`lib/native/chatgpt-auth.ts`) normalizes native shapes and reports a
//     missing module as unavailable rather than guessing.
//  2. Source contracts of the authoritative Kotlin. `native/android` has no JVM unit-test
//     harness, so the security-relevant choices are pinned against the source the config
//     plugin copies into the generated tree (as the redaction parity tests do). These are not
//     a substitute for the physical sign-in test.

/* eslint-disable @typescript-eslint/no-require-imports -- the bridge is required after its native mock is set */

import { readFileSync } from "fs";
import { join } from "path";

const mockModule: Record<string, jest.Mock> = {};
jest.mock("react-native", () => ({
  Platform: { OS: "android" },
  NativeModules: { get LodnarbChatGptAuth() { return Object.keys(mockModule).length ? mockModule : undefined; } },
}));

const KT = join(__dirname, "../../../native/android/src/main/java/com/postcog/lodnarb");
const src = (f: string) => readFileSync(join(KT, f), "utf8");

beforeEach(() => {
  for (const k of Object.keys(mockModule)) delete mockModule[k];
});

describe("TS bridge", () => {
  it("is unavailable when the module is absent", () => {
    const m = require("../chatgpt-auth") as typeof import("../chatgpt-auth");
    expect(m.chatGptAuthAvailable()).toBe(false);
    return expect(m.nativeSignInPort.getHostId()).rejects.toThrow(/not available/);
  });

  it("passes only contract callback parameters through, and maps unknown statuses to unknown_transaction", async () => {
    mockModule.startCallbackListener = jest.fn(async () => ({ port: 50123 }));
    mockModule.secretRead = jest.fn();
    mockModule.awaitCallback = jest.fn(async () => ({ status: "callback", params: { code: "c", state: "s", client_id: "oaiapp_1", extra: "x", scope: "a b" } }));
    const m = require("../chatgpt-auth") as typeof import("../chatgpt-auth");
    expect(m.chatGptAuthAvailable()).toBe(true);
    expect(await m.nativeSignInPort.startCallbackListener("tx", "s".repeat(43), 1000)).toEqual({ port: 50123 });
    expect(await m.nativeSignInPort.awaitCallback("tx")).toEqual({ status: "callback", params: { code: "c", state: "s", client_id: "oaiapp_1", scope: "a b" } });
    mockModule.awaitCallback.mockResolvedValueOnce({ status: "weird" });
    expect(await m.nativeSignInPort.awaitCallback("tx")).toEqual({ status: "unknown_transaction" });
    mockModule.awaitCallback.mockResolvedValueOnce({ status: "timeout" });
    expect(await m.nativeSignInPort.awaitCallback("tx")).toEqual({ status: "timeout" });
  });

  it("secret store results are normalized; anything unexpected is unreadable/error, never ok", async () => {
    mockModule.secretRead = jest.fn(async () => ({ status: "ok", json: "{}", generation: 3 }));
    mockModule.secretWrite = jest.fn(async () => ({ status: "conflict", currentGeneration: 4 }));
    const m = require("../chatgpt-auth") as typeof import("../chatgpt-auth");
    expect(await m.nativeSecretStore.read("r")).toEqual({ status: "ok", json: "{}", generation: 3 });
    expect(await m.nativeSecretStore.write("r", "{}", 3)).toEqual({ status: "conflict", currentGeneration: 4 });
    mockModule.secretRead.mockResolvedValueOnce({ status: "ok" });
    expect(await m.nativeSecretStore.read("r")).toEqual({ status: "unreadable", reason: "unknown", generation: null });
    mockModule.secretRead.mockResolvedValueOnce({ status: "unreadable", reason: "key_invalidated", generation: 2 });
    expect(await m.nativeSecretStore.read("r")).toEqual({ status: "unreadable", reason: "key_invalidated", generation: 2 });
    mockModule.secretWrite.mockResolvedValueOnce({ status: "ok" });
    expect(await m.nativeSecretStore.write("r", "{}", 1)).toEqual({ status: "error", reason: "unknown" });
  });
});

describe("Kotlin source contracts", () => {
  it("the callback listener binds 127.0.0.1 on an ephemeral port and serves only GET /auth/callback", () => {
    const s = src("LodnarbOAuthCallbackServer.kt");
    expect(s).toContain('const val LOOPBACK = "127.0.0.1"');
    expect(s).toContain(") : NanoHTTPD(LOOPBACK, 0)");
    expect(s).toContain('const val CALLBACK_PATH = "/auth/callback"');
    expect(s).toContain("session.method != Method.GET || session.uri != CALLBACK_PATH");
    expect(s).not.toMatch(/localhost|0\.0\.0\.0/);
  });

  it("a wrong state is answered and ignored (constant-time compare); only the first valid request completes", () => {
    const s = src("LodnarbOAuthCallbackServer.kt");
    expect(s).toContain("MessageDigest.isEqual");
    expect(s).toMatch(/return respond\(Response\.Status\.BAD_REQUEST, MISMATCH\)\s*\n\s*}\s*\n\s*synchronized\(this\)/);
    expect(s).toContain("if (done) return respond(Response.Status.GONE, USED)");
    expect(s).toContain('setOf("code", "state", "client_id", "scope", "error", "error_description")');
  });

  it("the completion pages are fixed strings: nothing from the request is echoed, and no logging", () => {
    const s = src("LodnarbOAuthCallbackServer.kt");
    const pages = s.slice(s.indexOf("private val DONE"), s.indexOf("@Volatile"));
    expect(pages).not.toMatch(/\$\{?(params|state|code|session)/);
    expect(s).not.toMatch(/\bLog\.|println/);
    expect(s).toContain('"Cache-Control", "no-store"');
    expect(s).toContain('"Referrer-Policy", "no-referrer"');
  });

  it("the module: one active transaction, timeout and cancel stop the server, and nothing is logged", () => {
    const s = src("LodnarbChatGptAuthModule.kt");
    expect(s).toContain('override fun getName(): String = "LodnarbChatGptAuth"');
    expect(s).toContain('current?.let { finish(it, Outcome("superseded", null)) }');
    expect(s).toContain('finish(tx, Outcome("timeout", null))');
    expect(s).toContain('finish(it, Outcome("cancelled", null))');
    expect(s).toContain("tx.server.stop()");
    expect(s).not.toMatch(/\bLog\.|println/);
  });

  it("host id: urn:uuid v4, in noBackupFilesDir, written atomically — from no personal identifier", () => {
    const s = src("LodnarbChatGptAuthModule.kt");
    expect(s).toContain('"urn:uuid:${UUID.randomUUID()}"');
    expect(s).toContain('File(reactApplicationContext.noBackupFilesDir, "lodnarb-host")');
    expect(s).toContain("StandardCopyOption.ATOMIC_MOVE");
    expect(s).not.toMatch(/ANDROID_ID|AdvertisingId|getAccounts|email/i);
  });

  it("RS256: SHA256withRSA over the ASCII signing input, keys under 2048 bits refused", () => {
    const s = src("LodnarbChatGptAuthModule.kt");
    expect(s).toContain('Signature.getInstance("SHA256withRSA")');
    expect(s).toContain("modulus.bitLength() < 2048");
    expect(s).toContain("signingInput.toByteArray(Charsets.US_ASCII)");
  });

  it("secret store: non-exportable AndroidKeyStore AES-256-GCM, noBackupFilesDir, atomic, CAS, ref-bound AAD", () => {
    const s = src("LodnarbSecretStore.kt");
    expect(s).toContain('KEYSTORE = "AndroidKeyStore"');
    expect(s).toContain("KeyProperties.BLOCK_MODE_GCM");
    expect(s).toContain(".setKeySize(256)");
    expect(s).toContain(".setRandomizedEncryptionRequired(true)");
    expect(s).toContain("File(context.noBackupFilesDir, DIR)");
    expect(s).toContain("StandardCopyOption.ATOMIC_MOVE");
    expect(s).toContain("out.fd.sync()");
    expect(s).toContain('"$ref#$generation"');
    expect(s).toContain("currentGeneration != expectedGeneration");
    expect(s).toContain('ReadResult.Unreadable("key_invalidated", generation)');
    // Unreadable is reported, never thrown or silently deleted on read.
    const read = s.slice(s.indexOf("private fun readLocked"), s.indexOf("fun write("));
    expect(read).not.toContain("delete");
    expect(s).not.toMatch(/\bLog\.|println/);
  });

  it("the module is registered unconditionally (not an optional build feature)", () => {
    expect(src("SystemActionsPackage.kt")).toMatch(/McpServerModule\(reactContext\),\s*\n\s*LodnarbChatGptAuthModule\(reactContext\),/);
  });
});
