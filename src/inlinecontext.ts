import {Tree} from "@lezer/common"
import {BacktickRuns} from "./backticks"
import {Below, type BelowRead, type ChunkPart, ChunkSize, type ParsedChunk, type PartRead, addRead, readsBelow} from "./chunks"
import {type DelimiterType, type Element, EmphasisAsterisk, EmphasisUnderscore, ImageStart, InlineDelimiter, LinkStart, Mark, type Part, TreeElement, elt, isLinkStart} from "./elements"
import {FrameStack, Matcher} from "./emphasis"
import {skipSpace, space} from "./line"
import {unescapedAfter} from "./links"
import type {UsableChunk} from "./paragraphreuse"
import type {MarkdownParser} from "./parser"
import {SealedChunk} from "./sealed"

/// Inline parsing functions get access to this context, and use it to
/// read the content and emit syntax nodes. A long paragraph is parsed
/// in chunks that a later parse reuses by the text each call read, so
/// a parser should not keep what it read in one call for a later one.
export class InlineContext {
  /// @internal
  parts: ChunkPart[] = []
  // Indices into `parts` of the link and image starts added so far,
  // innermost last. An entry is stale once its slot in `parts` no
  // longer holds the delimiter (nulled or cut off by `takeContent`).
  private linkStarts: number[] = []
  // Link starts below this index in `linkStarts` are already marked
  // invalid, so finishing a link only marks the ones above it.
  private linkStartsInvalidBelow = 0
  /// @internal
  /// The last position no inline parser took, which is passed over as
  /// text. A chunk never starts after a backtick, so a parser that
  /// checks this only after finding one there never sees a value from
  /// another chunk.
  textStepAt = -1
  /// @internal
  /// The last run of spaces the hard break parser scanned.
  spaceRunFrom = -1
  /// @internal
  spaceRunTo = -1
  // Indices in `parts` of the openers added that neither are link starts
  // nor are matched at the end, from the first that may still be open.
  // A chunk of a long paragraph can't end while one is open.
  private scopeOpeners: number[] = []
  private firstScopeOpener = 0

  // A long paragraph is tokenized in chunks (see `parseInlineChunks`).
  // The chunk being tokenized starts at document position `chunkStart`
  // and at index `chunkPart` in `parts`.
  /// @internal
  chunkStart = 0
  /// @internal
  chunkPart = 0
  // The lowest index below `chunkPart` an operation used, or -1. The
  // chunk holding that part and those after it then become one.
  private reached = -1
  // What the chunk's parse asked about the parts below it, with the
  // answers (see `BelowRead`), and whether it marked the link starts
  // below invalid.
  private reads: PartRead[] = []
  private invalidatesLinkStarts = false
  /// @internal
  /// Whether a chunk whose parts nothing later can reach may be sealed
  /// (see `endChunk`).
  seal = true
  /// @internal
  /// Set once the parts hold a sealed chunk. Joining chunks keeps it.
  holdsSealed = false
  // Whether the chunk being tokenized took in such a chunk by joining.
  private joinedSealed = false
  // The types of the openers added to the parts so far that a search
  // looks for below its chunk. Openers taken away since stay in it.
  private openerTypes = new Set<DelimiterType>()
  // For each type matched at the end, how many openers the chunk holds
  // that no later closer of the chunk closed, counting only delimiters
  // that can either open or close, and their sum.
  private chunkOpeners = new Map<DelimiterType, number>()
  private openInChunk = 0
  /// @internal
  /// Set once an inline parser looked up an opener of a type matched at
  /// the end that sealed chunks hide, or may hide: in such a chunk, or
  /// below its own chunk while chunks can't be sealed.
  looksUpMatched = false

  // The section's text. Parsers outside this package read it through
  // `text`, `char` and `slice`, which record what they read.
  private src: string
  /// @internal
  /// The end, without recording a read.
  readonly textEnd: number

  // The span of the text the parsers have read since `startChunk`, as
  // document positions, `to` exclusive. A read before the text or at
  // its end is recorded as `offset - 1` or `end`: the decision depended
  // on where the text starts or ends.
  private readFrom: number
  private readTo: number

