import {NodeSet} from "@lezer/common"
import {type Element, InlineDelimiter, type DelimiterType, Mark, type Part, elt, isEmphasis, pack} from "./elements"
import {OpenerIndex, type Opened, mayTake} from "./openers"
import type {Segment} from "./segment"

// Matching delimiters that have a `resolve` type, as CommonMark's
// "process emphasis" procedure does, over the parts of an inline
// section from left to right. The openers still open form a stack of
// frames, and each frame holds the elements after its opener up to the
// next one. A closer takes the innermost compatible opener: everything
// in the frames from that one up becomes the content of the new node,
// and the openers between are dropped. An `OpenerIndex` finds that
// opener without looking at the ones the closer may not take.
//
// A long paragraph is matched chunk by chunk over one stack (see
// `matchmemo.ts`), and the frames a chunk leaves open are kept
// together as a `Segment` a later parse shares.

// An opener that is still open, with the elements after it.
interface Frame {
  readonly opener: InlineDelimiter
  // Most frames get no elements, so they start out sharing `noItems`.
  items: readonly Element[]
  // The opener's place in the order delimiters were added.
  readonly seq: number
}

// The elements of a frame that has none.
const noItems: readonly Element[] = []

// The first `count` frames of a segment, on the stack of a chunk
// moved `by` characters since the segment was made, whose delimiters
// were numbered from `seqBase`.
class SegmentEntry {
  constructor(readonly segment: Segment, public count: number, readonly by: number, readonly seqBase: number) {}

  // Frame `i` of the segment, as a frame of the stack.
  frame(i: number): Frame {
    let {segment, by} = this, items = segment.items(i, by)
    return {opener: segment.opener(i, by), items: items ? [items] : noItems, seq: this.seqBase + segment.created(i)}
  }
}

// The key a closer looks up openers by: whether it may also open, and
// its run length modulo three, which is all the rule of three looks at.
function closerKey(close: InlineDelimiter) {
  return (close.side & Mark.Open ? 3 : 0) + close.size % 3
}

/// The open frames and the elements below them.
export class FrameStack {
  /// Innermost last. A segment entry stands for its first `count`
  /// frames.
  private entries: (Frame | SegmentEntry)[] = []
  // The elements below every frame.
  private out: Element[] = []
  private index = new OpenerIndex()
  /// The `seq` of the next delimiter.
  seq = 0

  constructor(readonly nodeSet: NodeSet, private readonly nodeType: (name: string) => number) {}

  push(frame: Frame) {
    this.entries.push(frame)
    this.index.add(frame)
  }

  /// Push the first `count` frames of `segment`, from a chunk starting
  /// at `offset`.
  pushSegment(segment: Segment, offset: number, seqBase: number) {
    if (!segment.length) return
    this.entries.push(new SegmentEntry(segment, segment.length, offset - segment.base, seqBase))
    this.index.addSegment(segment, seqBase)
  }

  /// Add an element after everything so far.
  place(element: Element) {
    let {entries} = this
    if (!entries.length) {
      this.out.push(element)
      return
    }
    let top = entries[entries.length - 1]
    if (top instanceof SegmentEntry) {
      let segment = top
      top = segment.frame(--segment.count)
      if (!segment.count) entries.pop()
      entries.push(top)
    }
    if (top.items == noItems) top.items = [element]
    else (top.items as Element[]).push(element)
  }

  /// The innermost opener with a `seq` below `below` that a closer of
  /// `type` under key `key` may take, if any (see
  /// `OpenerIndex`).
  innermost(type: DelimiterType, key: number, below?: number): Opened | null {
    return this.index.innermost(type, key, below)
  }

  /// The innermost frame when it is a plain one.
  get topFrame(): Frame | null {
    let top = this.entries.length ? this.entries[this.entries.length - 1] : null
    return top instanceof SegmentEntry ? null : top
  }

