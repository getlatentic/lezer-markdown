import ist from "ist"
import {Tree, TreeFragment, Input, NodeType, NodeProp} from "@lezer/common"
import {parser as forkParser, GFM, ItemsInLists, Subscript, Superscript, Emoji, MarkdownParser, MarkdownConfig, InlineContext} from "../dist/index.js"
import * as upstream from "upstream-markdown"
import {difference, chunksOf, reparse, unchunkedDifference} from "./trees.js"

// Long paragraphs are parsed in chunks, and an edit reparses only the
// chunks and lines around it. These tests compare what that builds with
// what a fresh parse and @lezer/markdown 1.8.3 build, and count the work
// an edit costs.

// How many token chunks the first paragraph of a tree holds, and how
// many of them were sealed into one part.
function chunkCounts(tree: Tree) {
  let chunks = chunksOf(tree)
  return {chunks: chunks.length, sealed: chunks.filter(chunk => chunk.sealed).length}
}

let seed = 0
function random(n: number) {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) % n
}

// Pieces of inline syntax, including unclosed ones, and line breaks.
const pieces = [
  "word ", "words and more words ", "*em* ", "**strong** ", "*", "**", "_", "__", "***x** ", "a*b ", "`code` ", "`", "``",
  "[link](http://x.y) ", "[", "]", "](", "[ref][r] ", "![img](a.png) ", "<b>", "<a href='x'>", "<!-- c -->", "<!--",
  "&amp; ", "\\* ", "www.example.com/p ", "http://a.b/c?d ", "x@y.zz ", "~~gone~~ ", "~sub~ ", "^sup^ ", ":smile: ",
  ":", "<http://a.b>", "\"title\" ", "(paren) ", "\n", "\n", "\n", "  \n", "\\\n"
]

// Pieces that open nothing they don't close, as prose mostly does. No
// chunk can end while a delimiter waits for a closer.
const closedPieces = pieces.filter(p => !/^(\*|\*\*|_|__|`|``|\[|\]|\]\(|<b>|<a href='x'>|<!--|:|a\*b |\*\*\*x\*\* )$/.test(p))

function paragraph(minLength: number, from = pieces) {
  let text = "start "
  while (text.length < minLength) text += from[random(from.length)]
  // A blank line or other block start would end the paragraph.
  return text.replace(/\n(?=\s*(\n|$|[#>\-*+=|`~]|\d+[.)]|<))/g, "\nx ").replace(/^\s+|\s+$/g, "") + "\n"
}

const configs: [string, MarkdownParser][] = [
  ["base", forkParser],
  ["GFM and the rest", forkParser.configure([GFM, Subscript, Superscript, Emoji])],
  ["GFM and ItemsInLists", forkParser.configure([GFM, ItemsInLists])]
]

describe("Long paragraphs", () => {
  for (let [name, fork] of configs) it(`parse in chunks as in one piece (${name})`, () => {
    for (let run = 1; run <= 40; run++) {
      seed = run
      let diff = unchunkedDifference(fork, paragraph(9000 + random(30000)))
      if (diff) throw new Error(`run ${run}: ${diff}`)
    }
  })

  // An inline parser may return a position past the end of the text,
  // as 1.8.3 allows.
  it("end where an inline parser steps past the paragraph's end", () => {
    let tail = {defineNodes: ["Tail"], parseInline: [{name: "Tail", parse(cx: InlineContext, next: number, pos: number) {
      return next == 64 /* '@' */ ? cx.addElement(cx.elt("Tail", pos, pos + 2)) : -1
    }}]}
    let doc = "word ".repeat(1800) + "@"
    ist(difference(forkParser.configure(tail).parse(doc), upstream.parser.configure(tail as any).parse(doc)), null)
  })

  for (let [name, fork] of configs) it(`reparse after edits as a fresh parse does (${name})`, () => {
    for (let run = 1; run <= 60; run++) {
      seed = 1000 + run
      editAndCompare(fork, paragraph(9000 + random(30000)), pieces, 6, `run ${run}`)
    }
  }).timeout(30_000)

  for (let [name, fork] of configs) it(`reparse among other blocks as a fresh parse does (${name})`, () => {
    for (let run = 1; run <= 60; run++) {
      seed = 5000 + run
      editAndCompare(fork, blocks(), [...pieces, ...blockPieces], 8, `run ${run}`)
    }
  }).timeout(30_000)
})

// Apply `edits` random edits to `doc`, each inserting one of `inserts`,
// and check that every incremental parse matches a fresh one.
function editAndCompare(parser: MarkdownParser, doc: string, inserts: readonly string[], edits: number, label: string) {
  let tree = parser.parse(doc)
  for (let edit = 0; edit < edits; edit++) {
    let from = random(doc.length), to = Math.min(doc.length, from + random(3) * random(40))
    let insert = random(3) ? inserts[random(inserts.length)] : ""
    let next = doc.slice(0, from) + insert + doc.slice(to)
    let incremental = reparse(parser, tree, doc, next, from, to, insert)
    let diff = difference(incremental, parser.parse(next))
    if (diff) throw new Error(`${label}, edit ${edit} at ${from}: ${diff}`)
    doc = next
    tree = incremental
  }
}


// Pieces that start or end blocks inside a paragraph, or change whether
// its first lines start a table or a link reference.
const blockPieces = [
  "\n\n", "\n# h\n", "\n- i\n", "\n1. x\n", "\n2. y\n", "\n> q\n", "\n```\n", "\n===\n", "\n---\n",
  "\nx | y\n--- | ---\n", "\n--- | ---\n", "\n| - |\n", " | ", "|", "\n<div>\n", "\n    indented\n",
  "[r]: /u\n", "\n[r]: /u\n", "\n  - \n", "\n   5. x\n"
]

// Starts for a long paragraph: a pipe in the first line makes it a
// table candidate, a bracket a link reference candidate.
const paragraphStarts = ["", "", "a | b ", "| a ", "[ref]: /url\n", "[ref]: /url \"t\"\nmore ", "[notref "]
const shortBlocks = ["# h", "> q", "- item", "1. one", "```\ncode\n```", "x | y\n--- | ---\n1 | 2", "Title\n===",
                     "    code", "<div>\nhtml\n</div>", "***"]

// Long paragraphs among other blocks.
function blocks() {
  let parts: string[] = []
  for (let i = 0, n = 2 + random(4); i < n; i++) {
    if (random(2)) parts.push(shortBlocks[random(shortBlocks.length)])
    parts.push(paragraphStarts[random(paragraphStarts.length)] + paragraph(4000 + random(12000)).replace(/\s+$/, ""))
  }
  return parts.join(random(3) ? "\n\n" : "\n") + "\n"
}

