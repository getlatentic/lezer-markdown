import {type InlineDelimiter, type DelimiterType, Mark, isEmphasisType} from "./elements"

// The openers of a stack of frames (see `emphasis.ts`), grouped so
// that a closer finds the innermost opener it may take without looking
// at the ones it may not. Openers on the stack are in `seq` order, so
// the innermost one of a group is the one with the highest `seq`.
//
// Emphasis openers fall into six groups by whether they may also close
// and by their run length modulo three, which is all the rule of three
// looks at. Openers of other types form one group per type.

/// An opener on the stack and its `seq`. An opener from a segment is
/// at the place its chunk had when the segment was made.
export interface Opened {
  readonly opener: InlineDelimiter
  readonly seq: number
}

/// What a segment's frames hold, for the index. Kept with the segment,
/// which later parses share.
export interface IndexedFrames {
  opener(i: number): InlineDelimiter
  /// The `seq` of frame `i`'s opener, counted from the segment's chunk's
  /// first delimiter.
  created(i: number): number
  /// For each group present, the indices of its frames, in order.
  readonly groups: readonly {readonly type: DelimiterType, readonly group: number, readonly list: readonly number[]}[]
}

function groupOf(opener: InlineDelimiter) {
  return isEmphasisType(opener.type) ? (opener.side & Mark.Close ? 3 : 0) + opener.size % 3 : 0
}

/// Group the openers of a segment's frames.
export function groupFrames(openers: readonly InlineDelimiter[]) {
  let groups: {type: DelimiterType, group: number, list: number[]}[] = []
  openers.forEach((opener, i) => {
    let type = opener.type, group = groupOf(opener)
    let found = groups.find(g => g.type == type && g.group == group)
    if (found) found.list.push(i)
    else groups.push({type, group, list: [i]})
  })
  return groups
}

// Whether an emphasis closer under key `key` (see `closerKey`)
// may take an opener of group `group`: runs whose lengths add up to a
// multiple of three pair only when neither may both open and close, or
// both lengths are multiples of three. Only 1 + 2 and 2 + 1 fail that.
function pairs(key: number, group: number) {
  let close = key % 3, open = group % 3
  return !(key >= 3 || group >= 3) || close + open != 3
}

/// Whether a closer of `type` under key `key` may take `opener`.
export function mayTake(type: DelimiterType, key: number, opener: InlineDelimiter) {
  return opener.type == type && (!isEmphasisType(type) || pairs(key, groupOf(opener)))
}

// Frames `list[0]` up to `list[limit - 1]` of a segment on the stack,
// whose delimiters were numbered from `seqBase`.
class SegmentRun {
  constructor(readonly frames: IndexedFrames, readonly list: readonly number[],
              readonly seqBase: number, public limit: number) {}

  seqAt(j: number) { return this.seqBase + this.frames.created(this.list[j]) }

  // How many of the run's frames have a `seq` below `seq`.
  countBelow(seq: number) {
    let lo = 0, hi = this.limit
    while (lo < hi) {
      let mid = (lo + hi) >> 1
      if (this.seqAt(mid) < seq) lo = mid + 1
      else hi = mid
    }
    return lo
  }
}

type Run = Opened | SegmentRun

/// A `seq` above every opener's. Small enough to stay a small integer.
export const noBound = 0x3fffffff

// The innermost frame of a group's runs with a `seq` below `below`.
function innermostIn(runs: readonly Run[], below: number): Opened | null {
  for (let i = runs.length - 1; i >= 0; i--) {
    let run = runs[i]
    if (!(run instanceof SegmentRun)) {
      if (run.seq < below) return run
      continue
    }
    let count = run.countBelow(below)
    if (count) {
      let j = count - 1
      return {opener: run.frames.opener(run.list[j]), seq: run.seqAt(j)}
    }
  }
  return null
}

/// The openers on a stack of frames, by group.
export class OpenerIndex {
  private byType = new Map<DelimiterType, Run[][]>()
  // The groups that hold frames.
  private active: Run[][] = []

  // The groups of the type `runs` was last asked about. Openers mostly
  // come in long runs of one type.
  private lastType: DelimiterType | null = null
  private lastGroups: Run[][] = []

  private runs(type: DelimiterType, group: number) {
    let groups = this.lastGroups
    if (type != this.lastType) {
      let found = this.byType.get(type)
      if (!found) this.byType.set(type, found = [[], [], [], [], [], []])
      this.lastType = type
      groups = this.lastGroups = found
    }
    let runs = groups[group]
    if (!runs.length) this.active.push(runs)
    return runs
  }

  /// Note a frame pushed on the stack.
  add(frame: Opened) { this.runs(frame.opener.type, groupOf(frame.opener)).push(frame) }

  /// Note a segment's frames pushed on the stack.
  addSegment(frames: IndexedFrames, seqBase: number) {
    for (let {type, group, list} of frames.groups)
      this.runs(type, group).push(new SegmentRun(frames, list, seqBase, list.length))
  }

  /// Forget the frames with a `seq` of at least `seq`.
  truncate(seq: number) {
    let {active} = this
    for (let i = active.length - 1; i >= 0; i--) {
      let runs = active[i]
      while (runs.length) {
        let run = runs[runs.length - 1]
        if (!(run instanceof SegmentRun)) {
          if (run.seq < seq) break
          runs.pop()
        } else {
          run.limit = run.countBelow(seq)
          if (run.limit) break
          runs.pop()
        }
      }
      if (!runs.length) {
        active[i] = active[active.length - 1]
        active.pop()
      }
    }
  }

  /// The innermost opener with a `seq` below `below` that a closer of
  /// `type` under key `key` may take, if any.
  innermost(type: DelimiterType, key: number, below = noBound): Opened | null {
    let groups = this.byType.get(type)
    if (!groups) return null
    if (!isEmphasisType(type)) return innermostIn(groups[0], below)
    let best: Opened | null = null
    for (let group = 0; group < 6; group++) {
      if (!groups[group].length || !pairs(key, group)) continue
      let found = innermostIn(groups[group], below)
      if (found && (!best || found.seq > best.seq)) best = found
    }
    return best
  }
}
