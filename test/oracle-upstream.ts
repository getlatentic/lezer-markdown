import {Tree, SyntaxNode} from "@lezer/common"
import {parser, MarkdownParser, BlockContext, Line, LeafBlock} from "../dist/index.js"
import * as upstream from "upstream-markdown"
import * as commonmark from "commonmark"
import {OracleConfig} from "./oracle-configs.js"
import {commonmarkShape, lezerShape, shapeDifference} from "./oracle-commonmark.js"
import {nodeDifference} from "./trees.js"

// Which differences between the fork and upstream @lezer/markdown an
// upstream bug the fork fixes explains. The two trees are aligned
// down to the smallest stretches of siblings that differ, and each
// stretch must be explained on its own: either commonmark.js confirms
// the fork's reading of its lines, or the difference goes away once
// every fixed bug with a known trigger is taken out of the document.
// One fixed bug so excuses no other difference.

/// The first difference between the fork's parse of `doc` and
/// commonmark.js's, or null.
export function commonmarkDifference(doc: string) {
  return shapeDifference(lezerShape(parser.parse(doc), doc), commonmarkShape(doc))
}

/// Whether the fork parses `doc` as commonmark.js does and upstream
/// doesn't.
export function fixesCommonMarkBug(doc: string) {
  return !commonmarkDifference(doc) &&
    !!shapeDifference(lezerShape(upstream.parser.parse(doc) as any as Tree, doc), commonmarkShape(doc))
}

/// The links and images in upstream's tree that refer to a blank or
/// otherwise invalid label, which the fork doesn't build however the
/// extensions treat the text.
export function invalidReferences(up: Tree, doc: string) {
  let found: SyntaxNode[] = []
  up.iterate({enter: node => {
    if (node.name != "Link" && node.name != "Image") return
    let marks: SyntaxNode[] = []
    for (let child = node.node.firstChild; child; child = child.nextSibling) marks.push(child)
    if (refersToInvalidLabel(marks, doc)) found.push(node.node)
  }})
  return found
}

// Whether a link or image with the children `marks`, at positions
// `offset` past the start of `doc`, refers to a blank or otherwise
// invalid label.
function refersToInvalidLabel(marks: readonly {name: string, from: number, to: number}[], doc: string, offset = 0) {
  let open = marks[0], close = null, label = null, inline = false
  for (let mark of marks) {
    if (mark.name == "LinkMark" && doc[mark.from - offset] == "]" && !close) close = mark
    else if (mark.name == "LinkMark" && doc[mark.from - offset] == "(") inline = true
    else if (mark.name == "LinkLabel") label = mark
  }
  if (!open || !close || inline) return false
  return label && label.to - label.from > 2 ? !doc.slice(label.from + 1 - offset, label.to - 1 - offset).trim()
    : !isLabel(doc.slice(open.to - offset, close.from - offset))
}

/// Not blank, at most 999 characters, and without unescaped brackets.
export function isLabel(text: string) {
  for (let pos = 0; pos < text.length; pos++) {
    if (text[pos] == "\\") pos++
    else if (text[pos] == "[" || text[pos] == "]") return false
  }
  return text.length <= 999 && !!text.trim()
}

/// The positions of the backticks that an element both trees build
/// takes and that the fork's code spans open right after. Upstream
/// reads such a backtick as part of the code span's opening run.
export function takenBackticks(fork: Tree, up: Tree, doc: string) {
  let found: number[] = []
  fork.iterate({enter: node => {
    if (node.name != "InlineCode" || doc[node.from - 1] != "`") return
    let before = node.node.prevSibling
    if (!before || before.to != node.from) return
    let same = up.resolveInner(before.from, 1)
    while (same.parent && same.to < before.to) same = same.parent
    if (same.name == before.name && same.from == before.from && same.to == before.to) found.push(node.from - 1)
  }})
  return found
}

/// The taken backticks, as `takenBackticks` finds them, in upstream's
/// paragraphs as the fork's inline parser reads them. A block fix can
/// split a paragraph upstream keeps whole, and only the whole one may
/// give an element the opening it needs to take a backtick.
export function backticksTakenInUpstream(config: OracleConfig, up: Tree, doc: string) {
  let found: number[] = [], types = config.fork.nodeSet.types
  let check = (elements: readonly any[]) => {
    for (let i = 0; i < elements.length; i++) {
      let elt = elements[i], before = elements[i - 1]
      if (before && types[elt.type].name == "InlineCode" && doc[elt.from - 1] == "`" && before.to == elt.from) {
        let same = up.resolveInner(before.from, 1)
        while (same.parent && same.to < before.to) same = same.parent
        if (same.name == types[before.type].name && same.from == before.from && same.to == before.to) found.push(elt.from - 1)
      }
      check(elt.children)
    }
  }
  up.iterate({enter: node => {
    if (node.name != "Paragraph") return
    check(config.fork.parseInline(paragraphText(node.node, doc), node.from))
    return false
  }})
  return found
}

/// The empty list items in a quote that upstream runs on over the next
/// line and the fork ends on their own line, as both do outside a
/// quote. An item begins with at most one blank line, so the next
/// blank line isn't part of it.
export function emptyItemsRunOn(fork: Tree, up: Tree, doc: string) {
  let found: SyntaxNode[] = []
  up.iterate({enter: node => {
    if (node.name != "ListItem" || !doc.slice(node.from, node.to).includes("\n")) return
    for (let child = node.node.firstChild; child; child = child.nextSibling)
      if (child.name != "ListMark" && child.name != "QuoteMark") return
    let same = fork.resolveInner(node.from, 1)
    while (same.parent && same.name != "ListItem") same = same.parent
    if (same.name == "ListItem" && same.from == node.from && !doc.slice(same.from, same.to).includes("\n"))
      found.push(node.node)
  }})
  return found
}

// A line's container markers and the space around them.
const containerPrefix = /^(?:[ \t\r]*(?:>|[-+*]|\d{1,9}[.)]))*[ \t\r]*/

interface Change { from: number, to: number, insert: string }

/// `doc` with every fixed upstream bug that has a known trigger taken
/// out by a change that keeps its CommonMark reading, or null when it
/// has none. Taking one out can uncover another, so this repeats until
/// none is left.
export function withoutFixedBugs(config: OracleConfig, doc: string) {
  let clean = null
  for (let round = 0; round < 8; round++) {
    let next = withoutTriggers(config, clean ?? doc)
    if (next == null) return clean
    clean = next
  }
  throw new Error(`Fixed upstream bugs keep turning up in ${JSON.stringify(doc)}`)
}

// Upstream builds a link whose destination leaves a parenthesis open,
// which the fork and commonmark.js reject, though not in angle
// brackets. Where the fork builds no link there and commonmark.js
// builds none from its text, the `(` that opens the destination
// becomes a comma.
// commonmark.js can't confirm such a link when an extension's element
// hides one of its brackets.
function openDestinations(fork: Tree, up: Tree, doc: string): Change[] {
  let forkLinks = new Set<number>(), changes: Change[] = []
  fork.iterate({enter: node => { if (node.name == "Link" || node.name == "Image") forkLinks.add(node.from) }})
  up.iterate({enter: node => {
    if ((node.name != "Link" && node.name != "Image") || forkLinks.has(node.from)) return
    let url = node.node.getChild("URL"), open = url?.prevSibling
    if (!url || open?.name != "LinkMark" || doc[open.from] != "(") return
    let text = doc.slice(url.from, url.to).replace(/\\./g, "")
    if (text.split("(").length > text.split(")").length && !commonmarkLink(doc.slice(node.from, node.to)))
      changes.push({from: open.from, to: open.to, insert: ","})
  }})
  return changes
}

