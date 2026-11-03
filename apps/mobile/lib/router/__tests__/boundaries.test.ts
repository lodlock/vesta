// Who may reach the router's two capabilities, checked on the syntax tree.
//
// Phase 1's boundary tests were regular expressions over source text, and their own
// audit listed what they could not see: a single-quoted specifier, a value held in
// a variable, `import * as` of the transport, a dynamic `import()`, a `require`, a
// re-export, an aliased name. Phase 2A replaced the two strings those tests guarded
// — `"developer-bypass"` and `origin: "session"` — with capability objects
// (`lib/router/developer-bypass.ts`, `claimRouterSessionCapability` in the
// transport), so the question is now only "which files can obtain one", and that
// is a question about imports. This file answers it with the TypeScript parser,
// which sees every one of those forms as what it is.
//
// These are ARCHITECTURE checks over this repository's production sources. They
// are not authentication and not a security boundary: code in the same JS runtime
// is trusted code. What they stop is a production path quietly growing a route to
// the developer bypass, to a router preparation, or to the session's claim.

import fs from "fs";
import path from "path";
import ts from "typescript";

const MOBILE_ROOT = path.resolve(__dirname, "../../..");

/** Every production source under the app's three source roots, tests excluded. */
function productionFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "__tests__" || entry.name === "node_modules") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.tsx?$/.test(entry.name) && !/\.(test|spec)\.tsx?$/.test(entry.name)) out.push(full);
    }
  };
  for (const root of ["lib", "app", "components"]) walk(path.join(MOBILE_ROOT, root));
  return out;
}

const relative = (file: string) => path.relative(MOBILE_ROOT, file).split(path.sep).join("/");

/** One way a file reaches another module. */
interface ModuleUse {
  /** Repo-relative module path without extension, or the bare specifier. */
  module: string;
  kind: "named" | "namespace" | "default" | "side-effect" | "re-export" | "dynamic-import" | "require";
  /** For `named` and `re-export`: the exported name used (before any `as`). `*` for `export *`. */
  name?: string;
  typeOnly: boolean;
}

function resolve(from: string, specifier: string): string {
  if (!specifier.startsWith(".")) return specifier;
  const joined = path.join(path.dirname(from), specifier);
  return relative(joined).replace(/\.(tsx?|js)$/, "");
}

