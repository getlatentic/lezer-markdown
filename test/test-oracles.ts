import {Tree, TreeFragment, ChangedRange} from "@lezer/common"
import {parser, GFM, TaskList, Strikethrough, Autolink, BlockContext, Line, LeafBlock, LeafBlockParser} from "../dist/index.js"
import * as upstream from "upstream-markdown"
import {configs, OracleConfig, delimiterExtensions, readerExtensions} from "./oracle-configs.js"
import {Random, seeds, timeout} from "./oracle-random.js"
import {blockDocument, longParagraph, paragraphDocument, extensionInline, edit, applyEdit, Edit} from "./oracle-documents.js"
import {commonmarkShape, lezerShape, shapeDifference, differenceKind} from "./oracle-commonmark.js"
import {commonmarkDifference, invalidReferences, takenBackticks, withoutFixedBugs,
        emptyItemsRunOn, unexplainedDifference} from "./oracle-upstream.js"
import {minimize} from "./oracle-minimize.js"
import {plantedCopy} from "./planted-copy.js"
import {difference, unchunkedDifference, reusedSubtrees, mostChunks, chunkEdges} from "./trees.js"

// Differential checks against four oracles: commonmark.js, the
// CommonMark reference implementation; upstream @lezer/markdown, which
// the fork must match wherever it doesn't fix an upstream bug; the
// parse of a long paragraph's text in one piece, which its parse in
// chunks must match; and a fresh parse, which every incremental parse
// must match. Each case comes from a seed, which a failure reports
// with the configuration and the document, shrunk where the failure
// survives shrinking. Set `ORACLE_CASE` to a reported seed to check
// that case alone, `ORACLE_SEED` to check other cases, and
// `ORACLE_SCALE` to check more.

// The seed regenerates the whole case, so a message shows only the
// start of a long document or detail.
const shownLength = 600
const cap = (text: string) =>
  text.length <= shownLength ? text : `${text.slice(0, shownLength)}… (${text.length} characters)`

function failure(what: string, seed: number, config: string, doc: string, detail: string, small?: string,
                 smallDetail?: string, docLabel = "document") {
  let shrunk = small == null || small == doc ? "" : `\n  shrunk to ${cap(JSON.stringify(small))}` +
    (smallDetail && smallDetail != detail ? `\n  where ${cap(smallDetail)}` : "")
  return new Error(`${what} (${config}, rerun with ORACLE_CASE=${seed})\n  ${cap(detail)}\n` +
                   `  ${docLabel} ${cap(JSON.stringify(doc))}${shrunk}`)
}

// The inline text of a configuration's block documents.
const piecesFor = (config: OracleConfig) => config == configs[0] ? undefined : extensionInline

const longLength = (r: Random) => 3000 + r.int(9000)

describe("CommonMark oracle", () => {
  let check = (seed: number, doc: string) => {
    let detail = commonmarkDifference(doc)
    if (!detail) return
    let kind = differenceKind(detail)
    let small = minimize(doc, d => {
      let found = commonmarkDifference(d)
      return !!found && differenceKind(found) == kind
    })
    throw failure("Differs from commonmark.js", seed, "base", doc, detail, small, commonmarkDifference(small)!)
  }

  it("parses block documents as commonmark.js does", () => {
    for (let seed of seeds(100003, 3000)) check(seed, blockDocument(new Random(seed)))
  }).timeout(timeout(60_000))

  it("parses long paragraphs as commonmark.js does", () => {
    for (let seed of seeds(100019, 30)) {
      let r = new Random(seed)
      check(seed, longParagraph(r, extensionInline, longLength(r)))
    }
  }).timeout(timeout(60_000))

  it("ends a definition at spaces or tabs before the line end, as the specification does", () => {
    for (let doc of ["[x]: /u\t\nb", "[x]: /u 't'\t\nb", "[x]:*\t\n    -"]) {
      let found = commonmarkDifference(doc)
      if (found) throw new Error(`${JSON.stringify(doc)}: ${found}`)
    }
  })

  it("tells apart documents that differ only in a block's kind or a link's target", () => {
    let pairs = [
      ["# a", "## a"], ["- a", "* a"], ["1. a", "2. a"], ["1. a", "1) a"], ["```js\nx\n```", "```py\nx\n```"],
      ["```\nx\n```", "    x"], ["```\nx\n```", "```\ny\n```"], ["<div>a</div>", "<div>b</div>"],
      ["[a](/u)", "[a](/v)"], ["[a](/u \"t\")", "[a](/u)"], ["<http://a.b>", "<http://a.c>"],
      ["[x]: /u\n", "[x]: /v\n"], ["[x]: /u 't'\n", "[x]: /u\n"]
    ]
    for (let [a, b] of pairs) {
      if (shapeDifference(lezerShape(parser.parse(a), a), commonmarkShape(a)))
        throw new Error(`${JSON.stringify(a)} differs from itself`)
      if (!shapeDifference(lezerShape(parser.parse(a), a), commonmarkShape(b)))
        throw new Error(`${JSON.stringify(a)} and ${JSON.stringify(b)} have the same records`)
    }
  })
})

// A fork that parses every `#` line as a second-level heading, which
// the upstream oracle must report even beside a difference it excuses.
const misreadsHeadings: OracleConfig = {
  name: "misread headings",
  fork: parser.configure({parseBlock: [{name: "Misread", before: "ATXHeading", parse(cx, line) {
    if (line.next != 35 /* '#' */) return false
    cx.addElement(cx.elt("ATXHeading2", cx.lineStart, cx.lineStart + line.text.length))
    cx.nextLine()
    return true
  }}]}),
  upstream: upstream.parser
}

