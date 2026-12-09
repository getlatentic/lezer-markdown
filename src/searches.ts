import {space} from "./line"
import {unescapedAfter} from "./links"

// Where a search last started, and what it found.
interface Search {
  from: number
  found: number
}

// Searches over an inline section's text that remember what they
// found. Inline parsers search for the same things again and again
// from positions that only grow, so each answer covers the searches
// after it until they pass it, and the text is scanned about once per
// thing searched for, however many parsers ask.
export class TextSearches {
  private closers: {[closer: string]: Search} = Object.create(null)
  private patterns = new Map<RegExp, Search>()
  private unescaped: {[ch: number]: Search} = Object.create(null)
  // For each `(` a destination scan has passed: the `)` closing it, or
  // the whitespace or text end that stopped the scan inside it.
  private parenStops: Map<number, number> | null = null
  // Backtick runs indexed so far. The index grows from the first run
  // asked about, only as far as a search needs.
  private backtickRuns: BacktickRuns | null = null
  // Where the last `urlEnd` scan stopped.
  urlScanEnd = 0

  constructor(readonly text: string) {}

  // The start of the first `closer` at or after `from`, or -1. An
  // unclosed opener makes every later search for its closer fail, so a
  // failed or found result is reused by later searches it still
  // answers.
  closerAfter(closer: string, from: number) {
    let last = this.closers[closer]
    if (last && last.from <= from && (last.found < 0 || last.found >= from)) return last.found
    let found = this.text.indexOf(closer, from)
    this.closers[closer] = {from, found}
    return found
  }

  // The start of the first match of the global regexp `re` at or after
  // `from`, or the text's length. `re` must match a single character,
  // so whether it matches at a position does not depend on where the
  // search starts.
  firstMatchFrom(re: RegExp, from: number) {
    let last = this.patterns.get(re)
    if (last && last.from <= from && last.found >= from) return last.found
    re.lastIndex = from
    let m = re.exec(this.text)
    let found = m ? m.index : this.text.length
    this.patterns.set(re, {from, found})
    return found
  }

  // The end of a link destination starting at `start`, or -1, as
  // `urlEnd` in `links.ts` finds them, with `urlScanEnd` set to where
  // the scan stopped. Each group in parentheses is scanned once and
  // jumped over by later scans.
  urlEnd(start: number) {
    let {text} = this, stops = this.parenStops || (this.parenStops = new Map)
    let open: number[] = [], pos = start, escaped = false, unclosed = false
    for (; pos < text.length; pos++) {
      let ch = text.charCodeAt(pos)
      if (space(ch)) break
      if (escaped) {
        escaped = false
      } else if (ch == 40 /* '(' */) {
        let stop = stops.get(pos)
        if (stop == null) open.push(pos)
        else if (text.charCodeAt(stop) == 41 /* ')' */) pos = stop
        else { pos = stop; unclosed = true; break }
      } else if (ch == 41 /* ')' */) {
        if (!open.length) break
        stops.set(open.pop()!, pos)
      } else if (ch == 92 /* '\\' */) {
        escaped = true
      }
    }
    for (let o of open) stops.set(o, pos)
    this.urlScanEnd = pos
    return unclosed || open.length ? -1 : pos
  }

  // The first `ch` at or after `from` that no backslash escapes, or -1.
  // `from` must not follow a backslash, so every search agrees on which
  // characters are escaped.
  unescapedAfter(ch: number, from: number) {
    let last = this.unescaped[ch]
    if (last && last.from <= from && (last.found < 0 || last.found >= from)) return last.found
    let found = unescapedAfter(this.text, ch, from)
    this.unescaped[ch] = {from, found}
    return found
  }

  // The start of the next run of `size` backticks after the run that
  // holds `start`, or -1.
  closingBacktickRun(start: number, size: number) {
    let runs = this.backtickRuns || (this.backtickRuns = new BacktickRuns(this.text, start))
    return runs.closeOf(start, size)
  }
}

// The runs of backticks in `text` from a run start on, indexed as far
// as the questions asked so far need. Each run indexed records the
// index of the next run of the same length, or -1 while none is known.
class BacktickRuns {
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