  /// @internal
  constructor(
    /// The parser that is being used.
    readonly parser: MarkdownParser,
    text: string,
    /// @internal
    /// The section's start, for parsers that only use it to turn
    /// positions into indices in the text.
    readonly rawOffset: number
  ) {
    this.src = text
    this.textEnd = rawOffset + text.length
    this.readFrom = this.readTo = rawOffset
  }

  /// The starting offset of the section in the document. A parser that
  /// reads it is taken to depend on where the section starts.
  get offset() {
    this.markRead(this.rawOffset - 1, this.rawOffset)
    return this.rawOffset
  }

  /// The text of this inline section. A parser that reads it directly
  /// is taken to depend on all of it, so the parse of a long paragraph
  /// can't reuse its earlier work around that parser's matches. Prefer
  /// [`char`](#InlineContext.char) and [`slice`](#InlineContext.slice).
  get text() {
    this.markRead(this.rawOffset - 1, this.textEnd + 1)
    return this.src
  }

  /// @internal
  /// The text, without recording a read. A caller records what it
  /// reads with `markRead`.
  get rawText() { return this.src }

  /// @internal
  /// Record that a decision read the document positions `from` to `to`.
  markRead(from: number, to: number) {
    if (from < this.readFrom) this.readFrom = Math.max(from, this.rawOffset - 1)
    if (to > this.readTo) this.readTo = Math.min(to, this.textEnd + 1)
  }

  /// Get the character code at the given (document-relative)
  /// position.
  char(pos: number) {
    if (pos < this.readFrom) this.readFrom = Math.max(pos, this.rawOffset - 1)
    if (pos >= this.readTo) this.readTo = Math.min(pos + 1, this.textEnd + 1)
    return pos >= this.textEnd ? -1 : this.src.charCodeAt(pos - this.rawOffset)
  }

  /// The position of the end of this inline section. A parser that
  /// reads it is taken to depend on where the section ends.
  get end() {
    this.markRead(this.textEnd, this.textEnd + 1)
    return this.textEnd
  }


  /// Get a substring of this inline section. Again uses
  /// document-relative positions.
  slice(from: number, to: number) {
    this.markRead(from, to > this.textEnd ? this.textEnd + 1 : to)
    return this.src.slice(from - this.rawOffset, to - this.rawOffset)
  }

  // The last search per closer string: from where, and what it found.
  private closers: {[closer: string]: {from: number, found: number}} = Object.create(null)

  /// @internal
  /// The text-relative end of the first `closer` at or after the
  /// text-relative position `from`, or -1. An unclosed opener makes
  /// every later search for its closer fail, so a failed or found
  /// result is reused by later searches it still answers.
  closerAfter(closer: string, from: number) {
    let last = this.closers[closer], found
    if (last && last.from <= from && (last.found < 0 || last.found >= from)) {
      found = last.found
    } else {
      found = this.src.indexOf(closer, from)
      this.closers[closer] = {from, found}
    }
    let end = found < 0 ? -1 : found + closer.length
    this.markRead(from + this.rawOffset, end < 0 ? this.textEnd + 1 : end + this.rawOffset)
    return end
  }

  // The last search per pattern for `firstMatchFrom`: from where, and
  // what it found.
  private searches = new Map<RegExp, {from: number, found: number}>()

  /// @internal
  /// The text-relative start of the first match of the global regexp
  /// `re` at or after `from`, or the text's length. `re` must match
  /// a single character, so whether it matches at a position does not
  /// depend on where the search starts, and the search reads up to and
  /// including that character.
  firstMatchFrom(re: RegExp, from: number) {
    let last = this.searches.get(re), found
    if (last && last.from <= from && last.found >= from) {
      found = last.found
    } else {
      re.lastIndex = from
      let m = re.exec(this.src)
      found = m ? m.index : this.src.length
      this.searches.set(re, {from, found})
    }
    this.markRead(from + this.rawOffset, found + this.rawOffset + 1)
    return found
  }

  // For each `(` a destination scan has passed: the `)` closing it, or
  // the whitespace or text end that stopped the scan inside it.
  private parenStops: Map<number, number> | null = null

  /// @internal
  /// The text-relative end of a link destination starting at `start`,
  /// or -1, as `urlEnd` finds them. Each group in parentheses is
  /// scanned once and jumped over by later scans.
  urlEnd(start: number) {
    let text = this.src, stops = this.parenStops || (this.parenStops = new Map)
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
    this.markRead(start + this.rawOffset, pos + this.rawOffset + 1)
    return unclosed || open.length ? -1 : pos
  }

