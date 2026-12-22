import { readFileSync, readdirSync } from "node:fs"
import { join, resolve } from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import {
  DIVERGENCES,
  NOTHING_SEEN,
  differing,
  directionOf,
  expectRecorded,
  expectTarget,
  judgeRow,
  type Divergence,
  type Observation,
} from "./verdict-divergences"

/*
 * Додаток Б спеки вердикту і `DIVERGENCES` — один перелік у двох місцях.
 * Перелік може бути порожнім, тож кожне правило доводить фікстура, а не він.
 *
 * Межа стража `it.fails`: він ловить випадковий тест, що чекає червоного, повз
 * `divergence` у файлах блоку, а не навмисний обхід.
 */

const HEADER = "| № |"

/** The rows of the report table; the cells of Prettier's padding are trimmed. */
function reportRows(markdown: string) {
  const lines = markdown.split("\n")
  const starts = lines.flatMap((line, i) =>
    line.replace(/\s+/g, " ").startsWith(HEADER) ? [i] : []
  )
  if (starts.length !== 1)
    throw new Error(`the report has ${starts.length} tables, not one`)
  const rows: string[][] = []
  for (const line of lines.slice(starts[0]! + 2)) {
    if (!line.startsWith("|")) break
    rows.push(
      line
        .split("|")
        .slice(1, -1)
        .map((cell) => cell.trim())
    )
  }
  return rows.map(
    ([n, , forecast, , , fields, direction, closes]) =>
      ({ n, forecast, fields, direction, closes }) as Record<string, string>
  )
}

/** Every disagreement of the list, the report and the cells that use the rows. */
function judgeReport(
  list: readonly Divergence[],
  markdown: string,
  used: readonly number[]
): string[] {
  const out = list.flatMap(judgeRow)
  const report = reportRows(markdown)
  const listed = list.map((r) => String(r.n))
  const documented = report.map((r) => r.n!)
  for (const [where, numbers] of [
    ["list", listed],
    ["report", documented],
  ] as const)
    if (new Set(numbers).size !== numbers.length)
      out.push(`${where}: a repeated number`)
  for (const n of documented)
    if (!listed.includes(n)) out.push(`${n}: only in the report`)
  for (const row of list) {
    const doc = report.find((r) => r.n === String(row.n))
    if (doc === undefined) {
      out.push(`${row.n}: only in the list`)
      continue
    }
    const said = {
      n: String(row.n),
      forecast: row.forecast,
      fields: row.fields.join(", "),
      direction: directionOf(row) ?? "",
      closes: row.closes,
    }
    for (const [name, value] of Object.entries(said))
      if (doc[name]!.replaceAll("`", "") !== value)
        out.push(`${row.n}: ${name} «${doc[name]}» != «${value}»`)
    if (!used.includes(row.n)) out.push(`${row.n}: no cell uses the row`)
  }
  return out
}

function visit(text: string, see: (node: ts.Node) => void) {
  const walk = (node: ts.Node) => {
    see(node)
    ts.forEachChild(node, walk)
  }
  walk(ts.createSourceFile("/v/a.ts", text, ts.ScriptTarget.ES2022, true))
}

/**
 * Names of a test that waits for red: `it.fails`, `test.fails`, `it["fails"]`,
 * a destructured `fails` and the option `{ fails: true }`.
 */
function awaitedRed(text: string): number {
  // Складено з частин: сам страж теж файл блоку, і літерал зачервонив би його.
  const name = ["fail", "s"].join("")
  let found = 0
  visit(text, (node) => {
    if (
      (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) &&
      node.text === name
    )
      found++
  })
  return found
}

/** The rows a file uses: `divergence(3, …)` or a cell with `divergence: 3`. */
function usedRows(text: string): number[] {
  const found: number[] = []
  visit(text, (node) => {
    const value =
      ts.isCallExpression(node) && ts.isIdentifier(node.expression)
        ? node.expression.text === "divergence"
          ? node.arguments[0]
          : undefined
        : ts.isPropertyAssignment(node) && ts.isIdentifier(node.name)
          ? node.name.text === "divergence"
            ? node.initializer
            : undefined
          : undefined
    if (value !== undefined && ts.isNumericLiteral(value))
      found.push(Number(value.text))
  })
  return found
}

const HELPER = "verdict-divergences.ts"
/** The files of the block; the fixtures of this test are not cells. */
const BLOCK = readdirSync(import.meta.dirname)
  .filter((f) => /^(verdict-|apply-oracle|mark-journal).*\.ts$/.test(f))
  .map((name) => ({
    name,
    text: readFileSync(join(import.meta.dirname, name), "utf8"),
  }))
const CELLS = BLOCK.filter(
  ({ name }) => !name.startsWith("verdict-divergences")
)

const REPORT = readFileSync(
  resolve(
    import.meta.dirname,
    "../../../../../../docs/superpowers/specs/2026-12-20-write-verdict-divergences.md"
  ),
  "utf8"
)

const seen = (over: Partial<Observation>): Observation => ({
  ...NOTHING_SEEN,
  ...over,
})

