import ist from "ist"
import {TreeFragment} from "@lezer/common"
import {parser, GFM, InlineContext} from "../dist/index.js"

// Eight times the input must cost about eight times the time; quadratic
// work costs sixty-four times. The small and large documents are timed
// alternately and the fastest run of each counts, so a busy machine
// slows both alike. The bound of 24 leaves room for the rest. Work that
// grows as n^1.5 costs only 22.6 times at eight times the input, so such
// a shape passes `scale` 64 and a bound of 192 (n^1.5 costs 512 times).
function linear(unit: string | ((copies: number) => string), scale = 8, bound = 24) {
  let make = typeof unit == "string" ? (copies: number) => unit.repeat(copies) : unit
  let p = parser.configure(GFM)
  scales((copies: number) => { let text = make(copies); return () => p.parse(text) }, scale, bound)
}

// Times the work `prepare(copies)` returns at 16000 / `scale` and 16000
// copies, as `linear` describes. A small run can take a millisecond, so
// the pairs repeat for at least 100 ms: one pause on a busy machine then
// cannot spoil every sample.
function scales(prepare: (copies: number) => () => void, scale = 8, bound = 24) {
  let small = prepare(16000 / scale), large = prepare(16000)
  let bestSmall = Infinity, bestLarge = Infinity
  small(); large()
  for (let i = 0, begin = performance.now(); i < 5 || (i < 50 && performance.now() - begin < 100); i++) {
    let start = performance.now()
    small()
    let mid = performance.now()
    large()
    bestSmall = Math.min(bestSmall, mid - start)
    bestLarge = Math.min(bestLarge, performance.now() - mid)
  }
  ist(bestLarge / bestSmall, bound, "<")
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
  it("takes linear time in the length of a run of spaces", () => linear(copies => "a" + " ".repeat(copies) + "b"))
  it("takes linear time in the number of unopened strong closers", () => linear("a__ "))
  it("takes linear time in the number of unclosed URL autolinks", () => linear("<ab:"))
  it("takes linear time in the number of unclosed link destinations", () => linear("[a]("))
  it("takes linear time in the number of unclosed link titles", () => linear("[a](b ("))
  // Each partly used marker once shifted every part after it; that cost
  // only dominates past about 30000 markers.
  it("takes linear time in the number of partly used emphasis closers", () => linear(copies => "*a**".repeat(copies * 4))).timeout(20000)
  it("takes linear time in the number of partly used emphasis openers", () => linear(copies => "***a".repeat(copies * 4))).timeout(20000)
  it("takes linear time in the number of strong emphasis runs that both leave a marker", () => linear("***a***"))
  it("takes linear time in the number of code spans of distinct lengths", () => linear(backtickRuns, 64, 192))
})

// Backtick runs of lengths 1, 2, 3, … until the text holds about `copies`
// times eight characters. No run has a closer of its own length.
function backtickRuns(copies: number) {
  let out = ""
  for (let size = 1; out.length < copies * 8; size++) out += "`".repeat(size) + " a "
  return out
}

describe("GFM autolinks in one long paragraph", () => {
  it("takes linear time in the number of closing parentheses after a URL", () => linear(copies => "www.a.co/" + ")".repeat(copies * 8)))
  it("takes linear time in the number of entities after a URL", () => linear(copies => "www.a.co/" + "&a;".repeat(copies * 3)))
  it("takes linear time in the length of a domain", () => linear(copies => "www." + "a".repeat(copies * 4) + "." + "a".repeat(copies * 4) + ".b"))
  it("takes linear time in the number of URLs inside an open link", () => linear(copies => "[" + "www.a.co/[".repeat(copies)))
  it("takes linear time in the number of dotted words without an email", () => linear(copies => "a.".repeat(copies * 4)))
  it("takes linear time in the number of URL starts inside a rejected domain", () => linear(copies => "-www.".repeat(copies) + "a_b"))
  it("takes linear time in the number of URLs ending in `;` without an entity", () => linear(copies => "www.a.b/; ".repeat(copies)))
  it("takes linear time in the number of URLs in an open link before a `)`", () => linear(copies => "[www.a.b/".repeat(copies) + ")"))
  it("takes linear time in the number of URLs in an open link before a `;`", () => linear(copies => "[www.a.b/".repeat(copies) + ";"))
  it("takes linear time in the number of URLs in an open link before trailing dots", () => linear(copies => "[www.a.b/".repeat(copies) + ".".repeat(copies)))
})

describe("A paragraph in a quote", () => {
  // Inserting each mark shifted the nodes after it, which dominates
  // only past about 100000 marks.
  it("takes linear time in the number of quote marks among inline nodes", () => linear(copies => "> a *x* b\n".repeat(copies * 8))).timeout(20000)
  it("takes linear time in the number of quote marks inside one inline node", () => linear(copies => "> *a\n" + "> b\n".repeat(copies) + "> c*\n"))
})

