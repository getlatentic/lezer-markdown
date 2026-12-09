import {Tree, NodeProp, TreeFragment} from "@lezer/common"

// A long paragraph at the top level keeps what a later parse needs to
// rebuild it from the parts an edit left alone: the inline tokens of
// each stretch of it, what matching their delimiters did, and the
// state that decided which lines continue it. It also records the parser that
// built it, since another configuration tokenizes and continues lines
// differently, and only that parser reuses it.

/// What tokenizing one stretch of a long paragraph produced, and what it
/// depended on besides its text. Tokens are the inline parse's parts
/// before emphasis is matched: elements, delimiters, and empty slots.
export interface TokenChunk {
  /// The chunk's start, relative to the paragraph.
  readonly from: number
  readonly length: number
  /// How many characters before and after the chunk's start its parse
  /// read. Reading where the paragraph starts or ends counts as one
  /// character past it.
  readonly back: number
  readonly ahead: number
  /// What the parse asked about the parts below the chunk, and whether
  /// a part answered. Taking the chunk requires the same answers.
  readonly reads: readonly {readonly what: number, readonly type: object | null, readonly found: boolean}[]
  /// Whether the parse marked the link starts below it invalid, as a
  /// link does to the link starts before it.
  readonly invalidatesLinkStarts: boolean
  /// The tokens, at the positions they had when the chunk started at
  /// `base`. A chunk that nothing later in tokenizing could reach holds
  /// them as one sealed part, and is `sealed`. `holdsSealed` is set
  /// when the tokens hold such a part, the chunk's own or one of a
  /// chunk joined to it.
  readonly tokens: readonly unknown[]
  readonly base: number
  readonly sealed: boolean
  readonly holdsSealed: boolean
  /// Whether the chunk was built while chunks could not be sealed,
  /// because an inline parser had looked up an opener matched at the
  /// end.
  readonly keptForLookups: boolean
  /// For a sealed chunk, what matching its delimiters read below it and
  /// did (a `MatchMemo`).
  readonly match: unknown
}

/// The token chunks of a long paragraph, on the paragraph's node.
export const tokenChunks = new NodeProp<readonly TokenChunk[]>({perNode: true})

// Once a paragraph's leaf parsers stop changing state, whether a line
// continues it depends only on that line, the line after it, and that
// state, which this key names. Before then, a line the parse kept in
// the paragraph was decided the same way: the built-in parsers that
// still change state can only end the paragraph early.
export const settledLines = new NodeProp<string>({perNode: true})

/// Set on a long paragraph in which an inline parser looked up an
/// opener of a type matched at the end, so that its chunks kept their
/// tokens.
export const looksUpMatchedProp = new NodeProp<boolean>({perNode: true})

/// A token chunk of the old paragraph that still holds, at its place in
/// the new document.
export interface UsableChunk {
  readonly from: number
  readonly chunk: TokenChunk
}

/// The parser that built a long top-level paragraph.
export const parsedBy = new NodeProp<object>({perNode: true})

/// The old version of a top-level paragraph, found through the
/// fragments of the tree it was parsed into.
export class OldParagraph {
  private constructor(
    private readonly fragments: readonly TreeFragment[],
    // The fragment the paragraph was found through.
    private readonly source: TreeFragment,
    /// The paragraph's start and end in the old document.
    readonly from: number,
    readonly to: number,
    private readonly tree: Tree,
    /// The key of the settled line state the old parse recorded, if
    /// any.
    readonly settled: string | undefined
  ) {}

  /// Find the old version of a paragraph that overlaps `from` to `to`
  /// in the new document.
  static find(fragments: readonly TreeFragment[], from: number, to: number,
              parser: object, paragraph: number, document: number): OldParagraph | null {
    let source = fragments.find(f => f.from < to && f.to > from)
    if (!source) return null
    let node = source.tree.resolveInner(Math.max(source.from, from) + source.offset, 1)
    while (node.type.id != paragraph) {
      if (!node.parent) return null
      node = node.parent
    }
    if (!node.tree || !node.parent || node.parent.type.id != document || node.tree.prop(parsedBy) != parser) return null
    // `| 0` keeps the positions small integers. Read from a positions
    // array that holds doubles they arrive boxed, and every reused
    // chunk's position derives from them; a boxed number stored once in
    // an InlineContext field makes V8 box that field in every later
    // parse, which slows each inline parser's reads.
    return new OldParagraph(fragments, source, node.from | 0, node.to | 0, node.tree, node.tree.prop(settledLines))
  }

  /// A fragment of the old tree that kept the new document's text from
  /// `from` to `to` (both in new positions).
  keeping(from: number, to: number) {
    return this.fragments.find(f => f.tree == this.source.tree && f.from <= from && to <= f.to)
  }

  /// The old token chunks that still hold for the paragraph's new text,
  /// which runs from `from` to `to`: those whose reads lie in text a
  /// fragment kept, at the same distance from the paragraph's ends when
  /// they read up to them. Null when the old paragraph wasn't parsed
  /// in chunks.
  chunks(from: number, to: number): ReusableChunks | null {
    let chunks = this.tree.prop(tokenChunks), usable: UsableChunk[] = []
    if (!chunks) return null
    for (let chunk of chunks) {
      let moved = this.moved(chunk, this.from + chunk.from, from, to)
      if (moved != null) usable.push({from: moved, chunk})
    }
    return new ReusableChunks(usable, !!this.tree.prop(looksUpMatchedProp))
  }

  // The new start of a chunk that starts at `start` in the old document,
  // or null when its reads don't lie in kept text of the new paragraph.
  private moved(chunk: TokenChunk, start: number, from: number, to: number) {
    // Reads past either end of the paragraph stand for a decision that
    // depended on where it starts or ends.
    let readFrom = start - chunk.back, readTo = start + chunk.ahead
    let frag = this.fragments.find(f => f.tree == this.source.tree &&
      f.from + f.offset <= Math.max(readFrom, this.from) && Math.min(readTo, this.to) <= f.to + f.offset)
    if (!frag) return null
    // The reads, mapped to the new document, must also lie in the new
    // paragraph, which an edit outside them may have shortened.
    let startOk = readFrom >= this.from ? readFrom - frag.offset >= from : this.from - frag.offset == from
    let endOk = readTo <= this.to ? readTo - frag.offset <= to : this.to - frag.offset == to
    return startOk && endOk ? start - frag.offset : null
  }
}

/// The old token chunks a new parse of a paragraph can take, by new
/// start. The parse asks for positions in increasing order, until it
/// rewinds.
export class ReusableChunks {
  private next = 0

  constructor(
    private readonly chunks: readonly UsableChunk[],
    /// Whether an inline parser in the old paragraph looked up an opener
    /// of a type matched at the end.
    readonly looksUpMatched: boolean
  ) {}

  /// Start asking from the paragraph's start again.
  rewind() { this.next = 0 }

  /// The usable old chunk starting at `pos`, if any.
  at(pos: number): UsableChunk | null {
    let {chunks} = this
    while (this.next < chunks.length && chunks[this.next].from < pos) this.next++
    return this.next < chunks.length && chunks[this.next].from == pos ? chunks[this.next] : null
  }

  /// Whether a usable old chunk starts after `pos` and before `to`.
  /// Call it after `at(pos)`.
  startsBefore(pos: number, to: number) {
    let {chunks} = this, i = this.next
    if (i < chunks.length && chunks[i].from == pos) i++
    return i < chunks.length && chunks[i].from < to
  }
}