  // The last search per character for `unescapedAfter`.
  private unescapedSearches: {[ch: number]: {from: number, found: number}} = Object.create(null)

  /// @internal
  /// The text-relative position of the first `ch` at or after `from`
  /// that no backslash escapes, or -1. `from` must not follow a
  /// backslash, so every search agrees on which characters are escaped.
  unescapedAfter(ch: number, from: number) {
    let last = this.unescapedSearches[ch], found
    if (last && last.from <= from && (last.found < 0 || last.found >= from)) {
      found = last.found
    } else {
      found = unescapedAfter(this.src, ch, from)
      this.unescapedSearches[ch] = {from, found}
    }
    this.markRead(from + this.rawOffset, found < 0 ? this.textEnd + 1 : found + this.rawOffset + 1)
    return found
  }

  // Backtick runs indexed so far. The index grows from the first run
  // asked about, only as far as a search needs.
  private backtickRuns: BacktickRuns | null = null

  /// @internal
  /// The text-relative start of the next run of as many backticks as
  /// the run starting at the text-relative position `start`, or -1.
  /// `size` backticks must follow `start`, ending a run.
  closingBacktickRun(start: number, size: number) {
    let runs = this.backtickRuns || (this.backtickRuns = new BacktickRuns(this.src, start))
    let close = runs.closeOf(start, size)
    this.markRead(start + this.rawOffset, close < 0 ? this.textEnd + 1 : close + size + this.rawOffset + 1)
    return close
  }

  /// @internal
  append(elt: Element | InlineDelimiter) {
    if (elt instanceof InlineDelimiter) {
      if (isLinkStart(elt.type)) this.linkStarts.push(this.parts.length)
      if ((elt.side & Mark.Open) && !elt.type.resolve && !isLinkStart(elt.type)) this.scopeOpeners.push(this.parts.length)
      if (elt.type.resolve && (elt.side == Mark.Open || elt.side == Mark.Close)) this.countOpener(elt.type, elt.side == Mark.Open)
      this.noteOpener(elt)
    }
    this.parts.push(elt)
    return elt.to
  }

  // Note the type of an opener that a search may look for below the
  // chunk searching.
  private noteOpener(delim: InlineDelimiter) {
    if ((delim.side & Mark.Open) && (delim.type.resolve || isLinkStart(delim.type))) this.openerTypes.add(delim.type)
  }

  // Count an opener of `type` in the chunk, or a closer, which closes
  // one such opener if the chunk has one open.
  private countOpener(type: DelimiterType, opens: boolean) {
    let open = this.chunkOpeners.get(type) || 0
    if (!opens && !open) return
    this.chunkOpeners.set(type, open + (opens ? 1 : -1))
    this.openInChunk += opens ? 1 : -1
  }

  // The index in `parts` of the innermost link or image start, or -1.
  private topLinkStart() {
    let starts = this.linkStarts
    while (starts.length) {
      let i = starts[starts.length - 1], part = this.parts[i]
      if (part instanceof InlineDelimiter && isLinkStart(part.type)) return i
      starts.pop()
      if (this.linkStartsInvalidBelow > starts.length) this.linkStartsInvalidBelow = starts.length
    }
    return -1
  }

  /// @internal
  /// The index in `parts` of the innermost link or image start, or -1.
  lastLinkStart() {
    let i = this.topLinkStart()
    this.read(Below.LinkStart, null, i)
    return i
  }

  /// @internal
  /// Mark every link start before the innermost one invalid: a link
  /// may not contain another. A chunk that does this does it to all the
  /// link starts below it, whichever they are.
  invalidateOuterLinkStarts() {
    let starts = this.linkStarts
    for (let k = this.linkStartsInvalidBelow; k < starts.length; k++) {
      let part = this.parts[starts[k]]
      if (part instanceof InlineDelimiter && part.type == LinkStart && part.side)
        this.parts[starts[k]] = new InlineDelimiter(LinkStart, part.from, part.to, Mark.None)
    }
    this.linkStartsInvalidBelow = starts.length
    this.invalidatesLinkStarts = true
  }

