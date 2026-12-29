import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"
import { buildRuntimeCatalog, compile } from "simetra/compiler"
import {
  standardElementId,
  diagnosticEventSchema,
  type ReportResult,
  type ReportSettings,
  type RuntimeCatalog,
} from "simetra/model"
import { kitchenSink } from "../../compiler/__tests__/fixtures/kitchen-sink"
import { uuid } from "../../compiler/__tests__/helpers"
import { prepareRegisterLevels, type ReadStatement } from "../read"
import { prepareReport } from "../report"
import { reportResult } from "../report-result"
import type { CommandRuntimeOptions } from "../runtime"
import { fullSink } from "./diagnostics-support"
import { failureOf } from "./fake-database"
import {
  COMMIT,
  READ_BEGIN,
  create,
  readSetup,
  session,
  setup,
  type Override,
} from "./harness"

// Часу немає, доки тест його не просуне: `statement_timeout` налаштування —
// залишок бюджету, і пауза машини інакше міняла б параметр у точному переліку
// операторів.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["performance"] })
})
afterEach(() => {
  vi.useRealTimers()
})

/**
 * `runtime.report` на порт-фейку: що йде в базу, що відмовляє до неї, текст
 * оператора чисел, форма ключа й подія журналу. Самі числа, рівні й права
 * доводить DB-тест designer `report-numbers`.
 */

let catalog: RuntimeCatalog
beforeAll(async () => {
  catalog = buildRuntimeCatalog((await compile(kitchenSink())).model!)
})

const reportOf = (of = catalog) => of.reports![0]!
const idOf = (list: readonly { id: string; name: string }[], name: string) =>
  list.find((e) => e.name === name)!.id
const field = (name: string) => idOf(reportOf().fields, name)
const measure = (name: string) => idOf(reportOf().measures, name)
const ORG = uuid(1)
const ITEM = uuid(2)

const settings = (change: Partial<ReportSettings> = {}): ReportSettings => ({
  variant: reportOf().variants[0]!.id,
  period: { from: "2026-03-01", to: null },
  parts: [{ rows: [{ field: field("item") }] }],
  measures: [measure("opening"), measure("closing"), measure("growth")],
  ...change,
})
const NOW = "2026-03-02T00:00:00.000000Z"
const MOMENTS = { from: "2026-02-28T22:00:00.000000Z", to: null }

/** Рядок відповіді: колонки ключа, показники за іменем, рівень. */
const row = (
  level: string | undefined,
  key: object,
  values: Record<string, string | null>
) => ({
  key: JSON.stringify(key),
  n: "1",
  level,
  sum: JSON.stringify(
    Object.fromEntries(
      Object.entries(values).map(([name, value]) => [measure(name), value])
    )
  ),
})

/** Той самий звіт, де кожен агрегат — оборот. */
const turnovers = () => {
  const of = structuredClone(catalog)
  for (const m of reportOf(of).measures) if ("value" in m) m.value = "receipt"
  return of
}

