import {lineLocalEnd, restartsLeaf} from "./blocks"
import {continuesAllBlocks, startsBlock} from "./blockstarts"
import type {BlockContext} from "./blockcontext"
import type {LeafBlockParser, MarkdownConfig} from "./config"
import type {Element} from "./elements"
import {Punctuation} from "./inline"
import type {InlineContext} from "./inlinecontext"
import {triggeredBy} from "./inlinedispatch"
import {type LeafBlock, underlinesLeaf} from "./leafblocks"
import {type Line, space} from "./line"
import {tags as t} from "@lezer/highlight"

const StrikethroughDelim = {resolve: "Strikethrough", mark: "StrikethroughMark"}

/// An extension that implements
/// [GFM-style](https://github.github.com/gfm/#strikethrough-extension-)
/// Strikethrough syntax using `~~` delimiters.
export const Strikethrough: MarkdownConfig = {
  defineNodes: [{
    name: "Strikethrough",
    style: {"Strikethrough/...": t.strikethrough}
  }, {
    name: "StrikethroughMark",
    style: t.processingInstruction
  }],
  parseInline: [{
    name: "Strikethrough",
    parse: triggeredBy("~", (cx, next, pos) => {
      if (next != 126 /* '~' */ || cx.char(pos + 1) != 126 || cx.char(pos + 2) == 126) return -1
      let before = cx.slice(pos - 1, pos), after = cx.slice(pos + 2, pos + 3)
      let sBefore = /\s|^$/.test(before), sAfter = /\s|^$/.test(after)
      let pBefore = Punctuation.test(before), pAfter = Punctuation.test(after)
      return cx.addDelimiter(StrikethroughDelim, pos, pos + 2,
                             !sAfter && (!pAfter || sBefore || pBefore),
                             !sBefore && (!pBefore || sAfter || pAfter))
    }),
    after: "Emphasis"
  }]
}

// Parse a line as a table row and return the row count. When `elts`
// is given, push syntax elements for the content onto it.
function parseRow(cx: BlockContext, line: string, startI = 0, elts?: Element[], offset = 0) {
  let count = 0, first = true, cellStart = -1, cellEnd = -1
  let parseCell = () => {
    elts!.push(cx.elt("TableCell", offset + cellStart, offset + cellEnd,
                     cx.parser.parseInline(line.slice(cellStart, cellEnd), offset + cellStart)))
  }

  for (let i = startI; i < line.length; i++) {
    let next = line.charCodeAt(i)
    // GitHub's parser escapes a pipe after any backslash, even one that is
    // itself escaped.
    if (next == 124 /* '|' */ && line.charCodeAt(i - 1) != 92 /* '\\' */) {
      if (!first || cellStart > -1) count++
      first = false
      if (elts) {
        if (cellStart > -1) parseCell()
        elts.push(cx.elt("TableDelimiter", i + offset, i + offset + 1))
      }
      cellStart = cellEnd = -1
    } else if (!space(next)) {
      if (cellStart < 0) cellStart = i
      cellEnd = i + 1
    }
  }
  if (cellStart > -1) {
    count++
    if (elts) parseCell()
  }
  return count
}

// A delimiter row with only a leading pipe, or none, has one column. A
// colon tells one without pipes from a heading underline or a thematic
// break.
const delimiterLine = /^\|?(\s*:?-+:?\s*\|)+(\s*:?-+:?\s*)?$|^\|\s*:?-+:?\s*$|^(:-+:?|-+:)\s*$/

// Whether a line's content, after its container markup, is a
// delimiter row.
function isDelimiterRow(content: string) {
  let first = content.charCodeAt(0)
  return (first == 45 || first == 58 || first == 124 /* '-:|' */) && delimiterLine.test(content)
}

// Whether a line can be a delimiter row, as a check on its raw text
// that is cheaper than reading the line through its blocks.
const delimiterShaped = /^[\s>]*[-:|][-:|\s]*$/

// Whether a line that continues every block it is in is a delimiter
// row.
function isDelimiterLine(line: Line) {
  return !line.codeIndented && isDelimiterRow(line.text.slice(line.pos))
}

