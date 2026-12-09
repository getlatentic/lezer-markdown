import type {Element} from "./elements"

// A line as block parsing reads it, past the markup of the blocks it
// continues.

// The columns of indentation that make a line code text.
export const CodeIndent = 4

/// Data structure used during block-level per-line parsing.
export class Line {
  /// The line's full text.
  text = ""
  // Where the last thematic break check on this line, for the marker
  // `ruleMark`, found a character that rules a break out, or -1.
  private ruleMark = -1
  private noRuleAt = -1
  /// The base indent provided by the composite contexts (that have
  /// been handled so far).
  baseIndent = 0
  /// The string position corresponding to the base indent.
  basePos = 0
  // The exact column at `basePos`. A tab can carry it past
  // `baseIndent`.
  private baseColumn = 0
  /// The number of contexts handled @internal
  depth = 0
  /// Any markers (i.e. block quote markers) parsed for the contexts.
  /// A block parser that moves across lines, covering such marks, may
  /// need to include these in its node structure.
  markers: Element[] = []
  /// The position of the next non-whitespace character beyond any
  /// list, blockquote, or other composite block markers.
  pos = 0
  /// The column of the next non-whitespace character.
  indent = 0
  /// The character code of the character after `pos`.
  next = -1

  /// @internal
  /// Whether the line holds only space past its containers' markup.
  get blank() { return this.next < 0 }

  /// @internal
  /// Whether the line's content is indented four or more columns past
  /// its containers' content, which makes it code text rather than the
  /// start of a block.
  get codeIndented() { return this.indent >= this.baseIndent + CodeIndent }

  /// @internal
  forward() {
    if (this.basePos > this.pos) this.forwardInner()
  }

  /// @internal
  forwardInner() {
    let newPos = this.skipSpace(this.basePos)
    this.indent = this.countIndent(newPos, this.pos, this.indent)
    this.pos = newPos
    this.next = newPos == this.text.length ? -1 : this.text.charCodeAt(newPos)
  }

  /// Skip whitespace after the given position, return the position of
  /// the next non-space character or the end of the line if there's
  /// only space after `from`.
  skipSpace(from: number) { return skipSpace(this.text, from) }

  /// @internal
  /// Whether an earlier check on this line found a character after the
  /// current position that rules out a thematic break of the current
  /// marker. Nested list markers check the rest of the line once each,
  /// and this keeps that from taking quadratic time.
  ruledOut() { return this.ruleMark == this.next && this.noRuleAt > this.pos }

  /// @internal
  /// Record that the character at `pos` rules out a thematic break of
  /// the current marker from here.
  ruleOut(pos: number) {
    this.ruleMark = this.next
    this.noRuleAt = pos
  }

  /// @internal
  reset(text: string) {
    this.text = text
    this.ruleMark = this.noRuleAt = -1
    this.baseIndent = this.basePos = this.baseColumn = this.pos = this.indent = 0
    this.forwardInner()
    this.depth = 1
    while (this.markers.length) this.markers.pop()
  }

  /// Move the line's base position forward to the given position.
  /// This should only be called by composite [block
  /// parsers](#BlockParser.parse) or [markup skipping
  /// functions](#NodeSpec.composite).
  moveBase(to: number) {
    this.baseColumn = this.columnAt(to)
    this.basePos = to
    this.baseIndent = this.countIndent(to, this.pos, this.indent)
  }

  /// Move the line's base position forward to the given _column_.
  moveBaseColumn(indent: number) {
    let to = this.findColumn(indent)
    this.baseColumn = this.columnAt(to)
    this.baseIndent = indent
    this.basePos = to
  }

  // The column at `to`, counted from the nearest position before it
  // whose column is known, so containers skipped one after another on
  // a line cost the characters they cover.
  private columnAt(to: number) {
    if (to >= this.pos) return this.countIndent(to, this.pos, this.indent)
    if (to >= this.basePos) return this.countIndent(to, this.basePos, this.baseColumn)
    return this.countIndent(to)
  }

  /// Store a composite-block-level marker. Should be called from
  /// [markup skipping functions](#NodeSpec.composite) when they
  /// consume any non-whitespace characters.
  addMarker(elt: Element) {
    this.markers.push(elt)
  }

  /// Find the column position at `to`, optionally starting at a given
  /// position and column.
  countIndent(to: number, from = 0, indent = 0) {
    for (let i = from; i < to; i++)
      indent += this.text.charCodeAt(i) == 9 ? 4 - indent % 4 : 1
    return indent
  }

  /// Find the position corresponding to the given column.
  findColumn(goal: number) {
    // The base is the first position at or past column `baseIndent`,
    // so it is also the first one at or past any column up to its own.
    if (this.baseIndent <= goal && goal <= this.baseColumn) return this.basePos
    // Start from the furthest position whose known column is at most
    // the goal, so nested containers cost the characters they cover,
    // not the whole prefix each time.
    let i = 0, indent = 0
    if (this.indent <= goal) { i = this.pos; indent = this.indent }
    else if (this.baseColumn <= goal) { i = this.basePos; indent = this.baseColumn }
    for (; i < this.text.length && indent < goal; i++)
      indent += this.text.charCodeAt(i) == 9 ? 4 - indent % 4 : 1
    return i
  }

  /// @internal
  scrub() {
    if (!this.baseIndent) return this.text
    let result = ""
    for (let i = 0; i < this.basePos; i++) result += " "
    return result + this.text.slice(this.basePos)
  }
}

export function space(ch: number) { return ch == 32 || ch == 9 || ch == 10 || ch == 13 }

export function skipSpace(line: string, i = 0) {
  while (i < line.length && space(line.charCodeAt(i))) i++
  return i
}

export function skipSpaceBack(line: string, i: number, to: number) {
  while (i > to && space(line.charCodeAt(i - 1))) i--
  return i
}
