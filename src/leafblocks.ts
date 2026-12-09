import type {BlockContext} from "./blockcontext"
import {setextUnderline} from "./blockstarts"
import type {LeafBlockParser} from "./config"
import {type Element, elt} from "./elements"
import {type Line, skipSpace, space} from "./line"
import {parseLinkLabel, parseLinkTitle, parseURL, unescapedAfter} from "./links"
import {Type} from "./nodetypes"
import type {OldParagraph} from "./paragraphreuse"

// Paragraph-like leaf blocks, and the leaf parsers that watch them:
// link reference definitions and setext headings.

/// Data structure used to accumulate a block's content during [leaf
/// block parsing](#BlockParser.leaf).
export class LeafBlock {
  /// @internal
  marks: Element[] = []
  /// The block parsers active for this block.
  parsers: LeafBlockParser[] = []
  /// @internal
  /// The key of the leaf parsers' state once it stops changing.
  settled: string | null = null
  /// @internal
  /// The old version of the block, once looked up.
  old: OldParagraph | null | undefined = undefined
  /// @internal
  /// Whether the block holds the rest of a paragraph after a link
  /// reference definition.
  rest = false
  /// @internal
  /// The link reference definitions the paragraph began with, when the
  /// block holds the rest of it. They are added with the block, unless
  /// a table header ends the paragraph first, which makes them text.
  held: HeldDefinitions | null = null
  /// @internal
  /// The leaf holding the paragraph's lines before a link reference
  /// definition ended, when this one holds the lines after it.
  previous: LeafBlock | null = null

  /// @internal
  constructor(
    /// The start position of the block.
    readonly start: number,
    /// The block's text content.
    public content: string
  ) {}
}

// Link reference definitions waiting for the end of their paragraph,
// with the paragraph's text and marks up to the block after them.
export interface HeldDefinitions {
  from: number
  content: string
  marks: Element[]
  // Each definition's own leaf, with the marks inside it, and the
  // marks between it and the next.
  definitions: {leaf: LeafBlock, elt: Element, after: Element[]}[]
}

// Hold the definition `elt` that the leaf starts with until its
// paragraph ends. The paragraph's text goes on at `start` in the
// leaf's content, or on the next line when that is past its end.
export function holdDefinition(leaf: LeafBlock, elt: Element, start: number): HeldDefinitions {
  let {marks} = leaf, i = 0, j
  while (i < marks.length && marks[i].to <= elt.to) i++
  for (j = i; j < marks.length && marks[j].to <= leaf.start + start; j++) {}
  let after = marks.slice(i, j)
  let held = leaf.held || {from: leaf.start, content: "", marks: [], definitions: []}
  held.content += leaf.content.slice(0, start) + (start > leaf.content.length ? "\n" : "")
  for (let k = 0; k < j; k++) held.marks.push(marks[k])
  held.definitions.push({leaf, elt, after})
  leaf.marks = marks.slice(0, i)
  leaf.held = null
  return held
}

const enum RefStage { Failed = -1, Start, Label, Link, Title }

// This implements a state machine that incrementally parses link references. At each
// next line, it looks ahead to see if the line continues the reference or not. If it
// doesn't and a valid link is available ending before that line, it finishes that.
// Similarly, on `finish` (when the leaf is terminated by external circumstances), it
// creates a link reference if there's a valid reference up to the current point.
// It fails as soon as no later line can make the reference valid, and while a
// title is open it looks only at each new line until one can close it, so the
// lines of a long paragraph are each read a bounded number of times.
export class LinkReferenceParser implements LeafBlockParser {
  stage = RefStage.Start
  elts: Element[] = []
  pos = 0
  start: number
  // The character that closes the open title, or -1.
  titleCloser = -1
  // While a title that starts on a line after the URL is open, the
  // content length at the end of the URL's line, where the reference
  // ends if the title doesn't close validly. Otherwise -1.
  fallback = -1
  // The leaf holding the rest of the paragraph once the reference ended
  // before the lines its title was read from.
  rest: LeafBlock | null = null
  // The definitions held for the paragraph once the reference ended at
  // the end of the lines read.
  held: HeldDefinitions | null = null

  constructor(leaf: LeafBlock) {
    this.start = leaf.start
    this.advance(leaf.content)
  }

  nextLine(cx: BlockContext, line: Line, leaf: LeafBlock) {
    if (this.stage == RefStage.Failed) return false
    let text = line.scrub()
    if (this.titleCloser > -1 && unescapedAfter(text, this.titleCloser, 0) < 0)
      return this.fallback > -1 && setextUnderline(cx, line) > -1 && this.completeBefore(cx, leaf, this.fallback)
    let content = leaf.content + "\n" + text
    let finish = this.advance(content)
    if (finish < 0 || finish == content.length) return false
    if (finish < leaf.content.length) return this.completeBefore(cx, leaf, finish)
    this.held = holdDefinition(leaf, this.reference(finish), leaf.content.length + 1)
    return true
  }

  settledKey() { return this.stage == RefStage.Failed ? "" : null }

