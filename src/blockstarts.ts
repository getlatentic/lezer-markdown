import type {BlockContext} from "./blockcontext"
import {type Line, space} from "./line"

// Recognizers for the markup that starts a block on a line, the
// helpers that move a line past that markup, and the one rule for
// whether a line starts a block, in place of an open paragraph or not.

/// @internal
/// Whether a line after the first line of a leaf block continues every
/// block open around it. A line that doesn't ends a code or HTML
/// block. One that goes on with a paragraph anyway is a lazy
/// continuation line: it is outside the paragraph's block, so blocks
/// that can't interrupt a paragraph can still start on it, and no
/// heading underline or table row is read from it.
export function continuesAllBlocks(cx: BlockContext, line: Line) {
  return line.depth == cx.stack.length
}

export function isFencedCode(line: Line) {
  if (line.next != 96 && line.next != 126 /* '`~' */) return -1
  let pos = line.pos + 1
  while (pos < line.text.length && line.text.charCodeAt(pos) == line.next) pos++
  if (pos < line.pos + 3) return -1
  if (line.next == 96) for (let i = pos; i < line.text.length; i++) if (line.text.charCodeAt(i) == 96) return -1
  return pos
}

// A tab after the marker counts as its space, as it does when a line
// continues a quote (see `DefaultSkipMarkup` in `blocks.ts`).
export function isBlockquote(line: Line) {
  return line.next == 62 /* '>' */
}

// Move the line's base past a quote marker and the one column of space
// that may follow it. A tab there fills that column and leaves the rest
// of its width as indentation of the quote's content.
export function skipQuoteMark(line: Line) {
  if (space(line.text.charCodeAt(line.pos + 1))) line.moveBaseColumn(line.indent + 2)
  else line.moveBase(line.pos + 1)
}

export function isHorizontalRule(line: Line, cx: BlockContext, breaking: boolean) {
  if (line.next != 42 && line.next != 45 && line.next != 95 /* '_-*' */) return -1
  if (line.ruledOut()) return -1
  let count = 1
  for (let pos = line.pos + 1; pos < line.text.length; pos++) {
    let ch = line.text.charCodeAt(pos)
    if (ch == line.next) count++
    else if (!space(ch)) { line.ruleOut(pos); return -1 }
  }
  // Setext headers take precedence
  if (breaking && line.next == 45 && isSetextUnderline(line) > -1 && continuesAllBlocks(cx, line) &&
      cx.parser.setextHeadings) return -1
  return count < 3 ? -1 : 1
}

export function isBulletList(line: Line, cx: BlockContext, breaking: boolean) {
  return (line.next == 45 || line.next == 43 || line.next == 42 /* '-+*' */) &&
    (line.pos == line.text.length - 1 || space(line.text.charCodeAt(line.pos + 1))) &&
    (!breaking || line.skipSpace(line.pos + 2) < line.text.length) ? 1 : -1
}

// An ordered item interrupts a paragraph only when its number is 1,
// leading zeros included: `01.` and `1.` both do, `0.` and `2.` don't.
function startsAtOne(line: Line, end: number) {
  let digits = line.pos
  while (digits < end - 1 && line.text.charCodeAt(digits) == 48 /* '0' */) digits++
  return end - digits == 1 && line.text.charCodeAt(digits) == 49 /* '1' */
}

export function isOrderedList(line: Line, cx: BlockContext, breaking: boolean) {
  let pos = line.pos, next = line.next
  for (;;) {
    if (next >= 48 && next <= 57 /* '0-9' */) pos++
    else break
    if (pos == line.text.length) return -1
    next = line.text.charCodeAt(pos)
  }
  if (pos == line.pos || pos > line.pos + 9 ||
      (next != 46 && next != 41 /* '.)' */) ||
      (pos < line.text.length - 1 && !space(line.text.charCodeAt(pos + 1))) ||
      breaking && (line.skipSpace(pos + 1) == line.text.length || !startsAtOne(line, pos)))
    return -1
  return pos + 1 - line.pos
}

export function isAtxHeading(line: Line) {
  if (line.next != 35 /* '#' */) return -1
  let pos = line.pos + 1
  while (pos < line.text.length && line.text.charCodeAt(pos) == 35) pos++
  if (pos < line.text.length && !space(line.text.charCodeAt(pos))) return -1
  let size = pos - line.pos
  return size > 6 ? -1 : size
}

