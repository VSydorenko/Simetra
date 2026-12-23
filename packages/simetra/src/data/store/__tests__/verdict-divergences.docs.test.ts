import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import {
  DIVERGENCES,
  differing,
  directionOf,
  expectRecorded,
  expectTarget,
  seen,
  type Divergence,
  type Observation,
} from "./verdict-divergences"
import { CELLS as APPLIED } from "./apply-oracle"
import { CELLS, titleOf } from "./verdict-oracle"

// Перелік може бути порожнім, тож кожне правило доводить фікстура.

/** The cells of every row of the report table, without quotes. */
function reportRows(markdown: string) {
  expect(markdown, "the report table").toMatch(/^\| №\s+\| Клітинка/m)
  const rows = markdown.split("\n").filter((s) => /^\| (?!№|-)/.test(s))
  const cells = (row: string) => row.replaceAll("`", "").split(/\s*\|\s*/)
  return rows.map((row) => cells(row).slice(1))
}

/** A stop that the architects approved: this very row in these very cells. */
interface Approved extends Pick<Divergence, "n" | "read" | "main" | "target"> {
  readonly cells: readonly string[]
}

const APPROVED: readonly Approved[] = [
  // Нижча версія нічого не доводить про скоуп: видимий рядок стоїть.
  {
    n: 27,
    read: 20,
    main: seen({ values: { title: 40 }, hidden: true, tail: true }),
    target: seen({ values: { title: 40 } }),
    cells: [
      "read; live; P:T; pair T; version lower",
      "read; live; DP; pair T; version lower",
    ],
  },
  // Схований запис уже дістав свій хвіст, коли його ховали.
  {
    n: 28,
    read: 20,
    main: seen({ values: { title: 10 }, hidden: true, tail: true }),
    target: seen({ values: { title: 10 }, hidden: true }),
    cells: [
      "read; EH<R; P:T; pair T; version lower",
      "read; EH<R; DP; pair T",
      "read; EH<R; DP; pair T; version lower",
    ],
  },
  // Те саме за HM чи HZ на K чи P_s; хвіст обов'язковий: його перечитує сервер.
  {
    n: 29,
    read: 20,
    main: seen({ values: { title: 40 }, hidden: true, tail: true }),
    target: seen({ values: { title: 40 }, tail: true }),
    cells: [
      "read; live; HM,P:T; pair T; version lower",
      "read; live; HM,DP; pair T; version lower",
      "read; live; HM*,P:T; pair T; version lower",
      "read; live; HM*,DP; pair T; version lower",
      "read; live; HZ:K,P:T; pair T; version lower",
      "read; live; HZ:K,DP; pair T; version lower",
      "read; live; HZ:S,P:T; pair T; version lower",
      "read; live; HZ:S,DP; pair T; version lower",
    ],
  },
  // Запис є, гоїть хвіст: лише тут `main` мав ще й вимогу.
  {
    n: 42,
    read: 20,
    main: seen({ removed: true, owned: true, required: 45 }),
    target: seen({ removed: true, owned: true }),
    cells: ["readFull; row; read; RS>R; no marks"],
  },
  // Вимогу з епохою надгробка знімає кожне читання після нього; пізніша епоха
  // відмови просила б ще одне.
  {
    n: 43,
    read: 20,
    main: seen({ required: 30 }),
    target: seen({ required: 25 }),
    cells: [
      "readFull; row; read; none; K; later",
      "readFull; target; read; none; K; later",
      "readFull over; row; read; none; K; later",
      "readFull over; target; read; none; K; later",
      "writePage replace; row; read; none; K; later",
      "writePage replace; target; read; none; K; later",
      "writePage append; row; read; none; K; later",
      "writePage append; target; read; none; K; later",
      "writePage prepend; row; read; none; K; later",
      "writePage prepend; target; read; none; K; later",
      "readKeysForm; row; read; none; K; later",
      "readCard; row; read; none; K; later",
      "readCard; target; read; none; K; later",
      "readSection; row; read; none; K; later",
      "readSection again; row; read; none; K; later",
      "writeAgain card; target; read; none; K; later",
      "readFullAgain; target; read; none; K; later",
      "readWindowAgain; target; read; none; K; later",
    ],
  },
]

