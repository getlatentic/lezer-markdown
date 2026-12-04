// Fails unless `npm pack` would ship exactly the built package and its notes.
// A version can never be republished, so a wrong tarball must stop here.

import {execFileSync} from "child_process"

const expected = [
  "CHANGELOG.md", "LICENSE", "README.md", "package.json",
  "dist/index.cjs", "dist/index.d.cts", "dist/index.d.ts", "dist/index.js",
]

// npm 11 prints an array of packs; npm 12 an object keyed by package name.
const packs = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {encoding: "utf8"}))
const pack = Array.isArray(packs) ? packs[0] : Object.values(packs)[0]
const files = pack.files.map(file => file.path).sort()
const extra = files.filter(file => !expected.includes(file))
const missing = expected.filter(file => !files.includes(file))
if (extra.length || missing.length) {
  console.error(`npm pack would ship the wrong files.\n  extra: ${extra.join(", ") || "none"}\n  missing: ${missing.join(", ") || "none"}`)
  process.exit(1)
}
console.log(`${pack.name}@${pack.version}: ${files.length} files, as expected`)
