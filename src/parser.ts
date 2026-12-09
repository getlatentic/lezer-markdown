import {Input, NodeProp, NodeSet, NodeType, ParseWrapper, Parser, PartialParse, TreeFragment} from "@lezer/common"
import {Tag, styleTags} from "@lezer/highlight"
import {BlockContext} from "./blockcontext"
import {lineLocalEnds} from "./blocks"
import type {CompositeBlock} from "./blocktree"
import {type BelowRead, MinChunk, type ParsedChunk, chunkParts} from "./chunks"
import type {BlockResult, LeafBlockParser, MarkdownConfig, MarkdownExtension, NodeSpec} from "./config"
import {none} from "./elements"
import {FrameStack} from "./emphasis"
import {InlineContext} from "./inlinecontext"
import {InlineDispatch} from "./inlinedispatch"
import {DefaultLeafBlocks, type LeafBlock} from "./leafblocks"
import type {Line} from "./line"
import {type MatchMemo, matchChunk} from "./matchmemo"
import {Type} from "./nodetypes"
import type {ReusableChunks, TokenChunk} from "./paragraphreuse"
import {SealedChunk} from "./sealed"

// The parser: its configuration, and the inline parse of a section or
// of a long paragraph in chunks.

// Parsers expect sorted ranges that don't overlap. Ranges that overlap
// or come out of order would send the line reader back over text it
// already read, so they are parsed as their union.
function unionOfRanges(ranges: readonly {from: number, to: number}[]) {
  let ordered = true
  for (let i = 1; i < ranges.length && ordered; i++) ordered = ranges[i].from >= ranges[i - 1].to
  if (ordered) return ranges
  let sorted = ranges.slice().sort((a, b) => a.from - b.from), union = [{from: sorted[0].from, to: sorted[0].to}]
  for (let i = 1; i < sorted.length; i++) {
    let last = union[union.length - 1], range = sorted[i]
    if (range.from < last.to) last.to = Math.max(last.to, range.to)
    else union.push({from: range.from, to: range.to})
  }
  return union
}

/// A Markdown parser configuration.
export class MarkdownParser extends Parser {
  /// @internal
  nodeTypes: {[name: string]: number} = Object.create(null)

  /// @internal
  constructor(
    /// The parser's syntax [node
    /// types](https://lezer.codemirror.net/docs/ref/#common.NodeSet).
    readonly nodeSet: NodeSet,
    /// @internal
    readonly blockParsers: readonly (((cx: BlockContext, line: Line) => BlockResult) | undefined)[],
    /// @internal
    readonly leafBlockParsers: readonly (((cx: BlockContext, leaf: LeafBlock) => LeafBlockParser | null) | undefined)[],
    /// @internal
    readonly blockNames: readonly string[],
    /// @internal
    readonly endLeafBlock: readonly ((cx: BlockContext, line: Line, leaf: LeafBlock) => boolean)[],
    /// @internal
    readonly skipContextMarkup: {readonly [type: number]: (bl: CompositeBlock, cx: BlockContext, line: Line) => boolean},
    /// @internal
    readonly inlineParsers: readonly (((cx: InlineContext, next: number, pos: number) => number) | undefined)[],
    /// @internal
    readonly inlineNames: readonly string[],
    /// @internal
    readonly wrappers: readonly ParseWrapper[]
  ) {
    super()
    for (let t of nodeSet.types) this.nodeTypes[t.name] = t.id
    this.linesLocal = endLeafBlock.every(f => lineLocalEnds.has(f))
    this.setextHeadings = leafBlockParsers.indexOf(DefaultLeafBlocks.SetextHeading) > -1
    this.inlineDispatch = new InlineDispatch(inlineParsers)
  }

  /// @internal
  /// The inline parsers to try at each character.
  private readonly inlineDispatch: InlineDispatch

  /// @internal
  /// Whether every end-of-leaf check is line-local.
  readonly linesLocal: boolean