interface Exceptions {
  readonly approved: readonly Approved[]
  /** The titles of the cells of a row. */
  readonly titlesOf: (n: number) => readonly string[]
}

/** Every disagreement of the list, the report and the cells of the block. */
function judgeReport(
  list: readonly Divergence[],
  markdown: string,
  used: readonly number[],
  { approved, titlesOf }: Exceptions = { approved: [], titlesOf: () => [] }
): string[] {
  const out: string[] = []
  const report = reportRows(markdown)
  const sides = [list.map((r) => r.n), report.map(([n]) => Number(n)), used]
  for (const n of new Set(sides.flat())) {
    const counts = sides.map((side) => side.filter((x) => x === n).length)
    const [listed, documented, cells] = counts
    if (listed !== 1 || documented !== 1 || cells === 0)
      out.push(`${n}: list, report, cells: ${counts.join(", ")}`)
  }
  for (const row of list) {
    const direction = directionOf(row)
    const exception = approved.find(({ n, read, main, target }) =>
      isDeepStrictEqual(
        [n, read, main, target],
        [row.n, row.read, row.main, row.target]
      )
    )
    if (exception !== undefined) {
      // Погоджено клітинки, а не літерал: той самий в іншій — знову стоп.
      const cells = [...titlesOf(row.n)].sort()
      const named = [...exception.cells].sort()
      if (!isDeepStrictEqual(cells, named))
        out.push(`${row.n}: approved for other cells`)
    } else if (direction !== "посилює" && direction !== "живучість")
      out.push(`${row.n}: ${direction} is a stop`)
    const fields = differing(row.main, row.target).join(", ")
    const cells = report.find(([n]) => Number(n) === row.n)
    for (const value of [row.forecast, fields, direction, row.closes])
      if (cells?.includes(String(value)) === false)
        out.push(`${row.n}: the report does not say «${value}»`)
  }
  return out
}

/**
 * The scan of a block file: how many names of a test that waits for red (`red`)
 * and which literals `divergence: 3` of the cells (`used`) it has; `direct` —
 * the ones a call of the helper names itself, past the data, with its title.
 */
function scan(text: string) {
  const direct: { n: number; title: string }[] = []
  const found = { red: 0, used: [] as number[], direct }
  // Складено з частин: сам страж теж файл блоку.
  const name = ["fail", "s"].join("")
  const walk = (node: ts.Node) => {
    if (ts.isIdentifier(node) || ts.isStringLiteralLike(node))
      found.red += Number(node.text === name)
    if (
      ts.isPropertyAssignment(node) &&
      node.name.getText() === "divergence" &&
      ts.isNumericLiteral(node.initializer)
    )
      found.used.push(Number(node.initializer.text))
    if (ts.isCallExpression(node) && node.expression.getText() === HELPER) {
      const call = node.arguments.map((arg) => arg.getText()).join()
      const title = /\btitle: ([^\n]*)/.exec(call)?.[1] ?? "no title"
      for (const [, n] of call.matchAll(/\bdivergence: (\d+)/g))
        direct.push({ n: Number(n), title })
    }
    ts.forEachChild(node, walk)
  }
  walk(ts.createSourceFile("/v/a.ts", text, ts.ScriptTarget.ES2022, true))
  return found
}

const HELPER = "divergentCell"
const HERE = import.meta.dirname
const REPORT =
  "../../../../../../docs/superpowers/specs/2026-12-20-write-verdict-divergences.md"