// Each case edits a long paragraph so that its lines end it, or stop
// ending it, through state the line skip must respect.
describe("Lines of a long paragraph", () => {
  let gfm = configs[1][1]
  let body = paragraph(20000, closedPieces).replace(/\s+$/, "")
  let middle = body.indexOf("\n", body.length >> 1)
  function check(parser: MarkdownParser, doc: string, from: number, to: number, insert: string) {
    let next = doc.slice(0, from) + insert + doc.slice(to)
    let diff = difference(reparse(parser, parser.parse(doc), doc, next, from, to, insert), parser.parse(next))
    if (diff) throw new Error(diff)
  }

  // An edit that moves a long paragraph into a list makes ItemsInLists
  // start items in lines the old tree read as paragraph text.
  it("start items in a long paragraph that an edit moves into a list", () => {
    let noSetext = {remove: ["SetextHeading"]}
    let items = forkParser.configure([GFM, noSetext, ItemsInLists]), plain = forkParser.configure([GFM, noSetext])
    let lists = (p: MarkdownParser, d: string) => {
      let n = 0
      p.parse(d).iterate({enter: node => { if (/List$/.test(node.name)) n++ }})
      return n
    }
    let bullet = body.slice(0, middle) + "\n  - " + body.slice(middle) + "\n"
    let ordered = body.slice(0, middle) + "\n   5. x" + body.slice(middle) + "\n"
    ist(lists(items, "- " + bullet), 2)
    ist(lists(plain, "- " + bullet), 1)
    ist(lists(items, "1. " + ordered), 2)
    ist(lists(plain, "1. " + ordered), 1)
    check(items, bullet, 0, 0, "- ")
    check(items, "- " + bullet, 0, 2, "")
    check(items, ordered, 0, 0, "1. ")
    check(items, "1. " + ordered, 0, 3, "")
  })

  it("end where the line after a table-shaped line becomes a delimiter row", () => {
    let doc = body.slice(0, middle) + "\nx | y\nz w" + body.slice(middle) + "\n"
    let at = doc.indexOf("\nz w") + 1
    check(gfm, doc, at, at + 3, "--- | ---")
  })

  it("stop at the end of the parse range", () => {
    let doc = "plain words here and there\n".repeat(400), tree = forkParser.parse(doc)
    let short = forkParser.parse(doc, TreeFragment.addTree(tree), [{from: 0, to: 5000}])
    ist(short.length, 5000)
    ist(difference(short, forkParser.parse(doc, undefined, [{from: 0, to: 5000}])), null)
  })

  // The deletion joins the head of one paragraph to the tail of the
  // next, whose lines a fragment kept that lies past the end of the old
  // paragraph found for the head.
  it("don't take lines past a later block after a deletion longer than the old paragraph's end", () => {
    let line = "plain words here and there\n", a = line.repeat(400)
    let doc = a + "\n" + a + "***\n" + a, from = 5400, to = a.length + 1 + 5400
    check(forkParser, doc, from, to, "")
  })

  it("end at a table when the first line loses its pipe", () => {
    let doc = "a | b " + body.slice(0, middle) + "\nx | y\n--- | ---\n" + body.slice(middle) + "\n"
    check(gfm, doc, 2, 3, "")
  })

  it("continue past a table-shaped pair when the first line gains a pipe", () => {
    let doc = "a b " + body.slice(0, middle) + "\nx | y\n--- | ---\n" + body.slice(middle) + "\n"
    check(gfm, doc, 2, 2, "| ")
  })

  it("end at a setext underline typed after them", () => {
    let doc = body + "\n"
    check(forkParser, doc, middle, middle, "\n===")
  })

  it("end at a blank line typed among them", () => {
    let doc = body + "\n"
    check(forkParser, doc, middle, middle, "\n")
  })

  it("end at a link reference whose title an edit opened", () => {
    let lines = body.split("\n"), close = lines.length >> 1
    lines[close] = "end'"
    let doc = "[a]: /u x\n" + lines.join("\n") + "\n"
    check(forkParser, doc, 8, 8, "'")
  })

  it("stay one paragraph when text before it changes", () => {
    let doc = "# Title\n\n" + body + "\n"
    check(forkParser, doc, 2, 2, "New ")
    check(forkParser, doc, 2, 4, "")
  })
})

