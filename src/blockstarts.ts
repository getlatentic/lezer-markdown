import type {BlockContext} from "./blockcontext"
import {type Line, space} from "./line"

// Recognizers for the markup that starts a block on a line, and the
// helpers that move a line past that markup.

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
  if (breaking && line.next == 45 && isSetextUnderline(line) > -1 && line.depth == cx.stack.length &&
      cx.parser.setextHeadings) return -1
  return count < 3 ? -1 : 1
}

export function isBulletList(line: Line, cx: BlockContext, breaking: boolean) {
  return (line.next == 45 || line.next == 43 || line.next == 42 /* '-+*' */) &&
    (line.pos == line.text.length - 1 || space(line.text.charCodeAt(line.pos + 1))) &&
    (!breaking || line.skipSpace(line.pos + 2) < line.text.length) ? 1 : -1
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
      breaking && (line.skipSpace(pos + 1) == line.text.length || pos > line.pos + 1 || line.next != 49 /* '1' */))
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

/// @internal
/// Whether a line starts a built-in block, either where no paragraph
/// is open to continue it or, when `interrupting` is true, in place of
/// the next line of an open paragraph. Link reference definitions
/// don't count, since only a paragraph holds those.
export function startsBlock(cx: BlockContext, line: Line, interrupting = false) {
  return !interrupting && line.codeIndented || isFencedCode(line) >= 0 || isBlockquote(line) ||
    isAtxHeading(line) >= 0 || isHorizontalRule(line, cx, interrupting) >= 0 ||
    isBulletList(line, cx, interrupting) >= 0 || isOrderedList(line, cx, interrupting) >= 0 ||
    isHTMLBlock(line, cx, interrupting) >= 0
}

export function getListIndent(line: Line, pos: number) {
  let indentAfter = line.countIndent(pos, line.pos, line.indent)
  let skipped = line.skipSpace(pos)
  let indented = line.countIndent(skipped, pos, indentAfter)
  return indented >= indentAfter + 5 || skipped == line.text.length ? indentAfter + 1 : indented
}

// The end of the setext heading underline on `line` that a paragraph
// in the innermost open block can take, or -1.
export function setextUnderline(cx: BlockContext, line: Line) {
  return line.depth < cx.stack.length ? -1 : isSetextUnderline(line)
}
