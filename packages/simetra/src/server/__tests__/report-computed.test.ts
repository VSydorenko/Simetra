import { beforeAll, describe, expect, it, vi } from "vitest"
import { buildRuntimeCatalog, compile } from "simetra/compiler"
import {
  CommandFailure,
  LIMIT_REASONS,
  type ReportFieldFunction,
  type ReportSettings,
  type RuntimeCatalog,
} from "simetra/model"
import {
  COMPUTED_FIELD,
  reportComputedFiles,
} from "../../compiler/__tests__/fixtures/report-computed"
import { uuid } from "../../compiler/__tests__/helpers"
import { prepareReport } from "../report"
import { createCommandRuntime, type CommandRuntimeOptions } from "../runtime"
import { commandFailureToWire } from "../wire-failure"
import { recordingSink } from "./diagnostics-support"
import { failureOf, fakeDatabase, type Answer } from "./fake-database"
import { USER, answer, session } from "./harness"

// Поле звіту, яке рахує код (#1718): модуль на старті хоста, суд запиту до бази,
// виклик коду й суд його відповіді. Числа, права й роль доводить DB-тест designer
// `report-computed`.

const NAME = "Report.StockFlow"
let catalog: RuntimeCatalog
beforeAll(async () => {
  const { model } = await compile(reportComputedFiles())
  catalog = buildRuntimeCatalog(model!)
  // Модулі об'єктів фікстури тут не судять.
  for (const object of catalog.objects) delete object.hasModule
})
const report = (of = catalog) => of.reports![0]!

describe("the module of a report at the start of a host", () => {
  const segment = () => new Map()
  // Чужа помилка бази: до неї доходить лише старт, якого мапа не спинила.
  const start = (objectModules: CommandRuntimeOptions["objectModules"]) => {
    const db = fakeDatabase({
      query: () => ({}),
      connect: () => ({ error: new Error("the database is reached") }),
    })
    const runtime = createCommandRuntime({
      ...{ database: db.database, catalog },
      ...(objectModules === undefined ? {} : { objectModules }),
    })
    return { db, runtime }
  }

  it.each<[string, unknown, RegExp]>([
    ["no modules", undefined, /StockFlow.*segment.*\.module-missing\]/],
    ["no module of the report", {}, /StockFlow.*segment.*\.module-missing\]/],
    [
      "no default export",
      { [NAME]: undefined },
      /defineReportModule.*\.no-default\]/,
    ],
    [
      "a hook of an object",
      { [NAME]: { fields: { segment }, onWrite: segment } },
      /StockFlow\.onWrite.*\.unknown-hook\]/,
    ],
    [
      "a value instead of a function",
      { [NAME]: { fields: { segment: 1 } } },
      /StockFlow\.fields\.segment.*\.unknown-hook\]/,
    ],
    [
      "a field without a function",
      { [NAME]: { fields: {} } },
      /"segment".*\.report-field-missing\]/,
    ],
    [
      "a module without fields",
      { [NAME]: {} },
      /"segment".*\.report-field-missing\]/,
    ],
    [
      "a function without a field",
      { [NAME]: { fields: { segment, rank: segment } } },
      /"rank".*\.report-field-undeclared\]/,
    ],
    [
      "a function of a field the register gives",
      { [NAME]: { fields: { segment, item: segment } } },
      /"item".*\.report-field-undeclared\]/,
    ],
    [
      "a report the catalog does not have",
      { [NAME]: { fields: { segment } }, "Report.Other": { fields: {} } },
      /Report\.Other.*\.unknown-object\]/,
    ],
  ])("refuses before the database: %s", async (_, modules, message) => {
    const { db, runtime } = start(modules as never)
    await expect(runtime).rejects.toThrow(message)
    expect(db.calls).toEqual([])
  })

  it.each<[string, CommandRuntimeOptions["objectModules"]]>([
    ["every field has its function", { [NAME]: { fields: { segment } } }],
    ["a host without application code", "none"],
  ])("goes on to the database: %s", async (_, modules) => {
    const { db, runtime } = start(modules)
    await expect(runtime).rejects.toThrow()
    expect(db.calls).toEqual([{ connect: true }])
  })
})

