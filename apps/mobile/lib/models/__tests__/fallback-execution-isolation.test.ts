import fs from "fs";
import path from "path";
import ts from "typescript";

const root = path.resolve(__dirname, "../../..");
function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.name === "__tests__") return [];
    return entry.isDirectory() ? sources(full) : /\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

/**
 * The contract's production consumers, by exact path.
 *
 * It had none, by design, while no executor existed. It now has ONE, and the
 * list is exact rather than a count so that a second importer is a failing
 * test naming itself: the whole value of a single consumer is that there is one
 * place where eligibility, cleanup, consent and fresh admission are sequenced.
 * A screen, a store or a second lane reaching for `fallbackTransitionDecision`
 * directly would be a second sequencer with its own order of operations.
 */
const ALLOWED_CONTRACT_CONSUMERS = ["lib/llm/fallback-executor.ts"];

/**
 * Whether an import of the contract can CALL anything in it.
 *
 * A type-only import is erased: a module that names `FreshCheck` or
 * `OutputState` to describe its own values has acquired the vocabulary, not the
 * decisions, and cannot sequence an attempt. Several modules legitimately do
 * that — the provenance log, the dev injection seam, the diagnostics report —
 * and counting them as consumers would turn this test into a count of mentions
 * rather than a statement about who decides.
 *
 * A declaration is runtime when it is not `import type`, and either takes a
 * default/namespace binding or names at least one specifier that is not itself
 * `type`-prefixed.
 */
function importsAtRuntime(node: ts.ImportDeclaration | ts.ExportDeclaration): boolean {
  if (ts.isExportDeclaration(node)) return !node.isTypeOnly;
  const clause = node.importClause;
  if (!clause) return true; // a bare side-effecting import
  if (clause.isTypeOnly) return false;
  const bindings = clause.namedBindings;
  if (!bindings || !ts.isNamedImports(bindings)) return true; // default, or * as
  return bindings.elements.some((element) => !element.isTypeOnly);
}

it("has exactly one production consumer of the fallback contract: the executor", () => {
  const files = ["lib", "app", "components"].flatMap((dir) => sources(path.join(root, dir)));
  const callers: string[] = [];
  for (const file of files) {
    const ast = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node) => {
      const specifier = ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ? node.moduleSpecifier
        : ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)
          ? node.moduleReference.expression
        : ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          ts.isIdentifier(node.expression) && node.expression.text === "require") ? node.arguments[0] : undefined;
      if (specifier && ts.isStringLiteralLike(specifier) && /fallback-execution-contract(?:\.[cm]?[jt]s)?$/.test(specifier.text)) {
        // A `require()`/`import()` call expression can only be a runtime use;
        // an import/export declaration is classified.
        const runtime =
          ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
            ? importsAtRuntime(node)
            : true;
        if (runtime) callers.push(path.relative(root, file).replace(/\\/g, "/"));
      }
      ts.forEachChild(node, visit);
    };
    visit(ast);
  }
  expect(files.some((file) => file.endsWith("fallback-execution-contract.ts"))).toBe(true);
  expect([...new Set(callers)].sort()).toEqual(ALLOWED_CONTRACT_CONSUMERS);
});

/**
 * The contract's runtime imports, and why there are now two.
 *
 * `../llm/cleanup-receipt` is the authoritative-teardown gate, and the contract
 * reads it so that `confirmed-clean` has exactly one definition instead of
 * being a string a caller supplies. It lives under `lib/llm/`, which is where
 * the engine lives - so the allowance is ENFORCED rather than asserted: the
 * test below requires that module to be a pure leaf with no runtime imports of
 * its own. A port smuggled into it would fail here, not pass by being listed.
 */
const PURE_RUNTIME_IMPORTS = ["./fallback-profile", "../llm/cleanup-receipt"];

function runtimeImports(file: string): string[] {
  const source = fs.readFileSync(file, "utf8");
  const ast = ts.createSourceFile(path.basename(file), source, ts.ScriptTarget.Latest, true);
  return ast.statements
    .filter(ts.isImportDeclaration)
    .filter((node) => !node.importClause?.isTypeOnly)
    .map((node) => (node.moduleSpecifier as ts.StringLiteral).text);
}

it("allows only pure profile/cleanup helpers at runtime; execution/store/storage/native ports stay absent", () => {
  const contract = path.join(root, "lib/models/fallback-execution-contract.ts");
  expect(runtimeImports(contract)).toEqual(PURE_RUNTIME_IMPORTS);
  expect(fs.readFileSync(contract, "utf8")).not.toMatch(/\b(?:fetch|setTimeout|setInterval|require|loadModel|unloadModel|generate|activate|setComputeUnit)\s*\(|Date\.now\(|Math\.random\(/);
});

it("keeps the cleanup gate a pure leaf, so importing it adds no port", () => {
  const gate = path.join(root, "lib/llm/cleanup-receipt.ts");
  // No runtime imports at all: its two dependencies are `import type` and are
  // erased, so this module pulls in neither the native bridge nor the registry.
  expect(runtimeImports(gate)).toEqual([]);
  // The decisions are taken over supplied values. The module's only state is
  // the session-serial counter, which issues numbers and reads nothing.
  expect(fs.readFileSync(gate, "utf8")).not.toMatch(/\b(?:fetch|setTimeout|setInterval|require|loadModel|unloadModel|activate)\s*\(|Math\.random\(/);
});
