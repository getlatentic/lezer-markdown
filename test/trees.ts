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

/// The first difference between `parser`'s parse of the top-level
/// paragraphs in `doc` that are long enough to be parsed in chunks and
/// its parse of their text in one piece, or null. `doc` must hold one.
export function unchunkedDifference(parser: MarkdownParser, doc: string) {
  let chunked = 0
  for (let para = parser.parse(doc).topNode.firstChild; para; para = para.nextSibling) {
    if (para.name != "Paragraph" || para.to - para.from < 8192) continue
    chunked++
    let inChunks: string[] = [], cur = para.cursor()
    for (let end = para.to; cur.next() && cur.from < end;) inChunks.push(`${cur.name} ${cur.from}-${cur.to}`)
    let whole: string[] = []
    let add = (elements: readonly any[]) => {
      for (let elt of elements) {
        whole.push(`${parser.nodeSet.types[elt.type].name} ${elt.from}-${elt.to}`)
        add(elt.children)
      }
    }
    add(parser.parseInline(doc.slice(para.from, para.to), para.from))
    for (let i = 0; i < Math.max(inChunks.length, whole.length); i++)
      if (inChunks[i] != whole[i]) return `node ${i}: ${inChunks[i]} in chunks vs ${whole[i]} in one piece`
  }
  if (!chunked) throw new Error("No paragraph long enough to be parsed in chunks")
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