describe("the settings that name a field computed by code", () => {
  const prepared = (change: Partial<ReportSettings> = {}, of = catalog) =>
    prepareReport(of, "user", {
      report: report().id,
      settings: {
        variant: report().variants[0]!.id,
        period: { from: null, to: null },
        parts: [{ rows: [{ field: fieldNamed("item") }] }],
        measures: [report().measures.find((m) => m.name === "opening")!.id],
        ...change,
      },
    })
  const fieldNamed = (name: string) =>
    report().fields.find((f) => f.name === name)!.id
  const refusal = (path: string, reason?: string) => ({
    error: {
      code: "command.invalid",
      ...(reason === undefined ? {} : { reason }),
      ...{ path: `settings.${path}`, pathKind: "structural" },
      object: { kind: "Report", name: "StockFlow" },
    },
  })
  /** Ще поля з коду поруч із `segment`. */
  const withFields = (count: number) => {
    const of = structuredClone(catalog)
    const own = report(of).fields.find(({ id }) => id === COMPUTED_FIELD)!
    const ids = Array.from({ length: count }, (_, i) => uuid(792_100 + i))
    report(of).fields.push(
      ...ids.map((id, i) => ({ ...own, id, name: `code${i}` }))
    )
    return { of, ids }
  }

  it.each<[string, Partial<ReportSettings>, string]>([
    [
      "a group",
      { parts: [{ rows: [], cols: [{ field: COMPUTED_FIELD }] }] },
      "parts.0.cols.0.field",
    ],
    [
      "a filter",
      {
        filters: [
          {
            where: { not: { attribute: COMPUTED_FIELD, op: "isNull" } },
          },
        ],
      },
      "filters.0.where.not.attribute",
    ],
    [
      "the order of a part",
      {
        parts: [
          {
            rows: [],
            order: [{ by: COMPUTED_FIELD, direction: "asc" }],
          },
        ],
      },
      "parts.0.order.0.by",
    ],
  ])(
    "name the field once, with the place and the parts: %s",
    (_, change, at) => {
      expect(prepared(change)).toMatchObject({
        computed: [
          {
            id: COMPUTED_FIELD,
            name: "segment",
            path: `settings.${at}`,
            parts: [0],
          },
        ],
        through: [{ attribute: { name: COMPUTED_FIELD }, computed: {} }],
      })
    }
  )

  // Мутація: місця — без відборів полів, і числа пішли б без значень.
  it.each(["rows", "cols"] as const)(
    "a filter of a field of %s names it, and no filter of the part does",
    (side) => {
      const own = {
        field: fieldNamed("item"),
        filters: [
          { where: { attribute: COMPUTED_FIELD, op: "isNull" as const } },
        ],
      }
      const of = prepared({
        parts: [{ rows: [] }, { rows: [], ...{ [side]: [own] } }],
      })
      expect(of).toMatchObject({
        computed: [
          {
            id: COMPUTED_FIELD,
            path: `settings.parts.1.${side}.0.filters.0.where.attribute`,
            parts: [1],
          },
        ],
        through: [{ attribute: { name: COMPUTED_FIELD }, computed: {} }],
      })
      expect(of).not.toHaveProperty("parts.1.where")
    }
  )

  it("the order of a field names it as the order of a part does", () => {
    const own = {
      field: fieldNamed("item"),
      order: [{ by: COMPUTED_FIELD, direction: "asc" as const }],
    }
    expect(prepared({ parts: [{ rows: [] }, { rows: [own] }] })).toMatchObject({
      computed: [{ path: "settings.parts.1.rows.0.order.0.by", parts: [1] }],
    })
  })

  // Мутація: спільний порядок діє і в частині зі своїм.
  it("the shared order acts only in the parts without their own", () => {
    const order = [{ by: COMPUTED_FIELD, direction: "asc" as const }]
    const own = { rows: [], order: [] }
    expect(prepared({ order, parts: [own, { rows: [] }] })).toMatchObject({
      computed: [{ parts: [1], path: "settings.order.0.by" }],
    })
    expect(prepared({ order, parts: [own] })).toMatchObject({ computed: [] })
  })

  it("a request that names none resolves as before", () => {
    const resolved = prepared()
    expect(resolved).not.toHaveProperty("error")
    expect(resolved).toMatchObject({ through: [], computed: [] })
  })

  it("no path goes on after the field", () => {
    expect(
      prepared({
        parts: [{ rows: [{ field: `${COMPUTED_FIELD}/${uuid(1)}` }] }],
      })
    ).toEqual(refusal("parts.0.rows.0.field", LIMIT_REASONS.reportPath))
  })

  it("a filter is judged by the declared type", () => {
    expect(
      prepared({
        filters: [{ where: { attribute: COMPUTED_FIELD, op: "eq", value: 1 } }],
      })
    ).toEqual(refusal("filters.0.where.value"))
  })

  // Мутації: межа 5 замість 4; повтор рахується ще раз; частини нарізно.
  it("a fifth different field is refused at its place, before anything else about it", () => {
    const { of, ids } = withFields(5)
    const settings = (fifth: string): Partial<ReportSettings> => ({
      parts: [
        { rows: [{ field: ids[0]! }, { field: ids[1]! }] },
        { rows: [{ field: ids[0]! }], cols: [{ field: ids[2]! }] },
        {
          rows: [],
          order: [{ by: fifth, direction: "asc" }],
        },
      ],
      filters: [{ where: { attribute: ids[3]!, op: "isNull" } }],
    })
    expect(prepared(settings(ids[4]!), of)).toEqual(
      refusal("parts.2.order.0.by", LIMIT_REASONS.reportComputedFields)
    )
    // Поле, що стоїть лише у відборі поля, теж лічиться.
    for (const side of ["rows", "cols"] as const)
      expect(
        prepared(
          {
            ...settings(ids[0]!),
            parts: [
              ...settings(ids[0]!).parts!,
              {
                rows: [],
                [side]: [
                  {
                    field: ids[0]!,
                    filters: [
                      { where: { not: { attribute: ids[4]!, op: "isNull" } } },
                    ],
                  },
                ],
              },
            ],
          },
          of
        )
      ).toEqual(
        refusal(
          `parts.3.${side}.0.filters.0.where.not.attribute`,
          LIMIT_REASONS.reportComputedFields
        )
      )
    expect(prepared(settings(ids[0]!), of)).toMatchObject({
      computed: ids.slice(0, 4).map((id) => ({ id })),
    })
  })
})

