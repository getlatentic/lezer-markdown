import {parser, GFM, ItemsInLists} from "../dist/index.js"
import ist from "ist"

const plain = parser.configure(GFM), editor = parser.configure([GFM, ItemsInLists])

function blocks(p: typeof parser, doc: string) {
  let names: string[] = []
  p.parse(doc).iterate({enter: n => {
    if (/^(BulletList|OrderedList|ListItem|Paragraph|SetextHeading2|Blockquote|HorizontalRule)$/.test(n.name)) names.push(n.name)
  }})
  return names.join(" ")
}

function both(doc: string, withExtension: string, without: string) {
  ist(blocks(editor, doc), withExtension)
  ist(blocks(plain, doc), without)
}

describe("ItemsInLists", () => {
  it("starts an empty item of either kind under text in a list", () => {
    both("- one\n  - ", "BulletList ListItem Paragraph BulletList ListItem", "BulletList ListItem SetextHeading2")
    both("- one\n  1. ", "BulletList ListItem Paragraph OrderedList ListItem", "BulletList ListItem Paragraph")
    both("1. one\n   - ", "OrderedList ListItem Paragraph BulletList ListItem", "OrderedList ListItem SetextHeading2")
    both("1. one\n   1) ", "OrderedList ListItem Paragraph OrderedList ListItem", "OrderedList ListItem Paragraph")
  })

  it("starts an empty item where text would be with setext headings off", () => {
    let noSetext = {remove: ["SetextHeading"]}
    ist(blocks(parser.configure([GFM, noSetext, ItemsInLists]), "- one\n  - "), "BulletList ListItem Paragraph BulletList ListItem")
    ist(blocks(parser.configure([GFM, noSetext]), "- one\n  - "), "BulletList ListItem Paragraph")
  })

  it("leaves an ordered item with text under paragraph text as text", () => {
    ist(blocks(editor, "1. one\n   5. two"), "OrderedList ListItem Paragraph")
    ist(blocks(editor, "- one\n  5. two"), "BulletList ListItem Paragraph")
  })

  it("lets an ordered item starting at 1 interrupt, as CommonMark does", () => {
    both("1. one\n   1. two", "OrderedList ListItem Paragraph OrderedList ListItem Paragraph", "OrderedList ListItem Paragraph OrderedList ListItem Paragraph")
  })

  it("starts an empty ordered item of any number under text in an ordered list", () => {
    both("1. one\n   5. ", "OrderedList ListItem Paragraph OrderedList ListItem", "OrderedList ListItem Paragraph")
  })

  it("leaves text outside lists to CommonMark", () => {
    ist(blocks(editor, "one\n- "), "SetextHeading2")
    ist(blocks(editor, "one\n1. "), "Paragraph")
    ist(blocks(editor, "> one\n> - "), "Blockquote SetextHeading2")
  })

  it("counts a list open around a quote", () => {
    ist(blocks(editor, "- one\n  > b\n  > - "), "BulletList ListItem Paragraph Blockquote Paragraph BulletList ListItem")
  })

  it("needs a space or the line end after the marker", () => {
    ist(blocks(editor, "- one\n  -x"), "BulletList ListItem Paragraph")
    ist(blocks(editor, "- one\n  1.x"), "BulletList ListItem Paragraph")
    ist(blocks(editor, "- one\n  -"), "BulletList ListItem Paragraph BulletList ListItem")
    ist(blocks(editor, "- one\n  -\tx"), "BulletList ListItem Paragraph BulletList ListItem Paragraph")
  })

  it("leaves a thematic break a thematic break", () => {
    ist(blocks(editor, "- one\n  * * *"), "BulletList ListItem Paragraph HorizontalRule")
  })

  it("leaves a line indented as code to the paragraph", () => {
    ist(blocks(editor, "- one\n      - "), "BulletList ListItem Paragraph")
  })

  it("keeps the kept-lines path for long paragraphs", () => {
    // A paragraph's kept lines skip end-of-leaf checks only when every
    // check reads no more than the line and the block stack.
    ist((editor as any).linesLocal, true)
  })
})
