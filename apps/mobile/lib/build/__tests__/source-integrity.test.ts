// No tracked source file carries a literal backspace (0x08).
//
// Four did. Each was `\b` written through something that processed escapes on
// the way into the file — two regex literals in an isolation test (so the
// guard could never match, and every forbidden call it existed to catch
// passed), the native redactor's `Authorization: Bearer …` pattern (so no
// credential was ever blanked), and a Windows path in the handoff. All of them
// built cleanly and looked right in an editor, which renders the byte as
// nothing at all.
//
// The file list is git's, so node_modules, generated Android output, build
// directories and model artifacts — none of them tracked — are never read, and
// it is narrowed to text extensions so a binary that happens to contain 0x08
// is never mistaken for a corrupt source.

import { execFileSync } from "child_process";
import { readFileSync } from "fs";
import { join } from "path";

const repoRoot = join(__dirname, "../../../../..");

const TEXT_SOURCE =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|kt|kts|java|gradle|json|md|yml|yaml|sh|ps1|py|c|cc|cpp|h|hpp|xml|properties|toml)$/i;

/**
 * Tracked files where a literal 0x08 is intended, each with the reason.
 * Empty today; add a path here rather than weakening the scan.
 */
const ALLOWED: Record<string, string> = {};

describe("tracked source integrity", () => {
  it("has no literal backspace byte in any tracked text source", () => {
    const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: repoRoot, maxBuffer: 64 * 1024 * 1024 })
      .toString("utf8").split("\0").filter((file) => TEXT_SOURCE.test(file));
    expect(tracked.length).toBeGreaterThan(100);
    const offenders: string[] = [];
    for (const file of tracked) {
      if (file in ALLOWED) continue;
      let bytes: Buffer;
      try { bytes = readFileSync(join(repoRoot, file)); } catch { continue; } // deleted, not yet staged
      if (!bytes.includes(0x08)) continue;
      bytes.toString("utf8").split("\n").forEach((line, i) => {
        if (line.includes("\b")) offenders.push(`${file}:${i + 1}: ${JSON.stringify(line.trim()).slice(0, 160)}`);
      });
    }
    // A failure names every occurrence; `\b` was almost certainly what was meant.
    expect(offenders).toEqual([]);
  });
});