// Whether commonmark.js builds a link or image from `text`.
function commonmarkLink(text: string) {
  let walker = new commonmark.Parser().parse(text).walker(), event
  while (event = walker.next()) if (event.node.type == "link" || event.node.type == "image") return true
  return false
}

// The brackets of the invalid references and fixed links, as commas.
// Without them a bracket around them can make a label that a link uses
// in both trees, so that link's brackets go too, until none forms. A
// link only one tree builds there is a difference to judge.
function replacedBrackets(config: OracleConfig, fork: Tree, up: Tree, doc: string) {
  let replaced = new Set<number>()
  let replace = (from: number, to: number) => {
    for (let pos = from; pos < to; pos++) {
      if (doc[pos] == "\\") pos++
      else if (doc[pos] == "[" || doc[pos] == "]") replaced.add(pos)
    }
  }
  for (let link of [...invalidReferences(up, doc), ...fixedLinks(fork, up, doc)]) replace(link.from, link.to)
  for (let size = 0; replaced.size > size;) {
    size = replaced.size
    let text = doc.split("").map((ch, pos) => replaced.has(pos) ? "," : ch).join("")
    let upLinks = new Set(linkRanges(config.upstream.parse(text) as any as Tree))
    for (let range of linkRanges(config.fork.parse(text))) {
      let [from, to] = range.split("-").map(Number)
      if (upLinks.has(range) && [...replaced].some(pos => pos >= from && pos < to)) replace(from, to)
    }
  }
  return [...replaced].map(pos => ({from: pos, to: pos + 1, insert: ","}))
}

function linkRanges(tree: Tree) {
  let ranges: string[] = []
  tree.iterate({enter: node => { if (node.name == "Link" || node.name == "Image") ranges.push(`${node.from}-${node.to}`) }})
  return ranges
}

// Upstream reads the carriage return before a line break as cell text,
// so a table line ending in one gets a space in its place.
function returnsInTables(fork: Tree, up: Tree, doc: string) {
  let changes: Change[] = []
  for (let tree of [fork, up]) for (let table of tablesOf(tree).values()) {
    for (let end = lineEnd(doc, table.from); end < doc.length && end <= table.to; end = lineEnd(doc, end + 1))
      if (doc[end - 1] == "\r" && !changes.some(c => c.from == end - 1)) changes.push({from: end - 1, to: end, insert: " "})
  }
  return changes
}

// The tabs among container markers become spaces, the space after an
// empty item's marker goes, the brackets of an invalid reference, or
// of a link the two parse differently where commonmark.js confirms the
// fork's reading of its text, become commas, as does the `(` of a
// destination only upstream accepts with a parenthesis left open, a
// taken backtick becomes `!`, and a carriage return ending a table line
// becomes a space.
// Escaped brackets could still be the text of a new link around them,
// while a comma is punctuation as a bracket is, so emphasis next to
// it reads the same.
function withoutTriggers(config: OracleConfig, doc: string) {
  let fork = config.fork.parse(doc), up = config.upstream.parse(doc) as any as Tree
  let changes = tabsToSpaces(doc)
  for (let item of emptyItemsRunOn(fork, up, doc)) {
    let end = doc.indexOf("\n", item.from), from = end
    while (doc[from - 1] == " " || doc[from - 1] == "\t") from--
    if (from < end) changes.push({from, to: end, insert: ""})
  }
  changes.push(...replacedBrackets(config, fork, up, doc), ...openDestinations(fork, up, doc))
  for (let pos of new Set([...takenBackticks(fork, up, doc), ...backticksTakenInUpstream(config, up, doc)]))
    changes.push({from: pos, to: pos + 1, insert: "!"})
  changes.push(...tableFixes(config, fork, up, doc), ...returnsInTables(fork, up, doc))
  if (!changes.length) return null
  // A change inside a range another one replaces waits for the next round.
  changes = changes.filter(c => !changes.some(r => r != c && r.from < r.to && c.from >= r.from && c.to <= r.to &&
                                                  (c.from > r.from || c.to < r.to)))
  changes.sort((a, b) => b.from - a.from)
  for (let {from, to, insert} of changes) doc = doc.slice(0, from) + insert + doc.slice(to)
  return doc
}