describe("Appendix Б and the list of divergences", () => {
  const files = readdirSync(HERE)
    .filter((f) => /^(verdict-|apply-oracle|mark-journal).*\.ts$/.test(f))
    .map((f) => ({ f, ...scan(readFileSync(join(HERE, f), "utf8")) }))

  it("agree with each other and with the cells of the block", () => {
    const report = readFileSync(join(HERE, REPORT), "utf8")
    const used = files.flatMap((file) => file.used)
    const titlesOf = (n: number) => [
      ...CELLS.filter((cell) => cell.divergence === n).map(titleOf),
      ...APPLIED.filter((cell) => cell.divergence === n).map((c) => c.title),
      ...files.flatMap(({ direct }) =>
        direct.filter((cell) => cell.n === n).map(({ title }) => title)
      ),
    ]
    const exceptions = { approved: APPROVED, titlesOf }
    expect(judgeReport(DIVERGENCES, report, used, exceptions)).toEqual([])
    const listed = DIVERGENCES.map(({ n }) => n)
    expect(listed).toEqual(expect.arrayContaining(APPROVED.map(({ n }) => n)))
    // Номер винятку, переданий тестом через змінну, сховав би назву клітинки.
    const loose = files.filter(({ f, used, direct }) => {
      if (!f.endsWith(".test.ts")) return false
      const count = (ns: readonly number[], n: number) =>
        ns.filter((x) => x === n).length
      const named = direct.map((cell) => cell.n)
      return APPROVED.some(({ n }) => count(used, n) !== count(named, n))
    })
    expect(loose.map(({ f }) => f)).toEqual([])
  })

  it("only the helper of the block waits for red", () => {
    // Помічник — і позитивний контроль. Навмисного обходу страж не ловить.
    const red = files.filter((file) => file.red > 0).map(({ f }) => f)
    expect(red).toEqual(["verdict-divergences.ts"])
  })
})

// Відповідь читання 5 над записом читання 9 (Р1).
const ROW: Divergence = {
  n: 2,
  forecast: "Р1",
  read: 5,
  main: seen({ values: { title: 5 } }),
  target: seen({ values: { title: 9 }, tail: true }),
  closes: "Б1",
}
const LINE =
  "| 2 | живий | Р1 | пише | відкидає | `values.title`, `tail` | посилює | Б1 |"
const report = (...lines: string[]) =>
  ["| №   | Клітинка |", "| --- | --- |", ...lines].join("\n")

describe("the rules of the report", () => {
  const weaker = { ...ROW, main: ROW.target, target: ROW.main }
  const weakLine = LINE.replace("посилює", "послаблює")
  it.each<[string, Divergence[], string[], number[], string[]]>([
    ["agreement", [ROW], [LINE], [2], []],
    ["only the list", [ROW], [], [2], ["2: list, report, cells: 1, 0, 1"]],
    ["only the report", [], [LINE], [2], ["2: list, report, cells: 0, 1, 1"]],
    ["only a cell", [], [], [23], ["23: list, report, cells: 0, 0, 1"]],
    ["no cell", [ROW], [LINE], [], ["2: list, report, cells: 1, 1, 0"]],
    ["a repeat", [ROW], [LINE, LINE], [2], ["2: list, report, cells: 1, 2, 1"]],
    ["a stop", [weaker], [weakLine], [2], ["2: послаблює is a stop"]],
  ])("%s", (_, list, lines, used, violations) => {
    expect(judgeReport(list, report(...lines), used)).toEqual(violations)
  })

  it.each(["Р1", "`tail`", "посилює", "Б1"])("another %s", (cell) => {
    const line = LINE.replace(cell, "інше")
    expect(judgeReport([ROW], report(line), [2])).toHaveLength(1)
  })

  it("an exception is one row in the named cells", () => {
    const approved = [{ ...weaker, cells: ["a", "b"] }]
    const judge = (row: Divergence, titles: string[]) =>
      judgeReport([row], report(weakLine), [2], {
        approved,
        titlesOf: () => titles,
      })
    const others = ["2: approved for other cells"]
    expect(judge(weaker, ["b", "a"])).toEqual([])
    for (const titles of [["a", "b", "c"], ["a", "c"], ["a"]])
      expect(judge(weaker, titles)).toEqual(others)
    const literal = {
      ...weaker,
      main: seen({ values: { title: 8 }, tail: true }),
    }
    expect(judge(literal, ["a", "b"])).toContainEqual(
      expect.stringContaining("is a stop")
    )
  })

  it("the scan sees every form of the name, but no comment or text", () => {
    const red = 'it.fails; it["fails"]; const { fails } = it; it({ fails: 1 })'
    expect(scan(red).red).toBe(4)
    expect(scan('// it.fails\nconst text = "it.fails"').red).toBe(0)
    const cells = "[{ divergence: 3 }, { divergence: 14, other: 5 }]"
    expect(scan(cells)).toMatchObject({ used: [3, 14], direct: [] })
    const calls = `${HELPER}({ divergence, title })
      ${HELPER}({ divergence: 3, title: "a" })`
    expect(scan(calls).direct).toEqual([{ n: 3, title: '"a" }' }])
  })
})

