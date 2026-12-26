## @latentic/lezer-markdown 1.0.1

### Bug fixes

An ordered item whose number is 1 with leading zeros, as `01.`, interrupts a paragraph, as CommonMark specifies. It took only a lone `1`.

`ItemsInLists` starts only an empty item under paragraph text. It also started an ordered item of any number with text inside an ordered list, so `1. one\n   5. two` held a sub-list where CommonMark reads text.

## @latentic/lezer-markdown 1.0.0

Based on @lezer/markdown 1.8.3.

### Bug fixes

Reuse a block from a tree fragment only after a line break that both documents share. An edit at the start of the document, or a line break inserted inside a list item, could keep an indented code block that a fresh parse does not produce.

Parse ranges with gaps correctly. A fresh parse crashed when a range ended at a line break, since the line continues in the next range, or when an empty node ended the last range. Incremental parses crashed or misplaced nodes after reuse before a gap, gave a block the wrong end after a reused child crossing a gap, counted lines inside gaps when deciding what to reuse, and reused the line after a gap without the line break before it. After reuse, a line that crosses a gap resumed from the wrong position, and the look at the next line ignored the ranges. A line starting a range after an empty range was taken to follow a line break inside the gap, so an edit that put a line break before it could keep a block a fresh parse does not produce. An empty node at the end of a range moved past the gap after it, stretching its parent across the gap. When the last range was empty, the tree ended at the end of the last text, so its fragment ended before an edit in that range, the edit never cut it, and an incremental parse reused a block whose next line had changed. The tree now ends at the last range's end.

End a stopped parse's open blocks at the last line it processed. Reading the next line could extend a quote over that line, so the stopped tree claimed text it never parsed.

Treat a closed fragment that ends before the new parse ends as open. It ended where the last parse stopped reading, so a block at its end may continue past it. Markdown nested in a fenced block through `parseCode` hit this when the fence's range grew: adding a backtick to an opening fence kept the old split into blocks inside it.

A tab after a quote's `>` fills the marker's one column of space and leaves the rest of its width as indentation of the quote's content, both when the line opens the quote and when it continues one. 1.8.3 gave the opening line the whole tab as indentation and dropped the rest of the tab on a continuing line, so the two disagreed and incremental parsing could keep a code block where a fresh parse gave a paragraph. The fork follows CommonMark: `>\t  foo` holds a code block and `>\t foo` a paragraph.

A line holding only space after a container's markup is blank, so it starts no code block, however far a tab or spaces indent it. 1.8.3 gave `>      ` or `-      ` an empty code block.

A list item whose marker is followed only by space starts empty, however many spaces follow, so a blank line after it ends the item. 1.8.3 treated `-  ` as an item with content, and `-  \n\n  foo` put `foo` inside it.

A `>` indented four or more columns past its container's content continues no quote. 1.8.3 read it as a quote marker, so `> a` followed by `    > b` put a quote mark inside the paragraph.

Each line of an indented code block needs four columns past its own containers' indentation. 1.8.3 measured every line against the first one, whose quote marker can sit at a different column, so `>     code` followed by `   >   x` kept `x` in the code.

Parse ranges that overlap or come out of order as their union. The parser read the same text again forever, where 1.8.3 returned a tree.

Read the lines after a link reference definition as the rest of the paragraph it was taken from, as CommonMark specifies. 1.8.3 started a block at the next line, so an indented line became a code block, a line in a quote left by its `>` ended the quote, and `2.`, an empty list item or a custom HTML tag started a block that can't interrupt a paragraph. A `---` line under definitions alone is still a thematic break. Incremental parsing neither resumes nor starts reuse at the rest of such a paragraph.

A line that doesn't continue every open container can start an empty list item, an ordered list starting past 1, or an HTML block of the kind that can't interrupt a paragraph, as CommonMark specifies. 1.8.3 read such a line as lazy paragraph text. In return, a line inside a list item no longer starts those blocks just because a list is open: `- a` followed by an indented `-` underlines a heading, as CommonMark specifies.

Stop reusing blocks only at a line break. A list item in a quote can end at the `>` of a following `> ` line, and resuming the parse there closed the quote.

Keep a node an inline parser adds as a prebuilt tree (`cx.elt(tree, at)`). 1.8.3 dropped it from the paragraph and from any emphasis around it.

### New features

The `ItemsInLists` extension lets a line inside a list start an empty item of either kind, or an ordered item of any number inside an ordered list, under paragraph text, where CommonMark won't let it interrupt the paragraph. An editor that indents an empty item to start a sub-list produces `- one\n  - `, which CommonMark reads as a setext underline, or as text when setext headings are off; with the extension it stays an item, as it did in 1.8.3 for an item of the list's own kind.

