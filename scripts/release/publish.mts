// Публікація пакетів на npmjs у два окремі кроки, бо їх виконують різні job-и
// (docs/architecture/release.md): пакування запускає код залежностей і тестів,
// тож не може жити в процесі, який отримує OIDC-токен публікації.
//
//   --pack <dir>   `pnpm pack` (переписує `workspace:*` на версію і бере поля
//                  `publishConfig`) у теку; пише `publish`, `version`, `hashes`
//                  у `$GITHUB_OUTPUT`. Нічого не пакує, якщо всі версії вже
//                  в реєстрі.
//   --from <dir>   `npm publish <tgz>` готових tarball-ів. Лише вбудовані
//                  модулі node і `registry.mts`: працює без `node_modules`.
//   без аргументів — обидва кроки підряд (локальна перша публікація).
//   --dry-run      з `--from` або без аргументів: npm нічого не публікує.
//
// Публікує npm CLI, а не `pnpm publish`, бо обмін OIDC-токена Trusted
// Publishing робить саме він. Уже опублікована версія пропускається, тож
// повторний запуск безпечний.
import { spawnSync } from "node:child_process"
import {
  appendFileSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { hashDir } from "./packed.mts"
import { distTagFor, publishedState } from "./registry.mts"

const REPO = resolve(import.meta.dirname, "../..")

// Залежність раніше за залежного: designer тягне `simetra` тієї самої версії
const PUBLISH_ORDER = ["packages/simetra", "packages/designer"]

interface Manifest {
  name: string
  version: string
  private?: boolean
}

const readManifest = (dir: string): Manifest =>
  JSON.parse(readFileSync(join(REPO, dir, "package.json"), "utf8")) as Manifest

function run(cmd: string, args: string[], cwd: string) {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8" })
  return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr }
}

const isPublished = (spec: string, version: string) =>
  publishedState(run("npm", ["view", spec, "version", "--json"], REPO), version)

/** Маніфест із самого tarball-а: версія пререлізу є лише в дереві job-а `package`. */
function tarballManifest(tarball: string): Manifest {
  const r = run("tar", ["-xOzf", tarball, "package/package.json"], REPO)
  if (r.code !== 0) throw new Error(`cannot read ${tarball}: ${r.stderr}`)
  return JSON.parse(r.stdout) as Manifest
}

function pack(out: string): number {
  // Новий публічний пакет поза порядком не пропускається мовчки
  for (const entry of readdirSync(join(REPO, "packages"))) {
    const dir = `packages/${entry}`
    if (!readManifest(dir).private && !PUBLISH_ORDER.includes(dir)) {
      throw new Error(`${dir} is public but missing from PUBLISH_ORDER`)
    }
  }

  const manifests = PUBLISH_ORDER.map(readManifest)
  const versions = new Set(manifests.map((m) => m.version))
  if (versions.size !== 1) {
    throw new Error(
      `versions differ: ${[...versions].join(", ")} (Р1: one version)`
    )
  }
  const version = manifests[0]!.version

  const pending = manifests.filter(
    (m) => isPublished(`${m.name}@${m.version}`, m.version) === "absent"
  )
  const report = (publish: boolean, hashes: Record<string, string>) => {
    if (!process.env.GITHUB_OUTPUT) return
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `publish=${publish}\nversion=${version}\nhashes=${JSON.stringify(hashes)}\n`
    )
  }
  if (pending.length === 0) {
    console.log(`${version}: every package already published, nothing to pack`)
    report(false, {})
    return 0
  }

  // Пакуються обидва, а не лише відсутні: гейт пакування ставить designer
  // разом із `simetra` тієї самої версії, а часткова публікація (упала на
  // середині) лишає в реєстрі лише один із них
  for (const dir of PUBLISH_ORDER) {
    const r = run("pnpm", ["pack", "--pack-destination", out], join(REPO, dir))
    if (r.code !== 0) throw new Error(`pnpm pack ${dir}: ${r.stderr}`)
  }
  const hashes = hashDir(out)
  for (const [file, hash] of Object.entries(hashes)) {
    console.log(`${hash}  ${file}`)
  }
  if (Object.keys(hashes).length !== PUBLISH_ORDER.length) {
    throw new Error(`expected ${PUBLISH_ORDER.length} tarballs in ${out}`)
  }
  report(true, hashes)
  return 0
}

function publish(from: string, dryRun: boolean): number {
  const names = PUBLISH_ORDER.map((dir) => readManifest(dir).name)
  const tarballs = readdirSync(from)
    .filter((f) => f.endsWith(".tgz"))
    .map((f) => ({
      path: join(from, f),
      manifest: tarballManifest(join(from, f)),
    }))
  for (const t of tarballs) {
    if (!names.includes(t.manifest.name)) {
      throw new Error(`${t.path}: ${t.manifest.name} is not in PUBLISH_ORDER`)
    }
  }
  const versions = new Set(tarballs.map((t) => t.manifest.version))
  if (versions.size > 1) {
    throw new Error(
      `versions differ: ${[...versions].join(", ")} (Р1: one version)`
    )
  }
  tarballs.sort(
    (a, b) => names.indexOf(a.manifest.name) - names.indexOf(b.manifest.name)
  )

  for (const { path, manifest } of tarballs) {
    const { name, version } = manifest
    const spec = `${name}@${version}`
    if (isPublished(spec, version) === "published") {
      console.log(`${spec}: already published, skipped`)
      continue
    }
    // `--ignore-scripts`: життєві цикли пакета не мають виконуватись у процесі
    // з OIDC-токеном
    const args = [
      "publish",
      path,
      "--access",
      "public",
      "--tag",
      distTagFor(version),
      "--ignore-scripts",
    ]
    if (dryRun) args.push("--dry-run")
    console.log(`${spec}: npm ${args.join(" ")}`)
    // Інтерактивно: локальна перша публікація просить 2FA у терміналі
    const r = spawnSync("npm", args, { cwd: REPO, stdio: "inherit" })
    if (r.status !== 0) return r.status ?? 1
  }
  return 0
}

function arg(flag: string): string | undefined {
  const at = process.argv.indexOf(flag)
  if (at === -1) return undefined
  const value = process.argv[at + 1]
  if (!value || value.startsWith("--")) throw new Error(`${flag} needs a value`)
  return value
}

function main(): number {
  const dryRun = process.argv.includes("--dry-run")
  const packTo = arg("--pack")
  if (packTo) return pack(resolve(packTo))
  const from = arg("--from")
  if (from) return publish(resolve(from), dryRun)

  const out = mkdtempSync(join(tmpdir(), "simetra-publish-"))
  try {
    const code = pack(out)
    return code === 0 ? publish(out, dryRun) : code
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
}

process.exitCode = main()