// A fork that ends a table before a row starting with `c`, and reads
// no delimiter row starting with `:`.
const misreadsTables: OracleConfig = {
  name: "misread tables",
  fork: parser.configure([GFM, {parseBlock: [{name: "Misread", endLeaf: (_, line) => /^[c:]/.test(line.text.slice(line.pos))}]}]),
  upstream: upstream.parser.configure(upstream.GFM)
}

// A fork that ends a table before a row starting with `|`.
const misreadsTableRows: OracleConfig = {
  name: "misread table rows",
  fork: parser.configure([GFM, {parseBlock: [{name: "Misread", endLeaf: (_, line) => line.next == 124 /* '|' */}]}]),
  upstream: upstream.parser.configure(upstream.GFM)
}

// A fork that reads a table from any header and delimiter row, whatever
// their cell counts.
class CellBlindTable implements LeafBlockParser {
  row = -1
  lines = 0
  nextLine(cx: BlockContext, line: Line, leaf: LeafBlock) {
    if (this.row > -1) return this.finish(cx, leaf)
    if (++this.lines == 1 && /^-[-|]*$/.test(line.text)) this.row = cx.lineStart + line.pos
    return false
  }
  finish(cx: BlockContext, leaf: LeafBlock) {
    if (this.row < 0) return false
    let end = leaf.start + leaf.content.length
    cx.addLeafElement(leaf, cx.elt("Table", leaf.start, end, [
      cx.elt("TableHeader", leaf.start, this.row - 1), cx.elt("TableDelimiter", this.row, end)]))
    return true
  }
}

const misreadsTableCells: OracleConfig = {
  name: "misread table cells",
  fork: parser.configure([GFM, {parseBlock: [{
    name: "Misread", before: "Table",
    leaf: () => new CellBlindTable,
    endLeaf: (cx, line) => line.text.includes("|") && /^-[-|]*$/.test(cx.peekLine())
  }]}]),
  upstream: upstream.parser.configure(upstream.GFM)
}

// A fork that keeps link reference definitions as paragraph text when a
// heading underline followed by a table header comes after them.
const misreadsHeldDefinitions: OracleConfig = {
  name: "misread held definitions",
  fork: parser.configure([GFM, {parseBlock: [{name: "Misread", before: "LinkReference", leaf: () => ({
    nextLine(cx: BlockContext, line: Line, leaf: LeafBlock) {
      if (line.text == "===" && cx.peekLine().includes("|")) leaf.parsers = [this]
      return false
    },
    finish() { return false }
  })}]}]),
  upstream: upstream.parser.configure(upstream.GFM)
}

// A fork that keeps the first of two link reference definitions before a
// table header and turns only the second into paragraph text.
const misreadsDefinitionRun: OracleConfig = {
  name: "misread definition run",
  fork: parser.configure([GFM, {parseBlock: [{
    name: "Misread", before: "Table",
    endLeaf: (cx, line) => line.text.startsWith("[") && cx.peekLine().includes("|")
  }]}]),
  upstream: upstream.parser.configure(upstream.GFM)
}

// A fork whose tables take every line up to a blank one as a row.
class GreedyTable implements LeafBlockParser {
  rows: number[] = []
  delimiter = -1
  nextLine(cx: BlockContext, line: Line, leaf: LeafBlock) {
    if (this.delimiter > -1) this.rows.push(cx.lineStart)
    else if (/^\|?-[-|]*$/.test(line.text)) { this.delimiter = cx.lineStart; leaf.parsers = [this] }
    return false
  }
  finish(cx: BlockContext, leaf: LeafBlock) {
    if (this.delimiter < 0) return false
    let end = leaf.start + leaf.content.length, starts = [this.delimiter, ...this.rows, end + 1]
    let rows = this.rows.map((from, i) => cx.elt("TableRow", from, starts[i + 2] - 1))
    cx.addLeafElement(leaf, cx.elt("Table", leaf.start, end, [
      cx.elt("TableHeader", leaf.start, this.delimiter - 1), cx.elt("TableDelimiter", this.delimiter, starts[1] - 1), ...rows]))
    return true
  }
}

const misreadsTableBody: OracleConfig = {
  name: "misread table body",
  fork: parser.configure([GFM, {parseBlock: [{name: "Misread", before: "Table", leaf: () => new GreedyTable}]}]),
  upstream: upstream.parser.configure(upstream.GFM)
}

// A fork whose tables end at a row of one cell with a leading pipe.
const misreadsShortRows: OracleConfig = {
  name: "misread short rows",
  fork: parser.configure([GFM, {parseBlock: [{
    name: "Misread",
    endLeaf: (_, line, leaf) => /^[^\n]*\n[ \t]*\|?[ \t]*[-:]/.test(leaf.content) && /^\|[^|]*$/.test(line.text.slice(line.pos))
  }]}]),
  upstream: upstream.parser.configure(upstream.GFM)
}

// A fork whose tables end at a line that starts with `[`.
const misreadsTableEnd: OracleConfig = {
  name: "misread table end",
  fork: parser.configure([GFM, {parseBlock: [{
    name: "Misread",
    endLeaf: (_, line, leaf) => /^[^\n]*\n[ \t]*\|?[ \t]*[-:]/.test(leaf.content) && line.text.slice(line.pos).startsWith("[")
  }]}]),
  upstream: upstream.parser.configure(upstream.GFM)
}

// A fork whose tables end at a line shaped like a heading underline.
const misreadsUnderlineRows: OracleConfig = {
  name: "misread underline rows",
  fork: parser.configure([GFM, {parseBlock: [{
    name: "Misread",
    endLeaf: (_, line, leaf) => /^[^\n]*\n[ \t]*\|?[ \t]*[-:]/.test(leaf.content) && /^(=+|-+)[ \t]*$/.test(line.text.slice(line.pos))
  }]}]),
  upstream: upstream.parser.configure(upstream.GFM)
}