/// Changes that take out the GFM table bugs the fork fixes, which
/// commonmark.js, having no tables, can't confirm. Each fix has its own
/// test of the text, so a table the fork reads wrongly in another way
/// is still reported.
///
/// Where only the fork reads a table GitHub would make, its header and
/// delimiter row become `x|x` and `-|-`, after a blank line where a line
/// comes before, so both read it and its rows are still compared. That
/// covers a header that ends a paragraph or is lazy, a header or
/// delimiter row without pipes, and a one-column row with a leading
/// pipe, or a header upstream reads as a definition or a heading. A
/// lazy header whose table the trees put in different blocks gets the
/// same. A line in or after the table shaped like a heading underline,
/// which upstream would read the table above as a heading for, becomes
/// one that starts the same kind of block, or none.
///
/// Where only upstream reads a table, its delimiter row is escaped.
/// That covers a delimiter row that is lazy, indented as code past the
/// header, or after a delimiter row that made no table in the same
/// paragraph, a lazy header whose indentation, a cell to GitHub's
/// parser, leaves it a cell more than its delimiter row, a delimiter row
/// that starts a list item, and a header inside a link reference
/// definition. Where upstream's check for a header line ends a paragraph
/// with no table after it, the line's pipes are escaped.
///
/// On a line of a table, or before a delimiter-shaped line, an even run
/// of backslashes before a pipe loses one backslash, so all three
/// escape the pipe. In a table, an odd run before a cell's trailing
/// space ends in `!`, so no cell takes in the space.
///
/// Where both read a table, a blank line in the table's blocks goes
/// after the fork's table when GitHub's parser ends it there and
/// upstream doesn't, and before the header when upstream
/// reads link reference definitions in the paragraph before it.
export function tableFixes(config: OracleConfig, fork: Tree, up: Tree, doc: string): Change[] {
  let lines = lineReadings(config, doc), {lazy} = lines, changes: Change[] = [], escaped = new Set<number>()
  let forkTables = tablesOf(fork), upTables = tablesOf(up)
  // A line a blank line goes before is no longer in the table, so it
  // needs no escape.
  let blanked = new Set<number>()
  let escapeAt = (pos: number) => {
    if (!escaped.has(pos) && !blanked.has(lineStart(doc, pos))) changes.push({from: pos, to: pos, insert: "\\"})
    escaped.add(pos)
  }
  let blankBefore = (pos: number, prefix: string) => {
    blanked.add(pos)
    changes.push({from: pos, to: pos, insert: prefix})
  }
  let escape = (table: SyntaxNode) => escapeAt(table.getChild("TableDelimiter")!.from)
  // A start both read leaves the rows to compare.
  let restart = (table: SyntaxNode) => {
    let header = lineStart(doc, table.from), headerEnd = lineEnd(doc, table.from), row = table.getChild("TableDelimiter")!
    let blank = header > 0 && doc[header - 2] != "\n" && !/^[ \t\r>]*$/.test(doc.slice(lineStart(doc, header - 1), header - 1))
    // The header keeps its markup, without indentation that could make
    // it code after a blank line. A header with no markers of its own,
    // lazy or with only quote marks and indentation to continue its
    // blocks, takes the indentation and markup of the delimiter row,
    // which stay in the table's blocks.
    let own = doc.slice(header, table.from)
    // The space after a list marker sets the item's content column, so
    // it stays.
    let markup = lines.lazy.has(header) || /^[ \t\r>]*$/.test(own) ? doc.slice(lineStart(doc, row.from), row.from)
      : /([-*+]|\d{1,9}[.)])[ \t]+$/.test(own) ? own : own.replace(/[ \t\r]+$/, "")
    let space = /[-*+.)]$/.test(markup) ? " " : ""
    let start = (blank ? blankPrefix(doc, table) : "") + markup + space + "x|x"
    if (doc.slice(header, headerEnd) != start || doc.slice(row.from, row.to) != "-|-")
      changes.push({from: row.from, to: row.to, insert: "-|-"}, {from: header, to: headerEnd, insert: start})
    // Upstream reads the lines before a heading underline as a heading,
    // so each line up to the next blank one or block start shaped like
    // one becomes a line
    // that starts the same kind of block, or none, and can't underline.
    // A line in the table or just after it changes only where the fork
    // reads it as GitHub's parser does, as a row or as the table's end.
    let after = lineEnd(doc, table.to) + 1
    for (let line = lineEnd(doc, row.to) + 1; line <= doc.length; line = lineEnd(doc, line) + 1) {
      let content = line + /^[ \t\r>]*/.exec(doc.slice(line))![0].length, end = lineEnd(doc, line), text = doc.slice(content, end)
      if (!text) break
      if (!/^(=+|-+)[ \t\r]*$/.test(text)) {
        // A block that starts past the table isn't in upstream's paragraph.
        if (line >= after && startsBlockOnLast(doc.slice(0, end))) break
        continue
      }
      if (line <= after && (line < after) == endsTable(table, doc, lines.lazy, line)) continue
      // A line indented as code for the fork may be an underline in
      // upstream's blocks, so it becomes text.
      let insert = lines.indented.has(line) ? "x" : /^(-[ \t\r]*){3,}$/.test(text) ? "***" : /^-[ \t\r]*$/.test(text) ? "*" : "x"
      changes.push({from: content, to: end, insert})
    }
  }
  for (let [from, table] of forkTables) {
    let other = upTables.get(from)
    if (!other) {
      if (onlyForkTable(fork, up, doc, lines, table) && !keepsHeldDefinitions(fork, up, doc, lines, table)) restart(table)
      continue
    }
    if (lazy.has(lineStart(doc, from)) && !sameBlock(table.parent, other.parent)) {
      restart(table)
      continue
    }
    let prefix = blankPrefix(doc, table), next = lineEnd(doc, table.to) + 1
    if (other.to > table.to && next <= doc.length && endsTable(table, doc, lazy, next)) blankBefore(next, prefix)
    let before = previousBlock(table)
    if (before?.name == "Paragraph" && before.to == lineStart(doc, from) - 1 && holdsDefinitions(fork, up, doc, lines, before))
      blankBefore(lineStart(doc, from), prefix)
  }
  for (let [from, table] of upTables)
    if (!forkTables.has(from) && onlyUpstreamTable(fork, doc, lines, table)) escape(table)
  for (let line = 0; line <= doc.length; line = lineEnd(doc, line) + 1)
    if (tableLine(forkTables, upTables, doc, line)) changes.push(...escapedBackslashPipes(doc, line))
  for (let tables of [forkTables, upTables]) for (let table of tables.values())
    for (let line = lineStart(doc, table.from); line < table.to; line = lineEnd(doc, line) + 1) changes.push(...escapedSpaces(doc, line))
  for (let line = lineEnd(doc, 0) + 1; line <= doc.length; line = lineEnd(doc, line) + 1)
    if (breaksAtHeader(fork, up, doc, line))
      for (let pos = line, end = lineEnd(doc, line); pos < end; pos++) {
        if (doc[pos] == "\\") pos++
        else if (doc[pos] == "|") escapeAt(pos)
      }
  return changes
}

// Whether the line at `line` is in a table of either tree, or is followed
// by a delimiter-shaped line.
function tableLine(forkTables: Map<number, SyntaxNode>, upTables: Map<number, SyntaxNode>, doc: string, line: number) {
  let end = lineEnd(doc, line)
  for (let tables of [forkTables, upTables]) for (let table of tables.values())
    if (table.from <= end && table.to >= line) return true
  return end < doc.length && delimiterShape.test(doc.slice(end + 1, lineEnd(doc, end + 1)).replace(/^[ \t\r>]*/, ""))
}

// Changes that take one backslash out of each even run of them before a
// pipe on the line at `line`. GitHub's parser escapes a pipe after any
// backslash, as the fork does, and upstream only after an unescaped one.
// With an odd run, all three escape the pipe.
function escapedBackslashPipes(doc: string, line: number): Change[] {
  let out: Change[] = [], text = doc.slice(line, lineEnd(doc, line))
  for (let match of text.matchAll(/(?<!\\)((?:\\\\)+)\|/g))
    out.push({from: line + match.index!, to: line + match.index! + 1, insert: ""})
  return out
}

// Changes that turn the last backslash of an odd run before a cell's
// trailing space into `!` on the line at `line`. Upstream's cell takes
// in the space after it; no backslash escapes a space.
function escapedSpaces(doc: string, line: number): Change[] {
  let out: Change[] = [], text = doc.slice(line, lineEnd(doc, line))
  for (let match of text.matchAll(/(?<!\\)(?:\\\\)*\\(?=[ \t\r]+(\||$))/g)) {
    let pos = line + match.index! + match[0].length - 1
    out.push({from: pos, to: pos + 1, insert: "!"})
  }
  return out
}

// Whether upstream ends a paragraph before the line at `line`, which
// it wouldn't without tables, and which has a delimiter-shaped line
// after it, though neither tree starts a
// table there, and the fork doesn't start a paragraph there in the
// blocks of the one before. GitHub ends a paragraph
// at a header line only for the table after it.
function breaksAtHeader(fork: Tree, up: Tree, doc: string, line: number) {
  let next = lineEnd(doc, line) + 1
  if (next > doc.length || !delimiterShape.test(doc.slice(next, lineEnd(doc, next)).replace(/^[ \t\r>]*/, ""))) return false
  let content = line + /^[ \t\r>]*/.exec(doc.slice(line))![0].length
  if (!hasPipe(doc.slice(content, lineEnd(doc, line))) || tableAt(fork, content) || tableAt(up, content))
    return false
  let plain = paragraphAt(upstreamWithoutTables.parse(doc) as any as Tree, line - 1, -1)
  if (plain && plain.to == line - 1) return false
  let before = paragraphAt(up, line - 1, -1), own = paragraphAt(fork, line - 1, -1), started = paragraphAt(fork, content)
  let breaks = own?.to == line - 1 && started?.from == content && sameBlock(own.parent, started.parent)
  return !!before && before.to == line - 1 && !breaks
}

const upstreamWithoutTables = upstream.parser.configure([upstream.TaskList, upstream.Strikethrough, upstream.Autolink])

function hasPipe(text: string) { return /(^|[^\\])\|/.test(text) }

function tableAt(tree: Tree, pos: number) {
  for (let node: SyntaxNode | null = tree.resolveInner(pos, 1); node; node = node.parent)
    if (node.name == "Table" && node.from == pos) return true
  return false
}

// The paragraph, or the task item's text, at `pos`.
function paragraphAt(tree: Tree, pos: number, side: -1 | 1 = 1, headings = false) {
  for (let node: SyntaxNode | null = tree.resolveInner(pos, side); node; node = node.parent)
    if (node.name == "Paragraph" || node.name == "Task" || headings && node.name.startsWith("SetextHeading")) return node
  return null
}

// Whether upstream reads link reference definitions that run on to the
// fork's paragraph, which ends at a table header, and the fork turns all
// of them into its text.
function holdsDefinitions(fork: Tree, up: Tree, doc: string, lines: LineReadings, paragraph: SyntaxNode) {
  let header = paragraph.to + 1, run = heldDefinitions(up, doc, lines, header)
  return !!run && paragraph.from <= run[0] && !keepsDefinitions(fork, run[0], header)
}

