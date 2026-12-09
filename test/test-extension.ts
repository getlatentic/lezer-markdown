import {parser as cmParser, GFM, Subscript, Superscript, Emoji, MarkdownConfig} from "../dist/index.js"
import {Tree} from "@lezer/common"
import ist from "ist"
import {compareTree} from "./compare-tree.js"
import {SpecParser} from "./spec.js"

const parser = cmParser.configure([GFM, Subscript, Superscript, Emoji])

const specParser = new SpecParser(parser, {
  __proto__: null as any,
  Th: "Strikethrough",
  tm: "StrikethroughMark",
  TB: "Table",
  TH: "TableHeader",
  TR: "TableRow",
  TC: "TableCell",
  tb: "TableDelimiter",
  T: "Task",
  t: "TaskMarker",
  Sub: "Subscript",
  sub: "SubscriptMark",
  Sup: "Superscript",
  sup: "SuperscriptMark",
  ji: "Emoji"
})

function test(name: string, spec: string, p = parser) {
  it(name, () => {
    let {tree, doc} = specParser.parse(spec, name)
    compareTree(p.parse(doc), tree)
  })
}

describe("Extension", () => {
  test("Tables (example 198)", `
{TB:{TH:{tb:|} {TC:foo} {tb:|} {TC:bar} {tb:|}}
{tb:| --- | --- |}
{TR:{tb:|} {TC:baz} {tb:|} {TC:bim} {tb:|}}}`)

  test("Tables (example 199)", `
{TB:{TH:{tb:|} {TC:abc} {tb:|} {TC:defghi} {tb:|}}
{tb::-: | -----------:}
{TR:{TC:bar} {tb:|} {TC:baz}}}`)

  test("Tables (example 200)", `
{TB:{TH:{tb:|} {TC:f{Esc:\\|}oo}  {tb:|}}
{tb:| ------ |}
{TR:{tb:|} {TC:b {C:{c:\`}\\|{c:\`}} az} {tb:|}}
{TR:{tb:|} {TC:b {St:{e:**}{Esc:\\|}{e:**}} im} {tb:|}}}`)

  test("Tables (example 201)", `
{TB:{TH:{tb:|} {TC:abc} {tb:|} {TC:def} {tb:|}}
{tb:| --- | --- |}
{TR:{tb:|} {TC:bar} {tb:|} {TC:baz} {tb:|}}}
{Q:{q:>} {P:bar}}`)

  test("Tables (example 202)", `
{TB:{TH:{tb:|} {TC:abc} {tb:|} {TC:def} {tb:|}}
{tb:| --- | --- |}
{TR:{tb:|} {TC:bar} {tb:|} {TC:baz} {tb:|}}
{TR:{TC:bar}}}

{P:bar}`)

  test("Tables (example 203)", `
{P:| abc | def |
| --- |
| bar |}`)

  test("Tables (example 204)", `
{TB:{TH:{tb:|} {TC:abc} {tb:|} {TC:def} {tb:|}}
{tb:| --- | --- |}
{TR:{tb:|} {TC:bar} {tb:|}}
{TR:{tb:|} {TC:bar} {tb:|} {TC:baz} {tb:|} {TC:boo} {tb:|}}}`)

  test("Tables (example 205)", `
{TB:{TH:{tb:|} {TC:abc} {tb:|} {TC:def} {tb:|}}
{tb:| --- | --- |}}`)

  test("Tables (in blockquote)", `
{Q:{q:>} {TB:{TH:{tb:|} {TC:one} {tb:|} {TC:two} {tb:|}}
{q:>} {tb:| --- | --- |}
{q:>} {TR:{tb:|} {TC:123} {tb:|} {TC:456} {tb:|}}}
{q:>}
{q:>} {P:Okay}}`)

  test("Tables (empty header)", `
{TB:{TH:{tb:|} {tb:|} {tb:|}}
{tb:| :-: | :-: |}
{TR:{tb:|} {TC:One} {tb:|} {TC:Two} {tb:|}}}`)

  test("Tables (nested list)", `
{BL:{LI:{l:-} {TB:{TH:{tb:|} {TC:Table} {tb:|}}
  {tb:|:--|}}
  {BL:{LI:{l:-} {TB:{TH:{tb:|} {TC:Table} {tb:|}}
    {tb:|:--|}}
    {BL:{LI:{l:-} {TB:{TH:{tb:|} {TC:Table} {tb:|}}
      {tb:|:--|}}}}}}}}`)

  test("Tables (end paragraph)", `
{P:Hello}
{TB:{TH:{tb:|} {TC:foo} {tb:|} {TC:bar} {tb:|}}
{tb:| --- | --- |}
{TR:{tb:|} {TC:baz} {tb:|} {TC:bim} {tb:|}}}`)

  test("Tables (invalid tables don't end paragraph)", `
{P:Hello
| abc | def |
| --- |
| bar |}`)

  test("Tables (lazy lines in a list item)", `
{BL:{LI:{l:-} {P:para
 | abc | def |
 | --- | --- |
 | bar | baz |}}}`)

  test("Tables (header line that can't interrupt a paragraph)", `
{P:a}
{TB:{TH:{TC:2. b}{tb:|}{TC:c}}
{tb:-|-}
{TR:{TC:d}{tb:|}{TC:e}}}`)

  test("Tables (indented header line)", `
{P:a}
    {TB:{TH:{TC:b}{tb:|}{TC:c}}
{tb:-|-}}`)

  test("Tables (header line after a paragraph in a quote)", `
{Q:{q:>} {P:a}
{q:>} {TB:{TH:{TC:2. b}{tb:|}{TC:c}}
{q:>} {tb:-|-}}}`)

  test("Tables (header line after a paragraph that starts with a pipe)", `
{P:a|b}
{TB:{TH:{TC:c}{tb:|}{TC:d}}
{tb:-|-}}`)

  test("Tables (in a list item, ended by a lazy line)", `
{BL:{LI:{l:-} {P:a}
  {TB:{TH:{TC:b}{tb:|}{TC:c}}
  {tb:-|-}
  {TR:{TC:d}{tb:|}{TC:e}}}}}
{P:f|g}`)

  test("Tables (lazy delimiter row)", `
{Q:{q:>} {P:a|b
-|-}}`)

  test("Tables (lazy delimiter row after a paragraph)", `
{Q:{q:>} {P:x
{q:>} a|b
-|-}}`)

  test("Tables (lazy row ends the table)", `
{Q:{q:>} {TB:{TH:{TC:a}{tb:|}{TC:b}}
{q:>} {tb:-|-}}}
{P:c|d}`)

  test("Tables (list item that interrupts a paragraph)", `
{P:a}
{BL:{LI:{l:-} {P:b|c
-|-}}}`)

  test("Tables (quoted delimiter row after a paragraph)", `
{P:a
b||c}
{Q:{q:>}{P:|-|-|}}`)

  test("Tables (thematic break after the delimiter row)", `
{TB:{TH:{TC:a}{tb:|}{TC:b}}
{tb:-|-}}
{HR:---}`)

  test("Tables (thematic break after a row)", `
{TB:{TH:{TC:a}{tb:|}{TC:b}}
{tb:-|-}
{TR:{TC:c}}}
{HR:---}`)

  test("Tables (rows that start no block)", `
{TB:{TH:{TC:a}{tb:|}{TC:b}}
{tb:-|-}
{TR:{TC:{HT:<span>}x}}
{TR:{TC:{Ln:{L:[}x{L:]}}: /u}}
{TR:{TC:===}}}`)

  test("Tables (empty list item ends the table)", `
{TB:{TH:{TC:a}{tb:|}{TC:b}}
{tb:-|-}}
{BL:{LI:{l:-}}}`)

  test("Tables (blocks that can't interrupt a paragraph end the table)", `
{Q:{q:>} {TB:{TH:{TC:a}{tb:|}{TC:b}}
{q:>} {tb:-|-}
{q:>} {TR:{TC:c}}}
{q:>}     {CB:{cT:d}}
{q:>} {OL:{LI:{l:2.} {P:e}}}}`)

  test("Tables (lazy header line)", `
{Q:{q:>} {P:a}
{TB:{TH:{TC:b}{tb:|}{TC:c}}
{q:>} {tb:-|-}
{q:>} {TR:{TC:d}}}}`)

  test("Tables (a failed delimiter row blocks later tables)", `
{P:x|y|z
-|-
a|b
-|-}`)

  test("Tables (a failed delimiter row after the second line blocks later tables)", `
{P:a
b|c|d
-|-
e|f
-|-}`)

  test("Tables (a lazy failed delimiter row after the second line doesn't block)", `
{Q:{q:>} {P:a
{q:>} b|c|d
-|-}
{q:>} {TB:{TH:{TC:e}{tb:|}{TC:f}}
{q:>} {tb:-|-}}}`)

  test("Tables (heading underline after a line without pipes)", `
{SH2:a
{h:---}}`)

  test("Tables (short heading underline after a line without pipes)", `
{SH2:a
{h:-}}`)

  test("Tables (a failed delimiter row after a line without pipes)", `
{P:x
-|-
c|d
-|-}`)

  test("Tables (a lazy failed delimiter row doesn't block)", `
{Q:{q:>} {P:x
-|-}
{q:>} {TB:{TH:{TC:c}{tb:|}{TC:d}}
{q:>} {tb:-|-}}}`)

  test("Tables (an indented failed delimiter row doesn't block)", `
{Q:{q:>} {P:x
{q:>}     -|-}
{q:>} {TB:{TH:{TC:c}{tb:|}{TC:d}}
{q:>} {tb:-|-}}}`)

  test("Tables (delimiter row without pipes)", `
{TB:{TH:{TC:x}}
{tb::-}}`)

  test("Tables (header without pipes ends a paragraph)", `
{P:a}
{TB:{TH:{TC:b}}
{tb:-:}}`)

  test("Tables (delimiter row that starts a list item)", `
{P:a
b|c}
{BL:{LI:{l:-} {P:|-}}}`)

  test("Tables (header line before a list item)", `
{P:b|c}
{BL:{LI:{l:-} {P:|-}}}`)

  test("Tables (heading underline before a delimiter row)", `
{SH1:x
{h:===}}
{P::-}`)

  test("Tables (thematic break underline before a delimiter row)", `
{SH2:x
{h:---}}
{P::-}`)

  test("Tables (definition before a line shaped like a heading underline)", `
{LR:{LL:[a]}{L::} {URL:/u}}
{P:===}
{TB:{TH:{TC:b}{tb:|}{TC:c}}
{tb:-|-}}`)

  test("Tables (definition before a lazy line shaped like a heading underline)", `
{Q:{q:>} {P:{Ln:{L:[}l{L:]}}: /u
===}
{q:>} {TB:{TH:{TC:a}{tb:|}{TC:b}}
{q:>} {tb:-|-}}}`)

  test("Tables (a pipe after an escaped backslash is escaped)", `
{TB:{TH:{TC:a{Esc:\\\\}|b}{tb:|}{TC:c}}
{tb:-|-}
{TR:{TC:d{Esc:\\\\}|e}}}`)

  test("Tables (a header with a pipe after an escaped backslash has one cell less)", `
{P:a{Esc:\\\\}|b
-|-}`)

  test("Tables (a failed delimiter row followed by another blocks it)", `
{P:a
b
-|-
-|-}`)

  test("Tables (lazy header shaped like a delimiter row)", `
{Q:{q:>} {P:x}
{TB:{TH:{TC:-:}}
{q:>} {tb:|-|}}}`)

  test("Tables (lazy header after a definition)", `
{BL:{LI:{l:-} {P:{Ln:{L:[}a{L:]}}: /u}
{TB:{TH:{TC::-:}{tb:|}{TC::-:}}
    {tb:-|-}}}}`)

  test("Tables (a failed delimiter row before a definition ends still blocks)", `
{LR:{LL:[a]}{L::} {URL:/u}}
{P:-|-
-|-}`)

  test("Tables (delimiter row with a leading pipe and one column)", `
{TB:{TH:{TC:a}}
{tb:|-}}`)

  test("Tables (delimiter row with a leading pipe, one column and spaces)", `
{TB:{TH:{tb:|} {TC:a}}
{tb:| - }}`)

  test("Tables (indentation before a lazy header's first pipe is a cell)", `
{Q:{q:>} {P:x}
  {TB:{TH:{tb:|}{TC:b}{tb:|}}
{q:>} {tb:-|-}}}`)

  test("Tables (indentation before a lazy header's first pipe counts)", `
{Q:{q:>} {P:x
  |b|
{q:>} |-|}}`)

  test("Tables (indentation before the first pipe of a header that opens a quote)", `
{Q:{q:>}  {TB:{TH:{tb:|}{TC:a}{tb:|}{TC:b}{tb:|}}
{q:>}{tb:-|-}}}`)

  test("Tables (indented line after a definition before the header)", `
{P:{Ln:{L:[}a{L:]}}: /u
  c}
{TB:{TH:{TC:d}{tb:|}{TC:e}}
{tb:-|-}}`)

  test("Tables (indented delimiter row)", `
{P:a|b
    -|-
c}`)

  test("Tables (HTML block ends the table)", `
{TB:{TH:{TC:a}{tb:|}{TC:b}}
{tb:-|-}}
{HB:<span>
c}`)

  test("Tables (row without cells ends the table)", `
{TB:{TH:{TC:a}{tb:|}{TC:b}}
{tb:-|-}}
{P:|}`)

  test("Tables (empty cells make a row)", `
{TB:{TH:{TC:a}{tb:|}{TC:b}}
{tb:-|-}
{TR:{tb:|}{tb:|}}}`)

  test("Tables (header shaped like a link reference definition)", `
{P:a}
{TB:{TH:{TC:{Ln:{L:[}x{L:]}}: <u}{tb:|}{TC:v>}}
{tb:-|-}
{TR:{TC:c}}}`)

  test("Tables (link reference definitions before the header are paragraph text)", `
{P:{Ln:{L:[}x{L:]}}: /u
{Ln:{L:[}y{L:]}}: /v}
{TB:{TH:{TC:a}{tb:|}{TC:b}}
{tb:-|-}}`)

  test("Tables (link reference definition and text before the header)", `
{P:{Ln:{L:[}x{L:]}}: /u
foo}
{TB:{TH:{TC:a}{tb:|}{TC:b}}
{tb:-|-}}`)

  test("Task list (example 279)", `
{BL:{LI:{l:-} {T:{t:[ ]} foo}}
{LI:{l:-} {T:{t:[x]} bar}}}`)

  test("Task list (example 280)", `
{BL:{LI:{l:-} {T:{t:[x]} foo}
  {BL:{LI:{l:-} {T:{t:[ ]} bar}}
  {LI:{l:-} {T:{t:[x]} baz}}}}
{LI:{l:-} {T:{t:[ ]} bim}}}`)

  test("Autolink (example 622)", `
{P:{URL:www.commonmark.org}}`)

  test("Autolink (example 623)", `
{P:Visit {URL:www.commonmark.org/help} for more information.}`)

  test("Autolink (example 624)", `
{P:Visit {URL:www.commonmark.org}.}

{P:Visit {URL:www.commonmark.org/a.b}.}`)

  test("Autolink (example 625)", `
{P:{URL:www.google.com/search?q=Markup+(business)}}

{P:{URL:www.google.com/search?q=Markup+(business)}))}

{P:({URL:www.google.com/search?q=Markup+(business)})}

{P:({URL:www.google.com/search?q=Markup+(business)}}`)

  test("Autolink (example 626)", `
{P:{URL:www.google.com/search?q=(business))+ok}}`)

  test("Autolink (example 627)", `
{P:{URL:www.google.com/search?q=commonmark&hl=en}}

{P:{URL:www.google.com/search?q=commonmark}{Entity:&hl;}}`)

  test("Autolink (example 628)", `
{P:{URL:www.commonmark.org/he}<lp}`)

  test("Autolink (example 629)", `
{P:{URL:http://commonmark.org}}

{P:(Visit {URL:https://encrypted.google.com/search?q=Markup+(business)})}`)

  test("Autolink (example 630)", `
{P:{URL:foo@bar.baz}}`)

  test("Autolink (example 631)", `
{P:hello@mail+xyz.example isn't valid, but {URL:hello+xyz@mail.example} is.}`)

  test("Autolink (example 632)", `
{P:{URL:a.b-c_d@a.b}}

{P:{URL:a.b-c_d@a.b}.}

{P:a.b-c_d@a.b-}

{P:a.b-c_d@a.b_}`)

  test("Autolink (example 633)", `
{P:{URL:mailto:foo@bar.baz}}

{P:{URL:mailto:a.b-c_d@a.b}}

{P:{URL:mailto:a.b-c_d@a.b}.}

{P:{URL:mailto:a.b-c_d@a.b}/}

{P:mailto:a.b-c_d@a.b-}

{P:mailto:a.b-c_d@a.b_}

{P:{URL:xmpp:foo@bar.baz}}

{P:{URL:xmpp:foo@bar.baz}.}`)

  test("Autolink (example 634)", `
{P:{URL:xmpp:foo@bar.baz/txt}}

{P:{URL:xmpp:foo@bar.baz/txt@bin}}

{P:{URL:xmpp:foo@bar.baz/txt@bin.com}}`)

  test("Autolink (example 635)", `
{P:{URL:xmpp:foo@bar.baz/txt}/bin}`)

  test("Task list (in ordered list)", `
{OL:{LI:{l:1.} {T:{t:[X]} Okay}}}`)

  test("Task list (versus table)", `
{BL:{LI:{l:-} {TB:{TH:{TC:[ ] foo} {tb:|} {TC:bar}}
  {tb:--- | ---}}}}`)

  test("Task list (versus setext header)", `
{OL:{LI:{l:1.} {SH1:{Ln:{L:[}X{L:]}} foo
   {h:===}}}}`)

  test("Strikethrough (example 491)", `
{P:{Th:{tm:~~}Hi{tm:~~}} Hello, world!}`)

  test("Strikethrough (example 492)", `
{P:This ~~has a}

{P:new paragraph~~.}`)

  test("Strikethrough (nested)", `
{P:Nesting {St:{e:**}with {Th:{tm:~~}emphasis{tm:~~}}{e:**}}.}`)

  test("Strikethrough (overlapping)", `
{P:One {St:{e:**}two ~~three{e:**}} four~~}

{P:One {Th:{tm:~~}two **three{tm:~~}} four**}`)

  test("Strikethrough (escaped)", `
{P:A {Esc:\\~}~b c~~}`)

  test("Strikethrough around spaces", `
{P:One ~~ two~~ three {Th:{tm:~~}.foo.{tm:~~}} a~~.foo.~~a {Th:{tm:~~}blah{tm:~~}}.}`)

  test("Subscript", `
{P:One {Sub:{sub:~}two{sub:~}} {Em:{e:*}one {Sub:{sub:~}two{sub:~}}{e:*}}}`)

  test("Subscript (no spaces)", `
{P:One ~two three~}`)

  test("Subscript (escapes)", `
{P:One {Sub:{sub:~}two{Esc:\\ }th{Esc:\\~}ree{sub:~}}}`)

  test("Superscript", `
{P:One {Sup:{sup:^}two{sup:^}} {Em:{e:*}one {Sup:{sup:^}two{sup:^}}{e:*}}}`)

  test("Superscript (no spaces)", `
{P:One ^two three^}`)

  test("Superscript (escapes)", `
{P:One {Sup:{sup:^}two{Esc:\\ }th{Esc:\\^}ree{sup:^}}}`)

  test("Emoji", `
{P:Hello {ji::smile:} {ji::100:}}`)

  test("Emoji (format)", `
{P:Hello :smi le: :1.00: ::}`)

  test("Disable syntax", `
{BL:{LI:{l:-} {P:List still {Em:{e:*}works{e:*}}}}}

{P:> No quote, no ^sup^}

{P:No setext either
===}`, parser.configure({remove: ["Superscript", "Blockquote", "SetextHeading"]}))

  test("Autolink (.co.uk)", `
{P:{URL:www.blah.co.uk/path}}`)

  test("Autolink (email .co.uk)", `
{P:{URL:foo@bar.co.uk}}`)

  test("Autolink (http://www.foo-bar.com/)", `
{P:{URL:http://www.foo-bar.com/}}`)

  test("Autolink (exclude underscores)", `
{P:http://www.foo_/ http://foo_.com}`)

  test("Autolink (in image)", `
{P:{Im:{L:![}Link: {URL:http://foo.com/}{L:]}{L:(}{URL:x.jpg}{L:)}}}`)

  test("Autolink (keeps a balanced parenthesis, drops the extra one)", `
{P:{URL:http://a.b/()})}`)

  test("Autolink (strips only the entity-like tail after the last ampersand)", `
{P:{URL:www.a.co/&}{Ent:&a;}}`)

  test("Autolink (underscore in the second-to-last domain part)", `
{P:www.a.b_c.x}`)

  test("Autolink (drops a bracket that closes only after the link)", `
{P:[ {URL:www.a.co/}[ ]}`)

  test("Autolink (bare path slash)", `
{P:{URL:www.a.co/}}`)

  test("Autolink (prefixes are case-sensitive)", `
{P:Www.x.com}`)

  test("Autolink (www. before an @)", `
{P:www.@b.com}`)

  test("Autolink (xmpp resource)", `
{P:{URL:xmpp:a@b.co/res}}`)

  // An email address holds at most 100 characters before its `@`.
  it("Autolink (email addresses of 100 and 101 characters)", () => {
    let urls = (doc: string) => {
      let found: string[] = []
      parser.parse(doc).iterate({enter: node => { if (node.name == "URL") found.push(doc.slice(node.from, node.to)) }})
      return found
    }
    ist(urls("a".repeat(100) + "@b.com").join(), "a".repeat(100) + "@b.com")
    ist(urls("a".repeat(101) + "@b.com").join(), "")
  })

  // A backslash escapes no space, so a cell's trailing space after one
  // isn't cell text.
  it("Tables (space after a backslash ending a cell)", () => {
    let doc = "a|b\n-|-\nc\\ |d \\\t", tree = parser.parse(doc), cells: string[] = []
    tree.iterate({enter: node => { if (node.name == "TableCell") cells.push(doc.slice(node.from, node.to)) }})
    ist(cells.join(","), "a,b,c\\,d \\")
  })

  // A carriage return before a line break is space, so a lone pipe has
  // no cells and ends the table, as on a line without one.
  it("Tables (lone pipe after a carriage return)", () => {
    let doc = "|a\r\n|-\r\n|\r\n  *", tree = parser.parse(doc), names: string[] = []
    for (let node = tree.topNode.firstChild; node; node = node.nextSibling) names.push(node.name)
    ist(names.join(), "Table,Paragraph")
    let cell = tree.topNode.firstChild!.getChild("TableHeader")!.getChild("TableCell")!
    ist(doc.slice(cell.from, cell.to), "a")
  })
})

