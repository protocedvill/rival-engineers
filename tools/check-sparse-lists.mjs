// B560: rejects array literals with an element that may be undefined. TSTL writes them as Lua tables with holes: `for ... of`
// ends at the first hole and `#` may stop there too, so later elements are skipped without an error. Use `present`
// (mod/src/shared/present.ts), or push what exists.
import path from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..")
const config = ts.getParsedCommandLineOfConfigFile(path.join(root, "mod/tsconfig.json"), {}, {
  ...ts.sys,
  onUnRecoverableConfigFileDiagnostic(d) {
    throw new Error(ts.flattenDiagnosticMessageText(d.messageText, "\n"))
  },
})
const program = ts.createProgram(config.fileNames, config.options)
const checker = program.getTypeChecker()
const mayBeUndefined = (t) => (t.flags & ts.TypeFlags.Undefined) !== 0 || (t.isUnion() && t.types.some(mayBeUndefined))
const found = []
for (const file of program.getSourceFiles()) {
  if (file.isDeclarationFile || !file.fileName.includes("/mod/src/")) continue
  const visit = (node) => {
    if (ts.isArrayLiteralExpression(node) && node.elements.some((e) => !ts.isSpreadElement(e) && mayBeUndefined(checker.getTypeAtLocation(e)))) {
      const { line } = file.getLineAndCharacterOfPosition(node.getStart())
      found.push(`${path.relative(root, file.fileName)}:${line + 1}  ${node.getText().replace(/\s+/g, " ").slice(0, 120)}`)
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
}
if (found.length > 0) {
  console.error(`lists that may hold undefined (their loops end early in Lua; use present() from shared/present.ts):\n  ${found.join("\n  ")}`)
  process.exit(1)
}
console.log("sparse lists: none")