// Whether the fork keeps, as definitions, link reference definitions
// that GitHub's parser turns into the text of the paragraph a fork
// table's header ends.
function keepsHeldDefinitions(fork: Tree, up: Tree, doc: string, lines: LineReadings, table: SyntaxNode) {
  let header = lineStart(doc, table.from), start = paragraphStart(doc, table)
  let run = start == null ? null : heldDefinitions(up, doc, lines, header)
  return !!run && run[0] >= start! && keepsDefinitions(fork, run[0], header)
}

function keepsDefinitions(fork: Tree, from: number, to: number) {
  let kept = false
  fork.iterate({from, to, enter: node => { if (node.name == "LinkReference" && node.from >= from) kept = true }})
  return kept
}

// The link reference definitions upstream reads in a run up to the
// header line at `header`, from the start of the first to the end of
// the last, when a paragraph that ends at that header holds them:
// unless a heading underline after them fixes them.
function heldDefinitions(up: Tree, doc: string, lines: LineReadings, header: number): [number, number] | null {
  let first = -1, last = -1
  up.iterate({to: header, enter: node => {
    if (node.name != "LinkReference") return
    if (!/\n[ \t\r>]*\n/.test(doc.slice(node.from, header))) {
      if (first < 0) first = node.from
      last = node.to
    }
    return false
  }})
  if (first < 0) return null
  // A heading underline after them fixes them: a line shaped like one
  // that is neither lazy nor indented as code.
  let after = lineEnd(doc, last) + 1
  return lines.lazy.has(after) || lines.indented.has(after) ||
    !/^[ \t\r>]*(=+|-+)[ \t\r]*$/.test(doc.slice(after, lineEnd(doc, after))) ? [first, last] : null
}

// Where the paragraph that a fork table's header ends starts for
// GitHub's parser: at the fork's paragraph or link reference definition
// right before the header, or the definitions before that. Null when
// the header starts a paragraph.
function paragraphStart(doc: string, table: SyntaxNode) {
  let before = previousBlock(table)
  return before && (before.name == "Paragraph" || before.name == "LinkReference") &&
    lineEnd(doc, before.to) + 1 == lineStart(doc, table.from) ? withDefinitions(doc, before) : null
}

// Where a block's paragraph starts for GitHub's parser: at the first of
// the link reference definitions right before it, line after line,
// which start the same paragraph.
function withDefinitions(doc: string, block: SyntaxNode) {
  let start = block.from
  for (let prev = previousBlock(block); prev?.name == "LinkReference" && lineEnd(doc, prev.to) + 1 == lineStart(doc, start);
       prev = previousBlock(prev))
    start = prev.from
  return start
}

function sameBlock(a: SyntaxNode | null, b: SyntaxNode | null) {
  return a?.name == b?.name && a?.from == b?.from
}

function tablesOf(tree: Tree) {
  let out = new Map<number, SyntaxNode>()
  tree.iterate({enter: node => { if (node.name == "Table") out.set(node.from, node.node) }})
  return out
}

// Whether the fork reads a table where upstream doesn't for one of
// the reasons the fork fixes.
function onlyForkTable(fork: Tree, up: Tree, doc: string, lines: LineReadings, table: SyntaxNode) {
  let header = lineStart(doc, table.from), row = table.getChild("TableDelimiter")!
  let before = previousBlock(table), start = paragraphStart(doc, table)
  if (start != null && failedDelimiterRow(doc, lines, start, header - 1)) return false
  let endsParagraph = before?.name == "Paragraph" && before.to == header - 1
  let upReading = false
  for (let node: SyntaxNode | null = up.resolveInner(table.from, 1); node; node = node.parent)
    if (node.from == table.from && (node.name == "LinkReference" || node.name.startsWith("SetextHeading"))) upReading = true
  // GitHub's parser keeps the indentation of a lazy line.
  let headerText = doc.slice(lines.lazy.get(header) ?? table.from, lineEnd(doc, table.from))
  let rowText = doc.slice(row.from, row.to)
  let pipeless = !rowText.includes("|") || !hasPipe(headerText), oneColumn = /^\|[ \t\r]*:?-+:?[ \t\r]*$/.test(rowText)
  // Only a header that continues a paragraph can be its heading underline.
  let underlines = before?.name == "Paragraph" && before.to == header - 1 && !lines.lazy.has(header) && !lines.indented.has(header)
  return isTableStart(headerText, rowText, underlines) &&
    (endsParagraph || lines.lazy.has(header) || pipeless || oneColumn || upReading)
}

// Whether GitHub's parser reads a header line and delimiter row as a
// table: the row is a delimiter row with as many cells as the header,
// and a header that ends a paragraph isn't its heading underline.
function isTableStart(header: string, row: string, endsParagraph: boolean) {
  return delimiterShape.test(row.trim()) && cellCount(header) == cellCount(row.trim()) &&
    !(endsParagraph && /^[ \t\r]*(=+|-+)[ \t\r]*$/.test(header))
}

// The cells of a table row: the parts between unescaped pipes, without
// a pipe that starts the text or a trailing one. A lone pipe has none.
function cellCount(text: string) {
  let cells = text.trimEnd().split(/(?<!\\)\|/), leading = cells.length > 1 && !cells[0]
  if (leading) cells.shift()
  if (cells.length > (leading ? 0 : 1) && !cells[cells.length - 1].trim()) cells.pop()
  return cells.length
}

// Whether upstream reads a table where the fork doesn't for one of the
// reasons the fork fixes.
function onlyUpstreamTable(fork: Tree, doc: string, lines: LineReadings, table: SyntaxNode) {
  let row = table.getChild("TableDelimiter")!, rowLine = lineStart(doc, row.from)
  // A delimiter row that starts a list item, or a header in a definition.
  let block = false
  fork.iterate({enter: node => {
    if (node.name == "ListItem" && lineStart(doc, node.from) == rowLine ||
        node.name == "LinkReference" && node.from < table.from && node.to > table.from) block = true
    return !block
  }})
  if (block) return true
  // The header and delimiter row may be the text of the fork's heading.
  let paragraph = paragraphAt(fork, table.from, 1, true)
  if (!paragraph || paragraph.to < row.to) return false
  // GitHub's parser counts the indentation of a lazy header as a cell.
  let lazyHeader = lines.lazy.get(lineStart(doc, table.from))
  return lines.lazy.has(rowLine) || lines.indented.has(rowLine) ||
    failedDelimiterRow(doc, lines, withDefinitions(doc, paragraph), lineEnd(doc, table.from)) ||
    lazyHeader != null && cellCount(doc.slice(lazyHeader, lineEnd(doc, table.from))) != cellCount(doc.slice(row.from, row.to).trim())
}

// Whether a line of the paragraph from `from`, after its first and before `to`,
// neither lazy nor indented as code, has the shape of a delimiter row.
// Read as one, it made no table, and no table starts after it.
function failedDelimiterRow(doc: string, lines: LineReadings, from: number, to: number) {
  for (let start = lineEnd(doc, from) + 1; start < to; start = lineEnd(doc, start) + 1) {
    if (lines.lazy.has(start) || lines.indented.has(start)) continue
    let content = start + /^[ \t\r>]*/.exec(doc.slice(start))![0].length
    if (delimiterShape.test(doc.slice(content, lineEnd(doc, content)))) return true
  }
  return false
}

const delimiterShape = /^\|?([ \t\r]*:?-+:?[ \t\r]*\|)+([ \t\r]*:?-+:?[ \t\r]*)?$|^\|[ \t\r]*:?-+:?[ \t\r]*$|^(:-+:?|-+:)[ \t\r]*$/

