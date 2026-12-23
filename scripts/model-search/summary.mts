// Підсумок червоного модельного пошуку: знахідка, обрив за часом чи інший збій.
// Іде окремим job-ом: він бачить і те, що обірвало job пошуку цілком. Issue
// створює лише `report.mts`, і лише зі знахідок.
//
//   node scripts/model-search/summary.mts <тека артефактів>
import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import {
  fenced,
  markerOf,
  normalized,
  oneLine,
  readFindings,
} from "./report.mts"

const [dir] = process.argv.slice(2)
if (dir === undefined)
  throw new Error(
    "model-search.no-directory: the directory of artifacts is not given. " +
      "Rule: the script reads what search.sh and propertyRun wrote. " +
      "Fix: node scripts/model-search/summary.mts <directory>."
  )
const names = existsSync(dir) ? readdirSync(dir).sort() : []
const { findings, unread } = readFindings(dir)
const lost = [...unread]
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
  // Маркер той самий, що в issue: за ним прогін гілки звіряють з відомими.
  ...findings.map(
    (finding) =>
      `finding: ${finding.property}, seed ${finding.seed}: ${oneLine(normalized(finding.error).split("\n")[0] ?? "").slice(0, 300)} ${markerOf(finding)}`
  ),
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
