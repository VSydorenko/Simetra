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
import {
  markerOf,
  normalized,
  parseFinding,
} from "../../../scripts/model-search/report.mts"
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
  : { issues: [], calls: [] }
const args = process.argv.slice(2)
const option = (name) => args[args.indexOf(name) + 1]
const body = () => readFileSync(option("--body-file"), "utf8")
state.calls.push(args)
const broken = process.env.FAKE_GH_FAIL
if (broken && args.join(" ").includes(broken)) {
  console.error("::error::gh is broken")
  process.exit(1)
}
if (args[1] === "list") console.log(JSON.stringify(state.issues))
if (args[1] === "create") {
  const number = state.issues.length + 1
  state.issues.push({ number, title: option("--title"), label: option("--label"), body: body(), state: "OPEN", stateReason: "" })
  console.log("https://github.test/issues/" + number)
}
writeFileSync(file, JSON.stringify(state))
`

interface GhState {
  issues: { number: number; title: string; label: string; body: string }[]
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
  return start(written(findings))
}
function written(findings: readonly object[]) {
  const dir = mkdtempSync(join(root, "findings-"))
  findings.forEach((finding, i) =>
    writeFileSync(
      join(dir, `${String(i).padStart(2, "0")}.json`),
      JSON.stringify(finding)
    )
  )
  return dir
}
/** What the runner would take for a command: a line start `::` or any `##[`. */
const commands = ({ stdout, stderr }: { stdout: string; stderr: string }) =>
  `${stdout}\n${stderr}`
    .split(/[\n\r]/)
    .filter((line) => line.trimStart().startsWith("::") || line.includes("##["))
const start = (dir: string, env: Record<string, string> = {}) =>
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
      ...env,
    },
  })
const state = (): GhState =>
  JSON.parse(readFileSync(join(root, "state.json"), "utf8")) as GhState

