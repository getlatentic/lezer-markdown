import {Tree, NodeSet} from "@lezer/common"

// The pieces inline parsing builds: elements, which become syntax
// nodes, and delimiters, which may become nodes once matched.

const none: readonly any[] = []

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
export class ShiftedElement extends Element {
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


// Whether any of the elements, or their children, is a prebuilt tree.
export function holdsTree(elements: readonly Element[]): boolean {
  for (let e of elements) {
    if (e instanceof TreeElement || holdsTree(e instanceof ShiftedElement ? [e.inner] : e.children)) return true
  }
  return false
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


// Whether a later part may reach `delim`: an opener a closer or a
// lookup may take, or a link start, even one a nested link made
// invalid, since a later `]` still takes it. A closer can't take a
// later opener.
export function mayBeReached(delim: InlineDelimiter) {
  return isLinkStart(delim.type) || (delim.side & Mark.Open) > 0
}

export function isEmphasis(delim: InlineDelimiter) {
  return delim.type == EmphasisUnderscore || delim.type == EmphasisAsterisk
}