describe("reportNumbers", () => {
  type Answer = Record<string, unknown>[]
  const numbers = async (
    // Відповідь бази, одна на кожен оператор чисел або за його номером.
    rows: Answer | ((statement: number) => Answer),
    change?: Partial<ReportSettings>,
    of = catalog,
    // Назви за `id`; без них кожна ціль видима й назви не має.
    names?: Record<string, string>
  ) => {
    const resolved = prepareReport(of, "user", {
      report: reportOf().id,
      settings: settings(change),
    })
    if ("error" in resolved) throw new Error(JSON.stringify(resolved.error))
    const sent: ReadStatement[] = []
    const result = await reportResult(
      of,
      resolved,
      { now: NOW, scopes: [ORG] },
      MOMENTS,
      new Map(),
      (statement) => {
        if (statement.text.includes("count(*)")) {
          sent.push(statement)
          return Promise.resolve(
            typeof rows === "function" ? rows(sent.length - 1) : rows
          )
        }
        const asked = statement.params[0]!.slice(1, -1).split(",")
        return Promise.resolve(
          asked
            .filter((id) => names === undefined || Object.hasOwn(names, id))
            .map((id) => ({ id, name: names?.[id] ?? null }))
        )
      }
    )
    return { sent, result }
  }

  it("one statement: the plan of groups inside, the values of the measures over it", async () => {
    const { sent } = await numbers([])
    const [opening, closing, growth] = ["opening", "closing", "growth"].map(
      measure
    )
    expect(sent).toHaveLength(1)
    const { text, params } = sent[0]!
    const cut = text.indexOf(" FROM (")
    const [outer, inner] = [text.slice(0, cut), text.slice(cut)]
    // Залишок на початок — від кінця: наростання мінус власний оборот рядка.
    const start = "(g.c0 - (g.s0 - g.s1))"
    expect(outer).toBe(
      `SELECT g.key, g.n, g.level, jsonb_build_object(` +
        `'${opening}', (pg_catalog.round(${start}::numeric, 3))::text, ` +
        `'${closing}', (pg_catalog.round(g.c0::numeric, 3))::text, ` +
        // (closing - opening) / -opening * 100, масштаб 2 і запас частки 20.
        `'${growth}', (pg_catalog.round((((g.c0::numeric - ${start}::numeric) * $14::numeric) + pg_catalog.round(0::pg_catalog.numeric, 22)) / NULLIF((- ${start}::numeric), 0::pg_catalog.numeric), 2))::text` +
        `)::text AS sum`
    )
    // Два читання двійників під тим самим звуженням і одне згортання.
    const calls = [
      `"public"."stock_turnovers_by_period_rows"(p_from => $1::timestamptz, p_to => $2::timestamptz, p_periodicity => $3::text)`,
      `"public"."stock_balance_rows"(p_at => CASE WHEN $6::timestamptz > $5::timestamptz THEN $6::timestamptz - '1 microsecond'::pg_catalog.interval ELSE $5::timestamptz END, p_recorder_type => $7::text, p_recorder_id => $8::uuid, p_inclusive => $9::boolean)`,
    ]
    for (const [i, call] of calls.entries())
      expect(inner).toContain(
        `${call} s) t WHERE t."org_id" = ANY ($${[4, 10][i]}::uuid[])`
      )
    expect(inner.match(/"public"\./g)).toHaveLength(calls.length)
    expect(inner).toContain(") t GROUP BY t.k0)")
    // Сума — у типі міри.
    expect(inner).toContain(
      `pg_catalog.sum(t.v0)::numeric AS v0, pg_catalog.sum(t.v1)::numeric AS v1, pg_catalog.sum(t.b0)::numeric AS b0 FROM (`
    )
    expect(inner).toMatch(
      / GROUP BY GROUPING SETS \(\(t\."item_id"\), \(\)\) WINDOW .* WHERE g\.shown LIMIT \$13$/
    )
    expect(params).toEqual([
      MOMENTS.from,
      null,
      "month",
      `{${ORG}}`,
      null,
      MOMENTS.from,
      null,
      null,
      null,
      `{${ORG}}`,
      "10001",
      "10001",
      "10001",
      "100",
    ])
  })

  it("a report without a balance reads the turnovers alone; a report without groups has one level", async () => {
    const { sent } = await numbers(
      [],
      {
        parts: [{ rows: [] }],
        measures: [measure("opening")],
      },
      turnovers()
    )
    const { text } = sent[0]!
    expect(text).toContain("stock_turnovers_by_period_rows")
    expect(text).not.toContain("stock_balance")
    expect(text).not.toContain("level")
    expect(
      (await numbers([], { parts: [{ rows: [] }] })).sent[0]!.text
    ).not.toContain("level")
  })

  // Розшифровка кладе поле клітинки у відбір, і число мусить лишитись.
  it.each<[string, object, boolean]>([
    ["eq", { op: "eq", value: ITEM }, true],
    ["isNull", { op: "isNull" }, true],
    ["ne", { op: "ne", value: ITEM }, false],
  ])("a field held by %s counts for onlyBy", async (_, leaf, held) => {
    const where = { attribute: field("item"), ...leaf }
    const { result } = await numbers(
      [row(undefined, {}, { opening: "1", closing: "2", growth: "3" })],
      { parts: [{ rows: [] }], filters: [{ where }] as never }
    )
    const none = { missing: "notApplicable" }
    expect((result as ReportResult).parts[0]!.rows[0]!.cells).toEqual([
      { value: "1" },
      ...(held ? [{ value: "2" }, { value: "3" }] : [none, none]),
    ])
  })

  // Умова в розшифровці стоїть лише за товаром: одиницю він уже означає. Мутації:
  // основ не бачать; поле закріплює й свою основу.
  it("a held field counts for the onlyBy of a path that goes on from it, never the other way", async () => {
    const of = structuredClone(catalog)
    const report = reportOf(of)
    const { fields } = catalog.registers!.find(
      (one) => one.id === report.sources[0]!.register
    )!
    const product = fields.find(({ name }) => name === "item")!
    const item = of.objects.find(({ id }) => id === product.ref!.object)!
    const unit = item.attributes.find(
      (one) => one.type === "String" && one.maxLength !== undefined
    )!
    const path = `${product.id}/${unit.id}`
    const shown = async (onlyBy: string, where: object) => {
      for (const one of report.measures)
        if ("value" in one) one.onlyBy = [onlyBy]
      const { result } = await numbers(
        [row(undefined, {}, { opening: "1" })],
        {
          ...{ parts: [{ rows: [] }], measures: [measure("opening")] },
          filters: [{ where }] as never,
        },
        of
      )
      return (result as ReportResult).parts[0]!.rows[0]!.cells
    }
    const number = [{ value: "1" }]
    const none = [{ missing: "notApplicable" }]
    const byItem = { attribute: field("item"), op: "eq", value: ITEM }
    const byUnit = { attribute: path, op: "eq", value: "kg" }
    expect(await shown(path, byItem)).toEqual(number)
    expect(await shown(path, byUnit)).toEqual(number)
    expect(await shown(path, { not: byItem })).toEqual(none)
    expect(await shown(field("item"), byUnit)).toEqual(none)
  })

  // Мутації: закріплене бачать лише за відборами частини; відбір поля закріплює
  // й рядки над ним чи в сусідній гілці.
  it("a field held by a filter of a field counts in its rows and inside, on either side", async () => {
    const own = {
      filters: [
        {
          where: { attribute: field("item"), op: "eq" as const, value: ITEM },
        },
      ],
    }
    const month = {
      field: standardElementId(reportOf().id, { logicalName: "period" }),
      step: "month" as const,
    }
    const company = { field: field("company") }
    const line = (
      level: string,
      org: string | null,
      period: string | null
    ) => ({
      ...row(
        level,
        { org_id: org, [JSON.stringify(["period", "month"])]: period },
        { closing: "2" }
      ),
    })
    const rows = [
      line("3", null, null),
      line("1", ORG, null),
      line("0", ORG, "2026-03-01"),
    ]
    const cellsOf = async (parts: ReportSettings["parts"]) =>
      (
        (await numbers(rows, { parts, measures: [measure("closing")] }))
          .result as ReportResult
      ).parts[0]!.rows.map(({ cells }) => cells)
    const [held, none] = [{ value: "2" }, { missing: "notApplicable" }]
    expect(
      await cellsOf([{ rows: [{ ...company, ...own, rows: [month] }] }])
    ).toEqual([[none], [held], [held]])
    expect(
      await cellsOf([{ rows: [{ ...company, rows: [{ ...month, ...own }] }] }])
    ).toEqual([[none], [none], [held]])
    expect(
      await cellsOf([
        { rows: [], cols: [{ ...company, ...own, rows: [month] }] },
      ])
    ).toEqual([[none, held, held]])
  })

  it("a cell is the text of the database, undefined or notApplicable; an unknown shape is an anomaly", async () => {
    const values = { opening: "1.50", closing: "0", growth: null }
    const { result } = await numbers([
      row("0", { item_id: ITEM }, values),
      row("0", { item_id: null }, values),
      row("1", { item_id: null }, values),
    ])
    const { result: root } = await numbers([])
    const [part] = (result as ReportResult).parts
    expect(root).toEqual({ ...result, parts: [{ ...part, rows: [] }] })
    expect(root).toMatchObject({
      applied: {
        report: reportOf().id,
        readHash: reportOf().readHash,
        settings: settings(),
        period: MOMENTS,
        scopes: [{ source: reportOf().sources[0]!.id, ids: [ORG] }],
        formedAt: NOW,
      },
    })
    const ref = { kind: "Catalog", name: "Item" }
    const full = [{ value: "1.50" }, { value: "0" }, { missing: "undefined" }]
    expect(part!.rows).toEqual([
      {
        node: [],
        key: [],
        // `closing` має `onlyBy` поля item; `growth` успадковує.
        cells: [
          { value: "1.50" },
          { missing: "notApplicable" },
          { missing: "notApplicable" },
        ],
      },
      {
        node: [0],
        key: [{ type: "ref", ref, id: ITEM, presentation: null }],
        cells: full,
      },
      { node: [0], key: [{ type: "empty" }], cells: full },
    ])
    await expect(
      numbers([row("0", { item_id: ITEM }, { ...values, growth: "NaN" })])
    ).rejects.toThrow()
  })

  describe("the bounds", () => {
    const opening = { opening: "1" }
    const items = () => [{ field: field("item") }]
    /** Рядки списку за товаром, з підсумком. */
    const list = (count: number) =>
      Array.from({ length: count }, (_, n) =>
        row(
          n === 0 ? "1" : "0",
          { item_id: n === 0 ? null : uuid(n + 10) },
          opening
        )
      )
    /** Таблиця товар × організація без жодної пари, лише з підсумками. */
    const table = (
      rows: number,
      cols: number,
      values: Record<string, string> = opening
    ) => [
      ...Array.from({ length: rows }, (_, n) =>
        row(
          n === 0 ? "3" : "1",
          { item_id: n === 0 ? null : uuid(n + 10), org_id: null },
          values
        )
      ),
      ...Array.from({ length: cols - 1 }, (_, n) =>
        row("2", { item_id: null, org_id: uuid(n + 10) }, values)
      ),
    ]
    const across = () => ({
      rows: items(),
      cols: [{ field: field("company") }],
    })
    const refused = (path: string) => ({
      error: {
        code: "command.invalid",
        reason: "too-many-groups",
        path: `settings.parts.${path}`,
        pathKind: "structural",
        object: { kind: "Report", name: "StockFlow" },
      },
    })
    const formedBy = async (
      answers: Answer[],
      parts: ReportSettings["parts"]
    ) => {
      const { result, sent } = await numbers((i) => answers[i]!, {
        parts,
        measures: [measure("opening")],
      })
      const limits = sent.map(({ params }) =>
        params.filter((one) => /^\d{4,5}$/.test(one ?? ""))
      )
      return { result, limits }
    }

    it("every next statement has what the others left of the pairs", async () => {
      const parts = [{ rows: items() }, { rows: items() }]
      const { result, limits } = await formedBy(
        [list(9_000), list(1_000)],
        parts
      )
      expect((result as ReportResult).parts[1]!.rows).toHaveLength(1_000)
      expect(limits.map((of) => new Set(of))).toEqual([
        new Set(["10001"]),
        new Set(["1001"]),
      ])
      expect(
        (await formedBy([list(9_000), list(1_001)], parts)).result
      ).toEqual(refused("1.rows"))
    })

    it("columns are chains by measures, cells are rows by columns of all parts", async () => {
      const wide = await formedBy([table(2, 100)], [across()])
      expect((wide.result as ReportResult).parts[0]!.columns).toHaveLength(100)
      expect((await formedBy([table(2, 101)], [across()])).result).toEqual(
        refused("0.cols")
      )
      expect(
        (
          await formedBy(
            [table(2, 51, { opening: "1", closing: "1" })],
            [
              {
                ...across(),
                measures: [measure("opening"), measure("closing")],
              },
            ]
          )
        ).result
      ).toEqual(refused("0.cols"))
      const full = await formedBy([table(1_000, 100)], [across()])
      expect((full.result as ReportResult).parts[0]!.rows).toHaveLength(1_000)
      expect((await formedBy([table(1_001, 100)], [across()])).result).toEqual(
        refused("0")
      )
      expect(
        (
          await formedBy(
            [table(1_000, 100), list(1)],
            [across(), { rows: items() }]
          )
        ).result
      ).toEqual(refused("1"))
    })
  })

  it("a key carries every kind of a dimension", async () => {
    const wide = structuredClone(catalog)
    const register = wide.registers!.find(
      (r) => r.id === reportOf().sources[0]!.register
    )!
    const table = register.virtualTables.find(
      (t) => t.kind === reportOf().sources[0]!.virtualTable
    )!
    const template = reportOf(wide).fields[0]!
    const names = table.columns
      .filter((c) => c.name.startsWith("place"))
      .map((c) => c.name)
    reportOf(wide).fields.push(
      ...names.map((name, i) => ({
        ...template,
        id: uuid(700_000 + i),
        name,
        from: [
          {
            source: reportOf().sources[0]!.id,
            attribute: name,
            column: table.columns.find((c) => c.name === name)!.column,
          },
        ],
      }))
    )
    const keyOf = async (name: string, columns: object, of = wide) => {
      const fields = reportOf(wide).fields
      const { result } = await numbers(
        [
          row("0", columns, { opening: "1" }),
          row("1", columns, { opening: "1" }),
        ],
        {
          parts: [
            {
              rows: [{ field: fields.find((f) => f.name === name)!.id }],
            },
          ],
          measures: [measure("opening")],
        },
        of
      )
      return (result as ReportResult).parts[0]!.rows[1]!.key[0]!
    }
    expect(await keyOf("placeRating", { place_rating: 7 })).toEqual({
      type: "value",
      value: "7",
    })
    expect(await keyOf("placeAmount", { place_amount: "1.50" })).toEqual({
      type: "value",
      value: "1.50",
    })
    const pair = table.columns.find((c) => c.pair !== undefined)!
    const target = pair.pair!.targets[1]!
    expect(
      await keyOf(pair.name, {
        [pair.pair!.typeColumn]: target.label,
        [pair.column]: ITEM,
      })
    ).toEqual({
      type: "ref",
      ref: target.object,
      id: ITEM,
      presentation: null,
    })
    // Носій скоупу — корінь виду; поза метаданими кореня немає.
    const root = wide.objects.find(
      (o) => o.scopeKindId === register.scopeKind && o.rights?.root
    )!
    const scope = { org_id: ORG }
    expect(await keyOf("company", scope)).toEqual({
      type: "ref",
      ref: { kind: root.kind, name: root.name },
      id: ORG,
      presentation: null,
    })
    const external = {
      ...wide,
      objects: wide.objects.filter((o) => o !== root),
    }
    expect(await keyOf("company", scope, external)).toEqual({
      type: "ref",
      ref: null,
      id: ORG,
      presentation: null,
    })
  })
})