// A paragraph that starts like a link reference definition is checked
// line by line until the definition ends or can no longer succeed.
describe("A paragraph that starts like a link reference definition", () => {
  const lines = (first: string) => (copies: number) => first + "c\n".repeat(copies)
  it("takes linear time in the lines after a title that stays open", () => linear(lines("[a]: b '\n")))
  it("takes linear time in the lines after a label that stays open", () => linear(lines("[a\n")))
  it("takes linear time in the lines after text that follows the URL", () => linear(lines("[a]: b c\n")))
  it("takes linear time in the lines after text that follows the title", () => linear(lines("[a]: b 'x' y\n")))
})

// Past a few thousand levels, collecting the deep tree costs more than
// parsing it, so these stay below that. Collection still adds pauses
// that grow with the heap, which pushed the ratio to 26 once in a full
// run. Alone it measures 8 to 10, and 50 to 65 when each container
// counts columns from the line's start, so the bound is 32.
describe("Containers opened on one line", () => {
  it("takes linear time in the number of quotes and list items", () => linear(copies => "> - ".repeat(copies / 4), 8, 32))
  it("takes linear time in the number of quotes and indented list items", () => linear(copies => ">  -  ".repeat(copies / 4), 8, 32))
  it("takes linear time in the number of list items", () => linear(copies => "- ".repeat(copies / 2) + "a", 8, 32))
  it("takes linear time in the number of list items opened with tabs", () => linear(copies => "-\t".repeat(copies / 2) + "a", 8, 32))
})

// Line i of the ladder is a list item nested i levels deep, so each line
// skips the markup of every container above it.
describe("Lines inside nested containers", () => {
  it("take time in the characters they cover", () => linear(copies => {
    let depth = Math.round(Math.sqrt(copies * 16)), text = ""
    for (let i = 0; i < depth; i++) text += "  ".repeat(i) + "- a\n"
    return text
  }, 64, 192))
})

// Each item is indented two columns past the one above it, with tabs,
// so the base of most items falls inside a tab.
describe("Lines inside nested containers indented by tabs", () => {
  it("take time in the characters they cover", () => linear(copies => {
    let depth = Math.round(Math.sqrt(copies * 64)), text = "1. a\n"
    for (let i = 0; i < depth; i++) {
      let column = 3 + 2 * i
      text += "\t".repeat(column >> 2) + " ".repeat(column & 3) + "- a\n"
    }
    return text
  }, 64, 192))
})

describe("A key in a long list", () => {
  // Tree-cursor steps the parser takes to reuse the list around a key in
  // the middle of an `items`-item list.
  // With `gap`, the parse skips one character of an item a quarter of
  // the way down.
  function cursorSteps(items: number, gap = false) {
    let lines = Array.from({length: items}, (_, i) => `- list item ${i} with a few words`)
    let doc = lines.join("\n"), at = doc.indexOf(`- list item ${items >> 1} `) + 11
    let skip = doc.indexOf(`- list item ${items >> 2} `) + 3
    let ranges = gap ? [{from: 0, to: skip}, {from: skip + 1, to: doc.length}] : undefined
    let ranges2 = ranges && [ranges[0], {from: skip + 1, to: doc.length + 1}]
    let fragments = TreeFragment.applyChanges([new TreeFragment(0, doc.length, parser.parse(doc, [], ranges), 0)],
                                              [{fromA: at, toA: at, fromB: at, toB: at + 1}])
    let proto = Object.getPrototypeOf(parser.parse("- a").cursor()), steps = 0
    let originals = ["yieldNode", "yieldBuf"].map(name => {
      let original = proto[name]
      proto[name] = function(this: any, ...args: any[]) { steps++; return original.apply(this, args) }
      return () => proto[name] = original
    })
    try { parser.parse(doc.slice(0, at) + "x" + doc.slice(at), fragments, ranges2) }
    finally { for (let restore of originals) restore() }
    return steps
  }

  it("reuses the items around it in groups, not one by one", () => {
    let small = cursorSteps(5000), large = cursorSteps(50000)
    ist(large, small * 2, "<")
  })

  it("reuses the items around it in groups when the parse has a gap", () => {
    let small = cursorSteps(5000, true), large = cursorSteps(50000, true)
    ist(large, small * 2, "<")
  })
})

