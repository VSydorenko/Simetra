import {
  reportNodeFields,
  standardElementId,
  type ReportNode,
  type ReportSettings,
} from "simetra/model"
import { describe, expect, it } from "vitest"
import type { ReportOf } from "../../report-fields"
import { fieldRefusal } from "../field-refusal"
import {
  REPORT_KEY,
  fieldsInside,
  structureAfter,
  structureKeyAt,
  structureOf,
  structureRefusal,
  structureWith,
  structureWithout,
  withKeys,
  withoutKeys,
  type StructureAct,
  type StructureParts,
} from "../structure"

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const NAMES = ["a", "b", "c", "d", "e", "f"] as const
const FIELD = Object.fromEntries(NAMES.map((name, i) => [name, id(i + 1)]))
const nameOf = (field: string) =>
  NAMES.find((one) => FIELD[one] === field) ?? "?"
const PERIOD = standardElementId(id(90), { logicalName: "period" })

/**
 * `a(b c(d))` ↔ дерево; `*` на полі — воно має своє (порядок); `a+b` — двоє в
 * одному рядку.
 */
const text = (nodes: readonly ReportNode[]): string =>
  nodes
    .map(
      (one) =>
        `${reportNodeFields(one)
          .map(({ field }) => nameOf(field))
          .join(
            "+"
          )}${"mark" in one ? "*" : ""}${one.rows === undefined ? "" : `(${text(one.rows)})`}`
    )
    .join(" ")
const partsText = (parts: StructureParts) =>
  parts
    .map(({ rows, cols }) =>
      cols === undefined ? text(rows) : `${text(rows)} × ${text(cols)}`
    )
    .join(" | ")
const beside = (sign: string) => ({ field: FIELD[sign[1]!]! })
function tree(source: string): ReportNode[] {
  const stack: ReportNode[][] = [[]]
  for (const [sign] of source.matchAll(/\+?[a-f]|[()*]/g)) {
    const top = stack.at(-1)!
    if (sign.startsWith("+")) (top.at(-1)!.with ??= []).push(beside(sign))
    else if (sign === "(") {
      const rows: ReportNode[] = []
      top.at(-1)!.rows = rows
      stack.push(rows)
    } else if (sign === ")") stack.pop()
    else if (sign === "*") Object.assign(top.at(-1)!, { mark: true })
    else top.push({ field: FIELD[sign]! })
  }
  return stack[0]!
}
const make = (source: string): StructureParts =>
  withKeys(
    source.split(" | ").map((part) => {
      const [rows, cols] = part.split(" × ")
      return {
        rows: tree(rows!),
        ...(cols === undefined ? {} : { cols: tree(cols) }),
      }
    })
  )
/** Ключ за назвою поля, `P1` — таблиця, `P1:cols` — її бік. */
function key(parts: StructureParts, name: string): string {
  const [part, side] = name.split(":")
  const found = [...structureOf(parts).values()].find((item) =>
    part!.startsWith("P")
      ? "at" in item &&
        item.at === Number(part!.slice(1)) &&
        (side === undefined
          ? item.kind === "part"
          : item.kind === "side" && item.side === side)
      : item.kind === "field" && nameOf(item.field.field) === name
  )
  return found?.key ?? REPORT_KEY
}
const nameAt = (parts: StructureParts, of: string) => {
  const item = structureOf(parts).get(of)!
  return item.kind === "field"
    ? nameOf(item.field.field)
    : item.kind === "part"
      ? `P${item.at}`
      : item.kind === "side"
        ? `P${item.at}:${item.side}`
        : "report"
}