  /// Add a [delimiter](#DelimiterType) at this given position. `open`
  /// and `close` indicate whether this delimiter is opening, closing,
  /// or both. Returns the end of the delimiter, for convenient
  /// returning from [parse functions](#InlineParser.parse).
  addDelimiter(type: DelimiterType, from: number, to: number, open: boolean, close: boolean) {
    return this.append(new InlineDelimiter(type, from, to, (open ? Mark.Open : Mark.None) | (close ? Mark.Close : Mark.None)))
  }

  /// Returns true when there is an unmatched link or image opening
  /// token before the current position.
  get hasOpenLink() {
    return this.lastLinkStart() > -1
  }

  /// Add an inline element. Returns the end of the element.
  addElement(elt: Element) {
    return this.append(elt)
  }

  /// @internal
  /// Match the delimiters in the parts from index `from` on, and
  /// return the elements that gives.
  resolveMarkers(from: number) {
    let stack = new FrameStack(this.parser.nodeSet, this.parser.nodeTypeID), matcher = new Matcher(stack)
    // Only a long paragraph's parse seals chunks, and it expands those
    // past `from` before matching (see `expandChunks`).
    for (let i = from; i < this.parts.length; i++) matcher.add(this.parts[i] as Part)
    return stack.finish()
  }

  /// Find an opening delimiter of the given type. Returns `null` if
  /// no delimiter is found, or an index that can be passed to
  /// [`takeContent`](#InlineContext.takeContent) otherwise.
  findOpeningDelimiter(type: DelimiterType) {
    // Below the chunk being tokenized, only link starts and openers
    // matched at the end can be open (see `mayEndChunk`), so not
    // finding one of those depends on all the parts below.
    let below = !!type.resolve || isLinkStart(type)
    for (let i = this.parts.length - 1; i >= (below ? 0 : this.chunkPart); i--) {
      let part = this.parts[i]
      // A parse in one piece would see the openers such a chunk hides.
      // The parse starts over without them (see `tokenizeChunks`).
      if (part instanceof SealedChunk && part.hides.includes(type)) {
        this.looksUpMatched = true
        return null
      }
      if (part instanceof InlineDelimiter && part.type == type && (part.side & Mark.Open)) {
        // Found below the chunk while chunks are not sealed, the opener
        // may be one a sealed chunk would hide.
        if (type.resolve && i < this.chunkPart && !this.seal) this.looksUpMatched = true
        this.read(Below.Opener, type, i)
        this.useOpener(i)
        return i
      }
    }
    if (below) this.read(Below.Opener, type, -1)
    return null
  }

  /// Remove all inline elements and delimiters starting from the
  /// given index (which you should get from
  /// [`findOpeningDelimiter`](#InlineContext.findOpeningDelimiter),
  /// resolve delimiters inside of them, and return them as an array
  /// of elements.
  takeContent(startIndex: number) {
    this.useOpener(startIndex)
    this.expandChunks(startIndex)
    let content = this.resolveMarkers(startIndex)
    this.parts.length = startIndex
    return content
  }

  /// Return the delimiter at the given index. Mostly useful to get
  /// additional info out of a delimiter index returned by
  /// [`findOpeningDelimiter`](#InlineContext.findOpeningDelimiter).
  /// Returns null if there is no delimiter at this index.
  getDelimiterAt(index: number): {from: number, to: number, type: DelimiterType} | null {
    this.useOpener(index)
    let part = this.parts[index]
    return part instanceof InlineDelimiter ? part : null
  }

  // Put the tokens of each sealed chunk from index `from` on back in
  // its place, so that content taken from there is matched as in a
  // parse in one piece. The parts after `from` are about to be cut, so
  // moving them is safe.
  private expandChunks(from: number) {
    for (let i = from; i < this.parts.length; i++) {
      let part = this.parts[i]
      if (!(part instanceof SealedChunk)) continue
      let tokens = part.tokens()
      this.parts.splice(i, 1, ...tokens)
      i += tokens.length - 1
    }
  }

  /// Skip space after the given (document) position, returning either
  /// the position of the next non-space character or the end of the
  /// section.
  skipSpace(from: number) {
    let pos = skipSpace(this.src, from - this.rawOffset) + this.rawOffset
    this.markRead(from, pos + 1)
    return pos
  }

