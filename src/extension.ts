import {InlineContext, BlockContext, MarkdownConfig,
        LeafBlockParser, LeafBlock, Line, Element, space, Punctuation, lineLocalEnd} from "./markdown"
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
    parse(cx, next, pos) {
      if (next != 126 /* '~' */ || cx.char(pos + 1) != 126 || cx.char(pos + 2) == 126) return -1
      let before = cx.slice(pos - 1, pos), after = cx.slice(pos + 2, pos + 3)
      let sBefore = /\s|^$/.test(before), sAfter = /\s|^$/.test(after)
      let pBefore = Punctuation.test(before), pAfter = Punctuation.test(after)
      return cx.addDelimiter(StrikethroughDelim, pos, pos + 2,
                             !sAfter && (!pAfter || sBefore || pBefore),
                             !sBefore && (!pBefore || sAfter || pAfter))
    },
    after: "Emphasis"
  }]
}

// Parse a line as a table row and return the row count. When `elts`
// is given, push syntax elements for the content onto it.
function parseRow(cx: BlockContext, line: string, startI = 0, elts?: Element[], offset = 0) {
  let count = 0, first = true, cellStart = -1, cellEnd = -1, esc = false
  let parseCell = () => {
    elts!.push(cx.elt("TableCell", offset + cellStart, offset + cellEnd,
                     cx.parser.parseInline(line.slice(cellStart, cellEnd), offset + cellStart)))
  }

  for (let i = startI; i < line.length; i++) {
    let next = line.charCodeAt(i)
    if (next == 124 /* '|' */ && !esc) {
      if (!first || cellStart > -1) count++
      first = false
      if (elts) {
        if (cellStart > -1) parseCell()
        elts.push(cx.elt("TableDelimiter", i + offset, i + offset + 1))
      }
      cellStart = cellEnd = -1
    } else if (esc || next != 32 && next != 9) {
      if (cellStart < 0) cellStart = i
      cellEnd = i + 1
    }
    esc = !esc && next == 92
  }
  if (cellStart > -1) {
    count++
    if (elts) parseCell()
  }
  return count
}

function hasPipe(str: string, start: number) {
  for (let i = start; i < str.length; i++) {
    let next = str.charCodeAt(i)
    if (next == 124 /* '|' */) return true
    if (next == 92 /* '\\' */) i++
  }
  return false
}

const delimiterLine = /^(?:\s*>)*(?:\s*\|)?(\s*:?-+:?\s*\|)+(\s*:?-+:?\s*)?$/

class TableParser implements LeafBlockParser {
  // Null means we haven't seen the second line yet, false means this
  // isn't a table, and an array means this is a table and we've
  // parsed the given rows so far.
  rows: false | null | Element[] = null

  nextLine(cx: BlockContext, line: Line, leaf: LeafBlock) {
    if (this.rows == null) { // Second line
      this.rows = false
      let lineText
      if ((line.next == 45 || line.next == 58 || line.next == 124 /* '-:|' */) &&
          delimiterLine.test(lineText = line.text.slice(line.pos))) {
        let firstRow: Element[] = [], firstCount = parseRow(cx, leaf.content, 0, firstRow, leaf.start)
        if (firstCount == parseRow(cx, lineText, 0))
          this.rows = [cx.elt("TableHeader", leaf.start, leaf.start + leaf.content.length, firstRow),
                       cx.elt("TableDelimiter", cx.lineStart + line.pos, cx.lineStart + line.text.length)]
      }
    } else if (this.rows) { // Line after the second
      let content: Element[] = []
      parseRow(cx, line.text, line.pos, content, cx.lineStart)
      this.rows.push(cx.elt("TableRow", cx.lineStart + line.pos, cx.lineStart + line.text.length, content))
    }
    return false
  }

