// Знахідки модельного пошуку → issue. Кличе `.github/workflows/model-search.yml`
// лише для прогону на `main`; читає файли, які пише `propertyRun`
// (`packages/simetra/test/property-run.ts`). Без знахідок (таймаут, збій
// встановлення) не робить нічого: червоним лишається сам прогін. Відома знахідка
// (її маркер уже є у відкритій issue) — лише рядок журналу: коментар щоночі слав
// би лист, доки ваду не виправлять, а новий сид і так є в `Summary` й артефакті.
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

/** Межа тіла issue в GitHub — 65 536 символів; решта лишається в артефакті. */
const BODY_MAX = 65_000
const ERROR_MAX = 8_000
const COUNTEREXAMPLE_MAX = 40_000
/** Більше знахідок за прогін — не пошук, а зламана гілка чи чужі файли. */
const FINDINGS_MAX = 30

/**
 * One line for the log and the title. The artifact is untrusted: a control
 * character or a line that starts with `::` or holds `##[` would reach the
 * runner as a workflow command.
 */
export const oneLine = (text: string): string =>
  text
    .replaceAll(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ")
    // Увесь ряд `#`: заміна самого `##[` лишала б його з `###[`.
    .replaceAll(/#{2,}\[/g, "#[")
    .replace(/^[\s:]+/, "")

const messageOf = (error: unknown) =>
  oneLine(error instanceof Error ? error.message : String(error)).slice(0, 500)

/** The form of every field; `file` and `path` go into a command to copy. */
const FORM: Readonly<Record<keyof Finding, (value: unknown) => boolean>> = {
  property: (v) =>
    typeof v === "string" && v !== "" && v.length <= 200 && oneLine(v) === v,
  file: (v) =>
    typeof v === "string" &&
    v.length <= 300 &&
    /^packages\/[\w./-]+\.test\.ts$/.test(v) &&
    !v.includes(".."),
  test: (v) => typeof v === "string",
  seed: Number.isInteger,
  path: (v) => typeof v === "string" && v.length <= 5_000 && /^[\d:]*$/.test(v),
  runs: Number.isInteger,
  error: (v) => typeof v === "string",
  counterexample: (v) => typeof v === "string",
}

export function parseFinding(name: string, text: string): Finding {
  const value = JSON.parse(text) as Record<string, unknown> | null
  const bad = Object.entries(FORM)
    .filter(([field, valid]) => !valid(value?.[field]))
    .map(([field]) => field)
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
/** Data of a finding; a comment in it must not pass for the marker of another. */
const quoted = (text: string, max: number) =>
  fenced(cut(text, max).replaceAll("<!--", "<! --"))

export function bodyOf(finding: Finding, run: string, commit: string): string {
  const { property, file, test, seed, path, runs } = finding
  const level = file.endsWith(".db.test.ts") ? "db" : "unit"
  const body = (max: number) =>
    [
      markerOf(finding),
      `Модельний пошук знайшов контрприклад. Прогін: ${run}, коміт ${commit}.`,
      quoted(
        [
          `property: ${property}`,
          `file: ${file}`,
          `test: ${oneLine(test).slice(0, 500)}`,
          `seed: ${seed}`,
          `path: ${path}`,
          `runs: ${runs}`,
        ].join("\n"),
        ERROR_MAX
      ),
      "**Повідомлення**",
      quoted(finding.error, Math.min(max, ERROR_MAX)),
      "**Контрприклад**",
      quoted(finding.counterexample, max),
      "**Повторити** (на тому самому коміті)",
      fenced(
        `CORE_MODEL_SEED=${seed} CORE_MODEL_RUNS=${runs} run-tests ${level} --filter ${file}`
      ),
      "Закріпити знахідку — кроками контрприкладу, не лише сидом. Джитер і ключі " +
        `прогону йшли з того самого сида (у моделі ядра — \`runState.pinnedRandom = ${seed}\`): ` +
        "`.agents/skills/writing-tests/references/stacks-and-ci.md`.",
    ].join("\n\n")
  // Огорожа росте з рядом лапок у тексті, тож самої довжини полів замало.
  // Коротшають поля, а не готове тіло: маркер і кінці блоків лишаються цілі.
  let max = COUNTEREXAMPLE_MAX
  while (body(max).length > BODY_MAX) max = Math.floor(max / 2)
  return body(max)
}

/** Files of a run read one by one: an unreadable one does not hide the rest. */
export function readFindings(dir: string): {
  readonly findings: readonly Finding[]
  readonly unread: readonly string[]
} {
  const findings: Finding[] = []
  const unread: string[] = []
  const names = existsSync(dir) ? readdirSync(dir).sort() : []
  for (const name of names.filter((n) => n.endsWith(".json")))
    try {
      findings.push(parseFinding(name, readFileSync(join(dir, name), "utf8")))
    } catch (error) {
      unread.push(oneLine(`${name}: ${messageOf(error)}`))
    }
  return { findings, unread }
}

const gh = (args: readonly string[]) =>
  execFileSync("gh", args, {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    // Помилку `gh` друкує той, хто ловить виняток: одним чистим рядком.
    stdio: ["ignore", "pipe", "pipe"],
  }).trim()

/** Prints the failure and goes on; the exit code stays red. */
function failed(what: string, error: unknown): void {
  console.error(`model-search.failed: ${oneLine(what)}: ${messageOf(error)}`)
  process.exitCode = 1
}

function report(findings: readonly Finding[]): void {
  const { GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_SHA } =
    process.env
  const run = `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`
  // Перелік, а не пошук GitHub: індекс пошуку відстає, і друга знахідка
  // створила б другу issue. Без переліку issue не створює ніхто.
  // Закрита як «не плануємо» — теж відома: її вже розглянули. Закрита як
  // виправлена — ні: та сама знахідка тоді означає, що вада повернулась.
  const known = (
    JSON.parse(
      gh([
        ...["issue", "list", "--state", "all", "--label", "bug"],
        ...["--limit", "5000", "--json", "number,body,state,stateReason"],
      ])
    ) as {
      number: number
      body: string
      state: string
      stateReason: string | null
    }[]
  ).filter(
    (issue) => issue.state === "OPEN" || issue.stateReason === "NOT_PLANNED"
  )
  const dir = mkdtempSync(join(tmpdir(), "model-search-"))
  try {
    for (const finding of findings)
      try {
        const marker = markerOf(finding)
        const same = known.find((issue) => issue.body.includes(marker))
        if (same !== undefined) {
          console.log(
            `model-search: ${finding.property}: known, issue #${same.number}`
          )
          continue
        }
        const file = join(dir, "body.md")
        writeFileSync(file, bodyOf(finding, run, GITHUB_SHA ?? ""))
        const [message = ""] = normalized(finding.error).split("\n")
        const title = `Модельний пошук: ${finding.property}: ${message}`
        const url = gh([
          ...["issue", "create", "--label", "bug", "--body-file", file],
          ...["--title", oneLine(title).slice(0, 200)],
        ])
        console.log(
          `model-search: ${finding.property}: created ${oneLine(url)}`
        )
      } catch (error) {
        failed(finding.property, error)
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
  const { findings, unread } = readFindings(dir)
  for (const why of unread) failed("unreadable finding", why)
  if (findings.length > FINDINGS_MAX)
    failed(
      "model-search.too-many-findings",
      `the run has ${findings.length} findings, only the first ${FINDINGS_MAX} are reported. ` +
        "Rule: one run makes no flood of issues. " +
        "Fix: read the Summary job of the run; a break this wide is one defect, not many."
    )
  if (findings.length === 0)
    console.log(
      "model-search: the run is red without a counterexample; no issue is made. Read the log of the red job."
    )
  else
    try {
      report(findings.slice(0, FINDINGS_MAX))
    } catch (error) {
      failed("cannot list the open issues, no issue is made", error)
    }
}
