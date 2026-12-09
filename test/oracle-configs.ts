import {parser, GFM, Subscript, Superscript, Emoji, InlineContext, MarkdownConfig, MarkdownExtension, MarkdownParser} from "../dist/index.js"
import * as upstream from "upstream-markdown"

// The parser configurations the oracle suites run, each paired with
// the same configuration of upstream @lezer/markdown. Beside the
// built-in extensions, they hold inline extensions that use every part
// of the delimiter API, and ones that read the whole text, the section
// start or its end, since chunked reuse must keep what each read.

// Extension types differ between the two libraries only in their
// private fields, so one set built against the fork serves both.
type Library = {InlineContext: typeof InlineContext}

export function delimiterExtensions(lib: Library): MarkdownConfig[] {
  const Brace = {}, Bar = {}
  const Hl = {resolve: "Hl", mark: "HlMark"}
  return [
    // `{` opens, `}` takes the content back to it.
    {defineNodes: ["Brace"], parseInline: [
      {name: "BraceOpen", parse(cx, next, pos) { return next == 123 ? cx.addDelimiter(Brace, pos, pos + 1, true, false) : -1 }},
      {name: "BraceClose", parse(cx, next, pos) {
        if (next != 125) return -1
        let i = cx.findOpeningDelimiter(Brace)
        if (i == null) return -1
        let open = cx.getDelimiterAt(i)!, content = cx.takeContent(i)
        return cx.addElement(cx.elt("Brace", open.from, pos + 1, content))
      }}
    ]},
    // `==` is a delimiter matched at the end, `%%` takes the content
    // back to the last `==`, and `@@` looks up an emphasis opener and
    // reads only its position.
    {defineNodes: ["Hl", "HlMark", "HlEager", "EmRef"], parseInline: [
      {name: "Hl", before: "Emphasis", parse(cx, next, pos) {
        if (next != 61 || cx.char(pos + 1) != 61) return -1
        return cx.addDelimiter(Hl, pos, pos + 2, cx.char(pos + 2) > 32, cx.char(pos - 1) > 32)
      }},
      {name: "HlEager", parse(cx, next, pos) {
        if (next != 37 || cx.char(pos + 1) != 37) return -1
        let i = cx.findOpeningDelimiter(Hl)
        if (i == null) return -1
        let open = cx.getDelimiterAt(i)!, content = cx.takeContent(i)
        return cx.addElement(cx.elt("HlEager", open.from, pos + 2, content))
      }},
      {name: "EmRef", parse(cx, next, pos) {
        if (next != 64 || cx.char(pos + 1) != 64) return -1
        let i = cx.findOpeningDelimiter(lib.InlineContext.emphasisAsterisk)
        if (i == null) return -1
        let open = cx.getDelimiterAt(i)!
        return cx.addElement(cx.elt("EmRef", pos, pos + 2 + (cx.char(pos + 2) > 0 ? (pos - open.from) % 2 : 0)))
      }}
    ]},
    // `|` both opens and closes and is never matched at the end; after
    // an `x` it takes the content back to the last one. `!!` asks
    // whether a link is open.
    {defineNodes: ["Bar", "InLink", "OutLink"], parseInline: [
      {name: "Bar", parse(cx, next, pos) {
        if (next != 124) return -1
        let i = cx.findOpeningDelimiter(Bar)
        if (i != null && cx.char(pos - 1) == 120 /* 'x' */) {
          let open = cx.getDelimiterAt(i)!, content = cx.takeContent(i)
          return cx.addElement(cx.elt("Bar", open.from, pos + 1, content))
        }
        return cx.addDelimiter(Bar, pos, pos + 1, true, true)
      }},
      {name: "LinkQ", parse(cx, next, pos) {
        if (next != 33 || cx.char(pos + 1) != 33) return -1
        return cx.addElement(cx.elt(cx.hasOpenLink ? "InLink" : "OutLink", pos, pos + 2))
      }}
    ]}
  ]
}

// `$` reads ahead to the next `$` in the whole text, `#` depends on its
// distance from the section start, and `;` on its distance to the end.
export const readerExtensions: MarkdownConfig = {defineNodes: ["Math", "Parity", "Last"], parseInline: [
  {name: "Math", parse(cx, next, pos) {
    if (next != 36) return -1
    let close = cx.text.indexOf("$", pos + 1 - cx.offset)
    return close < 0 ? -1 : cx.addElement(cx.elt("Math", pos, close + cx.offset + 1))
  }},
  {name: "Parity", parse(cx, next, pos) {
    return next == 35 && (pos - cx.offset) % 3 == 0 ? cx.addElement(cx.elt("Parity", pos, pos + 1)) : -1
  }},
  {name: "Last", parse(cx, next, pos) {
    return next == 59 && (cx.end - pos) % 2 == 0 ? cx.addElement(cx.elt("Last", pos, pos + 1)) : -1
  }}
]}

export interface OracleConfig {
  name: string
  fork: MarkdownParser
  upstream: upstream.MarkdownParser
}

function pair(name: string, fork: MarkdownExtension[], up: unknown[]): OracleConfig {
  return {name, fork: parser.configure(fork), upstream: upstream.parser.configure(up as any)}
}

const builtIn = [GFM, Subscript, Superscript, Emoji]
const upBuiltIn = [upstream.GFM, upstream.Subscript, upstream.Superscript, upstream.Emoji]

/// The CommonMark configuration first, then the extended ones.
export const configs: readonly OracleConfig[] = [
  {name: "base", fork: parser, upstream: upstream.parser},
  pair("built-in extensions", builtIn, upBuiltIn),
  pair("delimiter extensions", [GFM, ...delimiterExtensions({InlineContext})], [upstream.GFM, ...delimiterExtensions(upstream as any)]),
  pair("delimiter extensions alone", delimiterExtensions({InlineContext}), delimiterExtensions(upstream as any)),
  pair("reading extensions", [GFM, ...delimiterExtensions({InlineContext}), readerExtensions],
       [upstream.GFM, ...delimiterExtensions(upstream as any), readerExtensions])
]