// The parser tries an inline parser only at the characters it can match
// at. One an extension defines may match at any character, in its place.
describe("Inline parser order", () => {
  function names(p: typeof parser, doc: string) {
    let found: string[] = []
    p.parse(doc).iterate({enter: node => { if (node.from < node.to && node.name != "Document" && node.name != "Paragraph") found.push(node.name) }})
    return found.join()
  }

  it("tries a parser that replaces a built-in at any character", () => {
    let p = cmParser.configure({parseInline: [{name: "Escape", parse(cx, next, pos) {
      return next == 63 /* '?' */ ? cx.addElement(cx.elt("Escape", pos, pos + 1)) : -1
    }}]})
    ist(names(p, "a?b"), "Escape")
    ist(names(p, "a\\*b"), "")
  })

  it("tries an extension's parser before the built-ins after it", () => {
    let p = cmParser.configure({defineNodes: ["Star"], parseInline: [{name: "Star", before: "Emphasis", parse(cx, next, pos) {
      return next == 42 /* '*' */ ? cx.addElement(cx.elt("Star", pos, pos + 1)) : -1
    }}]})
    ist(names(p, "*a*"), "Star,Star")
  })
})

// An inline parser may add a tree built beforehand, as `cx.elt(tree, at)`
// makes one.
describe("Inline tree elements", () => {
  let mention: MarkdownConfig = {
    defineNodes: ["Mention"],
    parseInline: [{name: "Mention", parse(cx, next, pos) {
      if (next != 64 /* '@' */ || cx.char(pos + 1) != 64) return -1
      let type = cx.parser.nodeSet.types.find(t => t.name == "Mention")!
      return cx.addElement(cx.elt(new Tree(type, [], [], 2), pos))
    }}]
  }
  let p = cmParser.configure(mention)

  it("are kept in a paragraph", () => {
    ist(p.parse("a @@ b").resolveInner(3, 1).name, "Mention")
  })

  it("are kept inside emphasis", () => {
    let node = p.parse("*a @@ b*").resolveInner(4, 1)
    ist(node.name, "Mention")
    ist(node.parent!.name, "Emphasis")
  })
})