// A fork that keeps a link reference definition before a line with a
// pipe as a definition.
const misreadsHeldDefinition: OracleConfig = {
  name: "misread held definition",
  fork: parser.configure([GFM, {parseBlock: [{
    name: "Misread",
    endLeaf: (_, line, leaf) => leaf.content.startsWith("[") && !leaf.content.includes("\n") && line.text.includes("|")
  }]}]),
  upstream: upstream.parser.configure(upstream.GFM)
}

// A fork that starts a table after a delimiter row that made none.
const misreadsBlockedTable: OracleConfig = {
  name: "misread blocked table",
  fork: parser.configure([GFM, {parseBlock: [{
    name: "Misread",
    endLeaf: (cx, _, leaf) => /\n[ \t]*-\|-/.test(leaf.content) && /^\|-/.test(cx.peekLine())
  }]}]),
  upstream: upstream.parser.configure(upstream.GFM)
}

// A fork without tables.
const missesTables: OracleConfig = {
  name: "missing tables",
  fork: parser.configure([TaskList, Strikethrough, Autolink]),
  upstream: upstream.parser.configure(upstream.GFM)
}

// A fork that ends a `~~` strikethrough at its opening mark.
const misreadsStrikethrough: OracleConfig = {
  name: "misread strikethrough",
  fork: parser.configure([GFM, {parseInline: [{name: "Misread", before: "Strikethrough", parse(cx, next, pos) {
    return next == 126 && cx.char(pos + 1) == 126 ? cx.addElement(cx.elt("Strikethrough", pos, pos + 2)) : -1
  }}]}]),
  upstream: upstream.parser.configure(upstream.GFM)
}

