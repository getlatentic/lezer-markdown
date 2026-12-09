import {type Element, EmphasisAsterisk, EmphasisUnderscore, ImageStart, InlineDelimiter, LinkStart, Mark, elt} from "./elements"
import type {InlineContext} from "./inlinecontext"
import {triggeredBy} from "./inlinedispatch"
import {parseLinkLabel, parseLinkTitle, parseURL} from "./links"
import {Type} from "./nodetypes"

// The built-in inline parsers.

const Escapable = "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~"

export let Punctuation = /[!"#$%&'()*+,\-.\/:;<=>?@\[\\\]^_`{|}~\xA1\u2010-\u2027]/
try { Punctuation = new RegExp("[\\p{S}|\\p{P}]", "u") } catch (_) {}

const AutolinkURL = /(?:[a-z][-\w+.]+:[^\s>]+|[a-z\d.!#$%&'*+/=?^_`{|}~-]+@[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?)*)>/iy
const HTMLTagBody = /(?:\/[a-zA-Z][\w-]*\s*>|[a-zA-Z][\w-]*(\s+[a-zA-Z:_][\w-.:]*(?:\s*=\s*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*\s*\/?>)/y

const AutolinkStop = /[\s>]/g

// The end of what a failed `HTMLTagBody` match at `at` read. Outside
// quoted values it consumes no `<`, `>` or backtick, so it stops at the
// first one, and a quote may start a value that runs to the next quote
// of its kind. Past the end of the text when a quote runs to the end.
function htmlTagFailRead(text: string, at: number) {
  for (let pos = at; pos < text.length; pos++) {
    let ch = text.charCodeAt(pos)
    if (ch == 60 /* '<' */ || ch == 62 /* '>' */ || ch == 96 /* '`' */) return pos + 1
    if (ch == 34 /* '"' */ || ch == 39 /* "'" */) {
      pos = text.indexOf(text[pos], pos + 1)
      if (pos < 0) break
    }
  }
  return text.length + 1
}

// The text a sticky regexp matches at `pos`, or null.
function matchAt(re: RegExp, text: string, pos: number) {
  re.lastIndex = pos
  let m = re.exec(text)
  return m ? m[0] : null
}

export const DefaultInline: {[name: string]: (cx: InlineContext, next: number, pos: number) => number} = {
  Escape(cx, next, start) {
    if (next != 92 /* '\\' */) return -1
    if (start == cx.textEnd - 1) { cx.markRead(start, cx.textEnd + 1); return -1 }
    let escaped = cx.char(start + 1)
    for (let i = 0; i < Escapable.length; i++) if (Escapable.charCodeAt(i) == escaped)
      return cx.append(elt(Type.Escape, start, start + 2))
    return -1
  },

  Entity(cx, next, start) {
    if (next != 38 /* '&' */) return -1
    let m = /^(?:#\d+|#x[a-f\d]+|\w+);/i.exec(cx.slice(start + 1, start + 31))
    return m ? cx.append(elt(Type.Entity, start, start + 1 + m[0].length)) : -1
  },

  InlineCode(cx, next, start) {
    // A backtick passed over as text before this one belongs to the
    // same run, which didn't start a code span. One an escape took
    // doesn't.
    if (next != 96 /* '`' */ || start && cx.char(start - 1) == 96 && cx.textStepAt == start - 1) return -1
    let pos = start + 1
    while (cx.char(pos) == 96) pos++
    let size = pos - start, close = cx.closingBacktickRun(start - cx.rawOffset, size)
    if (close < 0) return -1
    let end = close + size + cx.rawOffset
    return cx.append(elt(Type.InlineCode, start, end, [
      elt(Type.CodeMark, start, start + size),
      elt(Type.CodeMark, end - size, end)
    ]))
  },

  HTMLTag(cx, next, start) { // or URL
    if (next != 60 /* '<' */) return -1
    if (start == cx.textEnd - 1) { cx.markRead(start, cx.textEnd + 1); return -1 }
    // The checks below look at most at the eight characters after `at`,
    // besides the searches, which record their own reads.
    let at = start + 1 - cx.rawOffset, text = cx.rawText
    cx.markRead(start, start + 10)
    // Both branches of AutolinkURL end at the first whitespace or `>`
    // after `at`, so they can only match when that character is `>`.
    let url = text.charCodeAt(cx.firstMatchFrom(AutolinkStop, at)) == 62 /* '>' */ ? matchAt(AutolinkURL, text, at) : null
    if (url) {
      return cx.append(elt(Type.Autolink, start, start + 1 + url.length, [
        elt(Type.LinkMark, start, start + 1),
        // url includes the closing bracket, so exclude it from this slice
        elt(Type.URL, start + 1, start + url.length),
        elt(Type.LinkMark, start + url.length, start + 1 + url.length)
      ]))
    }
    if (text.startsWith("!--", at)) {
      let close = text.startsWith(">", at + 3) ? at + 4 : text.startsWith("->", at + 3) ? at + 5 : cx.closerAfter("-->", at + 3)
      return close < 0 ? -1 : cx.append(elt(Type.Comment, start, close + cx.rawOffset))
    }
    if (text.startsWith("?", at)) {
      let close = cx.closerAfter("?>", at + 1)
      return close < 0 ? -1 : cx.append(elt(Type.ProcessingInstruction, start, close + cx.rawOffset))
    }
    let close = -1
    if (text.startsWith("![CDATA[", at)) close = cx.closerAfter("]]>", at + 8)
    else if (text.charCodeAt(at) == 33 /* '!' */ && /[A-Z]/.test(text.charAt(at + 1))) close = cx.closerAfter(">", at + 2)
    else {
      let tag = matchAt(HTMLTagBody, text, at)
      if (tag) close = at + tag.length
      cx.markRead(start, (tag ? close : htmlTagFailRead(text, at)) + cx.rawOffset)
    }
    return close < 0 ? -1 : cx.append(elt(Type.HTMLTag, start, close + cx.rawOffset))
  },

  Emphasis(cx, next, start) {
    if (next != 95 && next != 42) return -1
    let pos = start + 1
    while (cx.char(pos) == next) pos++
    let before = cx.slice(start - 1, start), after = cx.slice(pos, pos + 1)
    let pBefore = Punctuation.test(before), pAfter = Punctuation.test(after)
    let sBefore = /\s|^$/.test(before), sAfter = /\s|^$/.test(after)
    let leftFlanking = !sAfter && (!pAfter || sBefore || pBefore)
    let rightFlanking = !sBefore && (!pBefore || sAfter || pAfter)
    let canOpen = leftFlanking && (next == 42 || !rightFlanking || pBefore)
    let canClose = rightFlanking && (next == 42 || !leftFlanking || pAfter)
    return cx.append(new InlineDelimiter(next == 95 ? EmphasisUnderscore : EmphasisAsterisk, start, pos,
                                         (canOpen ? Mark.Open : Mark.None) | (canClose ? Mark.Close : Mark.None)))
  },

  HardBreak(cx, next, start) {
    if (next == 92 /* '\\' */ && cx.char(start + 1) == 10 /* '\n' */)
      return cx.append(elt(Type.HardBreak, start, start + 2))
    if (next == 32) {
      // Each run of spaces is scanned once; a later space in it ends
      // where the run does. A chunk never ends inside a run (see
      // `mayEndChunk`), so the run lies in one chunk, whose reads cover it.
      if (!(cx.spaceRunFrom < start && start < cx.spaceRunTo)) {
        let end = start + 1
        while (cx.char(end) == 32) end++
        cx.spaceRunFrom = start
        cx.spaceRunTo = end
      }
      let pos = cx.spaceRunTo
      if (cx.char(pos) == 10 && pos >= start + 2)
        return cx.append(elt(Type.HardBreak, start, pos + 1))
    }
    return -1
  },

  Link(cx, next, start) {
    return next == 91 /* '[' */ ? cx.append(new InlineDelimiter(LinkStart, start, start + 1, Mark.Open)) : -1
  },

  Image(cx, next, start) {
    return next == 33 /* '!' */ && cx.char(start + 1) == 91 /* '[' */
      ? cx.append(new InlineDelimiter(ImageStart, start, start + 2, Mark.Open)) : -1
  },

  LinkEnd(cx, next, start) {
    if (next != 93 /* ']' */) return -1
    // The innermost link/image start marker
    let i = cx.lastLinkStart()
    if (i < 0) return -1
    let part = cx.parts[i] as InlineDelimiter
    cx.useOpener(i)
    // If this one has been set invalid (because it would produce
    // a nested link) or there's no valid link here ignore both.
    let tail = part.side ? linkTail(cx, part.to, start) : null
    if (!tail) {
      cx.parts[i] = null
      return -1
    }
    // Replace the entire range in this.parts with the link/image node.
    let content = cx.takeContent(i)
    content.unshift(elt(Type.LinkMark, part.from, part.to))
    content.push(elt(Type.LinkMark, start, start + 1), ...tail.nodes)
    let link = cx.parts[i] = elt(part.type == LinkStart ? Type.Link : Type.Image, part.from, tail.end, content)
    // Set any open-link markers before this link to invalid.
    if (part.type == LinkStart) cx.invalidateOuterLinkStarts()
    return link.to
  }
}

const defaultTriggers: {[name: string]: string} = {
  Escape: "\\", Entity: "&", InlineCode: "`", HTMLTag: "<", Emphasis: "_*",
  HardBreak: "\\ ", Link: "[", Image: "!", LinkEnd: "]"
}
for (let name in defaultTriggers) triggeredBy(defaultTriggers[name], DefaultInline[name])

// What follows the text of a link or image, from `textFrom` to the
// `]` at `close`: the end and the nodes of its destination or label,
// or null when no link is there. One that refers to a label is parsed
// as if the label were defined, since a definition may come anywhere,
// so it is a link when its label is a valid one.
function linkTail(cx: InlineContext, textFrom: number, close: number): {end: number, nodes: Element[]} | null {
  let after = close + 1, next = cx.char(after)
  if (next == 40 /* '(' */) {
    let inline = inlineLinkTail(cx, after)
    if (inline) return inline
  } else if (next == 91 /* '[' */) {
    let label = parseLinkLabel(cx.rawText, after - cx.rawOffset, cx.rawOffset, false, cx)
    // A full reference names its label; a collapsed one, `[]`, refers
    // to its text as a shortcut does.
    if (label && label.to - label.from > 2)
      return isBlank(cx.slice(label.from + 1, label.to - 1)) ? null : {end: label.to, nodes: [label]}
    if (label) return isLabel(cx, textFrom, close) ? {end: label.to, nodes: [label]} : null
  }
  return isLabel(cx, textFrom, close) ? {end: after, nodes: []} : null
}

// A destination and title in parentheses starting at `open`.
function inlineLinkTail(cx: InlineContext, open: number) {
  let text = cx.rawText, pos = cx.skipSpace(open + 1)
  let dest = parseURL(text, pos - cx.rawOffset, cx.rawOffset, cx), title
  if (dest) {
    pos = cx.skipSpace(dest.to)
    // The destination and title must be separated by whitespace
    if (pos != dest.to) {
      title = parseLinkTitle(text, pos - cx.rawOffset, cx.rawOffset, cx)
      if (title) pos = cx.skipSpace(title.to)
    }
  }
  if (cx.char(pos) != 41 /* ')' */) return null
  let nodes = [elt(Type.LinkMark, open, open + 1)]
  if (dest) nodes.push(dest)
  if (title) nodes.push(title)
  nodes.push(elt(Type.LinkMark, pos, pos + 1))
  return {end: pos + 1, nodes}
}

function isBlank(text: string) { return !text.trim() }

// Whether the text from `from` to `to` is a valid link label: not
// blank, at most 999 characters, and without unescaped brackets. The
// scan stops at the first bracket, so the scans of nested links cover
// each character once.
function isLabel(cx: InlineContext, from: number, to: number) {
  if (to - from > 999) return false
  for (let pos = from; pos < to; pos++) {
    let ch = cx.char(pos)
    if (ch == 91 /* '[' */ || ch == 93 /* ']' */) return false
    if (ch == 92 /* '\\' */) pos++
  }
  return !isBlank(cx.slice(from, to))
}
