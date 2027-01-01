// The Vesta → LODNARB rebrand (G01) left legacy names only where they are
// deliberate. This scans the app's own source, native code, plugins, build
// scripts and CI for any Vesta-era identifier, and every hit must be on the
// allowlist below with its reason. A new hit means an active identifier was
// (re)introduced; rename it, or add it here with the reason it must stay.
import fs from "fs";
import path from "path";

const MOBILE = path.resolve(__dirname, "..", "..");
const REPO = path.resolve(MOBILE, "..", "..");

const ROOTS = [
  path.join(MOBILE, "app"),
  path.join(MOBILE, "components"),
  path.join(MOBILE, "lib"),
  path.join(MOBILE, "native"),
  path.join(MOBILE, "plugins"),
  path.join(MOBILE, "scripts"),
  path.join(MOBILE, "app.json"),
  path.join(MOBILE, "index.ts"),
  path.join(REPO, "scripts", "build-release.ps1"),
  path.join(REPO, "scripts", "needle"),
  path.join(REPO, ".github"),
];

const TEXT = /\.(ts|tsx|js|json|kt|aidl|cpp|h|txt|xml|ps1|py|yml|yaml|md|gradle|properties)$/;
const SELF = path.join("lib", "__tests__", "rebrand-guard.test.ts");

/** Every Vesta-era identifier shape. */
const LEGACY = /cosmico|vesta|Vesta|VESTA/;

/** Hits that must stay, by token. Each is matched against the hit's whole token. */
const ALLOWED_TOKENS: Array<[RegExp, string]> = [
  [/^(min|max)VestaVersion$|^vestaVersion$/, "router manifest / eval-run contract field shared with the vesta-router project"],
  [/^vesta-(too-old|too-new|version-unknown)$/, "router compatibility reason codes (contract)"],
  [/vesta-router/, "the independent vesta-router project, its artifacts and repository"],
  [/^vesta_router$/, "the vesta-router project's Python package"],
  [/vesta-build-numbers/, "shared build-number allocator state directory, preserved by owner decision"],
  [/brand\/vesta-/, "upstream Vesta artwork, retained until the LODNARB artwork replaces it"],
  [/github\.com\/lodlock\/vesta(\/|$)/, "this fork's repository URL (Discussions, security advisories, source of the module worker) until the planned rename to lodlock/lodnarb"],
];

/** Whole files that keep the name: historical, frozen material. */
const ALLOWED_FILES: Array<[string, string]> = [
  [path.join("lib", "dev", "prompt-v2.ts"), "historical prompt-layout experiment, frozen"],
  [path.join("lib", "dev", "prompt-v3.ts"), "historical prompt-layout experiment, frozen"],
  [SELF, "this guard"],
  [path.join("lib", "__tests__", "brand.test.ts"), "asserts the R8 rules no longer name the old namespace"],
  [path.join("lib", "__tests__", "brand-artwork.test.ts"), "asserts no active source references the upstream Vesta artwork"],
];

function walk(p: string, out: string[]): void {
  if (!fs.existsSync(p)) return;
  const st = fs.statSync(p);
  if (st.isFile()) {
    if (TEXT.test(p)) out.push(p);
    return;
  }
  for (const e of fs.readdirSync(p, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === "build" || e.name === ".cxx" || e.name === ".gradle") continue;
    walk(path.join(p, e.name), out);
  }
}

describe("rebrand guard: no unexplained Vesta-era identifier", () => {
  const files: string[] = [];
  ROOTS.forEach((r) => walk(r, files));

  it("scans the source it claims to", () => {
    expect(files.length).toBeGreaterThan(400);
  });

  it("every remaining legacy token is allowlisted", () => {
    const unexplained: string[] = [];
    for (const file of files) {
      const rel = path.relative(MOBILE, file);
      if (ALLOWED_FILES.some(([f]) => rel === f)) continue;
      const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
      lines.forEach((line, i) => {
        if (!LEGACY.test(line)) return;
        for (const m of line.matchAll(/[A-Za-z0-9_./:-]*(?:cosmico|vesta|Vesta|VESTA)[A-Za-z0-9_./:-]*/g)) {
          // Judge each dotted/colon-separated part on its own: `host.vestaVersion:` is the field.
          const parts = m[0].split(/[.:]/).filter((part) => LEGACY.test(part));
          const whole = m[0];
          if (ALLOWED_TOKENS.some(([re]) => re.test(whole))) continue;
          if (parts.every((part) => ALLOWED_TOKENS.some(([re]) => re.test(part)))) continue;
          unexplained.push(`${rel.split(path.sep).join("/")}:${i + 1}: ${whole}`);
        }
      });
    }
    expect(unexplained).toEqual([]);
  });

  it("the active identity is LODNARB", () => {
    const app = JSON.parse(fs.readFileSync(path.join(MOBILE, "app.json"), "utf8")).expo;
    expect([app.android.package, app.scheme, app.slug]).toEqual(["com.postcog.lodnarb", "lodnarb", "lodnarb"]);
  });
});