// Whether GitHub's parser ends a table before the line at `pos`, in or
// after it: the line is lazy, blank, has no cells, leaves the table's
// blocks, or starts a block. A table isn't a paragraph, so any block
// start ends it, but a link reference definition, which can only start
// a paragraph, doesn't. commonmark.js judges the start, with each line
// of the table made a thematic break so no paragraph runs on.
function endsTable(table: SyntaxNode, doc: string, lazy: ReadonlyMap<number, number>, pos: number) {
  if (lazy.has(pos)) return true
  let end = lineEnd(doc, pos), text = doc.slice(pos, end)
  if (/^[ \t\r>]*\|?[ \t\r]*$/.test(text)) return true
  let rows: SyntaxNode[] = []
  for (let row = table.firstChild; row && row.from < pos; row = row.nextSibling)
    if (/^Table(Header|Delimiter|Row)$/.test(row.name)) rows.push(row)
  let breaks = doc.slice(0, end)
  // A lazy header line takes the delimiter row's markup, so its break
  // stays in the table's blocks.
  let markup = rows.length > 1 ? doc.slice(lineStart(doc, rows[1].from), rows[1].from) : ""
  for (let row of rows.reverse()) {
    let start = lineStart(breaks, row.from), own = !lazy.has(start)
    breaks = breaks.slice(0, own ? row.from : start) + (own ? "" : markup) + "___" + breaks.slice(lineEnd(breaks, row.from))
  }
  return startsBlockOnLast(breaks)
}

// Whether commonmark.js starts a block on the last line of `text`: one
// that isn't a paragraph, or a paragraph outside the blocks the line
// before ends in.
function startsBlockOnLast(text: string) {
  let line = text.split("\n").length, walker = new commonmark.Parser().parse(text).walker(), event
  let first: any = null, before: any = null
  while (event = walker.next()) {
    let node = event.node
    if (!event.entering || !node.sourcepos || node.type == "document") continue
    if (!first && node.sourcepos[0][0] == line) first = node
    if (node.sourcepos[1][0] == line - 1) before = node
  }
  return !!first && (first.type != "paragraph" || first.parent != before?.parent)
}

// Whether a fork table that starts from `from` to `to` takes a line
// GitHub's parser ends it before, or ends before a line it takes.
function tableEndsElsewhere(config: OracleConfig, doc: string, fork: Tree, from: number, to: number) {
  let tables = [...tablesOf(fork)].filter(([start]) => start >= from && start < to)
  if (!tables.length) return false
  let {lazy} = lineReadings(config, doc)
  for (let [, table] of tables) {
    for (let row = table.getChild("TableRow"); row; row = row.nextSibling)
      if (row.name == "TableRow" && endsTable(table, doc, lazy, lineStart(doc, row.from))) return true
    let next = lineEnd(doc, table.to) + 1
    if (next <= doc.length && !endsTable(table, doc, lazy, next)) return true
  }
  return false
}

// The block before a table in the same parent, skipping its markup.
function previousBlock(node: SyntaxNode) {
  let before = node.prevSibling
  while (before && /Mark$/.test(before.name)) before = before.prevSibling
  return before
}

// A blank line in the blocks of a table's delimiter row.
function blankPrefix(doc: string, table: SyntaxNode) {
  let row = table.getChild("TableDelimiter")!
  return doc.slice(lineStart(doc, row.from), row.from).replace(/[ \t\r]+$/, "") + "\n"
}

// The starts of the lines after a paragraph's first that the fork reads
// as lazy continuation lines, and those it reads as indented as code.
// Only watching checks see them: the end-of-leaf check every line not
// indented as code, the leaf parser the others until a table takes the
// leaf.
// The lazy lines, by their start, with where their text starts after
// the markup of the blocks they continue; and the lines indented as code.
interface LineReadings { lazy: Map<number, number>, indented: Set<number> }

function lineReadings(config: OracleConfig, doc: string): LineReadings {
  let watching = lineWatchers.get(config.fork)
  if (!watching) {
    let readings: LineReadings = {lazy: new Map, indented: new Set}
    // `Line.depth`, the number of blocks the line continues, `Line.codeIndented`,
    // `BlockContext.line` and `BlockContext.stack` are internal. A line's depth leaves out the
    // blocks it opens, so it's lazy only when the first block it doesn't
    // continue started before it.
    let watch = (cx: BlockContext, line: Line) => {
      let depth = (line as any).depth
      if (depth < cx.depth && (cx as any).stack[depth].from < cx.lineStart)
        readings.lazy.set(cx.lineStart, cx.lineStart + line.basePos)
      if ((line as any).codeIndented) readings.indented.add(cx.lineStart)
      return false
    }
    let watcher = {nextLine: watch, finish: () => false}
    // A line that ends a leaf may start the next one, so `leaf` reads it.
    // A leaf can also start on an earlier line, as the rest of a
    // paragraph after a definition, while the current line hasn't
    // opened its blocks yet.
    let leaf = (cx: BlockContext, leaf: LeafBlock) => {
      if (leaf.start >= cx.lineStart) watch(cx, (cx as any).line)
      return watcher
    }
    let parser = config.fork.configure({parseBlock: [{
      name: "WatchLines", leaf, endLeaf: watch, before: "LinkReference"
    }]})
    lineWatchers.set(config.fork, watching = {readings, parser})
  }
  watching.readings.lazy.clear()
  watching.readings.indented.clear()
  watching.parser.parse(doc)
  return {lazy: new Map(watching.readings.lazy), indented: new Set(watching.readings.indented)}
}

const lineWatchers = new WeakMap<MarkdownParser, {readings: LineReadings, parser: MarkdownParser}>()

function lineStart(doc: string, pos: number) { return doc.lastIndexOf("\n", pos - 1) + 1 }

function lineEnd(doc: string, pos: number) {
  let end = doc.indexOf("\n", pos)
  return end < 0 ? doc.length : end
}

/// The ranges of the links and images that one tree has and the other
/// doesn't, joined where they overlap, whose text alone commonmark.js
/// reads as the fork does and not as upstream does.
export function fixedLinks(fork: Tree, up: Tree, doc: string) {
  let links = (tree: Tree) => {
    let out: Span[] = []
    tree.iterate({enter: node => { if (node.name == "Link" || node.name == "Image") out.push({from: node.from, to: node.to}) }})
    return out
  }
  return fixedLinkSpans(links(fork), links(up), doc)
}

interface Span { from: number, to: number }

// `fixedLinks` for the ranges of the links in two parses of `doc`, at
// positions `offset` past its start.
function fixedLinkSpans(fork: readonly Span[], up: readonly Span[], doc: string, offset = 0) {
  let key = (l: Span) => `${l.from}-${l.to}`
  let fKeys = new Set(fork.map(key)), uKeys = new Set(up.map(key))
  let differing = [...fork.filter(l => !uKeys.has(key(l))), ...up.filter(l => !fKeys.has(key(l)))].sort((a, b) => a.from - b.from)
  let joined: Span[] = []
  for (let link of differing) {
    let last = joined[joined.length - 1]
    if (last && link.from < last.to) last.to = Math.max(last.to, link.to)
    else joined.push({from: link.from, to: link.to})
  }
  return joined.filter(link => fixesCommonMarkBug(doc.slice(link.from - offset, link.to - offset)))
}