describe("Chunks of a long paragraph", () => {
  const lines = (n: number) => "word word word word word word word word\n".repeat(n)
  function insertAndCompare(parser: MarkdownParser, doc: string, at: number, insert: string) {
    let next = doc.slice(0, at) + insert + doc.slice(at)
    ist(difference(reparse(parser, parser.parse(doc), doc, next, at, at, insert), parser.parse(next)), null)
  }

  it("are dropped when their reads run past the paragraph's new end", () => {
    let doc = "word word word word word word\\\n".repeat(400)
    let chunkStart = forkParser.parse(doc).topNode.firstChild!.tree!.positions[5]
    insertAndCompare(forkParser, doc, chunkStart, "\n")
  })

  it("record the text a matched HTML tag read", () => {
    let doc = "<a title='" + lines(250) + "'>\n"
    insertAndCompare(forkParser, doc, doc.length >> 1, "'")
  })

  // A word that starts no autolink reads up to the whitespace after it,
  // which lies in its own chunk, or reads the paragraph's end.
  it("record the end of the paragraph a failed autolink read", () => {
    let gfmParser = forkParser.configure(GFM)
    for (let [word, insert] of [["a".repeat(99), "@b.co"], ["http:", "//x.org"], ["www", ".x.org"]]) {
      let doc = "start " + lines(250) + "x " + word
      insertAndCompare(gfmParser, doc, doc.length, insert)
    }
  })

  // A failed tag read its quoted value to the end of the paragraph, or
  // up to the first `<`, `>` or backtick outside quotes.
  it("record the text a failed HTML tag read", () => {
    let open = "<a title='" + lines(250)
    insertAndCompare(forkParser, open + "\n", open.length, "'>")
    let unquoted = "<a b c " + lines(250) + "> x\n"
    insertAndCompare(forkParser, unquoted, unquoted.length >> 1, "=")
    let quoted = "<a b='x' c=\"" + lines(250) + "\" d `\n"
    insertAndCompare(forkParser, quoted, quoted.length - 3, ">")
  })

  it("depend on the end while emphasis holds a link start", () => {
    let doc = "x *a [b* c\n" + lines(250)
    insertAndCompare(forkParser, doc, doc.length - 1, "]")
  })

  // Matched on its own, the second chunk's `c_` finds no opener and the
  // emphasis around it then drops it, leaving nothing open.
  it("match a closer to an opener chunks before it when emphasis in its own chunk encloses it", () => {
    let doc = "start _a\n" + lines(60) + "*b c_ d* e\n" + lines(200)
    ist(difference(forkParser.parse(doc), upstream.parser.parse(doc) as any), null)
    insertAndCompare(forkParser, doc, doc.length - 1, "x")
  })

  it("join when a closer matches an opener chunks before it", () => {
    let doc = "Opens *here " + lines(250) + "and more\n"
    let at = doc.length - 1
    insertAndCompare(forkParser, doc, at, "*")
    let closed = doc.slice(0, at) + "*" + doc.slice(at)
    ist(difference(reparse(forkParser, forkParser.parse(closed), closed, doc, at, at + 1, ""), forkParser.parse(doc)), null)
    ist(forkParser.parse(closed).resolveInner(8, 1).name, "Emphasis")
  })

  it("match 1.8.3 when an extension takes content from an opener with resolve", () => {
    const Hl = {resolve: "Hl", mark: "HlMark"}
    let ext: MarkdownConfig = {
      defineNodes: ["Hl", "HlMark", "HlEager"],
      parseInline: [
        {name: "Hl", before: "Emphasis", parse(cx, next, pos) {
          if (next != 61 || cx.char(pos + 1) != 61) return -1
          // Opens before text and closes after it, as emphasis does.
          return cx.addDelimiter(Hl, pos, pos + 2, cx.char(pos + 2) > 32, cx.char(pos - 1) > 32)
        }},
        // `%%` takes everything since the last open `==`.
        {name: "HlEager", parse(cx, next, pos) {
          if (next != 37 || cx.char(pos + 1) != 37) return -1
          let i = cx.findOpeningDelimiter(Hl)
          if (i == null) return -1
          let d = cx.getDelimiterAt(i)!, content = cx.takeContent(i)
          return cx.addElement(cx.elt("HlEager", d.from, pos + 2, content))
        }}
      ]
    }
    let fork = forkParser.configure([GFM, ext]), up = upstream.parser.configure([upstream.GFM, ext as any])
    // The second takes content from a `==` that matching its own chunk
    // would pair.
    for (let start of ["x *a ==b c* ", "x ==a== y "]) {
      let doc = start + "plain words here\n".repeat(124) + "d %% " + "plain words here\n".repeat(530)
      ist(difference(fork.parse(doc), up.parse(doc) as any), null)
      insertAndCompare(fork, doc, doc.length - 1, "x")
      insertAndCompare(fork, doc, 3000, "x")
    }
  })

  // A `]` joining chunks back to a link start takes in a chunk that
  // was sealed. A later lookup of `==` must still see the
  // `==` inside it.
  it("take content from an opener in a sealed chunk that was joined", () => {
    const Hl = {resolve: "Hl", mark: "HlMark"}
    let ext: MarkdownConfig = {
      defineNodes: ["Hl", "HlMark", "HlEager"],
      parseInline: [
        {name: "Hl", before: "Emphasis", parse(cx, next, pos) {
          if (next != 61 || cx.char(pos + 1) != 61) return -1
          return cx.addDelimiter(Hl, pos, pos + 2, cx.char(pos + 2) > 32, cx.char(pos - 1) > 32)
        }},
        {name: "HlEager", parse(cx, next, pos) {
          if (next != 37 || cx.char(pos + 1) != 37) return -1
          let i = cx.findOpeningDelimiter(Hl)
          if (i == null) return -1
          let d = cx.getDelimiterAt(i)!, content = cx.takeContent(i)
          return cx.addElement(cx.elt("HlEager", d.from, pos + 2, content))
        }}
      ]
    }
    let fork = forkParser.configure([GFM, ext]), up = upstream.parser.configure([upstream.GFM, ext as any])
    let lines = (n: number) => "plain words here\n".repeat(n)
    // The link `[c]` makes the link starts before it invalid, so `d]`
    // drops `[a` and makes no link, and `[q` keeps the joined chunk's
    // tokens.
    let doc = "x [q [a " + lines(130) + "y ==b== [c] z\n" + lines(130) + "d] e\n" + lines(130) + "f %% " + lines(300)
    let fresh = fork.parse(doc)
    ist(fresh.toString().includes("HlEager"))
    ist(difference(fresh, up.parse(doc) as any), null)
    insertAndCompare(fork, doc, doc.length - 1, "x")
    insertAndCompare(fork, doc, 3000, "x")
  })

  // An inline parser may add a tree of another grammar, with props of
  // its own. Taking content across the chunk holding it keeps it as it is.
  it("keep a prebuilt tree in a sealed chunk when content is taken across it", () => {
    let formula = NodeType.define({id: 1, name: "Formula"}), source = new NodeProp<string>({perNode: true})
    let parser = forkParser.configure({parseInline: [{name: "Formula", parse(cx, next, pos) {
      return next == 36 ? cx.addElement(cx.elt(new Tree(formula, [], [], 1, [[source, "kept"]]), pos)) : -1
    }}]})
    let line = "plain words here and there\n", doc = "[" + line.repeat(250) + "$\n" + line.repeat(250) + "]\n"
    let node = parser.parse(doc).resolveInner(doc.indexOf("$"), 1)
    ist(node.name, "Formula")
    ist(node.tree!.prop(source), "kept")
  })

  // Steps of inline parsing a parser with `config` takes for a key typed
  // in the middle of `doc`, after a key typed there before.
  function stepsForKey(config: MarkdownConfig[], doc: string) {
    let steps = 0
    let parser = forkParser.configure([...config, {parseInline: [{name: "Count", before: "Escape", parse() { steps++; return -1 }}]}])
    let at = doc.indexOf(" ", doc.length >> 1), tree = parser.parse(doc)
    let once = doc.slice(0, at) + "x" + doc.slice(at)
    tree = reparse(parser, tree, doc, once, at, at, "x")
    let twice = once.slice(0, at) + "y" + once.slice(at)
    steps = 0
    tree = reparse(parser, tree, once, twice, at, at, "y")
    let counted = steps
    ist(difference(tree, parser.parse(twice)), null)
    return counted
  }

  // `{` opens and `}` takes the content back to it, with no `resolve`.
  const braces: MarkdownConfig = (() => {
    const Brace = {}
    return {
      defineNodes: ["Brace"],
      parseInline: [{name: "Brace", parse(cx, next, pos) {
        if (next == 123 /* '{' */) return cx.addDelimiter(Brace, pos, pos + 1, true, false)
        if (next != 125 /* '}' */) return -1
        let i = cx.findOpeningDelimiter(Brace)
        if (i == null) return -1
        let from = cx.getDelimiterAt(i)!.from
        return cx.addElement(cx.elt("Brace", from, pos + 1, cx.takeContent(i)))
      }}]
    }
  })()

  const eagerHl: MarkdownConfig = (() => {
    const Hl = {resolve: "Hl", mark: "HlMark"}
    return {
      defineNodes: ["Hl", "HlMark", "HlEager"],
      parseInline: [
        {name: "Hl", before: "Emphasis", parse(cx, next, pos) {
          return next == 61 && cx.char(pos + 1) == 61 ? cx.addDelimiter(Hl, pos, pos + 2, true, true) : -1
        }},
        {name: "HlEager", parse(cx, next, pos) {
          if (next != 37 || cx.char(pos + 1) != 37) return -1
          let i = cx.findOpeningDelimiter(Hl)
          if (i == null) return -1
          let d = cx.getDelimiterAt(i)!
          return cx.addElement(cx.elt("HlEager", d.from, pos + 2, cx.takeContent(i)))
        }}
      ]
    }
  })()

  // Taking content from the paragraph's first chunk at its end makes the
  // paragraph one chunk, which a key parses again once, not twice.
  it("parse a paragraph whose content a lookup takes whole once for a key", () => {
    let doc = "==x " + "plain words here and *there*\n".repeat(4000) + "end %%"
    ist(stepsForKey([eagerHl], doc), doc.length * 1.1, "<")
  })

  // A lookup that found nothing depends on there being no such opener
  // before it, not on the text before it.
  it("reuse the text before a lookup that found nothing", () => {
    let doc = "plain words here and there\n".repeat(4000) + "end %%"
    ist(stepsForKey([eagerHl], doc), 3 * 2048, "<")
  })

  // A `]` takes the innermost link start, even one a nested link made
  // invalid. A chunk holding that start can't be sealed,
  // or the `]` would reach the image start below it.
  it("keep a link start a nested link made invalid", () => {
    let words = (n: number) => "word ".repeat(n)
    let doc = "p ![i " + words(1000) + "[x [b](u) " + words(1000) + "] " + words(600)
    ist(difference(forkParser.parse(doc), upstream.parser.parse(doc)), null)
  })

  // A chunk whose matching left nothing open keeps the nodes it matched
  // in place of its tokens. Joined into a larger chunk, it must still
  // hide the openers matched at the end that it held from a later
  // lookup.
  it("hide the openers a matched chunk held once it is joined to others", () => {
    const Hl = {resolve: "Hl", mark: "HlMark"}
    let parser = forkParser.configure({defineNodes: ["Hl", "HlMark", "HlEager"], parseInline: [
      {name: "Hl", before: "Emphasis", parse(cx, next, pos) {
        if (next == 60 && cx.char(pos + 1) == 60) return cx.addDelimiter(Hl, pos, pos + 2, true, false)
        return next == 62 && cx.char(pos + 1) == 62 ? cx.addDelimiter(Hl, pos, pos + 2, false, true) : -1
      }},
      {name: "HlEager", parse(cx, next, pos) {
        if (next != 37 || cx.char(pos + 1) != 37) return -1
        let i = cx.findOpeningDelimiter(Hl)
        if (i == null) return -1
        return cx.addElement(cx.elt("HlEager", cx.getDelimiterAt(i)!.from, pos + 2, cx.takeContent(i)))
      }}
    ]})
    let words = "plain words here and there\n".repeat(300)
    let doc = "start [a [b](u) " + words + "x <<b>> y " + words + " c " + words + "end \n", tree = parser.parse(doc)
    let at = doc.indexOf(" c "), closed = doc.slice(0, at) + "]" + doc.slice(at)
    tree = reparse(parser, tree, doc, closed, at, at, "]")
    let end = closed.length - 1, looked = closed.slice(0, end) + "%%" + closed.slice(end)
    tree = reparse(parser, tree, closed, looked, end, end, "%%")
    ist(difference(tree, parser.parse(looked)), null)
  })

  // A closer that finds its opener in an earlier chunk joins the chunks
  // between them, after a fresh parse and after edits.
  it("take content back to an opener whose type is not matched at the end", () => {
    let parser = forkParser.configure(braces), up = upstream.parser.configure(braces as any)
    let line = "plain words here and *there*\n", body = line.repeat(1000)
    for (let doc of ["{ " + body + "end }", "x " + body + "{ a " + body + "b } c " + body]) {
      ist(difference(parser.parse(doc), up.parse(doc)), null)
      let at = doc.indexOf(" ", doc.length >> 1), open = doc.indexOf("{"), tree = parser.parse(doc)
      for (let [from, to, insert] of [[at, at, "x"], [at, at, "}"], [at, at, "{"], [open, open + 1, ""]] as const) {
        let next = doc.slice(0, from) + insert + doc.slice(to)
        ist(difference(reparse(parser, tree, doc, next, from, to, insert), parser.parse(next)), null)
      }
    }
  })

  // A `<` that starts no tag reads up to the next character a tag can't
  // hold outside a quoted value, not to the end of the paragraph.
  it("reuse the text before a key after a failed HTML tag on every line", () => {
    let doc = "plain words if a <b and c, here\n".repeat(4000)
    ist(stepsForKey([], doc), 3 * 2048, "<")
  })

  // A closer that finds no opener in its chunk, and none open in the
  // chunks before it, finds none in a fresh parse either.
  it("are sealed when their closers find no opener before them", () => {
    const Hl = {resolve: "Hl", mark: "HlMark"}
    let hl = forkParser.configure({defineNodes: ["Hl", "HlMark"], parseInline: [{name: "Hl", before: "Emphasis", parse(cx, next, pos) {
      return next == 61 && cx.char(pos + 1) == 61 ? cx.addDelimiter(Hl, pos, pos + 2, true, true) : -1
    }}]})
    for (let [parser, line] of [[forkParser, "plain x a*b*c y words\n"], [forkParser, "plain words bar* here\n"],
                                [hl, "plain a ==b== c words\n"]] as const) {
      let {chunks, sealed} = chunkCounts(parser.parse(line.repeat(4000)))
      ist(sealed, chunks)
    }
  })

  // A lookup that finds nothing, and passes no chunk hiding an opener of
  // its type, leaves the chunks around it free to be sealed.
  it("are sealed around a lookup that found nothing", () => {
    for (let doc of ["%% " + "plain words here and *there*\n".repeat(4000),
                     "plain words here and *there* %%\n".repeat(4000)]) {
      let {chunks, sealed} = chunkCounts(forkParser.configure(eagerHl).parse(doc))
      ist(sealed, chunks)
    }
  })

  // An opener matched inside a sealed chunk is
  // still there for a lookup in a parse in one piece.
  it("let a lookup find an opener a sealed chunk hides", () => {
    let parser = forkParser.configure(eagerHl), up = upstream.parser.configure(eagerHl as any)
    for (let doc of ["start x ==a== y " + "plain words here and *there*\n".repeat(400) + "end %%\n",
                     "plain words here and *there* %%\n".repeat(150) + "x ==a== y\n" + "plain words here and *there* %%\n".repeat(150)]) {
      ist(difference(parser.parse(doc), up.parse(doc) as any), null)
      insertAndCompare(parser, doc, doc.length >> 1, "x")
      insertAndCompare(parser, doc, 2, "%% ")
    }
  })

  // Taking the content of an opener such a chunk would hide, every key
  // parses the paragraph once, not once with chunks sealed and again
  // without.
  it("parse once for a key while a lookup takes content a chunk would hide", () => {
    let doc = "x ==a== y " + "plain words here and *there*\n".repeat(4000) + "end %%"
    ist(stepsForKey([eagerHl], doc), doc.length * 1.1, "<")
  })

  // A lookup that only reads an opener joins the chunks above it without
  // taking them. Those that were sealed still hide their
  // openers in the joined chunk.
  it("hide the openers of the chunks they were joined from", () => {
    const Pl = {resolve: "Pl", mark: "PlMark"}
    let peek: MarkdownConfig = {defineNodes: ["Pl", "PlMark"], parseInline: [{name: "Pl", before: "Emphasis", parse(cx, next, pos) {
      return next == 43 && cx.char(pos + 1) == 43 ? cx.addDelimiter(Pl, pos, pos + 2, true, true) : -1
    }}, {name: "Peek", parse(cx, next, pos) {
      if (next != 33 || cx.char(pos + 1) != 33) return -1
      let i = cx.findOpeningDelimiter(Pl)
      if (i != null) cx.getDelimiterAt(i)
      return -1
    }}]}
    let line = "plain words here and *there*\n"
    let parser = forkParser.configure([eagerHl, peek]), up = upstream.parser.configure([eagerHl, peek] as any)
    // The joined chunk is sealed when the opener read is
    // closed inside it, and keeps its tokens otherwise.
    for (let peekAt of ["!!c++ d ", "!! c++ d "]) {
      let doc = "start ++a " + line.repeat(100) + "x ==b== y " + line.repeat(100) + peekAt + line.repeat(300) + "end %%\n"
      ist(difference(parser.parse(doc), up.parse(doc) as any), null)
    }
  })

  // A link joins the chunks it spans into one, which leaves open only
  // what that one leaves open.
  it("are sealed after a link that closed what the chunks it joined left open", () => {
    let line = "plain x a*b*c y words\n"
    let {chunks, sealed} = chunkCounts(forkParser.parse("start [b *a " + line.repeat(600) + " c*](u) d\n" + line.repeat(1000)))
    ist(sealed, chunks)
  })

  // Such a chunk, taken later, must not hide its closers from an opener
  // that is open before it now.
  it("are reparsed when an opener before a closer that found none is added", () => {
    for (let line of ["plain x a*b*c y words\n", "plain words bar* here\n"]) {
      let doc = line.repeat(600)
      insertAndCompare(forkParser, doc, 0, "*x ")
      insertAndCompare(forkParser, doc, doc.length >> 1, "x *y ")
    }
  })

  // Typing at one place must not leave a run of short chunks behind.
  it("stay about as long as a fresh parse makes them while keys are typed", () => {
    let doc = "plain words here and *there*\n".repeat(4000), tree = forkParser.parse(doc)
    for (let place = 0; place < 20; place++) {
      let at = doc.indexOf(" ", Math.floor(doc.length * place / 20))
      for (let key = 0; key < 40; key++) {
        let next = doc.slice(0, at) + "x" + doc.slice(at)
        tree = reparse(forkParser, tree, doc, next, at, at, "x")
        doc = next
        at++
      }
    }
    ist(difference(tree, forkParser.parse(doc)), null)
    ist(chunkCounts(tree).chunks, chunkCounts(forkParser.parse(doc)).chunks * 1.2, "<")
  })

  it("are not taken by a parser with another configuration", () => {
    let gfm = forkParser.configure(GFM)
    let doc = "start ~~strike~~ " + "plain words here and ~~there~~ *x*\n".repeat(600), tree = gfm.parse(doc)
    let at = 15000, next = doc.slice(0, at) + "q" + doc.slice(at)
    ist(difference(reparse(forkParser, tree, doc, next, at, at, "q"), forkParser.parse(next)), null)
  })

  // A lookup of an opener that a sealed chunk would hide keeps every
  // chunk's tokens. Once it is gone, chunks taken as they were are
  // sealed again, or every key would keep
  // paying for all of them.
  it("are sealed again once a lookup that kept their tokens is gone", () => {
    let parser = forkParser.configure(eagerHl)
    let doc = "x ==a== y " + "plain *words* here\n".repeat(3000) + "z %%\n", tree = parser.parse(doc)
    ist(chunkCounts(tree).sealed, 0)
    let at = doc.length - 3, gone = doc.slice(0, at) + doc.slice(at + 2)
    tree = reparse(parser, tree, doc, gone, at, at + 2, "")
    let typed = gone.slice(0, 1) + "a" + gone.slice(1)
    tree = reparse(parser, tree, gone, typed, 1, 1, "a")
    ist(difference(tree, parser.parse(typed)), null)
    let {chunks, sealed} = chunkCounts(tree)
    ist(sealed, chunks - 2, ">=")
  })

  // An extension's lookup that finds no opener depends on the paragraph's
  // start, which a line typed before it moves.
  it("are reparsed when text before a lookup that found nothing gains an opener", () => {
    const Hl = {resolve: "Hl", mark: "HlMark"}
    let lookups: [string, MarkdownConfig][] = [["linkStart", {
      defineNodes: ["Braced"],
      parseInline: [{name: "Brace", before: "LinkEnd", parse(cx, next, pos) {
        if (next != 125) return -1
        let i = cx.findOpeningDelimiter(InlineContext.linkStart)
        if (i == null) return -1
        let d = cx.getDelimiterAt(i)!
        return cx.addElement(cx.elt("Braced", d.from, pos + 1, cx.takeContent(i)))
      }}]
    }], ["resolve", {
      defineNodes: ["Hl", "HlMark", "HlEager"],
      parseInline: [
        {name: "Hl", before: "Emphasis", parse(cx, next, pos) {
          return next == 61 && cx.char(pos + 1) == 61 ? cx.addDelimiter(Hl, pos, pos + 2, true, true) : -1
        }},
        {name: "HlEager", parse(cx, next, pos) {
          if (next != 37 || cx.char(pos + 1) != 37) return -1
          let i = cx.findOpeningDelimiter(Hl)
          if (i == null) return -1
          let d = cx.getDelimiterAt(i)!
          return cx.addElement(cx.elt("HlEager", d.from, pos + 2, cx.takeContent(i)))
        }}
      ]
    }]]
    let line = "plain words here and there\n"
    for (let [name, ext] of lookups) {
      let doc = line.repeat(100) + (name == "resolve" ? "x %% y\n" : "x } y\n") + line.repeat(250)
      insertAndCompare(forkParser.configure(ext), doc, 0, name == "resolve" ? "==b\n" : "[b\n")
    }
  })

  // The last chunk ends where the paragraph does, whatever is open there.
  // Once the paragraph grows, a closer after it must still find the opener.
  it("are reparsed when the paragraph grows past an opener open in its last chunk", () => {
    const Brace = {}
    let ext: MarkdownConfig = {
      defineNodes: ["Braced"],
      parseInline: [
        {name: "BraceOpen", parse(cx, next, pos) {
          return next == 123 && cx.char(pos + 1) == 123 ? cx.addDelimiter(Brace, pos, pos + 2, true, false) : -1
        }},
        {name: "BraceClose", parse(cx, next, pos) {
          if (next != 125 || cx.char(pos + 1) != 125) return -1
          let i = cx.findOpeningDelimiter(Brace)
          if (i == null) return -1
          let d = cx.getDelimiterAt(i)!
          return cx.addElement(cx.elt("Braced", d.from, pos + 2, cx.takeContent(i)))
        }}
      ]
    }
    let doc = "x\n".repeat(4200) + "{{ a\n"
    insertAndCompare(forkParser.configure(ext), doc, doc.length - 1, " }}")
  })

  it("are reparsed when an extension that read the paragraph's start sees it move", () => {
    let atStart: MarkdownConfig = {
      defineNodes: ["Lead"],
      parseInline: [{name: "Lead", parse(cx, next, pos) {
        return next == 33 && pos == cx.offset && cx.char(pos + 1) == 33 ? cx.addElement(cx.elt("Lead", pos, pos + 2)) : -1
      }}]
    }
    insertAndCompare(forkParser.configure(atStart), "!! a b\n" + "plain words here and there\n".repeat(400), 0, "abc\n")
  })

  // A sealed chunk that settled holds no tokens an extension
  // could inspect, so taking content across it must give them back.
  it("give an extension the elements of a sealed chunk", () => {
    let ext = (lib: any): MarkdownConfig => ({
      defineNodes: ["EmBrace", "PlainBrace"],
      parseInline: [{name: "Brace", before: "LinkEnd", parse(cx, next, pos) {
        if (next != 125) return -1
        let i = cx.findOpeningDelimiter(lib.InlineContext.linkStart)
        if (i == null) return -1
        let d = cx.getDelimiterAt(i)!, content = cx.takeContent(i)
        let em = cx.parser.nodeSet.types.find(type => type.name == "Emphasis")!.id
        return cx.addElement(cx.elt(content.some(e => e.type == em) ? "EmBrace" : "PlainBrace", d.from, pos + 1, content))
      }}]
    })
    let line = "plain words here and there\n"
    let doc = "x [ " + line.repeat(250) + "an *em* here\n" + line.repeat(250) + "y } z\n" + line.repeat(300)
    let fork = forkParser.configure(ext({InlineContext})), up = upstream.parser.configure(ext(upstream) as any)
    ist(difference(fork.parse(doc), up.parse(doc) as any), null)
  })

  // Not finding an opener depends on every chunk before, including one
  // that holds no tokens until the edit.
  it("take content from an opener typed into an earlier chunk that held no tokens", () => {
    const Hl = {resolve: "Hl", mark: "HlMark"}
    let ext: MarkdownConfig = {
      defineNodes: ["Hl", "HlMark", "HlEager"],
      parseInline: [
        {name: "Hl", before: "Emphasis", parse(cx, next, pos) {
          return next == 61 && cx.char(pos + 1) == 61 ? cx.addDelimiter(Hl, pos, pos + 2, true, true) : -1
        }},
        {name: "HlEager", parse(cx, next, pos) {
          if (next != 37 || cx.char(pos + 1) != 37) return -1
          let i = cx.findOpeningDelimiter(Hl)
          if (i == null) return -1
          let d = cx.getDelimiterAt(i)!, content = cx.takeContent(i)
          return cx.addElement(cx.elt("HlEager", d.from, pos + 2, content))
        }}
      ]
    }
    let fork = forkParser.configure(ext)
    let doc = "plain words here\n".repeat(200) + "d %% " + lines(400)
    insertAndCompare(fork, doc, 100, "==")
  })

  // A URL inside an open link ends before an unmatched bracket.
  it("keep link starts open for the URLs in later chunks", () => {
    let gfm = forkParser.configure(GFM), up = upstream.parser.configure(upstream.GFM)
    for (let start of ["A stray [here ", "x *a [b c* d ", "an ![image "]) {
      let doc = start + "\n" + lines(250) + "see www.a.co/[x more\n"
      ist(difference(gfm.parse(doc), up.parse(doc) as any), null)
    }
  })

  it("join when a `]` is typed after a link start chunks before it", () => {
    let gfm = forkParser.configure(GFM)
    let doc = "A stray [here\n" + lines(250) + "and more\n", at = doc.length - 1
    insertAndCompare(gfm, doc, at, "](u)")
    let closed = doc.slice(0, at) + "](u)" + doc.slice(at)
    ist(difference(reparse(gfm, gfm.parse(closed), closed, doc, at, at + 4, ""), gfm.parse(doc)), null)
    ist(gfm.parse(closed).resolveInner(10, 1).name, "Link")
  })

  // A closing bracket reads the top of the stack of open link starts, so
  // the same starts in another order act differently.
  it("are reparsed when the link starts before them come in another order", () => {
    let rest = "\n" + lines(250) + "z] end\n" + lines(250)
    let doc = "![a [x [b](c)" + rest, next = "[x [b](c) ![a" + rest
    ist(difference(reparse(forkParser, forkParser.parse(doc), doc, next, 0, 13, "[x [b](c) ![a"), forkParser.parse(next)), null)
  })

  // Each chunk keeps its own tokens, so what a paragraph keeps grows with
  // its length, however many link starts stay open.
  // Emphasis that crosses a chunk's end leaves an opener open below the
  // next chunk, which matching takes from the memo of the one before.
  it("are sealed when the emphasis they hold crosses their end", () => {
    let {chunks, sealed} = chunkCounts(forkParser.parse("*ipsum lorem dolor\nsit amet ipsum*\n".repeat(6000)))
    ist(chunks, 10, ">")
    ist(sealed, chunks)
  })

  it("split a paragraph written on one line", () => {
    ist(chunkCounts(forkParser.parse("plain words that close nothing ".repeat(8000))).chunks, 10, ">")
  })

  it("keep each token once", () => {
    let kept = (doc: string) => {
      let chunks = chunksOf(forkParser.parse(doc))
      return {chunks: chunks.length, tokens: chunks.reduce((sum, chunk) => sum + chunk.tokens.length, 0)}
    }
    let open = kept("a [b c\n".repeat(20_000))
    ist(open.chunks, 10, ">")
    ist(open.tokens, 20_000)
  })

  // Without the brackets, `[` would end the last line of a chunk and `]`
  // start the next. Whether `]` drops the start as empty depends on
  // where the start is.
  it("are reparsed when a `]` drops a link start in an earlier chunk that moved", () => {
    let base = "start\n" + "a *b plain words that close nothing\n".repeat(600)
    let boundary = forkParser.parse(base).topNode.firstChild!.tree!.positions[1], open = boundary - 2
    let set = (s: string, i: number, c: string) => s.slice(0, i) + c + s.slice(i + 1)
    let doc = set(set(base, open, "["), boundary, "]"), tree = forkParser.parse(doc)
    let typed = doc.slice(0, open + 1) + "x" + doc.slice(open + 1)
    ist(difference(reparse(forkParser, tree, doc, typed, open + 1, open + 1, "x"), forkParser.parse(typed)), null)
    let at = open - 22, moved = set(set(doc, at, "["), open, "g")
    ist(difference(reparse(forkParser, tree, doc, moved, at, open + 1, moved.slice(at, open + 1)), forkParser.parse(moved)), null)
  })

  // Links invalidate the link starts before them but not image starts,
  // so the 21st closing bracket here reaches the image start below 20
  // invalid link starts. Its destination makes the image, whose text
  // is too long and bracketed to be a label.
  it("match 1.8.3 when closing brackets reach past 20 open link starts", () => {
    let doc = "![a\n" + "[x [y](z) w\n".repeat(20) + lines(500) + "see " + "] ".repeat(20) + "](u) end\n" + lines(300)
    ist(difference(forkParser.parse(doc), upstream.parser.parse(doc) as any), null)
    ist(forkParser.parse(doc).resolveInner(1, 1).parent!.name, "Image")
    insertAndCompare(forkParser, doc, doc.length - 2000, "]")
  })

  // After an edit moves the link starts below a run of reused chunks,
  // closing brackets must still reach the image start under them.
  it("close the image start under 16 link starts after reused chunks move", () => {
    let fill = "plain words that close nothing here\n"
    let doc = "start ![x\n" + "a [s\n".repeat(16) + "[a](b)\n" + fill.repeat(84) + "b [t\n" + "[c](d)\n" +
      fill.repeat(84) + "end\n" + fill.repeat(2800)
    let at = doc.indexOf("plain") + 5, moved = doc.slice(0, at) + "x" + doc.slice(at)
    let tree = reparse(forkParser, forkParser.parse(doc), doc, moved, at, at, "x")
    let end = moved.indexOf("end\n"), closes = "] ".repeat(17) + "](u) "
    let closed = moved.slice(0, end) + closes + moved.slice(end)
    ist(difference(reparse(forkParser, tree, moved, closed, end, end, closes), forkParser.parse(closed)), null)
    ist(forkParser.parse(closed).resolveInner(7, 1).parent!.name, "Image")
  })

  it("keep a link start that a later link made invalid invalid after reused chunks move", () => {
    let fill = "plain words that close nothing here\n"
    let doc = "start [L\n" + fill.repeat(100) + "[a](b)\n" + fill.repeat(3000)
    let moved = doc.slice(0, 100) + "x" + doc.slice(100)
    let movedTree = reparse(counting, counting.parse(doc), doc, moved, 100, 100, "x")
    let at = moved.length >> 1, closed = moved.slice(0, at) + "]" + moved.slice(at)
    let cost = (tree: Tree) => {
      inlineSteps = 0
      let result = reparse(counting, tree, moved, closed, at, at, "]"), steps = inlineSteps
      ist(difference(result, counting.parse(closed)), null)
      return steps
    }
    ist(cost(movedTree), cost(counting.parse(moved)) * 1.5, "<")
  })

  it("depend on the end when an inline parser reads cx.end", () => {
    // Written as 1.8.3's Emoji extension is.
    let emoji: MarkdownConfig = {
      defineNodes: ["Emoji"],
      parseInline: [{name: "Emoji", parse(cx, next, pos) {
        let match = next == 58 ? /^[a-zA-Z_0-9]+:/.exec(cx.slice(pos + 1, cx.end)) : null
        return match ? cx.addElement(cx.elt("Emoji", pos, pos + 1 + match[0].length)) : -1
      }}]
    }
    let doc = lines(250) + "end :smile\n"
    insertAndCompare(forkParser.configure([emoji]), doc, doc.length - 1, ":")
  })

  it("depend on all the text after them when an inline parser reads cx.text", () => {
    // `$` pairs with the next `$` anywhere in the paragraph.
    let math: MarkdownConfig = {
      defineNodes: ["Math"],
      parseInline: [{name: "Math", parse(cx, next, pos) {
        let close = next == 36 ? cx.text.indexOf("$", pos + 1 - cx.offset) : -1
        return close < 0 ? -1 : cx.addElement(cx.elt("Math", pos, close + cx.offset + 1))
      }}]
    }
    let doc = "start $ " + lines(250) + "end\n"
    insertAndCompare(forkParser.configure([math]), doc, doc.length - 4, "$")
  })
})

