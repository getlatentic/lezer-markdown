import {readFileSync, realpathSync} from "fs"
import {join} from "path"
import {pathToFileURL} from "url"

type Markdown = typeof import("../dist/index.js")

// A copy of the built fork with `from` in its source replaced by `to`,
// for a bug inside the fork that no extension can plant. Its imports
// load the same module instances the fork does. Tests run from the
// package root.
export async function plantedCopy(from: string, to: string): Promise<Markdown> {
  let src = readFileSync(join(process.cwd(), "dist/index.js"), "utf8")
  if (src.split(from).length != 2) throw new Error(`Can't plant: ${JSON.stringify(from)} isn't in the build once`)
  src = src.replace(from, () => to).replace(/from '(@lezer\/[\w-]+)'/g, (_, name) => `from '${moduleURL(name)}'`)
  return import("data:text/javascript," + encodeURIComponent(src))
}

function moduleURL(name: string) {
  let dir = realpathSync(join(process.cwd(), "node_modules", name))
  return pathToFileURL(join(dir, JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).exports.import)).href
}
