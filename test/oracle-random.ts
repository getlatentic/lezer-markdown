// A seeded random source, so that every generated case can be made
// again from its seed (mulberry32).
export class Random {
  constructor(private state: number) {}

  /// An integer from 0 up to `n`.
  int(n: number) {
    this.state = (this.state + 0x6d2b79f5) | 0
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) % n
  }

  pick<T>(options: readonly T[]): T { return options[this.int(options.length)] }

  /// True one time in `n`.
  oneIn(n: number) { return this.int(n) == 0 }
}

function integer(name: string, fallback: number) {
  let value = process.env[name]
  if (value == null || value == "") return fallback
  if (!/^\d+$/.test(value)) throw new Error(`${name} must be a whole number, not ${JSON.stringify(value)}`)
  return Number(value)
}

/// The seed the oracle suites start from: `ORACLE_SEED`, or 1. Runs in
/// CI use the default, so they check the same cases every time.
const seedBase = integer("ORACLE_SEED", 1)

/// How many cases a suite checks, scaled by `ORACLE_SCALE` for longer
/// runs.
export function budget(cases: number) {
  return Math.max(1, Math.round(cases * scale()))
}

function scale() {
  let scale = Number(process.env.ORACLE_SCALE ?? 1)
  if (!(scale > 0)) throw new Error(`ORACLE_SCALE must be a positive number, not ${process.env.ORACLE_SCALE}`)
  return scale
}

/// A test timeout of `ms` at scale 1, scaled with the budget.
export function timeout(ms: number) {
  return Math.round(ms * scale())
}

/// The seeds of the cases a suite checks: `budget(cases)` of them in
/// the suite's own `stream`, or just `ORACLE_CASE`, the seed a failure
/// reports, to check that case again. Each seed hashes the base seed,
/// the stream and the case's index, so no two suites or base seeds
/// share a run of cases.
export function seeds(stream: number, cases: number): number[] {
  let only = integer("ORACLE_CASE", -1)
  if (only >= 0) return [only]
  let out: number[] = []
  for (let i = 0, n = budget(cases); i < n; i++) out.push(hash(hash(hash(0x9e3779b9, seedBase), stream), i))
  return out
}

// Mixes `value` into `h` (MurmurHash3's finalizer), to an unsigned
// 32-bit integer.
function hash(h: number, value: number) {
  h = Math.imul(h ^ value, 0x85ebca6b)
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35)
  return (h ^ (h >>> 16)) >>> 0
}
