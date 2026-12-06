import {Element, InlineDelimiter, DelimiterType, Mark, Part, elt, isEmphasis} from "./elements"

// Matching delimiters that have a `resolve` type, as CommonMark's
// "process emphasis" procedure does, over the parts of an inline
// section from left to right. The openers still open form a stack of
// frames, and each frame holds the elements after its opener up to the
// next one. A closer takes the innermost compatible opener: everything
// in the frames from that one up becomes the content of the new node,
// and the openers between are dropped.

/// An opener that is still open, with the elements after it.
export interface Frame {
  readonly opener: InlineDelimiter
  readonly items: Element[]
  /// The opener's place in the order delimiters were added. A closer
  /// that finds no opener stops later closers of its kind from looking
  /// at openers before it.
  readonly seq: number
}

// Whether `open` may take `close`: emphasis whose delimiters may both
// open and close can't pair runs whose lengths add up to a multiple of
// three, unless both are.
function compatible(open: InlineDelimiter, close: InlineDelimiter) {
  return open.type == close.type &&
    !(isEmphasis(close) && ((close.side & Mark.Open) || (open.side & Mark.Close)) &&
      (open.size + close.size) % 3 == 0 && (open.size % 3 || close.size % 3))
}

// Which of a type's six lower bounds a closer is under: whether it may
// also open, and its run length modulo three.
function bottomKey(close: InlineDelimiter) {
  return (close.side & Mark.Open ? 3 : 0) + close.size % 3
}

export class Matcher {
  private frames: Frame[] = []
  // The elements before every open frame.
  private out: Element[] = []
  // For each type, the `seq` below which closers of each key need not
  // look, since an earlier one of that key found no opener there and
  // openers are only ever removed.
  private bottoms = new Map<DelimiterType, number[]>()
  private seq = 0
  /// The types of the closers that found no opener.
  readonly failed: DelimiterType[] = []

  constructor(private readonly nodeType: (name: string) => number) {}

  /// Whether an opener is still open.
  get open() { return this.frames.length > 0 }

  /// Add the next part.
  add(part: Part) {
    if (part instanceof InlineDelimiter) {
      if (!part.type.resolve) return
      let seq = this.seq++
      if (part.side & Mark.Close) this.close(part, seq)
      else if (part.side & Mark.Open) this.frames.push({opener: part, items: [], seq})
    } else if (part) {
      this.items().push(part)
    }
  }

  /// The elements, after matching everything added. Openers still open
  /// stay text.
  finish(): Element[] {
    let out = this.out
    for (let frame of this.frames) for (let item of frame.items) out.push(item)
    return out
  }

  // The list the next element goes into.
  private items() {
    let {frames} = this
    return frames.length ? frames[frames.length - 1].items : this.out
  }

  private close(close: InlineDelimiter, seq: number) {
    let key = bottomKey(close)
    let bottoms = this.bottoms.get(close.type)
    if (!bottoms) this.bottoms.set(close.type, bottoms = [0, 0, 0, 0, 0, 0])
    for (let rest: InlineDelimiter | null = close; rest; ) {
      let j = this.frames.length - 1
      while (j >= 0 && this.frames[j].seq >= bottoms[key] && !compatible(this.frames[j].opener, rest)) j--
      if (j < 0 || this.frames[j].seq < bottoms[key]) {
        bottoms[key] = seq
        if (!this.failed.includes(rest.type)) this.failed.push(rest.type)
        if (rest.side & Mark.Open) this.frames.push({opener: rest, items: [], seq})
        return
      }
      rest = this.wrap(j, rest)
    }
  }

  // Close the frame at index `j` with `close`, making its content and
  // that of the frames above it one node. Returns what is left of the
  // closer, if any, which looks for another opener.
  private wrap(j: number, close: InlineDelimiter): InlineDelimiter | null {
    let frame = this.frames[j], open = frame.opener
    let type = close.type.resolve!, start = open.from, end = close.to
    // An emphasis node uses one or two characters of each run.
    if (isEmphasis(close)) {
      let size = Math.min(2, open.to - open.from, close.to - close.from)
      start = open.to - size
      end = close.from + size
      type = size == 1 ? "Emphasis" : "StrongEmphasis"
    }
    let content: Element[] = []
    if (open.type.mark) content.push(elt(this.nodeType(open.type.mark), start, open.to))
    for (let k = j; k < this.frames.length; k++) for (let item of this.frames[k].items) content.push(item)
    if (close.type.mark) content.push(elt(this.nodeType(close.type.mark), close.from, end))
    let node = elt(this.nodeType(type), start, end, content)
    this.frames.length = j
    if (open.from != start)
      this.frames.push({opener: new InlineDelimiter(open.type, open.from, start, open.side, open.size), items: [node], seq: frame.seq})
    else
      this.items().push(node)
    return close.to != end ? new InlineDelimiter(close.type, end, close.to, close.side, close.size) : null
  }
}
