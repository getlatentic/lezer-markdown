// The published @lezer/markdown 1.8.3 (installed in bench/upstream)
// against this build. Each side loads its own @lezer/common.
// Run: pnpm bench

import {createRequire} from "module"
import {fileURLToPath} from "url"
import {dirname, join} from "path"

const here = dirname(fileURLToPath(import.meta.url))

function side(dir, markdown) {
  let require = createRequire(join(dir, "package.json"))
  let {parser, GFM} = require(markdown)
  let {TreeFragment} = require("@lezer/common")
  return {parser: parser.configure(GFM), TreeFragment}
}

// This package does not depend on itself, so its side loads the build directly.
const sides = {
  "upstream 1.8.3": side(join(here, "upstream"), "@lezer/markdown"),
  "this build": side(join(here, ".."), "./dist/index.cjs"),
}

function median(times) {
  times.sort((a, b) => a - b)
  return times[times.length >> 1]
}

// One typed character in the middle of a document that is one paragraph.
function keyInParagraph({parser, TreeFragment}, size, trees) {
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
  trees?.push(tree)
  return median(times)
}

// One typed character in an item in the middle of a list of `items` items.
function keyInList({parser, TreeFragment}, items) {
  let lines = Array.from({length: items}, (_, i) => `- list item ${i} with a few words`)
  let doc = lines.join("\n"), at = doc.indexOf(`- list item ${items >> 1} `) + 11
  let tree = parser.parse(doc), fragments = TreeFragment.addTree(tree), times = []
  for (let i = 0; i < 21; i++) {
    doc = doc.slice(0, at) + "x" + doc.slice(at)
    fragments = TreeFragment.applyChanges(fragments, [{fromA: at, toA: at, fromB: at, toB: at + 1}])
    let start = performance.now()
    tree = parser.parse(doc, fragments)
    times.push(performance.now() - start)
    fragments = TreeFragment.addTree(tree, fragments)
    at++
  }
  return median(times)
}

// A full parse of a document of about `size` bytes that mixes the
// common blocks and inline syntax.
function mixed({parser}, size) {
  let section = i => `## Section ${i}

Some prose with *emphasis*, **strong text**, a [link](https://example.com/${i}) and \`code\`.
See https://example.com/docs or www.example.org for more, or mail team@example.com.
A second line of the paragraph runs on with plain words and a few more of them.

- an item with a [reference][ref]
- another item with ~~struck~~ text
  1. a nested ordered item

> A quote that holds *emphasis* and \`code\`.

\`\`\`js
let x = ${i}
\`\`\`

| name | value |
|------|------:|
| a    | ${i}  |

[ref]: https://example.com/ref
`
  let parts = [], length = 0
  for (let i = 0; length < size; i++) { let text = section(i); parts.push(text); length += text.length }
  let doc = parts.join("\n"), times = []
  parser.parse(doc)
  for (let i = 0; i < 5; i++) {
    let start = performance.now()
    parser.parse(doc)
    times.push(performance.now() - start)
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
  ["full parse of a 1 MB mixed document", s => mixed(s, 1024 * 1024)],
  ["key in a 100 KB paragraph", s => keyInParagraph(s, 100 * 1024)],
  ["key in a 1 MB paragraph", s => keyInParagraph(s, 1024 * 1024)],
  ["key in a 50,000-item list", s => keyInList(s, 50000)],
  ["16,000 links", s => repeated(s, "a [link](/x) b ", 16000)],
  ["16,000 unclosed `<!--`", s => repeated(s, "a <!-- b ", 16000)],
  ["16,000 unclosed `<?`", s => repeated(s, "a <? b ", 16000)],
  ["16,000 unopened `a*`", s => repeated(s, "a* ", 16000)],
]

// Both sides must build the same tree, or the timings compare different work.
let trees = []
for (let s of Object.values(sides)) keyInParagraph(s, 100 * 1024, trees)
if (String(trees[0]) != String(trees[1])) throw new Error("the two sides parse the edited paragraph differently")

console.log(`| case | ${Object.keys(sides).join(" (ms) | ")} (ms) |`)
console.log(`|---|${Object.keys(sides).map(() => "---:").join("|")}|`)
for (let [name, run] of rows)
  console.log(`| ${name} | ${Object.values(sides).map(s => run(s).toFixed(1)).join(" | ")} |`)