  /// The depth of the frame whose opener has `seq`, which must be on
  /// the stack.
  depthOf(seq: number) {
    let depth = 0
    for (let e = this.entries.length - 1;; e--) {
      let entry = this.entries[e]
      if (!(entry instanceof SegmentEntry)) {
        if (entry.seq == seq) return depth
        depth++
      } else if (seq >= entry.seqBase + entry.segment.created(0)) {
        let {segment} = entry, created = seq - entry.seqBase, lo = 0, hi = entry.count - 1
        while (lo < hi) {
          let mid = (lo + hi + 1) >> 1
          if (segment.created(mid) <= created) lo = mid
          else hi = mid - 1
        }
        return depth + entry.count - 1 - lo
      } else {
        depth += entry.count
      }
    }
  }

  /// `items` as one element (see `pack`).
  pack(items: readonly Element[]) { return pack(items, this.nodeSet) }

  // Take the frame at depth `depth` and those above it off the stack.
  // Returns that frame, and adds its elements and those of the frames
  // above to `items`, in order. The frames a segment holds above it go
  // as the tree the segment keeps for them, not frame by frame.
  private take(depth: number, items: Element[]): Frame {
    let {entries} = this, e = entries.length - 1, above = 0
    for (;; e--) {
      let entry = entries[e], size = entry instanceof SegmentEntry ? entry.count : 1
      if (above + size > depth) break
      above += size
    }
    let entry = entries[e], frame: Frame, keep = false
    if (entry instanceof SegmentEntry) {
      let i = entry.count - 1 - (depth - above)
      frame = entry.frame(i)
      for (let item of frame.items) items.push(item)
      let rest = entry.segment.frames(i + 1, entry.count, entry.by, this.nodeSet)
      if (rest) items.push(rest)
      entry.count = i
      keep = i > 0
    } else {
      frame = entry
      for (let item of entry.items) items.push(item)
    }
    for (let k = e + 1; k < entries.length; k++) {
      let entry = entries[k]
      if (entry instanceof SegmentEntry) {
        let run = entry.segment.frames(0, entry.count, entry.by, this.nodeSet)
        if (run) items.push(run)
      } else {
        for (let item of entry.items) items.push(item)
      }
    }
    entries.length = keep ? e + 1 : e
    this.index.truncate(frame.seq)
    return frame
  }

  /// Close the frame at depth `depth` with `close`. Its content and that
  /// of the frames above, followed by `extra` when given, becomes one
  /// node. Returns the node when its opener is used up, for the caller
  /// to place, and sets `rest` to what is left of the closer.
  wrap(depth: number, close: InlineDelimiter, extra: Element | null): Element | null {
    let items: Element[] = [], frame = this.take(depth, items), open = frame.opener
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
    for (let item of items) content.push(item)
    if (extra) content.push(extra)
    if (close.type.mark) content.push(elt(this.nodeType(close.type.mark), close.from, end))
    let node = elt(this.nodeType(type), start, end, content)
    this.rest = close.to != end ? new InlineDelimiter(close.type, end, close.to, close.side, close.size) : null
    if (open.from == start) return node
    this.push({opener: new InlineDelimiter(open.type, open.from, start, open.side, open.size), items: [node], seq: frame.seq})
    return null
  }

  /// The opener of the innermost frame, which must be plain.
  get topOpener() { return (this.entries[this.entries.length - 1] as Frame).opener }

  /// What `wrap` left of the closer.
  rest: InlineDelimiter | null = null

  /// Take the innermost `count` entries off, which must be plain
  /// frames. Returns them, innermost last.
  popFrames(count: number) {
    let frames = this.entries.splice(this.entries.length - count, count) as Frame[]
    if (frames.length) this.index.truncate(frames[0].seq)
    return frames
  }

  /// All elements, the frames' openers left as text.
  finish(): Element[] {
    let out = this.out
    for (let entry of this.entries) {
      if (entry instanceof SegmentEntry) {
        let piece = entry.segment.frames(0, entry.count, entry.by, this.nodeSet)
        if (piece) out.push(piece)
      } else {
        for (let item of entry.items) out.push(item)
      }
    }
    return out
  }
}

