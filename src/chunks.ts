import type {DelimiterType, Part} from "./elements"
import type {UsableChunk} from "./paragraphreuse"
import {SealedChunk} from "./sealed"

// The chunks a long paragraph's inline parse is split into, and what
// a chunk's parse asks about the parts below it.

// A paragraph's inline content is split into chunks of at least this
// many characters once it holds four of them. Smaller chunks reparse
// less around an edit and cost more nodes.
// A chunk that ends within `MinChunk` of an old chunk start runs on to it.
export const ChunkSize = 2048, ChunkedFrom = 4 * ChunkSize, MinChunk = ChunkSize / 4

// What a parse can ask about the parts below the chunk it tokenizes,
// besides using one of them: whether an opener of a type is open, and
// whether a link start is.
export const enum Below { Opener, LinkStart }

export interface BelowRead {
  readonly what: Below
  readonly type: DelimiterType | null
  readonly found: boolean
}

// A read with the index of the part that answered it, or -1.
export interface PartRead extends BelowRead {
  readonly at: number
}

// Add `read` to `reads`, which hold one entry per question and answer:
// the one with the lowest index, which stays a read below a chunk the
// longest.
export function addRead(reads: PartRead[], read: PartRead) {
  for (let i = 0; i < reads.length; i++) {
    let r = reads[i]
    if (r.what != read.what || r.type != read.type || r.found != read.found) continue
    if (read.at < r.at) reads[i] = read
    return
  }
  reads.push(read)
}

// The reads a part from index `part` on didn't answer: what a chunk
// starting there depends on below it.
export function readsBelow(reads: readonly PartRead[], part: number) {
  return reads.filter(read => read.at < part)
}

// A chunk of a long paragraph as this parse tokenized or took it, with
// the state the reuse of its tokens depends on (see `TokenChunk`).
export interface ParsedChunk {
  readonly from: number
  readonly to: number
  // The index in the parse's parts of its first token.
  readonly part: number
  // The span of text its parse read, as `InlineContext` records it.
  readonly readFrom: number
  readonly readTo: number
  // What its parse asked about the parts below it.
  readonly reads: readonly PartRead[]
  readonly invalidatesLinkStarts: boolean
  readonly tokens: readonly ChunkPart[]
  readonly base: number
  // Whether its tokens are one sealed chunk, and whether they hold one,
  // its own or one of a chunk joined to it.
  readonly sealed: boolean
  readonly holdsSealed: boolean
  readonly keptForLookups: boolean
  // The old chunk it was taken from, if any.
  readonly old: UsableChunk | null
}

// The parts from index `from` to `to`, sealed chunks among them
// replaced by theirs.
export function chunkParts(parts: readonly ChunkPart[], from: number, to: number) {
  let out: Part[] = []
  for (let i = from; i < to; i++) {
    let part = parts[i]
    if (part instanceof SealedChunk) for (let inner of part.parts()) out.push(inner)
    else out.push(part)
  }
  return out
}

// A part of the parts of a long paragraph's inline parse.
export type ChunkPart = Part | SealedChunk
