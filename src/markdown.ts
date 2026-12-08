import {Tree, TreeBuffer, NodeType, NodeProp, NodePropSource, TreeFragment, NodeSet, TreeCursor,
        Input, Parser, PartialParse, SyntaxNode, ParseWrapper, IterMode} from "@lezer/common"
export {Element, DelimiterType} from "./elements"
import {styleTags, tags as t, Tag} from "@lezer/highlight"
import {RangeMap} from "./ranges"
import {Matcher, FrameStack} from "./emphasis"
import {MatchMemo, matchChunk} from "./matchmemo"
import {Buffer, Element, TreeElement, elt, Mark, DelimiterType, EmphasisUnderscore,
        EmphasisAsterisk, LinkStart, ImageStart, isLinkStart, InlineDelimiter, Part} from "./elements"
import {SealedChunk} from "./sealed"
import {tokenChunks, TokenChunk, settledLines, looksUpMatchedProp, parsedBy, OldParagraph, ReusableChunks, UsableChunk} from "./paragraphreuse"

class CompositeBlock {
  static create(type: number, value: number, from: number, parentHash: number, end: number) {
    let hash = (parentHash + (parentHash << 8) + type + (value << 4)) | 0
    return new CompositeBlock(type, value, from, hash, end, [], [])
  }

  /// @internal
  hashProp: [NodeProp<any>, any][]

  /// @internal Used only in list items
  blank = false

  constructor(readonly type: number,
              // Used for indentation in list items, markup character in lists
              readonly value: number,
              readonly from: number,
              readonly hash: number,
              public end: number,
              readonly children: Tree[],
              readonly positions: number[]) {
    this.hashProp = [[NodeProp.contextHash, hash]]
  }

  // Add a child, giving it this block's context hash. `ahead`, when
  // given, is how far past the child's end the parse had read when it
  // built the child; a reused child keeps the distance it has.
  addChild(child: Tree, pos: number, ahead?: number) {
    let reads = ahead != null && ahead > 0
    if (reads || child.prop(NodeProp.contextHash) != this.hash) {
      // Later props replace earlier ones with the same key.
      let props: [NodeProp<any> | number, any][] = [...child.propValues, [NodeProp.contextHash, this.hash]]
      if (reads) props.push([NodeProp.lookAhead, ahead])
      child = new Tree(child.type, child.children, child.positions, child.length, props)
    }
    this.children.push(child)
    this.positions.push(pos)
  }

  toTree(nodeSet: NodeSet, end = this.end) {
    let last = this.children.length - 1
    if (last >= 0) end = Math.max(end, this.positions[last] + this.children[last].length + this.from)
    let makeTree = groupMaker(this.hashProp)
    let {children, positions} = isMixed(this.children) ? groupRuns(this.children, this.positions, makeTree)
      : {children: this.children, positions: this.positions}
    return new Tree(nodeSet.types[this.type], children, positions, end - this.from).balance({makeTree})
  }
}

// The signature `Tree.balance` takes for building its groups.
type MakeTree = (children: readonly (Tree | TreeBuffer)[], positions: readonly number[], length: number) => Tree

// How far past its end the parse read when it built a node.
function readsAhead(node: Tree | TreeBuffer) {
  return node instanceof Tree ? node.prop(NodeProp.lookAhead) || 0 : 0
}

// Marks a block holding the rest of a paragraph a link reference
// definition was taken from. Its start depends on the definition
// before it, which is outside what its parse read.
const restOfParagraph = new NodeProp<boolean>({perNode: true})

// Whether a block, or the first block in a group, continues a paragraph.
function continuesParagraph(tree: Tree) {
  while (tree.type.isAnonymous && tree.children[0] instanceof Tree) tree = tree.children[0]
  return !!tree.prop(restOfParagraph)
}

// Build groups with the given context hash. A group records the
// furthest any of its children read past the group's end, so reuse can
// take it whole.
function groupMaker(hashProp: [NodeProp<any>, any][] | undefined): MakeTree {
  return (children, positions, length) => {
    let ahead = 0
    for (let i = 0; i < children.length; i++)
      ahead = Math.max(ahead, positions[i] + children[i].length + readsAhead(children[i]) - length)
    let props: [NodeProp<any>, any][] = hashProp ? hashProp.slice() : []
    if (ahead > 0) props.push([NodeProp.lookAhead, ahead])
    return new Tree(NodeType.none, children, positions, length, props)
  }
}

// Whether a block's children mix reused groups of nodes with other
// nodes. Balancing counts a group that holds anything but groups as
// one node, so a group taken whole and balanced together with a new
// node would hide its depth, and repeated edits would nest such groups
// ever deeper.
function isMixed(children: readonly Tree[]) {
  let groups = 0
  for (let ch of children) if (ch.type.isAnonymous) groups++
  return groups > 0 && groups < children.length
}

// Wrap each run of children that are not groups in a balanced group of
// its own, so that every child is a group whose size balancing counts.
function groupRuns(children: readonly Tree[], positions: readonly number[], makeTree: MakeTree) {
  let outChildren: Tree[] = [], outPositions: number[] = []
  for (let i = 0; i < children.length;) {
    if (children[i].type.isAnonymous) {
      outChildren.push(children[i])
      outPositions.push(positions[i++])
      continue
    }
    let start = i, from = positions[i]
    while (i < children.length && !children[i].type.isAnonymous) i++
    let run = children.slice(start, i), runPositions = positions.slice(start, i).map(p => p - from)
    let length = positions[i - 1] + children[i - 1].length - from
    outChildren.push(makeTree(run, runPositions, length).balance({makeTree}))
    outPositions.push(from)
  }
  return {children: outChildren, positions: outPositions}
}

export enum Type {
  None = 0,
  Document = 1,

  CodeBlock,
  FencedCode,
  Blockquote,
  HorizontalRule,
  BulletList,
  OrderedList,
  ListItem,
  ATXHeading1,
  ATXHeading2,
  ATXHeading3,
  ATXHeading4,
  ATXHeading5,
  ATXHeading6,
  SetextHeading1,
  SetextHeading2,
  HTMLBlock,
  LinkReference,
  Paragraph,
  CommentBlock,
  ProcessingInstructionBlock,

  // Inline
  Escape,
  Entity,
  HardBreak,
  Emphasis,
  StrongEmphasis,
  Link,
  Image,
  InlineCode,
  HTMLTag,
  Comment,
  ProcessingInstruction,
  Autolink,

  // Smaller tokens
  HeaderMark,
  QuoteMark,
  ListMark,
  LinkMark,
  EmphasisMark,
  CodeMark,
  CodeText,
  CodeInfo,
  LinkTitle,
  LinkLabel,
  URL
}

/// Data structure used to accumulate a block's content during [leaf
/// block parsing](#BlockParser.leaf).
export class LeafBlock {
  /// @internal
  marks: Element[] = []
  /// The block parsers active for this block.
  parsers: LeafBlockParser[] = []
  /// @internal
  /// The key of the leaf parsers' state once it stops changing.
  settled: string | null = null
  /// @internal
  /// The old version of the block, once looked up.
  old: OldParagraph | null | undefined = undefined
  /// @internal
  /// Whether the block holds the rest of a paragraph after a link
  /// reference definition.
  rest = false
  /// @internal
  /// The link reference definitions the paragraph began with, when the
  /// block holds the rest of it. They are added with the block, unless
  /// a table header ends the paragraph first, which makes them text.
  held: HeldDefinitions | null = null
  /// @internal
  /// The leaf holding the paragraph's lines before a link reference
  /// definition ended, when this one holds the lines after it.
  previous: LeafBlock | null = null

  /// @internal
  constructor(
    /// The start position of the block.
    readonly start: number,
    /// The block's text content.
    public content: string
  ) {}
}

// Link reference definitions waiting for the end of their paragraph,
// with the paragraph's text and marks up to the block after them.
interface HeldDefinitions {
  from: number
  content: string
  marks: Element[]
  // Each definition's own leaf, with the marks inside it, and the
  // marks between it and the next.
  definitions: {leaf: LeafBlock, elt: Element, after: Element[]}[]
}

// The columns of indentation that make a line code text.
const CodeIndent = 4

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

function skipForList(bl: CompositeBlock, cx: BlockContext, line: Line) {
  if (line.blank ||
      (bl != cx.block && line.indent >= cx.stack[line.depth + 1].value + line.baseIndent)) return true
  if (line.codeIndented) return false
  let size = (bl.type == Type.OrderedList ? isOrderedList : isBulletList)(line, cx, false)
  return size > 0 &&
    (bl.type != Type.BulletList || isHorizontalRule(line, cx, false) < 0) &&
    line.text.charCodeAt(line.pos + size - 1) == bl.value
}

const DefaultSkipMarkup: {[type: number]: (bl: CompositeBlock, cx: BlockContext, line: Line) => boolean} = {
  [Type.Blockquote](bl, cx, line) {
    // A `>` indented four columns past the container's content is text.
    if (line.next != 62 /* '>' */ || line.codeIndented) return false
    line.markers.push(elt(Type.QuoteMark, cx.lineStart + line.pos, cx.lineStart + line.pos + 1))
    skipQuoteMark(line)
    bl.end = cx.lineStart + line.text.length
    return true
  },
  [Type.ListItem](bl, cx, line) {
    if (line.blank) {
      if (bl.blank) return false // Can't continue an empty list item with a blank line
    } else {
      if (line.indent < line.baseIndent + bl.value) return false
      bl.blank = false
    }
    line.moveBaseColumn(line.baseIndent + bl.value)
    return true
  },
  [Type.OrderedList]: skipForList,
  [Type.BulletList]: skipForList,
  [Type.Document]() { return true }
}

export function space(ch: number) { return ch == 32 || ch == 9 || ch == 10 || ch == 13 }

function skipSpace(line: string, i = 0) {
  while (i < line.length && space(line.charCodeAt(i))) i++
  return i
}

function skipSpaceBack(line: string, i: number, to: number) {
  while (i > to && space(line.charCodeAt(i - 1))) i--
  return i
}

function isFencedCode(line: Line) {
  if (line.next != 96 && line.next != 126 /* '`~' */) return -1
  let pos = line.pos + 1
  while (pos < line.text.length && line.text.charCodeAt(pos) == line.next) pos++
  if (pos < line.pos + 3) return -1
  if (line.next == 96) for (let i = pos; i < line.text.length; i++) if (line.text.charCodeAt(i) == 96) return -1
  return pos
}

// A tab after the marker counts as its space, as it does when a line
// continues a quote (see `DefaultSkipMarkup`).
function isBlockquote(line: Line) {
  return line.next == 62 /* '>' */
}

// Move the line's base past a quote marker and the one column of space
// that may follow it. A tab there fills that column and leaves the rest
// of its width as indentation of the quote's content.
function skipQuoteMark(line: Line) {
  if (space(line.text.charCodeAt(line.pos + 1))) line.moveBaseColumn(line.indent + 2)
  else line.moveBase(line.pos + 1)
}

function isHorizontalRule(line: Line, cx: BlockContext, breaking: boolean) {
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
      cx.parser.leafBlockParsers.indexOf(DefaultLeafBlocks.SetextHeading) > -1) return -1
  return count < 3 ? -1 : 1
}

function isBulletList(line: Line, cx: BlockContext, breaking: boolean) {
  return (line.next == 45 || line.next == 43 || line.next == 42 /* '-+*' */) &&
    (line.pos == line.text.length - 1 || space(line.text.charCodeAt(line.pos + 1))) &&
    (!breaking || line.skipSpace(line.pos + 2) < line.text.length) ? 1 : -1
}

