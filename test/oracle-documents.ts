import {Random} from "./oracle-random.js"

// Generated documents and edits for the oracle suites. Block documents
// stack containers, leaf blocks and lazy lines in the combinations the
// block parser decides between. Long paragraphs are long enough to be
// parsed in chunks, and dense enough with delimiters that emphasis and
// links cross chunk ends. Lines end in `\n` only: the parser's input,
// like CodeMirror's documents, holds no other line breaks.

// Inline pieces for CommonMark documents. Lezer accepts any entity
// name, where CommonMark knows a fixed list, so the only names here are
// real ones.
const commonInline = [
  "word ", "words and more words ", "plain ", "a", "b ", "x", "*", "**", "***", "_", "__", "*em* ", "**strong** ",
  "_u_ ", "a*b ", "a_b ", "*a ", " b*", "**a* ", "`", "``", "`code` ", "`` a`b `` ", "[link](/u) ",
  "[l *e*](/u \"t\") ", "[l](a(b)c) ", "[l](a(b c) ", "[a](b(c ) ", "[l](/u (t(x)) ", "[l](/u (t\\(x)) ",
  "![img](/i) ", "](/u)", "<http://a.b> ", "<a@b.cd> ", "<b>", "</b>", "<!-- c --> ",
  "&amp; ", "&#35; ", "&copy ", "\\* ", "\\[ ", "\\", "  ", "(", ")", "\"", "'", ".", "!"
]

/// Inline pieces for extension-heavy configurations: GFM, the custom
/// delimiters of `oracle-configs.ts`, and references to labels.
export const extensionInline = [
  ...commonInline, "&bogus; ", "[r]", "[r][s] ", "[", "]", "~~gone~~ ", "~~", "~sub~ ", "^sup^ ", ":smile: ",
  "www.example.com/p ", "http://a.b/c?d ", "x@y.zz ", "{", "}", "{brace} ", "==hl== ", "==", "%%", "@@",
  "|", "x|", "!!", "$", "$m$ ", "#", ";"
]

function inlineText(r: Random, pieces: readonly string[], length: number) {
  let text = ""
  while (text.length < length) text += r.pick(pieces)
  return text.replace(/\n/g, " ").trim() || "x"
}

// The marker and indentation that open a container on a line, and the
// prefix that continues it on later lines.
interface Container { open: string, continued: string }

function container(r: Random): Container {
  let indent = " ".repeat(r.pick([0, 0, 0, 1, 2, 3]))
  switch (r.int(5)) {
    case 0: return {open: indent + ">" + (r.oneIn(8) ? "\t" : r.pick([" ", " ", ""])), continued: indent + (r.oneIn(8) ? ">\t" : "> ")}
    case 1: case 2: {
      let marker = r.pick(["-", "*", "+"])
      if (r.oneIn(6)) return {open: indent + marker + "\t", continued: indent + r.pick(["  ", "\t"])}
      let space = " ".repeat(r.pick([1, 1, 2, 4, 5]))
      return {open: indent + marker + space, continued: indent + " ".repeat(marker.length + Math.min(space.length, 4))}
    }
    default: {
      let marker = r.pick(["1.", "2.", "10)", "1)", "0."]), space = " ".repeat(r.pick([1, 1, 2]))
      return {open: indent + marker + space, continued: indent + " ".repeat(marker.length + space.length)}
    }
  }
}

// One leaf block's lines, its inline text made from `pieces`. A
// definition holds no tab, which CommonMark allows after its
// destination but commonmark.js doesn't.
function leaf(r: Random, pieces: readonly string[]): string[] {
  let text = () => inlineText(r, pieces, 3 + r.int(40))
  switch (r.int(16)) {
    case 0: return [r.pick(["#", "##", "###", "####", "#####", "######", "#######", "#\t", " #"]) + " " + text()]
    case 1: return [text(), r.pick(["===", "---", "- - -", "=", "  ---  ", "=== x"])]
    case 2: return [r.pick(["***", "---", "___", " * * *", "-- -", "*  *"])]
    case 3: {
      let fence = r.pick(["```", "~~~", "````", "``"]), lines = [fence + r.pick(["", "js", " x y", "`x"])]
      for (let i = r.int(3); i > 0; i--) lines.push(r.pick(["code", "  indented", "", "```", "~~~ "]))
      if (!r.oneIn(4)) lines.push(fence)
      return lines
    }
    case 4: return [r.pick(["    ", "\t", "  \t"]) + text(), ...(r.oneIn(2) ? ["", r.pick(["     more", "\t\tmore"])] : [])]
    case 5: return [r.pick(["<div>", "<pre>", "<!-- open", "<?pi", "<!X y>", "<del>", "</div>", "<custom-tag>",
                            "<script>", "<style>", "<textarea>", "<![CDATA["]),
                    ...(r.oneIn(2) ? [text()] : []),
                    ...(r.oneIn(2) ? [r.pick(["</div>", "-->", "?>", "</pre>", "</script>", "</style>", "</textarea>", "]]>"])] : [])]
    case 6: {
      let label = r.pick(["foo", "Foo Bar", "x"]), title = r.pick(["", " \"t\"", " 't'", "\n\"title\"", " (p)", " \"open",
                                                         "\n'b\nc' d", "\n'open\nmore", "\n\"t\n===", "\n(a(b)"])
      return ("[" + label + "]: " + r.pick(["/u", "<a b>", "/u x", "", "(", "a(b)", "a(b", "\\("]) + title).split("\n")
    }
    case 7: return [""]
    case 8: {
      // A table where GFM is on, a paragraph otherwise.
      let row = () => r.pick(["| ", "", " |"]) + [text(), text()].join(r.pick([" | ", "|"])) + r.pick([" |", ""])
      let lines = [row(), r.pick(["|---|---|", "| :- | -: |", "--- | ---", "|-|", "| --- |"])]
      for (let i = r.int(3); i > 0; i--) lines.push(row())
      return lines
    }
    case 9: return [r.pick(["[ ] ", "[x] ", "[X] ", "[ ]", "[  ] "]) + text()]
    default: {
      // Lines that end in a hard break or not.
      let lines = [text()]
      for (let i = r.int(3); i > 0; i--) {
        lines[lines.length - 1] += r.pick(["", "", "", "  ", "\\"])
        lines.push(r.pick(["", " ", "   ", "\t"]) + text())
      }
      return lines
    }
  }
}