// Рядок двійника — доданок: умова над мірою відсіяла б частину суми.
it("a filter over ungrouped rows is only by the key of the table", () => {
  const planOf = (attribute: string, column: string) => () =>
    prepareRegisterLevels(catalog, {
      register: { kind: "AccumulationRegister", name: "Stock" },
      source: {
        virtualTable: "turnoversByPeriod",
        from: null,
        to: null,
        periodicity: "month",
      },
      where: { attribute, op: "isNull" },
      narrow: { column, ids: [ORG] },
      groupBy: [{ attribute: "item" }],
      sum: ["qtyReceipt"],
      levels: [["item"]],
      max: 1,
      fold: { measures: ["qtyReceipt", "qtyExpense"] },
    })
  for (const attribute of ["item", "recorder", "period"])
    expect(planOf(attribute, "org_id")()).toHaveProperty("plan")
  expect(planOf("qtyReceipt", "org_id")).toThrow("off the key")
  expect(planOf("item", "qty_receipt")).toThrow("off the key")
})

describe("runtime.report", () => {
  const request = () => ({ report: reportOf().id, settings: settings() })
  const isJudgment = (text: string) => text.includes("transaction_timestamp()")
  const isMoments = (text: string) => text.includes('AS "from"')
  const isNumbers = (text: string) => text.includes("GROUPING SETS")
  const answering =
    (
      { use = [ORG], rows = [] }: { use?: string[]; rows?: object[] } = {},
      seen: (text: string) => void = () => undefined
    ): Override =>
    (text) => {
      seen(text)
      if (isJudgment(text))
        return {
          rows: [{ now: NOW, rights: JSON.stringify({ use, read: [ORG] }) }],
        }
      if (isMoments(text)) return { rows: [MOMENTS] }
      if (isNumbers(text)) return { rows: rows as Record<string, unknown>[] }
      return undefined
    }
  const total = () =>
    row("1", { item_id: null }, { opening: "1", closing: "2", growth: "3.00" })
  const open = (override: Override, options?: Partial<CommandRuntimeOptions>) =>
    setup(override, { catalog, ...options })
  const texts = (calls: readonly unknown[]) =>
    calls.flatMap((c) => (c as { text?: string }).text ?? [])

  it("one snapshot transaction under the request role: the judgment, the moments, the numbers", async () => {
    const { runtime, db } = await open(answering({ rows: [total()] }))
    const { parts } = await runtime.report(session, request())
    expect(parts[0]!.rows).toHaveLength(1)
    expect(db.calls.slice(0, 3)).toEqual([
      { connect: true },
      READ_BEGIN,
      readSetup("simetra_user"),
    ])
    const sent = texts(db.calls).slice(2)
    expect(
      sent.map((t) => [isJudgment(t), isMoments(t), isNumbers(t)])
    ).toEqual([
      [true, false, false],
      [false, true, false],
      [false, false, true],
      [false, false, false],
    ])
    expect(db.calls.slice(-2)).toEqual([COMMIT, { release: false }])
  })

  it("without use the numbers are not asked", async () => {
    const { runtime, db } = await open(answering({ use: [] }))
    expect(await failureOf(runtime.report(session, request()))).toEqual({
      code: "command.forbidden",
      object: { kind: "Report", name: "StockFlow" },
    })
    expect(texts(db.calls).filter(isMoments)).toEqual([])
    expect(texts(db.calls).filter(isNumbers)).toEqual([])
  })

  it("an anonymous session and an invalid request take no connection", async () => {
    const { runtime, db } = await open(answering())
    expect(
      await failureOf(
        runtime.report({ ...session, is_anonymous: true }, request())
      )
    ).toEqual({ code: "command.forbidden" })
    expect(
      await failureOf(
        runtime.report(session, { report: reportOf().id, variant: ITEM })
      )
    ).toMatchObject({ code: "command.invalid", path: "variant" })
    expect(db.calls).toEqual([])
  })

  it("inside a hook it is command.nested and takes no connection", async () => {
    const inner: unknown[] = []
    // Каталог команди: відмова йде раніше за пошук звіту.
    const { runtime } = await setup(undefined, {
      objectModules: {
        "Catalog.Client": {
          async beforeWrite({ draft }) {
            inner.push(await failureOf(runtime.report(session, request())))
            return draft
          },
        },
      },
    })
    await failureOf(runtime.run(session, create))
    expect(inner).toEqual([{ code: "command.nested" }])
  })

  describe("the time budget", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["performance", "setTimeout"] })
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    it("a spent budget is command.timeout and the numbers are not asked", async () => {
      const { runtime, db } = await open(
        answering({}, (text) => {
          if (isMoments(text)) vi.advanceTimersByTime(15_000)
        })
      )
      expect(await failureOf(runtime.report(session, request()))).toEqual({
        code: "command.timeout",
      })
      expect(texts(db.calls).some(isMoments)).toBe(true)
      expect(texts(db.calls).filter(isNumbers)).toEqual([])
    })
  })

  // Мутація: кожен оператор дістає весь бюджет — звіт на N перетинів тримав би
  // з'єднання N бюджетів.
  describe("the time budget of a report of several crossings", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["performance", "setTimeout"] })
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    it("is one for the whole transaction: each statement has what is left, and none goes after the end", async () => {
      const { runtime, db } = await open(
        answering({ rows: [total()] }, (text) => {
          if (isNumbers(text)) vi.advanceTimersByTime(8_000)
        })
      )
      const { rows } = settings().parts[0]!
      const parts = [{ rows }, { rows }, { rows }]
      expect(
        await failureOf(
          runtime.report(session, {
            ...request(),
            settings: settings({ parts }),
          })
        )
      ).toEqual({ code: "command.timeout" })
      const sent = db.calls.flatMap((c) => {
        const { text, params } = c as { text?: string; params?: string[] }
        if (text === undefined) return []
        if (isNumbers(text)) return ["numbers"]
        return text.startsWith(
          "SELECT pg_catalog.set_config('statement_timeout'"
        )
          ? [params![0]]
          : []
      })
      // 15 с: перший оператор — під стелею налаштування, другому лишилось 7 с,
      // третій не йде.
      expect(sent).toEqual(["numbers", "7000", "numbers"])
      expect(db.calls.at(-1)).toMatchObject({ release: expect.anything() })
    })
  })

  describe("the journal", () => {
    const eventOf = async (override: Override) => {
      const log = fullSink()
      const { runtime } = await open(override, { diagnostics: log })
      log.mockClear()
      await runtime.report(session, request()).catch(() => undefined)
      expect(log).toHaveBeenCalledTimes(1)
      const records = log.mock.calls[0]![0]
      expect(records).toHaveLength(1)
      // Хост мовчки відкидає подію поза схемою.
      return diagnosticEventSchema.parse(records[0]!.event)
    }

    it("a formed report is one runtime.call with the number of rows, without values and names", async () => {
      const event = await eventOf(answering({ rows: [total()] }))
      expect(event).toMatchObject({
        name: "runtime.call",
        method: "report",
        outcome: "ok",
        transaction: "committed",
        counts: { rows: 1 },
      })
      const text = JSON.stringify(event)
      for (const secret of ["StockFlow", "opening", "3.00", ORG, "2026-03-01"])
        expect(text).not.toContain(secret)
    })

    it("a refused report carries the code alone", async () => {
      const event = await eventOf(answering({ use: [] }))
      expect(event).toMatchObject({
        method: "report",
        outcome: "refused",
        code: "command.forbidden",
        transaction: "committed",
      })
      expect(JSON.stringify(event)).not.toContain("StockFlow")
    })
  })
})
