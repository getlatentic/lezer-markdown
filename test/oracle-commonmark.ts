import {Tree, SyntaxNode} from "@lezer/common"
import * as commonmark from "commonmark"

// The CommonMark structure of a document as lezer and commonmark.js,
// the specification's reference implementation, see it, as lists of
// records comparable across them.
//
// A block is recorded with its nesting depth and the lines it starts
// and ends on. Blocks with inline content are recorded by their end
// only: commonmark.js sometimes counts the definitions in front of a
// paragraph into it, and the inline record shows any line that lands
// in the wrong block anyway. A container ends where its last block
// ends, since lezer may put the markers of the next line inside it.
// Where an unclosed code or HTML block, or a container without blocks,
// ends among trailing blank lines differs between the two, so those
// lines are taken off on both sides. The labels the document defines
// are recorded last.
//
// A block's record also holds what kind of block it is beyond its
// type: a heading's level; a list's marker, start and delimiter; a code
// block's form, info string and content; an HTML block's content.
// A block holding inline content is followed by a record of that
// content: its nodes, nested, and their text with whitespace left out,
// since the two place line breaks, indentation and container markers
// differently. Links record their destination and title, and so do the
// definitions.
//
// Two things lezer does by design are matched on the commonmark.js
// side. Lezer parses `[label]` as a link whether or not the label is
// defined, since an incremental parse can't know, so commonmark.js
// parses inline content with every valid label in it defined. And lezer
// knows no entity names, so an entity is recorded as its source text
// unless it is one of the few `decodeEntity` knows, which are the ones
// the generated documents use.

// commonmark.js ships no type declarations.
type CMNode = any

const cmBlocks: Record<string, string> = {
  heading: "Heading", thematic_break: "Rule", code_block: "Code", html_block: "HTMLBlock",
  block_quote: "Quote", list: "List", item: "Item", paragraph: "Paragraph"
}

const lezerBlocks: Record<string, string> = {
  ATXHeading1: "Heading", ATXHeading2: "Heading", ATXHeading3: "Heading", ATXHeading4: "Heading",
  ATXHeading5: "Heading", ATXHeading6: "Heading", SetextHeading1: "Heading", SetextHeading2: "Heading",
  HorizontalRule: "Rule", FencedCode: "Code", CodeBlock: "Code", HTMLBlock: "HTMLBlock",
  CommentBlock: "HTMLBlock", ProcessingInstructionBlock: "HTMLBlock", Blockquote: "Quote",
  OrderedList: "List", BulletList: "List", ListItem: "Item", Paragraph: "Paragraph"
}

const containers = new Set(["Quote", "List", "Item"])
const withInline = new Set(["Paragraph", "Heading"])

const entities: Record<string, string> = {amp: "&", copy: "©", lt: "<", gt: ">", quot: "\""}

/// The character an entity stands for, or null when the name is not
/// one of the few the generated documents use.
function decodeEntity(text: string) {
  let numeric = /^&#(x[0-9a-f]+|[0-9]+);$/i.exec(text)
  if (numeric) {
    let code = numeric[1][0].toLowerCase() == "x" ? parseInt(numeric[1].slice(1), 16) : parseInt(numeric[1], 10)
    return code == 0 || code > 0x10ffff ? "�" : String.fromCodePoint(code)
  }
  let named = /^&(\w+);$/.exec(text)
  return named && entities[named[1]] || null
}

const noSpace = (text: string) => text.replace(/\s+/g, "")

// The destination of the labels `labelsIn` defines, which marks a link
// that refers to one.
const referenceDestination = "\u0000"