describe("a press on the selected item", () => {
  it.each<
    [
      act: StructureAct,
      from: string,
      at: string,
      to: string | null,
      selected?: string,
    ]
  >([
    ["up", "a b(c)", "b", "b(c) a"],
    ["up", "a b", "a", null],
    ["down", "a(b c d)", "c", "a(b d c)"],
    ["down", "a b", "b", null],
    ["in", "a(c) b*(d)", "b", "a(c b*(d))"],
    ["in", "a b", "a", null],
    ["out", "a(b(d) c) e", "b", "a(c) b(d) e"],
    // Останнє поле пішло — вище стає листком, а не полем із порожнім переліком.
    ["out", "a(b)", "b", "a b"],
    ["out", "a", "a", null],
    // Своє їде з полем, діти лишаються на рівнях.
    ["swapUp", "a*(b c(d))", "c", "c(b a*(d))"],
    ["swapUp", "a", "a", null],
    ["swapDown", "a(b*(d) c)", "a", "b*(a(d) c)"],
    ["swapDown", "a", "a", null],
    ["remove", "a(b(c d) e)", "b", "a(e)", "a"],
    ["remove", "a × b", "b", "a × ", "P0:cols"],
    ["remove", "a", "a", "", "P0"],
    // Поля одного рядка їдуть разом, хоч би що натиснуто.
    ["up", "a b+c*(d)", "b", "b+c*(d) a"],
    ["in", "a b+c(d)", "b", "a(b+c(d))"],
    ["out", "a(b+c(d))", "b", "a b+c(d)"],
    ["swapUp", "a+e*(b c+d*(f))", "c", "c+d*(b a+e*(f))"],
    ["swapDown", "a+e(b+c)", "a", "b+c(a+e)"],
    ["remove", "a+e(b)", "a", "", "P0"],
    ["down", "a+b | c", "P0", "c | a+b", "P1"],
    ["up", "a | b × c", "P1", "b × c | a", "P0"],
    ["down", "a | b", "P1", null],
    ["remove", "a | b", "P0", "b", "report"],
    ["remove", "a", "P0", null],
    ["out", "a | b", "P1", null],
    ["remove", "a × b", "P0:rows", null],
    ["down", "a", "nothing", null],
  ])("%s: %s, at %s → %s", (act, from, at, to, selected) => {
    const parts = make(from)
    const next = structureAfter(parts, key(parts, at), act)
    expect(next === undefined ? null : partsText(next.parts)).toBe(to)
    if (next !== undefined)
      expect(nameAt(next.parts, next.selected)).toBe(selected ?? at)
    // Копія людини не змінена: «Скасувати» вертає її.
    expect(partsText(parts)).toBe(from)
  })

  it("every other item keeps its key, whatever moves", () => {
    const parts = make("a(b(c) d) | e × f")
    const before = new Map(
      NAMES.map((name) => [name, key(parts, name)] as const)
    )
    for (const act of ["up", "out", "in", "swapUp", "swapDown"] as const)
      for (const at of NAMES) {
        const next = structureAfter(parts, before.get(at)!, act)
        if (next === undefined) continue
        for (const [name, own] of before)
          expect(nameAt(next.parts, own), `${act} ${at}`).toBe(name)
      }
  })
})

describe("a chosen field", () => {
  it.each([
    ["inside", "a(b)", "a", "a(b f)"],
    ["inside", "a", "a", "a(f)"],
    ["inside", "a × ", "P0:cols", "a × f"],
    ["inside", "a × b", "P0", "a f × b"],
    ["inside", "a", "report", "a | f"],
    ["above", "a(b* c)", "b", "a(f(b*) c)"],
    ["instead", "a(b*(d) c)", "b", "a(f*(d) c)"],
    // Замінюють лише перше поле рядка: решта його полів на місці.
    ["instead", "a(b+c*(d))", "b", "a(f+c*(d))"],
    ["inside", "a+b", "a", "a+b(f)"],
    ["above", "a+b", "a", "f(a+b)"],
    ["beside", "a(b*(d) c)", "b", "a(b+f*(d) c)"],
    ["beside", "a+b", "a", "a+b+f"],
    ["beside", "a × b", "b", "a × b+f"],
    ["newList", "a", "a", "a | f"],
    ["newTable", "a", "a", "a | f × "],
    ["above", "a", "P0", null],
    ["instead", "a", "report", null],
    ["beside", "a", "P0", null],
  ] as const)("%s: %s, at %s → %s", (insert, from, at, to) => {
    const parts = make(from)
    const next = structureWith(parts, key(parts, at), insert, {
      field: FIELD["f"]!,
    })
    expect(next === undefined ? null : partsText(next.parts)).toBe(to)
    // Поле в рядок вибраного не міняє: рядок той самий.
    if (next !== undefined)
      expect(nameAt(next.parts, next.selected)).toBe(
        insert === "beside" ? at : "f"
      )
  })

  it("another field takes the step of the period away, and the period brings one", () => {
    const parts = withKeys([{ rows: [{ field: PERIOD, step: "month" }] }])
    const at = structureOf(parts).get(REPORT_KEY)!.children[0]!
    const [period] = structureOf(parts).get(at)!.children
    const plain = structureWith(parts, period!, "instead", {
      field: FIELD["a"]!,
    })!
    expect(withoutKeys(plain.parts)).toEqual([
      { rows: [{ field: FIELD["a"] }] },
    ])
    const back = structureWith(plain.parts, period!, "instead", {
      ...{ field: PERIOD, step: "year" as const },
    })!
    expect(withoutKeys(back.parts)).toEqual([
      { rows: [{ field: PERIOD, step: "year" }] },
    ])
  })
})

