import {Tree, TreeBuffer, NodeSet} from "@lezer/common"

// The pieces inline parsing builds: elements, which become syntax
// nodes, and delimiters, which may become nodes once matched.

export const none: readonly any[] = []

export class Buffer {
  content: number[] = []
  nodes: Tree[] = []
  constructor(readonly nodeSet: NodeSet) {}

  write(type: number, from: number, to: number, children = 0) {
    this.content.push(type, from, to, 4 + children * 4)
    return this
  }

  writeElements(elts: readonly Element[], offset = 0) {
    for (let e of elts) e.writeTo(this, offset)
    return this
  }

  finish(type: number, length: number) {
    return Tree.build({
      buffer: this.nodes.length && this.content.length > DeepReuse * 4 ? expandDeepReuse(this.content, this.nodes, this.nodeSet) : this.content,
      nodeSet: this.nodeSet,
      reused: this.nodes,
      topID: type,
      length
    })
  }
}

// `Tree.build` takes the content of a node nested more than 2500 deep
// as only its leaves, and reads a reused tree there as a leaf whose
// type is its index in `reused`. Reused trees at least this deep, which
// it reads that way, are written out as their nodes instead.
const DeepReuse = 2502

// `content`, with each reused tree nested `DeepReuse` or more deep
// written out as its nodes. `content` itself when there is none.
function expandDeepReuse(content: readonly number[], nodes: readonly Tree[], nodeSet: NodeSet): number[] {
  let deep = deepReuse(content)
  if (!deep.size) return content as number[]
  // For each record written out, its index and how many entries that
  // added in all up to it, so that a node's size grows by what was
  // written out inside it.
  let out: number[] = [], at: number[] = [], added: number[] = []
  for (let i = 0; i < content.length; i += 4) {
    let size = content[i + 3]
    if (size < 0 && deep.has(i)) {
      let start = out.length
      writeTree(out, nodes[content[i]], content[i + 1], nodeSet)
      at.push(i)
      added.push((added.length ? added[added.length - 1] : 0) + out.length - start - 4)
      continue
    }
    if (size > 4 && at.length) size += addedBefore(at, added, i) - addedBefore(at, added, i + 4 - size)
    out.push(content[i], content[i + 1], content[i + 2], size)
  }
  return out
}

// What the records written out before index `i` added.
function addedBefore(at: readonly number[], added: readonly number[], i: number) {
  let lo = 0, hi = at.length
  while (lo < hi) {
    let mid = (lo + hi) >> 1
    if (at[mid] < i) lo = mid + 1
    else hi = mid
  }
  return lo ? added[lo - 1] : 0
}

// The indices of the reused-tree entries in `content` that have at
// least `DeepReuse` ancestors. Reads it backwards, as `Tree.build` does,
// keeping the start of each enclosing node.
function deepReuse(content: readonly number[]) {
  let found = new Set<number>(), starts: number[] = []
  for (let i = content.length - 4; i >= 0; i -= 4) {
    while (starts.length && starts[starts.length - 1] > i) starts.pop()
    let size = content[i + 3]
    if (size < 0 && starts.length >= DeepReuse) found.add(i)
    if (size > 4) starts.push(i + 4 - size)
  }
  return found
}

// Write `tree`'s nodes, at `pos`, each after its children. An anonymous
// node is left out and its children take its place, as they would in
// the reused tree. A tree of another node set is left out whole, since
// its types mean nothing in `nodeSet`.
function writeTree(out: number[], tree: Tree, pos: number, nodeSet: NodeSet) {
  if (nodeSet.types[tree.type.id] != tree.type) return
  let start = out.length
  for (let i = 0; i < tree.children.length; i++) {
    let child = tree.children[i], at = pos + tree.positions[i]
    if (child instanceof Tree) writeTree(out, child, at, nodeSet)
    else if ((child as TreeBuffer).set == nodeSet) writeTreeBuffer(out, child as TreeBuffer, 0, (child as TreeBuffer).buffer.length, at)
  }
  if (!tree.type.isAnonymous) out.push(tree.type.id, pos, pos + tree.length, out.length + 4 - start)
}