// Positions the inline parsers are run at.
let inlineSteps = 0
const counting = forkParser.configure({parseInline: [{name: "Count", parse() { inlineSteps++; return -1 }}]})
const countingGFM = counting.configure(GFM)

// A document that counts the lines the block parser reads from it.
class LineCountingInput implements Input {
  lines = 0
  lineChunks = false
  constructor(readonly text: string) {}
  get length() { return this.text.length }
  chunk(pos: number) {
    this.lines++
    let end = this.text.indexOf("\n", pos)
    return this.text.slice(pos, end < 0 ? this.text.length : end + 1)
  }
  read(from: number, to: number) { return this.text.slice(from, to) }
}

// The inline steps and line reads inserting `insert` at `at` (a
// fraction of the document) costs in a paragraph of `size` characters.
function workForEdit(size: number, at: number, insert = "x", prefix = "",
                     body = (size: number) => paragraph(size, closedPieces), parser = counting) {
  seed = 7
  let doc = prefix + body(size), tree = parser.parse(doc)
  let pos = at ? doc.indexOf(" ", Math.floor(doc.length * at)) : 0
  let input = new LineCountingInput(doc.slice(0, pos) + insert + doc.slice(pos))
  inlineSteps = 0
  let result = reparse(parser, tree, doc, input, pos, pos, insert), work = {steps: inlineSteps, lines: input.lines}
  ist(difference(result, parser.parse(input.text)), null)
  return work
}

