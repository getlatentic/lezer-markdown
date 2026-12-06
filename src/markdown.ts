import {Tree, TreeBuffer, NodeType, NodeProp, NodePropSource, TreeFragment, NodeSet, TreeCursor,
        Input, Parser, PartialParse, SyntaxNode, ParseWrapper, IterMode} from "@lezer/common"
import {styleTags, tags as t, Tag} from "@lezer/highlight"
import {RangeMap} from "./ranges"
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
  constructor(
    /// The start position of the block.
    readonly start: number,
    /// The block's text content.
    public content: string
  ) {}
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
    while (!end.test(line.text) && cx.nextLine()) {
      if (line.depth < cx.stack.length) { trailing = false; break }
      for (let m of line.markers) marks.push(m)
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

  constructor(leaf: LeafBlock) {
    this.start = leaf.start
    this.advance(leaf.content)
  }

  nextLine(cx: BlockContext, line: Line, leaf: LeafBlock) {
    if (this.stage == RefStage.Failed) return false
    let text = line.scrub()
    if (this.titleCloser > -1 && unescapedAfter(text, this.titleCloser, 0) < 0) return false
    let content = leaf.content + "\n" + text
    let finish = this.advance(content)
    if (finish > -1 && finish < content.length) return this.complete(cx, leaf, finish)
    return false
  }

  settledKey() { return this.stage == RefStage.Failed ? "" : null }

  finish(cx: BlockContext, leaf: LeafBlock) {
    if ((this.stage == RefStage.Link || this.stage == RefStage.Title) && skipSpace(leaf.content, this.pos) == leaf.content.length)
      return this.complete(cx, leaf, leaf.content.length)
    return false
  }

  complete(cx: BlockContext, leaf: LeafBlock, len: number) {
    cx.addLeafElement(leaf, elt(Type.LinkReference, this.start, this.start + len, this.elts))
    return true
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
        this.titleCloser = -1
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
        // only space follows the URL there. Otherwise only a title
        // opened on that line and closed on a later one can end it.
        let end = lineEnd(content, this.pos)
        if (end > -1) return end < content.length ? end : -1
        if (title === null) {
          let open = content.charCodeAt(skip)
          this.titleCloser = open == 40 /* '(' */ ? 41 /* ')' */ : open
        } else {
          this.stage = RefStage.Failed
        }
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

class SetextHeadingParser implements LeafBlockParser {
  nextLine(cx: BlockContext, line: Line, leaf: LeafBlock) {
    let underline = line.depth < cx.stack.length ? -1 : isSetextUnderline(line)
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
  private line = new Line()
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
  private startLeaf(rest: boolean) {
    let {line} = this
    let leaf = new LeafBlock(this.lineStart + line.pos, line.text.slice(line.pos))
    leaf.rest = rest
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
      if (!line.codeIndented) {
        for (let stop of this.parser.endLeafBlock) if (stop(this, line, leaf)) break lines
      }
      for (let parser of leaf.parsers) if (parser.nextLine(this, line, leaf)) {
        if (!(parser instanceof LinkReferenceParser)) return null
        // Under definitions alone, a `---` line underlines no heading,
        // so it is a thematic break, which interrupts a paragraph.
        if (!line.codeIndented && isHorizontalRule(line, this, false) >= 0) return null
        for (let m of line.markers) this.addNode(m.type, m.from, m.to)
        leaf = this.startLeaf(true)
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
    if (leaf.settled == null && (leaf.settled = settledKey(leaf)) == null) return false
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

  // Add a tree built from a leaf, with `props` and the mark of the rest
  // of a paragraph.
  private addLeaf(leaf: LeafBlock, tree: Tree, from: number, props: [NodeProp<any>, any][] = []) {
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
      let {trees, looksUpMatched} = this.parser.parseInlineChunks(leaf.content, leaf.start, old ? old.chunks(leaf.start, end) : null)
      let props: [NodeProp<any>, any][] = [[parsedBy, this.parser]]
      if (leaf.settled != null) props.push([settledLines, leaf.settled])
      if (looksUpMatched) props.push([looksUpMatchedProp, true])
      this.addLeaf(leaf, new Buffer(this.parser.nodeSet).writeElements(trees, -leaf.start)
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
  /// A key naming this parser's state when it will no longer change and
  /// its effect on a line depends only on that line and the line after
  /// it, or null.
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

/// A Markdown parser configuration.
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
  /// once it is long enough (see `InlineContext.longEnough`), and
  /// becomes one tree element when
  /// nothing later can reach its parts (see `InlineContext.endChunk`).
  /// Emphasis is then matched once over all the parts, and a run of
  /// chunks that no match crosses gets its own tree, or takes the old one
  /// built from the same chunks. Returns those trees, and whether an
  /// inline parser looked up an opener matched at the end.
  parseInlineChunks(text: string, offset: number, old: ReusableChunks | null) {
    // Such a lookup needs the tokens of every chunk below it, so the
    // parse starts over keeping them when it finds a chunk that didn't.
    let collapse = !(old && old.looksUpMatched)
    for (;;) {
      let cx = new InlineContext(this, text, offset)
      cx.collapse = collapse
      let chunks = this.tokenizeChunks(cx, old)
      if (chunks) return {trees: groupChunks(chunks, cx.resolveMarkers(0), this.nodeSet), looksUpMatched: cx.looksUpMatched}
      collapse = false
      if (old) old.rewind()
    }
  }

  // The chunks of the paragraph `cx` parses, or null when an inline
  // parser looked up an opener matched at the end after a chunk became
  // one tree element.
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
      if (cx.looksUpMatched && cx.collapse) {
        if (cx.holdsCollapsed) return null
        cx.collapse = false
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
  readonly tokens: readonly Part[]
  readonly base: number
  readonly collapsed: boolean
  readonly keptForLookups: boolean
  // The types of the openers matched at the end it leaves open.
  readonly openTypes: readonly DelimiterType[]
  // The old chunk it was taken from, if any.
  readonly old: UsableChunk | null
}

// The trees for a paragraph's chunks, given the paragraph's elements
// after matching emphasis. Chunks end up in one tree when an element
// crosses from one to the next. A tree built from exactly the old
// chunks of an old tree, all taken as they were, is that tree: matching
// stayed inside those chunks both times, over the same tokens.
function groupChunks(chunks: readonly ParsedChunk[], elements: readonly Element[], nodeSet: NodeSet) {
  let trees: TreeElement[] = []
  for (let first = 0, e = 0, eFirst = 0, i = 1; i <= chunks.length; i++) {
    if (i < chunks.length) {
      let cut = chunks[i].from
      while (e < elements.length && elements[e].to <= cut) e++
      if (e < elements.length && elements[e].from < cut) continue
    } else {
      e = elements.length
    }
    trees.push(chunkTree(chunks.slice(first, i), elements.slice(eFirst, e), nodeSet))
    first = i
    eFirst = e
  }
  return trees
}

function chunkTree(chunks: readonly ParsedChunk[], elements: readonly Element[], nodeSet: NodeSet) {
  let from = chunks[0].from, to = chunks[chunks.length - 1].to, old = chunks[0].old
  if (old && old.index == 0 && old.group.chunks.length == chunks.length &&
      chunks.every((chunk, i) => chunk.old && chunk.old.group == old!.group && chunk.old.index == i))
    return new TreeElement(old.group.tree, from)
  let stored = chunks.map((chunk): TokenChunk => ({
    from: chunk.from - from, length: chunk.to - chunk.from,
    back: chunk.from - chunk.readFrom, ahead: chunk.readTo - chunk.from,
    reads: chunk.reads.map(({what, type, found}): BelowRead => ({what, type, found})),
    invalidatesLinkStarts: chunk.invalidatesLinkStarts, tokens: chunk.tokens, base: chunk.base,
    collapsed: chunk.collapsed, keptForLookups: chunk.keptForLookups
  }))
  let only = elements.length == 1 ? elements[0] : null
  let built = only instanceof TreeElement && only.type == Type.None && only.from == from && only.to == to ? only.tree
    : new Buffer(nodeSet).writeElements(elements, -from).finish(Type.None, to - from)
  return new TreeElement(new Tree(built.type, built.children, built.positions, built.length, [[tokenChunks, stored]]), from)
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

const none: readonly any[] = []

class Buffer {
  content: number[] = []
  nodes: Tree[] = []
  constructor(readonly nodeSet: NodeSet) {}

  write(type: Type, from: number, to: number, children = 0) {
    this.content.push(type, from, to, 4 + children * 4)
    return this
  }

  writeElements(elts: readonly Element[], offset = 0) {
    for (let e of elts) e.writeTo(this, offset)
    return this
  }

  finish(type: Type, length: number) {
    return Tree.build({
      buffer: this.content,
      nodeSet: this.nodeSet,
      reused: this.nodes,
      topID: type,
      length
    })
  }
}

/// Elements are used to compose syntax nodes during parsing.
export class Element {
  /// @internal
  constructor(
    /// The node's
    /// [id](https://lezer.codemirror.net/docs/ref/#common.NodeType.id).
    readonly type: number,
    /// The start of the node, as an offset from the start of the document.
    readonly from: number,
    /// The end of the node.
    readonly to: number,
    /// The node's child nodes @internal
    readonly children: readonly Element[] = none
  ) {}

  /// @internal
  writeTo(buf: Buffer, offset: number) {
    let startOff = buf.content.length
    buf.writeElements(this.children, offset)
    buf.content.push(this.type, this.from + offset, this.to + offset, buf.content.length + 4 - startOff)
  }

  /// @internal
  toTree(nodeSet: NodeSet): Tree {
    return new Buffer(nodeSet).writeElements(this.children, -this.from).finish(this.type, this.to - this.from)
  }

  /// @internal
  shifted(by: number): Element { return new ShiftedElement(this, by) }
}

// An element moved by `by` characters, for the tokens a long paragraph
// takes from an earlier parse. Writing it writes the element it moves
// at the new place, so moving costs the same at any size. Its own
// `children`, which are internal, stay empty: writing reads the moved
// element's.
class ShiftedElement extends Element {
  constructor(readonly inner: Element, readonly by: number) {
    super(inner.type, inner.from + by, inner.to + by)
  }

  writeTo(buf: Buffer, offset: number) { this.inner.writeTo(buf, offset + this.by) }

  toTree(nodeSet: NodeSet): Tree { return this.inner.toTree(nodeSet) }

  shifted(by: number): Element { return new ShiftedElement(this.inner, this.by + by) }
}

// A node built beforehand, which writing adds as it is.
class TreeElement extends Element {
  constructor(readonly tree: Tree, from: number) {
    super(tree.type.id, from, from + tree.length)
  }

  writeTo(buf: Buffer, offset: number) {
    buf.nodes.push(this.tree)
    buf.content.push(buf.nodes.length - 1, this.from + offset, this.to + offset, -1)
  }

  toTree(): Tree { return this.tree }

  shifted(by: number): Element { return new TreeElement(this.tree, this.from + by) }
}

// The types matched at the end of the openers in `tokens`, including
// those chunks among them that became one tree element hide.
function hiddenOpeners(tokens: readonly Part[]) {
  let types: DelimiterType[] = []
  let add = (type: DelimiterType) => { if (!types.includes(type)) types.push(type) }
  for (let token of tokens) {
    if (token instanceof ChunkElement) token.hides.forEach(add)
    else if (token instanceof InlineDelimiter && token.type.resolve && (token.side & Mark.Open)) add(token.type)
  }
  return types
}

// A chunk of a long paragraph whose parts became one tree element,
// with no node of its own (see `InlineContext.endChunk`). Content
// taken across it needs its elements back. Those that hold a prebuilt
// tree are kept, at their place when the chunk started at `base`,
// since the chunk's tree holds only that tree's nodes. The others are
// read back from the tree.
class ChunkElement extends TreeElement {
  constructor(tree: Tree, from: number, private readonly built: readonly Element[] | null, private readonly base: number,
              // The types matched at the end of the openers it held
              // before matching, which a lookup in a parse in one piece
              // would see.
              readonly hides: readonly DelimiterType[]) {
    super(tree, from)
  }

  shifted(by: number): Element { return new ChunkElement(this.tree, this.from + by, this.built, this.base, this.hides) }

  elements(): readonly Element[] {
    let by = this.from - this.base
    if (this.built) return by ? this.built.map(e => e.shifted(by)) : this.built
    let out: Element[] = [], cursor = this.tree.cursor(IterMode.IncludeAnonymous)
    if (cursor.firstChild()) {
      do out.push(elementAt(cursor, this.from))
      while (cursor.nextSibling())
    }
    return out
  }
}

function elementAt(cursor: TreeCursor, offset: number): Element {
  let type = cursor.type.id, from = cursor.from + offset, to = cursor.to + offset, children: Element[] = []
  if (cursor.firstChild()) {
    do children.push(elementAt(cursor, offset))
    while (cursor.nextSibling())
    cursor.parent()
  }
  return new Element(type, from, to, children)
}

// Whether any of the elements, or their children, is a prebuilt tree.
function holdsTree(elements: readonly Element[]): boolean {
  for (let e of elements) {
    if (e instanceof TreeElement || holdsTree(e instanceof ShiftedElement ? [e.inner] : e.children)) return true
  }
  return false
}

function elt(type: Type, from: number, to: number, children?: readonly Element[]) {
  return new Element(type, from, to, children)
}

const enum Mark { None = 0, Open = 1, Close = 2 }

/// Delimiters are used during inline parsing to store the positions
/// of things that _might_ be delimiters, if another matching
/// delimiter is found. They are identified by objects with these
/// properties.
export interface DelimiterType {
  /// If this is given, the delimiter should be matched automatically
  /// when a piece of inline content is finished. Such delimiters will
  /// be matched with delimiters of the same type according to their
  /// [open and close](#InlineContext.addDelimiter) properties. When a
  /// match is found, the content between the delimiters is wrapped in
  /// a node whose name is given by the value of this property.
  ///
  /// When this isn't given, you need to match the delimiter eagerly
  /// using the [`findOpeningDelimiter`](#InlineContext.findOpeningDelimiter)
  /// and [`takeContent`](#InlineContext.takeContent) methods.
  resolve?: string
  /// If the delimiter itself should, when matched, create a syntax
  /// node, set this to the name of the syntax node.
  mark?: string
}

const EmphasisUnderscore: DelimiterType = {resolve: "Emphasis", mark: "EmphasisMark"}
const EmphasisAsterisk: DelimiterType = {resolve: "Emphasis", mark: "EmphasisMark"}
const LinkStart: DelimiterType = {}, ImageStart: DelimiterType = {}

function isLinkStart(type: DelimiterType) { return type == LinkStart || type == ImageStart }


// Delimiters don't change once made, so the token chunks of a long
// paragraph can share them with later parses.
class InlineDelimiter {
  constructor(readonly type: DelimiterType,
              readonly from: number,
              readonly to: number,
              readonly side: Mark,
              readonly size = to - from) {}

  shifted(by: number) { return new InlineDelimiter(this.type, this.from + by, this.to + by, this.side, this.size) }
}

// An inline part: an element, a delimiter, or an empty slot.
type Part = Element | InlineDelimiter | null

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
  private nextSame: number[] = []
  // For each run length, the index of the last run of that length.
  private lastOfSize: number[] = []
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
    let index = this.starts.length, prev = this.lastOfSize[pos - start]
    if (prev != null) this.nextSame[prev] = index
    this.starts.push(start)
    this.nextSame.push(-1)
    this.lastOfSize[pos - start] = index
    this.scanned = pos
    return true
  }

  // The start of the next run as long as the run at `start`, or -1.
  closeOf(start: number) {
    let {starts} = this
    // The parser asks from left to right; asking about a run before the
    // indexed ones starts over.
    if (start < (starts.length ? starts[0] : this.scanned)) {
      this.starts = starts = []
      this.nextSame = []
      this.lastOfSize = []
      this.cursor = 0
      this.scanned = start
    }
    while (this.scanned <= start && this.indexRun()) {}
    let i = this.cursor
    if (i >= starts.length || starts[i] > start) i = 0
    while (starts[i] < start) i++
    this.cursor = i
    while (this.nextSame[i] < 0 && this.indexRun()) {}
    let next = this.nextSame[i]
    return next < 0 ? -1 : starts[next]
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
    if (next != 96 /* '`' */ || start && cx.char(start - 1) == 96) return -1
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
    if (!part.side || cx.skipSpace(part.to) == start && !/[(\[]/.test(cx.slice(start + 1, start + 2))) {
      cx.parts[i] = null
      return -1
    }
    // Finish the content and replace the entire range in
    // this.parts with the link/image node.
    let content = cx.takeContent(i)
    let link = cx.parts[i] = finishLink(cx, content, part.type == LinkStart ? Type.Link : Type.Image, part.from, start + 1)
    // Set any open-link markers before this link to invalid.
    if (part.type == LinkStart) cx.invalidateOuterLinkStarts()
    return link.to
  }
}

function finishLink(cx: InlineContext, content: Element[], type: Type, start: number, startPos: number) {
  let text = cx.rawText, next = cx.char(startPos), endPos = startPos
  content.unshift(elt(Type.LinkMark, start, start + (type == Type.Image ? 2 : 1)))
  content.push(elt(Type.LinkMark, startPos - 1, startPos))
  if (next == 40 /* '(' */) {
    let pos = cx.skipSpace(startPos + 1)
    let dest = parseURL(text, pos - cx.rawOffset, cx.rawOffset, cx), title
    if (dest) {
      pos = cx.skipSpace(dest.to)
      // The destination and title must be separated by whitespace
      if (pos != dest.to) {
        title = parseLinkTitle(text, pos - cx.rawOffset, cx.rawOffset, cx)
        if (title) pos = cx.skipSpace(title.to)
      }
    }
    if (cx.char(pos) == 41 /* ')' */) {
      content.push(elt(Type.LinkMark, startPos, startPos + 1))
      endPos = pos + 1
      if (dest) content.push(dest)
      if (title) content.push(title)
      content.push(elt(Type.LinkMark, pos, endPos))
    }
  } else if (next == 91 /* '[' */) {
    let label = parseLinkLabel(text, startPos - cx.rawOffset, cx.rawOffset, false, cx)
    if (label) {
      content.push(label)
      endPos = label.to
    }
  }
  return elt(type, start, endPos, content)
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
    return pos > start ? elt(Type.URL, start + offset, pos + offset) : pos == text.length ? null : false
  }
}

// Where a link destination starting at `start` ends: at the first
// whitespace, or at a `)` that closes no `(` opened after `start`.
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
  return pos
}

function parseLinkTitle(text: string, start: number, offset: number, cx?: InlineContext): null | false | Element {
  let next = text.charCodeAt(start)
  if (cx) cx.markRead(start + offset, start + offset + 1)
  if (next != 39 && next != 34 && next != 40 /* '"\'(' */) return false
  let end = next == 40 ? 41 : next
  let close = cx ? cx.unescapedAfter(end, start + 1) : unescapedAfter(text, end, start + 1)
  return close < 0 ? null : elt(Type.LinkTitle, start + offset, close + 1 + offset)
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
  parts: Part[] = []
  // Indices into `parts` of the link and image starts added so far,
  // innermost last. An entry is stale once its slot in `parts` no
  // longer holds the delimiter (nulled or cut off by `takeContent`).
  private linkStarts: number[] = []
  // Link starts below this index in `linkStarts` are already marked
  // invalid, so finishing a link only marks the ones above it.
  private linkStartsInvalidBelow = 0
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
  // For each type matched at the end, how many of the finished chunks
  // leave an opener of it open.
  private openBelow = new Map<DelimiterType, number>()
  /// @internal
  /// Whether a chunk whose parts nothing later can reach may become one
  /// tree element (see `endChunk`).
  collapse = true
  /// @internal
  /// Set once the parts hold a chunk that became one tree element.
  /// Joining chunks keeps that element.
  holdsCollapsed = false
  // Whether the chunk being tokenized took in such a chunk by joining.
  private joinedCollapsed = false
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
  /// the end that chunks becoming tree elements hide, or may hide: in
  /// such a chunk, or below its own chunk while none do.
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
  /// as `urlEnd` finds it. Each group in parentheses is scanned once
  /// and jumped over by later scans.
  urlEnd(start: number) {
    let text = this.src, stops = this.parenStops || (this.parenStops = new Map)
    let open: number[] = [], pos = start, escaped = false
    for (; pos < text.length; pos++) {
      let ch = text.charCodeAt(pos)
      if (space(ch)) break
      if (escaped) {
        escaped = false
      } else if (ch == 40 /* '(' */) {
        let stop = stops.get(pos)
        if (stop == null) open.push(pos)
        else if (text.charCodeAt(stop) == 41 /* ')' */) pos = stop
        else { pos = stop; break }
      } else if (ch == 41 /* ')' */) {
        if (!open.length) break
        stops.set(open.pop()!, pos)
      } else if (ch == 92 /* '\\' */) {
        escaped = true
      }
    }
    for (let o of open) stops.set(o, pos)
    this.markRead(start + this.rawOffset, pos + this.rawOffset + 1)
    return pos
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
  /// `start` must begin a run of `size` backticks.
  closingBacktickRun(start: number, size: number) {
    let runs = this.backtickRuns || (this.backtickRuns = new BacktickRuns(this.src, start))
    let close = runs.closeOf(start)
    this.markRead(start + this.rawOffset, close < 0 ? this.textEnd + 1 : close + size + this.rawOffset + 1)
    return close
  }

  /// @internal
  append(elt: Element | InlineDelimiter) {
    if (elt instanceof InlineDelimiter) {
      if (isLinkStart(elt.type)) this.linkStarts.push(this.parts.length)
      // An emphasis closer that is only partly used leaves a delimiter
      // behind the node it closes. The empty slot before it takes that
      // node, so nothing after it has to shift.
      else if (isEmphasis(elt) && (elt.side & Mark.Close)) this.parts.push(null)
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

  /// Resolve markers between this.parts.length and from, wrapping matched markers in the
  /// appropriate node and updating the content of this.parts. @internal
  resolveMarkers(from: number) {
    this.matchDelimiters(from, from, new Map)
    return this.elementsFrom(from)
  }

  // Match the closers from index `closersFrom` on with openers at or
  // above `floor`, wrapping each pair in its node. Returns the types of
  // the closers that found no opener. Whether an opener
  // matches a closer depends only on the closer's type, whether it can
  // also open, and its size modulo three. When no opener matches, later
  // closers with the same key need not look below where that search
  // ended, since openers are only ever removed: `bottoms` keeps those
  // floors, and carries them across calls over the same parts.
  private matchDelimiters(closersFrom: number, floor: number, bottoms: Map<DelimiterType, number[]>) {
    let failed: DelimiterType[] = []
    // Scan forward, looking for closing tokens
    for (let i = closersFrom; i < this.parts.length; i++) {
      let close = this.parts[i]
      if (!(close instanceof InlineDelimiter && close.type.resolve && (close.side & Mark.Close))) continue

      let emp = isEmphasis(close)
      let closeSize = close.to - close.from
      let typeBottoms = bottoms.get(close.type)
      if (!typeBottoms) bottoms.set(close.type, typeBottoms = [floor, floor, floor, floor, floor, floor])
      let key = (close.side & Mark.Open ? 3 : 0) + close.size % 3
      let open: InlineDelimiter | undefined, j = i - 1
      // Continue scanning for a matching opening token
      for (; j >= typeBottoms[key]; j--) {
        let part = this.parts[j]
        if (part instanceof InlineDelimiter && (part.side & Mark.Open) && part.type == close.type &&
            // Ignore emphasis delimiters where the character count doesn't match
            !(emp && ((close.side & Mark.Open) || (part.side & Mark.Close)) &&
              (part.size + close.size) % 3 == 0 && (part.size % 3 || close.size % 3))) {
          open = part
          break
        }
      }
      if (!open) {
        typeBottoms[key] = i
        if (!failed.includes(close.type)) failed.push(close.type)
        continue
      }
      let type = close.type.resolve, content = []
      let start = open.from, end = close.to
      // Emphasis marker effect depends on the character count. Size consumed is minimum of the two
      // markers.
      if (emp) {
        let size = Math.min(2, open.to - open.from, closeSize)
        start = open.to - size
        end = close.from + size
        type = size == 1 ? "Emphasis" : "StrongEmphasis"
      }
      // Move the covered region into content, optionally adding marker nodes
      if (open.type.mark) content.push(this.elt(open.type.mark, start, open.to))
      for (let k = j + 1; k < i; k++) {
        if (this.parts[k] instanceof Element) content.push(this.parts[k] as Element)
        this.parts[k] = null
      }
      if (close.type.mark) content.push(this.elt(close.type.mark, close.from, end))
      let element = this.elt(type, start, end, content)
      // If there are leftover emphasis marker characters, shrink the close/open markers. Otherwise, clear them.
      this.parts[j] = emp && open.from != start ? new InlineDelimiter(open.type, open.from, start, open.side, open.size) : null
      let keep = this.parts[i] = emp && close.to != end ? new InlineDelimiter(close.type, end, close.to, close.side, close.size) : null
      // A kept closer has an empty slot before it: the one `append`
      // reserved, or one cleared above, since the opener sits below it.
      // The closer stays at `i`, so look at it again for another opener.
      if (keep) this.parts[i-- - 1] = element
      else this.parts[i] = element
    }
    return failed
  }

  // The elements in `parts` from index `from` on.
  private elementsFrom(from: number) {
    let result = []
    for (let i = from; i < this.parts.length; i++) {
      let part = this.parts[i]
      if (part instanceof Element) result.push(part)
    }
    return result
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
      if (part instanceof ChunkElement && part.hides.includes(type)) {
        this.looksUpMatched = true
        return null
      }
      if (part instanceof InlineDelimiter && part.type == type && (part.side & Mark.Open)) {
        // Found below the chunk without chunks becoming tree elements,
        // the opener may be one they would hide.
        if (type.resolve && i < this.chunkPart && !this.collapse) this.looksUpMatched = true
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

  // Put the elements of each chunk from index `from` on that became
  // one tree element back in its place, so that content taken from
  // there holds the elements a parse in one piece gives. The parts
  // after `from` are about to be cut, so moving them is safe.
  private expandChunks(from: number) {
    for (let i = from; i < this.parts.length; i++) {
      let part = this.parts[i]
      if (!(part instanceof ChunkElement)) continue
      let elements = part.elements()
      this.parts.splice(i, 1, ...elements)
      i += elements.length - 1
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
    this.invalidatesLinkStarts = this.joinedCollapsed = false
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
    this.countOpenBelow(chunk, -1)
    this.chunkStart = chunk.from
    this.chunkPart = chunk.part
    this.markRead(chunk.readFrom, chunk.readTo)
    for (let read of chunk.reads) addRead(this.reads, read)
    if (chunk.invalidatesLinkStarts) this.invalidatesLinkStarts = true
    if (chunk.collapsed) this.joinedCollapsed = true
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
  /// its end and it can become one tree element. Past twice that, it
  /// ends anyway.
  longEnough(pos: number) {
    let length = pos - this.chunkStart
    if (length < ChunkSize) return false
    return length >= 2 * ChunkSize || this.openInChunk == 0 && this.topLinkStart() < this.chunkPart
  }

  /// @internal
  /// End the chunk at `pos`. Its emphasis is matched on its own, and
  /// when every closer finds an opener there and no delimiter a later
  /// part could use is left, its parts become one tree element.
  /// Matching all the paragraph's parts then gives the same inside it,
  /// since no closer in it reaches out and nothing outside can reach
  /// in. Otherwise its tokens stay as they are, to be matched with the
  /// rest.
  endChunk(pos: number): ParsedChunk {
    let start = this.chunkStart, part = this.chunkPart
    let collapsing = this.collapsing(), unmatched = collapsing ? this.collapseParts(part, start, pos) : null
    for (let type of unmatched || []) this.read(Below.LeftOpen, type, -1)
    let chunk = {from: start, to: pos, part, readFrom: this.readFrom, readTo: this.readTo,
                 reads: readsBelow(this.reads, part), invalidatesLinkStarts: this.invalidatesLinkStarts, tokens: this.parts.slice(part), base: start,
                 collapsed: !!unmatched || this.joinedCollapsed, keptForLookups: !collapsing,
                 openTypes: this.openTypesFrom(part), old: null}
    this.countOpenBelow(chunk, 1)
    return chunk
  }

  // Whether chunks may become one tree element: not once an inline
  // parser looked up an opener matched at the end.
  private collapsing() { return this.collapse && !this.looksUpMatched }

  // Whether the parts from index `from` on hold one that a later part
  // may reach (see `mayBeReached`). With `unmatchedOnly`, count only
  // those that matching at the end leaves as they are.
  private holdsReachable(from: number, unmatchedOnly: boolean) {
    for (let i = from; i < this.parts.length; i++) {
      let part = this.parts[i]
      if (part instanceof InlineDelimiter && mayBeReached(part) && !(unmatchedOnly && part.type.resolve)) return true
    }
    return false
  }

  // Make the parts from index `part` on, which span `start` to `end`,
  // one tree element, when nothing later can reach them: after matching
  // they hold no part a later one may reach, and a closer that found no
  // opener there finds none open in the chunks before either. Returns
  // the types of those closers, or null when it didn't.
  private collapseParts(part: number, start: number, end: number): readonly DelimiterType[] | null {
    // Checking the parts matching won't change first spares matching.
    if (part == this.parts.length || this.holdsReachable(part, true)) return null
    let tokens = this.parts.slice(part), hides = hiddenOpeners(tokens)
    // A chunk joined to this one may have become one tree element
    // already. Its elements are needed to build one from both, and it
    // stays as it was if this one doesn't become one.
    this.expandChunks(part)
    let unmatched = this.matchDelimiters(part, part, new Map)
    if (this.holdsReachable(part, false) || unmatched.some(type => this.openBelow.get(type))) {
      this.parts.length = part
      for (let token of tokens) this.parts.push(token)
      return null
    }
    let elements = this.elementsFrom(part)
    let tree = new Buffer(this.parser.nodeSet).writeElements(elements, -start).finish(Type.None, end - start)
    this.parts.length = part
    this.parts.push(new ChunkElement(tree, start, holdsTree(elements) ? elements : null, start, hides))
    while (this.scopeOpeners.length && this.scopeOpeners[this.scopeOpeners.length - 1] >= part) this.scopeOpeners.pop()
    this.firstScopeOpener = Math.min(this.firstScopeOpener, this.scopeOpeners.length)
    this.holdsCollapsed = true
    return unmatched
  }

  // The types of the openers matched at the end in the parts from index
  // `from` on.
  private openTypesFrom(from: number) {
    let types: DelimiterType[] = []
    for (let i = from; i < this.parts.length; i++) {
      let part = this.parts[i]
      if (part instanceof InlineDelimiter && part.type.resolve && (part.side & Mark.Open) && !types.includes(part.type))
        types.push(part.type)
    }
    return types
  }

  // Count the openers a finished chunk leaves open for the chunks after
  // it, or stop counting them when it is joined again.
  private countOpenBelow(chunk: ParsedChunk, by: 1 | -1) {
    for (let type of chunk.openTypes) this.openBelow.set(type, (this.openBelow.get(type) || 0) + by)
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
    switch (read.what) {
      case Below.Opener: return this.openerTypes.has(read.type!) ? 0 : -1
      case Below.LinkStart: return top
      case Below.LeftOpen: return this.openBelow.get(read.type!) ? 0 : -1
    }
  }

  /// @internal
  /// Take the old token chunk `usable` as the chunk starting here, when
  /// what it required of the link starts below still holds: add its
  /// tokens, moved to their new place, after doing to the link starts
  /// below what it did. Tokenizing its text would give the same parts,
  /// since its parse read only text an edit left alone. Returns the
  /// chunk, or null.
  take(usable: UsableChunk): ParsedChunk | null {
    let {chunk, from} = usable, top = this.topLinkStart()
    // Only this parser stores token chunks, so their reads name its types.
    let reads: PartRead[] = []
    for (let read of chunk.reads as readonly BelowRead[]) {
      let at = this.answer(read, top)
      if ((at > -1) != read.found) return null
      reads.push({what: read.what, type: read.type, found: read.found, at})
    }
    if (chunk.collapsed && !this.collapse) return null
    if (chunk.collapsed) this.holdsCollapsed = true
    if (chunk.invalidatesLinkStarts) this.invalidateOuterLinkStarts()
    // Only this parser stores token chunks, so their tokens are parts.
    let by = from - chunk.base, part = this.parts.length, to = from + chunk.length, tokens = chunk.tokens as readonly Part[]
    for (let token of tokens) {
      if (token instanceof InlineDelimiter) {
        if (isLinkStart(token.type)) this.linkStarts.push(this.parts.length)
        this.noteOpener(token)
      }
      this.parts.push(token && by ? token.shifted(by) : token)
    }
    let taken: ParsedChunk = {
      from, to, part, readFrom: from - chunk.back, readTo: from + chunk.ahead, reads,
      invalidatesLinkStarts: chunk.invalidatesLinkStarts, tokens, base: chunk.base,
      collapsed: chunk.collapsed, keptForLookups: chunk.keptForLookups, openTypes: [], old: usable
    }
    // A chunk that kept its tokens only for a lookup that is gone may
    // become one tree element now, and its group a new tree.
    if (chunk.keptForLookups && this.collapsing()) {
      let unmatched = this.collapseParts(part, from, to)
      if (unmatched) reads = reads.concat(unmatched.map(type => ({what: Below.LeftOpen, type, found: false, at: -1})))
      taken = {...taken, tokens: this.parts.slice(part), base: from, collapsed: !!unmatched, reads,
               keptForLookups: false, old: null}
    }
    taken = {...taken, openTypes: this.openTypesFrom(part)}
    this.countOpenBelow(taken, 1)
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

// A paragraph's inline content is split into chunks of at least this
// many characters once it holds four of them. Smaller chunks reparse
// less around an edit and cost more nodes.
// A chunk that ends within `MinChunk` of an old chunk start runs on to it.
const ChunkSize = 2048, ChunkedFrom = 4 * ChunkSize, MinChunk = ChunkSize / 4

// What a parse can ask about the parts below the chunk it tokenizes,
// besides using one of them: whether an opener of a type is open,
// whether a link start is, and whether a finished chunk leaves an
// opener of a type matched at the end open.
const enum Below { Opener, LinkStart, LeftOpen }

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

// Whether a later part may reach `delim`: an opener a closer or a
// lookup may take, or a link start, even one a nested link made
// invalid, since a later `]` still takes it. A closer can't take a
// later opener.
function mayBeReached(delim: InlineDelimiter) {
  return isLinkStart(delim.type) || (delim.side & Mark.Open) > 0
}

function isEmphasis(delim: InlineDelimiter) {
  return delim.type == EmphasisUnderscore || delim.type == EmphasisAsterisk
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
    scan: for (;;) {
      // A node holds when the fragment kept everything its parse read.
      // A block from a tree without that record never holds. Don't
      // reuse anonymous nodes bigger than ¼ of the block before them,
      // to avoid creating lopsided trees. The limit grows as nodes are
      // taken, so a long run is taken in a few large groups.
      let pos = cx.rangeMap.toRelative(cur.from - off), tree = cur.tree
      let nodeRead = (isBlockOrGroup(cur.type) ? cur.to + (tree && readsAhead(tree) || Infinity) : cur.to) - off
      let rest = !!tree && continuesParagraph(tree)
      if (nodeRead > keptTo || rest && cx.block.children.length == firstI ||
          cur.type.isAnonymous && tree && (cur.to - cur.from > (pos - cx.block.from) >> 2 || lastBlockType(tree) < 0)) {
        if (cur.type.isAnonymous && cur.firstChild()) continue
        break
      }
      read = Math.max(read, nodeRead)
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
      // start at such a node either. An indented code block's end is
      // never a place to stop: its parse takes in the blank lines after
      // it and hands their container marks to the line that ends it, so
      // a parse resuming there would put those marks in the innermost
      // open block. A stop must lie past the line, so a fragment whose
      // offset is wrong can't move the parse backwards.
      if (isBlockOrGroup(cur.type)) {
        let blockEnd = cur.to - off
        let atLineEnd = blockEnd > start && (blockEnd >= cx.to ||
          this.input.read(blockEnd, blockEnd + 1) == "\n" && !cx.rangeMap.isInnerEnd(blockEnd))
        let last = cur.type.isAnonymous ? lastBlockType(tree!) : cur.type.id
        let endsItem = last == Type.ListItem || last == Type.LinkReference
        if (!rest) {
          end = itemEnd
          blockI = itemI
          endRead = itemRead
        }
        if (atLineEnd && last != Type.CodeBlock) {
          itemEnd = blockEnd
          itemI = cx.block.children.length
          itemRead = read
          if (!endsItem) { end = itemEnd; blockI = itemI; endRead = itemRead }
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