// Збережений варіант рівняють і текстом: порядок ключів вузла один.
it("a field replaced there and back is written as it was", () => {
  const plain = [
    { rows: [{ field: PERIOD, step: "month" as const, rows: tree("a") }] },
  ]
  const parts = withKeys(plain)
  const at = structureOf(parts).get(REPORT_KEY)!.children[0]!
  const [period] = structureOf(parts).get(at)!.children
  const to = (from: typeof parts, step: "month" | "year") =>
    structureWith(from, period!, "instead", { field: PERIOD, step })!.parts
  expect(JSON.stringify(to(to(parts, "year"), "month"))).toBe(
    JSON.stringify(plain)
  )
})

// Мутації: порядок чи правило за заміненим полем лишились; відбір зник.
it("another field in the place of one drops the order and the rules by the old one; the filters stay", () => {
  const [a, b, f] = ["a", "b", "f"].map((name) => FIELD[name]!)
  const order = [
    { by: a!, direction: "desc" as const },
    { by: f!, direction: "asc" as const },
  ]
  const rule = (attribute: string) => ({
    when: { attribute, op: "eq" as const, value: "x" },
    style: "red" as const,
  })
  const filters = [{ where: { attribute: a!, op: "eq" as const, value: "x" } }]
  const own = { order, filters, format: [rule(a!), rule(f!)] }
  const replaced = (node: ReportNode, field: string) => {
    const parts = withKeys([{ rows: [node] }])
    const at = structureOf(parts).get(REPORT_KEY)!.children[0]!
    const [key] = structureOf(parts).get(at)!.children
    const next = structureWith(parts, key!, "instead", { field })!
    return withoutKeys(next.parts)[0]!.rows[0]
  }
  expect(replaced({ field: a!, ...own }, b!)).toEqual({
    ...{ field: b, filters, order: [order[1]], format: [rule(f!)] },
  })
  expect(replaced({ field: a!, order: [order[0]!] }, b!)).toEqual({ field: b })
  // Те саме поле свого не губить.
  expect(replaced({ field: a!, ...own }, a!)).toEqual({ field: a, ...own })
})

