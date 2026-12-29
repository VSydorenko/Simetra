// Підсумок червоного модельного пошуку: знахідка, обрив за часом чи інший збій.
// Іде окремим job-ом: він бачить і те, що обірвало job пошуку цілком. Знахідку
// читає людина чи агент, що запустив пошук; кроки контрприкладу — в артефакті.
//
//   node scripts/model-search/summary.mts <тека артефактів>
import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { Finding } from "../../packages/simetra/test/property-run.ts"

/**
 * One line of the summary. The artifact is untrusted: a control character or a
 * line that starts with `::` or holds `##[` would reach the runner as a
 * workflow command.
 */
const oneLine = (text: string): string =>
  text
    .replaceAll(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ")
    // Увесь ряд `#`: заміна самого `##[` лишала б його з `###[`.
    .replaceAll(/#{2,}\[/g, "#[")
    .replace(/^[\s:]+/, "")

/** A code block that its own content cannot close. */
function fenced(text: string): string {
  const longest = Math.max(
    0,
    ...[...text.matchAll(/`+/g)].map(([run]) => run.length)
  )
  const fence = "`".repeat(Math.max(3, longest + 1))
  return `${fence}text\n${text}\n${fence}`
}

const [dir] = process.argv.slice(2)
if (dir === undefined)
  throw new Error(
    "model-search.no-directory: the directory of artifacts is not given. " +
      "Rule: the script reads what search.sh and propertyRun wrote. " +
      "Fix: node scripts/model-search/summary.mts <directory>."
  )
const names = existsSync(dir) ? readdirSync(dir).sort() : []
const lost: string[] = []
// Файли читаються по одному: нечитний не ховає решти.
const findings = names
  .filter((name) => name.endsWith(".json"))
  .flatMap((name) => {
    try {
      const { property, seed, error } = JSON.parse(
        readFileSync(join(dir, name), "utf8")
      ) as Finding
      return [`finding: ${property}, seed ${seed}: ${error}`.slice(0, 600)]
    } catch (error) {
      lost.push(`${name}: ${String(error)}`)
      return []
    }
  })
const texts = (suffix: string) =>
  names
    .filter((name) => name.endsWith(suffix))
    .flatMap((name) => {
      try {
        return [readFileSync(join(dir, name), "utf8").trim().slice(0, 300)]
      } catch (error) {
        lost.push(`${name}: ${String(error)}`)
        return []
      }
    })

const outcomes = texts(".outcome").map((line) => {
  const [name = "", outcome = "", total = "0"] = line.split("\t")
  return { name, outcome, total: Number(total) }
})
const missing = (outcomes[0]?.total ?? 0) - outcomes.length

const lines = [
  ...findings,
  ...outcomes
    .filter(({ outcome }) => outcome === "interrupted")
    .map(({ name }) => `interrupted by the time limit: ${name}`),
  ...texts(".interrupted").map(
    (property) => `interrupted by its own time budget: ${property}`
  ),
  ...outcomes
    .filter(({ outcome }) => outcome === "red")
    .map(({ name }) => `red: ${name}, read its log`),
  ...(outcomes.length === 0
    ? [
        "no outcome: no search job reached its end (a failed setup or the job limit)",
      ]
    : missing > 0
      ? [
          `no outcome: ${missing} search job(s) (a failed setup or the job limit)`,
        ]
      : []),
  ...lost.map((why) => `unreadable: ${why}`),
]
const text = lines.map(oneLine).join("\n")
console.log(text)
const file = process.env.GITHUB_STEP_SUMMARY
if (file !== undefined && file !== "")
  appendFileSync(file, `### Model search\n\n${fenced(text)}\n`)
// Job, обірваний своєю межею, GitHub показує як `cancelled`: червоним прогін
// робить цей job.
process.exitCode = 1