// Spaces up to the same column for the tabs among the container
// markers of each line that has a tab after a quote marker. Upstream
// reads such a tab as indentation, where the fork takes one column of
// it as the marker's space, as CommonMark does, which moves the blocks
// and positions inside the quote.
function tabsToSpaces(doc: string) {
  let changes: Change[] = []
  for (let lineStart = 0; lineStart <= doc.length;) {
    let end = doc.indexOf("\n", lineStart)
    if (end < 0) end = doc.length
    let prefix = containerPrefix.exec(doc.slice(lineStart, end))![0]
    if (prefix.includes(">\t")) for (let i = 0, column = 0; i < prefix.length; i++) {
      if (prefix[i] != "\t") { column++; continue }
      let width = 4 - column % 4
      changes.push({from: lineStart + i, to: lineStart + i + 1, insert: " ".repeat(width)})
      column += width
    }
    lineStart = end + 1
  }
  return changes
}

/// The first difference between the fork's and upstream's parse of
/// `doc` that no fixed upstream bug explains, or null. The bugs with a
/// known trigger are taken out of the document first, and the rest
/// must each be confirmed by commonmark.js. A table the fork ends where
/// GitHub's parser doesn't is reported whatever upstream does, since
/// upstream's table bodies have bugs of their own.
export function unexplainedDifference(config: OracleConfig, doc: string) {
  let fork = config.fork.parse(doc)
  if (tableEndsElsewhere(config, doc, fork, 0, doc.length + 1)) return "a table ends where GitHub's parser doesn't end it"
  let split = splitParagraph(fork, doc)
  if (split != null) return `${split}: a paragraph ends where no block starts`
  let cell = cellDifference(config, doc, fork)
  if (cell) return cell
  let clean = withoutFixedBugs(config, doc)
  if (clean == null) return unconfirmed(config, doc)
  let left = unconfirmed(config, clean)
  return left && `${left}, with fixed upstream bugs taken out: ${JSON.stringify(clean)}`
}

// The cells with text in a row, as GitHub's parser splits it: at each
// pipe after no backslash, trimmed of spaces and tabs only.
function githubCells(row: string) {
  return row.split(/(?<!\\)\|/).map(cell => cell.replace(/^[ \t\r]+|[ \t\r]+$/g, "")).filter(cell => cell)
}

// Where the fork starts a paragraph on the line after another one in
// the same block, or null. Only a block start ends a paragraph, and a
// table header that ends one starts a table.
function splitParagraph(fork: Tree, doc: string): number | null {
  let found: number | null = null
  fork.iterate({enter: node => {
    if (found != null) return false
    let before = node.name == "Paragraph" ? previousBlock(node.node) : null
    if (before?.name == "Paragraph" && lineEnd(doc, before.to) + 1 == lineStart(doc, node.from)) found = node.from
    return undefined
  }})
  return found
}

// The first table row of the fork whose cells or pipe nodes aren't
// GitHub's, or cell
// whose text, in a paragraph, has a difference the oracle can't explain. Comparing trees can't judge a
// cell: upstream may have no table there, and the table fixes rewrite
// headers. A paragraph `x ` starts reads the cell's first character
// after a space, as the start of a cell is read.
function cellDifference(config: OracleConfig, doc: string, fork: Tree): string | null {
  for (let table of tablesOf(fork).values()) for (let row = table.firstChild; row; row = row.nextSibling) {
    if (row.name != "TableHeader" && row.name != "TableRow") continue
    let pipes = row.getChildren("TableDelimiter").map(pipe => pipe.from - row.from).join()
    let rowText = doc.slice(row.from, row.to)
    if (pipes != [...rowText.matchAll(/(?<!\\)\|/g)].map(match => match.index).join())
      return `${row.from}-${row.to}: the row's pipe nodes aren't at its pipes`
    let cells = row.getChildren("TableCell").map(cell => doc.slice(cell.from, cell.to))
    if (cells.join("|") != githubCells(doc.slice(row.from, row.to)).join("|"))
      return `${row.from}-${row.to}: the row's cells differ from GitHub's: ${JSON.stringify(cells)}`
    for (let cell = row.firstChild; cell; cell = cell.nextSibling) {
      if (cell.name != "TableCell") continue
      let text = "x " + doc.slice(cell.from, cell.to), left = unexplainedDifference(config, text)
      if (left) return `${cell.from}-${cell.to}: in the cell's text as a paragraph, ${JSON.stringify(text)}: ${left}`
    }
  }
  return null
}

// The first stretch where the fork and upstream differ and
// commonmark.js doesn't confirm the fork's reading, or null.
function unconfirmed(config: OracleConfig, doc: string) {
  let fork = config.fork.parse(doc), up = config.upstream.parse(doc) as any as Tree
  let stretches: Stretch[] = []
  differingStretches(fork.topNode, up.topNode, doc, stretches)
  for (let {texts, detail} of stretches)
    if (!texts.some(([from, to]) => confirmsFork(config, doc, fork, up, from, to))) return detail
  return null
}

// Where two trees differ, with the ranges of text to judge it on: for
// a stretch of inline nodes, their own text, then the lines from the
// start of the top-level block they are in to the end of their leaf
// block. For a stretch of blocks, the lines from the start of the
// top-level block it is in, or of the top-level block before it when
// both trees parse that alike, since it can decide how the stretch
// parses, and at the top level also those from the start of the run
// of stretches it is in, which can end where a fix ends a block, and
// last the whole top-level block.
interface Stretch { texts: [number, number][], detail: string }

const containers = new Set(["Document", "Blockquote", "BulletList", "OrderedList", "ListItem"])

// Aligns the children of two nodes that cover the same range, and
// collects the stretches where they differ, down to the smallest.
// `top` and `leaf` are the top-level and leaf block the nodes are in.
function differingStretches(fork: SyntaxNode, up: SyntaxNode, doc: string, out: Stretch[],
                            top: SyntaxNode | null = null, leaf: SyntaxNode | null = null) {
  let f = children(fork), u = children(up), i = 0, j = 0, alike: SyntaxNode | null = null
  // Where a run of stretches with no node both trees parse alike
  // between them starts: at the node before the first, when both parse
  // it alike.
  let before: number | null = null
  while (i < f.length || j < u.length) {
    if (i < f.length && j < u.length && sameNode(f[i], u[j])) {
      let differs = !!nodeDifference(f[i], u[j])
      if (differs) differingStretches(f[i], u[j], doc, out, top || f[i], leaf || (containers.has(f[i].name) ? null : f[i]))
      alike = differs ? null : f[i]
      if (!differs) before = null
      i++; j++
      continue
    }
    let first = i < f.length ? f[i] : null, other = j < u.length ? u[j] : null
    let from = Math.min(first ? first.from : doc.length, other ? other.from : doc.length), to = from
    for (let grew = true; grew;) {
      grew = false
      for (; i < f.length && (f[i].from < to || f[i].from == from); i++, grew = true) to = Math.max(to, f[i].to)
      for (; j < u.length && (u[j].from < to || u[j].from == from); j++, grew = true) to = Math.max(to, u[j].to)
    }
    let detail = `${from}-${to}: ${first ? first.name : "none"} vs ${other ? other.name : "none"}`
    let end = Math.max(to, leaf ? leaf.to : to)
    let lines = wholeLines(doc, top ? top.from : alike ? alike.from : from, end)
    let texts: [number, number][] = leaf ? [[from, to], lines] : [lines]
    if (!top && before != null) texts.push(wholeLines(doc, before, end))
    // An excerpt that cuts the top-level block short can end it where
    // the full text doesn't, so the whole block is judged too.
    if (top && top.to > end) texts.push(wholeLines(doc, top.from, top.to))
    out.push({texts, detail})
    if (before == null) before = alike ? alike.from : from
    alike = null
  }
}

function wholeLines(doc: string, from: number, to: number): [number, number] {
  let end = doc.indexOf("\n", to)
  return [doc.lastIndexOf("\n", from - 1) + 1, end < 0 ? doc.length : end]
}

