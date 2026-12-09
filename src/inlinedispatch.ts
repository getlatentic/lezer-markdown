import type {InlineContext} from "./inlinecontext"

/// @internal
export type InlineParse = (cx: InlineContext, next: number, pos: number) => number

// The characters each built-in inline parser can match at. At any other
// character it returns -1 having read nothing but that character.
const inlineTriggers = new Map<InlineParse, string>()

/// @internal
/// Record that `parse` can match only at the characters in `triggers`.
export function triggeredBy(triggers: string, parse: InlineParse) {
  inlineTriggers.set(parse, triggers)
  return parse
}

/// @internal
/// The inline parsers worth trying at each character, in their order: a
/// parser is left out where its triggers say it would return -1. One
/// with no triggers is tried everywhere.
export class InlineDispatch {
  // For each character code below 128, the parsers to try there.
  private ascii: InlineParse[][] = []
  // The parsers to try at any other code, and at the end of the text.
  private other: InlineParse[] = []

  constructor(parsers: readonly (InlineParse | undefined)[]) {
    for (let code = 0; code < 128; code++) this.ascii.push([])
    for (let parse of parsers) if (parse) {
      let triggers = inlineTriggers.get(parse)
      for (let code = 0; code < 128; code++)
        if (triggers == null || triggers.indexOf(String.fromCharCode(code)) > -1) this.ascii[code].push(parse)
      if (triggers == null || /[^\0-\x7f]/.test(triggers)) this.other.push(parse)
    }
  }

  at(next: number): readonly InlineParse[] {
    return next >= 0 && next < 128 ? this.ascii[next] : this.other
  }
}
