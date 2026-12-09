import {NodeSet} from "@lezer/common"
import {type Element, InlineDelimiter, type DelimiterType, PackedElements, pack} from "./elements"
import {type IndexedFrames, groupFrames} from "./openers"

// The fields of an opener kept in `Segment.data`, per frame.
const enum Field { From, To, Side, Size, Created, Count }

/// The frames a chunk of a long paragraph left open, innermost last,
/// as they were when the chunk started at `base`. Later parses share
/// it, and a long paragraph can leave a frame open on every line, so
/// it keeps its openers as numbers and its elements packed.
export class Segment implements IndexedFrames {
  // The trees last built by `frames`, at the segment's place: one for
  // a run from the first frame, which every parse that leaves frames
  // open builds at its end, and one for a run above a frame a closer
  // took.
  private first: CachedRun | null = null
  private inner: CachedRun | null = null

  private constructor(
    readonly base: number,
    private readonly data: Int32Array,
    private readonly types: readonly DelimiterType[],
    // The frames' elements, in order, and for each frame the index of
    // its first one, then the number of them.
    private readonly elements: PackedElements,
    private readonly firstElement: Int32Array,
    readonly groups: IndexedFrames["groups"]
  ) {}

  /// The segment of `frames`, from a chunk that started at `base` and
  /// numbered its delimiters from `seqBase`.
  static of(frames: readonly {readonly opener: InlineDelimiter, readonly items: readonly Element[], readonly seq: number}[],
            base: number, seqBase: number, nodeSet: NodeSet) {
    if (!frames.length) return Segment.empty
    let data = new Int32Array(frames.length * Field.Count), firstElement = new Int32Array(frames.length + 1)
    let elements: Element[] = []
    frames.forEach(({opener, items, seq}, i) => {
      let at = i * Field.Count
      data[at + Field.From] = opener.from
      data[at + Field.To] = opener.to
      data[at + Field.Side] = opener.side
      data[at + Field.Size] = opener.size
      data[at + Field.Created] = seq - seqBase
      firstElement[i] = elements.length
      for (let item of items) elements.push(item)
    })
    firstElement[frames.length] = elements.length
    let openers = frames.map(frame => frame.opener)
    return new Segment(base, data, openers.map(o => o.type), PackedElements.of(elements, nodeSet), firstElement,
                       groupFrames(openers))
  }

  /// The segment of a chunk that leaves no frame open.
  static empty = new Segment(0, new Int32Array(0), [], PackedElements.empty, new Int32Array(1), [])

  get length() { return this.types.length }

  /// The opener of frame `i`, moved `by` characters.
  opener(i: number, by = 0) {
    let {data} = this, at = i * Field.Count
    return new InlineDelimiter(this.types[i], data[at + Field.From] + by, data[at + Field.To] + by,
                               data[at + Field.Side], data[at + Field.Size])
  }

  /// The `seq` of frame `i`'s opener, counted from the chunk's first
  /// delimiter.
  created(i: number) { return this.data[i * Field.Count + Field.Created] }

  /// The elements of frame `i`, moved `by` characters, as one, or null
  /// when it has none.
  items(i: number, by: number) { return this.elements.run(this.firstElement[i], this.firstElement[i + 1], by) }

  /// The elements of frames `from` up to `to`, moved `by` characters,
  /// as one tree built beforehand, or null when they have none. Later
  /// parses ask for the same runs, so the last trees built are kept.
  frames(from: number, to: number, by: number, nodeSet: NodeSet): Element | null {
    if (from == to) return null
    let cached = from ? this.inner : this.first
    if (!cached || cached.from != from || cached.to != to) {
      let run = this.elements.run(this.firstElement[from], this.firstElement[to], 0)
      cached = {from, to, tree: run && pack([run], nodeSet)}
      if (from) this.inner = cached
      else this.first = cached
    }
    let {tree} = cached
    return tree && by ? tree.shifted(by) : tree
  }
}

interface CachedRun {
  readonly from: number
  readonly to: number
  readonly tree: Element | null
}