// The cells of a header line. On a lazy line, GitHub's parser keeps the
// indentation, and indentation before a leading pipe is a cell. A line's
// depth leaves out the blocks it opens, so a line is lazy only when the
// first block it doesn't continue started before it.
function headerCells(cx: BlockContext, line: Line) {
  let lazy = line.depth < cx.depth && cx.stack[line.depth].from < cx.lineStart
  let cells = parseRow(cx, line.text, line.pos)
  return lazy && line.pos > line.basePos && line.next == 124 /* '|' */ ? cells + 1 : cells
}

class TableParser implements LeafBlockParser {
  // Null means we haven't seen the second line yet, false means this
  // isn't a table, and an array means this is a table and we've
  // parsed the given rows so far.
  rows: false | null | Element[] = null
  // Whether a delimiter row that made no table was read after the
  // paragraph's first line. No table starts in the paragraph after
  // that one, as in GitHub's parser. The part of the paragraph before
  // a link reference definition counts.
  blocked: boolean

  // The header's cells, when the leaf starts on the current line, which
  // is its header line.
  constructor(previous: LeafBlock | null, readonly headerCells: number | null) {
    let before = previous?.parsers.find(p => p instanceof TableParser) as TableParser | undefined
    this.blocked = !!before?.blocked
  }

  nextLine(cx: BlockContext, line: Line, leaf: LeafBlock) {
    // A lazy continuation line is paragraph text, which can't be part
    // of a table.
    let lazy = !continuesAllBlocks(cx, line)
    if (this.rows == null) { // Second line
      this.rows = false
      if (!lazy && !this.blocked && isDelimiterLine(line)) {
        let firstRow: Element[] = [], firstCount = parseRow(cx, leaf.content, 0, firstRow, leaf.start)
        if ((this.headerCells ?? firstCount) == parseRow(cx, line.text, line.pos)) {
          this.rows = [cx.elt("TableHeader", leaf.start, leaf.start + leaf.content.length, firstRow),
                       cx.elt("TableDelimiter", cx.lineStart + line.pos, cx.lineStart + line.text.length)]
          // The leaf is a table now, so a line such as `===` is a row,
          // not a heading underline.
          leaf.parsers = [this]
          return false
        }
        this.blocked = true
      }
    } else if (this.rows) { // Line after the second
      // The table ends before a lazy line, which is read on its own,
      // before any block, even one that can't interrupt a paragraph,
      // and before a line with no cells.
      if (lazy || startsBlock(cx, line)) return this.finish(cx, leaf)
      let content: Element[] = []
      if (!parseRow(cx, line.text, line.pos, content, cx.lineStart)) return this.finish(cx, leaf)
      this.rows.push(cx.elt("TableRow", cx.lineStart + line.pos, cx.lineStart + line.text.length, content))
    } else if (!this.blocked && !lazy && isDelimiterLine(line)) {
      this.blocked = true
    }
    return false
  }

  // Once the second line showed this isn't a table, the parser only
  // looks for a delimiter row that blocks later tables.
  settledKey() { return this.rows !== false ? null : this.blocked ? "b" : "t" }

  // Whether the leaf is a table, or no table starts in it at or after
  // the current line: one before blocked it, or the current line is a
  // delimiter row that makes the leaf a table or blocks it.
  holds(cx: BlockContext, line: Line) {
    return this.rows ? true : this.blocked || continuesAllBlocks(cx, line) && isDelimiterLine(line)
  }

  finish(cx: BlockContext, leaf: LeafBlock) {
    if (!this.rows) return false
    cx.addLeafElement(leaf, cx.elt("Table", leaf.start, leaf.start + leaf.content.length, this.rows as readonly Element[]))
    return true
  }
}

