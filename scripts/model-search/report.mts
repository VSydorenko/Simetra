// Знахідки модельного пошуку → issue. Кличе `.github/workflows/model-search.yml`
// лише для прогону на `main`; читає файли, які пише `propertyRun`
// (`packages/simetra/test/property-run.ts`). Без знахідок (таймаут, збій
// встановлення) не робить нічого: червоним лишається сам прогін.
//
//   node scripts/model-search/report.mts <тека знахідок>
//
// Текст контрприкладу — дані: у `gh` він іде файлом, а команда кличеться без
// оболонки.
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Finding } from "../../packages/simetra/test/property-run.ts"

/** Тіло issue GitHub — до 65 536 символів: решта лишається в артефакті прогону. */
const ERROR_MAX = 8_000
const COUNTEREXAMPLE_MAX = 40_000

const TEXT_FIELDS = [
  "property",
  "file",
  "test",
  "path",
  "error",
  "counterexample",
] as const

export function parseFinding(name: string, text: string): Finding {
  const value = JSON.parse(text) as Record<string, unknown>
  const bad = [
    ...TEXT_FIELDS.filter((field) => typeof value[field] !== "string"),
    ...["seed", "runs"].filter((field) => !Number.isInteger(value[field])),
  ]
  if (bad.length > 0)
    throw new Error(
      `model-search.bad-finding: ${name} has no valid ${bad.join(", ")}. ` +
        "Rule: a finding file is what propertyRun writes (the Finding type). " +
        "Fix: bring packages/simetra/test/property-run.ts and this script to one form."
    )
  return value as unknown as Finding
}

/**
 * The message without what differs between two counterexamples of one defect:
 * the moment of the run, the object, numbers, ids, lists of them and sort
 * values.
 */
export function normalized(error: string): string {
  let text = error
  // Вкладені об'єкти згортаються зсередини.
  for (let before = ""; before !== text;) {
    before = text
    text = text.replaceAll(/\{[^{}]*\}/g, "…")
  }
  return (
    text
      .replaceAll(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi, "#")
      // Об'єкт — теж дані прогону: та сама вада показує себе на будь-якому.
      .replaceAll(/\b[A-Z]\p{L}+\.[A-Z]\p{L}+/gu, "…")
      // Значення сортування в дужках: `(null, t3)`, `(o20)`.
      .replaceAll(/\([^()\n]*\d[^()\n]*\)/g, "(…)")
      // Цифра впритул до літери — назва правила (`O2`, `Ж4`), а не число.
      .replaceAll(/(?<![\p{L}\d])-?\d+(?:\.\d+)?/gu, "#")
      .replaceAll(/#(?:, ?#)+/g, "#")
      // Мить прогону, на якій вада проявилась: `step 3 {…}: `, `drain 0: `, `o3 1: `.
      .replaceAll(/\b(?:step|drain|o3) #[^:"]*: /g, "")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "")
      .slice(0, 2)
      .join("\n")
  )
}

/** Hidden in the issue: names the property and the message, so a repeat finds it. */
export const markerOf = ({ property, error }: Finding): string =>
  // Хеш, а не текст: `-->` у повідомленні закрив би коментар.
  `<!-- model-search:${createHash("sha256")
    .update(`${property}\n${normalized(error)}`)
    .digest("hex")
    .slice(0, 32)} -->`

const cut = (text: string, max: number) =>
  text.length <= max
    ? text
    : `${text.slice(0, max)}\n… (обрізано, повний текст — в артефакті прогону)`

/** A code block that its own content cannot close. */
export function fenced(text: string): string {
  const longest = Math.max(
    0,
    ...[...text.matchAll(/`+/g)].map(([run]) => run.length)
  )
  const fence = "`".repeat(Math.max(3, longest + 1))
  return `${fence}text\n${text}\n${fence}`
}

export function bodyOf(finding: Finding, run: string, commit: string): string {
  const { property, file, test, seed, path, runs } = finding
  const level = file.endsWith(".db.test.ts") ? "db" : "unit"
  return [
    markerOf(finding),
    `Модельний пошук знайшов контрприклад. Прогін: ${run}, коміт ${commit}.`,
    fenced(
      [
        `property: ${property}`,
        `file: ${file}`,
        `test: ${test}`,
        `seed: ${seed}`,
        `path: ${path}`,
        `runs: ${runs}`,
      ].join("\n")
    ),
    "**Повідомлення**",
    fenced(cut(finding.error, ERROR_MAX)),
    "**Контрприклад** (після звуження)",
    fenced(cut(finding.counterexample, COUNTEREXAMPLE_MAX)),
    "**Повторити** (на тому самому коміті)",
    fenced(
      `CORE_MODEL_SEED=${seed} CORE_MODEL_RUNS=${runs} run-tests ${level} --filter ${file}`
    ),
    "Закріпити знахідку — кроками контрприкладу, не лише сидом. Джитер і ключі " +
      `прогону йшли з того самого сида (у моделі ядра — \`runState.pinnedRandom = ${seed}\`): ` +
      "`.agents/skills/writing-tests/references/stacks-and-ci.md`.",
  ].join("\n\n")
}

/** The findings of a run; other files of the directory are for the summary. */
export const readFindings = (dir: string): Finding[] =>
  existsSync(dir)
    ? readdirSync(dir)
        .filter((name) => name.endsWith(".json"))
        .sort()
        .map((name) =>
          parseFinding(name, readFileSync(join(dir, name), "utf8"))
        )
    : []

const gh = (args: readonly string[]) =>
  execFileSync("gh", args, {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "inherit"],
  }).trim()

function report(findings: readonly Finding[]): void {
  const { GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_SHA } =
    process.env
  const run = `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`
  // Перелік, а не пошук GitHub: індекс пошуку відстає, і друга знахідка
  // створила б другу issue.
  const open = JSON.parse(
    gh([
      ...["issue", "list", "--state", "open", "--label", "bug"],
      ...["--limit", "1000", "--json", "number,body"],
    ])
  ) as { number: number; body: string }[]
  const known = open.map(({ number, body }) => ({ id: String(number), body }))
  const dir = mkdtempSync(join(tmpdir(), "model-search-"))
  try {
    for (const finding of findings) {
      const marker = markerOf(finding)
      const body = bodyOf(finding, run, GITHUB_SHA ?? "")
      const file = join(dir, "body.md")
      writeFileSync(file, body)
      const same = known.find((issue) => issue.body.includes(marker))
      if (same !== undefined) {
        gh(["issue", "comment", same.id, "--body-file", file])
        console.log(`model-search: ${finding.property}: comment on ${same.id}`)
        continue
      }
      const [message = ""] = normalized(finding.error).split("\n")
      const title = `Модельний пошук: ${finding.property}: ${message}`
      const url = gh([
        ...["issue", "create", "--label", "bug", "--body-file", file],
        ...["--title", title.slice(0, 200)],
      ])
      known.push({ id: url, body })
      console.log(`model-search: ${finding.property}: created ${url}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const [dir] = process.argv.slice(2)
  if (dir === undefined)
    throw new Error(
      "model-search.no-directory: the directory of findings is not given. " +
        "Rule: the script reads the files propertyRun wrote. " +
        "Fix: node scripts/model-search/report.mts <directory>."
    )
  const findings = readFindings(dir)
  if (findings.length === 0)
    console.log(
      "model-search: the run is red without a counterexample; no issue is made. Read the log of the red job."
    )
  else report(findings)
}
