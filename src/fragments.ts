import {Input, IterMode, NodeProp, NodeType, Tree, TreeCursor, TreeFragment} from "@lezer/common"
import type {BlockContext} from "./blockcontext"
import {continuesParagraph, readsAhead} from "./blocktree"
import {Type} from "./nodetypes"
import type {RangeMap} from "./ranges"

// Reuse of the blocks of an earlier parse's tree.

export class FragmentCursor {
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