describe("Parsing in many ranges", () => {
  // One range per paragraph, with a one-character gap between them.
  function ranged(copies: number) {
    let doc = "ab\n\n#".repeat(copies), ranges = []
    for (let i = 0; i < copies; i++) ranges.push({from: i * 5, to: i * 5 + 4})
    return {doc, ranges}
  }

  it("takes linear time in the number of ranges one line crosses", () => {
    scales(copies => {
      let doc = "ab".repeat(copies), ranges = Array.from({length: copies}, (_, i) => ({from: 2 * i, to: 2 * i + 1}))
      return () => parser.parse(doc, [], ranges)
    })
  })

  it("takes linear time in the number of ranges", () => {
    scales(copies => { let {doc, ranges} = ranged(copies); return () => parser.parse(doc, [], ranges) })
  })

  it("takes linear time in the number of ranges when reusing a parse", () => {
    scales(copies => {
      let {doc, ranges} = ranged(copies), at = doc.length - 3
      let doc2 = doc.slice(0, at) + "x" + doc.slice(at)
      let ranges2 = ranges.map(r => r.to >= at ? {from: r.from, to: r.to + 1} : r)
      let fragments = TreeFragment.applyChanges(TreeFragment.addTree(parser.parse(doc, [], ranges)),
                                                [{fromA: at, toA: at, fromB: at, toB: at + 1}])
      return () => parser.parse(doc2, fragments, ranges2)
    })
  })
})

describe("Link start tracking", () => {
  it("never nests a link after an earlier link and a stray bracket", () => {
    ist(parser.parse("[ [b](/u) ] [ [c](/w) ](/x)").toString(),
        "Document(Paragraph(Link(LinkMark,LinkMark,LinkMark,URL,LinkMark),Link(LinkMark,LinkMark,LinkMark,URL,LinkMark)))")
  })
})

// The scans behind the linear-time cases reuse what earlier scans found.
// Each must answer every query, in any order, as a fresh scan would.
describe("Cached inline scans", () => {
  let seed = 0
  let random = (n: number) => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) % n
  }
  let space = (ch: string) => ch == " " || ch == "\t" || ch == "\n" || ch == "\r"

  function freshUrlEnd(text: string, start: number) {
    let depth = 0, pos = start
    for (let escaped = false; pos < text.length; pos++) {
      let ch = text[pos]
      if (space(ch)) break
      if (escaped) escaped = false
      else if (ch == "(") depth++
      else if (ch == ")") { if (!depth) break; depth-- }
      else if (ch == "\\") escaped = true
    }
    return depth ? -1 : pos
  }
  function freshUnescaped(text: string, ch: string, from: number) {
    for (let pos = from, escaped = false; pos < text.length; pos++) {
      if (escaped) escaped = false
      else if (text[pos] == ch) return pos
      else if (text[pos] == "\\") escaped = true
    }
    return -1
  }
  function freshBacktickRun(text: string, size: number, from: number) {
    for (let pos = from; pos < text.length; pos++) {
      if (text[pos] != "`" || pos && text[pos - 1] == "`") continue
      let end = pos
      while (text[end] == "`") end++
      if (end - pos == size) return pos
    }
    return -1
  }
  let freshAutolinkStop = (text: string, from: number) => {
    let m = /[\s>]/g; m.lastIndex = from
    return m.test(text) ? m.lastIndex - 1 : text.length
  }

  // Random texts over the characters the scans react to, with every start
  // a parser could ask about, queried in a random order.
  function check(alphabet: string[], query: (cx: any, text: string, at: number) => void) {
    for (let run = 1; run <= 3000; run++) {
      seed = run
      let text = ""
      for (let i = 1 + random(40); i > 0; i--) text += alphabet[random(alphabet.length)]
      let cx: any = new (InlineContext as any)(parser, text, 0)
      let starts = Array.from({length: text.length + 1}, (_, i) => i)
      for (let i = starts.length - 1; i > 0; i--) {
        let j = random(i + 1);
        [starts[i], starts[j]] = [starts[j], starts[i]]
      }
      for (let at of starts) query(cx, text, at)
    }
  }

  it("finds the end of a link destination", () => {
    check(["(", ")", "(", ")", "x", " ", "\\"], (cx, text, at) => {
      if (at && text[at - 1] == "\\") return
      ist(cx.urlEnd(at), freshUrlEnd(text, at))
    })
  })

  it("finds the closing character of a link title", () => {
    check(["\"", "'", ")", "(", "x", " ", "\\"], (cx, text, at) => {
      if (at && text[at - 1] == "\\") return
      for (let ch of ["\"", "'", ")"]) ist(cx.unescapedAfter(ch.charCodeAt(0), at), freshUnescaped(text, ch, at))
    })
  })

  it("finds the run of backticks that closes a run", () => {
    check(["`", "`", "x", " "], (cx, text, at) => {
      if (text[at] != "`" || at && text[at - 1] == "`") return
      let end = at
      while (text[end] == "`") end++
      ist(cx.closingBacktickRun(at, end - at), freshBacktickRun(text, end - at, end))
    })
  })

  it("finds the first match of a pattern", () => {
    let stop = /[\s>]/g
    check([">", "<", "x", " ", "\u00a0", ":"], (cx, text, at) => {
      ist(cx.firstMatchFrom(stop, at), freshAutolinkStop(text, at))
    })
  })
})
