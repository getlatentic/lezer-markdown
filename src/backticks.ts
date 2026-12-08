// The runs of backticks in `text` from a run start on, indexed as far
// as the questions asked so far need. Each run indexed records the
// index of the next run of the same length, or -1 while none is known.
export class BacktickRuns {
  private starts: number[] = []
  // For each run length, the indices in `starts` of the runs of that
  // length, in order.
  private ofSize: number[][] = []
  // The run the last question was about.
  private cursor = 0
  // The end of the last run indexed, or the first run's start.
  private scanned: number

  constructor(readonly text: string, start: number) { this.scanned = start }

  // Index the next run, returning false at the end of the text.
  private indexRun() {
    let {text} = this, start = text.indexOf("`", this.scanned)
    if (start < 0) { this.scanned = text.length; return false }
    let pos = start
    while (text.charCodeAt(pos) == 96 /* '`' */) pos++
    let size = pos - start
    ;(this.ofSize[size] || (this.ofSize[size] = [])).push(this.starts.length)
    this.starts.push(start)
    this.scanned = pos
    return true
  }

  // The start of the first run after the one holding `start` that is
  // `size` long, or -1. An opener after an escaped backtick starts
  // inside a run.
  closeOf(start: number, size: number) {
    let {starts} = this
    // The parser asks from left to right; asking about a run before the
    // indexed ones starts over.
    if (start < (starts.length ? starts[0] : this.scanned)) {
      this.starts = starts = []
      this.ofSize = []
      this.cursor = 0
      this.scanned = start
    }
    while (this.scanned <= start && this.indexRun()) {}
    let i = this.cursor
    if (i >= starts.length || starts[i] > start) i = 0
    while (i + 1 < starts.length && starts[i + 1] <= start) i++
    this.cursor = i
    let runs: number[] | undefined
    while (!(runs = this.ofSize[size]) || runs[runs.length - 1] <= i)
      if (!this.indexRun()) return -1
    let lo = 0, hi = runs.length - 1
    while (lo < hi) {
      let mid = (lo + hi) >> 1
      if (runs[mid] > i) hi = mid
      else lo = mid + 1
    }
    return starts[runs[lo]]
  }
}
