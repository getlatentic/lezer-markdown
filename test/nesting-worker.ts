import {parentPort} from "worker_threads"
import {NodeSet, NodeType, Tree, SyntaxNode} from "@lezer/common"
import {parser} from "../dist/index.js"
import * as upstream from "upstream-markdown"
import {difference, reparse} from "./trees.js"

// Checks of emphasis nested deeper than `Tree.build` keeps whole, run
// in a worker with a stack large enough for building such trees. Posts
// the first problem found, or null.

function nested(n: number) { return "*a ".repeat(n) + "b* ".repeat(n).trim() + "\n" }

// Names of the nodes in `tree`.
function names(tree: Tree) {
  let found = new Set<string>(), cursor = tree.cursor()
  do found.add(cursor.name)
  while (cursor.next())
  return [...found].sort()
}

function check(): string | null {
  let deepWords = "_a ".repeat(2440) + "w ".repeat(1200) + "*x *e* c_ " + "d_ ".repeat(2439) + "\n"
  for (let doc of [nested(3000), nested(2800), "*a* b\n".repeat(40_000) + nested(2800), deepWords]) {
    let tree = parser.parse(doc)
    let unexpected = names(tree).filter(name => !["Document", "Paragraph", "Emphasis", "EmphasisMark"].includes(name))
    if (unexpected.length) return `unexpected nodes ${JSON.stringify(unexpected)}`
    let vsUpstream = difference(tree, upstream.parser.parse(doc) as any)
    if (vsUpstream) return `differs from 1.8.3: ${vsUpstream}`
    for (let at of [1, doc.lastIndexOf("*a ")]) {
      let next = doc.slice(0, at) + "x" + doc.slice(at)
      let vsFresh = difference(reparse(parser, tree, doc, next, at, at, "x"), parser.parse(next))
      if (vsFresh) return `incremental differs from fresh after a key at ${at}: ${vsFresh}`
    }
  }
  return checkForeign()
}

// A tree of another grammar that an extension adds is kept as the same
// object while the tree keeps that depth whole, and is left out, not
// given markdown's node types, below it.
function checkForeign(): string | null {
  let set = new NodeSet([NodeType.none, NodeType.define({id: 1, name: "ForeignInner"}), NodeType.define({id: 2, name: "ForeignTop"})])
  let inner = Tree.build({buffer: [1, 0, 1, 4], nodeSet: set, topID: 2, length: 1})
  let foreign = new Tree(set.types[2], [inner], [0], 1)
  let withForeign = parser.configure({parseInline: [{name: "Foreign", parse(cx, next, pos) {
    return next == 36 ? cx.addElement(cx.elt(foreign, pos)) : -1
  }}]})
  for (let [depth, expected] of [[2420, "Document Emphasis EmphasisMark ForeignInner ForeignTop Paragraph"],
                                 [2600, "Document Emphasis EmphasisMark Paragraph"]] as const) {
    let doc = "*a ".repeat(depth) + "$" + " b*".repeat(depth) + "\n", tree = withForeign.parse(doc)
    let found = names(tree).join(" ")
    if (found != expected) return `at depth ${depth}, nodes ${found}`
    if (depth < 2500) {
      let node: SyntaxNode | null = tree.resolveInner(doc.indexOf("$"), 1)
      while (node && node.tree != foreign) node = node.parent
      if (!node) return `at depth ${depth}, the foreign tree was not kept`
    }
  }
  return null
}

// Mocha also loads this file on its main thread, where it does nothing.
if (parentPort) parentPort.postMessage(check())
