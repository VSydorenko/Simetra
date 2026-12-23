import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, it } from "vitest"

const REPO = fileURLToPath(new URL("../../..", import.meta.url))
const WORKFLOW = readFileSync(
  join(REPO, ".github/workflows/model-search.yml"),
  "utf8"
)
  .split("\n")
  .filter((line) => !/^\s*#/.test(line))
  .join("\n")

/** Текст job-а: від `\n  <name>:` до наступного job-а чи кінця файла. */
const job = (name: string) => {
  const start = WORKFLOW.indexOf(`\n  ${name}:`)
  expect(start, `no job ${name}`).toBeGreaterThan(-1)
  const next = WORKFLOW.slice(start + 1).search(/\n {2}[a-z][\w-]*:/)
  return next === -1
    ? WORKFLOW.slice(start)
    : WORKFLOW.slice(start, start + 1 + next)
}

// Властивість поза пошуком мала б лише свій закріплений сид назавжди.
it("searches every file with a property on the switch", () => {
  const files = execFileSync(
    "git",
    [
      ...["grep", "--untracked", "-lE", "\\b(propertyRun|judgedRun)\\("],
      ...["--", "packages/**/*.test.ts"],
    ],
    { cwd: REPO, encoding: "utf8" }
  )
    .trim()
    .split("\n")
    .filter((path) => !path.startsWith("packages/simetra/test/property-run"))
  const searched = [...WORKFLOW.matchAll(/^ +file: (\S+)$/gm)].map(
    ([, file]) => `packages/simetra/${file}`
  )
  expect(files.length).toBeGreaterThan(0)
  expect(searched.sort()).toEqual(files.sort())
})

// Код із форку не має виконуватись поруч із правом писати issue.
it("starts only by schedule and by hand", () => {
  const on = WORKFLOW.slice(
    WORKFLOW.indexOf("\non:"),
    WORKFLOW.indexOf("\npermissions:")
  )
  expect([...on.matchAll(/^ {2}(\w+):/gm)].map(([, name]) => name)).toEqual([
    "schedule",
    "workflow_dispatch",
  ])
})

it("writes issues only from the report job, only for main", () => {
  expect(WORKFLOW).toMatch(/\npermissions:\n {2}contents: read\n\n/)
  expect(WORKFLOW.match(/: write\b/g)).toHaveLength(1)
  const report = job("report")
  expect(report).toMatch(
    /\n {4}permissions:\n {6}contents: read\n {6}issues: write\n/
  )
  expect(report).toMatch(
    /\n {4}if: failure\(\) && github\.ref == 'refs\/heads\/main'\n/
  )
  // Токен із правом запису не дістається коду залежностей і тестів.
  for (const code of ["pnpm", "npm ", "vitest"])
    expect(report).not.toContain(code)
  expect(job("search")).not.toContain("permissions:")
  expect(job("search")).not.toContain("github.token")
})

// Підстановка `${{ }}` у тексті команди виконала б чужий рядок.
it("puts no expression into a command", () => {
  const commands = [...WORKFLOW.matchAll(/^( *)(?:- )?run:(.*(?:\n\1 +.*)*)/gm)]
  expect(commands.length).toBeGreaterThan(0)
  for (const [, , command] of commands) expect(command).not.toContain("${{")
})

it("pins every action by its commit", () => {
  const uses = [...WORKFLOW.matchAll(/uses: (\S+)/g)].map(
    ([, action]) => action
  )
  expect(uses.length).toBeGreaterThan(0)
  expect(uses.filter((a) => !/^\.\/|@[0-9a-f]{40}$/.test(a!))).toEqual([])
})

// Межа job-а дала б `cancelled` замість червоного.
it("ends a long search by the limit of the step, not of the job", () => {
  const search = job("search")
  const limit = (indent: number) =>
    Number(
      new RegExp(`\\n {${indent}}timeout-minutes: (\\d+)`).exec(search)?.[1]
    )
  expect(limit(8)).toBeGreaterThan(0)
  expect(limit(8)).toBeLessThan(limit(4))
})
