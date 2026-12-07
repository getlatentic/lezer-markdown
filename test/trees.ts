import {Tree, TreeFragment, Input} from "@lezer/common"
import {MarkdownParser} from "../dist/index.js"

// Helpers the tests of long paragraphs share.

function nodes(tree: Tree) {
  let out: string[] = [], cur = tree.cursor()
  do out.push(`${cur.name} ${cur.from}-${cur.to}`)
  while (cur.next())
  return out
}

/// The first difference between two trees' named nodes, or null.
export function difference(a: Tree, b: Tree) {
  let na = nodes(a), nb = nodes(b)
  for (let i = 0; i < Math.max(na.length, nb.length); i++)
    if (na[i] != nb[i]) return `node ${i}: ${na[i]} vs ${nb[i]}`
  return null
}

/// The token chunks the first paragraph of a tree keeps.
export function chunksOf(tree: Tree): readonly any[] {
  let para = tree.topNode.firstChild!.tree!
  for (let [, value] of para.propValues) if (Array.isArray(value)) return value
  return []
}

/// Parse `next`, which is `tree`'s document with `from` to `to`
/// replaced by `insert`, reusing `tree`.
export function reparse(parser: MarkdownParser, tree: Tree, _doc: string, next: string | Input, from: number, to: number, insert: string) {
  let fragments = TreeFragment.applyChanges(TreeFragment.addTree(tree),
                                            [{fromA: from, toA: to, fromB: from, toB: from + insert.length}])
  return parser.parse(next, fragments)
}
