import {Tree, TreeFragment, Input, SyntaxNode} from "@lezer/common"
import {MarkdownParser} from "../dist/index.js"

// Helpers the tests of long paragraphs share.

// The nodes of `node`'s subtree, itself first, in document order.
function nodes(node: SyntaxNode) {
  let out: string[] = [], cur = node.cursor(), depth = 0
  for (;;) {
    out.push(`${cur.name} ${cur.from}-${cur.to}`)
    if (cur.firstChild()) { depth++; continue }
    for (;;) {
      if (depth == 0) return out
      if (cur.nextSibling()) break
      cur.parent()
      depth--
    }
  }
}

/// The first difference between the named nodes of two subtrees, or
/// null.
export function nodeDifference(a: SyntaxNode, b: SyntaxNode) {
  let na = nodes(a), nb = nodes(b)
  for (let i = 0; i < Math.max(na.length, nb.length); i++)
    if (na[i] != nb[i]) return `node ${i}: ${na[i]} vs ${nb[i]}`
  return null
}

/// The first difference between two trees' named nodes, or null.
export function difference(a: Tree, b: Tree) {
  return nodeDifference(a.topNode, b.topNode)
}

/// The first difference between `parser`'s parse of the top-level
/// paragraphs in `doc` that are long enough to be parsed in chunks and
/// its parse of their text in one piece, or null. `doc` must hold one.
export function unchunkedDifference(parser: MarkdownParser, doc: string) {
  let chunked = 0
  for (let para = parser.parse(doc).topNode.firstChild; para; para = para.nextSibling) {
    if (para.name != "Paragraph" || para.to - para.from < 8192) continue
    if (!paragraphChunks(para).length) throw new Error(`The paragraph at ${para.from} isn't parsed in chunks`)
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

/// How many subtrees of `next` it shares with `old`, counting the
/// largest shared ones: the parts an incremental parse reused.
export function reusedSubtrees(old: Tree, next: Tree) {
  let seen = new Set<object>()
  let collect = (tree: Tree) => {
    for (let child of tree.children) {
      seen.add(child)
      if (child instanceof Tree) collect(child)
    }
  }
  collect(old)
  let count = (tree: Tree): number => {
    let n = 0
    for (let child of tree.children)
      n += seen.has(child) ? 1 : child instanceof Tree ? count(child) : 0
    return n
  }
  return count(next)
}

/// The token chunks the first paragraph of a tree keeps.
export function chunksOf(tree: Tree): readonly any[] {
  return paragraphChunks(tree.topNode.firstChild!)
}

/// The most chunks a top-level paragraph of `tree` keeps.
export function mostChunks(tree: Tree) {
  let most = 0
  for (let node = tree.topNode.firstChild; node; node = node.nextSibling)
    if (node.name == "Paragraph") most = Math.max(most, paragraphChunks(node).length)
  return most
}

/// Where the chunks of the top-level paragraphs in `tree` start and
/// end, and how far before and after them their parse read.
export function chunkEdges(tree: Tree) {
  let edges: number[] = []
  for (let node = tree.topNode.firstChild; node; node = node.nextSibling) {
    if (node.name != "Paragraph") continue
    for (let chunk of paragraphChunks(node)) {
      let from = node.from + chunk.from, to = from + chunk.length
      edges.push(from, to, from - chunk.back, from + chunk.ahead)
    }
  }
  return edges
}

/// The chunks a paragraph node was parsed in, or none.
export function paragraphChunks(para: SyntaxNode): readonly any[] {
  let tree = para.tree
  if (tree) for (let [, value] of tree.propValues) if (Array.isArray(value)) return value
  return []
}

/// Parse `next`, which is `tree`'s document with `from` to `to`
/// replaced by `insert`, reusing `tree`.
export function reparse(parser: MarkdownParser, tree: Tree, _doc: string, next: string | Input, from: number, to: number, insert: string) {
  let fragments = TreeFragment.applyChanges(TreeFragment.addTree(tree),
                                            [{fromA: from, toA: to, fromB: from, toB: from + insert.length}])
  return parser.parse(next, fragments)
}
