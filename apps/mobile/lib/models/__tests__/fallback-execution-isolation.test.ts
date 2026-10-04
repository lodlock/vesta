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

it("allows only pure profile helpers at runtime; execution/store/storage/native ports stay absent", () => {
  const source = fs.readFileSync(path.join(root, "lib/models/fallback-execution-contract.ts"), "utf8");
  const ast = ts.createSourceFile("contract.ts", source, ts.ScriptTarget.Latest, true);
  const imports = ast.statements.filter(ts.isImportDeclaration);
  expect(imports.filter((node) => !node.importClause?.isTypeOnly).map((node) =>
    (node.moduleSpecifier as ts.StringLiteral).text)).toEqual(["./fallback-profile"]);
  expect(source).not.toMatch(/\b(?:fetch|setTimeout|setInterval|require|loadModel|unloadModel|generate|activate|setComputeUnit)\s*\(|Date\.now\(|Math\.random\(/);
});
