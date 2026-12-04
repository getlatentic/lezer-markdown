// The published @lezer/markdown 1.8.3 (installed in bench/upstream)
// against this build. Each side loads its own @lezer/common.
// Run: pnpm bench

import {createRequire} from "module"
import {fileURLToPath} from "url"
import {dirname, join} from "path"

const here = dirname(fileURLToPath(import.meta.url))

function side(dir) {
  let require = createRequire(join(dir, "package.json"))
  let {parser, GFM} = require("@lezer/markdown")
  let {TreeFragment} = require("@lezer/common")
  return {parser: parser.configure(GFM), TreeFragment}
}

const sides = {"upstream 1.8.3": side(join(here, "upstream")), "this build": side(join(here, ".."))}

function median(times) {
  times.sort((a, b) => a - b)
  return times[times.length >> 1]
}

// One typed character in the middle of a document that is one paragraph.
function keyInParagraph({parser, TreeFragment}, size) {
  let line = "Some prose with *emphasis*, a [link](/x) and `code` in it, then more words.\n"
  let doc = line.repeat(Math.ceil(size / line.length))
  let tree = parser.parse(doc), fragments = TreeFragment.addTree(tree), times = []
  for (let i = 0; i < 21; i++) {
    let at = (doc.length >> 1) + i
    doc = doc.slice(0, at) + "x" + doc.slice(at)
    fragments = TreeFragment.applyChanges(fragments, [{fromA: at, toA: at, fromB: at, toB: at + 1}])
    let start = performance.now()
    tree = parser.parse(doc, fragments)
    times.push(performance.now() - start)
    fragments = TreeFragment.addTree(tree, fragments)
  }
  return median(times)
}

// A full parse of one paragraph that repeats `unit`.
function repeated({parser}, unit, count) {
  let doc = unit.repeat(count), times = []
  parser.parse(doc)
  for (let i = 0; i < 5; i++) {
    let start = performance.now()
    parser.parse(doc)
    times.push(performance.now() - start)
  }
  return median(times)
}

const rows = [
  ["key in a 100 KB paragraph", s => keyInParagraph(s, 100 * 1024)],
  ["key in a 1 MB paragraph", s => keyInParagraph(s, 1024 * 1024)],
  ["16,000 links", s => repeated(s, "a [link](/x) b ", 16000)],
  ["16,000 unclosed `<!--`", s => repeated(s, "a <!-- b ", 16000)],
  ["16,000 unclosed `<?`", s => repeated(s, "a <? b ", 16000)],
  ["16,000 unopened `a*`", s => repeated(s, "a* ", 16000)],
]

console.log(`| case | ${Object.keys(sides).join(" (ms) | ")} (ms) |`)
console.log(`|---|${Object.keys(sides).map(() => "---:").join("|")}|`)
for (let [name, run] of rows)
  console.log(`| ${name} | ${Object.values(sides).map(s => run(s).toFixed(1)).join(" | ")} |`)
