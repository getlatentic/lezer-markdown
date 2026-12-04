import ist from "ist"
import {parser, GFM} from "../dist/index.js"

// Parse time for `n` repetitions of `unit` in one paragraph, best of three.
function parseTime(unit: string, n: number) {
  let p = parser.configure(GFM), doc = unit.repeat(n), best = Infinity
  p.parse(doc)
  for (let i = 0; i < 3; i++) {
    let start = performance.now()
    p.parse(doc)
    best = Math.min(best, performance.now() - start)
  }
  return best
}

// Four times the input must cost about four times the time. Quadratic
// work costs sixteen times; the bound of eight leaves room for noise.
function linear(unit: string) {
  let ratio = parseTime(unit, 16000) / parseTime(unit, 4000)
  ist(ratio, 8, "<")
}

describe("Inline parsing in one long paragraph", () => {
  it("takes linear time in the number of links", () => linear("a [link](/x) b "))
  it("takes linear time in the number of images", () => linear("a ![img](/x) b "))
  it("takes linear time in the number of autolinks", () => linear("see www.example.com and [x] "))
})

describe("Link start tracking", () => {
  it("never nests a link after an earlier link and a stray bracket", () => {
    ist(parser.parse("[ [b](/u) ] [ [c](/w) ](/x)").toString(),
        "Document(Paragraph(Link(LinkMark,LinkMark,LinkMark,URL,LinkMark),Link(LinkMark,LinkMark,LinkMark,URL,LinkMark)))")
  })
})