  /// Create an [`Element`](#Element) for a syntax node.
  elt(type: string, from: number, to: number, children?: readonly Element[]): Element
  elt(tree: Tree, at: number): Element
  elt(type: string | Tree, from: number, to?: number, children?: readonly Element[]): Element {
    if (typeof type == "string") return elt(this.parser.getNodeType(type), from, to!, children)
    return new TreeElement(type, from)
  }

  /// @internal
  /// Start a chunk at `pos`, after the parts so far, with nothing read.
  startChunk(pos: number) {
    this.chunkStart = this.readFrom = this.readTo = pos
    this.chunkPart = this.parts.length
    this.reached = -1
    this.invalidatesLinkStarts = this.joinedSealed = false
    this.reads = []
    this.chunkOpeners.clear()
    this.openInChunk = 0
  }

  /// @internal
  /// Note that a decision depends on the part at index `i`.
  useOpener(i: number) {
    if (i < this.chunkPart && (this.reached < 0 || i < this.reached)) this.reached = i
  }

  /// @internal
  /// Join the chunks at the end of `chunks` that the last step reached
  /// into to the chunk being tokenized.
  joinReached(chunks: ParsedChunk[]) {
    if (this.reached < 0) return
    while (chunks.length && this.reached > -1 && this.reached < this.chunkPart) this.join(chunks.pop()!)
    this.reached = -1
  }

  // Make the chunk before the one being tokenized part of it.
  private join(chunk: ParsedChunk) {
    this.chunkStart = chunk.from
    this.chunkPart = chunk.part
    this.markRead(chunk.readFrom, chunk.readTo)
    for (let read of chunk.reads) addRead(this.reads, read)
    if (chunk.invalidatesLinkStarts) this.invalidatesLinkStarts = true
    if (chunk.holdsSealed) this.joinedSealed = true
  }

  /// @internal
  /// Whether the chunk may end at `pos`: at a word boundary, with no
  /// opener open that an inline parser would look up only above the
  /// chunk.
  mayEndChunk(pos: number) {
    let before = this.src.charCodeAt(pos - this.rawOffset - 1)
    if (before != 10 /* '\n' */ && !(before == 32 && this.src.charCodeAt(pos - this.rawOffset) > 32)) return false
    return !this.scopeOpenerOpen()
  }

  /// @internal
  /// Whether an opener that an inline parser would look up only above
  /// the chunk is open.
  scopeOpenerOpen() {
    for (let list = this.scopeOpeners; this.firstScopeOpener < list.length; this.firstScopeOpener++) {
      let part = this.parts[list[this.firstScopeOpener]]
      if (part instanceof InlineDelimiter && (part.side & Mark.Open)) return true
    }
    return false
  }

  /// @internal
  /// Whether the chunk is long enough to end at `pos`. Past `ChunkSize`
  /// it waits for a place where it holds no open link start and no
  /// opener that a closer in it didn't close, so emphasis rarely crosses
  /// its end and its matched nodes can stand for its tokens. Past twice
  /// that, it ends anyway.
  longEnough(pos: number) {
    let length = pos - this.chunkStart
    if (length < ChunkSize) return false
    return length >= 2 * ChunkSize || this.openInChunk == 0 && this.topLinkStart() < this.chunkPart
  }

  /// @internal
  /// End the chunk at `pos`. When nothing later in tokenizing can reach
  /// its parts, it is sealed: one part stands for them all. Only a link
  /// start, even one a nested link made invalid, can be reached from a
  /// later chunk, by a `]`: an opener an extension looks up only above
  /// its chunk can't be open here (see `mayEndChunk`), and a lookup of
  /// one matched at the end that finds a sealed chunk starts the parse
  /// over without sealing.
  endChunk(pos: number): ParsedChunk {
    let start = this.chunkStart, part = this.chunkPart, sealing = this.sealing()
    let sealed = sealing && !this.holdsLinkStart(part)
    if (sealed) this.sealFrom(part, start)
    return {from: start, to: pos, part, readFrom: this.readFrom, readTo: this.readTo,
            reads: readsBelow(this.reads, part), invalidatesLinkStarts: this.invalidatesLinkStarts,
            tokens: this.parts.slice(part), base: start, sealed, holdsSealed: sealed || this.joinedSealed,
            keptForLookups: !sealing, old: null}
  }