  finish(cx: BlockContext, leaf: LeafBlock) {
    if ((this.stage == RefStage.Link || this.stage == RefStage.Title) && skipSpace(leaf.content, this.pos) == leaf.content.length)
      return this.complete(cx, leaf, leaf.content.length)
    if (this.fallback < 0) return false
    this.completeBefore(cx, leaf, this.fallback)
    cx.finishLeaf(this.rest!)
    return true
  }

  complete(cx: BlockContext, leaf: LeafBlock, len: number) {
    cx.addLeafElement(leaf, this.reference(len))
    return true
  }

  // End the reference at `len`, before lines of the leaf that then
  // start the rest of the paragraph.
  completeBefore(cx: BlockContext, leaf: LeafBlock, len: number) {
    this.rest = cx.splitLeaf(leaf, this.reference(len))
    return true
  }

  reference(len: number) {
    return elt(Type.LinkReference, this.start, this.start + len, this.elts)
  }

  nextStage(elt: Element | null | false) {
    if (elt) {
      this.pos = elt.to - this.start
      this.elts.push(elt)
      this.stage++
      return true
    }
    if (elt === false) this.stage = RefStage.Failed
    return false
  }

  advance(content: string) {
    for (;;) {
      if (this.stage == RefStage.Failed) {
        return -1
      } else if (this.stage == RefStage.Start) {
        if (!this.nextStage(parseLinkLabel(content, this.pos, this.start, true))) return -1
        if (content.charCodeAt(this.pos) != 58 /* ':' */) return this.stage = RefStage.Failed
        this.elts.push(elt(Type.LinkMark, this.pos + this.start, this.pos + this.start + 1))
        this.pos++
      } else if (this.stage == RefStage.Label) {
        if (!this.nextStage(parseURL(content, skipSpace(content, this.pos), this.start))) return -1
      } else if (this.stage == RefStage.Link) {
        this.titleCloser = this.fallback = -1
        let skip = skipSpace(content, this.pos), title: Element | null | false = false
        if (skip > this.pos) {
          title = parseLinkTitle(content, skip, this.start)
          if (title) {
            let titleEnd = lineEnd(content, title.to - this.start)
            if (titleEnd > 0) {
              this.nextStage(title)
              return titleEnd < content.length ? titleEnd : -1
            }
          }
        }
        // Without a title, the reference ends at the URL's line, when
        // only space follows the URL there. A title still open may
        // close on a later line and end it there instead.
        let end = lineEnd(content, this.pos)
        if (title === null) {
          let open = content.charCodeAt(skip)
          this.titleCloser = open == 40 /* '(' */ ? 41 /* ')' */ : open
          this.fallback = end
          return -1
        }
        if (end > -1) return end < content.length ? end : -1
        this.stage = RefStage.Failed
        return -1
      } else { // RefStage.Title
        return lineEnd(content, this.pos)
      }
    }
  }
}

function lineEnd(text: string, pos: number) {
  for (; pos < text.length; pos++) {
    let next = text.charCodeAt(pos)
    if (next == 10) break
    if (!space(next)) return -1
  }
  return pos
}

/// @internal
/// Whether the leaf's heading parser reads the line as its underline,
/// which ends the paragraph as a heading.
export function underlinesLeaf(cx: BlockContext, line: Line, leaf: LeafBlock) {
  return leaf.parsers.some(p => p instanceof SetextHeadingParser) && setextUnderline(cx, line) > -1
}

class SetextHeadingParser implements LeafBlockParser {
  nextLine(cx: BlockContext, line: Line, leaf: LeafBlock) {
    let underline = setextUnderline(cx, line)
    let next = line.next
    if (underline < 0) return false
    let underlineMark = elt(Type.HeaderMark, cx.lineStart + line.pos, cx.lineStart + underline)
    for (let m of line.markers) leaf.marks.push(m)
    cx.nextLine()
    cx.addLeafElement(leaf, elt(next == 61 ? Type.SetextHeading1 : Type.SetextHeading2, leaf.start, cx.prevLineEnd(), [
      ...cx.parser.parseInline(leaf.content, leaf.start),
      underlineMark
    ]))
    return true
  }

  finish() {
    return false
  }

  settledKey() { return "s" }
}

export const DefaultLeafBlocks: {[name: string]: (cx: BlockContext, leaf: LeafBlock) => LeafBlockParser | null} = {
  LinkReference(_, leaf) { return leaf.content.charCodeAt(0) == 91 /* '[' */ ? new LinkReferenceParser(leaf) : null },
  SetextHeading() { return new SetextHeadingParser }
}

// A leaf ended by a table header, which reads as paragraph text: the
// link reference definitions its paragraph began with are text too.
export function paragraphText(leaf: LeafBlock) {
  let {held} = leaf
  if (!held) {
    leaf.parsers = leaf.parsers.filter(p => !(p instanceof LinkReferenceParser))
    return leaf
  }
  let text = new LeafBlock(held.from, held.content + leaf.content)
  text.marks = held.marks.concat(leaf.marks)
  text.rest = held.definitions[0].leaf.rest
  return text
}

// The key naming a leaf's parsers when none of them will change state
// again, or null.
export function settledKey(leaf: LeafBlock) {
  let parts: string[] = []
  for (let parser of leaf.parsers) {
    let part = parser.settledKey ? parser.settledKey() : null
    if (part == null) return null
    parts.push(part)
  }
  return parts.join(" ")
}