/// A document of blocks in containers, with lazy lines, blank lines and
/// references to the labels it defines. Its inline text comes from
/// `pieces`, CommonMark syntax by default.
export function blockDocument(r: Random, pieces: readonly string[] = commonInline): string {
  let lines: string[] = []
  for (let blocks = 2 + r.int(8); blocks > 0; blocks--) {
    let prefixes: Container[] = []
    for (let depth = r.pick([0, 0, 1, 1, 2, 3]); depth > 0; depth--) prefixes.push(container(r))
    let body = leaf(r, pieces), definition = /^\[[^\]]*\]: /.test(body[0])
    body.forEach((line, i) => {
      // Later lines continue the containers, leave some (a lazy line),
      // or leave them all.
      let prefix = i == 0 ? prefixes.map(c => c.open).join("")
        : r.oneIn(4) ? prefixes.slice(0, r.int(prefixes.length + 1)).map(c => c.continued).join("")
        : prefixes.map(c => c.continued).join("")
      lines.push((definition ? prefix.replace(/\t/g, "  ") : prefix) + line)
    })
    if (r.oneIn(2)) lines.push("")
  }
  if (r.oneIn(3)) lines.push("[" + r.pick(["foo", "x"]) + "] and [Foo Bar][foo]")
  return lines.join("\n") + (r.oneIn(4) ? "" : "\n")
}

/// A paragraph of at least `length` characters from `pieces`, with line
/// breaks that never start a block.
export function longParagraph(r: Random, pieces: readonly string[], length: number): string {
  let text = "start ", density = 2 + r.int(40)
  while (text.length < length) text += r.int(density) ? r.pick(["word ", "plain text ", "and ", "x ", "\n"]) : r.pick(pieces)
  return text.replace(/\n(?=\s*(\n|$|[#>\-*+=|`~{<_\[]|\d+[.)]))/g, "\nx ").trim() + "\n"
}

/// Text that the reading extensions of `oracle-configs.ts` look at from
/// far away: a `$` pairs with the next one anywhere after it, and `#`
/// and `;` depend on where the paragraph starts and ends.
const farReaching = ["$", "$", ";", "#"]

/// A long paragraph between a few blocks or none, so that it starts at
/// different places in the document and its end decides where the
/// block after it starts. Half of them hold only one or two
/// of the characters the reading extensions look at, so that one reads
/// far ahead.
export function paragraphDocument(r: Random, pieces: readonly string[], length: number): string {
  let before = r.pick(["", "", "# h\n\n", "intro\n\n", "> q\n\n- a\n\n"])
  let after = r.pick(["", "", "- a\n", "```\ncode\n```\n", "# h\n", "> q\n", "1. a\n", "\nmore\n"])
  if (r.oneIn(2)) return before + longParagraph(r, pieces, length) + after
  let text = longParagraph(r, pieces.filter(p => !farReaching.some(c => p.includes(c))), length)
  for (let n = 1 + r.int(2); n > 0; n--) {
    let at = text.indexOf(" ", r.int(text.length))
    if (at > 0) text = text.slice(0, at + 1) + r.pick(farReaching) + text.slice(at + 1)
  }
  return before + text + after
}

/// A change to a document, with the text it puts in.
export interface Edit { from: number, to: number, insert: string }

/// A random edit of `doc`: mostly a short insertion or deletion near a
/// random place, near the start or end, or near one of the `hotspots`,
/// sometimes a long deletion or a line of block syntax.
export function edit(r: Random, doc: string, pieces: readonly string[], hotspots: readonly number[] = []): Edit {
  let near = r.int(4), span = Math.min(doc.length, 300)
  let from = near == 0 ? r.int(span + 1) : near == 1 ? doc.length - r.int(span + 1)
    : near == 2 && hotspots.length ? Math.min(doc.length, Math.max(0, r.pick(hotspots) + r.int(9) - 4))
    : r.int(doc.length + 1)
  let to = Math.min(doc.length, from + (r.oneIn(3) ? (r.oneIn(5) ? r.int(2000) : r.int(12)) : 0))
  let insert = r.oneIn(5) ? "" : r.oneIn(5) ? r.pick(["\n", "\n\n", "\n# h\n", "\n- a\n", "\n> q\n", "    ", "\n```\n", "\n[x]: /u\n"])
    : r.oneIn(6) ? r.pick(farReaching) : r.pick(pieces)
  if (from == to && !insert) insert = "x"
  return {from, to, insert}
}

export function applyEdit(doc: string, {from, to, insert}: Edit) {
  return doc.slice(0, from) + insert + doc.slice(to)
}