// A parser that parses each block's inline content with every valid
// label in it defined, and the definitions it finds, in the order it
// finds them, each label with its destination and title.
function everyLabelParser() {
  let parser = new commonmark.Parser(), inline = parser.inlineParser, parseInline = inline.parse
  let parseReference = inline.parseReference, definitions: [string, string, string][] = []
  inline.parse = function(this: {refmap: object}, block: CMNode) {
    this.refmap = labelsIn(block._string_content)
    return parseInline.call(this, block)
  }
  inline.parseReference = function(text: string, refmap: Record<string, object>) {
    let found: Record<string, {destination: string, title: string}> = Object.create(null)
    let end = parseReference.call(this, text, found)
    for (let label in found) {
      definitions.push([label, found[label].destination, found[label].title])
      if (!refmap[label]) refmap[label] = found[label]
    }
    return end
  }
  return {parser, definitions}
}

// The valid labels in `text`: the text between an unescaped `[` and
// the next unescaped bracket when that is a `]`, if it isn't blank or
// longer than 999 characters, normalized as commonmark.js does.
function labelsIn(text: string) {
  let labels: Record<string, {destination: string, title: string}> = Object.create(null), open = -1
  for (let pos = 0; pos < text.length; pos++) {
    let ch = text[pos]
    if (ch == "\\") pos++
    else if (ch == "[") open = pos
    else if (ch == "]") {
      let label = text.slice(open + 1, pos)
      if (open >= 0 && label.trim() && label.length <= 999)
        labels[normalizeLabel(label)] = {destination: referenceDestination, title: ""}
      open = -1
    }
  }
  return labels
}

/// The records of `doc` as commonmark.js parses it.
export function commonmarkShape(doc: string): string[] {
  let {parser, definitions} = everyLabelParser(), root = parser.parse(doc), out: string[] = []
  let trim = trimBlankEnd(doc)
  // commonmark.js leaves an empty paragraph where a setext underline
  // follows nothing but definitions.
  let kindOf = (node: CMNode) => node.type == "paragraph" && !node.firstChild ? undefined : cmBlocks[node.type]
  // A container's lines run on past its last block where they hold
  // definitions, which commonmark.js leaves out of its tree.
  let end = (node: CMNode, kind: string, quotes: number): number => {
    let start = node.sourcepos[0][0] - 1, last = node.sourcepos[1][0] - 1
    if (!containers.has(kind)) return trim(kind, start, last, quotes, kind == "HTMLBlock" ? node.literal : "")
    let own = trim(kind, start, last, Infinity)
    for (let child = node.lastChild; child; child = child.prev) {
      let childKind = kindOf(child)
      if (childKind) return Math.max(own, end(child, childKind, quotes + (kind == "Quote" ? 1 : 0)))
    }
    return own
  }
  let walk = (node: CMNode, depth: number, quotes: number) => {
    for (let child = node.firstChild; child; child = child.next) {
      let kind = kindOf(child)
      if (!kind) continue
      out.push(blockRecord(depth, kind, cmDetail(child), child.sourcepos[0][0] - 1, end(child, kind, quotes)))
      if (withInline.has(kind)) out.push("  " + cmInline(child))
      if (containers.has(kind)) walk(child, depth + 1, quotes + (kind == "Quote" ? 1 : 0))
    }
  }
  walk(root, 0, 0)
  out.push(definitionRecord(definitions))
  return out
}

// What kind of block `node` is beyond its type.
function cmDetail(node: CMNode) {
  switch (node.type) {
    case "heading": return String(node.level)
    case "list": return node.listType == "bullet" ? ` ${node._listData.bulletChar}` : ` ${node.listStart}${node.listDelimiter}`
    case "code_block": return (!node._isFenced ? " indented" : ` fenced ${noSpace(node.info)}`) +
      ` ${noSpace(node.literal)}`
    case "html_block": return ` ${noSpace(node.literal)}`
    default: return ""
  }
}