### Performance

Inline parsing takes linear time in the number of links, autolinks, unclosed link destinations and titles, inline HTML openers, code spans, unopened emphasis closers and emphasis markers that are only partly used in a paragraph. Each of these cost quadratic time, and code spans of distinct lengths cost n^1.5.

A run of spaces takes linear time. The hard break check scanned the rest of the run from each space in it.

A paragraph that starts like a link reference definition takes linear time in its lines. Each line rescanned the paragraph while a title opened on the URL's line stayed open, while a label stayed open, or after text following the URL or title that no later line could make valid.

Containers take time in the characters they cover: those opened on one line, such as `> - > - …` or `- - - …`, and the markup a line inside deeply nested list items skips, with spaces or tabs. Each container counted columns from the start of the line, and each list marker checked the rest of its line for a thematic break.

The GFM `Autolink` extension takes linear time in the number of trailing parentheses and entities after a URL, in the length of a domain, in the number of URLs ending in `;`, in the number of URL starts inside a domain rejected for an underscore, and in the number of URLs inside an open `[`, whatever follows them.

A parse over many ranges takes time in the number of lines plus the number of ranges. Each line walked every range, and a line crossing many ranges searched to its end once per range.

A key in a long list reuses the items around it in groups: ten times as many items cost about 1.4 times as many tree steps. Each item was reused on its own. This holds with parse ranges too: a node that crosses a gap keeps its children grouped and balanced, where it held them in one flat list.

A key in a long top-level paragraph reparses only the text around it. The paragraph's inline tokens are kept in chunks that record how far their parse read; a fresh parse makes each chunk 2 KB or more, apart from the last, and usually under 4 KB. An edit tokenizes again the chunks whose reads it touched and those whose questions about the delimiters before them now get a different answer; the lines a fragment kept are taken without checking each for a block start. Emphasis is matched chunk by chunk over one stack of the delimiters still open, so the tree has the nodes 1.8.3 builds. A chunk is sealed when nothing later in tokenizing can reach its tokens, which are then kept as one part. Each sealed chunk keeps what its closers found below it and what they did. A key matches again every chunk it tokenizes again, every chunk that isn't sealed, each chunk sealed only now, and each sealed chunk whose closers would find something else; the other sealed chunks taken from the old tree replay what they did. A closer looks only at the openers it may take, so one that finds none costs a few steps however many are open. A chunk ends at a word boundary, where possible one with no emphasis or link left open. A sealed chunk whose closers never looked below it, and whose matching left nothing open, keeps the nodes it matched in place of its tokens, and the tree shares them. In a 1 MB paragraph with a link, emphasis and code on every line, as in `pnpm bench`, a key took 1.4 s and takes 0.6 to 0.7 ms; in plain words it took about 80 ms and takes 0.3 to 0.4 ms. The inline steps for a key stay about the same from 100 KB to 4 MB. Emphasis left open costs a key a few steps per chunk: with one stray `*` before 1 MB of text holding `a*b*c` on every line a key takes about 1 ms, and with a partly used `**` on every line about 0.5 ms (195 ms in 1.8.3). At 4 MB a key takes about 4 ms with the stray `*` and about 2.5 ms with the partly used `**`. A key parses the whole paragraph again when it ends in a setext underline, sits in a quote, or is wrapped in one link. While an extension's opener that emphasis matching doesn't close stays open, a key after it parses the paragraph again from the chunk that holds the opener to where the opener is closed, or to the end of the paragraph if it never is. A key also tokenizes again each chunk before it whose search for a closing delimiter found none and so read to the end of the paragraph, such as a backtick run with no closing run, an unclosed HTML comment or quoted attribute value, or a link title with no closing quote. An inline parser should not keep what it read in one call for a later one, such as text cached per context: chunks are reused by the reads each call records.

A full parse tries at each character only the inline parsers that can match there. Every inline parser ran at every character of a paragraph; the parsers this package ships, GFM's included, now name the characters they can match at, and an inline parser from another package still runs at every character. The GFM autolink start is found with character checks where a regexp ran at every character not preceded by a word character, and a paragraph line whose first non-space character can't start a block skips the built-in block-start checks. With GFM, a full parse of `pnpm bench`'s 1 MB mixed document takes about 80 ms, where 1.8.3 takes 125 ms, and a full parse of about 930 KB of real READMEs takes 39 ms, where 1.8.3 takes 84 ms.

