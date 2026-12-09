import {NodeSet} from "@lezer/common"
import {type Element, InlineDelimiter, type DelimiterType, Mark, type Part, PackedElements} from "./elements"

// The fields of a delimiter kept in `PackedParts.delimiters`.
const enum Field { From, To, Side, Size, Count }

// A chunk's parts kept for later parses: its elements packed, its
// delimiters as numbers, and for each run of parts either the number
// of elements in it or 0 for a delimiter.
class PackedParts {
  private constructor(
    private readonly elements: PackedElements,
    private readonly delimiters: Int32Array,
    private readonly types: readonly DelimiterType[],
    private readonly layout: Int32Array
  ) {}

  static of(parts: readonly Part[], nodeSet: NodeSet) {
    let elements: Element[] = [], delimiters: InlineDelimiter[] = [], layout: number[] = []
    for (let part of parts) {
      if (part instanceof InlineDelimiter) {
        delimiters.push(part)
        layout.push(0)
      } else if (part) {
        if (layout.length && layout[layout.length - 1] > 0) layout[layout.length - 1]++
        else layout.push(1)
        elements.push(part)
      }
    }
    let data = new Int32Array(delimiters.length * Field.Count)
    delimiters.forEach((d, i) => {
      data[i * Field.Count + Field.From] = d.from
      data[i * Field.Count + Field.To] = d.to
      data[i * Field.Count + Field.Side] = d.side
      data[i * Field.Count + Field.Size] = d.size
    })
    return new PackedParts(PackedElements.of(elements, nodeSet), data, delimiters.map(d => d.type), Int32Array.from(layout))
  }

  // The parts moved `by` characters, each run of elements as one when
  // `runs` is true, or one by one.
  unpack(by: number, runs: boolean) {
    let out: Part[] = [], element = 0, delimiter = 0, {delimiters} = this
    for (let count of this.layout) {
      if (count) {
        if (runs) out.push(this.elements.run(element, element + count, by))
        else for (let i = element; i < element + count; i++) out.push(this.elements.run(i, i + 1, by))
        element += count
      } else {
        let at = delimiter * Field.Count
        out.push(new InlineDelimiter(this.types[delimiter], delimiters[at + Field.From] + by, delimiters[at + Field.To] + by,
                                     delimiters[at + Field.Side], delimiters[at + Field.Size]))
        delimiter++
      }
    }
    return out
  }
}

/// A chunk of a long paragraph that stands for its parts once nothing
/// later in tokenizing can reach them (see `InlineContext.endChunk`).
/// It holds the parts as tokenizing gave them while the parse that
/// made it runs, and packed once kept for later parses. Either way they
/// are as they were when it started at `base`.
export class SealedChunk {
  private constructor(
    private readonly content: readonly Part[] | PackedParts,
    private readonly base: number,
    private readonly from: number,
    /// The types matched at the end of the openers in it, which a
    /// lookup in a parse in one piece would see.
    readonly hides: readonly DelimiterType[]
  ) {}

  /// Seal `parts`, which start at `from`. Sealed chunks among them are
  /// opened.
  static of(parts: readonly (Part | SealedChunk)[], from: number) {
    let content: Part[] = [], hides: DelimiterType[] = []
    let hide = (type: DelimiterType) => { if (!hides.includes(type)) hides.push(type) }
    let add = (part: Part) => {
      if (!part) return
      content.push(part)
      if (part instanceof InlineDelimiter && part.type.resolve && (part.side & Mark.Open)) hide(part.type)
    }
    // A settled chunk's parts are matched nodes, so its openers are
    // known only from its `hides`.
    for (let part of parts) {
      if (part instanceof SealedChunk) {
        part.hides.forEach(hide)
        part.parts().forEach(add)
      } else {
        add(part)
      }
    }
    return new SealedChunk(content, from, from, hides)
  }

  shifted(by: number) { return new SealedChunk(this.content, this.base, this.from + by, this.hides) }

  /// This chunk with its parts packed.
  packed(nodeSet: NodeSet) {
    return this.content instanceof PackedParts ? this
      : new SealedChunk(PackedParts.of(this.content, nodeSet), this.base, this.from, this.hides)
  }

  /// This chunk holding `elements`, at `at`, in place of its parts:
  /// what matching its parts gives on any stack. Those are built
  /// beforehand (see `pack`), so they are kept as they are.
  settle(elements: readonly Element[], at: number) {
    return new SealedChunk(elements, at, at, this.hides)
  }

  /// Its parts, at its place. Packed elements come back in runs.
  parts(): readonly Part[] {
    let by = this.from - this.base, {content} = this
    if (content instanceof PackedParts) return content.unpack(by, true)
    return by ? content.map(part => part && part.shifted(by)) : content
  }

  /// Its parts as tokenizing gave them, at its place.
  tokens(): readonly Part[] {
    let {content} = this
    return content instanceof PackedParts ? content.unpack(this.from - this.base, false) : this.parts()
  }
}