/** Every module use in one source, from the syntax tree. `file` names where it lives. */
function usesOf(file: string, source: string): ModuleUse[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const uses: ModuleUse[] = [];
  const literal = (node: ts.Expression | undefined): string | null =>
    node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : null;

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node)) {
      const spec = literal(node.moduleSpecifier);
      if (spec !== null) {
        const module = resolve(file, spec);
        const clause = node.importClause;
        const clauseTypeOnly = clause?.isTypeOnly === true;
        if (!clause) uses.push({ module, kind: "side-effect", typeOnly: false });
        else {
          if (clause.name) uses.push({ module, kind: "default", typeOnly: clauseTypeOnly });
          const bindings = clause.namedBindings;
          if (bindings && ts.isNamespaceImport(bindings)) {
            uses.push({ module, kind: "namespace", typeOnly: clauseTypeOnly });
          } else if (bindings && ts.isNamedImports(bindings)) {
            for (const el of bindings.elements) {
              uses.push({
                module,
                kind: "named",
                name: (el.propertyName ?? el.name).text,
                typeOnly: clauseTypeOnly || el.isTypeOnly,
              });
            }
          }
        }
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      const spec = literal(node.moduleSpecifier as ts.Expression);
      if (spec !== null) {
        const module = resolve(file, spec);
        if (!node.exportClause || ts.isNamespaceExport(node.exportClause)) {
          uses.push({ module, kind: "re-export", name: "*", typeOnly: node.isTypeOnly });
        } else {
          for (const el of node.exportClause.elements) {
            uses.push({
              module,
              kind: "re-export",
              name: (el.propertyName ?? el.name).text,
              typeOnly: node.isTypeOnly || el.isTypeOnly,
            });
          }
        }
      }
    } else if (ts.isCallExpression(node)) {
      const arg = node.arguments[0];
      const spec = literal(arg);
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        uses.push({ module: spec === null ? "<computed>" : resolve(file, spec), kind: "dynamic-import", typeOnly: false });
      } else if (ts.isIdentifier(node.expression) && node.expression.text === "require") {
        uses.push({ module: spec === null ? "<computed>" : resolve(file, spec), kind: "require", typeOnly: false });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return uses;
}

/** Property names written in object literals and accessed on objects, from the tree. */
function propertyNamesOf(file: string, source: string): Set<string> {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const names = new Set<string>();
  const visit = (node: ts.Node) => {
    if ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) && ts.isIdentifier(node.name)) {
      names.add(node.name.text);
    } else if (ts.isPropertyAccessExpression(node)) {
      names.add(node.name.text);
    } else if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression)) {
      names.add(node.argumentExpression.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return names;
}

const TRANSPORT = "lib/native/router-spike";
const BYPASS = "lib/router/developer-bypass";
const SESSION_WIRING = "lib/router-lifecycle/session-device.ts";
const BYPASS_HOLDERS = ["app/router-spike.tsx", "lib/router-eval/device-runner.ts"];

/** The rules, as one function over (file, uses) so the self-tests below can feed it synthetic code. */
function violations(file: string, source: string): string[] {
  const out: string[] = [];
  const uses = usesOf(path.join(MOBILE_ROOT, file), source).filter((u) => !u.typeOnly);
  const touches = (module: string) => uses.filter((u) => u.module === module);

  for (const u of [...touches(TRANSPORT), ...touches(BYPASS)]) {
    // Every way of reaching a capability module other than a plain named import
    // hides which names are taken. None is needed, so none is allowed.
    if (u.kind !== "named") out.push(`${file}: ${u.kind} of ${u.module}`);
  }

  for (const u of touches(TRANSPORT)) {
    if (u.kind !== "named") continue;
    if ((u.name === "claimRouterSessionCapability" || u.name === "prepareRouterSession") && file !== SESSION_WIRING) {
      out.push(`${file}: imports ${u.name}`);
    }
    // The routing lane completes and reads status; it never changes the host.
    if (file.startsWith("lib/router/") && !["completeRouter", "isRouterAvailable", "routerStatus"].includes(u.name!)) {
      out.push(`${file}: the routing lane imports ${u.name}`);
    }
  }

  for (const u of touches(BYPASS)) {
    if (u.kind !== "named") continue;
    if (u.name === "mintRouterDeveloperBypass" && !BYPASS_HOLDERS.includes(file)) out.push(`${file}: mints a bypass`);
    if (u.name === "isRouterDeveloperBypass" && file !== "lib/router/route.ts") out.push(`${file}: checks a bypass`);
  }

  // The option that carries a bypass is named only where one exists.
  if (
    propertyNamesOf(file, source).has("developerBypass") &&
    ![...BYPASS_HOLDERS, "lib/router/route.ts"].includes(file)
  ) {
    out.push(`${file}: names developerBypass`);
  }

  // Preparation stays unwired: no production file outside the lifecycle reaches the
  // coordinator, and nothing calls prepareSelected.
  if (!file.startsWith("lib/router-lifecycle/")) {
    for (const u of uses) {
      if (u.module.startsWith("lib/router-lifecycle/") && !(file === "app/_layout.tsx" && u.name === "installDeviceRouterSessionGate")) {
        out.push(`${file}: reaches ${u.module}${u.name ? ` (${u.name})` : ""}`);
      }
    }
  }
  if (file !== "lib/router-lifecycle/session.ts" && propertyNamesOf(file, source).has("prepareSelected")) {
    out.push(`${file}: names prepareSelected`);
  }
  return out;
}

const FILES = productionFiles().map((file) => ({ file: relative(file), source: fs.readFileSync(file, "utf8") }));

describe("the sources these rules read", () => {
  it("include the files they are about", () => {
    const names = FILES.map((f) => f.file);
    for (const expected of [
      "lib/native/router-spike.ts",
      "lib/router/developer-bypass.ts",
      "lib/router/route.ts",
      SESSION_WIRING,
      ...BYPASS_HOLDERS,
      "lib/orchestrator/orchestrator.ts",
      "app/_layout.tsx",
    ]) {
      expect(names).toContain(expected);
    }
  });

  it("parse the real holders as holders, so the rules are not vacuous", () => {
    const wiring = FILES.find((f) => f.file === SESSION_WIRING)!;
    expect(usesOf(path.join(MOBILE_ROOT, wiring.file), wiring.source)).toContainEqual(
      expect.objectContaining({ module: TRANSPORT, kind: "named", name: "claimRouterSessionCapability" }),
    );
    for (const holder of BYPASS_HOLDERS) {
      const f = FILES.find((x) => x.file === holder)!;
      expect(usesOf(path.join(MOBILE_ROOT, f.file), f.source)).toContainEqual(
        expect.objectContaining({ module: BYPASS, name: "mintRouterDeveloperBypass" }),
      );
    }
  });
});

describe("production sources", () => {
  it("break none of the capability and wiring rules", () => {
    expect(FILES.flatMap((f) => violations(f.file, f.source))).toEqual([]);
  });

  it("give the orchestrator no route to the bypass, the coordinator or a preparation", () => {
    const orchestrator = FILES.find((f) => f.file === "lib/orchestrator/orchestrator.ts")!;
    const uses = usesOf(path.join(MOBILE_ROOT, orchestrator.file), orchestrator.source);
    expect(uses.filter((u) => u.module === BYPASS || u.module === TRANSPORT || u.module.includes("router-lifecycle"))).toEqual([]);
    expect(propertyNamesOf(orchestrator.file, orchestrator.source).has("developerBypass")).toBe(false);
  });

  it("claim the session capability exactly once", () => {
    const claims = FILES.filter((f) => /\bclaimRouterSessionCapability\s*\(/.test(f.source)).map((f) => f.file);
    expect(claims.sort()).toEqual(["lib/native/router-spike.ts", SESSION_WIRING].sort());
  });
});

// ── the checker catches what the regexes could not ───────────────────────────
//
// Without these, the rules above could pass because the parser stopped seeing a
// form rather than because no file used it.

describe("the checker itself", () => {
  const at = "lib/orchestrator/example.ts";
  const rel = (to: string) => path.relative(path.dirname(path.join(MOBILE_ROOT, at)), path.join(MOBILE_ROOT, to)).split(path.sep).join("/");
  const transport = rel(TRANSPORT);
  const bypass = rel(BYPASS);

  it.each([
    ["a single-quoted named import", `import { mintRouterDeveloperBypass } from '${bypass}';`],
    ["an aliased import", `import { mintRouterDeveloperBypass as mint } from "${bypass}";`],
    ["a namespace import of the transport", `import * as t from "${transport}"; t.loadRouterModel("x");`],
    ["a namespace import of the bypass", `import * as b from "${bypass}";`],
    ["a dynamic import", `async function f() { await import("${transport}"); }`],
    ["a require", `const t = require("${transport}");`],
    ["a computed dynamic import", `async function f(p: string) { await import(p); }`],
    ["a re-export", `export { prepareRouterSession } from "${transport}";`],
    ["a star re-export", `export * from "${bypass}";`],
    ["the session claim", `import { claimRouterSessionCapability } from "${transport}";`],
    ["a preparation", `import { prepareRouterSession } from "${transport}";`],
    ["the option, held in a variable", `const options = { developerBypass: x }; routeRequest(r, options);`],
    ["the option, shorthand", `const developerBypass = x; routeRequest(r, { developerBypass });`],
    ["a call to prepareSelected", `coordinator.prepareSelected();`],
    ["a lifecycle import", `import { deviceRouterSession } from "${rel("lib/router-lifecycle/session-device")}";`],
  ])("reports %s", (_label, code) => {
    // A computed `import(p)` is reported only where it could matter; a generic
    // one is flagged by kind so a reader decides.
    const found = code.includes("import(p)")
      ? usesOf(path.join(MOBILE_ROOT, at), code).filter((u) => u.kind === "dynamic-import")
      : violations(at, code);
    expect(found.length).toBeGreaterThan(0);
  });

  it("does not report a type-only import, which carries no capability", () => {
    expect(violations(at, `import type { RouterDeveloperBypass } from "${bypass}";`)).toEqual([]);
    expect(violations(at, `import { type RouterSessionCapability } from "${transport}";`)).toEqual([]);
  });

  it("lets the routing lane take only completion and status from the transport", () => {
    const lane = "lib/router/backends/example.ts";
    const t = path.relative(path.dirname(path.join(MOBILE_ROOT, lane)), path.join(MOBILE_ROOT, TRANSPORT)).split(path.sep).join("/");
    expect(violations(lane, `import { completeRouter, routerStatus } from "${t}";`)).toEqual([]);
    expect(violations(lane, `import { initRouter } from "${t}";`)).toEqual([`${lane}: the routing lane imports initRouter`]);
  });
});