  /// @internal
  /// Whether the built-in setext heading parser is on, which makes a
  /// `---` line under a paragraph an underline rather than a rule.
  readonly setextHeadings: boolean

  createParse(input: Input, fragments: readonly TreeFragment[], ranges: readonly {from: number, to: number}[]): PartialParse {
    ranges = unionOfRanges(ranges)
    let parse: PartialParse = new BlockContext(this, input, fragments, ranges)
    for (let w of this.wrappers) parse = w(parse, input, fragments, ranges)
    return parse
  }

  /// Reconfigure the parser.
  configure(spec: MarkdownExtension) {
    let config = resolveConfig(spec)
    if (!config) return this
    let {nodeSet, skipContextMarkup} = this
    let blockParsers = this.blockParsers.slice(), leafBlockParsers = this.leafBlockParsers.slice(),
        blockNames = this.blockNames.slice(), inlineParsers = this.inlineParsers.slice(),
        inlineNames = this.inlineNames.slice(), endLeafBlock = this.endLeafBlock.slice(),
        wrappers = this.wrappers

    if (nonEmpty(config.defineNodes)) {
      skipContextMarkup = Object.assign({}, skipContextMarkup)
      let nodeTypes = nodeSet.types.slice(), styles: {[selector: string]: Tag | readonly Tag[]} | undefined
      for (let s of config.defineNodes) {
        let {name, block, composite, style} = typeof s == "string" ? {name: s} as NodeSpec : s
        if (nodeTypes.some(t => t.name == name)) continue
        if (composite) (skipContextMarkup as any)[nodeTypes.length] =
          (bl: CompositeBlock, cx: BlockContext, line: Line) => composite!(cx, line, bl.value)
        let id = nodeTypes.length
        let group = composite ? ["Block", "BlockContext"] : !block ? undefined
          : id >= Type.ATXHeading1 && id <= Type.SetextHeading2 ? ["Block", "LeafBlock", "Heading"] : ["Block", "LeafBlock"]
        nodeTypes.push(NodeType.define({
          id,
          name,
          props: group && [[NodeProp.group, group]]
        }))
        if (style) {
          if (!styles) styles = {}
          if (Array.isArray(style) || style instanceof Tag) styles[name] = style
          else Object.assign(styles, style)
        }
      }
      nodeSet = new NodeSet(nodeTypes)
      if (styles) nodeSet = nodeSet.extend(styleTags(styles))
    }

    if (nonEmpty(config.props)) nodeSet = nodeSet.extend(...config.props)

    if (nonEmpty(config.remove)) {
      for (let rm of config.remove) {
        let block = this.blockNames.indexOf(rm), inline = this.inlineNames.indexOf(rm)
        if (block > -1) blockParsers[block] = leafBlockParsers[block] = undefined
        if (inline > -1) inlineParsers[inline] = undefined
      }
    }

    if (nonEmpty(config.parseBlock)) {
      for (let spec of config.parseBlock) {
        let found = blockNames.indexOf(spec.name)
        if (found > -1) {
          blockParsers[found] = spec.parse
          leafBlockParsers[found] = spec.leaf
        } else {
          let pos = spec.before ? findName(blockNames, spec.before)
            : spec.after ? findName(blockNames, spec.after) + 1 : blockNames.length - 1
          blockParsers.splice(pos, 0, spec.parse)
          leafBlockParsers.splice(pos, 0, spec.leaf)
          blockNames.splice(pos, 0, spec.name)
        }
        if (spec.endLeaf) endLeafBlock.push(spec.endLeaf)
      }
    }

    if (nonEmpty(config.parseInline)) {
      for (let spec of config.parseInline) {
        let found = inlineNames.indexOf(spec.name)
        if (found > -1) {
          inlineParsers[found] = spec.parse
        } else {
          let pos = spec.before ? findName(inlineNames, spec.before)
            : spec.after ? findName(inlineNames, spec.after) + 1 : inlineNames.length - 1
          inlineParsers.splice(pos, 0, spec.parse)
          inlineNames.splice(pos, 0, spec.name)
        }
      }
    }

    if (config.wrap) wrappers = wrappers.concat(config.wrap)

    return new MarkdownParser(nodeSet,
                              blockParsers, leafBlockParsers, blockNames,
                              endLeafBlock, skipContextMarkup,
                              inlineParsers, inlineNames, wrappers)
  }

