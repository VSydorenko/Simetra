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
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { markerOf, normalized } from "../../../scripts/model-search/report.mts"
import type { Finding } from "./property-run"

// Скрипт лежить у корені репо, де немає vitest: його тести — тут. `gh`
// підставний: пише кожен виклик і веде перелік issue, як справжній.
const SCRIPT = fileURLToPath(
  new URL("../../../scripts/model-search/report.mts", import.meta.url)
)
const FAKE_GH = `#!/usr/bin/env node
const { existsSync, readFileSync, writeFileSync } = require("node:fs")
const file = process.env.FAKE_GH_STATE
const state = existsSync(file)
  ? JSON.parse(readFileSync(file, "utf8"))
  : { issues: [], comments: [], calls: [] }
const args = process.argv.slice(2)
const option = (name) => args[args.indexOf(name) + 1]
const body = () => readFileSync(option("--body-file"), "utf8")
state.calls.push(args)
if (args[1] === "list") console.log(JSON.stringify(state.issues))
if (args[1] === "create") {
  const number = state.issues.length + 1
  state.issues.push({ number, title: option("--title"), label: option("--label"), body: body() })
  console.log("https://github.test/issues/" + number)
}
if (args[1] === "comment") state.comments.push({ on: args[2], body: body() })
writeFileSync(file, JSON.stringify(state))
`

interface GhState {
  issues: { number: number; title: string; label: string; body: string }[]
  comments: { on: string; body: string }[]
  calls: string[][]
}

const FINDING: Finding = {
  property: "core-model/plain",
  file: "packages/simetra/src/data/store/__tests__/model.test.ts",
  test: "core model > judges O1–O4",
  seed: 11,
  path: "3:1",
  runs: 4,
  error: 'step 3 {"t":"answer","at":{"n":1}}: O2: view 5 has no promise',
  counterexample: '[[{"t":"sub","v":0}],false,"full"]',
}
/** The same defect on another seed: other steps, other numbers. */
const AGAIN: Finding = {
  ...FINDING,
  seed: 12,
  path: "88:2:1",
  error: 'step 17 {"t":"time","ms":500}: O2: view 2 has no promise',
  counterexample: '[[{"t":"time","ms":500}],true,"scroll"]',
}

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "model-search-test-"))
  mkdirSync(join(root, "bin"))
  writeFileSync(join(root, "bin/gh"), FAKE_GH)
  chmodSync(join(root, "bin/gh"), 0o755)
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

/** One run of the workflow: its findings go to the script. */
function run(...findings: (Finding | object)[]) {
  const dir = mkdtempSync(join(root, "findings-"))
  findings.forEach((finding, i) =>
    writeFileSync(join(dir, `${i}.json`), JSON.stringify(finding))
  )
  return start(dir)
}
const start = (dir: string) =>
  spawnSync(process.execPath, [SCRIPT, dir], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${join(root, "bin")}${delimiter}${process.env.PATH}`,
      FAKE_GH_STATE: join(root, "state.json"),
      GITHUB_SERVER_URL: "https://github.test",
      GITHUB_REPOSITORY: "o/r",
      GITHUB_RUN_ID: "77",
      GITHUB_SHA: "abc",
    },
  })
const state = (): GhState =>
  JSON.parse(readFileSync(join(root, "state.json"), "utf8")) as GhState

describe("the issue of a search finding", () => {
  it("two runs with one defect make one issue and one comment", () => {
    expect(run(FINDING).status).toBe(0)
    expect(run(AGAIN).status).toBe(0)
    const { issues, comments } = state()
    expect(issues).toHaveLength(1)
    expect(issues[0]).toMatchObject({ label: "bug" })
    expect(issues[0]!.body).toContain("seed: 11")
    expect(issues[0]!.body).toContain("path: 3:1")
    expect(issues[0]!.body).toContain(FINDING.counterexample)
    expect(comments.map((c) => c.on)).toEqual(["1"])
    expect(comments[0]!.body).toContain("seed: 12")
    expect(comments[0]!.body).toContain(AGAIN.counterexample)
  })

  it("another property makes a second issue, in one run too", () => {
    const other = { ...FINDING, property: "core-model/wide" }
    expect(run(FINDING, other).status).toBe(0)
    expect(state().issues).toHaveLength(2)
    expect(state().comments).toEqual([])
  })

  it("another message of the same property makes a second issue", () => {
    run(FINDING)
    run({ ...FINDING, error: "step 3: O3: view 5 is behind the server" })
    expect(state().issues).toHaveLength(2)
  })

  it("quotes, backticks and $( ) of a counterexample stay text", () => {
    const ran = join(root, "ran")
    const evil = `'"; touch ${ran}; $(touch ${ran}) \`touch ${ran}\` \`\`\`\` --> @someone\n\`\`\`\n# out`
    const finding = { ...FINDING, error: evil, counterexample: evil }
    expect(run(finding).status).toBe(0)
    expect(run(finding).status).toBe(0)
    const { issues, comments, calls } = state()
    expect(existsSync(ran)).toBe(false)
    expect(issues).toHaveLength(1)
    expect(comments).toHaveLength(1)
    // Огорожа довша за найдовший ряд лапок усередині: текст її не закриє.
    expect(issues[0]!.body).toContain(`\`\`\`\`\`text\n${evil}\n\`\`\`\`\``)
    // Контрприклад іде файлом, а не аргументом команди.
    expect(calls.flat().filter((arg) => arg.includes("# out"))).toEqual([])
  })

  it("a red run without a finding makes no issue", () => {
    expect(run()).toMatchObject({ status: 0 })
    const absent = start(join(root, "absent"))
    expect(absent.status).toBe(0)
    expect(absent.stdout).toContain("without a counterexample")
    expect(existsSync(join(root, "state.json"))).toBe(false)
  })

  it("a file of another form is refused by its name", () => {
    const { status, stderr } = run({ property: "x" })
    expect(status).not.toBe(0)
    expect(stderr).toContain("model-search.bad-finding: 0.json")
    expect(existsSync(join(root, "state.json"))).toBe(false)
  })

  it("a long counterexample fits the limit of an issue body", () => {
    run({
      ...FINDING,
      error: "x".repeat(100_000),
      counterexample: "y".repeat(200_000),
    })
    expect(state().issues[0]!.body.length).toBeLessThan(65_536)
  })
})

describe("the marker of a finding", () => {
  it("ignores steps, numbers and ids, not the rule", () => {
    expect(normalized(FINDING.error)).toBe("O2: view # has no promise")
    // Справжні повідомлення однієї вади на двох сидах.
    expect(
      normalized("view 15: row 1 placed by (null, t3), shows (null, m14)")
    ).toBe(normalized("view 11: row 4 placed by (t1), shows (o20)"))
    expect(normalized("Catalog.Task/a1: hidden, no such row")).toBe(
      normalized("Catalog.Organization/a1: hidden, no such row")
    )
    expect(normalized("drain 0: a1: lines of a removed owner")).toBe(
      normalized('step 7 {"t":"sub","v":0}: a1: lines of a removed owner')
    )
    expect(normalized("window 1,2,3 ⊄ server 4,5")).toBe(
      normalized("window 7,8 ⊄ server 9")
    )
    expect(normalized("O2: view 1")).not.toBe(normalized("O3: view 1"))
    const at = (id: string) => ({ ...FINDING, error: `row ${id} is lost` })
    expect(markerOf(at("a0000000-0000-4000-8000-00000000000b"))).toBe(
      markerOf(at("c1234567-89ab-4def-a012-3456789abcde"))
    )
  })
})