A paragraph in a quote takes linear time in its quote marks. Inserting each mark shifted the inline nodes after it, and a node holding many marks was copied once for each.

Reuse every block whose parse read no text an edit changed. Each block records how far past its end its parse read, in `NodeProp.lookAhead`, and a group of nodes records the furthest any of its children read. Since 1.8.2 only blocks before a blank line were reused, so a key in a tight list reparsed every item above it.

## 1.8.3 (2026-11-30)

### Bug fixes

Properly handle escaped backslashes in `<>`-delimited link targets.

Fix a regression that disallowed continuing of list items starting with a blank line.

Adjust a regular expression used in table parsing to avoid exponential matching complexity.

## 1.8.2 (2026-11-25)

### Bug fixes

Accept link refs with a length of 999 characters.

Avoid over-eager block reuse when there's no blank line separating it from the next block.

Fix missing nodes for quote marks before a continued setext header.

Fix a bug in incremental reparsing starting in a nested list.

## 1.8.1 (2026-10-19)

### Bug fixes

Improve incremental parsing performance by reusing entire groups of nodes from tree fragments.

Recognize ATX headings that have a tab, rather than a space, after the hash.

Treat `<textarea>` like `<script>` and similar tags.

Align inline comment parsing to changes in the spec.

Break off list items that start with two blank lines.

Properly handle escaped `<` and `<` in link targets.

## 1.8.0 (2026-10-07)

### Bug fixes

Fix a bug in how partially consumed strong/emphasis marks were matched.

Fix an issue where passing in a tree fragment that contained blocks sticking out of the parsed range could produce a corrupted tree.

### New features

Export the delimiter types used for emphasis, so that extensions can override their parsing behavior.

## 1.7.2 (2026-07-15)

### Bug fixes

Don't start paragraphs or other leaf nodes on empty lines.

## 1.7.1 (2026-07-09)

### Bug fixes

Remove a leftover `console.log` call.

## 1.7.0 (2026-07-08)

### Bug fixes

Allow starting indented tables directly below paragraphs.

### New features

`Line.markers` is now public, since it may be necessary to access it in block parsers that cover multiple lines.

## 1.6.4 (2026-05-28)

### Bug fixes

Fix an issue in parsing GFM tables nested under lists or quotes.

Support autolinking of URLs with a port number. Update github links

## 1.6.3 (2026-01-06)

### Bug fixes

Fix an issue that caused the parser to re-parse much more than it needed to when reusable content ends in a single list element after many non-list elements.

## 1.6.2 (2025-12-22)

### Bug fixes

Nested parses in fenced blocks are now marked as bracketed.

## 1.6.1 (2025-12-06)

### Bug fixes

Fix an issue where, if a composite node handler added a marker before returning false, that token was parsed twice.

## 1.6.0 (2025-11-03)

### Bug fixes

When a composite block adds a node while ending, make sure the composite node covers that end token.

### New features

Export the opening delimiters used for standard links and images, so that extension code can look for them.

## 1.5.1 (2025-10-20)

### Bug fixes

Fix an issue where `findOpeningDelimiter` could return the position of a close delimiter.

## 1.5.0 (2025-10-18)

### New features

A `getDelimiterAt` method on inline contexts makes it possible to get information about opening delimiters.

## 1.4.3 (2025-04-27)

### Bug fixes

Run the HTML parser on HTML comment blocks, since those may include non-comment content at their end.

## 1.4.2 (2025-02-24)

### Bug fixes

Move some dependencies to dev dependencies.

## 1.4.1 (2025-02-07)

### Bug fixes

Make sure TypeScript's new resolution styles can find the type declarations for the CommonJS files.

## 1.4.0 (2025-01-07)

### Bug fixes

Fix a regression in the autolink extension that made it fail to match some kinds of email addresses.

### New features

The new `BlockContext.peekLine` method can be used to scan the line ahead of the current one.

## 1.3.2 (2024-10-29)

### Bug fixes

Fix a quadratic slowdown in the Autolink extension on parsing text containing extremely long words.

## 1.3.1 (2024-09-02)

### Bug fixes

Fix emphasis parsing to properly test for punctuation on platforms that support regular expression unicode categories.

Fix an issue where dashes right after a paragraph weren't parsed as horizontal rules when setext headers are disabled.

## 1.3.0 (2024-04-03)

### Bug fixes

GFM autolinks will no longer include the closing bracket of a surrounding link or image.

### New features

`InlineContext.hasOpenLink` can now be used to query whether there is an unclosed link or image marker before the current token.

## 1.2.0 (2023-12-25)

### Bug fixes

Properly require whitespace before link titles. Parse autolinks as their own nodes