// Мутації: порожній `with` лишився; порядок чи правило прибраного лишились.
it("a field put in the row and taken out leaves the text as it was; its order and rules go", () => {
  const [a, b, f] = ["a", "b", "f"].map((name) => FIELD[name]!)
  const by = (field: string) => ({ by: field, direction: "asc" as const })
  const rule = (attribute: string) => ({
    when: { attribute, op: "eq" as const, value: "x" },
    style: "red" as const,
  })
  const filters = [{ where: { attribute: f!, op: "eq" as const, value: "x" } }]
  const itemOf = (parts: StructureParts) => {
    const at = structureKeyAt(parts, ["parts", 0, "rows", 0])
    const item = structureOf(parts).get(at)!
    if (item.kind !== "field") throw new Error("not a field")
    return item
  }
  const plain = [{ rows: [{ field: a!, rows: tree("c"), order: [by(a!)] }] }]
  const parts = withKeys(plain)
  const added = structureWith(parts, itemOf(parts).key, "beside", {
    field: f!,
  })!.parts
  expect(Object.keys(added[0]!.rows[0]!)).toEqual([
    ...["field", "with", "rows", "order"],
  ])
  expect(JSON.stringify(structureWithout(added, itemOf(added), f!))).toBe(
    JSON.stringify(plain)
  )
  const own = withKeys([
    {
      rows: [
        {
          ...{ field: a!, with: [{ field: b! }, { field: f! }], filters },
          order: [by(f!), by(b!)],
          format: [rule(f!), rule(a!)],
        },
      ],
    },
  ])
  expect(
    withoutKeys(structureWithout(own, itemOf(own), f!))[0]!.rows[0]
  ).toEqual({
    ...{ field: a, with: [{ field: b }], filters },
    ...{ order: [by(b!)], format: [rule(a!)] },
  })
})

it("the keys are not in the settings: text and data are the same as without them", () => {
  const plain = [{ rows: tree("a(b)"), cols: tree("c") }]
  const parts = withKeys(plain)
  expect(JSON.stringify(parts)).toBe(JSON.stringify(plain))
  expect(withoutKeys(parts)).toStrictEqual(plain)
  expect(withKeys(parts)).toStrictEqual(parts)
})

it("a refusal leads to the field it names", () => {
  const parts = make("a(b(c)) | d × e")
  const at = (...path: PropertyKey[]) =>
    nameAt(parts, structureKeyAt(parts, path))
  expect(at("parts", 0, "rows", 0, "rows", 0, "rows", 0, "field")).toBe("c")
  expect(at("parts", 0, "rows")).toBe("P0")
  expect(at("parts", 1, "cols", 0, "filters", 0, "where")).toBe("e")
  expect(at("parts", 1, "cols")).toBe("P1:cols")
  expect(at("parts", 1, "title")).toBe("P1")
  expect(at("parts", 9, "rows", 0)).toBe("report")
  expect(at("measures", 0)).toBe("report")
})

// Мутації: `with` стоїть останнім; «Замінити» забирає порядок за іншим полем.
it("each operation keeps every field of a row, its own settings and the order of the keys", () => {
  const by = (name: string) => FIELD[name]!
  const rule = (name: string) => ({
    when: { attribute: by(name), op: "isNull" as const },
    style: "red" as const,
  })
  const own = {
    order: [
      { by: by("c"), direction: "desc" as const },
      { by: by("b"), direction: "asc" as const },
    ],
    filters: [{ where: { attribute: by("b"), op: "isNull" as const } }],
    off: [{ where: { attribute: by("c"), op: "isNull" as const } }],
    format: [rule("b"), rule("c")],
  }
  const pair = { field: by("b"), with: [{ field: by("c") }] }
  const start = withKeys([
    {
      rows: [
        { field: by("a") },
        { ...pair, rows: [{ field: by("d") }], ...own },
        { field: by("e") },
      ],
    },
  ])
  const at = key(start, "b")
  const pairIn = (parts: StructureParts) => {
    const item = structureOf(parts).get(at)!
    return item.kind === "field" ? withoutKeys(item.field) : undefined
  }
  for (const act of ["up", "down", "in", "swapDown"] as const) {
    const found = pairIn(structureAfter(start, at, act)!.parts)!
    const rows = act === "swapDown" ? {} : { rows: [{ field: by("d") }] }
    // Текстом: налаштування рівняють текстом.
    expect(JSON.stringify(found)).toBe(
      JSON.stringify({ ...pair, ...rows, ...own })
    )
  }
  const inside = structureAfter(start, at, "in")!.parts
  expect(pairIn(structureAfter(inside, at, "out")!.parts)).toEqual(
    pairIn(start)
  )
  const added = structureWith(start, at, "inside", { field: by("f") })!
  expect(pairIn(added.parts)).toMatchObject({ ...pair, ...own })
  const over = structureWith(start, at, "above", { field: by("f") })!
  expect(pairIn(over.parts)).toEqual(pairIn(start))
  // Порядок і правило за заміненим полем пішли, за рештою рядка — лишились.
  const instead = structureWith(start, at, "instead", { field: by("f") })!
  expect(JSON.stringify(pairIn(instead.parts))).toBe(
    JSON.stringify({
      ...{ field: by("f"), with: pair.with, rows: [{ field: by("d") }] },
      ...{ order: [own.order[0]], filters: own.filters, off: own.off },
      format: [own.format[1]],
    })
  )
})

