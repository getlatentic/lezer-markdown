import {Input, NodeProp, NodeType, PartialParse, Tree, TreeFragment} from "@lezer/common"
import {leafRestarts} from "./blocks"
import {isHorizontalRule, setextUnderline} from "./blockstarts"
import {CompositeBlock, injectGaps, restOfParagraph} from "./blocktree"
import {ChunkedFrom} from "./chunks"
import {Buffer, type Element, TreeElement, elt, injectMarks, none} from "./elements"
import {FragmentCursor} from "./fragments"
import {type HeldDefinitions, LeafBlock, LinkReferenceParser, holdDefinition, paragraphText, settledKey} from "./leafblocks"
import {Line, skipSpace} from "./line"
import {Type} from "./nodetypes"
import {OldParagraph, looksUpMatchedProp, parsedBy, settledLines, tokenChunks} from "./paragraphreuse"
import type {MarkdownParser} from "./parser"
import {RangeMap} from "./ranges"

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
  parentType(depth = this.depth - 1): NodeType {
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
    let held = holdDefinition(leaf, elt, start)
    let rest = this.leafAt(leaf.start + start, leaf.content.slice(start), true, leaf)
    rest.marks = restMarks
    rest.held = held
    return rest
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
