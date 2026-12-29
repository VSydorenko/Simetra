import { spawnSync } from "node:child_process"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, expect, it } from "vitest"

// Повний шлях червоного пошуку без GitHub: справжні `search.sh` і `summary.mts`,
// підставний `pnpm` (сам пошук).
const SCRIPTS = fileURLToPath(
  new URL("../../../scripts/model-search", import.meta.url)
)
const FINDING = {
  property: "core-model/plain",
  file: "packages/simetra/src/data/store/__tests__/model.test.ts",
  test: "core model",
  seed: 11,
  path: "3:1",
  runs: 4,
  error: "step 3: O2: view 5 has no promise",
  counterexample: "[[]]",
}

let root: string
let dir: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "model-search-summary-"))
  dir = join(root, "findings")
  mkdirSync(join(root, "bin"))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function command(name: string, body: string) {
  writeFileSync(join(root, "bin", name), `#!/bin/sh\n${body}\n`)
  chmodSync(join(root, "bin", name), 0o755)
}
const start = (file: string, args: string[], env: Record<string, string>) =>
  spawnSync(file, args, {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${join(root, "bin")}${delimiter}${process.env.PATH}`,
      GITHUB_STEP_SUMMARY: join(root, "summary.md"),
      ...env,
    },
  })
/** One row of the matrix; `body` is what the search does. */
function search(body: string, index = 0, total = 1, limit = 30) {
  command("pnpm", body)
  return start(join(SCRIPTS, "search.sh"), [], {
    PROJECT: "unit",
    FILE: "f",
    NAME: `row ${index}`,
    INDEX: String(index),
    TOTAL: String(total),
    LIMIT_SECONDS: String(limit),
    CORE_MODEL_FINDINGS: dir,
  })
}
/** The lines of the summary job. */
function after() {
  const summary = start(
    process.execPath,
    [join(SCRIPTS, "summary.mts"), dir],
    {}
  )
  expect(summary.status, summary.stderr).toBe(1)
  expect(readFileSync(join(root, "summary.md"), "utf8")).toContain(
    summary.stdout.trim()
  )
  return summary.stdout.trim().split("\n")
}
const FOUND =
  "finding: core-model/plain, seed 11: step 3: O2: view 5 has no promise"
const finds = `echo '${JSON.stringify(FINDING)}' > "$CORE_MODEL_FINDINGS/a.json"`

it("a search the time limit cut is named so", () => {
  const { status } = search("exec sleep 60", 0, 1, 1)
  expect(status).not.toBe(0)
  expect(after()).toEqual(["interrupted by the time limit: row 0"])
})

it("a finding is named so", () => {
  expect(search(`${finds}; exit 1`).status).toBe(1)
  expect(after()).toEqual([FOUND, "red: row 0, read its log"])
})

it("a finding written before the cut survives it", () => {
  search(`${finds}; exec sleep 60`, 0, 1, 1)
  expect(after()).toEqual([FOUND, "interrupted by the time limit: row 0"])
})

it("a property cut by its own budget is named so", () => {
  search(`echo slow > "$CORE_MODEL_FINDINGS/slow-1.interrupted"; exit 1`)
  expect(after()).toEqual([
    "interrupted by its own time budget: slow",
    "red: row 0, read its log",
  ])
})

it("a job without an outcome is counted, a green one is not named", () => {
  expect(search("exit 0", 0, 3).status).toBe(0)
  search("exit 1", 1, 3)
  expect(after()).toEqual([
    "red: row 1, read its log",
    "no outcome: 1 search job(s) (a failed setup or the job limit)",
  ])
})

it("a run without any outcome is no finding", () => {
  expect(after()).toEqual([
    "no outcome: no search job reached its end (a failed setup or the job limit)",
  ])
})

it("an unreadable file is a line of the summary, the rest is still told", () => {
  search(`${finds}; exit 1`)
  writeFileSync(join(dir, "b.json"), "::error::{")
  mkdirSync(join(dir, "c.interrupted"))
  const lines = after()
  expect(lines.map((line) => line.split(":")[0])).toEqual([
    "finding",
    "red",
    "unreadable",
    "unreadable",
  ])
})

it.each([
  "::error::boom",
  "a ##[add-mask]y",
  "a #####[add-mask]y",
  "a\r\n::x::",
])("the message %j reaches the log as no command of the runner", (error) => {
  mkdirSync(dir)
  const finding = JSON.stringify({ ...FINDING, property: error, error })
  writeFileSync(join(dir, "a.json"), finding)
  writeFileSync(join(dir, "b.interrupted"), error)
  const lines = after()
  expect(lines).toHaveLength(3)
  for (const line of lines) expect(line).not.toMatch(/^\s*::|##\[|\p{Cc}/u)
})
