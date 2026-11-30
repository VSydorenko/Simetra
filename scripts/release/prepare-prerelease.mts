// Готує робоче дерево до пререлізу з `main`: рахує `<база>-next.<N>` над
// реєстром і переписує версію в маніфестах публічних пакетів та
// `PLATFORM_VERSION`. Зміни не комітяться: версію несе лише зібраний артефакт.
//
//   node scripts/release/prepare-prerelease.mts [--base X.Y.Z]
import { spawnSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { nextPrerelease, prereleaseBase } from "./prerelease.mts"

const REPO = resolve(import.meta.dirname, "../..")
const PACKAGES = ["packages/simetra", "packages/designer"]
const VERSION_FILE = "packages/simetra/src/schema/apply/version.ts"

function publishedVersions(name: string): string[] {
  const r = spawnSync("npm", ["view", name, "versions", "--json"], {
    cwd: REPO,
    encoding: "utf8",
  })
  if (r.status === 0) {
    const out = r.stdout.trim()
    if (out === "") return []
    const parsed: unknown = JSON.parse(out)
    return Array.isArray(parsed) ? (parsed as string[]) : [String(parsed)]
  }
  // Пакета ще немає в реєстрі; інша відмова не повинна читатися як «порожньо»
  if (/\bE404\b/.test(r.stderr)) return []
  throw new Error(`npm view ${name} failed: ${r.stderr.trim()}`)
}

function main() {
  const flag = process.argv.indexOf("--base")
  const explicit = flag === -1 ? undefined : process.argv[flag + 1]

  const manifests = PACKAGES.map((dir) => {
    const path = join(REPO, dir, "package.json")
    return {
      path,
      json: JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>,
    }
  })
  const current = new Set(manifests.map((m) => m.json.version as string))
  if (current.size !== 1) {
    throw new Error(
      `versions differ: ${[...current].join(", ")} (Р1: one version)`
    )
  }
  const base = prereleaseBase([...current][0]!, explicit)
  const published = manifests.flatMap((m) =>
    publishedVersions(m.json.name as string)
  )
  const version = nextPrerelease(base, published)

  for (const m of manifests) {
    m.json.version = version
    writeFileSync(m.path, `${JSON.stringify(m.json, null, 2)}\n`)
  }
  const versionPath = join(REPO, VERSION_FILE)
  const source = readFileSync(versionPath, "utf8")
  const rewritten = source.replace(
    /PLATFORM_VERSION = "[^"]*"/,
    `PLATFORM_VERSION = "${version}"`
  )
  if (rewritten === source) throw new Error("PLATFORM_VERSION not found")
  writeFileSync(versionPath, rewritten)
  console.log(version)
}

main()
