import {IterMode, NodeProp, NodeSet, NodeType, SyntaxNode, Tree, TreeBuffer} from "@lezer/common"

// How a block parse assembles its nodes: composite blocks, the
// balanced groups of their children, and the gaps of a parse over
// several ranges.

export class CompositeBlock {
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
export function readsAhead(node: Tree | TreeBuffer) {
  return node instanceof Tree ? node.prop(NodeProp.lookAhead) || 0 : 0
}

// Marks a block holding the rest of a paragraph a link reference
// definition was taken from. Its start depends on the definition
// before it, which is outside what its parse read.
export const restOfParagraph = new NodeProp<boolean>({perNode: true})

// Whether a block, or the first block in a group, continues a paragraph.
export function continuesParagraph(tree: Tree) {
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

export function injectGaps(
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