/// This extension provides
/// [GFM-style](https://github.github.com/gfm/#tables-extension-)
/// tables, using syntax like this:
///
/// ```
/// | head 1 | head 2 |
/// | ---    | ---    |
/// | cell 1 | cell 2 |
/// ```
export const Table: MarkdownConfig = {
  defineNodes: [
    {name: "Table", block: true},
    {name: "TableHeader", style: {"TableHeader/...": t.heading}},
    "TableRow",
    {name: "TableCell", style: t.content},
    {name: "TableDelimiter", style: t.processingInstruction},
  ],
  parseBlock: [{
    name: "Table",
    leaf(cx, leaf) {
      return new TableParser(leaf.previous, leaf.start >= cx.lineStart ? headerCells(cx, cx.line) : null)
    },
    // A line of a paragraph followed by a delimiter row in the same
    // blocks is the header of a table that ends the paragraph, as
    // paragraph text, even where it would otherwise start a block.
    endLeaf: lineLocalEnd(restartsLeaf((cx: BlockContext, line: Line, leaf: LeafBlock) => {
      if (leaf.parsers.some(p => p instanceof TableParser && p.holds(cx, line)) ||
          !delimiterShaped.test(cx.peekLine()) || underlinesLeaf(cx, line, leaf)) return false
      let next = cx.peekContinuedLine()
      return !!next && isDelimiterLine(next) && !startsBlock(cx, next, true) &&
        headerCells(cx, line) == parseRow(cx, next.text, next.pos)
    })),
    before: "LinkReference"
  }]
}

class TaskParser implements LeafBlockParser {
  nextLine() { return false }

  finish(cx: BlockContext, leaf: LeafBlock) {
    cx.addLeafElement(leaf, cx.elt("Task", leaf.start, leaf.start + leaf.content.length, [
      cx.elt("TaskMarker", leaf.start, leaf.start + 3),
      ...cx.parser.parseInline(leaf.content.slice(3), leaf.start + 3)
    ]))
    return true
  }
}

/// Extension providing
/// [GFM-style](https://github.github.com/gfm/#task-list-items-extension-)
/// task list items, where list items can be prefixed with `[ ]` or
/// `[x]` to add a checkbox.
export const TaskList: MarkdownConfig = {
  defineNodes: [
    {name: "Task", block: true, style: t.list},
    {name: "TaskMarker", style: t.atom}
  ],
  parseBlock: [{
    name: "TaskList",
    leaf(cx, leaf) {
      return /^\[[ xX]\][ \t]/.test(leaf.content) && cx.parentType().name == "ListItem" ? new TaskParser : null
    },
    after: "SetextHeading"
  }]
}

