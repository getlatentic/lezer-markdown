import type {Element, InlineDelimiter, DelimiterType, Part} from "./elements"
import {type FrameStack, Matcher, type MatchRecorder} from "./emphasis"
import {Segment} from "./segment"
import {type Opened, mayTake, noBound} from "./openers"

// A long paragraph is matched chunk by chunk over one stack of frames
// (see `emphasis.ts`). What matching a chunk did depends on the frames
// below it only through what its closers found there: for each closer
// that looked below, the innermost opener it may take. A `MatchMemo`
// records those, and the chunk's effect on the stack relative to its
// start. A later parse that took the chunk's parts as they were, and
// finds the same below it, replays the effect instead of matching the parts again: elements
// that go below the chunk's frames, closers that take frames below
// (whose content then comes from the frames as they are now), and the
// frames it leaves open, kept as one segment.

const enum Op { Append, Cross }

type MemoOp =
  {readonly op: Op.Append, readonly element: Element} |
  {readonly op: Op.Cross, readonly key: number, readonly close: InlineDelimiter, readonly local: Element | null}

// What a closer found below the chunk, or that it took what the read
// before found, leaving `kept` of the opener.
type Read =
  {readonly took: false, readonly type: DelimiterType, readonly key: number, readonly found: InlineDelimiter | null} |
  {readonly took: true, readonly kept: InlineDelimiter | null}

function sameOpener(a: InlineDelimiter | null, b: InlineDelimiter | null) {
  return !a || !b ? a == b : a.type == b.type && a.side == b.side && a.size == b.size && a.to - a.from == b.to - b.from
}

/// What matching a chunk read below it and did, at the place the
/// chunk had then, `base`.
export class MatchMemo {
  constructor(
    private readonly base: number,
    private readonly reads: readonly Read[],
    private readonly ops: readonly MemoOp[],
    private readonly segment: Segment,
    // How many delimiters the chunk numbered.
    private readonly created: number
  ) {}

  /// The elements matching gave, at the memo's place, when what it did
  /// did not depend on the frames below and left none open. Matching
  /// the chunk's parts on any stack then only adds these.
  settled(): readonly Element[] | null {
    if (this.reads.length || this.segment.length) return null
    let elements: Element[] = []
    for (let op of this.ops) {
      if (op.op != Op.Append) return null
      elements.push(op.element)
    }
    return elements
  }

  /// Whether the closers that looked below would find the same now.
  /// The frames from one a closer took up are gone for the closers
  /// after it, except what was kept of its opener, which is innermost.
  holds(stack: FrameStack) {
    let below = noBound, kept: Opened | null = null, found: Opened | null = null
    for (let read of this.reads) {
      if (read.took) {
        below = found!.seq
        kept = read.kept && {opener: read.kept, seq: below}
        continue
      }
      found = kept && mayTake(read.type, read.key, kept.opener) ? kept : stack.innermost(read.type, read.key, below)
      if (!sameOpener(found && found.opener, read.found)) return false
    }
    return true
  }

  /// Apply the chunk's effect to `stack`, for the chunk starting at
  /// `offset`.
  replay(stack: FrameStack, offset: number) {
    let seqBase = stack.seq, by = offset - this.base
    for (let op of this.ops) {
      if (op.op == Op.Append) {
        stack.place(by ? op.element.shifted(by) : op.element)
      } else if (op.op == Op.Cross) {
        let open = stack.innermost(op.close.type, op.key)!, close = by ? op.close.shifted(by) : op.close
        let local = op.local && by ? op.local.shifted(by) : op.local
        let node = stack.wrap(stack.depthOf(open.seq), close, local)
        if (node) stack.place(node)
      }
    }
    stack.seq = seqBase + this.created
    stack.pushSegment(this.segment, offset, seqBase)
  }
}

// Builds a `MatchMemo` while a chunk is matched.
class Recorder implements MatchRecorder {
  readonly reads: Read[] = []
  readonly ops: MemoOp[] = []
  private pending: Element[] = []
  // For each type, the keys under which a closer of the chunk found
  // nothing, as bits. Openers below the chunk are only taken away
  // while it is matched, so a later closer under such a key finds
  // only openers of the chunk's own.
  private missed = new Map<DelimiterType, number>()

  constructor(private readonly stack: FrameStack, readonly seqBase: number) {}

  // What a closer finds depends on the frames below when it finds no
  // opener of the chunk's own.
  looked(type: DelimiterType, key: number, found: Opened | null) {
    if (found) {
      if (found.seq >= this.seqBase) return
    } else {
      let missed = this.missed.get(type) || 0
      if (missed & (1 << key)) return
      this.missed.set(type, missed | (1 << key))
    }
    this.reads.push({took: false, type, key, found: found && found.opener})
  }

  append(element: Element) { this.pending.push(element) }

  flush() {
    if (!this.pending.length) return
    let element = this.stack.pack(this.pending)!
    this.pending = []
    this.stack.place(element)
    this.ops.push({op: Op.Append, element})
  }

  cross(key: number, close: InlineDelimiter, local: Element | null, kept: InlineDelimiter | null) {
    this.reads.push({took: true, kept})
    this.ops.push({op: Op.Cross, key, close, local})
  }
}

/// Match the parts of a chunk that starts at `offset`, which `parts`
/// returns, on `stack`, which holds what the chunks before it left.
/// `memo`, recorded when an earlier parse matched the same parts, is
/// replayed instead when what it read below still holds. When `record`
/// is true, returns the memo of this matching.
export function matchChunk(stack: FrameStack, parts: () => readonly Part[], offset: number,
                           memo: MatchMemo | null, record: boolean): MatchMemo | null {
  if (memo && memo.holds(stack)) {
    memo.replay(stack, offset)
    return memo
  }
  if (!record) {
    let matcher = new Matcher(stack)
    for (let part of parts()) matcher.add(part)
    return null
  }
  let recorder = new Recorder(stack, stack.seq), matcher = new Matcher(stack, recorder)
  for (let part of parts()) matcher.add(part)
  let frames = stack.popFrames(matcher.local)
  recorder.flush()
  let segment = Segment.of(frames, offset, recorder.seqBase, stack.nodeSet)
  stack.pushSegment(segment, offset, recorder.seqBase)
  return new MatchMemo(offset, recorder.reads, recorder.ops, segment, stack.seq - recorder.seqBase)
}