### New features

Wrap autolinks in an `Autolink` syntax node, rather than just `URL`, and exclude the wrapping angle brackets from the `URL` nodes.

## 1.1.2 (2023-12-07)

### Bug fixes

Fix a bug that could cause blockquote markers to be attached to the wrong parent node, causing them to overlap with sibling syntax nodes.

## 1.1.1 (2023-11-17)

### Bug fixes

Make sure GFM autolinking accepts URLs like test.co.uk

Fix a bug in `Autolink` that made it fail to accept some URLs with hyphens.

## 1.1.0 (2023-08-03)

### New features

The new `Autolink` extension (included in the `GFM` extension bundle) marks some types of URLs even without angle brackets.

## 1.0.5 (2023-06-30)

### Bug fixes

Fix another issue in reuse of nodes when the input has gaps.

## 1.0.4 (2023-06-29)

### Bug fixes

Fix another bug in incremental parsing across input gaps.

## 1.0.3 (2023-06-22)

### Bug fixes

Only parse list items as tasks when there is whitespace after the checkbox brackets. Remove an unnecessary regexp operator

Fix a crash doing an incremental parse on input ranges with gaps between them.

## 1.0.2 (2022-09-21)

### Bug fixes

In the stikethrough extension, ignore opening marks with a space after and closing marks with a space before them.

## 1.0.1 (2022-06-29)

### Bug fixes

Fix a crash that could occur when there were gaps in the parseable ranges right at the start of a line.

## 1.0.0 (2022-06-06)

### New features

First stable version.

## 0.16.1 (2022-05-20)

### Bug fixes

Fix a bug that prevented style tags from built-in extensions from being applied.

## 0.16.0 (2022-04-20)

### New features

This package now attached highlighting information to its syntax tree.

It is now possible to include highlighting information when defining nodes in extensions via `NodeSpec.style`.

## 0.15.6 (2022-03-18)

### Bug fixes

Fix a bug where GFM tables occurring directly below a paragraph weren't recognized.

## 0.15.5 (2022-02-18)

### New features

The `BlockContext` type now has a `depth` property providing the amount of parent nodes, and a `parentType` method allowing code to inspect the type of those nodes.

## 0.15.4 (2022-02-02)

### Bug fixes

Fix compatibility fallback for engines with RegExp `\p` support.

## 0.15.3 (2021-12-13)

### Bug fixes

Fix a bug where, if there were multiple extensions passed to the editor, the `wrap` option got dropped from the resulting configuration.

## 0.15.2 (2021-11-08)

### Bug fixes

Fix a bug where an ordered list item after a nested bullet list would get treated as part of the bullet list item.

## 0.15.1 (2021-10-11)

### Bug fixes

Fix a bug that caused `endLeafBlock` configuration to be ignored by the parser.

## 0.15.0 (2021-08-11)

### Breaking changes

The module name has changed from `lezer-markdown` to `@lezer/markdown`.

`MarkdownParser` now extends `Parser` and follows its interface.

The Markdown parser no longer has its own support for nested parsing (but can be wrapped with `parseCode` to get a similar effect).

### New features

The new `parseCode` function can be used to set up a mixed-language parser for Markdown.

## 0.14.5 (2021-05-12)

### Bug fixes

Fix an issue were continued paragraph lines starting with tabs could cause the parser to create a tree with invalid node positions.

## 0.14.4 (2021-03-09)

### Bug fixes

Fix a bug where an unterminated nested code block could call a nested parser with a start position beyond the end of the document.

Fix a bug where the parser could return an invalid tree when `forceFinish` was called during a nested parse.

## 0.14.3 (2021-02-22)

### Breaking changes

`parseInline` has been moved to `MarkdownParser` so that it can also be called from an inline context.

### New features

Heading nodes now have different types based on their level.

The `elt` helper method can now be called with a `Tree` to wrap the result of a nested parse in an element.

The `startNested` method is now exported.

## 0.14.2 (2021-02-12)

### Bug fixes

`BlockParser.parse`'s exported type was missing an argument.

Fix a bug that would cause incorrect offsets for children nested two deep in an element passed to `BlockContext.addElement`.

## 0.14.1 (2021-02-11)

### Bug fixes

Fix table parsing when header cells are empty.

## 0.14.0 (2021-02-10)

### New features

Add an extension interface. The `configure` method now takes more options, allowing client code to define new syntax node types and parse logic.

Add extensions for subscript, superscript, strikethrough, tables, and task lists to the distribution.

## 0.13.0 (2020-12-04)

### Breaking changes

First numbered release.