const urlRE = /[\w-]+(\.[\w-]+)+(:\d+)?/y
const urlPathStop = /[\s<]/g
const spaceRE = /\s/g
const entityRE = /^&(?:#\d+|#x[a-f\d]+|\w+);$/
const emailRE = /[\w.+-]+@[\w-]+(\.[\w.-]+)+/gy
const xmppResourceRE = /\/[a-zA-Z\d@.]+/gy

function count(str: string, from: number, to: number, ch: string) {
  let result = 0
  for (let i = from; i < to; i++) if (str[i] == ch) result++
  return result
}

// The last domain each inline context rejected.
const rejectedDomains = new WeakMap<InlineContext, {from: number, to: number}>()

// The end of the domain and path of a URL whose domain starts at
// `from`, before trailing punctuation is stripped, or -1 when the
// domain is not one GFM links.
function urlRawEnd(cx: InlineContext, from: number) {
  // A domain starting after a dot inside a rejected domain ends where
  // that one does, with the same last two words, so it is rejected too.
  let rejected = rejectedDomains.get(cx)
  let text = cx.rawText
  if (rejected && from > rejected.from && from < rejected.to && text[from - 1] == ".") return -1
  urlRE.lastIndex = from
  let m = urlRE.exec(text)
  if (!m) return -1
  // The domain's last two words may not hold an underscore.
  let domain = m[2] ? m[0].slice(0, m[0].length - m[2].length) : m[0]
  if (domain.slice(domain.lastIndexOf(".", domain.lastIndexOf(".") - 1) + 1).indexOf("_") > -1) {
    rejectedDomains.set(cx, {from, to: from + m[0].length})
    return -1
  }
  let end = from + m[0].length
  return text[end] == "/" ? cx.firstMatchFrom(urlPathStop, end) : end
}

// The end of a URL from `from` to `end` once its trailing punctuation,
// unmatched closing parentheses and entities are stripped. Each step
// looks only at what it removes, apart from one count of the
// parentheses, so this takes time in the URL's length.
function stripURLTail(text: string, from: number, end: number) {
  let opens = -1, closes = -1, amp
  for (;;) {
    let last = text[end - 1]
    if (/[?!.,:*_~]/.test(last)) {
      end--
    } else if (last == ")") {
      if (opens < 0) { opens = count(text, from, end, "("); closes = count(text, from, end, ")") }
      if (closes <= opens) break
      end--
      closes--
    } else if (last == ";" && (amp = entityStart(text, from, end)) >= 0) {
      end = amp
    } else {
      break
    }
  }
  return end
}

// The start of the entity ending at `end`, at or after `from`, or -1.
// An entity holds only word characters and `#` between `&` and `;`.
function entityStart(text: string, from: number, end: number) {
  let pos = end - 1
  while (pos > from && /[\w#]/.test(text[pos - 1])) pos--
  return pos > from && text[pos - 1] == "&" && entityRE.test(text.slice(pos - 1, end)) ? pos - 1 : -1
}

// The end of a URL starting at `start`, with its domain at `from`,
// inside an open link: the URL stops at the first bracket it does not
// close. A bracket can't be stripped from the tail, so when the URL
// stops at one inside its raw end, the tail needn't be stripped.
function urlInLinkEnd(cx: InlineContext, start: number, from: number, raw: number) {
  let end = bracketedPrefixEnd(cx, start, raw)
  return end < raw ? end : bracketedPrefixEnd(cx, start, stripURLTail(cx.rawText, from, raw))
}

// The end of the longest prefix of `from`..`to` whose brackets come in
// `[…]` pairs.
function bracketedPrefixEnd(cx: InlineContext, from: number, to: number) {
  let pos = from
  while (pos < to) {
    let ch = cx.rawText.charCodeAt(pos)
    if (ch == 93 /* ']' */) break
    if (ch == 91 /* '[' */) {
      let close = cx.closerAfter("]", pos + 1)
      if (close < 0 || close > to) break
      pos = close
    } else {
      pos++
    }
  }
  return pos
}

function autolinkEmailEnd(text: string, from: number) {
  emailRE.lastIndex = from
  let m = emailRE.exec(text)
  if (!m) return -1
  let last = m[0][m[0].length - 1]
  return last == "_" || last == "-" ? -1 : from + m[0].length - (last == "." ? 1 : 0)
}

// The length of the URL prefix (`www.`, `http://` or `https://`) at
// `pos`, where the text holds `next`, or 0.
function urlPrefix(text: string, pos: number, next: number) {
  if (next == 119 /* 'w' */) return text.startsWith("www.", pos) ? 4 : 0
  if (next == 104 /* 'h' */) return text.startsWith("http://", pos) ? 7 : text.startsWith("https://", pos) ? 8 : 0
  return 0
}

// The length of the address scheme (`mailto:` or `xmpp:`) at `pos`,
// where the text holds `next`, or 0.
function addressScheme(text: string, pos: number, next: number) {
  if (next == 109 /* 'm' */) return text.startsWith("mailto:", pos) ? 7 : 0
  if (next == 120 /* 'x' */) return text.startsWith("xmpp:", pos) ? 5 : 0
  return 0
}

// The end of the run of up to 100 address characters at `pos`. An
// email address starts at `pos` when an `@` ends that run.
function addressRunEnd(text: string, pos: number) {
  let end = pos, max = Math.min(text.length, pos + 100)
  while (end < max && isAddressChar(text.charCodeAt(end))) end++
  return end
}

// Whether `ch` matches `\w`.
function isWordChar(ch: number) {
  return ch >= 97 && ch <= 122 || ch >= 65 && ch <= 90 || ch >= 48 && ch <= 57 || ch == 95
}

// The characters `[\w.+-]` matches.
const addressChars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.+-"

// Whether `ch` matches `[\w.+-]`.
function isAddressChar(ch: number) {
  return isWordChar(ch) || ch == 46 || ch == 43 || ch == 45
}

/// Extension that implements autolinking for
/// `www.`/`http://`/`https://`/`mailto:`/`xmpp:` URLs and email
/// addresses.
export const Autolink: MarkdownConfig = {
  parseInline: [{
    name: "Autolink",
    parse: triggeredBy(addressChars, (cx, next, absPos) => {
      // Every link starts with an address character after a character
      // that is not a word character.
      let pos = absPos - cx.rawOffset, text = cx.rawText
      if (!isAddressChar(next)) return -1
      cx.markRead(absPos - 1, absPos)
      if (pos && isWordChar(text.charCodeAt(pos - 1))) return -1
      let url = urlPrefix(text, pos, next), runEnd = url ? pos : addressRunEnd(text, pos)
      let email = !url && text.charCodeAt(runEnd) == 64 /* '@' */
      let scheme = url || email ? 0 : addressScheme(text, pos, next), end = -1
      if (!url && !email && !scheme) {
        // That read the run of address characters, the character after
        // it, and the length of the longest prefix.
        cx.markRead(absPos, Math.max(runEnd + 1, pos + 8) + cx.rawOffset)
        return -1
      }
      // No prefix or address holds whitespace, so apart from the closing
      // bracket search, which records its own reads, a link reads from
      // `pos` to the first whitespace after it.
      cx.firstMatchFrom(spaceRE, pos)
      if (url) {
        let from = pos + url, raw = urlRawEnd(cx, from)
        if (raw > -1) end = cx.hasOpenLink ? urlInLinkEnd(cx, pos, from, raw) : stripURLTail(text, from, raw)
      } else if (email) {
        end = autolinkEmailEnd(text, pos)
      } else {
        end = autolinkEmailEnd(text, pos + scheme)
        if (end > -1 && next == 120 /* 'x' */) {
          xmppResourceRE.lastIndex = end
          let m = xmppResourceRE.exec(text)
          if (m) end = m.index + m[0].length
        }
      }
      if (end < 0) return -1
      cx.addElement(cx.elt("URL", absPos, end + cx.rawOffset))
      return end + cx.rawOffset
    })
  }]
}

/// Extension bundle containing [`Table`](#Table),
/// [`TaskList`](#TaskList), [`Strikethrough`](#Strikethrough), and
/// [`Autolink`](#Autolink).
export const GFM = [Table, TaskList, Strikethrough, Autolink]

function parseSubSuper(ch: number, node: string, mark: string) {
  return (cx: InlineContext, next: number, pos: number) => {
    if (next != ch || cx.char(pos + 1) == ch) return -1
    let elts = [cx.elt(mark, pos, pos + 1)]
    for (let i = pos + 1;; i++) {
      let next = cx.char(i)
      if (next < 0) break
      if (next == ch)
        return cx.addElement(cx.elt(node, pos, i + 1, elts.concat(cx.elt(mark, i, i + 1))))
      if (next == 92 /* '\\' */)
        elts.push(cx.elt("Escape", i, i++ + 2))
      if (space(next)) break
    }
    return -1
  }
}

/// Extension providing
/// [Pandoc-style](https://pandoc.org/MANUAL.html#superscripts-and-subscripts)
/// superscript using `^` markers.
export const Superscript: MarkdownConfig = {
  defineNodes: [
    {name: "Superscript", style: t.special(t.content)},
    {name: "SuperscriptMark", style: t.processingInstruction}
  ],
  parseInline: [{
    name: "Superscript",
    parse: triggeredBy("^", parseSubSuper(94 /* '^' */, "Superscript", "SuperscriptMark"))
  }]
}

/// Extension providing
/// [Pandoc-style](https://pandoc.org/MANUAL.html#superscripts-and-subscripts)
/// subscript using `~` markers.
export const Subscript: MarkdownConfig = {
  defineNodes: [
    {name: "Subscript", style: t.special(t.content)},
    {name: "SubscriptMark", style: t.processingInstruction}
  ],
  parseInline: [{
    name: "Subscript",
    parse: triggeredBy("~", parseSubSuper(126 /* '~' */, "Subscript", "SubscriptMark"))
  }]
}

/// Extension that parses two colons with only letters, underscores,
/// and numbers between them as `Emoji` nodes.
export const Emoji: MarkdownConfig = {
  defineNodes: [{name: "Emoji", style: t.character}],
  parseInline: [{
    name: "Emoji",
    parse: triggeredBy(":", (cx, next, pos) => {
      if (next != 58 /* ':' */) return -1
      // The name runs over word characters, and the character after
      // them decides whether it is closed.
      let text = cx.rawText, from = pos + 1 - cx.rawOffset, end = from
      while (end < text.length && /\w/.test(text[end])) end++
      cx.markRead(pos, end + cx.rawOffset + 1)
      if (end == from || text.charCodeAt(end) != 58 /* ':' */) return -1
      return cx.addElement(cx.elt("Emoji", pos, end + cx.rawOffset + 1))
    })
  }]
}