// Labels with their destination and title. A label defined more than
// once is recorded with the number of its definitions: the first one
// counts, but commonmark.js finds a definition before a setext
// underline ahead of the definitions before it.
function definitionRecord(definitions: readonly [string, string, string][]) {
  let byLabel = new Map<string, string[]>()
  for (let [label, destination, title] of definitions) {
    let list = byLabel.get(label) || []
    list.push(`${canonicalURL(destination)} ${noSpace(title)}`)
    byLabel.set(label, list)
  }
  let out = [...byLabel].map(([label, list]) => list.length > 1 ? `${label} ×${list.length}` : `${label} ${list[0]}`)
  return "defines " + out.sort().join(" | ")
}

// Destinations compared with percent-encoding undone, which
// commonmark.js applies and lezer, which keeps the source, doesn't.
function canonicalURL(url: string) {
  try { return decodeURI(url) } catch { return url }
}

// Source text with backslash escapes and known entities resolved, as
// commonmark.js stores destinations and titles.
function unescaped(text: string) {
  return text.replace(/\\([!-\/:-@\[-`{-~])|&#?\w+;/g, (m, escaped) => escaped ?? decodeEntity(m) ?? m)
}

const normalizeLabel = (label: string) => label.trim().replace(/[ \t\r\n]+/g, " ").toLowerCase().toUpperCase()

// An HTML block that a blank line ends holds no blank line, so its end
// is compared as it is. The other kinds run on over blank lines to a
// closing pattern, and their blank last lines aren't compared.
const htmlEndedByPattern = /^(<(script|pre|style|textarea)([\s>]|$)|<!--|<\?|<![a-zA-Z]|<!\[CDATA\[)/i

// A function that moves the end line of a block up past the blank
// lines it ends with, in a block nested in `quotes` quotes, or past
// lines of nothing but quote markers when `quotes` is Infinity.
function trimBlankEnd(doc: string) {
  let lines = doc.split("\n")
  let blank = (line: number, quotes: number) => {
    let text = lines[line]
    if (quotes == Infinity) return /^[\s>]*$/.test(text)
    for (let i = 0; i < quotes; i++) text = text.replace(/^ {0,3}> ?/, "")
    return /^\s*$/.test(text)
  }
  return (kind: string, start: number, end: number, quotes: number, html = "") => {
    if (kind == "Quote") quotes++
    if (kind == "Code" || htmlEndedByPattern.test(html.trimStart()) || containers.has(kind)) while (end > start && blank(end, quotes)) end--
    return end
  }
}

function blockRecord(depth: number, kind: string, detail: string, start: number, end: number) {
  if (withInline.has(kind)) return `${depth} ${kind}${detail} to L${end}`
  return `${depth} ${kind}${detail} L${start}-L${end}`
}

function cmInline(node: CMNode): string {
  let out = ""
  for (let child = node.firstChild; child; child = child.next) {
    switch (child.type) {
      case "text": out += noSpace(child.literal); break
      case "softbreak": break
      case "linebreak": out += "<br>"; break
      case "code": out += `<code>${noSpace(child.literal)}</code>`; break
      case "html_inline": out += `<html>${noSpace(child.literal)}</html>`; break
      case "emph": out += `<em>${cmInline(child)}</em>`; break
      case "strong": out += `<strong>${cmInline(child)}</strong>`; break
      case "link": out += `<a${cmTarget(child)}>${cmInline(child)}</a>`; break
      case "image": out += `<img${cmTarget(child)}>${cmInline(child)}</img>`; break
      default: out += `<${child.type}>`
    }
  }
  return out
}

// The destination and title of a link that has its own, as attributes.
function cmTarget(node: CMNode) {
  return node.destination == referenceDestination ? "" : target(canonicalURL(node.destination), noSpace(node.title))
}

function target(destination: string, title: string) {
  return ` href=${JSON.stringify(destination)} title=${JSON.stringify(title)}`
}

// A lezer line, the lines a block covers.
function lineIndex(doc: string) {
  let starts = [0]
  for (let i = 0; i < doc.length; i++) if (doc[i] == "\n") starts.push(i + 1)
  return (pos: number) => {
    let lo = 0, hi = starts.length - 1
    while (lo < hi) {
      let mid = (lo + hi + 1) >> 1
      if (starts[mid] <= pos) lo = mid
      else hi = mid - 1
    }
    return lo
  }
}

/// The records of `tree`, a parse of `doc`.
export function lezerShape(tree: Tree, doc: string): string[] {
  let line = lineIndex(doc), trim = trimBlankEnd(doc), out: string[] = []
  // Definitions are blocks that commonmark.js leaves out of its tree.
  let end = (node: SyntaxNode, kind: string, quotes: number): number => {
    if (containers.has(kind)) for (let child = node.lastChild; child; child = child.prevSibling) {
      let childKind = child.name == "LinkReference" ? "Definition" : lezerBlocks[child.name]
      if (childKind) return end(child, childKind, quotes + (kind == "Quote" ? 1 : 0))
    }
    return containers.has(kind) ? line(node.from) : trim(kind, line(node.from), line(Math.max(node.from, node.to - 1)), quotes,
                                                kind == "HTMLBlock" ? doc.slice(node.from, node.to) : "")
  }
  let walk = (node: SyntaxNode, depth: number, quotes: number) => {
    for (let child = node.firstChild; child; child = child.nextSibling) {
      let kind = lezerBlocks[child.name]
      if (!kind) continue
      out.push(blockRecord(depth, kind, lezerDetail(child, doc), line(child.from), end(child, kind, quotes)))
      if (withInline.has(kind)) out.push("  " + lezerInline(child, doc))
      if (containers.has(kind)) walk(child, depth + 1, quotes + (kind == "Quote" ? 1 : 0))
    }
  }
  walk(tree.topNode, 0, 0)
  let definitions: [string, string, string][] = []
  tree.iterate({enter: node => {
    if (node.name != "LinkReference") return
    let label = node.node.getChild("LinkLabel")!, url = node.node.getChild("URL"), title = node.node.getChild("LinkTitle")
    definitions.push([normalizeLabel(doc.slice(label.from + 1, label.to - 1)), url ? destination(url, doc) : "",
                      title ? titleText(title, doc) : ""])
    return false
  }})
  out.push(definitionRecord(definitions))
  return out
}

// What kind of block `node` is beyond its type, as `cmDetail` records it.
function lezerDetail(node: SyntaxNode, doc: string) {
  let heading = /^(?:ATX|Setext)Heading(\d)$/.exec(node.name)
  if (heading) return heading[1]
  if (node.name == "BulletList" || node.name == "OrderedList") {
    let mark = node.firstChild!.getChild("ListMark")!, marker = doc.slice(mark.from, mark.to)
    return node.name == "BulletList" ? ` ${marker}` : ` ${parseInt(marker, 10)}${marker[marker.length - 1]}`
  }
  if (node.name == "FencedCode" || node.name == "CodeBlock") {
    let content = node.getChildren("CodeText").map(t => text(node, doc, t.from, t.to)).join("")
    let info = node.getChild("CodeInfo")
    return (node.name == "CodeBlock" ? " indented" : ` fenced ${info ? noSpace(unescaped(doc.slice(info.from, info.to))) : ""}`) +
      ` ${noSpace(content)}`
  }
  if (lezerBlocks[node.name] == "HTMLBlock") return ` ${noSpace(text(node, doc))}`
  return ""
}

// A destination as commonmark.js stores it, without angle brackets.
function destination(url: SyntaxNode, doc: string) {
  let source = doc.slice(url.from, url.to)
  if (source[0] == "<") source = source.slice(1, -1)
  return canonicalURL(unescaped(source))
}

function titleText(title: SyntaxNode, doc: string) {
  return noSpace(unescaped(text(title, doc, title.from + 1, title.to - 1)))
}

// Nodes inside a block's inline content that are markup, not content.
const markup = new Set(["QuoteMark", "HeaderMark", "EmphasisMark", "CodeMark", "LinkMark", "URL", "LinkTitle",
                        "LinkLabel", "ListMark"])

// The inline content of `node` from `from` to `to`, recorded as
// `cmInline` records commonmark.js's.
function lezerInline(node: SyntaxNode, doc: string, from = node.from, to = node.to): string {
  let out = "", pos = from
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.from < from || child.to > to) continue
    out += noSpace(doc.slice(pos, child.from))
    pos = child.to
    switch (child.name) {
      case "Emphasis": out += `<em>${lezerInline(child, doc)}</em>`; break
      case "StrongEmphasis": out += `<strong>${lezerInline(child, doc)}</strong>`; break
      case "InlineCode": out += `<code>${codeText(child, doc)}</code>`; break
      case "HTMLTag": case "Comment": case "ProcessingInstruction": out += `<html>${noSpace(text(child, doc))}</html>`; break
      case "HardBreak": out += "<br>"; break
      case "Escape": out += doc[child.from + 1] == "\n" ? "<br>" : doc[child.from + 1]; break
      case "Entity": out += noSpace(decodeEntity(doc.slice(child.from, child.to)) ?? doc.slice(child.from, child.to)); break
      case "Autolink": {
        let inner = doc.slice(child.from + 1, child.to - 1)
        out += `<a${target(canonicalURL(/^[\w.+-]+@/.test(inner) ? "mailto:" + inner : inner), "")}>${noSpace(inner)}</a>`
        break
      }
      case "Link": case "Image": out += linkRecord(child, doc); break
      default: if (!markup.has(child.name)) out += noSpace(doc.slice(child.from, child.to))
    }
  }
  return out + noSpace(doc.slice(pos, to))
}

// A link or image, or its text when it isn't closed.
function linkRecord(node: SyntaxNode, doc: string) {
  let open = node.firstChild, close = null
  for (let child = node.firstChild; child; child = child.nextSibling)
    if (child.name == "LinkMark" && doc[child.from] == "]") { close = child; break }
  if (!open || !close) return noSpace(text(node, doc))
  let content = lezerInline(node, doc, open.to, close.from), own = ""
  if (close.nextSibling?.name == "LinkMark" && doc[close.nextSibling.from] == "(") {
    let url = node.getChild("URL"), title = node.getChild("LinkTitle")
    own = target(url ? destination(url, doc) : "", title ? titleText(title, doc) : "")
  }
  return node.name == "Image" ? `<img${own}>${content}</img>` : `<a${own}>${content}</a>`
}

// The text from `from` to `to` inside `node`, leaving out the quote
// markers of the lines it spans.
function text(node: SyntaxNode, doc: string, from = node.from, to = node.to) {
  let out = "", pos = from
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name != "QuoteMark" || child.from < from || child.to > to) continue
    out += doc.slice(pos, child.from)
    pos = child.to
  }
  return out + doc.slice(pos, to)
}

function codeText(node: SyntaxNode, doc: string) {
  let first = node.firstChild, last = node.lastChild
  if (!first || !last || first == last) return noSpace(text(node, doc))
  return noSpace(text(node, doc, first.to, last.from))
}

/// The first difference between two lists of records, or null.
export function shapeDifference(a: readonly string[], b: readonly string[]) {
  for (let i = 0; i < Math.max(a.length, b.length); i++)
    if (a[i] != b[i]) return `record ${i}: ${a[i]} vs ${b[i]}`
  return null
}

/// The kinds of the two records a `shapeDifference` names, such as
/// `Paragraph vs List` or `inline vs inline`, so that shrinking can keep
/// to the same difference.
export function differenceKind(detail: string) {
  let [, a, b] = /^record \d+: ([^]*) vs ([^]*)$/.exec(detail)!
  return `${recordKind(a)} vs ${recordKind(b)}`
}

function recordKind(record: string) {
  if (record == "undefined") return "none"
  if (record.startsWith("defines ")) return "definitions"
  if (record.startsWith("  ")) return "inline"
  return record.split(" ")[1]
}
