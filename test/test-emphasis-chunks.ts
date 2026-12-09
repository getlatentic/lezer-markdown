import ist from "ist"
import {Worker} from "worker_threads"
import {Tree} from "@lezer/common"
import {parser, GFM, MarkdownParser} from "../dist/index.js"
import * as upstream from "upstream-markdown"
import {difference, chunksOf, reparse} from "./trees.js"

// A long paragraph's delimiters are matched chunk by chunk over one
// stack of open frames, and each chunk keeps what its matching found
// below it and did. These tests compare what that builds with what a
// fresh parse and @lezer/markdown 1.8.3 build, and count what a key
// matches again when frames stay open on every line.

const gfm = parser.configure(GFM), upGfm = upstream.parser.configure(upstream.GFM)

// Paragraphs of about `size` characters that leave frames open on every
// line, or keep closers from the openers below them.
const shapes: [string, (size: number) => string][] = [
  ["a stray * before a*b*c on every line", size => "*" + "x a*b*c d\n".repeat(size / 10)],
  ["a partly used ** on every line", size => "**a* b\n".repeat(size / 7)],
  ["a * left open on every line", size => "a *b c d e f g\n".repeat(size / 15)],
  ["a _ below a partly used ** on every line", size => "_x " + "**a* b\n".repeat(size / 7) + "y_\n"],
  ["*** left open on every line", size => "a ***b c d\n".repeat(size / 11)],
  ["a ~~ below * left open on every line", size => "~~x " + "a *b c d e f g\n".repeat(size / 15) + "y~~\n"],
  ["closers taking part of a ***** below on every line", size => "x *****a\n" + "c* d* f* g* *****e\n".repeat(size / 19)]
]

function insert(doc: string, at: number, text: string) { return doc.slice(0, at) + text + doc.slice(at) }

// How many of `after`'s first paragraph's chunks were matched again:
// those without a memo, or with one not taken from `before`.
function matchedAgain(before: Tree, after: Tree) {
  let old = new Set(chunksOf(before).map(chunk => chunk.match))
  return chunksOf(after).filter(chunk => !chunk.match || !old.has(chunk.match)).length
}

