import {type Element, elt} from "./elements"
import type {InlineContext} from "./inlinecontext"
import {space} from "./line"
import {Type} from "./nodetypes"

// The parts of link syntax that both link reference definitions and
// inline links read. The parsers return `null` when they run into the
// end of the input and `false` when parsing fails otherwise, which the
// incremental link reference parser tells apart.

export function parseURL(text: string, start: number, offset: number, cx?: InlineContext): null | false | Element {
  let next = text.charCodeAt(start)
  if (cx) cx.markRead(start + offset, start + offset + 1)
  if (next == 60 /* '<' */) {
    for (let pos = start + 1, esc = false; pos < text.length; pos++) {
      let ch = text.charCodeAt(pos)
      if (ch == 62 /* '>' */ && !esc || ch == 60 && !esc || ch == 10 /* '<\n' */) {
        if (cx) cx.markRead(start + offset, pos + 1 + offset)
        return ch == 62 ? elt(Type.URL, start + offset, pos + 1 + offset) : false
      }
      esc = !esc && ch == 92 /* '\\' */
    }
    if (cx) cx.markRead(start + offset, text.length + offset + 1)
    return null
  } else {
    let pos = cx ? cx.urlEnd(start) : urlEnd(text, start)
    if (pos < 0) return false
    return pos > start ? elt(Type.URL, start + offset, pos + offset) : pos == text.length ? null : false
  }
}

// Where a link destination starting at `start` ends: at the first
// whitespace, or at a `)` that closes no `(` opened after `start`. -1
// when a `(` in it is left open, which makes it no destination.
function urlEnd(text: string, start: number) {
  let depth = 0, pos = start
  for (let escaped = false; pos < text.length; pos++) {
    let ch = text.charCodeAt(pos)
    if (space(ch)) {
      break
    } else if (escaped) {
      escaped = false
    } else if (ch == 40 /* '(' */) {
      depth++
    } else if (ch == 41 /* ')' */) {
      if (!depth) break
      depth--
    } else if (ch == 92 /* '\\' */) {
      escaped = true
    }
  }
  return depth ? -1 : pos
}

export function parseLinkTitle(text: string, start: number, offset: number, cx?: InlineContext): null | false | Element {
  let next = text.charCodeAt(start)
  if (cx) cx.markRead(start + offset, start + offset + 1)
  if (next != 39 && next != 34 && next != 40 /* '"\'(' */) return false
  let end = next == 40 ? 41 : next
  let close = cx ? cx.unescapedAfter(end, start + 1) : unescapedAfter(text, end, start + 1)
  // A parenthesized title can't hold an unescaped `(`, so no closer
  // after one makes it valid.
  if (next == 40 && unescapedBefore(text, 40, start + 1, close < 0 ? text.length : close)) return false
  return close < 0 ? null : elt(Type.LinkTitle, start + offset, close + 1 + offset)
}

function unescapedBefore(text: string, ch: number, from: number, to: number) {
  for (let pos = from; pos < to; pos++) {
    let next = text.charCodeAt(pos)
    if (next == ch) return true
    if (next == 92 /* '\\' */) pos++
  }
  return false
}

// The first `ch` at or after `from` that no backslash escapes, or -1.
// `from` must not follow a backslash.
export function unescapedAfter(text: string, ch: number, from: number) {
  for (let pos = from, escaped = false; pos < text.length; pos++) {
    let next = text.charCodeAt(pos)
    if (escaped) escaped = false
    else if (next == ch) return pos
    else if (next == 92 /* '\\' */) escaped = true
  }
  return -1
}

export function parseLinkLabel(text: string, start: number, offset: number, requireNonWS: boolean,
                        cx?: InlineContext): null | false | Element {
  let end = Math.min(text.length, start + 1001)
  for (let escaped = false, pos = start + 1; pos < end; pos++) {
    let ch = text.charCodeAt(pos)
    if (escaped) escaped = false
    else if (ch == 93 /* ']' */ || ch == 91 /* '[' */) {
      if (cx) cx.markRead(start + offset, pos + 1 + offset)
      return ch == 91 || requireNonWS ? false : elt(Type.LinkLabel, start + offset, pos + 1 + offset)
    } else {
      if (requireNonWS && !space(ch)) requireNonWS = false
      if (ch == 92 /* '\\' */) escaped = true
    }
  }
  // Running into the text's end depends on where it ends. A label
  // longer than the limit is not one, whatever follows.
  if (cx) cx.markRead(start + offset, end + offset + (end == text.length ? 1 : 0))
  return end == text.length ? null : false
}
