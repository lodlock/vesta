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
import { tempSqliteFile } from "../../storage/__tests__/real-sqlite";
import {
  ANDROID_CLOUD_BACKUP_LIMIT_BYTES,
  isBackupOverCloudLimit,
  isScopeEligibleForCloudBackup,
} from "../backup";

const MOBILE = path.join(__dirname, "..", "..", "..");
const read = (rel: string) => fs.readFileSync(path.join(MOBILE, rel), "utf8");

function parseKtStringList(src: string, listName: string): string[] {
  const re = new RegExp(`val\\s+${listName}:\\s*List<String>\\s*=\\s*listOf\\(([\\s\\S]*?)\\)`);
  const m = re.exec(src);
  if (!m) throw new Error(`Missing list ${listName} in BackupPolicyCore.kt`);
  return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
}

function buildConfigScrubSqlFromPolicy(policy: string): string {
  const exactKeys = parseKtStringList(policy, "SCRUB_CONFIG_EXACT_KEYS");
  const prefixes = parseKtStringList(policy, "SCRUB_CONFIG_PREFIXES");
  const patterns = parseKtStringList(policy, "SCRUB_CONFIG_PATTERNS");
  const exceptions = parseKtStringList(policy, "SCRUB_CONFIG_EXACT_EXCEPTIONS");
  const clauses: string[] = [];
  if (exactKeys.length > 0) {
    clauses.push(`key IN (${exactKeys.map((k) => `'${k}'`).join(", ")})`);
  }
  for (const prefix of prefixes) {
    clauses.push(`key LIKE '${prefix}%'`);
  }
  for (const pattern of patterns) {
    clauses.push(`lower(key) LIKE '${pattern}'`);
  }
  const where = `(${clauses.join(" OR ")})`;
  if (exceptions.length === 0) return `DELETE FROM config WHERE ${where}`;
  return `DELETE FROM config WHERE ${where} AND key NOT IN (${exceptions.map((k) => `'${k}'`).join(", ")})`;
}

function walkSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === "__tests__" || ent.name === "node_modules") continue;
      out.push(...walkSourceFiles(full));
    } else if (/\.(ts|tsx|js|jsx)$/.test(ent.name)) {
      out.push(full);
    }
  }
  return out;
}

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
    // A section with an include backs up that file and nothing else. A section that is missing, or has
    // none, would back up everything: so each of the three must be there with exactly this one rule.
    const section = (xml: string, name: string) => {
      const found = [...xml.replace(/<!--[\s\S]*?-->/g, "").matchAll(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`, "g"))];
      expect(found).toHaveLength(1);
      return found[0][1].trim();
    };
    for (const rules of [
      section(rulesXml, "full-backup-content"),
      section(extractXml, "cloud-backup"),
      section(extractXml, "device-transfer"),
    ]) {
      expect(rules).toBe('<include domain="file" path="backup-stage/lodnarb.db" />');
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

  it("A.3 (049): keeps harmless config keys via exact exception list and scrubs secrets on real SQLite", () => {
    const policy = read("native/android/src/main/java/com/postcog/lodnarb/BackupPolicyCore.kt");
    const patterns = parseKtStringList(policy, "SCRUB_CONFIG_PATTERNS");
    const exceptions = new Set(parseKtStringList(policy, "SCRUB_CONFIG_EXACT_EXCEPTIONS"));
    const likeToRe = (p: string) =>
      new RegExp(`^${p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*")}$`, "i");
    const patternRes = patterns.map(likeToRe);

    // Collect every config key constant and getConfig/setConfig/deleteConfig literal in source.
    const configKeys = new Set<string>();
    const files = ["lib", "components", "app"].flatMap((d) => walkSourceFiles(path.join(MOBILE, d)));
    const constValues = new Map<string, string>();
    for (const file of files) {
      const text = fs.readFileSync(file, "utf8");
      for (const m of text.matchAll(/\b(?:export\s+)?const\s+([A-Z0-9_]+)\s*=\s*["']([^"']+)["']/g)) {
        constValues.set(m[1], m[2]);
        if (m[1].includes("KEY")) configKeys.add(m[2]);
      }
    }
    for (const file of files) {
      const text = fs.readFileSync(file, "utf8");
      for (const m of text.matchAll(/\b(?:\w*\.)?(?:getConfig|setConfig|deleteConfig)\s*\(\s*([^,)]+)/g)) {
        const arg = m[1].trim();
        const lit = /^["']([^"']+)["']$/.exec(arg);
        if (lit) {
          configKeys.add(lit[1]);
        } else if (constValues.has(arg)) {
          configKeys.add(constValues.get(arg)!);
        }
      }
    }

    // Confirm we actually scanned the known harmless key that triggered the bug.
    expect(configKeys.has("assist_max_output_tokens")).toBe(true);

    // Every source config key matching a broad scrub pattern must be explicitly reviewed.
    const knownSecretConfigKeys = new Set<string>([]);
    for (const key of configKeys) {
      if (!patternRes.some((re) => re.test(key))) continue;
      const classified = exceptions.has(key) || knownSecretConfigKeys.has(key);
      expect({ key, classified }).toEqual({ key, classified: true });
    }

    // Execute the exact SQL generated by BackupPolicyCore.buildConfigScrubSql() on real SQLite.
    const db = tempSqliteFile();
    try {
      db.raw.exec("CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL);");
      const insert = db.raw.prepare("INSERT INTO config (key, value) VALUES (?, ?);");
      const rows: Array<[string, string]> = [
        ["assist_max_output_tokens", "512"],
        ["language", "en"],
        ["chat_sampling", "{}"],
        ["oauth_token", "secret-token-value"],
        ["custom_api_key", "sk-example"],
        ["assist_max_output_tokens_secret", "must-not-survive"],
        ["mcp_enabled", "true"],
        ["model_address:m1", "http://example.invalid"],
        ["music_active_song", "song-1"],
      ];
      for (const [k, v] of rows) insert.run(k, v);

      const sql = buildConfigScrubSqlFromPolicy(policy);
      expect(sql).toContain("AND key NOT IN ('assist_max_output_tokens')");
      db.raw.exec(sql);

      const remaining = db.raw
        .prepare("SELECT key FROM config ORDER BY key;")
        .all()
        .map((r) => (r as { key: string }).key);
      expect(remaining).toEqual(["assist_max_output_tokens", "chat_sampling", "language"]);
    } finally {
      db.dispose();
    }
  });
});