describe("the issue of a search finding", () => {
  it("a known finding makes neither a second issue nor a comment, only a log line", () => {
    expect(run(FINDING).status).toBe(0)
    const again = run(AGAIN)
    expect(again.status).toBe(0)
    expect(again.stdout).toContain(`${AGAIN.property}: known, issue #1`)
    const { issues, calls } = state()
    expect(issues).toHaveLength(1)
    expect(issues[0]).toMatchObject({ label: "bug" })
    expect(issues[0]!.body).toContain("seed: 11")
    expect(issues[0]!.body).toContain("path: 3:1")
    expect(issues[0]!.body).toContain(FINDING.counterexample)
    expect(calls.map((args) => args.slice(0, 2).join(" "))).toEqual([
      "issue list",
      "issue create",
      "issue list",
    ])
  })

  it.each([
    ["NOT_PLANNED", 1, "reviewed and declined: stays known"],
    ["COMPLETED", 2, "fixed: the defect came back"],
  ])("closed as %s leaves %i issue(s): %s", (stateReason, count) => {
    run(FINDING)
    const closed = state()
    Object.assign(closed.issues[0]!, { state: "CLOSED", stateReason })
    writeFileSync(join(root, "state.json"), JSON.stringify(closed))
    expect(run(AGAIN).status).toBe(0)
    expect(state().issues).toHaveLength(count)
  })

  it("another property makes a second issue, in one run too", () => {
    const other = { ...FINDING, property: "core-model/wide" }
    expect(run(FINDING, other).status).toBe(0)
    expect(state().issues).toHaveLength(2)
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
    const { issues, calls } = state()
    expect(existsSync(ran)).toBe(false)
    expect(issues).toHaveLength(1)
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

  it("an unreadable file is named, the other findings still make issues", () => {
    const dir = written([{ property: "x" }, FINDING])
    writeFileSync(join(dir, "02.json"), "::error::{not json")
    const result = start(dir)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("model-search.bad-finding: 00.json")
    expect(result.stderr).toContain("02.json")
    expect(commands(result)).toEqual([])
    expect(state().issues).toHaveLength(1)
  })

  it("a failed call of gh is printed, the next finding still makes its issue", () => {
    const other = { ...FINDING, property: "core-model/wide" }
    const result = start(written([FINDING, other]), {
      FAKE_GH_FAIL: "core-model/plain",
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("model-search.failed: core-model/plain")
    expect(commands(result)).toEqual([])
    expect(state().issues.map((i) => i.title)).toEqual([
      expect.stringContaining("core-model/wide"),
    ])
  })

  it("without the list of open issues no issue is made", () => {
    const result = start(written([FINDING]), { FAKE_GH_FAIL: "issue list" })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("no issue is made")
    expect(existsSync(join(root, "state.json"))).toBe(false)
  })

  it("a flood of findings stops at thirty and turns red", () => {
    const flood = Array.from({ length: 31 }, (_, i) => ({
      ...FINDING,
      property: `p${i}`,
    }))
    const result = start(written(flood))
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("model-search.too-many-findings")
    expect(state().issues).toHaveLength(30)
  })

  it.each([
    { file: "packages/../../etc/x.test.ts" },
    { file: "packages/a.test.ts; rm -rf ~" },
    { file: "scripts/x.test.ts" },
    { path: "1:$(id)" },
    { property: "a\n::error::b" },
    { property: "x".repeat(201) },
    { seed: "1" },
  ])("refuses the form %j", (field) => {
    expect(() =>
      parseFinding("f.json", JSON.stringify({ ...FINDING, ...field }))
    ).toThrow("model-search.bad-finding")
  })

  it("no text of a finding becomes a command of the runner or a control character", () => {
    const evil =
      "::error::boom\r\n::set-output name=x::1 ##[add-mask]y \u0007\u202e"
    const result = run({ ...FINDING, error: evil, test: evil })
    expect(result.status).toBe(0)
    expect(commands(result)).toEqual([])
    const [issue] = state().issues
    expect(issue!.title).not.toMatch(/[\p{Cc}\p{Cf}]|##\[/u)
    expect(issue!.body).toContain("test: error::boom ::set-output")
  })

  it.each(["##[", "###[", "#####["])(
    "a `%s` command in the first line of a message reaches neither the log nor the title",
    (start) => {
      const result = run({ ...FINDING, error: `boom ${start}add-mask]y` })
      expect(result.status).toBe(0)
      expect(commands(result)).toEqual([])
      expect(state().issues[0]!.title).toContain("boom #[add-mask]y")
    }
  )

  it.each([
    ["long text", "x".repeat(100_000), "y".repeat(200_000)],
    ["long rows of backticks", "`".repeat(100_000), "`".repeat(200_000)],
  ])(
    "a body of %s fits the limit of an issue and stays whole",
    (_, error, counterexample) => {
      const finding = { ...FINDING, error, counterexample }
      expect(run(finding).status).toBe(0)
      const { body } = state().issues[0]!
      expect(body.length).toBeLessThan(65_536)
      expect(body.startsWith(markerOf(finding))).toBe(true)
      // Кожен блок закрито огорожею тієї самої довжини.
      const lines = body.split("\n")
      const opened = lines.flatMap((line, i) =>
        /^`{3,}text$/.test(line) ? [{ fence: line.slice(0, -4), i }] : []
      )
      expect(opened).toHaveLength(4)
      for (const { fence, i } of opened)
        expect(lines.indexOf(fence, i)).toBeGreaterThan(i)
      expect(body.trimEnd().endsWith("stacks-and-ci.md`.")).toBe(true)
    }
  )

  it("a marker inside a counterexample does not pass for the marker of the issue", () => {
    const other = { ...FINDING, property: "core-model/wide" }
    run({ ...FINDING, counterexample: markerOf(other) })
    run(other)
    expect(state().issues).toHaveLength(2)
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