// Whether commonmark.js confirms the fork's reading of the text from
// `from` to `to` in `doc`, where the trees `fork` and `up` differ. The
// parsers must differ on that text alone as they do on it in `doc`.
// The check runs the base parsers, so in an extended configuration
// both parsers must read the text as the base parsers do, but for what
// the extensions add: blocks may change only next to an extension's
// block, and the inline nodes of each paragraph must differ between
// the two as the base parsers' do on its text.
function confirmsFork(config: OracleConfig, doc: string, fork: Tree, up: Tree, from: number, to: number) {
  let text = doc.slice(from, to)
  if (headerAfterDefinitions(fork, up, doc, from, to) || tablesEndApart(fork, up, from, to) ||
      missedTable(config, doc, fork, from, to) || tableEndsElsewhere(config, doc, fork, from, to)) return false
  if (!fixesCommonMarkBug(text)) return false
  let differing = differingRecords(fork, up, from, to)
  if (differing.some(record => inTable(fork, up, record.from + from, record.to + from))) return false
  let configFork = config.fork.parse(text), configUp = config.upstream.parse(text) as any as Tree
  if (!same(differingRecords(configFork, configUp), differing)) return false
  if (config.fork == parser && config.upstream == upstream.parser) return true
  let pair: InlinePair = {fork: config.fork, up: config.upstream as any}
  return blocksFollowBase(configFork, parser.parse(text), text) &&
    blocksFollowBase(configUp, upstream.parser.parse(text) as any, text) &&
    inlineFollowsBase(configFork, config.fork, text, pair) && inlineFollowsBase(configUp, config.upstream as any, text, pair)
}

// Whether `tree`, from an extended configuration, has the blocks
// `base`, the base parser's tree, has, but next to its extension
// blocks, which may take lines from them. Only space and quote marks
// may come between such a block and an extension block.
// Whether both trees have a table starting at the same place that holds
// `from`-`to`. commonmark.js has no tables, so it can't confirm what
// differs in one.
function inTable(fork: Tree, up: Tree, from: number, to: number) {
  let upTables = tablesOf(up)
  return [...tablesOf(fork)].some(([start, table]) => {
    let other = upTables.get(start)
    return !!other && Math.min(table.from, other.from) <= from && Math.max(table.to, other.to) >= to
  })
}

// Whether a table both trees start in `from`-`to` ends in different
// places. Where a table ends is for the table fixes to explain.
function tablesEndApart(fork: Tree, up: Tree, from: number, to: number) {
  let upTables = tablesOf(up)
  for (let [start, table] of tablesOf(fork)) {
    let other = upTables.get(start)
    if (start >= from && start < to && other && other.to != table.to) return true
  }
  return false
}

// Whether a paragraph of the fork in the text from `from` to `to` has
// a header line and delimiter row GitHub's parser reads as a table,
// with no line before the delimiter row shaped like one, which made no
// table. commonmark.js,
// without tables, can't confirm the paragraph.
function missedTable(config: OracleConfig, doc: string, fork: Tree, from: number, to: number) {
  if (!(config.upstream as any as MarkdownParser).nodeSet.types.some(type => type.name == "Table")) return false
  let lines = lineReadings(config, doc), found = false
  fork.iterate({from, to, enter: node => {
    if (found || node.name != "Paragraph") return !found
    let content = (line: number) => doc.slice(lines.lazy.get(line) ??
      (line < node.from ? node.from : line + /^[ \t\r>]*/.exec(doc.slice(line))![0].length), lineEnd(doc, line))
    for (let row = lineEnd(doc, node.from) + 1; row < node.to; row = lineEnd(doc, row) + 1) {
      let header = lineStart(doc, row - 1)
      if (lines.lazy.has(row) || lines.indented.has(row)) continue
      if (isTableStart(content(header), content(row), false) && !failedDelimiterRow(doc, lines, withDefinitions(doc, node.node), row))
        found = true
    }
    return false
  }})
  return found
}

// Whether a table header of the fork in or right after `from`-`to` ends a
// paragraph that follows upstream's link reference definitions with no
// blank line between. The header can turn those into paragraph text,
// which commonmark.js, without tables, can't confirm.
function headerAfterDefinitions(fork: Tree, up: Tree, doc: string, from: number, to: number) {
  let headers = [...tablesOf(fork).values()].filter(table => {
    let before = previousBlock(table)
    return before?.name == "Paragraph" && before.to == lineStart(doc, table.from) - 1
  }).map(table => lineStart(doc, table.from)).filter(header => header >= from && header <= lineEnd(doc, to) + 1)
  let found = false
  up.iterate({from, to, enter: node => {
    if (node.name == "LinkReference")
      found ||= headers.some(header => header > node.to && !/\n[ \t\r>]*\n/.test(doc.slice(node.to, header)))
    return !found
  }})
  return found
}

function blocksFollowBase(tree: Tree, base: Tree, text: string) {
  let extensionBlocks: SyntaxNode[] = []
  tree.iterate({enter: node => {
    if (node.node.parent && containers.has(node.node.parent.name) && !baseBlocks.has(node.name)) extensionBlocks.push(node.node)
  }})
  let gap = (from: number, to: number) => from >= to || /^[\s>]*$/.test(text.slice(from, to))
  let touches = (r: {from: number, to: number}, block: {from: number, to: number}) =>
    gap(r.to, block.from) && gap(block.to, r.from) || r.from < block.to && block.from < r.to
  // A block next to an extension block, or next to a block that is, can
  // differ with it: lazy lines an extension block ends start blocks of
  // their own after it.
  let left = differingRecords(tree, base).filter(r => baseBlocks.has(r.name)), reached: {from: number, to: number}[] = extensionBlocks
  for (let size = -1; left.length && size != left.length;) {
    size = left.length
    let next = left.filter(r => !reached.some(block => touches(r, block)))
    reached = reached.concat(left.filter(r => !next.includes(r)))
    left = next
  }
  return !left.length
}

interface InlinePair { fork: InlineParser, up: InlineParser }

// Whether each paragraph in `tree`, from `own`, holds the inline nodes
// `own` finds in its text, and the fork's and upstream's inline
// parsers in the configuration of `pair` differ on that text only
// where the base parsers do, so that the extensions parse the
// paragraphs a fix reshapes as they parse any other. An extension can
// take the text of a difference, so not all of those need to show,
// and the nodes inside one may differ with it.
function inlineFollowsBase(tree: Tree, own: InlineParser, text: string, pair: InlinePair) {
  let follows = true
  tree.iterate({enter: node => {
    if (!follows) return false
    if (containers.has(node.name)) return
    if (node.name != "Paragraph") return false
    let content = paragraphText(node.node, text), compared = withoutTakenBackticks(content, node.from, pair)
    let differ = (a: InlineParser, b: InlineParser) => inlineDifference(a.parseInline(compared, node.from), a,
                                                                       b.parseInline(compared, node.from), b)
    let inTree: any[] = []
    for (let child = node.node.firstChild; child; child = child.nextSibling) if (child.name != "QuoteMark") inTree.push(asElement(child, own))
    let found = differ(pair.fork, pair.up), base = differ(parser, upstream.parser as any)
    let fixed = fixedLinkRecords(pair, compared, node.from)
    follows = !inlineDifference(inTree, own, own.parseInline(content, node.from), own).length &&
      within(found.filter(record => !fixed.has(record)), base, extension)
    return false
  }})
  return follows
}