describe("the direction is computed from the two literals", () => {
  const kept = seen({ values: { title: 9 } })
  const fresh = seen({ values: { title: 5 } })
  const hid = { ...fresh, hidden: true }
  const gone = seen({ removed: true })
  const answered = { ...kept, answered: true }
  const owned = { ...kept, owned: true }
  const other = seen({ values: { a: 5 } })
  const partly = seen({ values: { notes: 1, title: 5 } })
  const tail = (o: Observation) => ({ ...o, tail: true })
  const hint = { ...kept, hasNewRows: true }
  const waits = (o: Observation) => ({ ...o, minVersion: true })
  const asks = (required: number) => ({ ...kept, required })

  it.each<[string, Observation, Observation, ReturnType<typeof directionOf>]>([
    ["rejects the answer", fresh, tail(kept), "посилює"],
    ["shows a hidden row", hid, fresh, "послаблює"],
    ["says «hidden» for `removed`", gone, hid, "послаблює"],
    ["gives up the owner", owned, kept, "живучість"],
    ["no tail, updated", tail(fresh), fresh, "живучість"],
    ["no tail, hidden", tail(hid), hid, "непорівнянно"],
    ["no tail, partly updated", tail(partly), partly, "непорівнянно"],
    ["no tail, a field less", tail(partly), fresh, "непорівнянно"],
    ["asks for the read that was", asks(7), asks(3), "непорівнянно"],
    ["asked for a read that was done", asks(3), kept, undefined],
    ["asks for an older read", asks(9), asks(7), "непорівнянно"],
    ["gives a row in the result", kept, answered, "послаблює"],
    ["drops the hint", hint, kept, "посилює"],
    ["hints at a row", kept, hint, "послаблює"],
    ["takes the owner", fresh, owned, "непорівнянно"],
    ["`removed` for nothing", tail(seen({})), tail(gone), "непорівнянно"],
    ["a third source", kept, seen({ values: { title: 8 } }), "непорівнянно"],
    ["a tail for the wait of a slot", waits(gone), tail(gone), "живучість"],
    ["no wait, no tail", waits(gone), gone, "непорівнянно"],
    ["a tail for the wait of a row", waits(kept), tail(kept), "непорівнянно"],
    ["one field for another", fresh, other, "непорівнянно"],
  ])("%s", (_, main, target, direction) => {
    expect(directionOf({ read: 5, main, target })).toBe(direction)
  })
})

describe("the helper of a cell", () => {
  const at = (o: Observation, read = 5) => ({ read, seen: o })

  it("the ordinary half is green only on the recorded cell", () => {
    expectRecorded(ROW, ROW.target, at(ROW.main))
    for (const [expected, got] of [
      [ROW.main, at(ROW.main)],
      [ROW.target, at(ROW.main, 9)],
      [ROW.target, at(ROW.target)],
    ] as const)
      expect(() => expectRecorded(ROW, expected, got)).toThrow()
  })

  it("the awaited half is red only on another observation", async () => {
    await expect(expectTarget(ROW, () => at(ROW.main))).rejects.toThrow()
    await expectTarget(ROW, () => at(ROW.target))
    // Збій підготовки — не очікуване червоне.
    await expectTarget(ROW, () => Promise.reject(new Error("not reached")))
  })
})
