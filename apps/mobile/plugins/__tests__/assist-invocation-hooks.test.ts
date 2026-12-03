// The MainActivity half of the assistant invocation ownership contract. MainActivity is
// generated, so its five lifecycle forwards are injected by with-system-actions. If they are
// missing the native contract is silently inert (no instance is ever bound, and Done can close
// nothing), so an unrecognised template must fail the prebuild rather than be skipped.

/* eslint-disable @typescript-eslint/no-require-imports */

jest.mock("expo/config-plugins", () => ({
  withMainActivity: (config: unknown) => config,
  withMainApplication: (config: unknown) => config,
  withDangerousMod: (config: unknown) => config,
  withAppBuildGradle: (config: unknown) => config,
  withGradleProperties: (config: unknown) => config,
  withAndroidManifest: (config: unknown) => config,
}));

const { applyAssistInvocationHooks } = require("../with-system-actions");

// The Expo SDK 55 / RN 0.83 template as generated for this app (android/ is not tracked).
const TEMPLATE = `package com.postcog.lodnarb

import android.os.Build
import android.os.Bundle

import com.facebook.react.ReactActivity
import com.facebook.react.ReactActivityDelegate

class MainActivity : ReactActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    setTheme(R.style.AppTheme);
    super.onCreate(null)
  }

  override fun getMainComponentName(): String = "main"
}
`;

describe("assistant invocation hooks in MainActivity", () => {
  const out: string = applyAssistInvocationHooks(TEMPLATE);

  it("binds or refuses a new instance right after onCreate, with its real saved state", () => {
    expect(out).toMatch(
      /super\.onCreate\(null\)\n\s+LodnarbAssistInvocations\.onActivityCreated\(this, savedInstanceState\)/,
    );
  });

  it.each([
    ["onNewIntent", "LodnarbAssistInvocations.onActivityNewIntent(this, intent)"],
    ["onUserLeaveHint", "LodnarbAssistInvocations.onActivityUserLeaveHint(this)"],
    ["onSaveInstanceState", "LodnarbAssistInvocations.onActivitySaveInstanceState(this, outState)"],
    ["onDestroy", "LodnarbAssistInvocations.onActivityDestroyed(this)"],
  ])("forwards %s", (method, call) => {
    expect(out).toContain(`override fun ${method}(`);
    expect(out).toContain(call);
    expect(out.split(`override fun ${method}(`)).toHaveLength(2);
  });

  it("calls through to the superclass in every override", () => {
    for (const s of [
      "super.onNewIntent(intent)",
      "super.onUserLeaveHint()",
      "super.onSaveInstanceState(outState)",
      "super.onDestroy()",
    ]) {
      expect(out).toContain(s);
    }
  });

  it("imports Intent once", () => {
    expect(out.match(/^import android\.content\.Intent$/gm)).toHaveLength(1);
  });

  it("is idempotent over an already-hooked tree", () => {
    expect(applyAssistInvocationHooks(out)).toBe(out);
  });

  it("adds the Bundle import the saved-state hooks need when the template lacks it, once", () => {
    const noBundle = applyAssistInvocationHooks(TEMPLATE.replace("import android.os.Bundle\n", ""));
    expect(noBundle.match(/^import android\.os\.Bundle$/gm)).toHaveLength(1);
    expect(out.match(/^import android\.os\.Bundle$/gm)).toHaveLength(1);
  });

  it("hooks a CRLF template the same way", () => {
    const crlf = applyAssistInvocationHooks(TEMPLATE.replace(/\n/g, "\r\n"));
    expect(crlf).toContain("LodnarbAssistInvocations.onActivityCreated(this, savedInstanceState)");
    expect(crlf.match(/^import android\.content\.Intent\r?$/gm)).toHaveLength(1);
  });

  it.each([
    ["the Bundle import", "import android.os.Bundle\n"],
    ["the onCreate hook", "\n    LodnarbAssistInvocations.onActivityCreated(this, savedInstanceState)"],
    ["the onSaveInstanceState hook", "LodnarbAssistInvocations.onActivitySaveInstanceState(this, outState)"],
    ["the onDestroy hook", "LodnarbAssistInvocations.onActivityDestroyed(this)"],
  ])("throws on an already-marked tree missing %s, rather than building it inert", (_what, piece) => {
    expect(() => applyAssistInvocationHooks(out.replace(piece, ""))).toThrow(/hooks are incomplete/);
  });

  it("throws on an already-marked tree with a hook duplicated", () => {
    const dup = out.replace(
      "LodnarbAssistInvocations.onActivityDestroyed(this)",
      "LodnarbAssistInvocations.onActivityDestroyed(this)\n    LodnarbAssistInvocations.onActivityDestroyed(this)",
    );
    expect(() => applyAssistInvocationHooks(dup)).toThrow(/has 2 of/);
  });

  it("throws on a template it cannot recognise, rather than producing an inert contract", () => {
    expect(() => applyAssistInvocationHooks(TEMPLATE.replace("super.onCreate(null)", "init()"))).toThrow(
      /expected template/,
    );
  });

  it("throws instead of duplicating an override the template already has", () => {
    const withOwn = TEMPLATE.replace(
      'override fun getMainComponentName(): String = "main"',
      'override fun getMainComponentName(): String = "main"\n  override fun onUserLeaveHint() {}',
    );
    expect(() => applyAssistInvocationHooks(withOwn)).toThrow(/already overrides onUserLeaveHint/);
  });
});
