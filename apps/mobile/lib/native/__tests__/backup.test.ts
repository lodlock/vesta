// Unit tests for briefs 046 & 048:
// - opt-in backup policy, 25 MB limit, truthful handoff status
// - staging under filesDir/backup-stage (never cacheDir, which Android skips)
// - BackupPolicyCore.MAX_KNOWN_SCHEMA_VERSION matches MIGRATIONS in database.ts
// - automated audit: fails if a new DB column or config key with a secret-like name
//   is added without being scrubbed in BackupPolicyCore.kt
// - defense-in-depth XML rules include only backup-stage/lodnarb.db

import fs from "fs";
import path from "path";
import { MIGRATIONS } from "../../storage/database";
import {
  ANDROID_CLOUD_BACKUP_LIMIT_BYTES,
  isBackupOverCloudLimit,
  isScopeEligibleForCloudBackup,
} from "../backup";

const MOBILE = path.join(__dirname, "..", "..", "..");
const read = (rel: string) => fs.readFileSync(path.join(MOBILE, rel), "utf8");

describe("Android opt-in backup policy and manifest (briefs 046 & 048)", () => {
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

  it("registers LodnarbBackupAgent and scopes XML rules to the scrubbed filesDir snapshot", () => {
    const pluginSrc = read("plugins/with-system-actions.js");
    expect(pluginSrc).toContain('".LodnarbBackupAgent"');
    expect(pluginSrc).toContain('"@xml/lodnarb_backup_rules"');
    expect(pluginSrc).toContain('"@xml/lodnarb_data_extraction_rules"');
    expect(pluginSrc).toContain('"android:fullBackupOnly": "true"');

    const rulesXml = read("native/android/src/main/res/xml/lodnarb_backup_rules.xml");
    const extractXml = read("native/android/src/main/res/xml/lodnarb_data_extraction_rules.xml");
    for (const xml of [rulesXml, extractXml]) {
      expect(xml).toContain('path="backup-stage/lodnarb.db"');
      expect(xml).not.toContain('path="SQLite/lodnarb.db"');
      expect(xml).toContain('<exclude domain="sharedpref" path="." />');
      expect(xml).toContain('<exclude domain="database" path="." />');
      expect(xml).toContain('<exclude domain="external" path="." />');
    }
  });

  it("stages in filesDir (never cacheDir), scrubs+VACUUMs the copy, requires API 30+, and reports handed_to_android", () => {
    const agent = read("native/android/src/main/java/com/postcog/lodnarb/LodnarbBackupAgent.kt");
    expect(agent).toContain("File(filesDir, BackupPolicyCore.STAGE_DIR_NAME)");
    expect(agent).not.toContain("File(cacheDir, STAGE_DIR_NAME)");
    expect(agent).toContain("VACUUM INTO");
    expect(agent).toContain("scrubAndVacuumSnapshot");
    expect(agent).toContain('db.execSQL("VACUUM")');
    expect(agent).toContain("MIN_SUPPORTED_SNAPSHOT_API");
    expect(agent).toContain("STATUS_HANDED_TO_ANDROID");
    expect(agent).not.toContain('"backed_up"');
  });

  it("A.5: keeps BackupPolicyCore.MAX_KNOWN_SCHEMA_VERSION in sync with database.ts MIGRATIONS", () => {
    const policy = read("native/android/src/main/java/com/postcog/lodnarb/BackupPolicyCore.kt");
    const m = /MAX_KNOWN_SCHEMA_VERSION:\s*Int\s*=\s*(\d+)/.exec(policy);
    expect(m).not.toBeNull();
    const ktMax = Number(m![1]);
    const tsMax = MIGRATIONS.reduce((max, mig) => Math.max(max, mig.version), 0);
    expect(ktMax).toBe(tsMax);
  });

  it("A.3: fails if any table column with a secret/token/credential-like name is missing from the scrub list", () => {
    const dbSrc = read("lib/storage/database.ts");
    const policy = read("native/android/src/main/java/com/postcog/lodnarb/BackupPolicyCore.kt");
    const suspectRe = /(token|secret|apikey|api_key|password|credential|oauth|cookie|bearer)/i;

    // Collect table -> columns from CREATE TABLE and ALTER TABLE statements.
    const cols: Array<{ table: string; col: string }> = [];
    for (const m of dbSrc.matchAll(/CREATE TABLE IF NOT EXISTS\s+(\w+)\s*\(([\s\S]*?)\);/gi)) {
      const table = m[1].toLowerCase();
      for (const line of m[2].split(/\r?\n/)) {
        const cm = /^\s*(\w+)\s+(?:TEXT|INTEGER|REAL|BLOB)\b/i.exec(line);
        if (cm) cols.push({ table, col: cm[1].toLowerCase() });
      }
    }
    for (const m of dbSrc.matchAll(/ALTER TABLE\s+(\w+)\s+ADD COLUMN\s+(\w+)\s+/gi)) {
      cols.push({ table: m[1].toLowerCase(), col: m[2].toLowerCase() });
    }

    const scrubbedTables = [...policy.matchAll(/"(\w+)"/g)].map((x) => x[1].toLowerCase());
    const scrubbedCols = [...policy.matchAll(/"(\w+)"\s+to\s+"(\w+)"/g)].map((x) => `${x[1]}.${x[2]}`.toLowerCase());

    const allowedNonSecret = new Set<string>([
      // Integer word/token count for RAG document chunks (not a credential/access token).
      "chunks.token_count",
      // Integer count of generated LLM tokens in compute evidence (not a credential/access token).
      "compute_evidence.generated_tokens",
    ]);
    for (const { table, col } of cols) {
      if (!suspectRe.test(col)) continue;
      const full = `${table}.${col}`;
      if (allowedNonSecret.has(full)) continue;
      const covered = scrubbedTables.includes(table) || scrubbedCols.includes(full);
      expect({ column: full, covered }).toEqual({ column: full, covered: true });
    }
  });
});