  // Whether chunks may be sealed: not once an inline parser looked up
  // an opener matched at the end.
  private sealing() { return this.seal && !this.looksUpMatched }

  // Whether the parts from index `from` on hold a link start.
  private holdsLinkStart(from: number) {
    for (let i = from; i < this.parts.length; i++) {
      let part = this.parts[i]
      if (part instanceof InlineDelimiter && isLinkStart(part.type)) return true
    }
    return false
  }

  // Replace the parts from index `part` on, which start at `start`, by
  // one sealed chunk.
  private sealFrom(part: number, start: number) {
    let sealed = SealedChunk.of(this.parts.slice(part), start)
    this.parts.length = part
    this.parts.push(sealed)
    while (this.scopeOpeners.length && this.scopeOpeners[this.scopeOpeners.length - 1] >= part) this.scopeOpeners.pop()
    this.firstScopeOpener = Math.min(this.firstScopeOpener, this.scopeOpeners.length)
    this.holdsSealed = true
  }

  // Record that the parse asked `what` (of `type`) about the parts and
  // got the part at index `at`, or none when it is -1.
  private read(what: Below, type: DelimiterType | null, at: number) {
    addRead(this.reads, {what, type, found: at > -1, at})
  }

  // The index of the part that answers `read` for the parts so far, or
  // -1 when none does. `top` is the innermost link start. Openers are
  // only known by type, which may lie as low as the first part.
  private answer(read: BelowRead, top: number) {
    return read.what == Below.Opener ? (this.openerTypes.has(read.type!) ? 0 : -1) : top
  }

  /// @internal
  /// Take the old token chunk `usable` as the chunk starting here, when
  /// what its parse asked about the parts below still has the same
  /// answers: add its tokens, moved to their new place, after doing to
  /// the link starts below what it did. Tokenizing its text would give
  /// the same parts, since its parse read only text an edit left alone.
  /// Returns the chunk, or null.
  take(usable: UsableChunk): ParsedChunk | null {
    let {chunk, from} = usable, top = this.topLinkStart()
    // Only this parser stores token chunks, so their reads name its types.
    let reads: PartRead[] = []
    for (let read of chunk.reads as readonly BelowRead[]) {
      let at = this.answer(read, top)
      if ((at > -1) != read.found) return null
      reads.push({what: read.what, type: read.type, found: read.found, at})
    }
    if (chunk.holdsSealed && !this.seal) return null
    if (chunk.holdsSealed) this.holdsSealed = true
    if (chunk.invalidatesLinkStarts) this.invalidateOuterLinkStarts()
    // Only this parser stores token chunks, so their tokens are parts.
    let by = from - chunk.base, part = this.parts.length, to = from + chunk.length, tokens = chunk.tokens as readonly ChunkPart[]
    for (let token of tokens) {
      if (token instanceof InlineDelimiter) {
        if (isLinkStart(token.type)) this.linkStarts.push(this.parts.length)
        this.noteOpener(token)
      } else if (token instanceof SealedChunk) {
        for (let type of token.hides) this.openerTypes.add(type)
      }
      this.parts.push(token && by ? token.shifted(by) : token)
    }
    let taken: ParsedChunk = {
      from, to, part, readFrom: from - chunk.back, readTo: from + chunk.ahead, reads,
      invalidatesLinkStarts: chunk.invalidatesLinkStarts, tokens, base: chunk.base,
      sealed: chunk.sealed, holdsSealed: chunk.holdsSealed, keptForLookups: chunk.keptForLookups, old: usable
    }
    // A chunk that wasn't sealed only because of a lookup that is gone
    // may be sealed now.
    if (chunk.keptForLookups && this.sealing() && !this.holdsLinkStart(part)) {
      this.sealFrom(part, from)
      taken = {...taken, tokens: this.parts.slice(part), base: from, sealed: true, holdsSealed: true,
               keptForLookups: false, old: null}
    }
    return taken
  }

  /// The opening delimiter type used by the standard link parser.
  static linkStart = LinkStart

  /// Opening delimiter type used for standard images.
  static imageStart = ImageStart

  /// The delimiter type used for `*` emphasis notation.
  static emphasisAsterisk = EmphasisAsterisk

  /// Delimiter type for `_` emphasis notation.
  static emphasisUnderscore = EmphasisUnderscore
}