// The records, as `inlineDifference` writes them, of the links and
// images in the fork's and upstream's parses of `text` that `fixedLinks`
// would excuse there, and of upstream's that refer to an invalid label,
// and of the nodes in them. Where a fix splits off text in which an
// extension takes a bracket, such a link can show in that text and
// nowhere in the whole document.
function fixedLinkRecords(pair: InlinePair, text: string, offset: number) {
  let parses: [InlineParser, readonly any[], string][] = [
    [pair.fork, pair.fork.parseInline(text, offset), "+"], [pair.up, pair.up.parseInline(text, offset), "-"]]
  let isLink = (names: InlineParser, element: any) => /^(Link|Image)$/.test(names.nodeSet.types[element.type].name)
  let links = ([names, elements]: [InlineParser, readonly any[], string]) => {
    let out: Span[] = []
    let walk = (elements: readonly any[]) => {
      for (let element of elements) { if (isLink(names, element)) out.push(element); walk(element.children) }
    }
    walk(elements)
    return out
  }
  let fixed = fixedLinkSpans(links(parses[0]), links(parses[1]), text, offset), records = new Set<string>()
  for (let [names, elements, sign] of parses) {
    let add = (element: any) => {
      records.add(`${sign}${names.nodeSet.types[element.type].name} ${element.from}-${element.to}`)
      for (let child of element.children) add(child)
    }
    let walk = (elements: readonly any[]) => {
      for (let element of elements) {
        let marks = element.children.map((child: any) => ({name: names.nodeSet.types[child.type].name, from: child.from, to: child.to}))
        if (isLink(names, element) && (fixed.some(span => span.from <= element.from && element.to <= span.to) ||
                                       sign == "-" && refersToInvalidLabel(marks, text, offset))) add(element)
        else walk(element.children)
      }
    }
    walk(elements)
  }
  return records
}

// `content` with the backticks `takenBackticks` would find in it, read by
// the inline parsers of `pair`, made plain text. A block fix can split
// off text in which only the fork's element before a code span is the
// same in both trees, so the trees don't show the taken backtick.
function withoutTakenBackticks(content: string, offset: number, pair: InlinePair) {
  let name = (parser: InlineParser, element: any) => parser.nodeSet.types[element.type].name
  let inUp = new Set<string>()
  let collect = (elements: readonly any[]) => {
    for (let element of elements) { inUp.add(`${name(pair.up, element)} ${element.from}-${element.to}`); collect(element.children) }
  }
  collect(pair.up.parseInline(content, offset))
  let out = content.split("")
  let check = (elements: readonly any[]) => {
    for (let i = 0; i < elements.length; i++) {
      let element = elements[i], before = elements[i - 1]
      if (before && name(pair.fork, element) == "InlineCode" && content[element.from - offset - 1] == "`" &&
          before.to == element.from && inUp.has(`${name(pair.fork, before)} ${before.from}-${before.to}`))
        out[element.from - offset - 1] = "!"
      check(element.children)
    }
  }
  check(pair.fork.parseInline(content, offset))
  return out.join("")
}

// Whether every record of `some` is in `all`, as often as there, or
// lies inside the range of one. A record for which `taker` holds may
// instead overlap one.
function within(some: readonly string[], all: readonly string[], taker: (record: string) => boolean = () => false) {
  let left = new Map<string, number>()
  for (let record of all) left.set(record, (left.get(record) ?? 0) + 1)
  let ranges = all.map(range)
  return some.every(record => {
    let n = left.get(record) ?? 0, [from, to] = range(record), takes = taker(record)
    left.set(record, n - 1)
    return n > 0 || ranges.some(([f, t]) => takes ? f < to && from < t : f <= from && to <= t)
  })
}

// Whether a record is of a node an extension adds. Its delimiters can
// take the text of a difference and so reach past it.
function extension(record: string) {
  let name = /^[+-](\S+)/.exec(record)![1]
  return !parser.nodeSet.types.some(type => type.name == name)
}

function range(record: string) {
  let [, from, to] = /(\d+)-(\d+)$/.exec(record)!
  return [+from, +to]
}

// A syntax node as an inline element of `parser`'s, quote marks left
// out.
function asElement(node: SyntaxNode, parser: InlineParser): any {
  let children: any[] = []
  for (let child = node.firstChild; child; child = child.nextSibling)
    if (child.name != "QuoteMark") children.push(asElement(child, parser))
  return {type: parser.nodeSet.types.findIndex(type => type.name == node.name), from: node.from, to: node.to, children}
}

// A paragraph's text as the inline parser sees it, with quote marks
// blanked.
function paragraphText(node: SyntaxNode, text: string) {
  let content = text.slice(node.from, node.to)
  node.toTree().iterate({enter: mark => {
    if (mark.name == "QuoteMark") content = content.slice(0, mark.from) + " ".repeat(mark.to - mark.from) + content.slice(mark.to)
  }})
  return content
}

// The inline nodes only `a` has, marked `+`, and only `b` has, marked
// `-`, sorted.
function inlineDifference(a: readonly any[], aParser: InlineParser, b: readonly any[], bParser: InlineParser) {
  let count = new Map<string, number>()
  let add = (elements: readonly any[], names: InlineParser, n: number) => {
    for (let element of elements) {
      let record = `${names.nodeSet.types[element.type].name} ${element.from}-${element.to}`
      count.set(record, (count.get(record) ?? 0) + n)
      add(element.children, names, n)
    }
  }
  add(a, aParser, 1)
  add(b, bParser, -1)
  let out: string[] = []
  for (let [record, n] of count) for (let k = 0; k < Math.abs(n); k++) out.push((n > 0 ? "+" : "-") + record)
  return out.sort()
}

// The base parser's block nodes and their marks.
const baseBlocks = new Set([
  "Document", "CodeBlock", "FencedCode", "Blockquote", "HorizontalRule", "BulletList", "OrderedList", "ListItem",
  "ATXHeading1", "ATXHeading2", "ATXHeading3", "ATXHeading4", "ATXHeading5", "ATXHeading6", "SetextHeading1",
  "SetextHeading2", "HTMLBlock", "LinkReference", "Paragraph", "CommentBlock", "ProcessingInstructionBlock",
  "HeaderMark", "QuoteMark", "ListMark", "CodeText", "CodeInfo"
])

interface InlineParser {
  parseInline(text: string, offset: number): readonly any[]
  nodeSet: {types: readonly {name: string}[]}
}

interface DifferingRecord { key: string, name: string, from: number, to: number }

// The nodes within `from` to `to` that only the fork's tree has,
// marked `+`, and those only upstream's has, marked `-`, at positions
// from `from`, sorted.
function differingRecords(fork: Tree, up: Tree, from = 0, to = fork.length) {
  let count = new Map<string, {record: DifferingRecord, n: number}>()
  let add = (tree: Tree, n: number) => tree.iterate({from, to, enter: node => {
    if (node.from < from || node.to > to) return
    let key = `${node.name} ${node.from - from}-${node.to - from}`, found = count.get(key)
    if (found) found.n += n
    else count.set(key, {record: {key, name: node.name, from: node.from - from, to: node.to - from}, n})
  }})
  add(fork, 1)
  add(up, -1)
  let out: DifferingRecord[] = []
  for (let {record, n} of count.values())
    for (let k = 0; k < Math.abs(n); k++) out.push({...record, key: (n > 0 ? "+" : "-") + record.key})
  return out.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
}

const same = (a: readonly DifferingRecord[], b: readonly DifferingRecord[]) =>
  a.length == b.length && a.every((x, i) => x.key == b[i].key)

function children(node: SyntaxNode) {
  let out: SyntaxNode[] = []
  for (let child = node.firstChild; child; child = child.nextSibling) out.push(child)
  return out
}

function sameNode(a: SyntaxNode, b: SyntaxNode) {
  return a.name == b.name && a.from == b.from && a.to == b.to
}