// Write the nodes of `buffer` from index `from` to `to`, each after its
// children.
function writeTreeBuffer(out: number[], buffer: TreeBuffer, from: number, to: number, pos: number) {
  let data = buffer.buffer
  for (let i = from; i < to; i = data[i + 3]) {
    let start = out.length
    writeTreeBuffer(out, buffer, i + 4, data[i + 3], pos)
    out.push(data[i], pos + data[i + 1], pos + data[i + 2], out.length + 4 - start)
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
export class TreeElement extends Element {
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


/// Elements written once to a flat buffer, from which any run of them
/// can be written again. Kept data uses this in place of element
/// objects, which cost several times as much memory.
export class PackedElements {
  private constructor(
    // The elements in `Buffer.content` form, at their place.
    private readonly content: Int32Array,
    // The prebuilt trees that content refers to.
    private readonly nodes: readonly Tree[],
    // Where each element's entries end in `content`.
    private readonly ends: Int32Array
  ) {}

  static of(elements: readonly Element[], nodeSet: NodeSet) {
    let buf = new Buffer(nodeSet), ends = new Int32Array(elements.length)
    elements.forEach((e, i) => {
      e.writeTo(buf, 0)
      ends[i] = buf.content.length
    })
    return new PackedElements(Int32Array.from(buf.content), buf.nodes, ends)
  }

  static empty = new PackedElements(new Int32Array(0), [], new Int32Array(0))

  /// Elements `from` up to `to` moved `by` characters, as one element,
  /// or null when there are none.
  run(from: number, to: number, by: number): Element | null {
    if (from == to) return null
    // An element's own node comes last in its entries, after its
    // children.
    let {content, ends} = this, start = from ? ends[from - 1] : 0, end = ends[to - 1], first = ends[from] - 4
    let type = to - from > 1 ? 0 : content[end - 1] < 0 ? this.nodes[content[end - 4]].type.id : content[end - 4]
    return new RunElement(this, start, end, to - from, by, type, content[first + 1] + by, content[end - 2] + by)
  }

  /// The prebuilt tree the entry ending at `end` refers to, if it
  /// refers to one.
  treeAt(end: number) { return this.content[end - 1] < 0 ? this.nodes[this.content[end - 4]] : null }

  /// @internal
  writeRange(buf: Buffer, start: number, end: number, offset: number) {
    let {content, nodes} = this
    for (let i = start; i < end; i += 4) {
      let size = content[i + 3]
      buf.content.push(size < 0 ? buf.nodes.push(nodes[content[i]]) - 1 : content[i],
                       content[i + 1] + offset, content[i + 2] + offset, size)
    }
  }
}

// A run of packed elements, moved `by` characters. Its type is that of
// its node when it holds one.
class RunElement extends Element {
  constructor(private readonly packed: PackedElements, private readonly start: number, private readonly end: number,
              private readonly count: number, private readonly by: number, type: number, from: number, to: number) {
    super(type, from, to)
  }

  writeTo(buf: Buffer, offset: number) { this.packed.writeRange(buf, this.start, this.end, offset + this.by) }

  // A run of one element is that element's node, whose children come
  // before it. A longer run is its elements under an anonymous node.
  toTree(nodeSet: NodeSet): Tree {
    let single = this.count == 1, built = single ? this.packed.treeAt(this.end) : null
    if (built) return built
    let buf = new Buffer(nodeSet)
    this.packed.writeRange(buf, this.start, single ? this.end - 4 : this.end, this.by - this.from)
    return buf.finish(this.type, this.to - this.from)
  }

  shifted(by: number): Element {
    return new RunElement(this.packed, this.start, this.end, this.count, this.by + by, this.type, this.from + by, this.to + by)
  }
}

/// `items` as one element built beforehand, or null when there are
/// none.
export function pack(items: readonly Element[], nodeSet: NodeSet): Element | null {
  if (!items.length) return null
  if (items.length == 1 && items[0] instanceof TreeElement) return items[0]
  let from = items[0].from, to = items[items.length - 1].to
  return new TreeElement(new Buffer(nodeSet).writeElements(items, -from).finish(0, to - from), from)
}

export function elt(type: number, from: number, to: number, children?: readonly Element[]) {
  return new Element(type, from, to, children)
}

export const enum Mark { None = 0, Open = 1, Close = 2 }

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

export const EmphasisUnderscore: DelimiterType = {resolve: "Emphasis", mark: "EmphasisMark"}
export const EmphasisAsterisk: DelimiterType = {resolve: "Emphasis", mark: "EmphasisMark"}
export const LinkStart: DelimiterType = {}, ImageStart: DelimiterType = {}

export function isLinkStart(type: DelimiterType) { return type == LinkStart || type == ImageStart }


// Delimiters don't change once made, so the token chunks of a long
// paragraph can share them with later parses.
export class InlineDelimiter {
  constructor(readonly type: DelimiterType,
              readonly from: number,
              readonly to: number,
              readonly side: Mark,
              readonly size = to - from) {}

  shifted(by: number) { return new InlineDelimiter(this.type, this.from + by, this.to + by, this.side, this.size) }
}

// An inline part: an element, a delimiter, or an empty slot.
export type Part = Element | InlineDelimiter | null


export function isEmphasisType(type: DelimiterType) {
  return type == EmphasisUnderscore || type == EmphasisAsterisk
}

export function isEmphasis(delim: InlineDelimiter) { return isEmphasisType(delim.type) }

export function injectMarks(elements: readonly Element[], marks: readonly Element[]): readonly Element[] {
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
