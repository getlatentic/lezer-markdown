import ist from "ist"
import {parser, GFM} from "../dist/index.js"

// Eight times the input must cost about eight times the time; quadratic
// work costs sixty-four times. The small and large documents are timed
// alternately and the fastest run of each counts, so a busy machine
// slows both alike. The bound of 24 leaves room for the rest.
function linear(unit: string) {
  let p = parser.configure(GFM), small = unit.repeat(2000), large = unit.repeat(16000)
  let bestSmall = Infinity, bestLarge = Infinity
  p.parse(small); p.parse(large)
  for (let i = 0; i < 5; i++) {
    let start = performance.now()
    p.parse(small)
    let mid = performance.now()
    p.parse(large)
    bestSmall = Math.min(bestSmall, mid - start)
    bestLarge = Math.min(bestLarge, performance.now() - mid)
  }
  ist(bestLarge / bestSmall, 24, "<")
}

describe("Inline parsing in one long paragraph", () => {
  it("takes linear time in the number of links", () => linear("a [link](/x) b "))
  it("takes linear time in the number of images", () => linear("a ![img](/x) b "))
  it("takes linear time in the number of autolinks", () => linear("see www.example.com and [x] "))
  it("takes linear time in the number of stray angle brackets", () => linear("a < b "))
  it("takes linear time in the number of unclosed comments", () => linear("a <!-- b "))
  it("takes linear time in the number of unclosed processing instructions", () => linear("a <? b "))
  it("takes linear time in the number of unclosed CDATA sections", () => linear("a <![CDATA[ b "))
  it("takes linear time in the number of unclosed declarations", () => linear("a <!X b "))
  it("takes linear time in the number of unopened emphasis closers", () => linear("a* "))
  it("takes linear time in the number of unopened strong closers", () => linear("a__ "))
})

describe("Link start tracking", () => {
  it("never nests a link after an earlier link and a stray bracket", () => {
    ist(parser.parse("[ [b](/u) ] [ [c](/w) ](/x)").toString(),
        "Document(Paragraph(Link(LinkMark,LinkMark,LinkMark,URL,LinkMark),Link(LinkMark,LinkMark,LinkMark,URL,LinkMark)))")
  })
})
