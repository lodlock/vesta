// The two halves of host-control v1 that must agree byte for byte, checked from here.
//
// The `:router` service hashes the prompt and tool-surface strings it hands the
// engine (`RouterSha256.ofUtf8`, Kotlin) and the coordinator compares those digests
// with ones this build computed (`sha256Utf8`, TypeScript). They are only comparable
// if both encode a string to the same UTF-8 bytes and hash it the same way, so both
// are pinned to one shared vector file. The Kotlin side runs its copy in
// `native/android-router/test/RouterSha256Test.kt`; this test runs the TypeScript
// side and checks that the Kotlin test carries every vector verbatim.
//
// The same reading pins the version number and the refusal codes, which are also
// declared once per side.

import fs from "fs";
import path from "path";

import { sha256Utf8 } from "../../crypto/sha256";
import { ROUTER_ERRORS } from "../../router-spike/errors";
import { ROUTER_HOST_CONTROL_VERSION } from "../host-control";
import vectors from "./fixtures/host-control-sha256-vectors.json";

const ROUTER_NATIVE = path.resolve(__dirname, "../../../native/android-router");
const kotlin = (file: string) => fs.readFileSync(path.join(ROUTER_NATIVE, file), "utf8").replace(/\r\n?/g, "\n");

/** A Kotlin string literal for `text`, as the test file spells it. */
function kotlinLiteral(text: string): string {
  return `"${text.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/"/g, '\\"')}"`;
}

describe("the shared SHA-256 vectors", () => {
  it.each(vectors.strings.map((v) => [JSON.stringify(v.text), v.text, v.sha256] as const))(
    "TypeScript hashes %s to the shared digest",
    (_label, text, sha) => {
      expect(sha256Utf8(text)).toBe(sha);
    },
  );

  it.each(vectors.repeats.map((v) => [v.char, v.count, v.sha256] as const))(
    "TypeScript hashes %s × %i to the shared digest",
    (char, count, sha) => {
      expect(sha256Utf8(char.repeat(count))).toBe(sha);
    },
  );

  it("appear in the Kotlin test verbatim, input and digest together", () => {
    const test = kotlin("test/RouterSha256Test.kt");
    for (const v of vectors.strings) {
      expect(test).toContain(`${kotlinLiteral(v.text)} to "${v.sha256}"`);
    }
    for (const v of vectors.repeats) {
      expect(test).toContain(`"${v.char}".repeat(${v.count.toLocaleString("en-US").replace(/,/g, "_")})`);
      expect(test).toContain(`"${v.sha256}"`);
    }
  });
});

describe("the declared-once constants", () => {
  it("agree on the host-control version", () => {
    expect(kotlin("RouterHostControl.kt")).toMatch(new RegExp(`const val VERSION = ${ROUTER_HOST_CONTROL_VERSION}\\b`));
  });

  it("agree on every host-control refusal code", () => {
    const codes = kotlin("RouterResultCodes.kt");
    for (const key of [
      "HOST_CONTROL_UNSUPPORTED",
      "ARTIFACT_PATH",
      "ARTIFACT_MISMATCH",
      "ARTIFACT_CHANGED",
      "CONTRACT_MISMATCH",
      "INSTANCE_RETIRED",
    ] as const) {
      const value = ROUTER_ERRORS[key];
      expect(codes).toContain(`const val ERR_${key} = "${value}"`);
    }
  });

  it("keep the inference protocol at 3 on both sides", () => {
    // Host control is versioned separately precisely so this does not move.
    expect(kotlin("RouterEngines.kt")).toMatch(/const val PROTOCOL_VERSION = 3\b/);
  });
});
