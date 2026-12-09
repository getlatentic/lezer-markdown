import {Tree, TreeFragment, IterMode, NodeProp} from "@lezer/common"
import ist from "ist"
import {parser, GFM, ItemsInLists, parseCode} from "../dist/index.js"
import {compareTree} from "./compare-tree.js"

let doc1 = `
Header
---
One **two**
three *four*
five.

> Start of quote
>
> 1. Nested list
>
> 2. More content
>    inside the [list][link]
>
>    Continued item
>
>    ~~~
>    Block of code
>    ~~~
>
> 3. And so on

[link]: /ref
[another]: /one
And a final paragraph.
  ***  
The end.
`

type ChangeSpec = {from: number, to?: number, insert?: string}[]

class State {
  constructor(readonly doc: string,
              readonly tree: Tree,
              readonly fragments: readonly TreeFragment[]) {}

  static start(doc: string) {
    let tree = parser.parse(doc)
    return new State(doc, tree, TreeFragment.addTree(tree))
  }

  update(changes: ChangeSpec, reparse = true) {
    let changed = [], doc = this.doc, off = 0
    for (let {from, to = from, insert = ""} of changes) {
      doc = doc.slice(0, from) + insert + doc.slice(to)
      changed.push({fromA: from - off, toA: to - off, fromB: from, toB: from + insert.length})
      off += insert.length - (to - from)
    }
    let fragments = TreeFragment.applyChanges(this.fragments, changed, 2)
    if (!reparse) return new State(doc, Tree.empty, fragments)
    let tree = parser.parse(doc, fragments)
    return new State(doc, tree, TreeFragment.addTree(tree, fragments))
  }
}

// Adds an empty block at the end of a line holding only `!`.
const emptyAtEnd = parser.configure({
  defineNodes: [{name: "Empty", block: true}],
  parseBlock: [{name: "Empty", parse(cx, line) {
    if (line.text.slice(line.pos) != "!") return false
    let end = cx.lineStart + line.text.length
    cx.addElement(cx.elt("Empty", end, end))
    cx.nextLine()
    return true
  }}]
})

let _state1: State | null = null, state1 = () => _state1 || (_state1 = State.start(doc1))

function overlap(a: Tree, b: Tree) {
  let inA = new Set<Tree>(), shared = 0, sharingTo = 0
  for (let cur = a.cursor(); cur.next();) if (cur.tree) inA.add(cur.tree)
  for (let cur = b.cursor(); cur.next();) if (cur.tree && inA.has(cur.tree) && cur.type.is("Block") && cur.from >= sharingTo) {
    shared += cur.to - cur.from
    sharingTo = cur.to
  }
  return Math.round(shared * 100 / b.length)
}

function testChange(change: ChangeSpec, reuse = 10) {
  let state = state1().update(change)
  compareTree(state.tree, parser.parse(state.doc))
  if (reuse) ist(overlap(state.tree, state1().tree), reuse, ">")
}