describe("A key in a long paragraph", () => {
  // A key reparses the chunk it lands in, which runs from a line start
  // to the first line start at least 2048 characters on. These cases
  // measure at most 2071 steps.
  const oneChunk = 4500

  for (let [where, at] of [["on the first line", 0], ["near the start", 0.01], ["in the middle", 0.5],
                           ["near the end", 0.99]] as const)
    it(`reparses about the same text in 100 KB and 1 MB ${where}`, () => {
      let small = workForEdit(100_000, at), large = workForEdit(1_000_000, at)
      ist(small.steps, oneChunk, "<")
      ist(large.steps, small.steps * 2, "<")
      ist(small.lines, 100, "<")
      ist(large.lines, small.lines * 2, "<")
    })

  it("parses the text once when a closer joins chunks far from its opener", () => {
    let filler = "plain words that close nothing here\n".repeat(1000)
    let at = filler.length - 3 * 2048, doc = filler.slice(0, at) + "*opens " + filler.slice(at)
    let steps = (text: string) => { inlineSteps = 0; counting.parse(text); return inlineSteps }
    let unmatched = steps(doc), joined = steps(doc.slice(0, -1) + " closes*\n")
    ist(counting.parse(doc.slice(0, -1) + " closes*\n").resolveInner(at + 1, 1).name, "Emphasis")
    ist(joined, unmatched + 10, "<")
  })

  for (let prefix of ["Compute 2*3 first.\n", "A stray *star here.\n", "a**b\n", "Under _score and ~~strike\n",
                      "A stray [bracket here.\n", "An image ![alt here.\n", "x [a [b](c) here\n"])
    it(`reparses about the same text in 100 KB and 1 MB after ${JSON.stringify(prefix)}`, () => {
      let small = workForEdit(100_000, 0.5, "x", prefix), large = workForEdit(1_000_000, 0.5, "x", prefix)
      ist(small.steps, oneChunk, "<")
      ist(large.steps, small.steps * 2, "<")
    })

  // The third line is a delimiter row that makes no table, so no table
  // starts in the paragraph after it. The table parser's state changes
  // there, after the second line settled it once.
  it("reads about the same lines in 100 KB and 1 MB after a delimiter row that blocks tables", () => {
    let small = workForEdit(100_000, 0.5, "x", "x\nw\n-|-\n", undefined, countingGFM)
    let large = workForEdit(1_000_000, 0.5, "x", "x\nw\n-|-\n", undefined, countingGFM)
    ist(small.lines, 100, "<")
    ist(large.lines, small.lines * 2, "<")
  }).timeout(20_000)

  for (let [name, unit, prefix] of [
    ["more than 16 open link starts", "plain words that close nothing here\n", "a [b c\n".repeat(17)],
    ["stray brackets with links after them", "x [a\n" + "plain words that close nothing here\n".repeat(40) + "[c](d)\n", ""],
    ["emphasis spanning 30 lines", "x *a\n" + "plain words that close nothing here\n".repeat(30) + "b* y\n", ""]
  ]) it(`reparses about the same text in 100 KB and 1 MB with ${name}`, () => {
    let body = (size: number) => unit.repeat(Math.ceil(size / unit.length))
    let small = workForEdit(100_000, 0.5, "x", prefix, body), large = workForEdit(1_000_000, 0.5, "x", prefix, body)
    ist(small.steps, oneChunk, "<")
    ist(large.steps, small.steps * 2, "<")
  }).timeout(20_000)

  it("reparses about the link around a key in 100 KB and 1 MB with a stray opener and brackets spanning 5 KB", () => {
    let filler = "plain words that close nothing here\n"
    let unit = "x [a\n" + filler.repeat(140) + "b] y\n" + filler.repeat(310)
    let body = (size: number) => unit.repeat(Math.ceil(size / unit.length))
    let small = workForEdit(100_000, 0.5, "x", "A stray *star here.\n", body)
    let large = workForEdit(1_000_000, 0.5, "x", "A stray *star here.\n", body)
    ist(small.steps, 5000 + oneChunk, "<")
    ist(large.steps, 5000 + oneChunk, "<")
  }).timeout(20_000)

  it("reparses about one chunk when a key closes two nested openers 20 KB back", () => {
    let filler = (n: number) => "plain words that close nothing here\n".repeat(Math.ceil(n / 36))
    let doc = filler(500_000) + "x *a " + filler(10_000) + "y **b " + filler(10_000) + "z " + filler(500_000)
    let at = doc.lastIndexOf("z ") + 2, insert = "c** d*", next = doc.slice(0, at) + insert + doc.slice(at)
    let tree = counting.parse(doc)
    inlineSteps = 0
    let result = reparse(counting, tree, doc, next, at, at, insert), steps = inlineSteps
    ist(difference(result, counting.parse(next)), null)
    ist(steps, oneChunk, "<")
  }).timeout(20_000)

  it("reparses about one chunk when a key closes two nested openers 70 KB apart", () => {
    let filler = (n: number) => "plain words that close nothing here\n".repeat(Math.ceil(n / 36))
    let doc = filler(840_000) + "x *a " + filler(70_000) + "y **b " + filler(70_000) + "z " + filler(10_000)
    let at = doc.lastIndexOf("z ") + 2, insert = "c** d*", next = doc.slice(0, at) + insert + doc.slice(at)
    let tree = counting.parse(doc)
    inlineSteps = 0
    let result = reparse(counting, tree, doc, next, at, at, insert), steps = inlineSteps
    ist(difference(result, counting.parse(next)), null)
    ist(steps, oneChunk, "<")
  }).timeout(20_000)

  it("reparses about one chunk of 1 MB of sparse unpaired emphasis delimiters for a key near its end", () => {
    let opens = [" *a", " _a", " **a", " __a"], closes = ["b* ", "b_ ", "b** ", "b__ "]
    let body = (size: number) => {
      let text = ""
      while (text.length < size) {
        let line = "plain words that close nothing here"
        if (random(300) == 0) line += opens[random(4)]
        if (random(300) == 0) line = closes[random(4)] + line
        text += line + "\n"
      }
      return text
    }
    ist(workForEdit(1_000_000, 0.9, "x", "", body).steps, oneChunk, "<")
  }).timeout(20_000)

  // Links spanning 5 KB, then nested openers joining 12 KB at the end.
  const filler = "plain words that close nothing here\n"
  const fill = (n: number) => filler.repeat(Math.ceil(n / filler.length))
  const nested = "p *a\n" + fill(3000) + "q _b\n" + fill(3000) + "r **c\n" + fill(3000) + "s __d\n" + fill(3000) +
    "d__ c** b_ a* t\n"
  const linksThenNesting = (size: number) => {
    let head = "", bracket = "x [a\n" + fill(5000) + "b] y\n"
    while (head.length < size * 0.85) head += bracket
    let tail = ""
    while (head.length + tail.length < size) tail += nested
    return head + tail
  }

  for (let at of [0.1, 0.5])
    it(`reparses about the link around a key at ${at} among links and nested openers`, () => {
      ist(workForEdit(200_000, at, "x", "", linksThenNesting).steps, 5000 + oneChunk, "<")
    }).timeout(20_000)

  it("parses links and nested openers in one pass", () => {
    let doc = linksThenNesting(200_000)
    inlineSteps = 0
    counting.parse(doc)
    ist(inlineSteps, doc.length, "<=")
  }).timeout(20_000)

  it("reparses no more than a fresh parse after a paste and a replace-all", () => {
    let unit = "x [a\n" + fill(2500) + "[c](d)\n" + fill(2500) + "e]\n" + fill(2500)
    let doc = "start\n" + unit.repeat(48), paste = nested.repeat(12)
    let changes = [{fromA: 6, toA: 6, fromB: 6, toB: 6 + paste.length}]
    let next = doc.slice(0, 6) + paste, posA = 6, shift = paste.length
    for (let at = doc.indexOf("[c](d)\n"); at > -1; at = doc.indexOf("[c](d)\n", at + 1)) {
      next += doc.slice(posA, at)
      changes.push({fromA: at, toA: at + 7, fromB: at + shift, toB: at + shift})
      shift -= 7
      posA = at + 7
    }
    next += doc.slice(posA)
    let tree = counting.parse(doc)
    inlineSteps = 0
    let result = counting.parse(next, TreeFragment.applyChanges(TreeFragment.addTree(tree), changes))
    let steps = inlineSteps
    inlineSteps = 0
    let fresh = counting.parse(next)
    ist(difference(result, fresh), null)
    ist(steps / inlineSteps, 1.5, "<")
  }).timeout(30_000)

  it("reparses no more than a fresh parse when an edit closes a link start after a paste of unpaired delimiters", () => {
    // Fails rather than hangs if the parse never ends.
    let cap = 0
    const capped = forkParser.configure({parseInline: [{name: "Count", parse() {
      if (++inlineSteps > cap) throw new Error("No end after " + cap + " steps")
      return -1
    }}]})
    seed = 7
    let opens = [" *a", " _a", " **a", " __a"], closes = ["b* ", "b_ ", "b** ", "b__ "], dense = ""
    while (dense.length < 400_000) {
      let line = "plain words that close nothing here"
      if (random(20) == 0) line += opens[random(4)]
      if (random(20) == 0) line = closes[random(4)] + line
      dense += line + "\n"
    }
    let paste = dense + "q a* a_ a** a__ q\n".repeat(8)
    let doc = "start\n" + fill(300_000) + "x [a\n" + fill(100_000) + "zz\n" + fill(100_000), zz = doc.indexOf("zz\n")
    let next = doc.slice(0, 6) + paste + doc.slice(6, zz) + "e]" + doc.slice(zz + 2)
    let changes = [{fromA: 6, toA: 6, fromB: 6, toB: 6 + paste.length},
                   {fromA: zz, toA: zz + 2, fromB: zz + paste.length, toB: zz + paste.length + 2}]
    cap = next.length * 10
    let tree = capped.parse(doc)
    inlineSteps = 0
    let result = capped.parse(next, TreeFragment.applyChanges(TreeFragment.addTree(tree), changes)), steps = inlineSteps
    inlineSteps = 0
    let fresh = capped.parse(next)
    ist(difference(result, fresh), null)
    ist(steps, inlineSteps, "<")
  }).timeout(30_000)

  it("reparses about one chunk of 1 MB of sparse unpaired emphasis delimiters for a key near its start", () => {
    let opens = [" *a", " _a", " **a", " __a"], closes = ["b* ", "b_ ", "b** ", "b__ "]
    let body = (size: number) => {
      let text = ""
      while (text.length < size) {
        let line = "plain words that close nothing here"
        if (random(300) == 0) line += opens[random(4)]
        if (random(300) == 0) line = closes[random(4)] + line
        text += line + "\n"
      }
      return text
    }
    ist(workForEdit(1_000_000, 0.1, "x", "", body).steps, oneChunk, "<")
  }).timeout(20_000)

  const freshSteps = (doc: string) => { inlineSteps = 0; counting.parse(doc); return inlineSteps }
  // Image starts nested this deep join most of the text after them.
  const nestedImages = (depth: number) => {
    let s = ""
    for (let i = 0; i < depth; i++) s += "s ![a\n" + fill(2100)
    return s + "] ".repeat(depth) + "t\n"
  }


  // A key costs about what it costs on a fresh tree of the same text.
  const keyCost = (tree: Tree, doc: string, at: number) => {
    let typed = doc.slice(0, at) + "x" + doc.slice(at)
    inlineSteps = 0
    let result = reparse(counting, tree, doc, typed, at, at, "x"), steps = inlineSteps
    ist(difference(result, counting.parse(typed)), null)
    return {steps, tree: result, doc: typed}
  }

  it("reuses chunks once deeply nested image starts are deleted", () => {
    let cause = nestedImages(30), doc = "start\n" + cause + "A stray *star here.\n" + fill(200_000)
    let next = doc.slice(0, 6) + doc.slice(6 + cause.length)
    let tree = reparse(counting, counting.parse(doc), doc, next, 6, 6 + cause.length, "")
    // The first key reparses the chunk the deletion kept as it was.
    let first = keyCost(tree, next, next.indexOf(" ", next.length >> 2))
    let at = first.doc.indexOf(" ", first.doc.length >> 1)
    let onFresh = keyCost(counting.parse(first.doc), first.doc, at).steps
    ist(keyCost(first.tree, first.doc, at).steps, onFresh * 2, "<")
  }).timeout(20_000)

  it("reuses chunks once a paste of unpaired delimiters is undone", () => {
    seed = 7
    let opens = [" *a", " _a", " **a", " __a"], closes = ["b* ", "b_ ", "b** ", "b__ "], dense = ""
    while (dense.length < 100_000) {
      let line = "plain words that close nothing here"
      if (random(20) == 0) line += opens[random(4)]
      if (random(20) == 0) line = closes[random(4)] + line
      dense += line + "\n"
    }
    let doc = "start\n" + fill(200_000) + "A stray *star here.\n" + fill(200_000)
    let at = doc.indexOf("\n", doc.length >> 2) + 1, pasted = doc.slice(0, at) + dense + doc.slice(at)
    let tree = reparse(counting, counting.parse(doc), doc, pasted, at, at, dense)
    tree = counting.parse(doc, TreeFragment.applyChanges(TreeFragment.addTree(tree),
                                                         [{fromA: at, toA: at + dense.length, fromB: at, toB: at}]))
    let first = keyCost(tree, doc, doc.indexOf(" ", Math.floor(doc.length * 0.6)))
    let key = first.doc.indexOf(" ", Math.floor(first.doc.length * 0.8))
    let onFresh = keyCost(counting.parse(first.doc), first.doc, key).steps
    ist(keyCost(first.tree, first.doc, key).steps, onFresh * 2, "<")
  }).timeout(30_000)

  it("reuses chunks in a paragraph split off one with deeply nested image starts", () => {
    let head = "start\n" + nestedImages(45) + fill(20_000)
    let doc = head + fill(100_000) + "A stray *star here.\n" + fill(200_000)
    let next = doc.slice(0, head.length) + "\n" + doc.slice(head.length)
    let tree = reparse(counting, counting.parse(doc), doc, next, head.length, head.length, "\n")
    let first = keyCost(tree, next, next.indexOf(" ", Math.floor(next.length * 0.8)))
    let key = first.doc.indexOf(" ", Math.floor(first.doc.length * 0.9))
    let onFresh = keyCost(counting.parse(first.doc), first.doc, key).steps
    ist(keyCost(first.tree, first.doc, key).steps, onFresh * 2, "<")
  }).timeout(30_000)

  it("reparses no more than a fresh parse after a deletion near a chunk start among many openers", () => {
    const P = "plain words that close nothing here"
    const shape: (string | [string, number])[] = ["x  **a", "x [a", ["s ![a", 2], P, " __a", "x  **a", "b** x", " _a",
      "b] y", "b_ x", [P, 2], "x [a", [P, 15], "]  *a", [P, 6], "x [a", P, "x [a", [P, 2], "s ![a", [P, 6], "b] y", [P, 3],
      "x [a", [P, 2], "b] y", P, "b] y", [P, 2], "x [a", P, "s ![a", P, "b] y", [P, 5], "b] y", [P, 3], "] b_ x", "x [a",
      [P, 4], "]  __a", "s ![a", [P, 7], "s ![a", [P, 4], "b] y", "] b_ x", [P, 2], "]  __a", [P, 8], "b** x", [P, 2],
      "b] y", "b** x", [P, 149]]
    let doc = shape.map(l => typeof l == "string" ? l + "\n" : (l[0] + "\n").repeat(l[1])).join("")
    let from = doc.indexOf(" close nothing here"), to = from + 48, next = doc.slice(0, from) + doc.slice(to)
    let tree = counting.parse(doc)
    inlineSteps = 0
    let result = reparse(counting, tree, doc, next, from, to, ""), steps = inlineSteps
    ist(difference(result, counting.parse(next)), null)
    ist(steps, freshSteps(next), "<=")
  })

  it("reparses about one chunk when unpaired emphasis delimiters are spread through it", () => {
    let opens = [" *a", " _a", " **a", " __a"], closes = ["b* ", "b_ ", "b** ", "b__ "]
    let body = (size: number) => {
      let text = ""
      while (text.length < size) {
        let line = "plain words that close nothing here"
        if (random(20) == 0) line += opens[random(4)]
        if (random(20) == 0) line = closes[random(4)] + line
        text += line + "\n"
      }
      return text
    }
    for (let at of [0.3, 0.5, 0.7]) ist(workForEdit(100_000, at, "x", "", body).steps, oneChunk, "<")
  })

  it("reparses about the same text in 100 KB and 1 MB when unclosed openers come more often than a chunk's length", () => {
    let filler = "plain words that close nothing here\n".repeat(42)
    let body = (size: number) => (filler + "a *b\n").repeat(Math.ceil(size / (filler.length + 5)))
    let small = workForEdit(100_000, 0.5, "x", "", body), large = workForEdit(1_000_000, 0.5, "x", "", body)
    ist(small.steps, oneChunk, "<")
    ist(large.steps, small.steps * 2, "<")
  })

  it("reparses about what a fresh tree does when a closer reaches an opener whose chunk moved", () => {
    let filler = (n: number) => "plain words that close nothing here\n".repeat(Math.ceil(n / 36))
    let doc = "start " + filler(500_000) + "x *open " + filler(100_000) + "y *again " + filler(400_000)
    let closing = (tree: Tree, text: string) => {
      let at = text.indexOf("y *again"), next = text.slice(0, at) + "close*\n" + text.slice(at)
      inlineSteps = 0
      let result = reparse(counting, tree, text, next, at, at, "close*\n"), steps = inlineSteps
      ist(difference(result, counting.parse(next)), null)
      return steps
    }
    let moved = doc.slice(0, 100_000) + doc.slice(140_000)
    let movedTree = reparse(counting, counting.parse(doc), doc, moved, 100_000, 140_000, "")
    ist(closing(movedTree, moved), closing(counting.parse(moved), moved) * 1.5, "<")
  }).timeout(20000)

  it("reparses about what a fresh tree does when a closer reaches an opener past pasted text", () => {
    let filler = (n: number) => "plain words that close nothing here\n".repeat(Math.ceil(n / 36))
    let doc = "start " + filler(100_000) + "x *open " + filler(500_000)
    let pasted = doc.slice(0, 200_000) + filler(40_000) + doc.slice(200_000)
    let pastedTree = reparse(counting, counting.parse(doc), doc, pasted, 200_000, 200_000, filler(40_000))
    let closing = (tree: Tree) => {
      let at = pasted.length - 50_000, next = pasted.slice(0, at) + "close*\n" + pasted.slice(at)
      inlineSteps = 0
      let result = reparse(counting, tree, pasted, next, at, at, "close*\n"), steps = inlineSteps
      ist(difference(result, counting.parse(next)), null)
      return steps
    }
    let fresh = counting.parse(pasted)
    ist(closing(pastedTree), closing(fresh) * 1.5, "<")
  }).timeout(20000)

  it("reparses about the same text in 100 KB and 1 MB after lines pasted at the start", () => {
    let paste = "pasted words\n".repeat(3)
    let small = workForEdit(100_000, 0, paste), large = workForEdit(1_000_000, 0, paste)
    ist(small.lines, 100, "<")
    ist(large.lines, small.lines * 2, "<")
  })
})