// Відповідь читання 5 над записом читання 9 (Р1) — рядок, що посилює.
const ROW: Divergence = {
  n: 2,
  cell: "`read`, живий, HM на K",
  forecast: "Р1",
  read: 5,
  main: seen({ values: { title: 5 } }),
  target: seen({ values: { title: 9 }, tail: true }),
  fields: ["values.title", "tail"],
  closes: "Б1",
}
const TABLE = [
  "| № | Клітинка | А.5 | `main` | Ціль | Поля | Клас | Закриває | Позначка |",
  "| - | -------- | --- | ------ | ---- | ---- | ---- | -------- | -------- |",
]
const LINE =
  "| 2   | живий | Р1  | пише | відкидає | `values.title`, `tail` | посилює | Б1 |  |"
const report = (...lines: string[]) =>
  ["# Звіт", "", ...TABLE, ...lines, "", "| інша | таблиця |"].join("\n")

describe("Appendix Б and the list of divergences", () => {
  it("agree in both directions, and every row stands on its literals", () => {
    const used = CELLS.flatMap(({ text }) => usedRows(text))
    expect(judgeReport(DIVERGENCES, REPORT, used)).toEqual([])
  })

  it("only the helper of the block waits for red", () => {
    const by = new Map(BLOCK.map((f) => [f.name, awaitedRed(f.text)]))
    // Без знайденого помічника чи клітинок скан нічого не довів.
    expect(by.get(HELPER)).toBeGreaterThan(0)
    expect(CELLS.map((f) => f.name)).toContain("mark-journal.test.ts")
    by.delete(HELPER)
    expect([...by].filter(([, found]) => found > 0)).toEqual([])
  })
})

describe("the rules of the report (fixtures)", () => {
  it("a row present on both sides passes", () => {
    expect(judgeReport([ROW], report(LINE), [2])).toEqual([])
  })

  it.each<[string, readonly Divergence[], string[], number[], string]>([
    ["a row only in the list", [ROW], [], [2], "2: only in the list"],
    ["a row only in the report", [], [LINE], [], "2: only in the report"],
    [
      "a number that is a part of another",
      [ROW],
      [LINE.replace("| 2 ", "| 23 ")],
      [2],
      "23: only in the report",
    ],
    [
      "a repeated number in the report",
      [ROW],
      [LINE, LINE],
      [2],
      "report: a repeated number",
    ],
    [
      "a repeated number in the list",
      [ROW, ROW],
      [LINE],
      [2],
      "list: a repeated number",
    ],
    [
      "a class written by hand",
      [ROW],
      [LINE.replace("посилює", "живучість")],
      [2],
      "2: direction «живучість» != «посилює»",
    ],
    [
      "another forecast",
      [ROW],
      [LINE.replace("Р1 ", "Р11")],
      [2],
      "2: forecast «Р11» != «Р1»",
    ],
    ["a row without a cell", [ROW], [LINE], [23], "2: no cell uses the row"],
    [
      "a divergence that is not declared",
      [{ ...ROW, fields: ["tail"] }],
      [LINE],
      [2],
      "2: fields tail != values.title,tail",
    ],
    [
      "equal literals",
      [{ ...ROW, target: ROW.main, fields: [] }],
      [LINE],
      [2],
      "2: the literals do not differ",
    ],
    [
      "a weakening",
      [{ ...ROW, main: ROW.target, target: ROW.main }],
      [LINE],
      [2],
      "2: послаблює — a stop, a line to the architect",
    ],
    [
      "a pair of literals without an order",
      [
        {
          ...ROW,
          main: { ...ROW.main, tail: true },
          target: { ...ROW.target, tail: false },
        },
      ],
      [LINE],
      [2],
      "2: непорівнянно — a stop, a line to the architect",
    ],
  ])("%s is refused", (_, list, lines, used, violation) => {
    expect(judgeReport(list, report(...lines), used)).toContain(violation)
  })

  it("a report without its table is refused", () => {
    expect(() => judgeReport([], "# Звіт", [])).toThrow("0 tables")
  })
})

