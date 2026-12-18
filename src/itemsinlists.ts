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

// Whether the line starts an empty list item inside a list, which
// CommonMark won't let interrupt the paragraph above it.
function startsItemInList(cx: BlockContext, line: Line) {
  let size = isBulletList(line, cx, false)
  if (size < 0) size = isOrderedList(line, cx, false)
  if (size < 0) return false
  return line.skipSpace(line.pos + size) == line.text.length &&
    (inList(cx, Type.BulletList) || inList(cx, Type.OrderedList))
}

/// Extension that lets an empty list item start under paragraph text
/// inside a list, where CommonMark won't let it interrupt the
/// paragraph. An editor that indents an empty item to start a
/// sub-list produces `- one\n  - `, which CommonMark reads as a setext
/// underline, or as text when setext headings are off; with this it
/// stays a list item. An ordered item with a number and text, as
/// `1. one\n   5. two`, stays text under the paragraph, as CommonMark
/// reads it.
export const ItemsInLists: MarkdownConfig = {
  parseBlock: [{
    name: "ItemsInLists",
    // Reads the line and the block stack only.
    endLeaf: lineLocalEnd((cx: BlockContext, line: Line) => startsItemInList(cx, line))
  }]
}