describe("Upstream oracle", () => {
  // A fork that ends a paragraph at a table header even where the
  // delimiter row after it starts a list item.
  let misreadsHeaderBreak: OracleConfig
  // A fork whose table rows go on over lines that start a block, as
  // upstream's do.
  let misreadsBodyStarts: OracleConfig
  // A fork that reads a carriage return before a line break as cell
  // text, as upstream does.
  let misreadsReturns: OracleConfig
  // A fork whose strikethrough closes after a space.
  let closesStrikethroughAfterSpace: OracleConfig
  // A fork that drops a table cell whose text is `c`.
  let dropsCells: OracleConfig
  // A fork that rejects a link title in single quotes.
  let rejectsQuotedTitles: OracleConfig
  // A fork that starts a table at a heading underline under a paragraph.
  let ignoresUnderlines: OracleConfig
  // A fork whose strikethrough can be a run of `~` alone.
  let takesTildeRuns: OracleConfig
  // A fork that drops the delimiter node of a pipe ending a line.
  let dropsLastPipes: OracleConfig
  // A fork whose cell takes in a space after a backslash, as upstream's
  // does.
  let escapesSpaces: OracleConfig
  // A fork whose destination in angle brackets ends at a `(`.
  let cutsAngleDestinations: OracleConfig
  // A fork that builds no link from a collapsed reference, `[a][]`.
  let dropsCollapsedReferences: OracleConfig
  // A fork that builds no inline link, `[a](b)`.
  let dropsInlineLinks: OracleConfig
  before(async () => {
    let angles = await plantedCopy("if (ch == 62 /* '>' */ && !esc || ch == 60 && !esc", "if (ch == 62 /* '>' */ && !esc || (ch == 60 || ch == 40) && !esc")
    cutsAngleDestinations = {name: "cut angle destinations", fork: angles.parser.configure(angles.GFM), upstream: upstream.parser.configure(upstream.GFM)}
    let spaces = await plantedCopy("else if (!space(next))", "else if (line.charCodeAt(i - 1) == 92 || !space(next))")
    escapesSpaces = {name: "escaped spaces", fork: spaces.parser.configure(spaces.GFM), upstream: upstream.parser.configure(upstream.GFM)}
    let pipes = await plantedCopy('elts.push(cx.elt("TableDelimiter", i + offset, i + offset + 1));',
                                  'if (i < line.length - 1) elts.push(cx.elt("TableDelimiter", i + offset, i + offset + 1));')
    dropsLastPipes = {name: "dropped last pipes", fork: pipes.parser.configure(pipes.GFM), upstream: upstream.parser.configure(upstream.GFM)}
    let tildes = await plantedCopy("if (next != 126 /* '~' */ || cx.char(pos + 1) != 126 || cx.char(pos + 2) == 126)", "if (next != 126 /* '~' */ || cx.char(pos + 1) != 126)")
    takesTildeRuns = {name: "tilde runs", fork: tildes.parser.configure([tildes.GFM, tildes.Subscript, tildes.Superscript, tildes.Emoji]), upstream: configs[1].upstream}
    let underlines = await plantedCopy("|| underlinesLeaf(cx, line, leaf))", ")")
    ignoresUnderlines = {name: "ignored underlines", fork: underlines.parser.configure(underlines.GFM), upstream: upstream.parser.configure(upstream.GFM)}
    let titles = await plantedCopy("if (next != 39 && next != 34 && next != 40", "if (next != 34 && next != 40")
    rejectsQuotedTitles = {name: "rejected quoted titles", fork: titles.parser.configure(titles.GFM), upstream: upstream.parser.configure(upstream.GFM)}
    let cells = await plantedCopy("    let parseCell = () => {\n", "    let parseCell = () => {\n        if (line.slice(cellStart, cellEnd) == \"c\") return;\n")
    dropsCells = {name: "dropped cells", fork: cells.parser.configure(cells.GFM), upstream: upstream.parser.configure(upstream.GFM)}
    let strike = await plantedCopy("!sBefore && (!pBefore || sAfter || pAfter));", "true);")
    closesStrikethroughAfterSpace = {name: "strikethrough closed after a space",
                                     fork: strike.parser.configure([strike.GFM, strike.Subscript, strike.Superscript, strike.Emoji]),
                                     upstream: configs[1].upstream}
    let returns = await plantedCopy("else if (!space(next))", "else if (next != 32 && next != 9)")
    misreadsReturns = {name: "misread returns", fork: returns.parser.configure(returns.GFM),
                       upstream: upstream.parser.configure(upstream.GFM)}
    let starts = await plantedCopy("if (lazy || startsBlock(cx, line))", "if (lazy)")
    misreadsBodyStarts = {name: "misread body starts", fork: starts.parser.configure(starts.GFM),
                          upstream: upstream.parser.configure(upstream.GFM)}
    let collapsed = await plantedCopy("return isLabel(cx, textFrom, close) ? { end: label.to, nodes: [label] } : null;", "return null;")
    dropsCollapsedReferences = {name: "dropped collapsed references", upstream: configs[4].upstream,
                                fork: collapsed.parser.configure([collapsed.GFM, ...delimiterExtensions(collapsed), readerExtensions])}
    let inlineLinks = await plantedCopy("let inline = inlineLinkTail(cx, after);", "let inline = null;")
    dropsInlineLinks = {name: "dropped inline links", upstream: configs[4].upstream,
                        fork: inlineLinks.parser.configure([inlineLinks.GFM, ...delimiterExtensions(inlineLinks), readerExtensions])}
    let copy = await plantedCopy("isDelimiterLine(next) && !startsBlock(cx, next, true) &&", "isDelimiterLine(next) &&")
    misreadsHeaderBreak = {name: "misread header break", fork: copy.parser.configure(copy.GFM),
                           upstream: upstream.parser.configure(upstream.GFM)}
  })

  it("finds the triggers of the upstream bugs the fork fixes", () => {
    let extensions = configs.find(c => c.name == "delimiter extensions alone")!
    let up = (doc: string) => upstream.parser.parse(doc) as any as Tree
    let gfm = configs.find(c => c.name == "built-in extensions")!
    let cases: [string, boolean][] = [
      ["[a][ ]", invalidReferences(up("[a][ ]"), "[a][ ]").length == 1],
      ["[a][b]", invalidReferences(up("[a][b]"), "[a][b]").length == 0],
      // `@@` five characters after the opener takes one backtick.
      ["**xt @@``a`", takenBackticks(extensions.fork.parse("**xt @@``a`"),
                                     extensions.upstream.parse("**xt @@``a`") as any, "**xt @@``a`").join() == "7"],
      ["\\``a`", takenBackticks(parser.parse("\\``a`"), up("\\``a`"), "\\``a`").join() == "1"],
      ["a `b`", takenBackticks(parser.parse("a `b`"), up("a `b`"), "a `b`").length == 0],
      [">\t*", withoutFixedBugs(configs[0], ">\t*") == ">   *" && withoutFixedBugs(configs[0], "> *\n\t*\n> a >\tb") == null],
      [">-  \n>", emptyItemsRunOn(parser.parse(">-  \n>"), up(">-  \n>"), ">-  \n>").length == 1],
      [">- a\n>", emptyItemsRunOn(parser.parse(">- a\n>"), up(">- a\n>"), ">- a\n>").length == 0],
      ["a|b\n-|-\n2. x", withoutFixedBugs(gfm, "a|b\n-|-\n2. x") == "a|b\n-|-\n\n2. x"],
      ["a|b\n-|-\nc", withoutFixedBugs(gfm, "a|b\n-|-\nc") == null],
      ["x\n    |a|b|\n|-|-|", withoutFixedBugs(gfm, "x\n    |a|b|\n|-|-|") == "x\n\nx|x\n-|-"],
      ["> a|b\n-|-", withoutFixedBugs(gfm, "> a|b\n-|-") == "> a|b\n\\-|-"],
      ["> a|b\n> -|-\nc|d", withoutFixedBugs(gfm, "> a|b\n> -|-\nc|d") == "> a|b\n> -|-\n>\nc|d"],
      ["a|b\n-|-\n===", withoutFixedBugs(gfm, "a|b\n-|-\n===") == "x|x\n-|-\nx"],
      ["- w||\n  -|-\nb", withoutFixedBugs(gfm, "- w||\n  -|-\nb") == "- w||\n  -|-\n\nb"],
      // Lazy because the space after `>` moves the list items' columns.
      [">*    +  a|b\n>        -|-", withoutFixedBugs(gfm, ">*    +  a|b\n>        -|-") == ">*    +  a|b\n>        \\-|-"],
      ["0)   >||)\n     >-|-\n    *", withoutFixedBugs(gfm, "0)   >||)\n     >-|-\n    *") == "0)   >||)\n     >-|-\n     >\n    *"],
      ["}\n0. ||)\n>|-|-", withoutFixedBugs(gfm, "}\n0. ||)\n>|-|-") == "}\n0. \\|\\|)\n>|-|-"],
      // Upstream's table check ends the paragraph at the lazy `-||`.
      [">)\n-||\n-|-\n-", withoutFixedBugs(gfm, ">)\n-||\n-|-\n-") == ">)\n-\\|\\|\n-|-\n-"],
      ["2. a\n\\ ||\n- |-", withoutFixedBugs(gfm, "2. a\n\\ ||\n- |-") == "2. a\n\\ \\|\\|\n- |-"],
      [")\n0. |m\n- |-", withoutFixedBugs(gfm, ")\n0. |m\n- |-") == ")\n0. \\|m\n- |-"],
      ["2. [X] ||\n-|-", withoutFixedBugs(gfm, "2. [X] ||\n-|-") == "2. [X] ||\n\\-|-"],
      [" -||\n    -|-", withoutFixedBugs(gfm, " -||\n    -|-") == " -||\n    \\-|-"],
      [">a\n>-|", withoutFixedBugs(gfm, ">a\n>-|") == ">x|x\n>-|-"],
      // Upstream's header check ends the quote's paragraph, which the
      // fork ends at the empty item, as commonmark.js does.
      [">)\n2.\n0. |||\n>|-|-", withoutFixedBugs(gfm, ">)\n2.\n0. |||\n>|-|-") == ">)\n2.\n0. \\|\\|\\|\n>|-|-"],
      ["2. n|;\n   -|-\n-|\n)\nb", withoutFixedBugs(gfm, "2. n|;\n   -|-\n-|\n)\nb") == "2. n|;\n   -|-\n\n-|\n)\nb"],
      [">>)||\n > >\t-|-\n > >\t |", withoutFixedBugs(gfm, ">>)||\n > >\t-|-\n > >\t |") == ">>)||\n > >    -|-\n > >\n > >     |"],
      ["_|s\n-|-\n    >", withoutFixedBugs(gfm, "_|s\n-|-\n    >") == "_|s\n-|-\n\n    >"],
      ["x\n:-", withoutFixedBugs(gfm, "x\n:-") == "x|x\n-|-"],
      // The header keeps the space after its list marker, which sets the
      // column the rows continue the item at.
      ["-   x\n    :-\n      c|d", withoutFixedBugs(gfm, "-   x\n    :-\n      c|d") == "-   x|x\n    -|-\n      c|d"],
      ["-\tx\n \t:-\n \t  c|d", withoutFixedBugs(gfm, "-\tx\n \t:-\n \t  c|d") == "-\tx|x\n \t-|-\n \t  c|d"],
      ["a\nb\n-:", withoutFixedBugs(gfm, "a\nb\n-:") == "a\n\nx|x\n-|-"],
      ["x\n-|-\nc|d\n-|-", withoutFixedBugs(gfm, "x\n-|-\nc|d\n-|-") == "x\n-|-\nc|d\n\\-|-"],
      ["[x]: /u\nfoo\na|b\n-|-", withoutFixedBugs(gfm, "[x]: /u\nfoo\na|b\n-|-") == "[x]: /u\nfoo\n\na|b\n-|-"],
      ["a|b\n-|-\n|", withoutFixedBugs(gfm, "a|b\n-|-\n|") == "a|b\n-|-\n\n|"],
      ["a|b\n-|-\n<span>\nc", withoutFixedBugs(gfm, "a|b\n-|-\n<span>\nc") == "a|b\n-|-\n\n<span>\nc"],
      ["a|b\n    -|-\nc", withoutFixedBugs(gfm, "a|b\n    -|-\nc") == "a|b\n    \\-|-\nc"],
      ["a\n[x]: <u|v>\n-|-\nc", withoutFixedBugs(gfm, "a\n[x]: <u|v>\n-|-\nc") == "a\n\nx|x\n-|-\nc"],
      ["> a\nb|c\n> -|-\n> d", withoutFixedBugs(gfm, "> a\nb|c\n> -|-\n> d") == "> a\n>\n> x|x\n> -|-\n> d"],
      // Only upstream's whole paragraph opens the `**` that `@@` needs.
      ["- **)\n10) ]@@``a`", withoutFixedBugs(extensions, "- **)\n10) ]@@``a`") == "- **)\n10) ]@@!`a`"],
      [">\t\t- a\n>-  \n>\n[a][ ]", withoutFixedBugs(configs[0], ">\t\t- a\n>-  \n>\n[a][ ]") == ">       - a\n>-\n>\n,a,, ,"]
    ]
    for (let [doc, right] of cases) if (!right) throw new Error(`Misclassified ${JSON.stringify(doc)}`)
  })

  it("excuses only the differences of an upstream bug the fork fixes", () => {
    let excused: [OracleConfig, string][] = [
      ...configs.flatMap(c => ["> <div>\n>", "[x]: (", ">\t- a\n>\t  b", ">-  \n>", "[a][ ]", "\\``a`"].map(d => [c, d] as [OracleConfig, string])),
      [configs[3], "**xt @@``a`"],
      // A list that interrupts a paragraph upstream runs on, and a taken
      // backtick that moves the opener `@@` reads.
      [configs[3], "- `\n2. \\``*`@@"],
      // The blocks after a table that ends the lazy lines upstream runs on.
      [configs[1], "- |\n0. d|;\n   -|-\n[f]:u\nn"],
      // A lazy header GitHub's parser counts its indentation in, and
      // one-column tables with a leading pipe.
      [configs[1], "- p\na|b\n  -|-"], [configs[1], "- p\n |a|b\n  -|-"], [configs[1], "|a\n|-\n|b"], [configs[1], "|a\\|\n|-"],
      // A delimiter row that starts a list item, and a header line that
      // holds a definition's destination.
      [configs[1], "- > q\n -|-\n\t- | -\n\tc|d"], [configs[1], "- c|d\n1.     q\n  [l]:\n-|-\n-|-"],
      // A lazy delimiter row in the text of a heading.
      [configs[1], ">\\\n||)\n-|-\n>-"],
      // A pipe after an escaped backslash, which GitHub's parser escapes.
      [configs[1], "a\\\\|b|c\n-|-\nd\\\\|e"], [configs[1], "* x|x\n     -|-\n      |a | b |"], [configs[1], ">a\na|b\n-|-\n> --"], [configs[0], "[l]: /u\n\t[m]: /v\n2. q"], [configs[0], "1. s\n   2. ```\n\n1."], [configs[1], "-   p\na|b\n    -|-\n    *"], [configs[1], "- [l]: /u\n  \"t\n- | -\n  |-"], [configs[1], "a|b\r\n-|-"], [configs[4], "[$]$](( )"], [configs[1], "a|b\n-|-\nc\\ |d \\\t"], [configs[1], "<http://a.b> __:smile: [r]_u_|__&amp; x**strong** [\\ \n-|-"], [configs[1], "a|b\n-|-\nc\u00a0|d"], [configs[1], "a|b\n-|-\nc\f|d"], [configs[1], "a|b\n-|-\n\u3000c|d"], [configs[1], "a|b\n-|-\nc|\u2003"], [configs[1], "|a\r\n|-\r\n|\r\n  *"], [configs[1], "> > # h\r\n  a | b\r\n-|-"], [configs[1], "> - p\na|b\n>   -|-\n>   c\n>   [m]: /v\n>     x\n>     *"], [configs[3], ">``\n0. ``a` ``[{`]`]}"],
      [configs[1], ">[m]: /v\n\t\ta|b\n[l]:\n|\n> :-\n |a"], [configs[1], "> ---\n[m]: /v\n\ta | b\n :-\n|-\n> >   a|b"],
      [configs[1], ">     q\n  |\n:-\n> [l]: /u\nx|y|z"],
      [configs[1], "1. |\n\t:-\n> > c|d\n>  a|b\n  2. q\n> q\n> -|-"], [configs[1], "   |a|b\n\t--\n> [m]: /v\n> -|-\n>-|-\n [l]:\n\"t"],
      [configs[1], "> > ===\n> >   a|b\n>     q\n2. q\n\tc|d\n> > |-\n- | -"], [configs[1], "- a\\|b\n  :-\na\\|b\n\tq\nx\n\t---\n>|-"], [configs[1], "> p\n a\\\\|b\n> -|-"],
      [misreadsStrikethrough, ">\t- a\n>\t  b"], [misreadsHeadings, "[a][ ]\n> <div>\n>"],
      // A fix that reshapes blocks where an extension builds its own.
      [misreadsTables, "a|b\n-|-\n2. x"], [misreadsTables, "> a|b\n-|-"], [misreadsTables, "x\n    |a|b|\n|-|-|"],
      [misreadsTables, "a|b\n-|-\n==="], [misreadsTables, "> a|b\n> -|-\nd|e"],
      [misreadsTables, "[x]: /u\nfoo\na|b\n-|-"], [misreadsTables, "a|b\n    -|-\nd"], [misreadsTables, "a|b\n-|-\n<span>\nd"],
      [misreadsTableRows, "a|b\n-|-\n|"], [misreadsTableRows, "x\n-|-\nd|e\n-|-"],
      // The `-` is paragraph text after the definition in the stretch before.
      [configs[0], "+ b\n0.\n[x]:\"\n-"],
      [configs[1], "- |\n0. )\n&|)\n-|-"], [configs[1], "* [x]:u\n[x] "], [configs[1], "+ b\n0)     [l](u (())"],
      // The lazy `0.` line starts a list, so `$` finds no closer and
      // `%%` takes the first bracket, leaving a link only upstream
      // builds: one with an empty label, or with an open destination.
      [configs[4], "- $==[%%][](\n0. $"], [configs[4], "- $==[%%][](( )\n0. $"]
    ]
    let reported: [OracleConfig, string][] = [
      [misreadsTables, "a|b\n-|-\nc"], [misreadsTables, "> a|b\n> -|-\n> c"], [misreadsTables, "a|b\n:-|-"],
      [misreadsTables, "- a|b\n  :-|-"], [misreadsTables, "a|b\n-|-\n2. x\nc"],
      [misreadsTables, "[x]: /u\nfoo\na|b\n:-|-"], [misreadsTableRows, "a|b\n-|-\n|x"], [misreadsTableRows, "> a|b\n> -|-\n> |x"], [misreadsShortRows, "> q\n> |-\n>|a\n 2. q"], [misreadsShortRows, "q|r\n-|-\n|a\n--"],
      [misreadsTableCells, "a\n-|-"], [misreadsTableCells, "x\na|b\n-|-|-"], [misreadsHeldDefinitions, "[a]: /u\n===\nb|c\n-|-"],
      [misreadsDefinitionRun, "[l]: /u\n[m]: /v\na|b\n-|-"],
      [misreadsTableEnd, "a|b\n-|-\n[m]: /v"], [misreadsTableEnd, "> a|b\n> -|-\n> [m]: /v"], [misreadsTableBody, "a|b\n-|-\n\tc"], [misreadsTableBody, "x\n|-\n---"],
      [misreadsUnderlineRows, "a|b\n-|-\n==="], [misreadsUnderlineRows, "> a|b\n> -|-\n> ==="], [misreadsUnderlineRows, "x\n:-\n--"],
      [misreadsUnderlineRows, ">[m]: /v\nq r\n> |-\n> ===\n2. q"], [misreadsHeldDefinition, "[l]: /u\n  a|b\n[l]: /u\n:-"],
      [misreadsBlockedTable, "[l]:\n  -|-\n[l]: /u\n|-\n c|d"],
      [missesTables, "a|b\n-|-"], [misreadsHeaderBreak, ">--\n-|-\n> - | -\n> > > q"], [misreadsHeaderBreak, " c|d\na|b\n- |-\n-|-|-\n  a|b"],
      [misreadsUnderlineRows, "a|b\n-|-\n===\n2. x\n*"],
      [misreadsUnderlineRows, "  - p\n    a|b\n    -|-\n    --"], [misreadsUnderlineRows, "1.  p\n    a|b\n    -|-\n    ==="], [misreadsTableBody, "|a\n|-\n      x\n+ c|d\n2. x"],
      [misreadsBodyStarts, "x\n:-\n\tx"], [misreadsBodyStarts, "[l]: /u\n:-\n---"], [misreadsBodyStarts, "x\n:-\n*"], [misreadsBodyStarts, "a|b\n-|-\n2. x\n*"], [misreadsBodyStarts, "-   p\na|b\n    -|-\n    2. x"], [misreadsReturns, "|a\r\n|-\r\n|\r\n  *"], [closesStrikethroughAfterSpace, "a ~~] ~~"], [cutsAngleDestinations, "[](<b(c>)"], [cutsAngleDestinations, "![](<b(c>)"], [dropsLastPipes, "x|y|\n-|-\n--"], [dropsLastPipes, "a | b |\n--- | ---\n---"], [escapesSpaces, "a|b\n-|-\nc\\ |d"], [dropsLastPipes, "> -   a\n>\n>     x\n>     :-\n>     c|"], [misreadsBodyStarts, "-   x\n    :-\n      c|d\n      2. y"], [dropsCells, "-   x\n    :-\n      c|d"], [misreadsHeaderBreak, "- t\nc|d\n\t- | -"], [dropsCells, "> p\nc|d\n> -|-"], [takesTildeRuns, ")|~~~~\n-|-\n-"], [dropsCells, "a|b\n-|-\nc|d"], [ignoresUnderlines, "a\n:-\n- b\n  --\n  |-"], [ignoresUnderlines, "- |-\n  --\n  |-"], [rejectsQuotedTitles, "[[a][ ]](/u 't')"], [dropsCells, "- a|b\n  -|-\n  c|d\n- [x]: a(b\n  (a(b)"], [dropsCells, "> a|b\n> -|-\n> c|d\n>\n> [x]: a(b\n> (a(b)"], [dropsCells, "- [x]: a(b\n  (a(b)\n- a|b\n  -|-\n  c|d"], [closesStrikethroughAfterSpace, "- a|b\n  -|-\n  x ~~y ~~z\n- [x]: a(b\n  (a(b)"], [closesStrikethroughAfterSpace, "[[](~~] ~~"], [misreadsReturns, "a|b\r\n-|-\r\n|\r\nx"], [missesTables, "> [l]: /u\n  |a\n> -|-\n/u\n|a"], [misreadsTableBody, "|a\n|-\n\tb"],
      [misreadsStrikethrough, ">\ta ~~b~~"], [misreadsStrikethrough, ">\t- a ~~b~~\n>\t  b"],
      [misreadsStrikethrough, "a ~~b~~ [a][ ]"], [misreadsStrikethrough, "a ~~b~~ \\``a`"],
      [misreadsStrikethrough, "> <div>\n>\na ~~b~~"], [misreadsStrikethrough, "[x]: (\na ~~b~~"],
      [misreadsHeadings, "> [a][ ]\n> # a"], [misreadsHeadings, ">\t# a"], [misreadsHeadings, ">\t- a\n>\t  # b"],
      [misreadsHeadings, "> `a`\n> # a"], [misreadsHeadings, "[x]: (\n\n# a"], [misreadsHeadings, "> <div>\n>\n# a"],
      [misreadsHeadings, ">-  \n># a"], [misreadsHeadings, "+ b\n0)  # h"], [misreadsStrikethrough, "+ b\n0)  a ~~b~~"],
      // Only an invalid label or a link commonmark.js doesn't build
      // excuses upstream's link in the split-off text.
      [dropsCollapsedReferences, "- $[a][](\n0. $"], [dropsInlineLinks, "- $[a](b)\n0. $"]
    ]
    let wrong: string[] = [], gfmFork = parser.configure(GFM)
    for (let [config, doc] of excused) {
      let detail = unexplainedDifference(config, doc)
      if (detail) wrong.push(`${config.name}: didn't excuse ${JSON.stringify(doc)}: ${detail}`)
    }
    for (let [config, doc] of reported) {
      if (!difference(config.fork.parse(doc), gfmFork.parse(doc)))
        wrong.push(`${config.name}: ${JSON.stringify(doc)} parses as the fork does`)
      else if (!unexplainedDifference(config, doc)) wrong.push(`${config.name}: excused ${JSON.stringify(doc)}`)
    }
    if (wrong.length) throw new Error(wrong.join("\n"))
  })

  for (let config of configs) {
    let check = (seed: number, doc: string) => {
      let detail = unexplainedDifference(config, doc)
      if (!detail) return
      // Shrink to a document that differs in the same nodes.
      let kind = (d: string | null) => d && d.replace(/^node \d+: /, "").replace(/\d+/g, "#")
      let small = minimize(doc, d => kind(unexplainedDifference(config, d)) == kind(detail))
      throw failure("Differs from upstream", seed, config.name, doc, detail, small, unexplainedDifference(config, small)!)
    }

    it(`${config.name}: matches upstream on block documents except where it fixes an upstream bug`, () => {
      for (let seed of seeds(100043, 400)) check(seed, blockDocument(new Random(seed), piecesFor(config)))
    }).timeout(timeout(60_000))

    it(`${config.name}: matches upstream on long paragraphs except where it fixes an upstream bug`, () => {
      for (let seed of seeds(100057, 12)) {
        let r = new Random(seed)
        check(seed, paragraphDocument(r, extensionInline, longLength(r)))
      }
    }).timeout(timeout(60_000))
  }
})

