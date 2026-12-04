// The parser reads the text inside its parse ranges joined together, so
// positions in that text ("relative") skip the gaps between the ranges.
// Each lookup is a binary search, so a parse over many ranges does not
// pay for all of them at every line or node.

export type Range = {from: number, to: number}

export class RangeMap {
  // The total size of the gaps before each range.
  private gapsBefore: number[] = [0]

  constructor(readonly ranges: readonly Range[]) {
    for (let i = 1; i < ranges.length; i++)
      this.gapsBefore.push(this.gapsBefore[i - 1] + ranges[i].from - ranges[i - 1].to)
  }

  // The index of the range holding `pos`. A position at a range's end
  // belongs to the next range, since the character there is in the gap.
  rangeAt(pos: number) {
    let {ranges} = this, lo = 0, hi = ranges.length - 1
    while (lo < hi) {
      let mid = (lo + hi) >> 1
      if (ranges[mid].to > pos) hi = mid
      else lo = mid + 1
    }
    return lo
  }

  // The relative position of the document position `abs`, leaving out
  // every gap that starts before it.
  toRelative(abs: number) {
    let {ranges} = this, lo = 0, hi = ranges.length - 1
    while (lo < hi) {
      let mid = (lo + hi) >> 1
      if (ranges[mid].to < abs) lo = mid + 1
      else hi = mid
    }
    return abs - this.gapsBefore[lo]
  }

  // The document position of the relative position `rel`. At a range's
  // end it is the start of the next range.
  toAbsolute(rel: number) {
    let {ranges} = this, lo = 0, hi = ranges.length - 1
    while (lo < hi) {
      let mid = (lo + hi + 1) >> 1
      if (ranges[mid].from - this.gapsBefore[mid] <= rel) lo = mid
      else hi = mid - 1
    }
    return rel + this.gapsBefore[lo]
  }

  // Whether `pos` is the end of a range other than the last, where the
  // parsed text continues in the next range.
  isInnerEnd(pos: number) {
    let i = this.rangeAt(pos - 1)
    return i < this.ranges.length - 1 && this.ranges[i].to == pos
  }

  // The parts of `from`..`to` inside the ranges, last first.
  partsBack(from: number, to: number) {
    let parts: Range[] = []
    for (let i = this.rangeAt(Math.max(from, to - 1)); i >= 0 && this.ranges[i].to > from; i--) {
      let a = Math.max(from, this.ranges[i].from), b = Math.min(to, this.ranges[i].to)
      if (a < b) parts.push({from: a, to: b})
    }
    return parts
  }
}