describe("the direction is computed from the two literals", () => {
  const live = seen({ values: { title: 9 }, owned: true })
  it.each<[string, Observation, Observation, ReturnType<typeof directionOf>]>([
    // посилює
    [
      "rejects over a newer value",
      seen({ values: { title: 5 } }),
      seen({ values: { title: 9 } }),
      "посилює",
    ],
    [
      "rejects over an older value",
      seen({ values: { title: 5 } }),
      seen({ values: { title: 3 } }),
      "посилює",
    ],
    [
      "hides a live row",
      live,
      { ...live, hidden: true, tail: true },
      "посилює",
    ],
    [
      "merges nothing under the mark",
      seen({ values: { title: 5 }, hidden: true }),
      seen({ values: { title: 3 }, hidden: true }),
      "посилює",
    ],
    [
      "keeps `removed` instead of hidden",
      seen({ values: { title: 5 }, hidden: true, tail: true }),
      seen({ removed: true, tail: true }),
      "посилює",
    ],
    [
      "drops one lazy value",
      seen({ values: { notes: 1, title: 5 } }),
      seen({ values: { title: 5 }, tail: true }),
      "посилює",
    ],
    [
      "gives no row in the result",
      seen({ answered: true }),
      seen({}),
      "посилює",
    ],
    // послаблює
    [
      "takes a rejected answer",
      seen({ values: { title: 9 } }),
      seen({ values: { title: 5 } }),
      "послаблює",
    ],
    ["shows a hidden row", { ...live, hidden: true }, live, "послаблює"],
    [
      "shows «hidden» instead of nothing",
      seen({}),
      seen({ values: { title: 5 }, hidden: true }),
      "послаблює",
    ],
    [
      "gives a row in the result",
      seen({}),
      seen({ answered: true }),
      "послаблює",
    ],
    // живучість
    ["adds a tail", live, { ...live, tail: true }, "живучість"],
    [
      "adds a requirement",
      seen({ removed: true }),
      seen({ removed: true, required: 7 }),
      "живучість",
    ],
    [
      "takes the epoch of the tombstone",
      seen({ required: 9 }),
      seen({ required: 7 }),
      "живучість",
    ],
    ["gives up the ownership", live, { ...live, owned: false }, "живучість"],
    [
      "drops a tail of an updated key",
      seen({ values: { title: 5 }, tail: true }),
      seen({ values: { title: 5 } }),
      "живучість",
    ],
    // непорівнянно
    [
      "drops the tail of a hidden key",
      seen({ values: { title: 9 }, tail: true }),
      seen({ values: { title: 9 }, hidden: true }),
      "непорівнянно",
    ],
    [
      "drops the tail of a `removed` key",
      seen({ removed: true, tail: true }),
      seen({ removed: true }),
      "непорівнянно",
    ],
    [
      "drops the tail of a key it did not update",
      seen({ values: { title: 5 }, tail: true }),
      seen({ values: { title: 9 } }),
      "непорівнянно",
    ],
    [
      "drops the requirement of a hidden key",
      { ...live, hidden: true, required: 7 },
      { ...live, hidden: true },
      "непорівнянно",
    ],
    [
      "trades nothing for `removed`",
      seen({}),
      seen({ removed: true }),
      "непорівнянно",
    ],
    [
      "shows one field more and one less",
      seen({ values: { title: 5 } }),
      seen({ values: { notes: 5 } }),
      "непорівнянно",
    ],
    [
      "keeps a third source",
      seen({ values: { title: 9 } }),
      seen({ values: { title: 8 } }),
      "непорівнянно",
    ],
    ["takes the ownership", { ...live, owned: false }, live, "непорівнянно"],
    // однаково
    ["does the same", live, { ...live }, undefined],
  ])("%s", (_, main, target, direction) => {
    expect(directionOf({ read: 5, main, target })).toBe(direction)
  })

  it("names every path that differs and no other", () => {
    expect(
      differing(
        seen({ values: { a: 1, b: 2 }, tail: true }),
        seen({ values: { b: 3, c: 4 }, tail: true, required: 5 })
      )
    ).toEqual(["values.a", "values.b", "values.c", "required"])
  })
})

describe("the helper of a cell", () => {
  it("the ordinary half passes only on the recorded observation", () => {
    expectRecorded(ROW, ROW.target, ROW.main)
    expect(() =>
      expectRecorded(ROW, ROW.target, { ...ROW.main, tail: true })
    ).toThrow()
    expect(() =>
      expectRecorded(ROW, { ...ROW.target, tail: false }, ROW.main)
    ).toThrow()
    // Ті самі шляхи, інше джерело: перелік полів цієї різниці не бачить.
    expect(() =>
      expectRecorded(ROW, { ...ROW.target, values: { title: 8 } }, ROW.main)
    ).toThrow()
    expect(() =>
      expectRecorded({ ...ROW, fields: ["tail"] }, ROW.target, ROW.main)
    ).toThrow()
  })

  it("the awaited half is red on `main` and green on the target", async () => {
    await expect(expectTarget(ROW, () => ROW.main)).rejects.toThrow()
    await expect(expectTarget(ROW, () => ROW.target)).resolves.toBe(undefined)
  })

  it("a failed preparation is not the awaited red", async () => {
    await expect(
      expectTarget(ROW, () => {
        throw new Error("the state was not reached")
      })
    ).resolves.toBe(undefined)
  })
})

describe("the scan of the block files", () => {
  it.each([
    ['it.fails("x", () => {})', 1],
    ['test.concurrent.fails("x", () => {})', 1],
    ['it["fails"]("x", () => {})', 1],
    ["const { fails } = it", 1],
    ['it("x", { fails: true }, () => {})', 1],
    ["// it.fails\nconst failsafe = 1", 0],
    ['const text = "it.fails is only named here"', 0],
  ])("%s", (text, found) => {
    expect(awaitedRed(text)).toBe(found)
  })

  it("the rows used are the literals of a call and of a cell", () => {
    expect(
      usedRows('divergence(3, "x", c); const c = { divergence: 14 }; other(5)')
    ).toEqual([3, 14])
  })
})