describe("Emphasis open across the chunks of a long paragraph", () => {
  for (let [name, make] of shapes) {
    it(`matches as a fresh parse and 1.8.3 do with ${name}`, () => {
      let doc = make(60_000), p: MarkdownParser = name.includes("~~") ? gfm : parser
      let up = name.includes("~~") ? upGfm : upstream.parser
      ist(difference(p.parse(doc), up.parse(doc) as any), null)
      for (let at of [1, 3, doc.length >> 2, doc.length >> 1, doc.length - 4]) {
        let tree = p.parse(doc), current = doc
        for (let text of ["x", "*", "**", "_", "*x", "~~", " "]) {
          let next = insert(current, at, text)
          tree = reparse(p, tree, current, next, at, at, text)
          ist(difference(tree, p.parse(next)), null)
          current = next
        }
        ist(difference(tree, up.parse(current) as any), null)
      }
    }).timeout(20_000)

    for (let size of [100_000, 1_000_000])
      it(`matches only the chunks around a key with ${name} in ${size / 1000} KB`, () => {
        let doc = make(size), p = name.includes("~~") ? gfm : parser, tree = p.parse(doc)
        let at = doc.indexOf(" ", doc.length >> 1), next = insert(doc, at, "x")
        let after = reparse(p, tree, doc, next, at, at, "x")
        ist(chunksOf(after).length, 20, ">")
        ist(matchedAgain(tree, after), 2, "<=")
      }).timeout(20_000)
  }

  // After the first key, the `*` in `a*x` may also open, so the rule of
  // three keeps it from every `**` opener below. Its chunk records that
  // as a few lookups, not one read per frame below, and the next key
  // replays it.
  it("records a closer that no opener below may take as a few reads", () => {
    let doc = "**a* b\n".repeat(150_000), tree = parser.parse(doc), at = doc.indexOf(" ", doc.length >> 1)
    let next = insert(doc, at, "x")
    tree = reparse(parser, tree, doc, next, at, at, "x")
    let reads = chunksOf(tree).reduce((sum, chunk) => sum + (chunk.match ? chunk.match.reads.length : 0), 0)
    ist(reads, chunksOf(tree).length, "<=")
    let again = insert(next, at + 1, "y"), after = reparse(parser, tree, next, again, at + 1, at + 1, "y")
    ist(matchedAgain(tree, after), 2, "<=")
    ist(difference(after, parser.parse(again)), null)
  }).timeout(20_000)

  // A closer that finds nothing below its chunk tells the next one of
  // its key that it will find nothing there either, so a chunk records
  // that once per key, however many such closers it holds.
  it("records closers that find nothing below as one read per key", () => {
    let doc = "plain b* words c** here\n".repeat(40_000), chunks = chunksOf(parser.parse(doc))
    let reads = chunks.reduce((sum, chunk) => sum + (chunk.match ? chunk.match.reads.length : 0), 0)
    ist(chunks.length, 100, ">")
    ist(reads, chunks.length * 2, "<=")
  })

  // A chunk whose matching left nothing open keeps the nodes it matched
  // in place of its tokens. A link closed after it must take its tokens
  // again, with the emphasis it closes inside the link.
  it("matches a chunk again inside a link that takes it", () => {
    let words = "plain words here and there\n".repeat(300)
    let doc = "start [x " + words + "a *b c d\n" + words + " end\n", tree = parser.parse(doc)
    let at = doc.indexOf(" end"), next = insert(doc, at, " z*](u)")
    ist(difference(reparse(parser, tree, doc, next, at, at, " z*](u)"), parser.parse(next)), null)
  })

  // Below a depth of 2500, building a tree keeps only the leaves of a
  // node's content. Content matched in an earlier chunk, kept as a
  // tree, must come out as the nodes it holds there too. Building trees
  // that deep needs more stack than mocha may have left, so the checks
  // run in a worker (see `nesting-worker.ts`).
  it("builds emphasis nested deeper than the tree keeps whole", async () => {
    let worker = new Worker("./test/nesting-worker.js", {resourceLimits: {stackSizeMb: 16}})
    let problem = await new Promise((resolve, reject) => {
      worker.once("message", resolve)
      worker.once("error", reject)
    })
    ist(problem, null)
  }).timeout(20_000)

  // The opener such a closer takes can be the first frame of the
  // paragraph, below every frame left open since.
  it("closes an opener below every frame left open since", () => {
    let doc = "_x " + "**a* b\n".repeat(20_000) + "y_\n", tree = parser.parse(doc)
    ist(tree.resolveInner(1, 1).name, "Emphasis")
    ist(tree.resolveInner(1, 1).to, doc.length - 1)
    let at = doc.length >> 1, next = insert(doc, at, "_")
    ist(difference(reparse(parser, tree, doc, next, at, at, "_"), upstream.parser.parse(next) as any), null)
  })

  // Replaying such a closer builds its node from the frames above the
  // opener as the trees each chunk's frames were kept as, which the new
  // tree shares, instead of copying every frame's elements.
  for (let [name, doc, edits] of [
    ["at the paragraph's end", "_x " + "**a* b\n".repeat(150_000) + "y_\n", [0.5, 0.6]],
    ["between two keys", "**a* b\n".repeat(150_000), [0.3, 0.6, 0.45]]
  ] as const) it(`shares the frames a closer takes ${name} with the tree before`, () => {
    let current = doc as string, tree = parser.parse(current), before = tree
    for (let share of edits) {
      let at = current.indexOf(" ", Math.floor(current.length * share)), next = insert(current, at, "x")
      before = tree
      tree = reparse(parser, tree, current, next, at, at, "x")
      current = next
    }
    ist(difference(tree, parser.parse(current)), null)
    ist(shared(before, tree), current.length * 0.9, ">")
  }).timeout(20_000)
})

// How much of `after`'s first paragraph is in subtrees it shares with
// `before`'s.
function shared(before: Tree, after: Tree) {
  let seen = new Set<Tree>(), length = 0
  let collect = (tree: Tree) => {
    seen.add(tree)
    for (let child of tree.children) if (child instanceof Tree) collect(child)
  }
  let find = (tree: Tree) => {
    if (seen.has(tree)) length += tree.length
    else for (let child of tree.children) if (child instanceof Tree) find(child)
  }
  collect(before.topNode.firstChild!.tree!)
  find(after.topNode.firstChild!.tree!)
  return length
}