/// What a matcher tells the recorder of a chunk's matching (see
/// `matchmemo.ts`).
export interface MatchRecorder {
  /// A closer of `type` under key `key` looked for an opener, and found
  /// `found`, the innermost one it may take, if any.
  looked(type: DelimiterType, key: number, found: Opened | null): void
  /// An element goes below the chunk's frames, once `flush` is called.
  append(element: Element): void
  /// Add the elements given to `append` to the innermost frame, which
  /// is one below the chunk's own.
  flush(): void
  /// `close`, under key `key`, took the frame below the chunk's own it
  /// found, with the elements of the chunk's frames, `local`, at the
  /// end of its content. `kept` is what was left of the opener, if
  /// anything.
  cross(key: number, close: InlineDelimiter, local: Element | null, kept: InlineDelimiter | null): void
}

/// Matches the parts it is given on a stack.
export class Matcher {
  /// How many of the innermost frames this matcher pushed. Those below
  /// belong to earlier chunks.
  local = 0

  constructor(private readonly stack: FrameStack, private readonly recorder: MatchRecorder | null = null) {}

  /// Add the next part.
  add(part: Part) {
    if (part instanceof InlineDelimiter) {
      if (!part.type.resolve) return
      let seq = this.stack.seq++
      if (part.side & Mark.Close) this.close(part, seq)
      else if (part.side & Mark.Open) this.pushFrame(part, seq)
    } else if (part) {
      this.place(part)
    }
  }

  private pushFrame(opener: InlineDelimiter, seq: number) {
    this.stack.push({opener, items: noItems, seq})
    this.local++
  }

  // Add an element after everything so far. Elements that go below a
  // recorded chunk's frames wait until something reads those frames,
  // so that they arrive there together.
  private place(element: Element) {
    if (!this.local && this.recorder) this.recorder.append(element)
    else this.stack.place(element)
  }

  private close(close: InlineDelimiter, seq: number) {
    let key = closerKey(close), {recorder} = this
    for (let rest: InlineDelimiter | null = close; rest;) {
      // The innermost frame, when the closer may take it, is the opener
      // the index would give.
      let top = this.stack.topFrame
      let found = top && mayTake(close.type, key, top.opener) ? top : this.stack.innermost(close.type, key)
      if (recorder) recorder.looked(close.type, key, found)
      if (!found) {
        if (rest.side & Mark.Open) this.pushFrame(rest, seq)
        return
      }
      let depth = found == top ? 0 : this.stack.depthOf(found.seq)
      rest = depth < this.local ? this.takeLocal(depth, rest) : this.takeBelow(depth, key, rest)
    }
  }

  // Close one of this matcher's own frames, at `depth`, with `close`.
  // Returns what is left of the closer.
  private takeLocal(depth: number, close: InlineDelimiter) {
    let node = this.stack.wrap(depth, close, null)
    this.local -= depth + 1
    if (node) this.place(node)
    else this.local++
    return this.stack.rest
  }

  // Close a frame below this matcher's own, at `depth`, with `close`.
  // When recording, the matcher's own frames are taken off first and
  // their elements given as one, as replaying the chunk gives them.
  private takeBelow(depth: number, key: number, close: InlineDelimiter) {
    let {recorder} = this, local: Element | null = null
    if (recorder) {
      let items: Element[] = []
      for (let frame of this.stack.popFrames(this.local)) for (let item of frame.items) items.push(item)
      local = this.stack.pack(items)
      depth -= this.local
      this.local = 0
      recorder.flush()
    }
    let node = this.stack.wrap(depth, close, local)
    this.local = 0
    if (recorder) recorder.cross(key, close, local, node ? null : this.stack.topOpener)
    if (node) this.stack.place(node)
    return this.stack.rest
  }
}