describe("Chunk oracle", () => {
  for (let config of configs) it(`${config.name}: parses long paragraphs in chunks as in one piece`, () => {
    // Matching that reaches back over a chunk end joins the chunks, so
    // some paragraphs end up in one, but a fair share must keep several.
    let list = seeds(100069, 12), several = 0
    for (let seed of list) {
      let r = new Random(seed)
      let doc = paragraphDocument(r, extensionInline, 9000 + longLength(r))
      let detail = unchunkedDifference(config.fork, doc)
      if (detail) throw failure("Differs in chunks", seed, config.name, doc, detail)
      if (mostChunks(config.fork.parse(doc)) > 1) several++
    }
    if (several < list.length / 4) throw new Error(`Only ${several} of ${list.length} paragraphs kept several chunks`)
  }).timeout(timeout(60_000))
})

// The gap `TreeFragment.applyChanges` leaves around a change. An editor
// passes a small one, so that most of the old tree stays reusable.
const minGap = 2

// One step of an edit chain: the changes, in the coordinates the
// fragments take, and the document after them.
interface Step { changes: ChangedRange[], doc: string }

// One edit, or two apart from each other applied at once, some near
// where `tree`'s chunks end or stopped reading.
function nextStep(r: Random, doc: string, tree: Tree): Step {
  let hotspots = chunkEdges(tree), first = edit(r, doc, extensionInline, hotspots)
  let changes = [range(first, 0)]
  if (r.oneIn(4)) {
    let second = edit(r, doc, extensionInline, hotspots)
    if (second.from > first.to) {
      changes.push(range(second, first.insert.length - (first.to - first.from)))
      return {changes, doc: applyEdit(applyEdit(doc, second), first)}
    }
  }
  return {changes, doc: applyEdit(doc, first)}
}

