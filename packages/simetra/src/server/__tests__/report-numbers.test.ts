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
  diagnosticEventSchema,
  type ReportResult,
  type ReportSettings,
  type RuntimeCatalog,
} from "simetra/model"
import { kitchenSink } from "../../compiler/__tests__/fixtures/kitchen-sink"
import { uuid } from "../../compiler/__tests__/helpers"
import type { ReadStatement } from "../read"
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
  parts: [{ rows: [{ groups: [{ field: field("item") }] }] }],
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

describe("reportNumbers", () => {
  const numbers = async (
    rows: Record<string, unknown>[],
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
      (statement) => {
        if (statement.text.includes("count(*)")) {
          sent.push(statement)
          return Promise.resolve(rows)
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
    const call = `"public"."stock_balance_and_turnovers"(p_from => $1::timestamptz, p_to => $2::timestamptz)`
    expect(sent).toHaveLength(1)
    const { text, params } = sent[0]!
    const cut = text.indexOf(" FROM (")
    const [outer, inner] = [text.slice(0, cut), text.slice(cut)]
    expect(outer).toBe(
      `SELECT g.key, g.n, g.level, jsonb_build_object(` +
        `'${opening}', (pg_catalog.round(g.s0::numeric, 3))::text, ` +
        `'${closing}', (pg_catalog.round(g.s1::numeric, 3))::text, ` +
        // (closing - opening) / -opening * 100, масштаб 2 і запас частки 20.
        `'${growth}', (pg_catalog.round((((g.s1::numeric - g.s0::numeric) * $5::numeric) + pg_catalog.round(0::pg_catalog.numeric, 22)) / NULLIF((- g.s0::numeric), 0::pg_catalog.numeric), 2))::text` +
        `)::text AS sum`
    )
    expect(inner).toContain(
      `count(*) AS n, coalesce(pg_catalog.sum(t."qty_opening"), 0) AS s0, coalesce(pg_catalog.sum(t."qty_closing"), 0) AS s1, GROUPING(t."item_id")::text AS level FROM `
    )
    expect(inner).toContain(call)
    expect(inner).toMatch(
      / WHERE t\."org_id" = ANY \(\$3::uuid\[\]\) GROUP BY GROUPING SETS \(\(t\."item_id"\), \(\)\) LIMIT \$4\) g$/
    )
    expect(params).toEqual([MOMENTS.from, null, `{${ORG}}`, "10001", "100"])
  })

  it("a report without groups sums its measures on one level", async () => {
    const { sent } = await numbers([], {
      parts: [{ rows: [{ groups: [] }] }],
      measures: [measure("opening")],
    })
    expect(sent[0]!.text.match(/sum\(t\.[^)]*\)/g)).toEqual([
      'sum(t."qty_opening")',
    ])
    expect(sent[0]!.text).not.toContain("level")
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
      { parts: [{ rows: [{ groups: [] }] }], filters: [{ where }] as never }
    )
    const none = { missing: "notApplicable" }
    expect((result as ReportResult).parts[0]!.rows[0]!.cells).toEqual([
      { value: "1" },
      ...(held ? [{ value: "2" }, { value: "3" }] : [none, none]),
    ])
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
    const key = (value: object) => [{ field: field("item"), value }]
    const ref = { kind: "Catalog", name: "Item" }
    const full = [{ value: "1.50" }, { value: "0" }, { missing: "undefined" }]
    expect(part!.rows).toEqual([
      {
        block: 0,
        level: 0,
        key: [],
        // `closing` має `onlyBy` поля item; `growth` успадковує.
        cells: [
          { value: "1.50" },
          { missing: "notApplicable" },
          { missing: "notApplicable" },
        ],
      },
      {
        block: 0,
        level: 1,
        key: key({ type: "ref", ref, id: ITEM, presentation: null }),
        cells: full,
      },
      { block: 0, level: 1, key: key({ type: "empty" }), cells: full },
    ])
    await expect(
      numbers([row("0", { item_id: ITEM }, { ...values, growth: "NaN" })])
    ).rejects.toThrow()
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
              rows: [
                {
                  groups: [{ field: fields.find((f) => f.name === name)!.id }],
                },
              ],
            },
          ],
          measures: [measure("opening")],
        },
        of
      )
      return (result as ReportResult).parts[0]!.rows[1]!.key[0]!.value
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