it("why a field cannot stand in such a row is said in words", () => {
  const parts = make("a+b(c)")
  const settings: ReportSettings = {
    ...{ variant: id(80), period: { named: "thisMonth" }, parts },
    measures: [id(70)],
  }
  const why = (at: string, insert: "instead" | "inside", field: string) =>
    fieldRefusal(
      ...([settings, key(parts, at), insert] as const),
      field === PERIOD ? { field, step: "month" } : { field },
      (text) => text,
      // Полів із коду тут немає, тож звіт із каталогом нікого не цікавлять.
      { report: { fields: [] } } as unknown as ReportOf,
      { locale: "en" }
    )
  expect(why("a", "instead", FIELD["b"]!)).toBe("report.twiceHere")
  expect(why("a", "instead", PERIOD)).toBe("report.pairPeriod")
  expect(why("c", "inside", FIELD["b"]!)).toBe("report.twiceAbove")
  expect(why("a", "instead", FIELD["d"]!)).toBeUndefined()
})

it("every field that goes away with one is counted, not those of its own row", () => {
  expect(fieldsInside(tree("a+b(c+d(e) f)")[0]!)).toBe(4)
})

describe("what the report would not take", () => {
  const settings = (parts: StructureParts): ReportSettings => ({
    ...{ variant: id(80), period: { named: "thisMonth" }, parts },
    measures: [id(70)],
  })
  const refused = (from: string, to: string) => {
    const next = make(to)
    const why = structureRefusal(settings(make(from)), next)
    return why?.by === "duplicate"
      ? `${why.across ? "across" : "inside"} ${nameAt(next, why.key)}`
      : why?.by
  }
  it.each([
    ["a field twice on one way", "a(b)", "a(b(a))", "inside a"],
    ["a field in the rows and in the columns", "a × b", "a × b(a)", "across a"],
    ["the same field in neighbour branches", "a(c) b", "a(c) b(c)", undefined],
    ["deeper than a report takes", "a(b(c))", "a(b(c(d(e(f(a))))))", "depth"],
    ["more side by side than a report takes", "a b c d", "a b c d e", "leaves"],
    [
      "more pairs of rows and columns than a report counts",
      ...(["a b c d × e f | a b c d × e f"] as const),
      ...(["a b c d × e f | a b c d × e f | a × b", "crossings"] as const),
    ],
    ["a field twice in one row", "a+b", "a+b+a", "inside a"],
    ["a field of a row above it", "a+b(c)", "a+b(b)", "inside b"],
    ["fields of one row are deep too", "a+b+c(d)", "a+b+c(d+e+f(a))", "depth"],
    ["a table without columns yet", "a", "a | b × ", undefined],
    ["a step out of a refused structure", "a(b(a)) c", "c a(b(a))", undefined],
  ])("%s", (_, from, to, answer) => {
    expect(refused(from, to)).toBe(answer)
  })

  it("a period and a second document do not share a row", () => {
    const recorder = standardElementId(id(90), { logicalName: "recorder" })
    const plain = withKeys(make("a+b"))
    const pair = (field: string, other: string, step?: "month") =>
      withKeys([{ rows: [{ field, step, with: [{ field: other }] }] }])
    const why = (next: StructureParts) =>
      structureRefusal(settings(plain), next)
    expect(why(pair(PERIOD, FIELD["b"]!, "month"))).toEqual({
      ...{ by: "pair", standard: "period" },
    })
    expect(why(pair(FIELD["b"]!, recorder))).toEqual({
      ...{ by: "pair", standard: "recorder" },
    })
    expect(why(pair(recorder, FIELD["b"]!))).toBeUndefined()
  })
})