function isSetextUnderline(line: Line) {
  if (line.next != 45 && line.next != 61 /* '-=' */ || line.codeIndented) return -1
  let pos = line.pos + 1
  while (pos < line.text.length && line.text.charCodeAt(pos) == line.next) pos++
  let end = pos
  while (pos < line.text.length && space(line.text.charCodeAt(pos))) pos++
  return pos == line.text.length ? end : -1
}

export const EmptyLine = /^[ \t]*$/, CommentEnd = /-->/, ProcessingEnd = /\?>/
export const HTMLBlockStyle = [
  [/^<(?:script|pre|style|textarea)(?:\s|>|$)/i, /<\/(?:script|pre|style|textarea)>/i],
  [/^\s*<!--/, CommentEnd],
  [/^\s*<\?/, ProcessingEnd],
  [/^\s*<![A-Z]/, />/],
  [/^\s*<!\[CDATA\[/, /\]\]>/],
  [/^\s*<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h1|h2|h3|h4|h5|h6|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|section|source|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:\s|\/?>|$)/i, EmptyLine],
  [/^\s*(?:<\/[a-z][\w-]*\s*>|<[a-z][\w-]*(\s+[a-z:_][\w-.]*(?:\s*=\s*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*\s*>)\s*$/i, EmptyLine]
]

export function isHTMLBlock(line: Line, _cx: BlockContext, breaking: boolean) {
  if (line.next != 60 /* '<' */) return -1
  let rest = line.text.slice(line.pos)
  for (let i = 0, e = HTMLBlockStyle.length - (breaking ? 1 : 0); i < e; i++)
    if (HTMLBlockStyle[i][0].test(rest)) return i
  return -1
}

// For each built-in block that starts on a line not indented as code,
// whether it starts on `line`. With `interrupting` set, it must also be
// able to take the place of the line's text in an open paragraph. An
// empty list item and a list starting past 1 can't, unless the line is
// lazy. A custom HTML tag can't even then: a lazy line holding one is
// text that continues the paragraph.
const builtinStarts: readonly ((cx: BlockContext, line: Line, interrupting: boolean) => boolean)[] = [
  (_, line) => isAtxHeading(line) >= 0,
  (_, line) => isFencedCode(line) >= 0,
  (_, line) => isBlockquote(line),
  (cx, line, interrupting) => isBulletList(line, cx, interrupting && continuesAllBlocks(cx, line)) >= 0,
  (cx, line, interrupting) => isOrderedList(line, cx, interrupting && continuesAllBlocks(cx, line)) >= 0,
  (cx, line, interrupting) => isHorizontalRule(line, cx, interrupting) >= 0,
  (cx, line, interrupting) => isHTMLBlock(line, cx, interrupting) >= 0
]

// Whether a line starting with `ch` may start a built-in block. Each
// test in `builtinStarts` fails at any other first character.
function mayStartBlock(ch: number) {
  return ch == 35 || ch == 62 || ch == 60 || ch == 96 || ch == 126 /* '#><`~' */ ||
    ch == 45 || ch == 43 || ch == 42 || ch == 95 /* '-+*_' */ || ch >= 48 && ch <= 57 /* '0-9' */
}

/// @internal
/// Whether a line starts a built-in block, either where no paragraph
/// is open to continue it or, when `interrupting` is true, in place of
/// the next line of an open paragraph. A line indented as code starts
/// a code block only where no paragraph is open. Link reference
/// definitions don't count, since only a paragraph holds those.
export function startsBlock(cx: BlockContext, line: Line, interrupting = false) {
  if (line.codeIndented) return !interrupting
  if (!mayStartBlock(line.next)) return false
  for (let starts of builtinStarts) if (starts(cx, line, interrupting)) return true
  return false
}

// The check that ends a paragraph at a line where a built-in block
// interrupts it, ahead of the ones extensions add.
export const DefaultEndLeaf: readonly ((cx: BlockContext, line: Line) => boolean)[] = [
  (cx, line) => startsBlock(cx, line, true)
]

export function getListIndent(line: Line, pos: number) {
  let indentAfter = line.countIndent(pos, line.pos, line.indent)
  let skipped = line.skipSpace(pos)
  let indented = line.countIndent(skipped, pos, indentAfter)
  return indented >= indentAfter + 5 || skipped == line.text.length ? indentAfter + 1 : indented
}

// The end of the setext heading underline on `line` that a paragraph
// in the innermost open block can take, or -1.
export function setextUnderline(cx: BlockContext, line: Line) {
  return continuesAllBlocks(cx, line) ? isSetextUnderline(line) : -1
}
