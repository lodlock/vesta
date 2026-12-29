// Unit tests for brief 046: opt-in Android backup policy, limits,
// manifest registration, and XML defense-in-depth rules.

import fs from "fs";
import path from "path";
import {
  ANDROID_CLOUD_BACKUP_LIMIT_BYTES,
  isBackupOverCloudLimit,
  isScopeEligibleForCloudBackup,
} from "../backup";

const MOBILE = path.join(__dirname, "..", "..", "..");

describe("Android opt-in backup policy and manifest (brief 046)", () => {
  it("keeps cloud backup off by default across all scopes and detects the 25 MB limit", () => {
    expect(isScopeEligibleForCloudBackup(false, "chats")).toBe(false);
    expect(isScopeEligibleForCloudBackup(false, "memories")).toBe(false);
    expect(isScopeEligibleForCloudBackup(false, "settings")).toBe(false);
    expect(isScopeEligibleForCloudBackup(true, "chats")).toBe(true);

    expect(
      isBackupOverCloudLimit({
        databaseBytes: ANDROID_CLOUD_BACKUP_LIMIT_BYTES,
        limitBytes: ANDROID_CLOUD_BACKUP_LIMIT_BYTES,
        lastStatus: null,
      }),
    ).toBe(false);
    expect(
      isBackupOverCloudLimit({
        databaseBytes: ANDROID_CLOUD_BACKUP_LIMIT_BYTES + 1,
        limitBytes: ANDROID_CLOUD_BACKUP_LIMIT_BYTES,
        lastStatus: null,
      }),
    ).toBe(true);
    expect(
      isBackupOverCloudLimit({
        databaseBytes: 1024,
        limitBytes: ANDROID_CLOUD_BACKUP_LIMIT_BYTES,
        lastStatus: "too_large",
      }),
    ).toBe(true);
  });

  it("registers LodnarbBackupAgent and defense-in-depth XML rules in with-system-actions.js", () => {
    const pluginSrc = fs.readFileSync(path.join(MOBILE, "plugins/with-system-actions.js"), "utf8");
    expect(pluginSrc).toContain('".LodnarbBackupAgent"');
    expect(pluginSrc).toContain('"@xml/lodnarb_backup_rules"');
    expect(pluginSrc).toContain('"@xml/lodnarb_data_extraction_rules"');
    expect(pluginSrc).toContain('"android:fullBackupOnly": "true"');

    const rulesXml = fs.readFileSync(
      path.join(MOBILE, "native/android/src/main/res/xml/lodnarb_backup_rules.xml"),
      "utf8",
    );
    const extractXml = fs.readFileSync(
      path.join(MOBILE, "native/android/src/main/res/xml/lodnarb_data_extraction_rules.xml"),
      "utf8",
    );
    for (const xml of [rulesXml, extractXml]) {
      expect(xml).toContain('path="SQLite/lodnarb.db"');
      expect(xml).toContain('<exclude domain="sharedpref" path="." />');
      expect(xml).toContain('<exclude domain="database" path="." />');
      expect(xml).toContain('<exclude domain="external" path="." />');
    }
  });

  it("registers LodnarbBackupModule and refuses unsafe paths in BackupPolicyCore", () => {
    const pkg = fs.readFileSync(
      path.join(MOBILE, "native/android/src/main/java/com/postcog/lodnarb/SystemActionsPackage.kt"),
      "utf8",
    );
    expect(pkg).toContain("LodnarbBackupModule(reactContext)");

    const agent = fs.readFileSync(
      path.join(MOBILE, "native/android/src/main/java/com/postcog/lodnarb/LodnarbBackupAgent.kt"),
      "utf8",
    );
    expect(agent).toContain("VACUUM INTO");
    expect(agent).toContain("isRestoreSchemaSafe");
    expect(agent).toContain("exceedsSizeLimit");

    const policy = fs.readFileSync(
      path.join(MOBILE, "native/android/src/main/java/com/postcog/lodnarb/BackupPolicyCore.kt"),
      "utf8",
    );
    for (const marker of ["no_backup/", "music-texts.db", "bug-reports.db", "secret", "token", ".gguf", ".bckp", ".so"]) {
      expect(policy).toContain(marker);
    }
  });
});
