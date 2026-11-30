// Рішення «публікувати пререліз із цього коміту чи ні» для автоматичного
// запуску після зеленого CI на `main` (docs/architecture/release.md). Пише
// `publish=true|false` у `$GITHUB_OUTPUT` і причину в журнал; нічого не
// публікує й не змінює.
//
//   node scripts/release/should-prerelease.mts
import { spawnSync } from "node:child_process"
import { appendFileSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { decidePrerelease } from "./prerelease.mts"
import { publishedState } from "./registry.mts"

const REPO = resolve(import.meta.dirname, "../..")

function run(cmd: string, args: string[]) {
  const r = spawnSync(cmd, args, { cwd: REPO, encoding: "utf8" })
  return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr }
}

const manifest = JSON.parse(
  readFileSync(join(REPO, "packages/simetra/package.json"), "utf8")
) as { name: string; version: string }

// Стабільна версія в HEAD, якої ще немає в реєстрі, — реліз у польоті
const stable = !manifest.version.includes("-")
const releasePending =
  stable &&
  publishedState(
    run("npm", [
      "view",
      `${manifest.name}@${manifest.version}`,
      "version",
      "--json",
    ]),
    manifest.version
  ) === "absent"

// `gitHead` останньої версії під `next`: його кладе в маніфест
// `prepare-prerelease.mts`, бо tarball з `pnpm pack` сам його не несе
const view = run("npm", ["view", `${manifest.name}@next`, "gitHead", "--json"])
let lastHead: string | undefined
if (view.code === 0) {
  const out = view.stdout.trim()
  lastHead = out === "" ? undefined : (JSON.parse(out) as string)
} else if (!/\bE404\b/.test(view.stderr)) {
  // Збій мережі не читається як «немає пререлізу»: це опублікувало б зайве
  throw new Error(`npm view failed: ${view.stderr.trim()}`)
}

let changed: string[] | undefined
if (lastHead !== undefined) {
  const diff = run("git", ["diff", "--name-only", `${lastHead}..HEAD`])
  changed =
    diff.code === 0 ? diff.stdout.split("\n").filter(Boolean) : undefined
}

const decision = decidePrerelease({ releasePending, lastHead, changed })
console.log(
  `prerelease: ${decision.publish ? "publish" : "skip"} — ${decision.reason}`
)
if (process.env.GITHUB_OUTPUT)
  appendFileSync(process.env.GITHUB_OUTPUT, `publish=${decision.publish}\n`)
