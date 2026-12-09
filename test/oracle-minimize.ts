// Shrinks a failing document to a small one that still fails, so that
// an oracle's report shows the cause instead of a generated page.
// Removes lines, then runs of characters, keeping each removal that
// still fails, until no single removal does or `budget` checks are
// spent.

export function minimize(doc: string, fails: (doc: string) => boolean, budget = 3000): string {
  let checks = 0
  let tryDoc = (candidate: string) => checks++ < budget && candidate != doc && fails(candidate)
  for (let changed = true; changed && checks < budget;) {
    changed = false
    let lines = doc.split("\n")
    for (let size = lines.length >> 1; size >= 1; size >>= 1) {
      for (let i = 0; i + size <= lines.length;) {
        let candidate = [...lines.slice(0, i), ...lines.slice(i + size)].join("\n")
        if (tryDoc(candidate)) { doc = candidate; lines = doc.split("\n"); changed = true }
        else i += size
      }
    }
    for (let size = Math.max(1, doc.length >> 2); size >= 1; size >>= 1) {
      for (let i = 0; i + size <= doc.length;) {
        let candidate = doc.slice(0, i) + doc.slice(i + size)
        if (tryDoc(candidate)) { doc = candidate; changed = true }
        else i += size
      }
    }
  }
  return doc
}
