import ist from "ist"
import {readFileSync, readdirSync} from "fs"
import {createRequire} from "module"
import {join, dirname, basename} from "path"

const ts: typeof import("typescript") = createRequire(import.meta.url)("typescript")

// The modules under src/ and the ones each takes a value from: every
// import or re-export that resolves to a module in src/, except
// `import type` and `export type` statements, which a compiler drops
// whatever its settings. Even an import of only inline `type` names
// keeps an empty import under `verbatimModuleSyntax`, so it counts.
function valueImports() {
  let dir = join(process.cwd(), "src"), graph = new Map<string, string[]>()
  let options = {moduleResolution: ts.ModuleResolutionKind.Node10}
  for (let file of readdirSync(dir)) {
    if (!file.endsWith(".ts")) continue
    let source = ts.createSourceFile(file, readFileSync(join(dir, file), "utf8"), ts.ScriptTarget.Latest)
    let deps: string[] = []
    for (let statement of source.statements) {
      let spec = valueSpecifier(statement)
      if (!spec) continue
      let target = ts.resolveModuleName(spec, join(dir, file), options, ts.sys).resolvedModule?.resolvedFileName
      if (target && dirname(target) == dir) deps.push(basename(target, ".ts"))
    }
    graph.set(file.slice(0, -3), deps)
  }
  return graph
}

// The module a statement takes a value from, or null.
function valueSpecifier(statement: import("typescript").Statement) {
  let typeOnly: boolean
  if (ts.isImportDeclaration(statement)) typeOnly = statement.importClause?.phaseModifier == ts.SyntaxKind.TypeKeyword
  else if (ts.isExportDeclaration(statement)) typeOnly = statement.isTypeOnly
  else return null
  let spec = statement.moduleSpecifier
  return !typeOnly && spec && ts.isStringLiteral(spec) ? spec.text : null
}

// The first import cycle found, as the modules on it, or null.
function findCycle(graph: Map<string, string[]>) {
  let state = new Map<string, "open" | "done">(), path: string[] = []
  function visit(mod: string): string[] | null {
    if (state.get(mod) == "done") return null
    if (state.get(mod) == "open") return path.slice(path.indexOf(mod)).concat(mod)
    state.set(mod, "open")
    path.push(mod)
    for (let dep of graph.get(mod) || []) {
      let cycle = visit(dep)
      if (cycle) return cycle
    }
    path.pop()
    state.set(mod, "done")
    return null
  }
  for (let mod of graph.keys()) {
    let cycle = visit(mod)
    if (cycle) return cycle
  }
  return null
}

describe("Modules", () => {
  it("import no value in a cycle", () => {
    let graph = valueImports()
    // The edges the parser is built from must be read, or no cycle
    // could be found.
    ist(graph.get("index")!.includes("markdown"))
    ist(graph.get("markdown")!.includes("parser"))
    ist(graph.get("parser")!.includes("blockcontext"))
    let cycle = findCycle(graph)
    ist(cycle ? cycle.join(" -> ") : "none", "none")
  })

  it("find a cycle when there is one", () => {
    let graph = new Map([["a", ["b"]], ["b", ["c"]], ["c", ["a"]], ["d", ["a"]]])
    ist(findCycle(graph)!.join(" -> "), "a -> b -> c -> a")
  })
})