  // Once the second line showed this isn't a table, the parser does
  // nothing, but its presence turns off the check for a table starting
  // inside the paragraph.
  settledKey() { return this.rows === false ? "t" : null }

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
    leaf(_, leaf) { return hasPipe(leaf.content, 0) ? new TableParser : null },
    endLeaf: lineLocalEnd((cx: BlockContext, line: Line, leaf: LeafBlock) => {
      if (leaf.parsers.some(p => p instanceof TableParser) || !hasPipe(line.text, line.basePos)) return false
      let next = cx.peekLine()
      return delimiterLine.test(next) && parseRow(cx, line.text, line.basePos) == parseRow(cx, next, line.basePos)
    }),
    before: "SetextHeading"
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

const autolinkRE = /(www\.)|(https?:\/\/)|([\w.+-]{1,100}@)|(mailto:|xmpp:)/gy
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

// The end of what a failed `autolinkRE` match at `pos` read: a fixed
// prefix of up to eight characters, or a run of up to 100 address
// characters and the character after it.
function autolinkFailRead(text: string, pos: number) {
  let end = pos, max = Math.min(text.length, pos + 100)
  while (end < max && isAddressChar(text.charCodeAt(end))) end++
  return Math.max(end + 1, pos + 8)
}

// Whether `ch` matches `[\w.+-]`.
function isAddressChar(ch: number) {
  return ch >= 97 && ch <= 122 || ch >= 65 && ch <= 90 || ch >= 48 && ch <= 57 ||
    ch == 95 || ch == 46 || ch == 43 || ch == 45
}

/// Extension that implements autolinking for
/// `www.`/`http://`/`https://`/`mailto:`/`xmpp:` URLs and email
/// addresses.
export const Autolink: MarkdownConfig = {
  parseInline: [{
    name: "Autolink",
    parse(cx, next, absPos) {
      let pos = absPos - cx.rawOffset, text = cx.rawText
      cx.markRead(absPos - 1, absPos)
      if (pos && /\w/.test(text[pos - 1])) return -1
      autolinkRE.lastIndex = pos
      let m = autolinkRE.exec(text), end = -1
      if (!m) {
        cx.markRead(absPos, autolinkFailRead(text, pos) + cx.rawOffset)
        return -1
      }
      // No pattern here matches whitespace, so apart from the closing
      // bracket search, which records its own reads, a match reads from
      // `pos` to the first whitespace after it.
      cx.firstMatchFrom(spaceRE, pos)
      if (m[1] || m[2]) { // www., http://
        let from = pos + m[0].length, raw = urlRawEnd(cx, from)
        if (raw > -1) end = cx.hasOpenLink ? urlInLinkEnd(cx, pos, from, raw) : stripURLTail(text, from, raw)
      } else if (m[3]) { // email address
        end = autolinkEmailEnd(text, pos)
      } else { // mailto:/xmpp:
        end = autolinkEmailEnd(text, pos + m[0].length)
        if (end > -1 && m[0] == "xmpp:") {
          xmppResourceRE.lastIndex = end
          m = xmppResourceRE.exec(text)
          if (m) end = m.index + m[0].length
        }
      }
      if (end < 0) return -1
      cx.addElement(cx.elt("URL", absPos, end + cx.rawOffset))
      return end + cx.rawOffset
    }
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
    parse: parseSubSuper(94 /* '^' */, "Superscript", "SuperscriptMark")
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
    parse: parseSubSuper(126 /* '~' */, "Subscript", "SubscriptMark")
  }]
}

/// Extension that parses two colons with only letters, underscores,
/// and numbers between them as `Emoji` nodes.
export const Emoji: MarkdownConfig = {
  defineNodes: [{name: "Emoji", style: t.character}],
  parseInline: [{
    name: "Emoji",
    parse(cx, next, pos) {
      if (next != 58 /* ':' */) return -1
      // The name runs over word characters, and the character after
      // them decides whether it is closed.
      let text = cx.rawText, from = pos + 1 - cx.rawOffset, end = from
      while (end < text.length && /\w/.test(text[end])) end++
      cx.markRead(pos, end + cx.rawOffset + 1)
      if (end == from || text.charCodeAt(end) != 58 /* ':' */) return -1
      return cx.addElement(cx.elt("Emoji", pos, end + cx.rawOffset + 1))
    }
  }]
}