describe("the call of the code", () => {
  const ORG = uuid(1)
  const [A, B] = [uuid(792_201), uuid(792_202)]
  const PLACE = "settings.parts.0.rows.0.field"
  const NOW = "2026-03-02T00:00:00.000000Z"

  /** Звіт за полем `segment`; база дає перелік `ids` і жодного числа. */
  const formed = async (
    code: ReportFieldFunction | "none",
    {
      ids = [A, B],
      settings = {},
      of = catalog,
      query = () => undefined,
    }: {
      ids?: string[]
      settings?: Partial<ReportSettings>
      of?: RuntimeCatalog
      query?: (text: string) => Answer | undefined
    } = {}
  ) => {
    const db = fakeDatabase({
      query: (text, params) => {
        const own = query(text)
        if (own !== undefined) return own
        if (text.includes("'use'"))
          return {
            rows: [
              { now: NOW, rights: JSON.stringify({ use: [ORG], read: [ORG] }) },
            ],
          }
        if (text.includes('AS "from"'))
          return { rows: [{ from: null, to: null }] }
        if (text.startsWith("SELECT DISTINCT t.id"))
          return { rows: ids.map((id) => ({ id })) }
        if (text.includes("count(*)")) return { rows: [] }
        if (text.includes("AS now")) return { rows: [{ now: NOW }] }
        return answer(text, of, params)
      },
    })
    const log = recordingSink()
    const fields = Object.fromEntries(
      report(of).fields.flatMap((field) =>
        "computed" in field ? [[field.name, code as ReportFieldFunction]] : []
      )
    )
    const runtime = await createCommandRuntime({
      ...{ database: db.database, catalog: of, diagnostics: log },
      objectModules: code === "none" ? "none" : { [NAME]: { fields } },
    })
    const before = db.calls.length
    const result = runtime.report(session, {
      report: report().id,
      settings: {
        variant: report().variants[0]!.id,
        period: { from: null, to: null },
        parts: [{ rows: [{ field: COMPUTED_FIELD }] }],
        measures: [report().measures.find((m) => m.name === "opening")!.id],
        ...settings,
      },
    })
    const calls = () =>
      db.calls.slice(before).flatMap((call) => ("text" in call ? [call] : []))
    return { result, calls, log }
  }
  const refused = async (...args: Parameters<typeof formed>) => {
    const { result, calls, log } = await formed(...args)
    return { error: await failureOf(result), calls: calls(), log }
  }
  const FAILED = {
    ...{ code: "command.internal", reason: "report-computed-failed" },
    ...{ path: PLACE, pathKind: "structural" },
    object: { kind: "Report", name: "StockFlow" },
  }
  it("the failure reaches the client with its reason and place, by the id of the report", () => {
    expect(
      commandFailureToWire(catalog, new CommandFailure(FAILED as never))
    ).toEqual({ ...FAILED, object: report().id })
  })

  const valued = (value: unknown): ReportFieldFunction => {
    return ({ ids }) => new Map(ids.map((id) => [id, value]))
  }

  it("a host without application code refuses before the database", async () => {
    const { error, calls } = await refused("none")
    expect(error).toEqual({
      ...FAILED,
      ...{ code: "command.invalid", reason: "report-computed-host" },
    })
    expect(calls).toEqual([])
  })

  it("the numbers take every asked object, without a value too, behind the fence and the judge", async () => {
    const { result, calls } = await formed(
      ({ ids }) => new Map([[ids[0]!, 'NULL,"\\']]),
      {
        settings: {
          parts: [{ rows: [] }],
          filters: [
            { where: { attribute: COMPUTED_FIELD, op: "eq", value: "x" } },
          ],
        },
      }
    )
    await result
    const { text, params } = calls().find((one) =>
      one.text.includes("count(*)")
    )!
    expect(params).toContain(`{"${A}","${B}"}`)
    expect(params).toContain('{"NULL,\\"\\\\",NULL}')
    // Суд — перед відбором за полем, відбір стоїть у гілці `ELSE`.
    expect(text).toMatch(
      /OFFSET 0\) t LEFT JOIN unnest\(\$\d+::uuid\[\], \$\d+::text\[\]\).* WHERE CASE WHEN t\.g0_lost THEN .*report-computed-lost.* ELSE \(CASE WHEN NOT t\."h0" THEN t\."g0" = /
    )
  })

  it("every field gets its own copy of the list, the person and the clock of the report", async () => {
    const { of, ids: more } = ((): { of: RuntimeCatalog; ids: string[] } => {
      const copy = structuredClone(catalog)
      const own = report(copy).fields.find(({ id }) => id === COMPUTED_FIELD)!
      const id = uuid(792_300)
      report(copy).fields.push({ ...own, id, name: "second" })
      return { of: copy, ids: [COMPUTED_FIELD, id] }
    })()
    const seen: unknown[] = []
    const { result } = await formed(
      ({ ctx, ids }) => {
        seen.push([[...ids], ctx.user, ctx.at(), Object.keys(ctx).sort()])
        ;(ids as string[]).pop()
        return new Map()
      },
      { of, settings: { parts: [{ rows: more.map((field) => ({ field })) }] } }
    )
    await result
    const one = [[A, B], USER, NOW, ["at", "diagnose", "read", "user"]]
    expect(seen).toEqual([one, one])
  })

  it.each<[string, ReportFieldFunction, RegExp]>([
    ["an exception", () => Promise.reject(new Error("boom")), /failed: boom\./],
    ["an object instead of a Map", () => ({}) as never, /returned no Map/],
    [
      "a Proxy of a Map",
      () => new Proxy(new Map(), {}),
      /incompatible receiver/,
    ],
    [
      "an id nobody asked about",
      () => new Map([[uuid(1), "x"]]),
      /a key outside ids/,
    ],
    ["a value of another type", valued(1), /not of the declared type String/],
    ["a text longer than declared", valued("x".repeat(21)), /declared type/],
    ["a character the base cannot store", valued("\0"), /declared type/],
    [
      "a refusal of its own",
      () => {
        throw new CommandFailure({ code: "command.forbidden" })
      },
      /command\.forbidden/,
    ],
    [
      "a wrong query",
      ({ ctx }) =>
        ctx.read({ object: { kind: "Catalog", name: "No" } } as never) as never,
      /command\.invalid at limit/,
    ],
  ])(
    "%s is a failure of the field, its cause is in the journal",
    async (_, code, cause) => {
      const { error, log, calls } = await refused(code)
      expect(error).toEqual(FAILED)
      expect(calls.at(-1)!.text).toBe("ROLLBACK")
      const [record] = log.mock.calls
        .flatMap(([records]) => records)
        .filter(({ event }) => event.name === "runtime.hook-error")
      expect(record!.event).toMatchObject({ object: report().id })
      const { message } = record!.cause as { message: string }
      expect(message).toMatch(
        /^report-computed-failed: .*"segment" of Report\.StockFlow failed: /
      )
      expect(message).toMatch(cause)
    }
  )

  it.each<[string, { code: string; message: string }, object]>([
    [
      "a missing right",
      { code: "42501", message: "permission denied" },
      { code: "command.forbidden", reason: "rls" },
    ],
    [
      "the end of the time",
      { code: "57014", message: "canceling statement" },
      { code: "command.timeout" },
    ],
  ])("%s in ctx.read stays as it is", async (_, error, mapped) => {
    const { name, kind } = catalog.objects.find((o) => o.name === "Item")!
    const { error: given } = await refused(
      async ({ ctx }) => {
        await ctx.read({ object: { kind, name }, limit: 1 } as never)
        return new Map()
      },
      {
        query: (text) =>
          text.startsWith("SELECT") &&
          text.includes("item") &&
          !text.includes("DISTINCT") &&
          !text.includes("count(*)")
            ? { error }
            : undefined,
      }
    )
    expect(given).toMatchObject(mapped)
    expect(given).not.toHaveProperty("path")
  })

  it("an empty list calls no code", async () => {
    const code = vi.fn(() => new Map())
    await (
      await formed(code, { ids: [] })
    ).result
    expect(code).not.toHaveBeenCalled()
  })

  it("5000 objects are asked about, one more is refused", async () => {
    const list = (count: number) =>
      Array.from({ length: count }, (_, i) => uuid(800_000 + i))
    const code = vi.fn(() => new Map())
    await (
      await formed(code, { ids: list(5_000) })
    ).result
    expect(code).toHaveBeenCalledTimes(1)
    expect((await refused(code, { ids: list(5_001) })).error).toEqual({
      ...FAILED,
      ...{ code: "command.invalid", reason: "report-computed-objects" },
    })
    expect(code).toHaveBeenCalledTimes(1)
  })
})