function isOrderedList(line: Line, cx: BlockContext, breaking: boolean) {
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

function isAtxHeading(line: Line) {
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

const EmptyLine = /^[ \t]*$/, CommentEnd = /-->/, ProcessingEnd = /\?>/
const HTMLBlockStyle = [
  [/^<(?:script|pre|style|textarea)(?:\s|>|$)/i, /<\/(?:script|pre|style|textarea)>/i],
  [/^\s*<!--/, CommentEnd],
  [/^\s*<\?/, ProcessingEnd],
  [/^\s*<![A-Z]/, />/],
  [/^\s*<!\[CDATA\[/, /\]\]>/],
  [/^\s*<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h1|h2|h3|h4|h5|h6|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|section|source|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:\s|\/?>|$)/i, EmptyLine],
  [/^\s*(?:<\/[a-z][\w-]*\s*>|<[a-z][\w-]*(\s+[a-z:_][\w-.]*(?:\s*=\s*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*\s*>)\s*$/i, EmptyLine]
]

function isHTMLBlock(line: Line, _cx: BlockContext, breaking: boolean) {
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

function getListIndent(line: Line, pos: number) {
  let indentAfter = line.countIndent(pos, line.pos, line.indent)
  let skipped = line.skipSpace(pos)
  let indented = line.countIndent(skipped, pos, indentAfter)
  return indented >= indentAfter + 5 || skipped == line.text.length ? indentAfter + 1 : indented
}

// Return type for block parsing functions. Can be either:
//
// - false to indicate that nothing was matched and lower-precedence
//   parsers should run.
//
// - true to indicate that a leaf block was parsed and the stream
//   was advanced past its content.
//
// - null to indicate that a context was opened and block parsing
//   should continue on this line.
type BlockResult = boolean | null

function addCodeText(marks: Element[], from: number, to: number) {
  let last = marks.length - 1
  if (last >= 0 && marks[last].to == from && marks[last].type == Type.CodeText) (marks[last] as any).to = to
  else marks.push(elt(Type.CodeText, from, to))
}

// Rules for parsing blocks. A return value of false means the rule
// doesn't apply here, true means it does. When true is returned and
// `p.line` has been updated, the rule is assumed to have consumed a
// leaf block. Otherwise, it is assumed to have opened a context.
const DefaultBlockParsers: {[name: string]: ((cx: BlockContext, line: Line) => BlockResult) | undefined} = {
  LinkReference: undefined,

  IndentedCode(cx, line) {
    if (!line.codeIndented || line.blank) return false
    let start = line.findColumn(line.baseIndent + CodeIndent)
    let from = cx.lineStart + start, to = cx.lineStart + line.text.length
    let marks: Element[] = [], pendingMarks: Element[] = []
    addCodeText(marks, from, to)
    while (cx.nextLine() && line.depth >= cx.stack.length) {
      if (line.blank) {
        addCodeText(pendingMarks, cx.lineStart - 1, cx.lineStart)
        for (let m of line.markers) pendingMarks.push(m)
      } else if (!line.codeIndented) {
        break
      } else {
        if (pendingMarks.length) {
          for (let m of pendingMarks) {
            if (m.type == Type.CodeText) addCodeText(marks, m.from, m.to)
            else marks.push(m)
          }
          pendingMarks = []
        }
        addCodeText(marks, cx.lineStart - 1, cx.lineStart)
        for (let m of line.markers) marks.push(m)
        to = cx.lineStart + line.text.length
        let codeStart = cx.lineStart + line.findColumn(line.baseIndent + CodeIndent)
        if (codeStart < to) addCodeText(marks, codeStart, to)
      }
    }
    if (pendingMarks.length) {
      pendingMarks = pendingMarks.filter(m => m.type != Type.CodeText)
      if (pendingMarks.length) line.markers = pendingMarks.concat(line.markers)
    }

    cx.addNode(cx.buffer.writeElements(marks, -from).finish(Type.CodeBlock, to - from), from)
    return true
  },

  FencedCode(cx, line) {
    let fenceEnd = isFencedCode(line)
    if (fenceEnd < 0) return false
    let from = cx.lineStart + line.pos, ch = line.next, len = fenceEnd - line.pos
    let infoFrom = line.skipSpace(fenceEnd), infoTo = skipSpaceBack(line.text, line.text.length, infoFrom)
    let marks: Element[] = [elt(Type.CodeMark, from, from + len)]
    if (infoFrom < infoTo)
      marks.push(elt(Type.CodeInfo, cx.lineStart + infoFrom, cx.lineStart + infoTo))

    for (let first = true, empty = true, hasLine = false; cx.nextLine() && line.depth >= cx.stack.length; first = false) {
      let i = line.pos
      if (!line.codeIndented)
        while (i < line.text.length && line.text.charCodeAt(i) == ch) i++
      if (i - line.pos >= len && line.skipSpace(i) == line.text.length) {
        for (let m of line.markers) marks.push(m)
        if (empty && hasLine) addCodeText(marks, cx.lineStart - 1, cx.lineStart)
        marks.push(elt(Type.CodeMark, cx.lineStart + line.pos, cx.lineStart + i))
        cx.nextLine()
        break
      } else {
        hasLine = true
        if (!first) { addCodeText(marks, cx.lineStart - 1, cx.lineStart); empty = false }
        for (let m of line.markers) marks.push(m)
        let textStart = cx.lineStart + line.basePos, textEnd = cx.lineStart + line.text.length
        if (textStart < textEnd) { addCodeText(marks, textStart, textEnd); empty = false }
      }
    }
    cx.addNode(cx.buffer.writeElements(marks, -from)
      .finish(Type.FencedCode, cx.prevLineEnd() - from), from)
    return true
  },

  Blockquote(cx, line) {
    if (!isBlockquote(line)) return false
    cx.startContext(Type.Blockquote, line.pos)
    cx.addNode(Type.QuoteMark, cx.lineStart + line.pos, cx.lineStart + line.pos + 1)
    skipQuoteMark(line)
    return null
  },

  HorizontalRule(cx, line) {
    if (isHorizontalRule(line, cx, false) < 0) return false
    let from = cx.lineStart + line.pos
    cx.nextLine()
    cx.addNode(Type.HorizontalRule, from)
    return true
  },

  BulletList(cx, line) {
    let size = isBulletList(line, cx, false)
    if (size < 0) return false
    if (cx.block.type != Type.BulletList)
      cx.startContext(Type.BulletList, line.basePos, line.next)
    let newBase = getListIndent(line, line.pos + 1)
    cx.startContext(Type.ListItem, line.basePos, newBase - line.baseIndent)
    cx.addNode(Type.ListMark, cx.lineStart + line.pos, cx.lineStart + line.pos + size)
    line.moveBaseColumn(newBase)
    cx.block.blank = line.skipSpace(line.basePos) == line.text.length
    return null
  },

  OrderedList(cx, line) {
    let size = isOrderedList(line, cx, false)
    if (size < 0) return false
    if (cx.block.type != Type.OrderedList)
      cx.startContext(Type.OrderedList, line.basePos, line.text.charCodeAt(line.pos + size - 1))
    let newBase = getListIndent(line, line.pos + size)
    cx.startContext(Type.ListItem, line.basePos, newBase - line.baseIndent)
    cx.addNode(Type.ListMark, cx.lineStart + line.pos, cx.lineStart + line.pos + size)
    line.moveBaseColumn(newBase)
    cx.block.blank = line.skipSpace(line.basePos) == line.text.length
    return null
  },

  ATXHeading(cx, line) {
    let size = isAtxHeading(line)
    if (size < 0) return false
    let off = line.pos, from = cx.lineStart + off
    let endOfSpace = skipSpaceBack(line.text, line.text.length, off), after = endOfSpace
    while (after > off && line.text.charCodeAt(after - 1) == line.next) after--
    if (after == endOfSpace || after == off || !space(line.text.charCodeAt(after - 1))) after = line.text.length
    let buf = cx.buffer
      .write(Type.HeaderMark, 0, size)
      .writeElements(cx.parser.parseInline(line.text.slice(off + size + 1, after), from + size + 1), -from)
    if (after < line.text.length) buf.write(Type.HeaderMark, after - off, endOfSpace - off)
    let node = buf.finish(Type.ATXHeading1 - 1 + size, line.text.length - off)
    cx.nextLine()
    cx.addNode(node, from)
    return true
  },

  HTMLBlock(cx, line) {
    let type = isHTMLBlock(line, cx, false)
    if (type < 0) return false
    let from = cx.lineStart + line.pos, end = HTMLBlockStyle[type][1]
    let marks: Element[] = [], trailing = end != EmptyLine
    // `line.text` holds the container markers, which a blank line
    // inside a quote still has.
    let ended = () => end == EmptyLine ? line.next < 0 : end.test(line.text)
    while (!ended() && cx.nextLine()) {
      if (line.depth < cx.stack.length) { trailing = false; break }
      // A blank line ending the block isn't part of it.
      if (trailing || !ended()) for (let m of line.markers) marks.push(m)
    }
    if (trailing) cx.nextLine()
    let nodeType = end == CommentEnd ? Type.CommentBlock : end == ProcessingEnd ? Type.ProcessingInstructionBlock : Type.HTMLBlock
    let to = cx.prevLineEnd()
    cx.addNode(cx.buffer.writeElements(marks, -from).finish(nodeType, to - from), from)
    return true
  },

  SetextHeading: undefined // Specifies relative precedence for block-continue function
}

const enum RefStage { Failed = -1, Start, Label, Link, Title }

// This implements a state machine that incrementally parses link references. At each
// next line, it looks ahead to see if the line continues the reference or not. If it
// doesn't and a valid link is available ending before that line, it finishes that.
// Similarly, on `finish` (when the leaf is terminated by external circumstances), it
// creates a link reference if there's a valid reference up to the current point.
// It fails as soon as no later line can make the reference valid, and while a
// title is open it looks only at each new line until one can close it, so the
// lines of a long paragraph are each read a bounded number of times.
class LinkReferenceParser implements LeafBlockParser {
  stage = RefStage.Start
  elts: Element[] = []
  pos = 0
  start: number
  // The character that closes the open title, or -1.
  titleCloser = -1
  // While a title that starts on a line after the URL is open, the
  // content length at the end of the URL's line, where the reference
  // ends if the title doesn't close validly. Otherwise -1.
  fallback = -1
  // The leaf holding the rest of the paragraph once the reference ended
  // before the lines its title was read from.
  rest: LeafBlock | null = null
  // The definitions held for the paragraph once the reference ended at
  // the end of the lines read.
  held: HeldDefinitions | null = null

  constructor(leaf: LeafBlock) {
    this.start = leaf.start
    this.advance(leaf.content)
  }

  nextLine(cx: BlockContext, line: Line, leaf: LeafBlock) {
    if (this.stage == RefStage.Failed) return false
    let text = line.scrub()
    if (this.titleCloser > -1 && unescapedAfter(text, this.titleCloser, 0) < 0)
      return this.fallback > -1 && setextUnderline(cx, line) > -1 && this.completeBefore(cx, leaf, this.fallback)
    let content = leaf.content + "\n" + text
    let finish = this.advance(content)
    if (finish < 0 || finish == content.length) return false
    if (finish < leaf.content.length) return this.completeBefore(cx, leaf, finish)
    this.held = cx.holdDefinition(leaf, this.reference(finish), leaf.content.length + 1)
    return true
  }

  settledKey() { return this.stage == RefStage.Failed ? "" : null }

  finish(cx: BlockContext, leaf: LeafBlock) {
    if ((this.stage == RefStage.Link || this.stage == RefStage.Title) && skipSpace(leaf.content, this.pos) == leaf.content.length)
      return this.complete(cx, leaf, leaf.content.length)
    if (this.fallback < 0) return false
    this.completeBefore(cx, leaf, this.fallback)
    cx.finishLeaf(this.rest!)
    return true
  }

  complete(cx: BlockContext, leaf: LeafBlock, len: number) {
    cx.addLeafElement(leaf, this.reference(len))
    return true
  }

  // End the reference at `len`, before lines of the leaf that then
  // start the rest of the paragraph.
  completeBefore(cx: BlockContext, leaf: LeafBlock, len: number) {
    this.rest = cx.splitLeaf(leaf, this.reference(len))
    return true
  }

  reference(len: number) {
    return elt(Type.LinkReference, this.start, this.start + len, this.elts)
  }

  nextStage(elt: Element | null | false) {
    if (elt) {
      this.pos = elt.to - this.start
      this.elts.push(elt)
      this.stage++
      return true
    }
    if (elt === false) this.stage = RefStage.Failed
    return false
  }

  advance(content: string) {
    for (;;) {
      if (this.stage == RefStage.Failed) {
        return -1
      } else if (this.stage == RefStage.Start) {
        if (!this.nextStage(parseLinkLabel(content, this.pos, this.start, true))) return -1
        if (content.charCodeAt(this.pos) != 58 /* ':' */) return this.stage = RefStage.Failed
        this.elts.push(elt(Type.LinkMark, this.pos + this.start, this.pos + this.start + 1))
        this.pos++
      } else if (this.stage == RefStage.Label) {
        if (!this.nextStage(parseURL(content, skipSpace(content, this.pos), this.start))) return -1
      } else if (this.stage == RefStage.Link) {
        this.titleCloser = this.fallback = -1
        let skip = skipSpace(content, this.pos), title: Element | null | false = false
        if (skip > this.pos) {
          title = parseLinkTitle(content, skip, this.start)
          if (title) {
            let titleEnd = lineEnd(content, title.to - this.start)
            if (titleEnd > 0) {
              this.nextStage(title)
              return titleEnd < content.length ? titleEnd : -1
            }
          }
        }
        // Without a title, the reference ends at the URL's line, when
        // only space follows the URL there. A title still open may
        // close on a later line and end it there instead.
        let end = lineEnd(content, this.pos)
        if (title === null) {
          let open = content.charCodeAt(skip)
          this.titleCloser = open == 40 /* '(' */ ? 41 /* ')' */ : open
          this.fallback = end
          return -1
        }
        if (end > -1) return end < content.length ? end : -1
        this.stage = RefStage.Failed
        return -1
      } else { // RefStage.Title
        return lineEnd(content, this.pos)
      }
    }
  }
}

function lineEnd(text: string, pos: number) {
  for (; pos < text.length; pos++) {
    let next = text.charCodeAt(pos)
    if (next == 10) break
    if (!space(next)) return -1
  }
  return pos
}

// The end of the setext heading underline on `line` that a paragraph
// in the innermost open block can take, or -1.
function setextUnderline(cx: BlockContext, line: Line) {
  return line.depth < cx.stack.length ? -1 : isSetextUnderline(line)
}

/// @internal
/// Whether the leaf's heading parser reads the line as its underline,
/// which ends the paragraph as a heading.
export function underlinesLeaf(cx: BlockContext, line: Line, leaf: LeafBlock) {
  return leaf.parsers.some(p => p instanceof SetextHeadingParser) && setextUnderline(cx, line) > -1
}

class SetextHeadingParser implements LeafBlockParser {
  nextLine(cx: BlockContext, line: Line, leaf: LeafBlock) {
    let underline = setextUnderline(cx, line)
    let next = line.next
    if (underline < 0) return false
    let underlineMark = elt(Type.HeaderMark, cx.lineStart + line.pos, cx.lineStart + underline)
    for (let m of line.markers) leaf.marks.push(m)
    cx.nextLine()
    cx.addLeafElement(leaf, elt(next == 61 ? Type.SetextHeading1 : Type.SetextHeading2, leaf.start, cx.prevLineEnd(), [
      ...cx.parser.parseInline(leaf.content, leaf.start),
      underlineMark
    ]))
    return true
  }

  finish() {
    return false
  }

  settledKey() { return "s" }
}

const DefaultLeafBlocks: {[name: string]: (cx: BlockContext, leaf: LeafBlock) => LeafBlockParser | null} = {
  LinkReference(_, leaf) { return leaf.content.charCodeAt(0) == 91 /* '[' */ ? new LinkReferenceParser(leaf) : null },
  SetextHeading() { return new SetextHeadingParser }
}

// An empty list item and a list starting past 1 can't interrupt a
// paragraph, but a line that doesn't continue every open container is
// outside the paragraph's block, so it can start them. A custom HTML
// tag can't start a block on such a line: the line is then text that
// continues the paragraph, which is what makes it lazy.
function inParagraphBlock(cx: BlockContext, line: Line) {
  return line.depth == cx.stack.length
}

const DefaultEndLeaf: readonly ((cx: BlockContext, line: Line) => boolean)[] = [
  (_, line) => isAtxHeading(line) >= 0,
  (_, line) => isFencedCode(line) >= 0,
  (_, line) => isBlockquote(line),
  (p, line) => isBulletList(line, p, inParagraphBlock(p, line)) >= 0,
  (p, line) => isOrderedList(line, p, inParagraphBlock(p, line)) >= 0,
  (p, line) => isHorizontalRule(line, p, true) >= 0,
  (p, line) => isHTMLBlock(line, p, true) >= 0
]

// End-of-leaf checks that read only the line, the line after it, the
// block stack, and leaf parsers' settled state. Lines a parse kept can
// skip them when every check is one of these.
const lineLocalEnds = new WeakSet<Function>(DefaultEndLeaf)

/// @internal
/// Mark an end-of-leaf check as reading only what `lineLocalEnds`
/// allows.
export function lineLocalEnd<F extends Function>(f: F): F {
  lineLocalEnds.add(f)
  return f
}

// End-of-leaf checks after which the line goes on as paragraph text in
// a leaf of its own, rather than starting a block. They also run on
// lines indented as code.
const leafRestarts = new WeakSet<Function>()

/// @internal
/// Mark an end-of-leaf check as one that starts a new leaf at the line.
export function restartsLeaf<F extends Function>(f: F): F {
  leafRestarts.add(f)
  return f
}

// A leaf ended by a table header, which reads as paragraph text: the
// link reference definitions its paragraph began with are text too.
function paragraphText(leaf: LeafBlock) {
  let {held} = leaf
  if (!held) {
    leaf.parsers = leaf.parsers.filter(p => !(p instanceof LinkReferenceParser))
    return leaf
  }
  let text = new LeafBlock(held.from, held.content + leaf.content)
  text.marks = held.marks.concat(leaf.marks)
  text.rest = held.definitions[0].leaf.rest
  return text
}

// The key naming a leaf's parsers when none of them will change state
// again, or null.
function settledKey(leaf: LeafBlock) {
  let parts: string[] = []
  for (let parser of leaf.parsers) {
    let part = parser.settledKey ? parser.settledKey() : null
    if (part == null) return null
    parts.push(part)
  }
  return parts.join(" ")
}

const scanLineResult = {text: "", end: 0}

/// Block-level parsing functions get access to this context object.
export class BlockContext implements PartialParse {
  /// @internal
  block: CompositeBlock
  /// @internal
  stack: CompositeBlock[]
  /// @internal
  readonly line = new Line()
  private atEnd = false
  private fragments: FragmentCursor | null
  /// @internal
  to: number
  /// For reused nodes on gaps, we can't directly put the original
  /// node into the tree, since that may be bigger than its parent.
  /// When this happens, we create a dummy tree that is replaced by
  /// the proper node in `injectGaps` @internal
  reusePlaceholders: Map<Tree, Tree> = new Map
  stoppedAt: number | null = null

  /// The start of the current line.
  lineStart: number
  /// The absolute (non-gap-adjusted) position of the line @internal
  absoluteLineStart: number
  /// The range index that absoluteLineStart points into @internal
  rangeI = 0
  /// @internal
  absoluteLineEnd: number

  /// @internal
  readonly rangeMap: RangeMap

  /// @internal
  constructor(
    /// The parser configuration used.
    readonly parser: MarkdownParser,
    /// @internal
    readonly input: Input,
    fragments: readonly TreeFragment[],
    /// @internal
    readonly ranges: readonly {from: number, to: number}[],
  ) {
    this.rangeMap = new RangeMap(ranges)
    this.to = ranges[ranges.length - 1].to
    this.lineStart = this.absoluteLineStart = this.absoluteLineEnd = ranges[0].from
    this.block = CompositeBlock.create(Type.Document, 0, this.lineStart, 0, 0)
    this.stack = [this.block]
    this.fragments = fragments.length ? new FragmentCursor(fragments, input, this.rangeMap) : null
    this.readLine()
  }

  get parsedPos() {
    return this.absoluteLineStart
  }

  // The document position just past the furthest text the parse has
  // read, counting the end of the parsed text as one character. A
  // block the parse builds depends on no text past this point, which
  // it records so a later parse can tell whether to reuse it.
  private readTo = 0

  advance() {
    if (this.stoppedAt != null && this.absoluteLineStart > this.stoppedAt)
      return this.finish()

    let {line} = this
    for (;;) {
      for (let markI = 0;;) {
        let next = line.depth < this.stack.length ? this.stack[this.stack.length - 1] : null
        while (markI < line.markers.length && (!next || line.markers[markI].from < next.end)) {
          let mark = line.markers[markI++]
          this.addNode(mark.type, mark.from, mark.to)
        }
        if (!next) break
        this.finishContext()
      }
      if (line.pos < line.text.length) break
      // Empty line
      if (!this.nextLine()) return this.finish()
    }

    if (this.fragments && this.reuseFragment(line.basePos)) return null

    start: for (;;) {
      for (let type of this.parser.blockParsers) if (type) {
        let result = type(this, line)
        if (result != false) {
          if (result == true) return null
          line.forward()
          continue start
        }
      }
      break
    }
    if (line.blank)
      return this.nextLine() ? null : this.finish()

    let leaf = this.leafLines(this.startLeaf(false))
    if (leaf) this.finishLeaf(leaf)
    return null
  }

  // Start a leaf block at the current line's content.
  private startLeaf(rest: boolean, previous: LeafBlock | null = null) {
    let {line} = this
    return this.leafAt(this.lineStart + line.pos, line.text.slice(line.pos), rest, previous)
  }

  private leafAt(start: number, content: string, rest: boolean, previous: LeafBlock | null = null) {
    let leaf = new LeafBlock(start, content)
    leaf.rest = rest
    leaf.previous = previous
    for (let parse of this.parser.leafBlockParsers) if (parse) {
      let parser = parse!(this, leaf)
      if (parser) leaf.parsers.push(parser!)
    }
    return leaf
  }

  // Add the leaf's further lines. Returns the leaf the lines end in, or
  // null when a leaf parser finished the block. A line that ends a link
  // reference definition starts a leaf holding the rest of the
  // paragraph the definition was taken from, so it is read as
  // paragraph text, not as the start of a block.
  private leafLines(leaf: LeafBlock): LeafBlock | null {
    let {line} = this, skip = this.parser.linesLocal && this.stack.length == 1 && this.ranges.length == 1
    lines: while (this.nextLine()) {
      if (line.blank) break
      if (skip && this.takeKeptLines(leaf)) continue
      for (let stop of this.parser.endLeafBlock) {
        let restart = leafRestarts.has(stop)
        if ((restart || !line.codeIndented) && stop(this, line, leaf)) {
          if (!restart) break lines
          this.finishLeaf(paragraphText(leaf))
          for (let m of line.markers) this.addNode(m.type, m.from, m.to)
          leaf = this.startLeaf(true)
          continue lines
        }
      }
      for (let i = 0; i < leaf.parsers.length; i++) if (leaf.parsers[i].nextLine(this, line, leaf)) {
        let parser = leaf.parsers[i]
        if (!(parser instanceof LinkReferenceParser)) return null
        // The definition ended before lines already read, which start
        // the rest of the paragraph. This line continues that.
        if (parser.rest) {
          leaf = parser.rest
          i = -1
          continue
        }
        // Under definitions alone, a `---` line underlines no heading,
        // so it is a thematic break, which interrupts a paragraph.
        let held = parser.held!
        if (!line.codeIndented && isHorizontalRule(line, this, false) >= 0) {
          this.addDefinitions(held)
          return null
        }
        let previous = leaf
        // A line shaped like a heading underline fixes the definitions
        // before it, as GitHub's parser does: no table header turns them
        // into text after that.
        if (!line.codeIndented && setextUnderline(this, line) > -1) {
          this.addDefinitions(held)
          for (let m of line.markers) this.addNode(m.type, m.from, m.to)
          leaf = this.startLeaf(true, previous)
          continue lines
        }
        // The rest of the paragraph starts after this line's markup, which
        // its text holds as spaces.
        held.content += line.scrub().slice(0, line.pos)
        for (let m of line.markers) { held.marks.push(m); held.definitions[held.definitions.length - 1].after.push(m) }
        leaf = this.startLeaf(true, previous)
        leaf.held = held
        continue lines
      }
      leaf.content += "\n" + line.scrub()
      for (let m of line.markers) leaf.marks.push(m)
    }
    return leaf
  }

  // In a top-level paragraph, take the current line and the ones after
  // it in one step when the old version of the paragraph held them, a
  // fragment kept each of them and the line after it, and the leaf
  // parsers are in the state the old parse had settled in. Each of
  // those lines then continues the paragraph, as it did before. The
  // last line taken becomes the current line.
  private takeKeptLines(leaf: LeafBlock) {
    if ((leaf.settled = settledKey(leaf)) == null) return false
    if (!this.fragments) return false
    let {fragments} = this.fragments, start = this.lineStart, end = start + this.line.text.length
    // Look the old paragraph up once, at the first line whose line break
    // before it was kept. It is found through the first kept text of
    // this one, so lines taken later lie past its first line.
    if (leaf.old === undefined) {
      if (!fragments.some(f => f.from < start && start <= f.to)) return false
      leaf.old = OldParagraph.find(fragments, leaf.start, start + 1, this.parser, Type.Paragraph, Type.Document)
    }
    let old = leaf.old
    if (!old || old.settled != leaf.settled) return false
    let frag = old.keeping(start - 1, start)
    if (!frag) return false
    // The last line taken must be followed by a kept line and its line
    // break, and lie in the old paragraph and the parse range.
    let bound = Math.min(frag.to, old.to - frag.offset + 1, this.to)
    if (bound <= start) return false
    let text = this.input.read(start, bound)
    let next = text.lastIndexOf("\n"), last = next < 0 ? -1 : text.lastIndexOf("\n", next - 1)
    if (last < end - start) return false
    this.readTo = Math.max(this.readTo, start + next + 1)
    leaf.content += "\n" + text.slice(0, last)
    this.lineStart = this.absoluteLineStart = start + text.lastIndexOf("\n", last - 1) + 1
    this.readLine()
    return true
  }

  stopAt(pos: number) {
    if (this.stoppedAt != null && this.stoppedAt < pos) throw new RangeError("Can't move stoppedAt forward")
    this.stoppedAt = pos
  }

  private reuseFragment(start: number) {
    // `start` is an offset into the line's text, which may run across gaps.
    let pos = this.rangeMap.toAbsolute(this.lineStart + start)
    if (!this.fragments!.moveTo(pos, this.absoluteLineStart, this.rangeI) ||
        !this.fragments!.matches(this.block.hash)) return false
    let taken = this.fragments!.takeNodes(this)
    if (!taken) return false
    this.absoluteLineStart += taken
    this.lineStart = this.rangeMap.toRelative(this.absoluteLineStart)
    this.moveRangeI()
    if (this.absoluteLineStart < this.to) {
      this.lineStart++
      this.absoluteLineStart++
      this.moveRangeI()
      this.readLine()
    } else {
      this.atEnd = true
      this.readLine()
    }
    return true
  }

  /// The number of parent blocks surrounding the current block.
  get depth() {
    return this.stack.length
  }

  /// Get the type of the parent block at the given depth. When no
  /// depth is passed, return the type of the innermost parent.
  parentType(depth = this.depth - 1) {
    return this.parser.nodeSet.types[this.stack[depth].type]
  }

  /// Move to the next input line. This should only be called by
  /// (non-composite) [block parsers](#BlockParser.parse) that consume
  /// the line directly, or leaf block parser
  /// [`nextLine`](#LeafBlockParser.nextLine) methods when they
  /// consume the current line (and return true).
  nextLine() {
    this.lineStart += this.line.text.length
    if (this.absoluteLineEnd >= this.to) {
      this.absoluteLineStart = this.absoluteLineEnd
      this.atEnd = true
      this.readLine()
      return false
    } else {
      this.lineStart++
      this.absoluteLineStart = this.absoluteLineEnd + 1
      this.moveRangeI()
      this.readLine()
      return true
    }
  }

  /// Retrieve the text of the line after the current one, without
  /// actually moving the context's current line forward.
  peekLine() {
    let start = this.absoluteLineEnd + 1, rangeI = this.rangeMap.rangeAt(start)
    return this.scanLine(Math.max(start, this.ranges[rangeI].from), rangeI).text
  }

  /// @internal
  /// The line after the current one, with its markup skipped, when it
  /// continues every block the current line is in, or null when it is
  /// a lazy continuation line or there is none.
  peekContinuedLine() {
    if (this.absoluteLineEnd >= this.to) return null
    // The markup skipping functions update the blocks for the line they
    // read, which this one isn't yet.
    let saved = this.stack.map(block => [block.end, block.blank] as const)
    let line = new Line(), continued = true
    line.reset(this.peekLine())
    for (; continued && line.depth < this.stack.length; line.depth++) {
      let block = this.stack[line.depth]
      continued = this.parser.skipContextMarkup[block.type](block, this, line)
      line.forward()
    }
    this.stack.forEach((block, i) => { block.end = saved[i][0]; block.blank = saved[i][1] })
    return continued ? line : null
  }

  private moveRangeI() {
    while (this.rangeI < this.ranges.length - 1 && this.absoluteLineStart >= this.ranges[this.rangeI].to) {
      this.rangeI++
      this.absoluteLineStart = Math.max(this.absoluteLineStart, this.ranges[this.rangeI].from)
    }
  }

  /// @internal
  /// Collect the text for the next line.
  scanLine(start: number, rangeI: number) {
    let r = scanLineResult, {ranges} = this
    if (start >= this.to) {
      r.end = start
      r.text = ""
      this.readTo = Math.max(this.readTo, this.to + 1)
      return r
    }
    let text = this.lineChunkAt(start, rangeI)
    r.end = start + text.length
    // Text that reaches a range's end continues in the next range: a
    // line break there lies in the gap after it.
    if (rangeI < ranges.length - 1 && ranges[rangeI].to == r.end) {
      let parts = [text]
      while (rangeI < ranges.length - 1 && ranges[rangeI].to == r.end) {
        rangeI++
        let part = this.lineChunkAt(ranges[rangeI].from, rangeI)
        parts.push(part)
        r.end = ranges[rangeI].from + part.length
      }
      text = parts.join("")
    }
    r.text = text
    // The line's text and what follows it: a line break or the end.
    this.readTo = Math.max(this.readTo, r.end + 1)
    return r
  }

  /// @internal
  /// Populate this.line with the content of the next line. Skip
  /// leading characters covered by composite blocks.
  readLine() {
    let {line} = this, {text, end} = this.scanLine(this.absoluteLineStart, this.rangeI)
    this.absoluteLineEnd = end
    line.reset(text)
    for (; line.depth < this.stack.length; line.depth++) {
      let cx = this.stack[line.depth], handler = this.parser.skipContextMarkup[cx.type]
      if (!handler) throw new Error("Unhandled block context " + Type[cx.type])
      let marks = this.line.markers.length
      if (!handler(cx, this, line)) {
        if (this.line.markers.length > marks)
          cx.end = this.line.markers[this.line.markers.length - 1].to
        line.forward()
        break
      }
      line.forward()
    }
  }

  // The text of the line at `pos` up to the end of range `rangeI`.
  private lineChunkAt(pos: number, rangeI: number) {
    let end = Math.min(this.to, this.ranges[rangeI].to)
    let next = this.input.chunk(pos)
    if (pos + next.length > end) next = next.slice(0, end - pos)
    if (this.input.lineChunks) return next == "\n" ? "" : next
    let eol = next.indexOf("\n")
    return eol < 0 ? next : next.slice(0, eol)
  }

  /// The end position of the previous line.
  prevLineEnd() { return this.atEnd ? this.lineStart : this.lineStart - 1 }

  /// @internal
  startContext(type: Type, start: number, value = 0) {
    this.block = CompositeBlock.create(type, value, this.lineStart + start, this.block.hash, this.lineStart + this.line.text.length)
    this.stack.push(this.block)
  }

  /// Start a composite block. Should only be called from [block
  /// parser functions](#BlockParser.parse) that return null.
  startComposite(type: string, start: number, value = 0) {
    this.startContext(this.parser.getNodeType(type), start, value)
  }

  /// @internal
  addNode(block: Type | Tree, from: number, to?: number) {
    if (typeof block == "number") block = new Tree(this.parser.nodeSet.types[block], none, none, (to ?? this.prevLineEnd()) - from)
    this.addBuilt(this.block, block, from)
  }

  /// Add a block element. Can be called by [block
  /// parsers](#BlockParser.parse).
  addElement(elt: Element) {
    this.addBuilt(this.block, elt.toTree(this.parser.nodeSet), elt.from)
  }

  /// @internal
  /// Count the text a reused node read as read by this parse, up to
  /// `pos`, so the blocks around it record it.
  readThrough(pos: number) {
    if (pos > this.readTo) this.readTo = pos
  }

  // Add a node this parse built to `parent`. A block records how far
  // past its end the parse has read.
  private addBuilt(parent: CompositeBlock, tree: Tree, from: number) {
    let ahead = tree.type.is("Block") ? this.readTo - this.rangeMap.endToAbsolute(from + tree.length) : 0
    parent.addChild(tree, from - parent.from, ahead)
  }

  /// Add a block element from a [leaf parser](#LeafBlockParser). This
  /// makes sure any extra composite block markup (such as blockquote
  /// markers) inside the block are also added to the syntax tree.
  addLeafElement(leaf: LeafBlock, elt: Element) {
    this.addLeaf(leaf, this.buffer
      .writeElements(injectMarks(elt.children, leaf.marks), -elt.from)
      .finish(elt.type, elt.to - elt.from), elt.from)
  }

  /// @internal
  /// Add `elt`, which ends before a line break in `leaf`'s content, and
  /// return a leaf holding the content after that break.
  splitLeaf(leaf: LeafBlock, elt: Element): LeafBlock {
    let start = skipSpace(leaf.content, elt.to - leaf.start + 1)
    let restMarks = leaf.marks.filter(m => m.from >= leaf.start + start)
    let held = this.holdDefinition(leaf, elt, start)
    let rest = this.leafAt(leaf.start + start, leaf.content.slice(start), true, leaf)
    rest.marks = restMarks
    rest.held = held
    return rest
  }

  /// @internal
  /// Hold the definition `elt` that the leaf starts with until its
  /// paragraph ends. The paragraph's text goes on at `start` in the
  /// leaf's content, or on the next line when that is past its end.
  holdDefinition(leaf: LeafBlock, elt: Element, start: number): HeldDefinitions {
    let {marks} = leaf, i = 0, j
    while (i < marks.length && marks[i].to <= elt.to) i++
    for (j = i; j < marks.length && marks[j].to <= leaf.start + start; j++) {}
    let after = marks.slice(i, j)
    let held = leaf.held || {from: leaf.start, content: "", marks: [], definitions: []}
    held.content += leaf.content.slice(0, start) + (start > leaf.content.length ? "\n" : "")
    for (let k = 0; k < j; k++) held.marks.push(marks[k])
    held.definitions.push({leaf, elt, after})
    leaf.marks = marks.slice(0, i)
    leaf.held = null
    return held
  }

  /// @internal
  addDefinitions(held: HeldDefinitions) {
    for (let {leaf, elt, after} of held.definitions) {
      this.addLeafElement(leaf, elt)
      for (let m of after) this.addNode(m.type, m.from, m.to)
    }
  }

  // Add a tree built from a leaf, with `props` and the mark of the rest
  // of a paragraph.
  private addLeaf(leaf: LeafBlock, tree: Tree, from: number, props: [NodeProp<any>, any][] = []) {
    if (leaf.held) {
      let {held} = leaf
      leaf.held = null
      this.addDefinitions(held)
    }
    if (leaf.rest) props.push([restOfParagraph, true])
    if (props.length) tree = new Tree(tree.type, tree.children, tree.positions, tree.length, props)
    this.addNode(tree, from)
  }

  /// @internal
  finishContext() {
    let cx = this.stack.pop()!
    let top = this.stack[this.stack.length - 1]
    this.addBuilt(top, cx.toTree(this.parser.nodeSet), cx.from)
    this.block = top
  }

  private finish() {
    // Reading the next line can extend an open block over it, but a
    // stopped parse never processed that line.
    for (let cx of this.stack) cx.end = Math.min(cx.end, this.prevLineEnd())
    while (this.stack.length > 1) this.finishContext()
    return this.addGaps(this.block.toTree(this.parser.nodeSet, this.lineStart))
  }

  private addGaps(tree: Tree) {
    if (this.ranges.length == 1) return tree
    // A parse that read all its text ends at the last range's end, past
    // any empty ranges after the text.
    let end = this.lineStart == this.rangeMap.toRelative(this.to) ? this.to : undefined
    return injectGaps(this.ranges, 0, tree.topNode, this.ranges[0].from, this.reusePlaceholders, end)
  }

  /// @internal
  finishLeaf(leaf: LeafBlock) {
    for (let parser of leaf.parsers) if (parser.finish(this, leaf)) return
    // A long paragraph at the top level is parsed in chunks, which a
    // later parse can take as they are. Its text then maps one to one
    // onto the document, with no container marks inside.
    if (leaf.content.length >= ChunkedFrom && !leaf.marks.length && this.ranges.length == 1 &&
        this.block.type == Type.Document) {
      let end = leaf.start + leaf.content.length
      let old = leaf.old !== undefined ? leaf.old : this.fragments &&
        OldParagraph.find(this.fragments.fragments, leaf.start, end, this.parser, Type.Paragraph, Type.Document)
      let {elements, chunks, looksUpMatched} = this.parser.parseInlineChunks(leaf.content, leaf.start, old ? old.chunks(leaf.start, end) : null)
      let props: [NodeProp<any>, any][] = [[parsedBy, this.parser], [tokenChunks, chunks]]
      let settled = settledKey(leaf)
      if (settled != null) props.push([settledLines, settled])
      if (looksUpMatched) props.push([looksUpMatchedProp, true])
      this.addLeaf(leaf, new Buffer(this.parser.nodeSet).writeElements(elements, -leaf.start)
        .finish(Type.Paragraph, leaf.content.length), leaf.start, props)
      return
    }
    let inline = injectMarks(this.parser.parseInline(leaf.content, leaf.start), leaf.marks)
    this.addLeaf(leaf, this.buffer
      .writeElements(inline, -leaf.start)
      .finish(Type.Paragraph, leaf.content.length), leaf.start)
  }

  /// Create an [`Element`](#Element) object to represent some syntax
  /// node.
  elt(type: string, from: number, to: number, children?: readonly Element[]): Element
  elt(tree: Tree, at: number): Element
  elt(type: string | Tree, from: number, to?: number, children?: readonly Element[]): Element {
    if (typeof type == "string") return elt(this.parser.getNodeType(type), from, to!, children)
    return new TreeElement(type, from)
  }

  /// @internal
  get buffer() { return new Buffer(this.parser.nodeSet) }
}

function injectGaps(
  ranges: readonly {from: number, to: number}[], rangeI: number,
  tree: SyntaxNode, offset: number, dummies: Map<Tree, Tree>, end?: number
): Tree {
  let rangeEnd = ranges[rangeI].to
  let children: Tree[] = [], positions: number[] = [], start = tree.from + offset
  function movePastNext(upto: number, inclusive: boolean) {
    while (rangeI < ranges.length - 1 && (inclusive ? upto >= rangeEnd : upto > rangeEnd)) {
      let size = ranges[rangeI + 1].from - rangeEnd
      offset += size
      upto += size
      rangeI++
      rangeEnd = ranges[rangeI].to
    }
  }
  // Groups of children that cross no gap are kept whole; only the
  // groups that cross one are opened.
  let cur = tree.cursor(IterMode.IncludeAnonymous), depth = 0
  if (cur.firstChild()) scan: for (;;) {
    // A node starting at a range's end starts in the next range, unless
    // it is empty: then it ends the range, as other node ends do.
    movePastNext(cur.from + offset, cur.to > cur.from)
    let crosses = cur.to + offset > rangeEnd
    if (crosses && cur.type.isAnonymous && cur.firstChild()) {
      depth++
      continue
    }
    let from = cur.from + offset, node, reuse = cur.tree && dummies.get(cur.tree)
    if (reuse) {
      node = reuse
    } else if (crosses) {
      node = injectGaps(ranges, rangeI, cur.node, offset, dummies)
      movePastNext(cur.to + offset, false)
    } else {
      node = cur.tree || cur.node.toTree()
    }
    children.push(node)
    positions.push(from - start)
    while (!cur.nextSibling()) {
      if (!depth) break scan
      cur.parent()
      depth--
    }
  }
  movePastNext(tree.to + offset, false)
  let hash = children.find(ch => ch.prop(NodeProp.contextHash) != null)
  let hashProp: [NodeProp<any>, any][] | undefined = hash && [[NodeProp.contextHash, hash.prop(NodeProp.contextHash)]]
  let makeTree = groupMaker(hashProp)
  if (isMixed(children)) ({children, positions} = groupRuns(children, positions, makeTree))
  return new Tree(tree.type, children, positions, (end ?? tree.to + offset) - start, tree.tree ? tree.tree.propValues : undefined)
    .balance({makeTree})
}

/// Used in the [configuration](#MarkdownConfig.defineNodes) to define
/// new [syntax node
/// types](https://lezer.codemirror.net/docs/ref/#common.NodeType).
export interface NodeSpec {
  /// The node's name.
  name: string
  /// Should be set to true if this type represents a block node.
  block?: boolean
  /// If this is a composite block, this should hold a function that,
  /// at the start of a new line where that block is active, checks
  /// whether the composite block should continue (return value) and
  /// optionally [adjusts](#Line.moveBase) the line's base position
  /// and [registers](#Line.addMarker) nodes for any markers involved
  /// in the block's syntax.
  composite?(cx: BlockContext, line: Line, value: number): boolean
  /// Add highlighting tag information for this node. The value of
  /// this property may either by a tag or array of tags to assign
  /// directly to this node, or an object in the style of
  /// [`styleTags`](https://lezer.codemirror.net/docs/ref/#highlight.styleTags)'s
  /// argument to assign more complicated rules.
  style?: Tag | readonly Tag[] | {[selector: string]: Tag | readonly Tag[]}
}

/// Inline parsers are called for every character of parts of the
/// document that are parsed as inline content.
export interface InlineParser {
  /// This parser's name, which can be used by other parsers to
  /// [indicate](#InlineParser.before) a relative precedence.
  name: string
  /// The parse function. Gets the next character and its position as
  /// arguments. Should return -1 if it doesn't handle the character,
  /// or add some [element](#InlineContext.addElement) or
  /// [delimiter](#InlineContext.addDelimiter) and return the end
  /// position of the content it parsed if it can.
  parse(cx: InlineContext, next: number, pos: number): number
  /// When given, this parser will be installed directly before the
  /// parser with the given name. The default configuration defines
  /// inline parsers with names Escape, Entity, InlineCode, HTMLTag,
  /// Emphasis, HardBreak, Link, and Image. When no `before` or
  /// `after` property is given, the parser is added to the end of the
  /// list.
  before?: string
  /// When given, the parser will be installed directly _after_ the
  /// parser with the given name.
  after?: string
}

/// Block parsers handle block-level structure. There are three
/// general types of block parsers:
///
/// - Composite block parsers, which handle things like lists and
///   blockquotes. These define a [`parse`](#BlockParser.parse) method
///   that [starts](#BlockContext.startComposite) a composite block
///   and returns null when it recognizes its syntax. The node type
///   used by such a block must define a
///   [`composite`](#NodeSpec.composite) function as well.
///
/// - Eager leaf block parsers, used for things like code or HTML
///   blocks. These can unambiguously recognize their content from its
///   first line. They define a [`parse`](#BlockParser.parse) method
///   that, if it recognizes the construct,
///   [moves](#BlockContext.nextLine) the current line forward to the
///   line beyond the end of the block,
///   [add](#BlockContext.addElement) a syntax node for the block, and
///   return true.
///
/// - Leaf block parsers that observe a paragraph-like construct as it
///   comes in, and optionally decide to handle it at some point. This
///   is used for "setext" (underlined) headings and link references.
///   These define a [`leaf`](#BlockParser.leaf) method that checks
///   the first line of the block and returns a
///   [`LeafBlockParser`](#LeafBlockParser) object if it wants to
///   observe that block.
export interface BlockParser {
  /// The name of the parser. Can be used by other block parsers to
  /// [specify](#BlockParser.before) precedence.
  name: string
  /// The eager parse function, which can look at the block's first
  /// line and return `false` to do nothing, `true` if it has parsed
  /// (and [moved past](#BlockContext.nextLine) a block), or `null` if
  /// it has [started](#BlockContext.startComposite) a composite block.
  parse?(cx: BlockContext, line: Line): BlockResult
  /// A leaf parse function. If no [regular](#BlockParser.parse) parse
  /// functions match for a given line, its content will be
  /// accumulated for a paragraph-style block. This method can return
  /// an [object](#LeafBlockParser) that overrides that style of
  /// parsing in some situations.
  leaf?(cx: BlockContext, leaf: LeafBlock): LeafBlockParser | null
  /// Some constructs, such as code blocks or newly started
  /// blockquotes, can interrupt paragraphs even without a blank line.
  /// If your construct can do this, provide a predicate here that
  /// recognizes lines that should end a paragraph (or other non-eager
  /// [leaf block](#BlockParser.leaf)).
  endLeaf?(cx: BlockContext, line: Line, leaf: LeafBlock): boolean
  /// When given, this parser will be installed directly before the
  /// block parser with the given name. The default configuration
  /// defines block parsers with names LinkReference, IndentedCode,
  /// FencedCode, Blockquote, HorizontalRule, BulletList, OrderedList,
  /// ATXHeading, HTMLBlock, and SetextHeading.
  before?: string
  /// When given, the parser will be installed directly _after_ the
  /// parser with the given name.
  after?: string
}

/// Objects that are used to [override](#BlockParser.leaf)
/// paragraph-style blocks should conform to this interface.
export interface LeafBlockParser {
  /// Update the parser's state for the next line, and optionally
  /// finish the block. This is not called for the first line (the
  /// object is constructed at that line), but for any further lines.
  /// When it returns `true`, the block is finished. It is okay for
  /// the function to [consume](#BlockContext.nextLine) the current
  /// line or any subsequent lines when returning true.
  nextLine(cx: BlockContext, line: Line, leaf: LeafBlock): boolean
  /// Called when the block is finished by external circumstances
  /// (such as a blank line or the [start](#BlockParser.endLeaf) of
  /// another construct). If this parser can handle the block up to
  /// its current position, it should
  /// [finish](#BlockContext.addLeafElement) the block and return
  /// true.
  finish(cx: BlockContext, leaf: LeafBlock): boolean
  /// @internal
  /// A key naming this parser's state when its effect on a line
  /// depends only on that line and the line after it, or null. The
  /// state may change once more, to one with another key that ends the
  /// block at no line the first one continued it at.
  settledKey?(): string | null
}

/// Objects of this type are used to
/// [configure](#MarkdownParser.configure) the Markdown parser.
export interface MarkdownConfig {
  /// Node props to add to the parser's node set.
  props?: readonly NodePropSource[]
  /// Define new [node types](#NodeSpec) for use in parser extensions.
  defineNodes?: readonly (string | NodeSpec)[]
  /// Define additional [block parsing](#BlockParser) logic.
  parseBlock?: readonly BlockParser[]
  /// Define new [inline parsing](#InlineParser) logic.
  parseInline?: readonly InlineParser[]
  /// Remove the named parsers from the configuration.
  remove?: readonly string[]
  /// Add a parse wrapper (such as a [mixed-language
  /// parser](#common.parseMixed)) to this parser.
  wrap?: ParseWrapper
}

/// To make it possible to group extensions together into bigger
/// extensions (such as the [Github-flavored Markdown](#GFM)
/// extension), [reconfiguration](#MarkdownParser.configure) accepts
/// nested arrays of [config](#MarkdownConfig) objects.
export type MarkdownExtension = MarkdownConfig | readonly MarkdownExtension[]

// Parsers expect sorted ranges that don't overlap. Ranges that overlap
// or come out of order would send the line reader back over text it
// already read, so they are parsed as their union.
function unionOfRanges(ranges: readonly {from: number, to: number}[]) {
  let ordered = true
  for (let i = 1; i < ranges.length && ordered; i++) ordered = ranges[i].from >= ranges[i - 1].to
  if (ordered) return ranges
  let sorted = ranges.slice().sort((a, b) => a.from - b.from), union = [{from: sorted[0].from, to: sorted[0].to}]
  for (let i = 1; i < sorted.length; i++) {
    let last = union[union.length - 1], range = sorted[i]
    if (range.from < last.to) last.to = Math.max(last.to, range.to)
    else union.push({from: range.from, to: range.to})
  }
  return union
}

/// A Markdown parser configuration.
export class MarkdownParser extends Parser {
  /// @internal
  nodeTypes: {[name: string]: number} = Object.create(null)

  /// @internal
  constructor(
    /// The parser's syntax [node
    /// types](https://lezer.codemirror.net/docs/ref/#common.NodeSet).
    readonly nodeSet: NodeSet,
    /// @internal
    readonly blockParsers: readonly (((cx: BlockContext, line: Line) => BlockResult) | undefined)[],
    /// @internal
    readonly leafBlockParsers: readonly (((cx: BlockContext, leaf: LeafBlock) => LeafBlockParser | null) | undefined)[],
    /// @internal
    readonly blockNames: readonly string[],
    /// @internal
    readonly endLeafBlock: readonly ((cx: BlockContext, line: Line, leaf: LeafBlock) => boolean)[],
    /// @internal
    readonly skipContextMarkup: {readonly [type: number]: (bl: CompositeBlock, cx: BlockContext, line: Line) => boolean},
    /// @internal
    readonly inlineParsers: readonly (((cx: InlineContext, next: number, pos: number) => number) | undefined)[],
    /// @internal
    readonly inlineNames: readonly string[],
    /// @internal
    readonly wrappers: readonly ParseWrapper[]
  ) {
    super()
    for (let t of nodeSet.types) this.nodeTypes[t.name] = t.id
    this.linesLocal = endLeafBlock.every(f => lineLocalEnds.has(f))
  }

  /// @internal
  /// Whether every end-of-leaf check is line-local.
  readonly linesLocal: boolean

  createParse(input: Input, fragments: readonly TreeFragment[], ranges: readonly {from: number, to: number}[]): PartialParse {
    ranges = unionOfRanges(ranges)
    let parse: PartialParse = new BlockContext(this, input, fragments, ranges)
    for (let w of this.wrappers) parse = w(parse, input, fragments, ranges)
    return parse
  }

  /// Reconfigure the parser.
  configure(spec: MarkdownExtension) {
    let config = resolveConfig(spec)
    if (!config) return this
    let {nodeSet, skipContextMarkup} = this
    let blockParsers = this.blockParsers.slice(), leafBlockParsers = this.leafBlockParsers.slice(),
        blockNames = this.blockNames.slice(), inlineParsers = this.inlineParsers.slice(),
        inlineNames = this.inlineNames.slice(), endLeafBlock = this.endLeafBlock.slice(),
        wrappers = this.wrappers

    if (nonEmpty(config.defineNodes)) {
      skipContextMarkup = Object.assign({}, skipContextMarkup)
      let nodeTypes = nodeSet.types.slice(), styles: {[selector: string]: Tag | readonly Tag[]} | undefined
      for (let s of config.defineNodes) {
        let {name, block, composite, style} = typeof s == "string" ? {name: s} as NodeSpec : s
        if (nodeTypes.some(t => t.name == name)) continue
        if (composite) (skipContextMarkup as any)[nodeTypes.length] =
          (bl: CompositeBlock, cx: BlockContext, line: Line) => composite!(cx, line, bl.value)
        let id = nodeTypes.length
        let group = composite ? ["Block", "BlockContext"] : !block ? undefined
          : id >= Type.ATXHeading1 && id <= Type.SetextHeading2 ? ["Block", "LeafBlock", "Heading"] : ["Block", "LeafBlock"]
        nodeTypes.push(NodeType.define({
          id,
          name,
          props: group && [[NodeProp.group, group]]
        }))
        if (style) {
          if (!styles) styles = {}
          if (Array.isArray(style) || style instanceof Tag) styles[name] = style
          else Object.assign(styles, style)
        }
      }
      nodeSet = new NodeSet(nodeTypes)
      if (styles) nodeSet = nodeSet.extend(styleTags(styles))
    }

    if (nonEmpty(config.props)) nodeSet = nodeSet.extend(...config.props)

    if (nonEmpty(config.remove)) {
      for (let rm of config.remove) {
        let block = this.blockNames.indexOf(rm), inline = this.inlineNames.indexOf(rm)
        if (block > -1) blockParsers[block] = leafBlockParsers[block] = undefined
        if (inline > -1) inlineParsers[inline] = undefined
      }
    }

    if (nonEmpty(config.parseBlock)) {
      for (let spec of config.parseBlock) {
        let found = blockNames.indexOf(spec.name)
        if (found > -1) {
          blockParsers[found] = spec.parse
          leafBlockParsers[found] = spec.leaf
        } else {
          let pos = spec.before ? findName(blockNames, spec.before)
            : spec.after ? findName(blockNames, spec.after) + 1 : blockNames.length - 1
          blockParsers.splice(pos, 0, spec.parse)
          leafBlockParsers.splice(pos, 0, spec.leaf)
          blockNames.splice(pos, 0, spec.name)
        }
        if (spec.endLeaf) endLeafBlock.push(spec.endLeaf)
      }
    }

    if (nonEmpty(config.parseInline)) {
      for (let spec of config.parseInline) {
        let found = inlineNames.indexOf(spec.name)
        if (found > -1) {
          inlineParsers[found] = spec.parse
        } else {
          let pos = spec.before ? findName(inlineNames, spec.before)
            : spec.after ? findName(inlineNames, spec.after) + 1 : inlineNames.length - 1
          inlineParsers.splice(pos, 0, spec.parse)
          inlineNames.splice(pos, 0, spec.name)
        }
      }
    }

    if (config.wrap) wrappers = wrappers.concat(config.wrap)

    return new MarkdownParser(nodeSet,
                              blockParsers, leafBlockParsers, blockNames,
                              endLeafBlock, skipContextMarkup,
                              inlineParsers, inlineNames, wrappers)
  }

  /// @internal
  getNodeType(name: string) {
    let found = this.nodeTypes[name]
    if (found == null) throw new RangeError(`Unknown node type '${name}'`)
    return found
  }

  /// @internal
  /// `getNodeType`, bound to this parser.
  readonly nodeTypeID = (name: string) => this.getNodeType(name)

  /// Parse the given piece of inline text at the given offset,
  /// returning an array of [`Element`](#Element) objects representing
  /// the inline content.
  parseInline(text: string, offset: number) {
    let cx = new InlineContext(this, text, offset)
    for (let pos = offset; pos < cx.textEnd;) pos = this.inlineStep(cx, pos)
    return cx.resolveMarkers(0)
  }

  // Run the inline parsers at `pos`, returning where the next step
  // starts.
  private inlineStep(cx: InlineContext, pos: number) {
    let next = cx.char(pos)
    for (let token of this.inlineParsers) if (token) {
      let result = token(cx, next, pos)
      if (result >= 0) return result
    }
    cx.textStepAt = pos
    return pos + 1
  }

  /// @internal
  /// Parse a long paragraph's inline content in chunks (see
  /// `paragraphreuse.ts`), taking the token chunks of its old version
  /// that still hold. Tokenizing runs left to right over one list of
  /// parts, as `parseInline` does, so a closing bracket or an extension
  /// can reach the parts of an earlier chunk. That joins the chunks from
  /// the one holding the part on, without parsing them again. A chunk
  /// ends at a word boundary where an old chunk that holds starts, or
  /// once it is long enough (see `InlineContext.longEnough`), and is
  /// sealed when nothing later in tokenizing can reach its parts (see
  /// `InlineContext.endChunk`). Delimiters are then matched chunk by
  /// chunk over one stack (see `matchmemo.ts`). Returns the elements,
  /// the chunks to store, and whether an inline parser looked up an
  /// opener matched at the end.
  parseInlineChunks(text: string, offset: number, old: ReusableChunks | null) {
    // Such a lookup needs the tokens of every chunk below it, so the
    // parse starts over keeping them when it finds a sealed chunk.
    let seal = !(old && old.looksUpMatched)
    for (;;) {
      let cx = new InlineContext(this, text, offset)
      cx.seal = seal
      let chunks = this.tokenizeChunks(cx, old)
      if (chunks) return {...this.matchChunks(cx, chunks), looksUpMatched: cx.looksUpMatched}
      seal = false
      if (old) old.rewind()
    }
  }

  // Match the delimiters of a paragraph's chunks in order over one
  // stack, replaying what matching a sealed chunk taken from the old
  // parse did when what it read below still holds.
  private matchChunks(cx: InlineContext, chunks: readonly ParsedChunk[]) {
    let stack = new FrameStack(this.nodeSet, this.nodeTypeID), stored: TokenChunk[] = []
    for (let i = 0; i < chunks.length; i++) {
      let chunk = chunks[i], end = i + 1 < chunks.length ? chunks[i + 1].part : cx.parts.length
      let memo = chunk.sealed && chunk.old ? chunk.old.chunk.match as MatchMemo | null : null
      let match = matchChunk(stack, () => chunkParts(cx.parts, chunk.part, end), chunk.from, memo, chunk.sealed)
      // A sealed chunk matched in this parse is kept packed. One whose
      // matching did not depend on what is below keeps what matching
      // gave in place of its tokens, which the paragraph's tree shares.
      let tokens = chunk.tokens, base = chunk.base, part = cx.parts[chunk.part]
      if (match && match != memo && part instanceof SealedChunk) {
        let settled = match.settled()
        tokens = [settled ? part.settle(settled, chunk.from) : part.packed(this.nodeSet)]
        base = chunk.from
      }
      stored.push({
        from: chunk.from - cx.rawOffset, length: chunk.to - chunk.from,
        back: chunk.from - chunk.readFrom, ahead: chunk.readTo - chunk.from,
        reads: chunk.reads.map(({what, type, found}): BelowRead => ({what, type, found})),
        invalidatesLinkStarts: chunk.invalidatesLinkStarts, tokens, base,
        sealed: chunk.sealed, holdsSealed: chunk.holdsSealed, keptForLookups: chunk.keptForLookups, match
      })
    }
    return {elements: stack.finish(), chunks: stored}
  }

  // The chunks of the paragraph `cx` parses, or null when an inline
  // parser looked up an opener matched at the end after a chunk was
  // sealed.
  private tokenizeChunks(cx: InlineContext, old: ReusableChunks | null) {
    let chunks: ParsedChunk[] = [], pos = cx.rawOffset, end = cx.textEnd
    cx.startChunk(pos)
    for (;;) {
      let usable = pos == cx.chunkStart && old ? old.at(pos) : null
      let taken = usable && cx.take(usable)
      if (taken) {
        chunks.push(taken)
        cx.startChunk(pos = taken.to)
        continue
      }
      if (pos >= end) break
      pos = this.inlineStep(cx, pos)
      if (cx.looksUpMatched && cx.seal) {
        if (cx.holdsSealed) return null
        cx.seal = false
      }
      cx.joinReached(chunks)
      if (pos >= end) break
      // `old.at` only moves forward, and `pos` only grows until a
      // restart rewinds it. A chunk long enough to end runs on to an
      // old chunk that starts just after, so the text before that
      // doesn't become a chunk of its own. The length test comes before
      // the boundary test, which reads text.
      let atOld = !!old && !!old.at(pos)
      if ((atOld || cx.longEnough(pos) && !(old && old.startsBefore(pos, pos + MinChunk))) && cx.mayEndChunk(pos)) {
        chunks.push(cx.endChunk(pos))
        cx.startChunk(pos)
      }
    }
    // The last chunk ends with the paragraph, whatever is open. Taken
    // later as a chunk the paragraph goes on after, it would hide an
    // open opener from the closers after it.
    if (cx.scopeOpenerOpen()) cx.markRead(end, end + 1)
    if (pos > cx.chunkStart) chunks.push(cx.endChunk(pos))
    return chunks
  }
}

// A chunk of a long paragraph as this parse tokenized or took it, with
// the state the reuse of its tokens depends on (see `TokenChunk`).
interface ParsedChunk {
  readonly from: number
  readonly to: number
  // The index in the parse's parts of its first token.
  readonly part: number
  // The span of text its parse read, as `InlineContext` records it.
  readonly readFrom: number
  readonly readTo: number
  // What its parse asked about the parts below it.
  readonly reads: readonly PartRead[]
  readonly invalidatesLinkStarts: boolean
  readonly tokens: readonly ChunkPart[]
  readonly base: number
  // Whether its tokens are one sealed chunk, and whether they hold one,
  // its own or one of a chunk joined to it.
  readonly sealed: boolean
  readonly holdsSealed: boolean
  readonly keptForLookups: boolean
  // The old chunk it was taken from, if any.
  readonly old: UsableChunk | null
}

// The parts from index `from` to `to`, sealed chunks among them
// replaced by theirs.
function chunkParts(parts: readonly ChunkPart[], from: number, to: number) {
  let out: Part[] = []
  for (let i = from; i < to; i++) {
    let part = parts[i]
    if (part instanceof SealedChunk) for (let inner of part.parts()) out.push(inner)
    else out.push(part)
  }
  return out
}

function nonEmpty<T>(a: undefined | readonly T[]): a is readonly T[] {
  return a != null && a.length > 0
}

function resolveConfig(spec: MarkdownExtension): MarkdownConfig | null {
  if (!Array.isArray(spec)) return spec as MarkdownConfig
  if (spec.length == 0) return null
  let conf = resolveConfig(spec[0])
  if (spec.length == 1) return conf
  let rest = resolveConfig(spec.slice(1))
  if (!rest || !conf) return conf || rest
  let conc: <T>(a: readonly T[] | undefined, b: readonly T[] | undefined) => readonly T[] =
    (a, b) => (a || none).concat(b || none)
  let wrapA = conf.wrap, wrapB = rest.wrap
  return {
    props: conc(conf.props, rest.props),
    defineNodes: conc(conf.defineNodes, rest.defineNodes),
    parseBlock: conc(conf.parseBlock, rest.parseBlock),
    parseInline: conc(conf.parseInline, rest.parseInline),
    remove: conc(conf.remove, rest.remove),
    wrap: !wrapA ? wrapB : !wrapB ? wrapA :
      (inner, input, fragments, ranges) => wrapA!(wrapB!(inner, input, fragments, ranges), input, fragments, ranges)
  }
}

function findName(names: readonly string[], name: string) {
  let found = names.indexOf(name)
  if (found < 0) throw new RangeError(`Position specified relative to unknown parser ${name}`)
  return found
}

let nodeTypes = [NodeType.none]
for (let i = 1, name; name = Type[i]; i++) {
  nodeTypes[i] = NodeType.define({
    id: i,
    name,
    props: i >= Type.Escape ? [] : [[NodeProp.group, i in DefaultSkipMarkup ? ["Block", "BlockContext"] : ["Block", "LeafBlock"]]],
    top: name == "Document"
  })
}

// A part of the parts of a long paragraph's inline parse.
type ChunkPart = Part | SealedChunk

const Escapable = "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~"

export let Punctuation = /[!"#$%&'()*+,\-.\/:;<=>?@\[\\\]^_`{|}~\xA1\u2010-\u2027]/
try { Punctuation = new RegExp("[\\p{S}|\\p{P}]", "u") } catch (_) {}

const AutolinkURL = /(?:[a-z][-\w+.]+:[^\s>]+|[a-z\d.!#$%&'*+/=?^_`{|}~-]+@[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?)*)>/iy
const HTMLTagBody = /(?:\/[a-zA-Z][\w-]*\s*>|[a-zA-Z][\w-]*(\s+[a-zA-Z:_][\w-.:]*(?:\s*=\s*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*\s*\/?>)/y

const AutolinkStop = /[\s>]/g

// The runs of backticks in `text` from a run start on, indexed as far
// as the questions asked so far need. Each run indexed records the
// index of the next run of the same length, or -1 while none is known.
class BacktickRuns {
  private starts: number[] = []
  // For each run length, the indices in `starts` of the runs of that
  // length, in order.
  private ofSize: number[][] = []
  // The run the last question was about.
  private cursor = 0
  // The end of the last run indexed, or the first run's start.
  private scanned: number

  constructor(readonly text: string, start: number) { this.scanned = start }

  // Index the next run, returning false at the end of the text.
  private indexRun() {
    let {text} = this, start = text.indexOf("`", this.scanned)
    if (start < 0) { this.scanned = text.length; return false }
    let pos = start
    while (text.charCodeAt(pos) == 96 /* '`' */) pos++
    let size = pos - start
    ;(this.ofSize[size] || (this.ofSize[size] = [])).push(this.starts.length)
    this.starts.push(start)
    this.scanned = pos
    return true
  }

  // The start of the first run after the one holding `start` that is
  // `size` long, or -1. An opener after an escaped backtick starts
  // inside a run.
  closeOf(start: number, size: number) {
    let {starts} = this
    // The parser asks from left to right; asking about a run before the
    // indexed ones starts over.
    if (start < (starts.length ? starts[0] : this.scanned)) {
      this.starts = starts = []
      this.ofSize = []
      this.cursor = 0
      this.scanned = start
    }
    while (this.scanned <= start && this.indexRun()) {}
    let i = this.cursor
    if (i >= starts.length || starts[i] > start) i = 0
    while (i + 1 < starts.length && starts[i + 1] <= start) i++
    this.cursor = i
    let runs: number[] | undefined
    while (!(runs = this.ofSize[size]) || runs[runs.length - 1] <= i)
      if (!this.indexRun()) return -1
    let lo = 0, hi = runs.length - 1
    while (lo < hi) {
      let mid = (lo + hi) >> 1
      if (runs[mid] > i) hi = mid
      else lo = mid + 1
    }
    return starts[runs[lo]]
  }
}

// The end of what a failed `HTMLTagBody` match at `at` read. Outside
// quoted values it consumes no `<`, `>` or backtick, so it stops at the
// first one, and a quote may start a value that runs to the next quote
// of its kind. Past the end of the text when a quote runs to the end.
function htmlTagFailRead(text: string, at: number) {
  for (let pos = at; pos < text.length; pos++) {
    let ch = text.charCodeAt(pos)
    if (ch == 60 /* '<' */ || ch == 62 /* '>' */ || ch == 96 /* '`' */) return pos + 1
    if (ch == 34 /* '"' */ || ch == 39 /* "'" */) {
      pos = text.indexOf(text[pos], pos + 1)
      if (pos < 0) break
    }
  }
  return text.length + 1
}

// The text a sticky regexp matches at `pos`, or null.
function matchAt(re: RegExp, text: string, pos: number) {
  re.lastIndex = pos
  let m = re.exec(text)
  return m ? m[0] : null
}

const DefaultInline: {[name: string]: (cx: InlineContext, next: number, pos: number) => number} = {
  Escape(cx, next, start) {
    if (next != 92 /* '\\' */) return -1
    if (start == cx.textEnd - 1) { cx.markRead(start, cx.textEnd + 1); return -1 }
    let escaped = cx.char(start + 1)
    for (let i = 0; i < Escapable.length; i++) if (Escapable.charCodeAt(i) == escaped)
      return cx.append(elt(Type.Escape, start, start + 2))
    return -1
  },

  Entity(cx, next, start) {
    if (next != 38 /* '&' */) return -1
    let m = /^(?:#\d+|#x[a-f\d]+|\w+);/i.exec(cx.slice(start + 1, start + 31))
    return m ? cx.append(elt(Type.Entity, start, start + 1 + m[0].length)) : -1
  },

  InlineCode(cx, next, start) {
    // A backtick passed over as text before this one belongs to the
    // same run, which didn't start a code span. One an escape took
    // doesn't.
    if (next != 96 /* '`' */ || start && cx.char(start - 1) == 96 && cx.textStepAt == start - 1) return -1
    let pos = start + 1
    while (cx.char(pos) == 96) pos++
    let size = pos - start, close = cx.closingBacktickRun(start - cx.rawOffset, size)
    if (close < 0) return -1
    let end = close + size + cx.rawOffset
    return cx.append(elt(Type.InlineCode, start, end, [
      elt(Type.CodeMark, start, start + size),
      elt(Type.CodeMark, end - size, end)
    ]))
  },

  HTMLTag(cx, next, start) { // or URL
    if (next != 60 /* '<' */) return -1
    if (start == cx.textEnd - 1) { cx.markRead(start, cx.textEnd + 1); return -1 }
    // The checks below look at most at the eight characters after `at`,
    // besides the searches, which record their own reads.
    let at = start + 1 - cx.rawOffset, text = cx.rawText
    cx.markRead(start, start + 10)
    // Both branches of AutolinkURL end at the first whitespace or `>`
    // after `at`, so they can only match when that character is `>`.
    let url = text.charCodeAt(cx.firstMatchFrom(AutolinkStop, at)) == 62 /* '>' */ ? matchAt(AutolinkURL, text, at) : null
    if (url) {
      return cx.append(elt(Type.Autolink, start, start + 1 + url.length, [
        elt(Type.LinkMark, start, start + 1),
        // url includes the closing bracket, so exclude it from this slice
        elt(Type.URL, start + 1, start + url.length),
        elt(Type.LinkMark, start + url.length, start + 1 + url.length)
      ]))
    }
    if (text.startsWith("!--", at)) {
      let close = text.startsWith(">", at + 3) ? at + 4 : text.startsWith("->", at + 3) ? at + 5 : cx.closerAfter("-->", at + 3)
      return close < 0 ? -1 : cx.append(elt(Type.Comment, start, close + cx.rawOffset))
    }
    if (text.startsWith("?", at)) {
      let close = cx.closerAfter("?>", at + 1)
      return close < 0 ? -1 : cx.append(elt(Type.ProcessingInstruction, start, close + cx.rawOffset))
    }
    let close = -1
    if (text.startsWith("![CDATA[", at)) close = cx.closerAfter("]]>", at + 8)
    else if (text.charCodeAt(at) == 33 /* '!' */ && /[A-Z]/.test(text.charAt(at + 1))) close = cx.closerAfter(">", at + 2)
    else {
      let tag = matchAt(HTMLTagBody, text, at)
      if (tag) close = at + tag.length
      cx.markRead(start, (tag ? close : htmlTagFailRead(text, at)) + cx.rawOffset)
    }
    return close < 0 ? -1 : cx.append(elt(Type.HTMLTag, start, close + cx.rawOffset))
  },

  Emphasis(cx, next, start) {
    if (next != 95 && next != 42) return -1
    let pos = start + 1
    while (cx.char(pos) == next) pos++
    let before = cx.slice(start - 1, start), after = cx.slice(pos, pos + 1)
    let pBefore = Punctuation.test(before), pAfter = Punctuation.test(after)
    let sBefore = /\s|^$/.test(before), sAfter = /\s|^$/.test(after)
    let leftFlanking = !sAfter && (!pAfter || sBefore || pBefore)
    let rightFlanking = !sBefore && (!pBefore || sAfter || pAfter)
    let canOpen = leftFlanking && (next == 42 || !rightFlanking || pBefore)
    let canClose = rightFlanking && (next == 42 || !leftFlanking || pAfter)
    return cx.append(new InlineDelimiter(next == 95 ? EmphasisUnderscore : EmphasisAsterisk, start, pos,
                                         (canOpen ? Mark.Open : Mark.None) | (canClose ? Mark.Close : Mark.None)))
  },

  HardBreak(cx, next, start) {
    if (next == 92 /* '\\' */ && cx.char(start + 1) == 10 /* '\n' */)
      return cx.append(elt(Type.HardBreak, start, start + 2))
    if (next == 32) {
      // Each run of spaces is scanned once; a later space in it ends
      // where the run does. A chunk never ends inside a run (see
      // `mayEndChunk`), so the run lies in one chunk, whose reads cover it.
      if (!(cx.spaceRunFrom < start && start < cx.spaceRunTo)) {
        let end = start + 1
        while (cx.char(end) == 32) end++
        cx.spaceRunFrom = start
        cx.spaceRunTo = end
      }
      let pos = cx.spaceRunTo
      if (cx.char(pos) == 10 && pos >= start + 2)
        return cx.append(elt(Type.HardBreak, start, pos + 1))
    }
    return -1
  },

  Link(cx, next, start) {
    return next == 91 /* '[' */ ? cx.append(new InlineDelimiter(LinkStart, start, start + 1, Mark.Open)) : -1
  },

  Image(cx, next, start) {
    return next == 33 /* '!' */ && cx.char(start + 1) == 91 /* '[' */
      ? cx.append(new InlineDelimiter(ImageStart, start, start + 2, Mark.Open)) : -1
  },

  LinkEnd(cx, next, start) {
    if (next != 93 /* ']' */) return -1
    // The innermost link/image start marker
    let i = cx.lastLinkStart()
    if (i < 0) return -1
    let part = cx.parts[i] as InlineDelimiter
    cx.useOpener(i)
    // If this one has been set invalid (because it would produce
    // a nested link) or there's no valid link here ignore both.
    let tail = part.side ? linkTail(cx, part.to, start) : null
    if (!tail) {
      cx.parts[i] = null
      return -1
    }
    // Replace the entire range in this.parts with the link/image node.
    let content = cx.takeContent(i)
    content.unshift(elt(Type.LinkMark, part.from, part.to))
    content.push(elt(Type.LinkMark, start, start + 1), ...tail.nodes)
    let link = cx.parts[i] = elt(part.type == LinkStart ? Type.Link : Type.Image, part.from, tail.end, content)
    // Set any open-link markers before this link to invalid.
    if (part.type == LinkStart) cx.invalidateOuterLinkStarts()
    return link.to
  }
}

// What follows the text of a link or image, from `textFrom` to the
// `]` at `close`: the end and the nodes of its destination or label,
// or null when no link is there. One that refers to a label is parsed
// as if the label were defined, since a definition may come anywhere,
// so it is a link when its label is a valid one.
function linkTail(cx: InlineContext, textFrom: number, close: number): {end: number, nodes: Element[]} | null {
  let after = close + 1, next = cx.char(after)
  if (next == 40 /* '(' */) {
    let inline = inlineLinkTail(cx, after)
    if (inline) return inline
  } else if (next == 91 /* '[' */) {
    let label = parseLinkLabel(cx.rawText, after - cx.rawOffset, cx.rawOffset, false, cx)
    // A full reference names its label; a collapsed one, `[]`, refers
    // to its text as a shortcut does.
    if (label && label.to - label.from > 2)
      return isBlank(cx.slice(label.from + 1, label.to - 1)) ? null : {end: label.to, nodes: [label]}
    if (label) return isLabel(cx, textFrom, close) ? {end: label.to, nodes: [label]} : null
  }
  return isLabel(cx, textFrom, close) ? {end: after, nodes: []} : null
}

// A destination and title in parentheses starting at `open`.
function inlineLinkTail(cx: InlineContext, open: number) {
  let text = cx.rawText, pos = cx.skipSpace(open + 1)
  let dest = parseURL(text, pos - cx.rawOffset, cx.rawOffset, cx), title
  if (dest) {
    pos = cx.skipSpace(dest.to)
    // The destination and title must be separated by whitespace
    if (pos != dest.to) {
      title = parseLinkTitle(text, pos - cx.rawOffset, cx.rawOffset, cx)
      if (title) pos = cx.skipSpace(title.to)
    }
  }
  if (cx.char(pos) != 41 /* ')' */) return null
  let nodes = [elt(Type.LinkMark, open, open + 1)]
  if (dest) nodes.push(dest)
  if (title) nodes.push(title)
  nodes.push(elt(Type.LinkMark, pos, pos + 1))
  return {end: pos + 1, nodes}
}

function isBlank(text: string) { return !text.trim() }

// Whether the text from `from` to `to` is a valid link label: not
// blank, at most 999 characters, and without unescaped brackets. The
// scan stops at the first bracket, so the scans of nested links cover
// each character once.
function isLabel(cx: InlineContext, from: number, to: number) {
  if (to - from > 999) return false
  for (let pos = from; pos < to; pos++) {
    let ch = cx.char(pos)
    if (ch == 91 /* '[' */ || ch == 93 /* ']' */) return false
    if (ch == 92 /* '\\' */) pos++
  }
  return !isBlank(cx.slice(from, to))
}

// These return `null` when falling off the end of the input, `false`
// when parsing fails otherwise (for use in the incremental link
// reference parser).

function parseURL(text: string, start: number, offset: number, cx?: InlineContext): null | false | Element {
  let next = text.charCodeAt(start)
  if (cx) cx.markRead(start + offset, start + offset + 1)
  if (next == 60 /* '<' */) {
    for (let pos = start + 1, esc = false; pos < text.length; pos++) {
      let ch = text.charCodeAt(pos)
      if (ch == 62 /* '>' */ && !esc || ch == 60 && !esc || ch == 10 /* '<\n' */) {
        if (cx) cx.markRead(start + offset, pos + 1 + offset)
        return ch == 62 ? elt(Type.URL, start + offset, pos + 1 + offset) : false
      }
      esc = !esc && ch == 92 /* '\\' */
    }
    if (cx) cx.markRead(start + offset, text.length + offset + 1)
    return null
  } else {
    let pos = cx ? cx.urlEnd(start) : urlEnd(text, start)
    if (pos < 0) return false
    return pos > start ? elt(Type.URL, start + offset, pos + offset) : pos == text.length ? null : false
  }
}

// Where a link destination starting at `start` ends: at the first
// whitespace, or at a `)` that closes no `(` opened after `start`. -1
// when a `(` in it is left open, which makes it no destination.
function urlEnd(text: string, start: number) {
  let depth = 0, pos = start
  for (let escaped = false; pos < text.length; pos++) {
    let ch = text.charCodeAt(pos)
    if (space(ch)) {
      break
    } else if (escaped) {
      escaped = false
    } else if (ch == 40 /* '(' */) {
      depth++
    } else if (ch == 41 /* ')' */) {
      if (!depth) break
      depth--
    } else if (ch == 92 /* '\\' */) {
      escaped = true
    }
  }
  return depth ? -1 : pos
}

function parseLinkTitle(text: string, start: number, offset: number, cx?: InlineContext): null | false | Element {
  let next = text.charCodeAt(start)
  if (cx) cx.markRead(start + offset, start + offset + 1)
  if (next != 39 && next != 34 && next != 40 /* '"\'(' */) return false
  let end = next == 40 ? 41 : next
  let close = cx ? cx.unescapedAfter(end, start + 1) : unescapedAfter(text, end, start + 1)
  // A parenthesized title can't hold an unescaped `(`, so no closer
  // after one makes it valid.
  if (next == 40 && unescapedBefore(text, 40, start + 1, close < 0 ? text.length : close)) return false
  return close < 0 ? null : elt(Type.LinkTitle, start + offset, close + 1 + offset)
}

function unescapedBefore(text: string, ch: number, from: number, to: number) {
  for (let pos = from; pos < to; pos++) {
    let next = text.charCodeAt(pos)
    if (next == ch) return true
    if (next == 92 /* '\\' */) pos++
  }
  return false
}

// The first `ch` at or after `from` that no backslash escapes, or -1.
// `from` must not follow a backslash.
function unescapedAfter(text: string, ch: number, from: number) {
  for (let pos = from, escaped = false; pos < text.length; pos++) {
    let next = text.charCodeAt(pos)
    if (escaped) escaped = false
    else if (next == ch) return pos
    else if (next == 92 /* '\\' */) escaped = true
  }
  return -1
}

function parseLinkLabel(text: string, start: number, offset: number, requireNonWS: boolean,
                        cx?: InlineContext): null | false | Element {
  let end = Math.min(text.length, start + 1001)
  for (let escaped = false, pos = start + 1; pos < end; pos++) {
    let ch = text.charCodeAt(pos)
    if (escaped) escaped = false
    else if (ch == 93 /* ']' */ || ch == 91 /* '[' */) {
      if (cx) cx.markRead(start + offset, pos + 1 + offset)
      return ch == 91 || requireNonWS ? false : elt(Type.LinkLabel, start + offset, pos + 1 + offset)
    } else {
      if (requireNonWS && !space(ch)) requireNonWS = false
      if (ch == 92 /* '\\' */) escaped = true
    }
  }
  // Running into the text's end depends on where it ends. A label
  // longer than the limit is not one, whatever follows.
  if (cx) cx.markRead(start + offset, end + offset + (end == text.length ? 1 : 0))
  return end == text.length ? null : false
}

/// Inline parsing functions get access to this context, and use it to
/// read the content and emit syntax nodes. A long paragraph is parsed
/// in chunks that a later parse reuses by the text each call read, so
/// a parser should not keep what it read in one call for a later one.
export class InlineContext {
  /// @internal
  parts: ChunkPart[] = []
  // Indices into `parts` of the link and image starts added so far,
  // innermost last. An entry is stale once its slot in `parts` no
  // longer holds the delimiter (nulled or cut off by `takeContent`).
  private linkStarts: number[] = []
  // Link starts below this index in `linkStarts` are already marked
  // invalid, so finishing a link only marks the ones above it.
  private linkStartsInvalidBelow = 0
  /// @internal
  /// The last position no inline parser took, which is passed over as
  /// text. A chunk never starts after a backtick, so a parser that
  /// checks this only after finding one there never sees a value from
  /// another chunk.
  textStepAt = -1
  /// @internal
  /// The last run of spaces the hard break parser scanned.
  spaceRunFrom = -1
  /// @internal
  spaceRunTo = -1
  // Indices in `parts` of the openers added that neither are link starts
  // nor are matched at the end, from the first that may still be open.
  // A chunk of a long paragraph can't end while one is open.
  private scopeOpeners: number[] = []
  private firstScopeOpener = 0

  // A long paragraph is tokenized in chunks (see `parseInlineChunks`).
  // The chunk being tokenized starts at document position `chunkStart`
  // and at index `chunkPart` in `parts`.
  /// @internal
  chunkStart = 0
  /// @internal
  chunkPart = 0
  // The lowest index below `chunkPart` an operation used, or -1. The
  // chunk holding that part and those after it then become one.
  private reached = -1
  // What the chunk's parse asked about the parts below it, with the
  // answers (see `BelowRead`), and whether it marked the link starts
  // below invalid.
  private reads: PartRead[] = []
  private invalidatesLinkStarts = false
  /// @internal
  /// Whether a chunk whose parts nothing later can reach may be sealed
  /// (see `endChunk`).
  seal = true
  /// @internal
  /// Set once the parts hold a sealed chunk. Joining chunks keeps it.
  holdsSealed = false
  // Whether the chunk being tokenized took in such a chunk by joining.
  private joinedSealed = false
  // The types of the openers added to the parts so far that a search
  // looks for below its chunk. Openers taken away since stay in it.
  private openerTypes = new Set<DelimiterType>()
  // For each type matched at the end, how many openers the chunk holds
  // that no later closer of the chunk closed, counting only delimiters
  // that can either open or close, and their sum.
  private chunkOpeners = new Map<DelimiterType, number>()
  private openInChunk = 0
  /// @internal
  /// Set once an inline parser looked up an opener of a type matched at
  /// the end that sealed chunks hide, or may hide: in such a chunk, or
  /// below its own chunk while chunks can't be sealed.
  looksUpMatched = false

  // The section's text. Parsers outside this package read it through
  // `text`, `char` and `slice`, which record what they read.
  private src: string
  /// @internal
  /// The end, without recording a read.
  readonly textEnd: number

  // The span of the text the parsers have read since `startChunk`, as
  // document positions, `to` exclusive. A read before the text or at
  // its end is recorded as `offset - 1` or `end`: the decision depended
  // on where the text starts or ends.
  private readFrom: number
  private readTo: number

  /// @internal
  constructor(
    /// The parser that is being used.
    readonly parser: MarkdownParser,
    text: string,
    /// @internal
    /// The section's start, for parsers that only use it to turn
    /// positions into indices in the text.
    readonly rawOffset: number
  ) {
    this.src = text
    this.textEnd = rawOffset + text.length
    this.readFrom = this.readTo = rawOffset
  }

  /// The starting offset of the section in the document. A parser that
  /// reads it is taken to depend on where the section starts.
  get offset() {
    this.markRead(this.rawOffset - 1, this.rawOffset)
    return this.rawOffset
  }

  /// The text of this inline section. A parser that reads it directly
  /// is taken to depend on all of it, so the parse of a long paragraph
  /// can't reuse its earlier work around that parser's matches. Prefer
  /// [`char`](#InlineContext.char) and [`slice`](#InlineContext.slice).
  get text() {
    this.markRead(this.rawOffset - 1, this.textEnd + 1)
    return this.src
  }

  /// @internal
  /// The text, without recording a read. A caller records what it
  /// reads with `markRead`.
  get rawText() { return this.src }

  /// @internal
  /// Record that a decision read the document positions `from` to `to`.
  markRead(from: number, to: number) {
    if (from < this.readFrom) this.readFrom = Math.max(from, this.rawOffset - 1)
    if (to > this.readTo) this.readTo = Math.min(to, this.textEnd + 1)
  }

  /// Get the character code at the given (document-relative)
  /// position.
  char(pos: number) {
    if (pos < this.readFrom) this.readFrom = Math.max(pos, this.rawOffset - 1)
    if (pos >= this.readTo) this.readTo = Math.min(pos + 1, this.textEnd + 1)
    return pos >= this.textEnd ? -1 : this.src.charCodeAt(pos - this.rawOffset)
  }

  /// The position of the end of this inline section. A parser that
  /// reads it is taken to depend on where the section ends.
  get end() {
    this.markRead(this.textEnd, this.textEnd + 1)
    return this.textEnd
  }


  /// Get a substring of this inline section. Again uses
  /// document-relative positions.
  slice(from: number, to: number) {
    this.markRead(from, to > this.textEnd ? this.textEnd + 1 : to)
    return this.src.slice(from - this.rawOffset, to - this.rawOffset)
  }

  // The last search per closer string: from where, and what it found.
  private closers: {[closer: string]: {from: number, found: number}} = Object.create(null)

  /// @internal
  /// The text-relative end of the first `closer` at or after the
  /// text-relative position `from`, or -1. An unclosed opener makes
  /// every later search for its closer fail, so a failed or found
  /// result is reused by later searches it still answers.
  closerAfter(closer: string, from: number) {
    let last = this.closers[closer], found
    if (last && last.from <= from && (last.found < 0 || last.found >= from)) {
      found = last.found
    } else {
      found = this.src.indexOf(closer, from)
      this.closers[closer] = {from, found}
    }
    let end = found < 0 ? -1 : found + closer.length
    this.markRead(from + this.rawOffset, end < 0 ? this.textEnd + 1 : end + this.rawOffset)
    return end
  }

  // The last search per pattern for `firstMatchFrom`: from where, and
  // what it found.
  private searches = new Map<RegExp, {from: number, found: number}>()

  /// @internal
  /// The text-relative start of the first match of the global regexp
  /// `re` at or after `from`, or the text's length. `re` must match
  /// a single character, so whether it matches at a position does not
  /// depend on where the search starts, and the search reads up to and
  /// including that character.
  firstMatchFrom(re: RegExp, from: number) {
    let last = this.searches.get(re), found
    if (last && last.from <= from && last.found >= from) {
      found = last.found
    } else {
      re.lastIndex = from
      let m = re.exec(this.src)
      found = m ? m.index : this.src.length
      this.searches.set(re, {from, found})
    }
    this.markRead(from + this.rawOffset, found + this.rawOffset + 1)
    return found
  }

  // For each `(` a destination scan has passed: the `)` closing it, or
  // the whitespace or text end that stopped the scan inside it.
  private parenStops: Map<number, number> | null = null

  /// @internal
  /// The text-relative end of a link destination starting at `start`,
  /// or -1, as `urlEnd` finds them. Each group in parentheses is
  /// scanned once and jumped over by later scans.
  urlEnd(start: number) {
    let text = this.src, stops = this.parenStops || (this.parenStops = new Map)
    let open: number[] = [], pos = start, escaped = false, unclosed = false
    for (; pos < text.length; pos++) {
      let ch = text.charCodeAt(pos)
      if (space(ch)) break
      if (escaped) {
        escaped = false
      } else if (ch == 40 /* '(' */) {
        let stop = stops.get(pos)
        if (stop == null) open.push(pos)
        else if (text.charCodeAt(stop) == 41 /* ')' */) pos = stop
        else { pos = stop; unclosed = true; break }
      } else if (ch == 41 /* ')' */) {
        if (!open.length) break
        stops.set(open.pop()!, pos)
      } else if (ch == 92 /* '\\' */) {
        escaped = true
      }
    }
    for (let o of open) stops.set(o, pos)
    this.markRead(start + this.rawOffset, pos + this.rawOffset + 1)
    return unclosed || open.length ? -1 : pos
  }

  // The last search per character for `unescapedAfter`.
  private unescapedSearches: {[ch: number]: {from: number, found: number}} = Object.create(null)

  /// @internal
  /// The text-relative position of the first `ch` at or after `from`
  /// that no backslash escapes, or -1. `from` must not follow a
  /// backslash, so every search agrees on which characters are escaped.
  unescapedAfter(ch: number, from: number) {
    let last = this.unescapedSearches[ch], found
    if (last && last.from <= from && (last.found < 0 || last.found >= from)) {
      found = last.found
    } else {
      found = unescapedAfter(this.src, ch, from)
      this.unescapedSearches[ch] = {from, found}
    }
    this.markRead(from + this.rawOffset, found < 0 ? this.textEnd + 1 : found + this.rawOffset + 1)
    return found
  }

  // Backtick runs indexed so far. The index grows from the first run
  // asked about, only as far as a search needs.
  private backtickRuns: BacktickRuns | null = null

  /// @internal
  /// The text-relative start of the next run of as many backticks as
  /// the run starting at the text-relative position `start`, or -1.
  /// `size` backticks must follow `start`, ending a run.
  closingBacktickRun(start: number, size: number) {
    let runs = this.backtickRuns || (this.backtickRuns = new BacktickRuns(this.src, start))
    let close = runs.closeOf(start, size)
    this.markRead(start + this.rawOffset, close < 0 ? this.textEnd + 1 : close + size + this.rawOffset + 1)
    return close
  }

  /// @internal
  append(elt: Element | InlineDelimiter) {
    if (elt instanceof InlineDelimiter) {
      if (isLinkStart(elt.type)) this.linkStarts.push(this.parts.length)
      if ((elt.side & Mark.Open) && !elt.type.resolve && !isLinkStart(elt.type)) this.scopeOpeners.push(this.parts.length)
      if (elt.type.resolve && (elt.side == Mark.Open || elt.side == Mark.Close)) this.countOpener(elt.type, elt.side == Mark.Open)
      this.noteOpener(elt)
    }
    this.parts.push(elt)
    return elt.to
  }

  // Note the type of an opener that a search may look for below the
  // chunk searching.
  private noteOpener(delim: InlineDelimiter) {
    if ((delim.side & Mark.Open) && (delim.type.resolve || isLinkStart(delim.type))) this.openerTypes.add(delim.type)
  }

  // Count an opener of `type` in the chunk, or a closer, which closes
  // one such opener if the chunk has one open.
  private countOpener(type: DelimiterType, opens: boolean) {
    let open = this.chunkOpeners.get(type) || 0
    if (!opens && !open) return
    this.chunkOpeners.set(type, open + (opens ? 1 : -1))
    this.openInChunk += opens ? 1 : -1
  }

  // The index in `parts` of the innermost link or image start, or -1.
  private topLinkStart() {
    let starts = this.linkStarts
    while (starts.length) {
      let i = starts[starts.length - 1], part = this.parts[i]
      if (part instanceof InlineDelimiter && isLinkStart(part.type)) return i
      starts.pop()
      if (this.linkStartsInvalidBelow > starts.length) this.linkStartsInvalidBelow = starts.length
    }
    return -1
  }

  /// @internal
  /// The index in `parts` of the innermost link or image start, or -1.
  lastLinkStart() {
    let i = this.topLinkStart()
    this.read(Below.LinkStart, null, i)
    return i
  }

  /// @internal
  /// Mark every link start before the innermost one invalid: a link
  /// may not contain another. A chunk that does this does it to all the
  /// link starts below it, whichever they are.
  invalidateOuterLinkStarts() {
    let starts = this.linkStarts
    for (let k = this.linkStartsInvalidBelow; k < starts.length; k++) {
      let part = this.parts[starts[k]]
      if (part instanceof InlineDelimiter && part.type == LinkStart && part.side)
        this.parts[starts[k]] = new InlineDelimiter(LinkStart, part.from, part.to, Mark.None)
    }
    this.linkStartsInvalidBelow = starts.length
    this.invalidatesLinkStarts = true
  }

  /// Add a [delimiter](#DelimiterType) at this given position. `open`
  /// and `close` indicate whether this delimiter is opening, closing,
  /// or both. Returns the end of the delimiter, for convenient
  /// returning from [parse functions](#InlineParser.parse).
  addDelimiter(type: DelimiterType, from: number, to: number, open: boolean, close: boolean) {
    return this.append(new InlineDelimiter(type, from, to, (open ? Mark.Open : Mark.None) | (close ? Mark.Close : Mark.None)))
  }

  /// Returns true when there is an unmatched link or image opening
  /// token before the current position.
  get hasOpenLink() {
    return this.lastLinkStart() > -1
  }

  /// Add an inline element. Returns the end of the element.
  addElement(elt: Element) {
    return this.append(elt)
  }

  /// @internal
  /// Match the delimiters in the parts from index `from` on, and
  /// return the elements that gives.
  resolveMarkers(from: number) {
    let stack = new FrameStack(this.parser.nodeSet, this.parser.nodeTypeID), matcher = new Matcher(stack)
    // Only a long paragraph's parse seals chunks, and it expands those
    // past `from` before matching (see `expandChunks`).
    for (let i = from; i < this.parts.length; i++) matcher.add(this.parts[i] as Part)
    return stack.finish()
  }

  /// Find an opening delimiter of the given type. Returns `null` if
  /// no delimiter is found, or an index that can be passed to
  /// [`takeContent`](#InlineContext.takeContent) otherwise.
  findOpeningDelimiter(type: DelimiterType) {
    // Below the chunk being tokenized, only link starts and openers
    // matched at the end can be open (see `mayEndChunk`), so not
    // finding one of those depends on all the parts below.
    let below = !!type.resolve || isLinkStart(type)
    for (let i = this.parts.length - 1; i >= (below ? 0 : this.chunkPart); i--) {
      let part = this.parts[i]
      // A parse in one piece would see the openers such a chunk hides.
      // The parse starts over without them (see `tokenizeChunks`).
      if (part instanceof SealedChunk && part.hides.includes(type)) {
        this.looksUpMatched = true
        return null
      }
      if (part instanceof InlineDelimiter && part.type == type && (part.side & Mark.Open)) {
        // Found below the chunk while chunks are not sealed, the opener
        // may be one a sealed chunk would hide.
        if (type.resolve && i < this.chunkPart && !this.seal) this.looksUpMatched = true
        this.read(Below.Opener, type, i)
        this.useOpener(i)
        return i
      }
    }
    if (below) this.read(Below.Opener, type, -1)
    return null
  }

  /// Remove all inline elements and delimiters starting from the
  /// given index (which you should get from
  /// [`findOpeningDelimiter`](#InlineContext.findOpeningDelimiter),
  /// resolve delimiters inside of them, and return them as an array
  /// of elements.
  takeContent(startIndex: number) {
    this.useOpener(startIndex)
    this.expandChunks(startIndex)
    let content = this.resolveMarkers(startIndex)
    this.parts.length = startIndex
    return content
  }

  /// Return the delimiter at the given index. Mostly useful to get
  /// additional info out of a delimiter index returned by
  /// [`findOpeningDelimiter`](#InlineContext.findOpeningDelimiter).
  /// Returns null if there is no delimiter at this index.
  getDelimiterAt(index: number): {from: number, to: number, type: DelimiterType} | null {
    this.useOpener(index)
    let part = this.parts[index]
    return part instanceof InlineDelimiter ? part : null
  }

  // Put the tokens of each sealed chunk from index `from` on back in
  // its place, so that content taken from there is matched as in a
  // parse in one piece. The parts after `from` are about to be cut, so
  // moving them is safe.
  private expandChunks(from: number) {
    for (let i = from; i < this.parts.length; i++) {
      let part = this.parts[i]
      if (!(part instanceof SealedChunk)) continue
      let tokens = part.tokens()
      this.parts.splice(i, 1, ...tokens)
      i += tokens.length - 1
    }
  }

  /// Skip space after the given (document) position, returning either
  /// the position of the next non-space character or the end of the
  /// section.
  skipSpace(from: number) {
    let pos = skipSpace(this.src, from - this.rawOffset) + this.rawOffset
    this.markRead(from, pos + 1)
    return pos
  }

  /// Create an [`Element`](#Element) for a syntax node.
  elt(type: string, from: number, to: number, children?: readonly Element[]): Element
  elt(tree: Tree, at: number): Element
  elt(type: string | Tree, from: number, to?: number, children?: readonly Element[]): Element {
    if (typeof type == "string") return elt(this.parser.getNodeType(type), from, to!, children)
    return new TreeElement(type, from)
  }

  /// @internal
  /// Start a chunk at `pos`, after the parts so far, with nothing read.
  startChunk(pos: number) {
    this.chunkStart = this.readFrom = this.readTo = pos
    this.chunkPart = this.parts.length
    this.reached = -1
    this.invalidatesLinkStarts = this.joinedSealed = false
    this.reads = []
    this.chunkOpeners.clear()
    this.openInChunk = 0
  }

  /// @internal
  /// Note that a decision depends on the part at index `i`.
  useOpener(i: number) {
    if (i < this.chunkPart && (this.reached < 0 || i < this.reached)) this.reached = i
  }

  /// @internal
  /// Join the chunks at the end of `chunks` that the last step reached
  /// into to the chunk being tokenized.
  joinReached(chunks: ParsedChunk[]) {
    if (this.reached < 0) return
    while (chunks.length && this.reached > -1 && this.reached < this.chunkPart) this.join(chunks.pop()!)
    this.reached = -1
  }

  // Make the chunk before the one being tokenized part of it.
  private join(chunk: ParsedChunk) {
    this.chunkStart = chunk.from
    this.chunkPart = chunk.part
    this.markRead(chunk.readFrom, chunk.readTo)
    for (let read of chunk.reads) addRead(this.reads, read)
    if (chunk.invalidatesLinkStarts) this.invalidatesLinkStarts = true
    if (chunk.holdsSealed) this.joinedSealed = true
  }

  /// @internal
  /// Whether the chunk may end at `pos`: at a word boundary, with no
  /// opener open that an inline parser would look up only above the
  /// chunk.
  mayEndChunk(pos: number) {
    let before = this.src.charCodeAt(pos - this.rawOffset - 1)
    if (before != 10 /* '\n' */ && !(before == 32 && this.src.charCodeAt(pos - this.rawOffset) > 32)) return false
    return !this.scopeOpenerOpen()
  }

  /// @internal
  /// Whether an opener that an inline parser would look up only above
  /// the chunk is open.
  scopeOpenerOpen() {
    for (let list = this.scopeOpeners; this.firstScopeOpener < list.length; this.firstScopeOpener++) {
      let part = this.parts[list[this.firstScopeOpener]]
      if (part instanceof InlineDelimiter && (part.side & Mark.Open)) return true
    }
    return false
  }

  /// @internal
  /// Whether the chunk is long enough to end at `pos`. Past `ChunkSize`
  /// it waits for a place where it holds no open link start and no
  /// opener that a closer in it didn't close, so emphasis rarely crosses
  /// its end and its matched nodes can stand for its tokens. Past twice
  /// that, it ends anyway.
  longEnough(pos: number) {
    let length = pos - this.chunkStart
    if (length < ChunkSize) return false
    return length >= 2 * ChunkSize || this.openInChunk == 0 && this.topLinkStart() < this.chunkPart
  }

  /// @internal
  /// End the chunk at `pos`. When nothing later in tokenizing can reach
  /// its parts, it is sealed: one part stands for them all. Only a link
  /// start, even one a nested link made invalid, can be reached from a
  /// later chunk, by a `]`: an opener an extension looks up only above
  /// its chunk can't be open here (see `mayEndChunk`), and a lookup of
  /// one matched at the end that finds a sealed chunk starts the parse
  /// over without sealing.
  endChunk(pos: number): ParsedChunk {
    let start = this.chunkStart, part = this.chunkPart, sealing = this.sealing()
    let sealed = sealing && !this.holdsLinkStart(part)
    if (sealed) this.sealFrom(part, start)
    return {from: start, to: pos, part, readFrom: this.readFrom, readTo: this.readTo,
            reads: readsBelow(this.reads, part), invalidatesLinkStarts: this.invalidatesLinkStarts,
            tokens: this.parts.slice(part), base: start, sealed, holdsSealed: sealed || this.joinedSealed,
            keptForLookups: !sealing, old: null}
  }

  // Whether chunks may be sealed: not once an inline parser looked up
  // an opener matched at the end.
  private sealing() { return this.seal && !this.looksUpMatched }

  // Whether the parts from index `from` on hold a link start.
  private holdsLinkStart(from: number) {
    for (let i = from; i < this.parts.length; i++) {
      let part = this.parts[i]
      if (part instanceof InlineDelimiter && isLinkStart(part.type)) return true
    }
    return false
  }

  // Replace the parts from index `part` on, which start at `start`, by
  // one sealed chunk.
  private sealFrom(part: number, start: number) {
    let sealed = SealedChunk.of(this.parts.slice(part), start)
    this.parts.length = part
    this.parts.push(sealed)
    while (this.scopeOpeners.length && this.scopeOpeners[this.scopeOpeners.length - 1] >= part) this.scopeOpeners.pop()
    this.firstScopeOpener = Math.min(this.firstScopeOpener, this.scopeOpeners.length)
    this.holdsSealed = true
  }

  // Record that the parse asked `what` (of `type`) about the parts and
  // got the part at index `at`, or none when it is -1.
  private read(what: Below, type: DelimiterType | null, at: number) {
    addRead(this.reads, {what, type, found: at > -1, at})
  }

  // The index of the part that answers `read` for the parts so far, or
  // -1 when none does. `top` is the innermost link start. Openers are
  // only known by type, which may lie as low as the first part.
  private answer(read: BelowRead, top: number) {
    return read.what == Below.Opener ? (this.openerTypes.has(read.type!) ? 0 : -1) : top
  }

  /// @internal
  /// Take the old token chunk `usable` as the chunk starting here, when
  /// what its parse asked about the parts below still has the same
  /// answers: add its tokens, moved to their new place, after doing to
  /// the link starts below what it did. Tokenizing its text would give
  /// the same parts, since its parse read only text an edit left alone.
  /// Returns the chunk, or null.
  take(usable: UsableChunk): ParsedChunk | null {
    let {chunk, from} = usable, top = this.topLinkStart()
    // Only this parser stores token chunks, so their reads name its types.
    let reads: PartRead[] = []
    for (let read of chunk.reads as readonly BelowRead[]) {
      let at = this.answer(read, top)
      if ((at > -1) != read.found) return null
      reads.push({what: read.what, type: read.type, found: read.found, at})
    }
    if (chunk.holdsSealed && !this.seal) return null
    if (chunk.holdsSealed) this.holdsSealed = true
    if (chunk.invalidatesLinkStarts) this.invalidateOuterLinkStarts()
    // Only this parser stores token chunks, so their tokens are parts.
    let by = from - chunk.base, part = this.parts.length, to = from + chunk.length, tokens = chunk.tokens as readonly ChunkPart[]
    for (let token of tokens) {
      if (token instanceof InlineDelimiter) {
        if (isLinkStart(token.type)) this.linkStarts.push(this.parts.length)
        this.noteOpener(token)
      } else if (token instanceof SealedChunk) {
        for (let type of token.hides) this.openerTypes.add(type)
      }
      this.parts.push(token && by ? token.shifted(by) : token)
    }
    let taken: ParsedChunk = {
      from, to, part, readFrom: from - chunk.back, readTo: from + chunk.ahead, reads,
      invalidatesLinkStarts: chunk.invalidatesLinkStarts, tokens, base: chunk.base,
      sealed: chunk.sealed, holdsSealed: chunk.holdsSealed, keptForLookups: chunk.keptForLookups, old: usable
    }
    // A chunk that wasn't sealed only because of a lookup that is gone
    // may be sealed now.
    if (chunk.keptForLookups && this.sealing() && !this.holdsLinkStart(part)) {
      this.sealFrom(part, from)
      taken = {...taken, tokens: this.parts.slice(part), base: from, sealed: true, holdsSealed: true,
               keptForLookups: false, old: null}
    }
    return taken
  }

  /// The opening delimiter type used by the standard link parser.
  static linkStart = LinkStart

  /// Opening delimiter type used for standard images.
  static imageStart = ImageStart

  /// The delimiter type used for `*` emphasis notation.
  static emphasisAsterisk = EmphasisAsterisk

  /// Delimiter type for `_` emphasis notation.
  static emphasisUnderscore = EmphasisUnderscore
}

function injectMarks(elements: readonly Element[], marks: readonly Element[]): readonly Element[] {
  if (!marks.length) return elements
  if (!elements.length) return marks
  // One pass over both sorted lists. The marks inside an element go
  // into its children together, so each element is rebuilt once.
  let out: Element[] = [], eI = 0, mI = 0
  while (mI < marks.length) {
    let mark = marks[mI]
    while (eI < elements.length && elements[eI].to < mark.to) out.push(elements[eI++])
    let e = eI < elements.length ? elements[eI] : null
    if (e && e.from < mark.from) {
      let end = mI + 1
      while (end < marks.length && marks[end].to <= e.to) end++
      // A prebuilt tree can't take marks; they are dropped.
      out.push(e instanceof TreeElement ? e : new Element(e.type, e.from, e.to, injectMarks(e.children, marks.slice(mI, end))))
      eI++
      mI = end
    } else {
      out.push(mark)
      mI++
    }
  }
  while (eI < elements.length) out.push(elements[eI++])
  return out
}

const none: readonly any[] = []

// A paragraph's inline content is split into chunks of at least this
// many characters once it holds four of them. Smaller chunks reparse
// less around an edit and cost more nodes.
// A chunk that ends within `MinChunk` of an old chunk start runs on to it.
const ChunkSize = 2048, ChunkedFrom = 4 * ChunkSize, MinChunk = ChunkSize / 4

// What a parse can ask about the parts below the chunk it tokenizes,
// besides using one of them: whether an opener of a type is open, and
// whether a link start is.
const enum Below { Opener, LinkStart }

interface BelowRead {
  readonly what: Below
  readonly type: DelimiterType | null
  readonly found: boolean
}

// A read with the index of the part that answered it, or -1.
interface PartRead extends BelowRead {
  readonly at: number
}

// Add `read` to `reads`, which hold one entry per question and answer:
// the one with the lowest index, which stays a read below a chunk the
// longest.
function addRead(reads: PartRead[], read: PartRead) {
  for (let i = 0; i < reads.length; i++) {
    let r = reads[i]
    if (r.what != read.what || r.type != read.type || r.found != read.found) continue
    if (read.at < r.at) reads[i] = read
    return
  }
  reads.push(read)
}

// The reads a part from index `part` on didn't answer: what a chunk
// starting there depends on below it.
function readsBelow(reads: readonly PartRead[], part: number) {
  return reads.filter(read => read.at < part)
}

class FragmentCursor {
  // Index into fragment array
  i = 0
  // Active fragment
  fragment: TreeFragment | null = null
  // Cursor into the current fragment, if any. When `moveTo` returns
  // true, this points at the first block after `pos`.
  cursor: TreeCursor | null = null

  constructor(readonly fragments: readonly TreeFragment[], readonly input: Input,
              readonly rangeMap: RangeMap) {
    if (fragments.length) this.fragment = fragments[this.i++]
  }

  nextFragment() {
    this.fragment = this.i < this.fragments.length ? this.fragments[this.i++] : null
    this.cursor = null
  }

  // `pos` never decreases between calls, since the parse only moves
  // forward, so the cursor never has to go back to an earlier fragment.
  moveTo(pos: number, lineStart: number, rangeI: number) {
    while (this.fragment && this.fragment.to <= pos) this.nextFragment()
    if (!this.fragment || !this.coversLineBreakBefore(lineStart, rangeI)) return false

    let c = this.cursor
    if (!c) {
      c = this.cursor = this.fragment.tree.cursor(IterMode.IncludeAnonymous | IterMode.IgnoreMounts)
      c.firstChild()
    }

    let rPos = pos + this.fragment.offset
    while (c.to <= rPos) if (!c.parent()) return false
    for (;;) {
      if (c.from >= rPos) return true
      if (!c.childAfter(rPos)) return false
    }
  }

  // The line break before the line must be shared, so that the line
  // starts a line in both documents, in the same container context.
  // A line starting a range follows the line break that ends the last
  // range before it holding text. At the start of the parsed text
  // there is none, so the fragment must not have been cut open there.
  coversLineBreakBefore(lineStart: number, rangeI: number) {
    let frag = this.fragment!, {ranges} = this.rangeMap
    if (lineStart > ranges[rangeI].from) return frag.from < lineStart
    let prev = rangeI - 1
    while (prev >= 0 && ranges[prev].from == ranges[prev].to) prev--
    return prev < 0 ? frag.from <= lineStart && !frag.openStart : frag.from < ranges[prev].to
  }

  matches(hash: number) {
    let tree = this.cursor!.tree
    while (tree && tree.type.isAnonymous && tree.children[0] instanceof Tree) tree = tree.children[0]
    return tree && tree.prop(NodeProp.contextHash) == hash
  }

  // How far the fragment kept the new text of a parse ending at `to`:
  // up to the fragment's end or `to`, and one past `to` when a closed
  // fragment ends there, so a read of the end of the text holds. A
  // closed fragment that ends elsewhere ended where the last parse's
  // text did, not where this one's does.
  keptTo(to: number) {
    let frag = this.fragment!
    return frag.openEnd || frag.to != to ? Math.min(frag.to, to) : to + 1
  }

  takeNodes(cx: BlockContext) {
    let cur = this.cursor!, off = this.fragment!.offset, keptTo = this.keptTo(cx.to)
    let start = cx.absoluteLineStart, end = start, blockI = cx.block.children.length
    // The furthest place to stop once another node is taken, and how
    // far the nodes before each place read.
    let itemEnd = end, itemI = blockI, read = 0, itemRead = 0, endRead = 0, firstI = blockI
    // The place to stop before the current one, for when the node after
    // it holds the rest of a paragraph, and the end of the last block
    // taken.
    let prevEnd = end, prevI = blockI, prevRead = 0, takenTo = -1
    scan: for (;;) {
      // A node holds when the fragment kept everything its parse read.
      // A block from a tree without that record never holds. Don't
      // reuse anonymous nodes bigger than ¼ of the block before them,
      // to avoid creating lopsided trees. The limit grows as nodes are
      // taken, so a long run is taken in a few large groups.
      let pos = cx.rangeMap.toRelative(cur.from - off), tree = cur.tree
      let nodeRead = (isBlockOrGroup(cur.type) ? cur.to + (tree && readsAhead(tree) || Infinity) : cur.to) - off
      let rest = !!tree && continuesParagraph(tree)
      if (rest && end == takenTo) { end = prevEnd; blockI = prevI; endRead = prevRead }
      if (nodeRead > keptTo || rest && cx.block.children.length == firstI ||
          cur.type.isAnonymous && tree && (cur.to - cur.from > (pos - cx.block.from) >> 2 || lastBlockType(tree) < 0)) {
        if (cur.type.isAnonymous && cur.firstChild()) continue
        break
      }
      read = Math.max(read, nodeRead)
      if (isBlockOrGroup(cur.type)) takenTo = cur.to - off
      if (cur.to - off <= cx.ranges[cx.rangeMap.rangeAt(cur.from - off)].to) { // Crosses no gap
        cx.block.addChild(tree!, pos - cx.block.from)
      } else {
        // The placeholder spans the node's text without the gaps, so
        // the block holding it ends after it.
        let length = cx.rangeMap.toRelative(cur.to - off) - pos
        let dummy = new Tree(cx.parser.nodeSet.types[Type.Paragraph], [], [], length, cx.block.hashProp)
        cx.reusePlaceholders.set(dummy, tree!)
        cx.block.addChild(dummy, pos - cx.block.from)
      }
      // Taken content must end in a block, because incremental parsing
      // resumes at a block boundary, and at a line break: a block
      // inside a quote can end at the `>` of a `> ` line, and resuming
      // there would read the rest of that line as an empty line. A
      // range end is not a line break, since the line continues in the
      // next range. A list item's end becomes a place to stop only
      // once the node after it is taken: resuming after a list's last
      // item would leave the list with no open item, which a fresh
      // parse never does, while resuming at the next item's line is
      // what a fresh parse does when it reads that line. A link reference
      // definition's end is a place to stop in the same way, unless the
      // node after it holds the rest of its paragraph, which a parse
      // resuming there would read as the start of a block. Reuse can't
      // start at such a node either. Nor can it stop before one: a
      // table header line can end a paragraph that way too, so the stop
      // falls back to the one before, until a later one. An indented
      // code block's end is never a place to stop: its parse takes in
      // the blank lines after it and hands their container marks to the
      // line that ends it, so a parse resuming there would put those
      // marks in the innermost open block. A stop must lie past the
      // line, so a fragment whose offset is wrong can't move the parse
      // backwards.
      if (isBlockOrGroup(cur.type)) {
        let blockEnd = cur.to - off
        let atLineEnd = blockEnd > start && (blockEnd >= cx.to ||
          this.input.read(blockEnd, blockEnd + 1) == "\n" && !cx.rangeMap.isInnerEnd(blockEnd))
        let last = cur.type.isAnonymous ? lastBlockType(tree!) : cur.type.id
        let endsItem = last == Type.ListItem || last == Type.LinkReference
        if (!rest && end != itemEnd) {
          prevEnd = end; prevI = blockI; prevRead = endRead
          end = itemEnd; blockI = itemI; endRead = itemRead
        }
        if (atLineEnd && last != Type.CodeBlock) {
          itemEnd = blockEnd
          itemI = cx.block.children.length
          itemRead = read
          if (!endsItem) {
            prevEnd = end; prevI = blockI; prevRead = endRead
            end = itemEnd; blockI = itemI; endRead = itemRead
          }
        }
      }
      for (;;) {
        if (cur.nextSibling()) continue scan
        if (!cur.parent() || !cur.type.isAnonymous) break scan
      }
    }
    while (cx.block.children.length > blockI) {
      cx.block.children.pop()
      cx.block.positions.pop()
    }
    cx.readThrough(endRead)
    return end - start
  }
}

// Blocks, and the groups balancing puts them in, record how far their
// parse read past their end.
function isBlockOrGroup(type: NodeType) {
  return type.isAnonymous || type.is("Block")
}

// The type of the block a group of nodes ends with, or -1 when it
// ends in something else.
function lastBlockType(tree: Tree) {
  while (tree.type.isAnonymous) {
    let last = tree.children[tree.children.length - 1]
    if (last instanceof Tree) tree = last
    else return -1
  }
  return tree.type.is("Block") ? tree.type.id : -1
}

const markdownHighlighting = styleTags({
  "Blockquote/...": t.quote,
  HorizontalRule: t.contentSeparator,
  "ATXHeading1/... SetextHeading1/...": t.heading1,
  "ATXHeading2/... SetextHeading2/...": t.heading2,
  "ATXHeading3/...": t.heading3,
  "ATXHeading4/...": t.heading4,
  "ATXHeading5/...": t.heading5,
  "ATXHeading6/...": t.heading6,
  "Comment CommentBlock": t.comment,
  Escape: t.escape,
  Entity: t.character,
  "Emphasis/...": t.emphasis,
  "StrongEmphasis/...": t.strong,
  "Link/... Image/...": t.link,
  "OrderedList/... BulletList/...": t.list,
  "BlockQuote/...": t.quote,
  "InlineCode CodeText": t.monospace,
  "URL Autolink": t.url,
  "HeaderMark HardBreak QuoteMark ListMark LinkMark EmphasisMark CodeMark": t.processingInstruction,
  "CodeInfo LinkLabel": t.labelName,
  LinkTitle: t.string,
  Paragraph: t.content
})

/// The default CommonMark parser.
export const parser = new MarkdownParser(
  new NodeSet(nodeTypes).extend(markdownHighlighting),
  Object.keys(DefaultBlockParsers).map(n => DefaultBlockParsers[n]),
  Object.keys(DefaultBlockParsers).map(n => DefaultLeafBlocks[n]),
  Object.keys(DefaultBlockParsers),
  DefaultEndLeaf,
  DefaultSkipMarkup,
  Object.keys(DefaultInline).map(n => DefaultInline[n]),
  Object.keys(DefaultInline),
  []
)