  /// @internal
  getNodeType(name: string) {
    let found = this.nodeTypes[name]
    if (found == null) throw new RangeError(`Unknown node type '${name}'`)
    return found
  }

  /// @internal
  /// `getNodeType`, bound to this parser.
  readonly nodeTypeID = (name: string) => this.getNodeType(name)

  /// Parse the given piece of inline text at the given offset,
  /// returning an array of [`Element`](#Element) objects representing
  /// the inline content.
  parseInline(text: string, offset: number) {
    let cx = new InlineContext(this, text, offset)
    for (let pos = offset; pos < cx.textEnd;) pos = this.inlineStep(cx, pos)
    return cx.resolveMarkers(0)
  }

  // Run the inline parsers at `pos`, returning where the next step
  // starts.
  private inlineStep(cx: InlineContext, pos: number) {
    let next = cx.char(pos)
    for (let token of this.inlineDispatch.at(next)) {
      let result = token(cx, next, pos)
      if (result >= 0) return result
    }
    cx.textStepAt = pos
    return pos + 1
  }

  /// @internal
  /// Parse a long paragraph's inline content in chunks (see
  /// `paragraphreuse.ts`), taking the token chunks of its old version
  /// that still hold. Tokenizing runs left to right over one list of
  /// parts, as `parseInline` does, so a closing bracket or an extension
  /// can reach the parts of an earlier chunk. That joins the chunks from
  /// the one holding the part on, without parsing them again. A chunk
  /// ends at a word boundary where an old chunk that holds starts, or
  /// once it is long enough (see `InlineContext.longEnough`), and is
  /// sealed when nothing later in tokenizing can reach its parts (see
  /// `InlineContext.endChunk`). Delimiters are then matched chunk by
  /// chunk over one stack (see `matchmemo.ts`). Returns the elements,
  /// the chunks to store, and whether an inline parser looked up an
  /// opener matched at the end.
  parseInlineChunks(text: string, offset: number, old: ReusableChunks | null) {
    // Such a lookup needs the tokens of every chunk below it, so the
    // parse starts over keeping them when it finds a sealed chunk.
    let seal = !(old && old.looksUpMatched)
    for (;;) {
      let cx = new InlineContext(this, text, offset)
      cx.seal = seal
      let chunks = this.tokenizeChunks(cx, old)
      if (chunks) return {...this.matchChunks(cx, chunks), looksUpMatched: cx.looksUpMatched}
      seal = false
      if (old) old.rewind()
    }
  }

  // Match the delimiters of a paragraph's chunks in order over one
  // stack, replaying what matching a sealed chunk taken from the old
  // parse did when what it read below still holds.
  private matchChunks(cx: InlineContext, chunks: readonly ParsedChunk[]) {
    let stack = new FrameStack(this.nodeSet, this.nodeTypeID), stored: TokenChunk[] = []
    for (let i = 0; i < chunks.length; i++) {
      let chunk = chunks[i], end = i + 1 < chunks.length ? chunks[i + 1].part : cx.parts.length
      let memo = chunk.sealed && chunk.old ? chunk.old.chunk.match as MatchMemo | null : null
      let match = matchChunk(stack, () => chunkParts(cx.parts, chunk.part, end), chunk.from, memo, chunk.sealed)
      // A sealed chunk matched in this parse is kept packed. One whose
      // matching did not depend on what is below keeps what matching
      // gave in place of its tokens, which the paragraph's tree shares.
      let tokens = chunk.tokens, base = chunk.base, part = cx.parts[chunk.part]
      if (match && match != memo && part instanceof SealedChunk) {
        let settled = match.settled()
        tokens = [settled ? part.settle(settled, chunk.from) : part.packed(this.nodeSet)]
        base = chunk.from
      }
      stored.push({
        from: chunk.from - cx.rawOffset, length: chunk.to - chunk.from,
        back: chunk.from - chunk.readFrom, ahead: chunk.readTo - chunk.from,
        reads: chunk.reads.map(({what, type, found}): BelowRead => ({what, type, found})),
        invalidatesLinkStarts: chunk.invalidatesLinkStarts, tokens, base,
        sealed: chunk.sealed, holdsSealed: chunk.holdsSealed, keptForLookups: chunk.keptForLookups, match
      })
    }
    return {elements: stack.finish(), chunks: stored}
  }