function range({from, to, insert}: Edit, shift: number): ChangedRange {
  return {fromA: from, toA: to, fromB: from + shift, toB: from + shift + insert.length}
}

// A parse of `doc` stopped at a random place, as an editor stops one
// that runs out of time, returned as fragments to go on from.
function stoppedParse(r: Random, config: OracleConfig, doc: string, fragments: readonly TreeFragment[]) {
  let parse = config.fork.startParse(doc, fragments), tree: Tree | null
  parse.stopAt(r.int(doc.length + 1))
  while (!(tree = parse.advance())) {}
  return TreeFragment.addTree(tree, fragments, true)
}

// Whether reparsing an edit from a fresh parse of the text before it
// differs from a fresh parse. The edit is written into one string, so
// that shrinking keeps it: `before\u0001removed\u0002inserted\u0003after`.
function markedEditFails(config: OracleConfig, marked: string) {
  let parts = marked.split(/[\u0001\u0002\u0003]/)
  if (parts.length != 4) return false
  let [before, removed, inserted, after] = parts, from = before.length
  let doc = before + removed + after, next = before + inserted + after
  let change = {fromA: from, toA: from + removed.length, fromB: from, toB: from + inserted.length}
  let fragments = TreeFragment.applyChanges(TreeFragment.addTree(config.fork.parse(doc)), [change], minGap)
  return !!difference(config.fork.parse(next, fragments), config.fork.parse(next))
}

