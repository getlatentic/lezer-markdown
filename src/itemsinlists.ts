import {lineLocalEnd} from "./blocks"
import type {BlockContext} from "./blockcontext"
import {isBulletList, isOrderedList} from "./blockstarts"
import type {MarkdownConfig} from "./config"
import type {Line} from "./line"
import {Type} from "./nodetypes"

function inList(cx: BlockContext, type: Type) {
  for (let i = cx.stack.length - 1; i >= 0; i--) if (cx.stack[i].type == type) return true
  return false
}

// Whether the line starts a list item that CommonMark won't let
// interrupt the paragraph above it: an empty item inside any list, or
// an ordered item inside an ordered list.
function startsItemInList(cx: BlockContext, line: Line) {
  let size = isBulletList(line, cx, false), ordered = false
  if (size < 0) { size = isOrderedList(line, cx, false); ordered = true }
  if (size < 0) return false
  if (ordered && inList(cx, Type.OrderedList)) return true
  return line.skipSpace(line.pos + size) == line.text.length &&
    (inList(cx, Type.BulletList) || inList(cx, Type.OrderedList))
}

/// Extension that lets a list item start under paragraph text inside
/// a list, where CommonMark won't let it interrupt the paragraph: an
/// empty item of either kind, and an ordered item of any number inside
/// an ordered list. An editor that indents an empty item to start a
/// sub-list produces `- one\n  - `, which CommonMark reads as a setext
/// underline, or as text when setext headings are off; with this it
/// stays a list item. Upstream @lezer/markdown does this by default for
/// items of the list's own kind.
export const ItemsInLists: MarkdownConfig = {
  parseBlock: [{
    name: "ItemsInLists",
    // Reads the line and the block stack only.
    endLeaf: lineLocalEnd((cx: BlockContext, line: Line) => startsItemInList(cx, line))
  }]
}