  // The chunks of the paragraph `cx` parses, or null when an inline
  // parser looked up an opener matched at the end after a chunk was
  // sealed.
  private tokenizeChunks(cx: InlineContext, old: ReusableChunks | null) {
    let chunks: ParsedChunk[] = [], pos = cx.rawOffset, end = cx.textEnd
    cx.startChunk(pos)
    for (;;) {
      let usable = pos == cx.chunkStart && old ? old.at(pos) : null
      let taken = usable && cx.take(usable)
      if (taken) {
        chunks.push(taken)
        cx.startChunk(pos = taken.to)
        continue
      }
      if (pos >= end) break
      pos = this.inlineStep(cx, pos)
      if (cx.looksUpMatched && cx.seal) {
        if (cx.holdsSealed) return null
        cx.seal = false
      }
      cx.joinReached(chunks)
      if (pos >= end) break
      // `old.at` only moves forward, and `pos` only grows until a
      // restart rewinds it. A chunk long enough to end runs on to an
      // old chunk that starts just after, so the text before that
      // doesn't become a chunk of its own. The length test comes before
      // the boundary test, which reads text.
      let atOld = !!old && !!old.at(pos)
      if ((atOld || cx.longEnough(pos) && !(old && old.startsBefore(pos, pos + MinChunk))) && cx.mayEndChunk(pos)) {
        chunks.push(cx.endChunk(pos))
        cx.startChunk(pos)
      }
    }
    // The last chunk ends with the paragraph, whatever is open. Taken
    // later as a chunk the paragraph goes on after, it would hide an
    // open opener from the closers after it.
    if (cx.scopeOpenerOpen()) cx.markRead(end, end + 1)
    if (pos > cx.chunkStart) chunks.push(cx.endChunk(pos))
    return chunks
  }
}

function nonEmpty<T>(a: undefined | readonly T[]): a is readonly T[] {
  return a != null && a.length > 0
}

function resolveConfig(spec: MarkdownExtension): MarkdownConfig | null {
  if (!Array.isArray(spec)) return spec as MarkdownConfig
  if (spec.length == 0) return null
  let conf = resolveConfig(spec[0])
  if (spec.length == 1) return conf
  let rest = resolveConfig(spec.slice(1))
  if (!rest || !conf) return conf || rest
  let conc: <T>(a: readonly T[] | undefined, b: readonly T[] | undefined) => readonly T[] =
    (a, b) => (a || none).concat(b || none)
  let wrapA = conf.wrap, wrapB = rest.wrap
  return {
    props: conc(conf.props, rest.props),
    defineNodes: conc(conf.defineNodes, rest.defineNodes),
    parseBlock: conc(conf.parseBlock, rest.parseBlock),
    parseInline: conc(conf.parseInline, rest.parseInline),
    remove: conc(conf.remove, rest.remove),
    wrap: !wrapA ? wrapB : !wrapB ? wrapA :
      (inner, input, fragments, ranges) => wrapA!(wrapB!(inner, input, fragments, ranges), input, fragments, ranges)
  }
}

function findName(names: readonly string[], name: string) {
  let found = names.indexOf(name)
  if (found < 0) throw new RangeError(`Position specified relative to unknown parser ${name}`)
  return found
}