describe("Incremental oracle", () => {
  for (let config of configs) {
    // Runs a chain of edits, and returns in how many of its steps the
    // parse reused part of the tree before it.
    let chain = (seed: number, doc: string, steps: number) => {
      let r = new Random(seed ^ 0x5bd1e995), tree = config.fork.parse(doc), fragments = TreeFragment.addTree(tree)
      let reused = 0
      for (let i = 0; i < steps; i++) {
        if (r.oneIn(5)) fragments = stoppedParse(r, config, doc, fragments)
        let step = nextStep(r, doc, tree)
        fragments = TreeFragment.applyChanges(fragments, step.changes, minGap)
        let next = config.fork.parse(step.doc, fragments), detail = difference(next, config.fork.parse(step.doc))
        if (detail) throw incrementalFailure(seed, config, i, doc, step, detail)
        if (reusedSubtrees(tree, next)) reused++
        doc = step.doc
        tree = next
        fragments = TreeFragment.addTree(tree, fragments)
      }
      return reused
    }

    // A chain that never reuses anything passes trivially, so most of
    // the steps must reuse part of the tree.
    let mostlyReused = (reused: number, steps: number) => {
      if (reused < steps * 0.5) throw new Error(`Only ${reused} of ${steps} incremental parses reused part of the tree`)
    }

    it(`${config.name}: matches a fresh parse along edit chains of block documents`, () => {
      let reused = 0, list = seeds(100103, 150)
      for (let seed of list) reused += chain(seed, blockDocument(new Random(seed), piecesFor(config)), 6)
      mostlyReused(reused, list.length * 6)
    }).timeout(timeout(60_000))

    it(`${config.name}: matches a fresh parse along edit chains of long paragraphs`, () => {
      let reused = 0, list = seeds(100109, 60)
      for (let seed of list) {
        let r = new Random(seed)
        reused += chain(seed, paragraphDocument(r, extensionInline, longLength(r) * 2), 6)
      }
      mostlyReused(reused, list.length * 6)
    }).timeout(timeout(60_000))
  }
})

// A failure of an incremental parse. When the step's single edit fails
// from a fresh parse of the text before it too, the report shrinks the
// document around it. A failure that needs the steps before it isn't
// shrunk.
function incrementalFailure(seed: number, config: OracleConfig, step: number, doc: string, {changes, doc: next}: Step, detail: string) {
  let what = `Differs from a fresh parse after step ${step + 1}, changes ${JSON.stringify(changes)}`
  if (changes.length == 1) {
    let {fromA, toA, fromB, toB} = changes[0]
    let marked = doc.slice(0, fromA) + "\u0001" + doc.slice(fromA, toA) + "\u0002" + next.slice(fromB, toB) + "\u0003" + doc.slice(toA)
    if (markedEditFails(config, marked))
      return failure(what, seed, config.name, doc, `${detail}, also from a fresh parse (see markedEditFails)`,
                     minimize(marked, m => markedEditFails(config, m)), undefined, "document before the step")
  }
  return failure(what, seed, config.name, doc, detail, undefined, undefined, "document before the step")
}
