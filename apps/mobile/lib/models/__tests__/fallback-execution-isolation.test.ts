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

it("has no production imports, re-exports, requires or dynamic imports into the fallback contract", () => {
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
        callers.push(path.relative(root, file).replace(/\\/g, "/"));
      }
      ts.forEachChild(node, visit);
    };
    visit(ast);
  }
  expect(files.some((file) => file.endsWith("fallback-execution-contract.ts"))).toBe(true);
  expect(callers).toEqual([]);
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
