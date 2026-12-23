import { spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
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
import { markerOf } from "../../../scripts/model-search/report.mts"

// Повний шлях червоного пошуку без GitHub: справжні `search.sh`, `summary.mts` і
// `report.mts`, підставні `pnpm` (сам пошук) і `gh`.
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
  command(
    "gh",
    `echo "$*" >> "${root}/gh"; [ "$2" = list ] && echo "[]" || echo url`
  )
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
/** The jobs after the search: the summary and the calls of `gh`. */
function after() {
  const summary = start(
    process.execPath,
    [join(SCRIPTS, "summary.mts"), dir],
    {}
  )
  const report = start(process.execPath, [join(SCRIPTS, "report.mts"), dir], {})
  expect(report.status, report.stderr).toBe(0)
  expect(summary.status, summary.stderr).toBe(1)
  expect(readFileSync(join(root, "summary.md"), "utf8")).toContain(
    summary.stdout.trim()
  )
  const calls = join(root, "gh")
  return {
    summary: summary.stdout.trim().split("\n"),
    created: existsSync(calls)
      ? readFileSync(calls, "utf8").match(/issue create/g)?.length
      : 0,
  }
}
const finds = `echo '${JSON.stringify(FINDING)}' > "$CORE_MODEL_FINDINGS/a.json"`

it("a search the time limit cut is named so and makes no issue", () => {
  const { status } = search("exec sleep 60", 0, 1, 1)
  expect(status).not.toBe(0)
  expect(after()).toEqual({
    summary: ["interrupted by the time limit: row 0"],
    created: 0,
  })
})

it("a finding is named so and makes an issue", () => {
  expect(search(`${finds}; exit 1`).status).toBe(1)
  expect(after()).toEqual({
    summary: [
      `finding: core-model/plain, seed 11: O2: view # has no promise ${markerOf(FINDING)}`,
      "red: row 0, read its log",
    ],
    created: 1,
  })
})

it("a finding written before the cut survives it", () => {
  search(`${finds}; exec sleep 60`, 0, 1, 1)
  expect(after()).toEqual({
    summary: [
      `finding: core-model/plain, seed 11: O2: view # has no promise ${markerOf(FINDING)}`,
      "interrupted by the time limit: row 0",
    ],
    created: 1,
  })
})

it("a property cut by its own budget makes no issue", () => {
  search(`echo slow > "$CORE_MODEL_FINDINGS/slow-1.interrupted"; exit 1`)
  expect(after()).toEqual({
    summary: [
      "interrupted by its own time budget: slow",
      "red: row 0, read its log",
    ],
    created: 0,
  })
})

it("a job without an outcome is counted, a green one is not named", () => {
  expect(search("exit 0", 0, 3).status).toBe(0)
  search("exit 1", 1, 3)
  expect(after()).toEqual({
    summary: [
      "red: row 1, read its log",
      "no outcome: 1 search job(s) (a failed setup or the job limit)",
    ],
    created: 0,
  })
})

it("a run without any outcome is no finding", () => {
  expect(after()).toEqual({
    summary: [
      "no outcome: no search job reached its end (a failed setup or the job limit)",
    ],
    created: 0,
  })
})

it("an unreadable file is a line of the summary, the rest is still told", () => {
  search(`${finds}; exit 1`)
  writeFileSync(join(dir, "b.json"), "::error::{")
  mkdirSync(join(dir, "c.interrupted"))
  const summary = start(
    process.execPath,
    [join(SCRIPTS, "summary.mts"), dir],
    {}
  )
  expect(summary.status).toBe(1)
  const lines = summary.stdout.trim().split("\n")
  expect(lines.map((line) => line.split(":")[0])).toEqual([
    "finding",
    "red",
    "unreadable",
    "unreadable",
  ])
  expect(summary.stdout).not.toMatch(/^\s*::/m)
})