describe("Markdown incremental parsing", () => {
  it("can produce the proper tree", () => {
    // Replace 'three' with 'bears'
    let state = state1().update([{from: 24, to: 29, insert: "bears"}])
    compareTree(state.tree, state1().tree)
  })

  it("reuses nodes from the previous parse", () => {
    // Replace 'three' with 'bears'
    let state = state1().update([{from: 24, to: 29, insert: "bears"}])
    ist(overlap(state1().tree, state.tree), 80, ">")
  })

  it("can reuse content for a change in a block context", () => {
    // Replace 'content' with 'monkeys'
    let state = state1().update([{from: 92, to: 99, insert: "monkeys"}])
    compareTree(state.tree, state1().tree)
    ist(overlap(state1().tree, state.tree), 20, ">")
  })

  it("can handle deleting a quote mark", () => testChange([{from: 82, to: 83}]))

  it("can handle adding to a quoted block", () => testChange([{from: 37, insert: "> "}, {from: 45, insert: "> "}]))

  it("can handle a change in a post-linkref paragraph", () => testChange([{from: 249, to: 251}]))

  it("can handle a change in a paragraph-adjacent linkrefs", () => testChange([{from: 230, to: 231}]))

  it("can deal with multiple changes applied separately", () => {
    let state = state1().update([{from: 190, to: 191}], false).update([{from: 30, insert: "hi\n\nyou"}])
    compareTree(state.tree, parser.parse(state.doc))
    ist(overlap(state.tree, state1().tree), 20, ">")
  })

  it("works when a change happens directly after a block", () => testChange([{from: 150, to: 167}]))

  it("works when a change deletes a blank line after a paragraph", () => testChange([{from: 207, to: 213}]))

  it("doesn't get confused by removing paragraph-breaking markup", () => testChange([{from: 264, to: 265}]))

  function r(n: number) { return Math.floor(Math.random() * n) }
  function rStr(len: number) {
    let result = "", chars = "\n>x-"
    while (result.length < len) result += chars[r(chars.length)]
    return result
  }

  it("survives random changes", () => {
    for (let i = 0, l = doc1.length; i < 20; i++) {
      let c = 1 + r(4), changes = []
      for (let i = 0, rFrom = 0; i < c; i++) {
        let rTo = rFrom + Math.floor((l - rFrom) / (c - i))
        let from = rFrom + r(rTo - rFrom - 1), to = r(2) == 1 ? from : from + r(Math.min(rTo - from, 20))
        let iR = r(3), insert = iR == 0 && from != to ? "" : iR == 1 ? "\n\n" : rStr(r(5) + 1)
        changes.push({from, to, insert})
        l += insert.length - (to - from)
        rFrom = to + insert.length
      }
      testChange(changes, 0)
    }
  })

  it("can handle large documents", () => {
    let doc = doc1.repeat(50)
    let state = State.start(doc)
    let newState = state.update([{from: doc.length >> 1, insert: "a\n\nb"}])
    ist(overlap(state.tree, newState.tree), 90, ">")
  })

  it("properly re-parses a continued indented code block", () => {
    let state = State.start(`
One paragraph to create a bit of string length here

    Code
    Block



Another paragraph that is long enough to create a fragment
`).update([{from: 76, insert: "    "}])
    compareTree(state.tree, parser.parse(state.doc))
  })

  it("properly re-parses a continued list", () => {
    let state = State.start(`
One paragraph to create a bit of string length here

 * List



More content

Another paragraph that is long enough to create a fragment
`).update([{from: 65, insert: " * "}])
    compareTree(state.tree, parser.parse(state.doc))
  })

  it("can recover from incremental parses that stop in the middle of a list", () => {
    let doc = `
1. I am a list item with ***some* emphasized
   content inside** and the parser hopefully stops
   parsing after me.

2. Oh no the list continues.
`
    let parse = parser.startParse(doc), tree
    parse.advance()
    ist(parse.parsedPos, doc.length, "<")
    parse.stopAt(parse.parsedPos)
    while (!(tree = parse.advance())) {}
    let state = new State(doc, tree, TreeFragment.addTree(tree)).update([])
    ist(state.tree.topNode.lastChild!.from, 1)
  })

  it("preserves nested list containers when resuming a partial parse", () => {
    let body = "- Parent\n  - Bullet\n\n  99. Number\n" +
      "  1000. Next\n        continuation\n\n  - Again\n  - [ ] Task"
    let docs = ["> - a\n>   - b\n> \n>   1. d\n>   - c\n\nz", ...["", "> ", "> > "].map(prefix =>
      "prefix\n\n" + body.split("\n").map(line => prefix + line).join("\n") + "\n\nend")]
    for (let doc of docs) {
      let complete = parser.parse(doc)
      for (let at = 1; at < doc.length; at++) {
        let partial = parser.startParse(doc)
        partial.stopAt(at)
        let tree = partial.advance()
        while (!tree) tree = partial.advance()
        compareTree(parser.parse(doc, TreeFragment.addTree(tree, [], true)), complete)
      }
    }
  })

  it("can reuse list items", () => {
    let start = State.start(" - List item\n".repeat(100))
    let state = start.update([{from: 18, to: 19}])
    ist(overlap(start.tree, state.tree), 80, ">")
  })

  it("can reuse regular blocks before a continuable block", () => {
    let start = State.start("A reusable paragraph\n\n".repeat(50) + "- etc\n\n")
    let state = start.update([{from: start.doc.length, insert: "x"}])
    ist(overlap(start.tree, state.tree), 85, ">")
  })

  it("returns a tree starting at the first range", () => {
    let result = parser.parse("foo\n\nbar", [], [{from: 5, to: 8}])
    ist(result.toString(), "Document(Paragraph)")
    ist(result.length, 3)
    ist(result.positions[0], 0)
  })

  it("Allows gaps in the input", () => {
    let doc = `
The first X *y* X<

>X paragraph.

 - And *a X<*>X list*
`
    let tree = parser.parse(doc, [], [{from: 0, to: 11}, {from: 12, to: 17}, {from: 23, to: 46}, {from: 51, to: 58}])
    ist(tree.toString(),
        "Document(Paragraph(Emphasis(EmphasisMark,EmphasisMark)),BulletList(ListItem(ListMark,Paragraph(Emphasis(EmphasisMark,EmphasisMark)))))")
    ist(tree.length, doc.length)
    let top = tree.topNode, first = top.firstChild!
    ist(first.name, "Paragraph")
    ist(first.from, 1)
    ist(first.to, 34)
    let last = top.lastChild!.lastChild!.lastChild!, em = last.lastChild!
    ist(last.name, "Paragraph")
    ist(last.from, 39)
    ist(last.to, 57)
    ist(em.name, "Emphasis")
    ist(em.from, 43)
    ist(em.to, 57)
  })

  it("joins a line with the next range when its line break is in a gap", () => {
    let tree = parser.parse("a\nb", [], [{from: 0, to: 1}, {from: 2, to: 3}])
    ist(tree.toString(), "Document(Paragraph)")
    ist(tree.length, 3)
    ist(tree.topNode.firstChild!.to, 3)
    ist(parser.parse(">\ni", [], [{from: 0, to: 1}, {from: 2, to: 3}]).toString(), "Document(Blockquote(QuoteMark,Paragraph))")
  })

  it("places an empty node at the end of the last range", () => {
    let nodes = (doc: string, ranges: {from: number, to: number}[]) => {
      let out: string[] = []
      emptyAtEnd.parse(doc, [], ranges).iterate({enter: n => { out.push(`${n.name}:${n.from}-${n.to}`) }})
      return out.join(" ")
    }
    ist(nodes("> \n!", [{from: 0, to: 2}, {from: 3, to: 4}]), "Document:0-4 Blockquote:0-4 QuoteMark:0-1 Empty:4-4")
    ist(nodes("- X!", [{from: 0, to: 2}, {from: 3, to: 4}]), "Document:0-4 BulletList:0-4 ListItem:0-4 ListMark:0-1 Empty:4-4")
  })

  it("can reuse nodes at the end of the document", () => {
    let doc = `* List item

~~~js
function foo() {
  return false
}
~~~
`
    let tree = parser.parse(doc)
    let ins = 11
    let doc2 = doc.slice(0, ins) + "\n* " + doc.slice(ins)
    let fragments = TreeFragment.applyChanges(TreeFragment.addTree(tree), [{fromA: ins, toA: ins, fromB: ins, toB: ins + 3}])
    let tree2 = parser.parse(doc2, fragments)
    ist(tree2.topNode.lastChild!.tree, tree.topNode.lastChild!.tree)
  })

  it("places reused nodes at the right position when there are gaps before them", () => {
    let doc = " {{}}\nb\n{{}}"
    let ast1 = parser.parse(doc, undefined, [{from: 0, to: 1}, {from: 5, to: 8}])
    let frag = TreeFragment.applyChanges(TreeFragment.addTree(ast1), [{fromA: 0, toA: 0, fromB: 0, toB: 1}])
    let ast2 = parser.parse(" " + doc, frag, [{from: 0, to: 2}, {from: 6, to: 9}])
    ist(ast2.toString(), "Document(Paragraph)")
    let p = ast2.topNode.firstChild!
    ist(p.from, 7)
    ist(p.to, 8)
  })

  // Parse `doc` in `ranges`, insert `insert` at `at`, and compare an
  // incremental parse with a fresh one over the shifted ranges. A ranged
  // parse returns a tree that starts at the first range, so its fragment
  // is offset by that position, as `parseMixed` builds it.
  function rangedChange(p: typeof parser, doc: string, ranges: {from: number, to: number}[], at: number, insert: string) {
    let doc2 = doc.slice(0, at) + insert + doc.slice(at)
    let ranges2 = ranges.map(r => ({from: r.from > at ? r.from + insert.length : r.from, to: r.to >= at ? r.to + insert.length : r.to}))
    let tree = p.parse(doc, [], ranges), start = ranges[0].from
    let fragments = TreeFragment.applyChanges([new TreeFragment(start, start + tree.length, tree, -start)],
                                              [{fromA: at, toA: at, fromB: at, toB: at + insert.length}], 0)
    compareTree(p.parse(doc2, fragments, ranges2), p.parse(doc2, [], ranges2))
  }

  it("places the lines after a gap correctly when reuse stops before it", () => {
    rangedChange(parser, "a\n\n\n# \na", [{from: 0, to: 2}, {from: 3, to: 8}], 6, "===")
  })

  it("stays inside the last range after reusing a block before a gap", () => {
    rangedChange(parser, ">\n\n\n", [{from: 0, to: 2}, {from: 3, to: 4}], 4, "x")
  })

  it("counts only the lines inside the ranges when reusing above an edit", () => {
    rangedChange(parser, "> \n> \na\n\n\n\n# a\na", [{from: 0, to: 8}, {from: 11, to: 16}], 12, "x")
  })

  it("ends a block after a reused child that crosses a gap", () => {
    rangedChange(parser, ">\n><i=\nb", [{from: 0, to: 3}, {from: 4, to: 5}, {from: 6, to: 8}], 1, "")
    rangedChange(parser, "\n1.a\n    )", [{from: 1, to: 3}, {from: 4, to: 6}, {from: 7, to: 10}], 0, "- ")
    rangedChange(parser, "\n>\na\n=", [{from: 0, to: 2}, {from: 3, to: 6}], 0, "> ")
  })

  it("requires the shared line break before a line that starts a range", () => {
    rangedChange(parser, "\n> a\n    a\na\n|-|-|\n===", [{from: 4, to: 9}, {from: 16, to: 20}], 9, "\n")
  })

  // Ranges start and end anywhere, mid-line included, and edits land
  // anywhere, in gaps included.
  it("reuses from the line's content when the line crosses a gap before it", () => {
    rangedChange(parser, ">\n  y\n>a", [{from: 0, to: 4}, {from: 6, to: 8}], 1, " ")
    rangedChange(parser, "x> \n  y\n>a", [{from: 1, to: 6}, {from: 8, to: 10}], 1, "")
  })

  it("peeks at the next line through the ranges", () => {
    let gfm = parser.configure(GFM)
    ist(gfm.parse("p\na|b\nX|-|-|", [], [{from: 0, to: 6}, {from: 7, to: 12}]).toString(),
        gfm.parse("p\na|b\n|-|-|").toString())
    let doc = "- a\n|-|-|\n---\n```\n1. a\n~~~", ranges = [{from: 0, to: 6}, {from: 7, to: 11}, {from: 13, to: 15}]
    ist(gfm.parse(doc, [], ranges).toString(), gfm.parse(ranges.map(r => doc.slice(r.from, r.to)).join("")).toString())
  })

  // The `> ` line's `>` ends the first range, and the line continues after
  // the gap. The list item ends at that `>`, and the gap's line break is no
  // line end for the parser.
  it("doesn't stop reuse at a range end that splits a line", () => {
    rangedChange(parser, "> - b\n> - a\n>\n \n> - c", [{from: 0, to: 13}, {from: 14, to: 21}], 5, "x")
  })

  // A ranged parse reads the ranges' text joined together, so it must give
  // the tree of that joined text with positions mapped back. A node's start
  // at a range boundary lies in the next range, its end in the one before.
  it("keeps an empty node at a range's end inside that range", () => {
    let tree = emptyAtEnd.parse("> X!Y\n", [], [{from: 0, to: 2}, {from: 3, to: 4}, {from: 5, to: 6}]), nodes: string[] = []
    tree.iterate({enter: n => { nodes.push(`${n.name}:${n.from}-${n.to}`) }})
    ist(nodes.join(" "), "Document:0-6 Blockquote:0-4 QuoteMark:0-1 Empty:4-4")
  })

  it("keeps a node that crosses a gap balanced", () => {
    let depth = (tree: Tree): number => tree.children.reduce((d, ch) => Math.max(d, ch instanceof Tree ? depth(ch) : 1), 0) + 1
    let width = (tree: Tree): number => tree.children.reduce((w, ch) => Math.max(w, ch instanceof Tree ? width(ch) : 0), tree.children.length)
    let doc = "para\n\n".repeat(5000), gap = doc.length >> 1
    let tree = parser.parse(doc, [], [{from: 0, to: gap}, {from: gap + 1, to: doc.length}]), fresh = parser.parse(doc)
    ist(width(tree), 16, "<=")
    ist(depth(tree), depth(fresh) + 1, "<=")
  })

  it("reuses nodes past a gap as they are when the parse has several ranges", () => {
    let doc = "para\n\n".repeat(60) + "x", a = 5 * 6 + 1, b = 40 * 6 + 1
    let ranges = [{from: 0, to: a}, {from: a + 1, to: b}, {from: b + 1, to: doc.length}]
    let tree = parser.parse(doc, [], ranges), at = doc.length, doc2 = doc + "\n- y"
    let ranges2 = ranges.map(r => ({from: r.from, to: r.to == at ? doc2.length : r.to}))
    let fragments = TreeFragment.applyChanges([new TreeFragment(0, tree.length, tree, 0)], [{fromA: at, toA: at, fromB: at, toB: doc2.length}])
    ist(parser.parse(doc2, fragments, ranges2).toString(), parser.parse(doc2, [], ranges2).toString())
  })

  it("ends the tree at the end of an empty last range", () => {
    let doc = "#" + "a".repeat(200) + "\n#", ranges = [{from: 1, to: 202}, {from: 203, to: 203}]
    let tree = parser.parse(doc, [], ranges)
    ist(tree.length, 203 - 1)
    let fragments = TreeFragment.applyChanges([new TreeFragment(1, 1 + tree.length, tree, -1)], [{fromA: 203, toA: 203, fromB: 203, toB: 204}])
    let doc2 = doc + "b", ranges2 = [{from: 1, to: 202}, {from: 203, to: 204}]
    ist(parser.parse(doc2, fragments, ranges2).toString(), parser.parse(doc2, [], ranges2).toString())
  })

  it("ends a stopped parse's blocks at the last line it read", () => {
    let doc = "|\n> \n> a\n", parse = parser.startParse(doc), tree: Tree | null
    parse.stopAt(4)
    while (!(tree = parse.advance())) {}
    ist(tree.topNode.getChild("Blockquote")!.to, 4)
    ist(tree.length, parse.parsedPos, "<=")
    ist(parser.parse(doc, TreeFragment.addTree(tree, [], true)).toString(), parser.parse(doc).toString())
  })

  it("reparses past a closed fragment that ends where the last parse ended", () => {
    for (let [doc, oldTo] of [["a\nb\n===", 3], ["<div>\nb\n```\n", 7], ["> a\nb\nc", 3]] as const) {
      let old = parser.parse(doc, [], [{from: 0, to: oldTo}])
      ist(parser.parse(doc, TreeFragment.addTree(old)).toString(), parser.parse(doc).toString())
    }
  })

  it("reparses Markdown nested in a fence whose opening grows", () => {
    let outer = parser.configure(parseCode({codeParser: () => parser}))
    let doc = "```md\nx\n\n<div>\n```\n", doc2 = "`" + doc
    let fragments = TreeFragment.applyChanges(TreeFragment.addTree(outer.parse(doc)), [{fromA: 0, toA: 0, fromB: 0, toB: 1}])
    let at = doc2.indexOf("```\n", 4) + 1
    ist(outer.parse(doc2, fragments).resolveInner(at, 1).name, outer.parse(doc2).resolveInner(at, 1).name)
  })

  it("parses random ranges as their joined text", () => {
    let lines = ["a", "| a | b |", "|-|-|", "", "===", "> a", "> ", "- a", "  a", "    a", "```", "1. a", "> - a", "a  ", "<div>", "# a", "*b* [l](u)", "  - ", "   1. ", "- ", "  5. b", "p|q"]
    let seed = 0
    let random = (n: number) => {
      seed = (seed + 0x6d2b79f5) | 0
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) % n
    }
    for (let p of [parser, parser.configure(GFM), parser.configure([GFM, ItemsInLists])]) for (let run = 1; run <= 5000; run++) {
      seed = run
      let doc = Array.from({length: 3 + random(8)}, () => lines[random(lines.length)]).join("\n")
      let cuts = Array.from({length: 2 * (1 + random(3))}, () => random(doc.length + 1)).sort((a, b) => a - b)
      let ranges: {from: number, to: number}[] = []
      for (let i = 0; i < cuts.length; i += 2)
        if (cuts[i + 1] > cuts[i] && (!ranges.length || cuts[i] > ranges[ranges.length - 1].to)) ranges.push({from: cuts[i], to: cuts[i + 1]})
      if (!ranges.length) continue
      let starts: number[] = [], ends: number[] = [], text = ""
      for (let r of ranges) {
        for (let pos = r.from; pos < r.to; pos++) { starts.push(pos); ends.push(pos) }
        ends[ends.length - 1] = r.to - 1
        text += doc.slice(r.from, r.to)
      }
      let start = (rel: number) => rel < starts.length ? starts[rel] : ranges[ranges.length - 1].to
      let end = (rel: number) => rel ? ends[rel - 1] + 1 : ranges[0].from
      let expected: string[] = [], actual: string[] = []
      p.parse(text).iterate({enter: n => {
        expected.push(`${n.name}:${n.from == n.to ? end(n.from) : start(n.from)}-${end(n.to)}`)
      }})
      let base = ranges[0].from
      p.parse(doc, [], ranges).iterate({enter: n => { actual.push(`${n.name}:${n.from + base}-${n.to + base}`) }})
      ist(actual.join(" "), expected.join(" "))
    }
  }).timeout(30000)

  it("matches a fresh parse after random edits in random ranges", () => {
    let lines = ["a", "| a | b |", "|-|-|", "", "===", "> a", "> ", "- a", "  a", "    a", "```", "1. a", "> - a", "a  ", "<div>", "# a", "*b* [l](u)", "  - ", "   1. ", "- ", "  5. b"]
    let inserts = ["x", "\n", "|-|-|", "===", "> ", "", "- ", "  1. "]
    let seed = 0
    let random = (n: number) => {
      seed = (seed + 0x6d2b79f5) | 0
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) % n
    }
    for (let p of [parser, parser.configure(GFM), parser.configure([GFM, ItemsInLists])]) for (let run = 1; run <= 5000; run++) {
      seed = run
      let doc = Array.from({length: 3 + random(8)}, () => lines[random(lines.length)]).join("\n")
      let cuts = Array.from({length: 2 * (1 + random(3))}, () => random(doc.length + 1)).sort((a, b) => a - b)
      let ranges: {from: number, to: number}[] = []
      for (let i = 0; i < cuts.length; i += 2)
        if (cuts[i + 1] > cuts[i] && (!ranges.length || cuts[i] > ranges[ranges.length - 1].to)) ranges.push({from: cuts[i], to: cuts[i + 1]})
      if (!ranges.length) continue
      let at = random(doc.length + 1), insert = inserts[random(inserts.length)]
      try { rangedChange(p, doc, ranges, at, insert) }
      catch (e) { throw new Error(`Run ${run}: ${JSON.stringify(doc)} ${JSON.stringify(ranges)} at ${at} ${JSON.stringify(insert)}\n${(e as Error).message}`) }
    }
  }).timeout(30000)

  it("can reuse anonymous grouping nodes", () => {
    let state = State.start("blah\n\n".repeat(100))
    let anonNodes = new Set<Tree>()
    state.tree.iterate({
      mode: IterMode.IncludeAnonymous | IterMode.ExcludeBuffers,
      enter: node => { if (node.type.isAnonymous && node.tree) anonNodes.add(node.tree) }
    })
    let next = state.update([{from: 303, insert: "x"}])
    compareTree(next.tree, parser.parse(next.doc))
    let found = false
    next.tree.iterate({
      mode: IterMode.IncludeAnonymous | IterMode.ExcludeBuffers,
      enter: node => { if (node.type.isAnonymous && node.tree && anonNodes.has(node.tree)) found = true }
    })
    ist(found)
  })

  it("avoids building highly unbalanced trees for repeated appends", () => {
    let depth = (tree: Tree): number => tree.children.reduce((d, ch) => Math.max(d, ch instanceof Tree ? depth(ch) : 1), 0) + 1
    let state = State.start("")
    for (let i = 0; i < 100; i++) state = state.update([{from: state.doc.length, insert: "abc\n\n"}])
    ist(depth(state.tree), 6, "<")
  })

  it("keeps a list's tree about as deep as a fresh parse over many appends", () => {
    let depth = (tree: Tree): number => tree.children.reduce((d, ch) => Math.max(d, ch instanceof Tree ? depth(ch) : 1), 0) + 1
    let doc = Array.from({length: 200}, (_, i) => `- item ${i}`).join("\n"), tree = parser.parse(doc)
    for (let i = 0; i < 1000; i++) {
      let at = doc.length
      doc += "\n- new"
      tree = parser.parse(doc, TreeFragment.applyChanges(TreeFragment.addTree(tree), [{fromA: at, toA: at, fromB: at, toB: doc.length}]))
    }
    ist(depth(tree), depth(parser.parse(doc)) + 3, "<=")
  })

  it("doesn't get confused by lookahead from an extension", () => {
    let p = parser.configure(GFM)
    let doc = "x".repeat(122) + "\n\na\na|\n-|", tree = p.parse(doc)
    let at = doc.indexOf("-")
    doc = doc.slice(0, at) + doc.slice(at + 1)
    tree = p.parse(doc, TreeFragment.applyChanges(TreeFragment.addTree(p.parse(doc)),
                                                  [{fromA: at, toA: at + 1, fromB: at, toB: at}]))
    ist(tree.toString(), p.parse(doc).toString())
  })
  it("doesn't reuse a block whose start was deleted at the start of the document", () => {
    let doc = "    - t\nx\n", tree = parser.parse(doc)
    let doc2 = doc.slice(4)
    let tree2 = parser.parse(doc2, TreeFragment.applyChanges(TreeFragment.addTree(tree),
                                                             [{fromA: 0, toA: 4, fromB: 0, toB: 0}]))
    ist(tree2.toString(), parser.parse(doc2).toString())
  })
  it("doesn't reuse a block whose line break before it was inserted inside a list item", () => {
    let doc = "*   \t>\n  ~", tree = parser.parse(doc)
    let doc2 = doc.slice(0, 2) + "\n" + doc.slice(2)
    let tree2 = parser.parse(doc2, TreeFragment.applyChanges(TreeFragment.addTree(tree),
                                                             [{fromA: 2, toA: 2, fromB: 2, toB: 3}]))
    ist(tree2.toString(), parser.parse(doc2).toString())
  })

  // A list item in a quote ends at the `>` of a following `> ` line, before
  // its trailing space. Reuse must not stop there: the parser would read the
  // rest of that line as an empty line and close the quote.
  it("doesn't stop reuse in the middle of a quoted blank line", () => {
    let doc = "> - b\n> - a\n> \n> - c", doc2 = "> - bx\n> - a\n> \n> - c"
    let tree2 = parser.parse(doc2, TreeFragment.applyChanges(TreeFragment.addTree(parser.parse(doc)),
                                                             [{fromA: 5, toA: 5, fromB: 5, toB: 6}]))
    compareTree(tree2, parser.parse(doc2))
  })

  it("doesn't stop reuse in the middle of a quoted blank line when reusing up to the edit", () => {
    let doc = ">+\n>+ *\n> \n>+\n>\n~\n]\n", doc2 = doc + "|"
    let tree2 = parser.parse(doc2, TreeFragment.applyChanges(TreeFragment.addTree(parser.parse(doc)),
                                                             [{fromA: doc.length, toA: doc.length, fromB: doc.length, toB: doc2.length}], 0))
    compareTree(tree2, parser.parse(doc2))
  })

  // A table header line can end a paragraph without starting a block of
  // its own, so reuse can't stop at the end of the paragraph before it.
  it("doesn't stop reuse before a table that starts inside a paragraph", () => {
    let p = parser.configure(GFM)
    let doc = "a\n    |a|b|\n|-|-|\nx", at = doc.length - 1, doc2 = doc.slice(0, at) + "y"
    let tree2 = p.parse(doc2, TreeFragment.applyChanges(TreeFragment.addTree(p.parse(doc)),
                                                        [{fromA: at, toA: at + 1, fromB: at, toB: at + 1}], 0))
    compareTree(tree2, p.parse(doc2))
  })

  it("doesn't stop reuse before the rest of a paragraph it drops", () => {
    let p = parser.configure(GFM)
    let doc = "> a|b\n- a|b\n> - a|b\n- a|b\n> a|b\n> -|-\naa|bb\n    a|b\n-|-\n\ta|b\na\n1. a\n- x"
    let at = 67, doc2 = doc.slice(0, at) + "=" + doc.slice(at)
    let tree2 = p.parse(doc2, TreeFragment.applyChanges(TreeFragment.addTree(p.parse(doc)),
                                                        [{fromA: at, toA: at, fromB: at, toB: at + 1}], 0))
    compareTree(tree2, p.parse(doc2))
  })

  it("starts or stops a table in a long paragraph when an edit changes a delimiter row that blocks it", () => {
    let p = parser.configure(GFM), words = "some words here\n".repeat(1000)
    let cases: [string, string, string][] = [
      // The failed delimiter row on the second line goes, or comes.
      ["x\n-|-\n" + words + "c|d\n-|-\n" + words, "-|-", "-a-"],
      ["x\n-a-\n" + words + "c|d\n-|-\n" + words, "-a-", "-|-"],
      // The same, on a line after the table parser settled.
      ["x\nw\n" + words + "-|-\n" + words + "c|d\n-|-\n" + words, "-|-", "-a-"],
      ["x\nw\n" + words + "-a-\n" + words + "c|d\n-|-\n" + words, "-a-", "-|-"]
    ]
    for (let [doc, from, to] of cases) {
      let at = doc.indexOf(from), doc2 = doc.slice(0, at) + to + doc.slice(at + from.length)
      for (let gap of [0, 128]) {
        let fragments = TreeFragment.applyChanges(TreeFragment.addTree(p.parse(doc)),
                                                  [{fromA: at, toA: at + from.length, fromB: at, toB: at + to.length}], gap)
        compareTree(p.parse(doc2, fragments), p.parse(doc2))
      }
    }
  })

  it("doesn't stop reuse before the rest of a paragraph after a quote mark", () => {
    let p = parser.configure(GFM)
    let doc = "> > ---\n> > c\n> :\n> > :-\n" + "y".repeat(200), at = doc.length
    let tree2 = p.parse(doc + "z", TreeFragment.applyChanges(TreeFragment.addTree(p.parse(doc)),
                                                             [{fromA: at, toA: at, fromB: at, toB: at + 1}]))
    compareTree(tree2, p.parse(doc + "z"))
  })

  it("reuses the items before an edit in a tight list", () => {
    let doc = "- top\n" + Array.from({length: 2000}, (_, i) => `  - item ${i} with *some* text\n`).join("")
    let tree = parser.parse(doc), at = doc.indexOf("\n", doc.length >> 1)
    let doc2 = doc.slice(0, at) + "x" + doc.slice(at)
    let tree2 = parser.parse(doc2, TreeFragment.applyChanges(TreeFragment.addTree(tree), [{fromA: at, toA: at, fromB: at, toB: at + 1}]))
    compareTree(tree2, parser.parse(doc2))
    let old = new Set<Tree>(), shared = 0, sharedTo = 0
    for (let cur = tree.cursor(); cur.next();) if (cur.tree) old.add(cur.tree)
    for (let cur = tree2.cursor(); cur.next();) if (cur.tree && old.has(cur.tree) && cur.from >= sharedTo && cur.to <= at) {
      shared += cur.to - cur.from
      sharedTo = cur.to
    }
    ist(shared, at * 0.8, ">")
  })

  it("matches a fresh parse after random edits", () => {
    let p = parser.configure(GFM)
    let pieces = ["    ", "- ", "* ", "1. ", "> ", "# ", "\n", "\n\n", "x", "word ", "```", "~~~", "---", "===",
                  "|a|b|\n|-|-|\n", "[l]: /u\n", "[l]", "*", "**", "`", "<div>", "  ", "\t", "- [ ] ", "\\", "> \n"]
    let seed = 0
    // mulberry32: an LCG's low bits repeat with a short period
    let random = (n: number) => {
      seed = (seed + 0x6d2b79f5) | 0
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) % n
    }
    for (let run = 1; run <= 3000; run++) {
      seed = run
      let doc = ""
      for (let i = 6 + random(20); i > 0; i--) doc += pieces[random(pieces.length)]
      let tree = p.parse(doc), fragments = TreeFragment.addTree(tree)
      for (let step = 0; step < 12; step++) {
        let from = random(doc.length + 1), to = Math.min(doc.length, from + (random(3) ? 0 : random(6)))
        let insert = random(3) ? pieces[random(pieces.length)] : ""
        let next = doc.slice(0, from) + insert + doc.slice(to)
        fragments = TreeFragment.applyChanges(fragments, [{fromA: from, toA: to, fromB: from, toB: from + insert.length}], 2)
        tree = p.parse(next, fragments)
        try { compareTree(tree, p.parse(next)) }
        catch (e) { throw new Error(`Run ${run}: ${JSON.stringify(doc)}, ${from}-${to} to ${JSON.stringify(insert)}\n${(e as Error).message}`) }
        doc = next
        fragments = TreeFragment.addTree(tree, fragments)
      }
    }
  }).timeout(30000)

  // CodeMirror applies every edit since the last parse to the fragments before
  // parsing again, so a fragment can be cut several times between parses.
  // @lezer/common before 1.5.6 marked a re-cut fragment closed and this failed.
  it("matches a fresh parse when several edits reach the fragments before a parse", () => {
    let p = parser.configure(GFM)
    let pieces = ["    ", "- ", "* ", "1. ", "> ", "# ", "\n", "\n\n", "x", "word ", "```", "---", "===",
                  "[x]: /x\n", "[x]", "*", "`", "  ", "para text\n", "> \n"]
    let seed = 0
    let random = (n: number) => {
      seed = (seed + 0x6d2b79f5) | 0
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) % n
    }
    for (let run = 1; run <= 1000; run++) {
      seed = run
      let doc = ""
      for (let i = 6 + random(20); i > 0; i--) doc += pieces[random(pieces.length)]
      let fragments = TreeFragment.addTree(p.parse(doc))
      for (let step = 0; step < 12; step++) {
        for (let edits = 1 + random(3); edits > 0; edits--) {
          let from = random(doc.length + 1), to = Math.min(doc.length, from + (random(3) ? 0 : random(6)))
          let insert = random(3) ? pieces[random(pieces.length)] : ""
          doc = doc.slice(0, from) + insert + doc.slice(to)
          fragments = TreeFragment.applyChanges(fragments, [{fromA: from, toA: to, fromB: from, toB: from + insert.length}])
        }
        let tree = p.parse(doc, fragments)
        try { compareTree(tree, p.parse(doc)) }
        catch (e) { throw new Error(`Run ${run}, step ${step}: ${JSON.stringify(doc)}\n${(e as Error).message}`) }
        fragments = TreeFragment.addTree(tree, fragments)
      }
    }
  }).timeout(30000)

  it("records in each node at least what its children read past it", () => {
    let readEnd = (tree: Tree, pos: number) => pos + tree.length + (tree.prop(NodeProp.lookAhead) || 0)
    let check = (tree: Tree, pos: number, doc: string) => {
      let end = readEnd(tree, pos)
      tree.children.forEach((child, i) => {
        if (!(child instanceof Tree)) return
        let at = pos + tree.positions[i]
        if (tree.type.id && readEnd(child, at) > end)
          throw new Error(`${child.type.name || "group"} at ${at} reads past ${tree.type.name || "group"} at ${pos} in ${JSON.stringify(doc)}`)
        check(child, at, doc)
      })
    }
    let p = parser.configure(GFM), doc = "1. a\n   > b c\n| a | b |\n|-|-|\n\n- x\n\n  y\n"
    let tree = p.parse(doc)
    for (let at = 0; at < doc.length; at++) {
      let next = doc.slice(0, at) + "z" + doc.slice(at)
      let inc = p.parse(next, TreeFragment.applyChanges(TreeFragment.addTree(tree), [{fromA: at, toA: at, fromB: at, toB: at + 1}]))
      for (let i = 0; i < inc.children.length; i++) check(inc.children[i] as Tree, inc.positions[i], next)
    }
  })

  it("reuses every block whose reads end before an edit", () => {
    let doc = "", starts: number[] = []
    for (let i = 0; i < 100; i++) { starts.push(doc.length); doc += `paragraph ${i}\n\n` }
    let tree = parser.parse(doc), old = new Set<Tree>()
    for (let ch = tree.topNode.firstChild; ch; ch = ch.nextSibling) old.add(ch.tree!)
    let at = starts[50] + 4
    let doc2 = doc.slice(0, at) + "x" + doc.slice(at)
    let tree2 = parser.parse(doc2, TreeFragment.applyChanges(TreeFragment.addTree(tree), [{fromA: at, toA: at, fromB: at, toB: at + 1}]))
    compareTree(tree2, parser.parse(doc2))
    let reused: number[] = []
    for (let ch = tree2.topNode.firstChild, i = 0; ch; ch = ch.nextSibling, i++) if (old.has(ch.tree!)) reused.push(i)
    // Paragraph 49 read only its line and the blank line after it.
    ist(reused.slice(0, 50).join(), Array.from({length: 50}, (_, i) => i).join())
    ist(reused.indexOf(50), -1)
  })

  // The paragraph after a definition continues the one the definition
  // was taken from, so reuse may neither start at it nor stop before it.
  for (let [name, doc, from, to, insert] of [
    ["starts at the paragraph after a definition", "[a]: b\n    c\n", 0, 6, "# h"],
    ["stops before the paragraph after a definition", "[a]: b\n    c\nd\n", 13, 14, "e"],
    ["stops between two definitions", "[a]: b\n[c]: d\n    e\nf\n", 20, 21, "g"],
    ["starts at a lazy paragraph after a definition", "> [a]: b\n    c\n", 0, 8, "> # h"],
  ] as const) it(`reparses when reuse ${name}`, () => {
    let doc2 = doc.slice(0, from) + insert + doc.slice(to)
    let fragments = TreeFragment.applyChanges(TreeFragment.addTree(parser.parse(doc)),
                                              [{fromA: from, toA: to, fromB: from, toB: from + insert.length}])
    compareTree(parser.parse(doc2, fragments), parser.parse(doc2))
  })

  it("doesn't resume directly after an indented code block that took in blank quote lines", () => {
    let doc = ">- a\n>\n>       code\n>\n", at = 3, doc2 = doc.slice(0, at) + "b" + doc.slice(at)
    let fragments = TreeFragment.applyChanges(TreeFragment.addTree(parser.parse(doc)), [{fromA: at, toA: at, fromB: at, toB: at + 1}])
    compareTree(parser.parse(doc2, fragments), parser.parse(doc2))
  })

  it("doesn't reuse nodes past the end of the parse's last range", () => {
    let doc = "p\n\nq\n", ranges = [{from: 0, to: 2}]
    compareTree(parser.parse(doc, TreeFragment.addTree(parser.parse(doc)), ranges), parser.parse(doc, [], ranges))
  })

  it("reuses no block from a tree that doesn't record its reads", () => {
    let strip = (tree: Tree): Tree => new Tree(tree.type, tree.children.map(ch => ch instanceof Tree ? strip(ch) : ch), tree.positions,
                                               tree.length, tree.propValues.filter(([prop]) => prop != (NodeProp.lookAhead as any).id))
    let doc = "a paragraph\n\n".repeat(50), at = doc.length - 3, doc2 = doc.slice(0, at) + "x" + doc.slice(at)
    let reused = (old: Tree) => {
      let seen = new Set<Tree>(), count = 0
      for (let cur = old.cursor(); cur.next();) if (cur.tree) seen.add(cur.tree)
      let tree = parser.parse(doc2, TreeFragment.applyChanges(TreeFragment.addTree(old), [{fromA: at, toA: at, fromB: at, toB: at + 1}]))
      compareTree(tree, parser.parse(doc2))
      for (let cur = tree.cursor(); cur.next();) if (cur.tree && seen.has(cur.tree)) count++
      return count
    }
    let stripped = strip(parser.parse(doc))
    ist(stripped.topNode.firstChild!.tree!.prop(NodeProp.lookAhead), undefined)
    ist(reused(parser.parse(doc)), 0, ">")
    ist(reused(stripped), 0)
  })

  it("reparses when reuse starts at a group that begins with the paragraph after a definition", () => {
    let doc = ""
    for (let i = 0; i < 300; i++) doc += `[a${i}]: b\n    c\n\n`
    let tree = parser.parse(doc)
    for (let i = 0; i < 300; i += 7) {
      let from = doc.indexOf(`[a${i}]`), to = doc.indexOf("\n", from), doc2 = doc.slice(0, from) + "# h" + doc.slice(to)
      let fragments = TreeFragment.applyChanges(TreeFragment.addTree(tree), [{fromA: from, toA: to, fromB: from, toB: from + 3}])
      compareTree(parser.parse(doc2, fragments), parser.parse(doc2))
    }
  })

  for (let [name, doc, edit] of [
    ["an indented code block", "a\n\n    code\n\n\nafter\n", "    "],
    ["a list item", "- a\n\n  b\n\n\nafter\n", "  "],
    ["a fenced code block", "```\ncode\n\nafter\n", "```\n"],
    ["a quote", "> q\nlazy\n\nafter\n", "> "],
    ["an HTML block", "<div>\nx\n\nafter\n", "</div>"],
  ] as const) it(`reparses ${name} when an edit changes a line it read past its end`, () => {
    let at = doc.indexOf("after"), doc2 = doc.slice(0, at) + edit + doc.slice(at)
    let fragments = TreeFragment.applyChanges(TreeFragment.addTree(parser.parse(doc)),
                                              [{fromA: at, toA: at, fromB: at, toB: at + edit.length}])
    compareTree(parser.parse(doc2, fragments), parser.parse(doc2))
  })

  it("reparses a block that ends a group when an edit changes the line it read past the group", () => {
    let units = ["para\n\n", "    code\n\n", "- item\n\n", "> quote\n\n", "```\nfence\n```\n\n", "<div>\nhtml\n\n"]
    let doc = ""
    for (let i = 0; i < 40; i++) doc += units[i % units.length]
    let tree = parser.parse(doc)
    ist(tree.children.some(ch => ch instanceof Tree && ch.type.isAnonymous))
    for (let at = doc.indexOf("> quote\n\n"); at >= 0; at = doc.indexOf("> quote\n\n", at + 1)) {
      let blank = at + 8, doc2 = doc.slice(0, blank) + "x\n" + doc.slice(blank)
      let fragments = TreeFragment.applyChanges(TreeFragment.addTree(tree), [{fromA: blank, toA: blank, fromB: blank, toB: blank + 2}])
      compareTree(parser.parse(doc2, fragments), parser.parse(doc2))
    }
  })

  it("never resumes inside a list after its last item", () => {
    let doc = ">-\n> - \t\n>", doc2 = ">\t-\n> - \t\n>"
    let fragments = TreeFragment.applyChanges(TreeFragment.addTree(parser.parse(doc)), [{fromA: 1, toA: 1, fromB: 1, toB: 2}])
    compareTree(parser.parse(doc2, fragments), parser.parse(doc2))
  })

  it("finds the line break before a line that starts after an empty range", () => {
    let doc = "  >\t   >", doc2 = "\n\t   >"
    let fragments = TreeFragment.applyChanges(TreeFragment.addTree(parser.parse(doc, [], [{from: 0, to: 1}, {from: 4, to: 4}, {from: 4, to: 8}])),
                                              [{fromA: 0, toA: 3, fromB: 0, toB: 1}])
    let ranges = [{from: 0, to: 1}, {from: 2, to: 2}, {from: 2, to: 6}]
    compareTree(parser.parse(doc2, fragments, ranges), parser.parse(doc2, [], ranges))
  })

  it("parses `>` and a tab alike when they open a quote and when they continue one", () => {
    let doc = "\n>\t e\n>>", doc2 = ">" + doc
    let fragments = TreeFragment.applyChanges(TreeFragment.addTree(parser.parse(doc)), [{fromA: 0, toA: 0, fromB: 0, toB: 1}])
    compareTree(parser.parse(doc2, fragments), parser.parse(doc2))
    ist(parser.parse(">\t e").toString(), "Document(Blockquote(QuoteMark,Paragraph))")
  })

  it("finishes when a fragment's offset points the wrong way", () => {
    let doc = ">\t>  \t- \t\n1.\t*>\n \n\n> -     \n \t\t-\t\n ```) \t\t- i", ranges = [{from: 14, to: 16}, {from: 43, to: 45}]
    let tree = parser.parse(doc, [], ranges)
    let parse = parser.startParse(doc, [new TreeFragment(14, 14 + tree.length, tree, 14)], ranges), steps = 0
    while (!parse.advance()) if (++steps > 1000) throw new Error("No progress at " + parse.parsedPos)
  })

  it("parses overlapping and unordered ranges as their union", () => {
    let doc = "```\n\nx\n\n# h\n", union = [{from: 0, to: 6}, {from: 7, to: doc.length}]
    for (let ranges of [[{from: 0, to: 6}, {from: 0, to: 6}, {from: 7, to: doc.length}],
                        [{from: 0, to: 4}, {from: 2, to: 6}, {from: 7, to: doc.length}],
                        [{from: 7, to: doc.length}, {from: 0, to: 6}]])
      compareTree(parser.parse(doc, [], ranges), parser.parse(doc, [], union))
  })
})
