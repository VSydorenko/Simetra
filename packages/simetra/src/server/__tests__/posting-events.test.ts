import {
  runtimeCatalogSchema,
  type ObjectModule,
  type PostingContext,
  type Operation,
  type RuntimeObject,
  type StandardAction,
} from "simetra/model"
import { describe, expect, it } from "vitest"
import { batchesOf, hookFailure } from "./diagnostics-support"
import { failureOf } from "./fake-database"
import { ID, OTHER, catalog, commandObject, sample } from "./fixtures"
import { OPEN, context, session, setup, type Override } from "./harness"

/**
 * Події `posting` і `undoPosting`, `ctx.balances`, `ctx.reject` з `shortage`
 * (`docs/architecture/posting.md` «Події й читання для контролю»). Рівень unit:
 * доводиться порядок і параметри операторів та вердикти T3, а не робота
 * `balance_check` у базі.
 */

const DOC = { kind: "Document" as const, name: "Doc" }
// Ідентифікатори з літерами a–f: нормалізація регістру uuid має що міняти.
const STOCK = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d"
const FOREIGN = "b2c3d4e5-f6a1-4b8c-9d0e-1f2a3b4c5d6e"
const ORG = "ABCDEF01-2345-4678-89AB-CDEF01234567"
const ITEM = "FEDCBA98-7654-4321-8FED-CBA987654321"

const target = (fn: string, ctx: StandardAction) => ({
  function: { schema: "public", name: `doc_${fn}` },
  context: ctx,
})
const operations: RuntimeObject["operations"] = {
  create: target("save", "create"),
  update: target("save", "update"),
  markDeletion: target("mark_deletion", "markDeletion"),
  post: {
    ...target("post", "post"),
    // Регістр рухів документа — лише `Stock`: `Foreign` у каталозі є, але
    // документ у нього не пише (місце нестачі `ctx.reject`, проведення «Події й
    // читання для контролю»).
    recorderForeignKeys: [
      {
        registerId: STOCK,
        table: { schema: "public", name: "stock" },
        name: "stock_recorder_fkey",
      },
    ],
    registers: [
      {
        register: STOCK,
        balanceCheck: { schema: "public", name: "doc_stock_balance_check" },
      },
    ],
  },
  unpost: { ...target("unpost", "unpost"), reopen: target("reopen", "unpost") },
}
const posted = {
  name: "posted",
  column: "posted",
  pgType: "boolean",
  castType: "boolean",
  type: "Boolean" as const,
  required: false,
  insert: false,
  update: false,
}
const base = commandObject({ name: "Doc", table: "doc", operations })
const doc: RuntimeObject = {
  ...base,
  kind: "Document",
  attributes: [...base.attributes, posted],
  tabularSections: sample.tabularSections,
}
const column = (
  name: string,
  physical: string,
  type: string,
  pgType: string
) => ({
  name,
  column: physical,
  type,
  pgType,
  castType: pgType.replace(/\(.*\)/, ""),
  required: false,
  insert: false,
  update: false,
})
const virtualColumns = [
  column("org", "org_id", "UUID", "uuid"),
  column("item", "item_id", "UUID", "uuid"),
  column("quantity", "qty", "Numeric", "numeric(18,4)"),
  column("orders", "orders", "BigInt", "bigint"),
  column("lines", "lines", "Integer", "integer"),
  column("active", "active", "Boolean", "boolean"),
  column("note", "note", "Text", "text"),
  column("at", "at", "DateTime", "timestamp with time zone"),
  {
    ...column("status", "status", "Ref", "text"),
    enumValues: [{ name: "Open", label: "open" }],
  },
]
const virtual = (name: string) => ({
  id: name === "Stock" ? STOCK : FOREIGN,
  kind: "AccumulationRegister" as const,
  name,
  kindLabel: name.toLowerCase(),
  fields: [
    {
      ...column("quantity", "qty", "Numeric", "numeric(18,4)"),
      role: "resource" as const,
    },
  ],
  movements: {
    table: { schema: "public", name: name.toLowerCase() },
    columns: virtualColumns,
    key: ["org_id"],
  },
  readHash: "0".repeat(64),
  signal: true,
  virtualTables: [
    {
      kind: "balance" as const,
      function: { schema: "public", name: `${name.toLowerCase()}_balance` },
      parameters: ["at" as const],
      columns: virtualColumns,
      key: ["org_id", "item_id"],
    },
  ],
})
const docCatalog = runtimeCatalogSchema.parse({
  ...catalog,
  objects: [...catalog.objects, doc],
  registers: [virtual("Stock"), virtual("Foreign")],
})

// Рядок так, як його дає проєкція джерела регістра: `jsonb_build_object`
// колонок із `numeric`/`bigint` текстом (ADR-0065); `timestamptz` — у форматі
// `jsonb` сесії.
const BALANCE_ROW = JSON.stringify({
  org_id: ORG,
  item_id: ITEM,
  qty: "1234567890123456.1200",
  orders: "9007199254740993",
  lines: 7,
  active: true,
  note: null,
  at: "2026-01-05T13:00:00+03:00",
  status: "open",
})
// Явний перелік колонок віртуальної таблиці (той самий будівник, що й
// серверне читання регістра), а не `to_jsonb(t)`: функція з однією колонкою
// для `to_jsonb` скалярна.
const BALANCE_SQL =
  "SELECT jsonb_build_object('org_id', t.\"org_id\", 'item_id', t.\"item_id\", " +
  "'qty', t.\"qty\"::text, 'orders', t.\"orders\"::text, 'lines', t.\"lines\", " +
  "'active', t.\"active\", 'note', t.\"note\", 'at', t.\"at\", " +
  "'status', t.\"status\")::text AS row " +
  'FROM "public"."doc_stock_balance_check"($1::uuid, $2::text, $3::timestamptz) t'

function world(balanceRow = BALANCE_ROW) {
  let version = 10
  let isPosted = false
  const override: Override = (text) => {
    if (text.includes("doc_stock_balance_check")) {
      return { rows: [{ row: balanceRow }] }
    }
    const fn = /"public"\."doc_(\w+)"/.exec(text)?.[1]
    if (fn === undefined) return undefined
    if (fn === "reopen" || fn === "unpost") isPosted = false
    if (fn === "post") isPosted = true
    if (fn !== "lock") version += 1
    return {
      rows: [
        {
          r: JSON.stringify({
            id: ID,
            version,
            posted: isPosted,
            code: "A",
            company_id: "33333333-3333-4333-8333-333333333333",
          }),
        },
      ],
    }
  }
  return override
}

const act = (action: "post" | "unpost", id = ID) =>
  ({ action, object: DOC, id, expectedVersion: 10 }) as Operation

const run = async (
  input: Operation | Operation[],
  modules: Record<string, ObjectModule<object>>,
  balanceRow = BALANCE_ROW
) => {
  const { db, runtime, log } = await setup(world(balanceRow), {
    catalog: docCatalog,
    objectModules: modules,
  })
  return { db, log, result: runtime.run(session, input) }
}
const sqls = (db: { calls: unknown[] }) =>
  (
    db.calls.slice(OPEN.length) as { text?: string; params: unknown[] }[]
  ).filter((c) => c.text !== undefined)
const balanceCalls = (db: { calls: unknown[] }) =>
  sqls(db).filter((c) => c.text!.includes("doc_stock_balance_check"))

describe("posting and undoPosting events", () => {
  it("raises posting after the post kernel with a posted row", async () => {
    const seen: unknown[] = []
    const { db, result } = await run(act("post"), {
      "Document.Doc": {
        posting: ({ ctx, row }) => {
          seen.push([ctx.action, ctx.id, (row as { posted?: boolean }).posted])
        },
        undoPosting: () => {
          seen.push("wrong event")
        },
      },
    })
    await result
    expect(seen).toEqual([["post", ID, true]])
    // Ядро — до події, і подія без читання нічого не додає в чергу.
    expect(sqls(db).filter((c) => c.text!.includes("doc_post"))).toHaveLength(1)
    expect(balanceCalls(db)).toEqual([])
  })

  it("raises undoPosting after the unpost kernel", async () => {
    const seen: unknown[] = []
    const { result } = await run(act("unpost"), {
      "Document.Doc": {
        posting: () => {
          seen.push("wrong event")
        },
        undoPosting: ({ ctx, row }) => {
          seen.push([ctx.action, (row as { posted?: boolean }).posted])
        },
      },
    })
    await result
    expect(seen).toEqual([["unpost", false]])
  })

  it("raises no event for the reopen phase of an update", async () => {
    const seen: string[] = []
    const posted = world()
    const { runtime } = await setup(
      (text, params) => {
        // Замок бачить проведений рядок: далі йде повторне відкриття.
        if (text.includes('"doc_lock"')) {
          return {
            rows: [
              {
                r: JSON.stringify({
                  id: ID,
                  version: 10,
                  posted: true,
                  code: "A",
                  company_id: "33333333-3333-4333-8333-333333333333",
                }),
              },
            ],
          }
        }
        return posted(text, params)
      },
      {
        catalog: docCatalog,
        objectModules: {
          "Document.Doc": {
            posting: () => {
              seen.push("posting")
            },
            undoPosting: () => {
              seen.push("undoPosting")
            },
          },
        },
      }
    )
    await runtime.run(session, [
      {
        action: "update",
        object: DOC,
        id: ID,
        values: { code: "B" },
        expectedVersion: 10,
      },
      { action: "post", object: DOC, id: ID },
    ] as Operation[])
    expect(seen).toEqual(["posting"])
  })
})

describe("ctx.balances", () => {
  const read = async (
    hook: (ctx: PostingContext) => unknown,
    op: Operation = act("post"),
    balanceRow = BALANCE_ROW
  ) => {
    const out: { rows?: unknown } = {}
    const { db, result } = await run(
      op,
      {
        "Document.Doc": {
          posting: async ({ ctx }) => {
            out.rows = await hook(ctx)
          },
          undoPosting: async ({ ctx }) => {
            out.rows = await hook(ctx)
          },
        },
      },
      balanceRow
    )
    await result
    return { db, rows: out.rows }
  }

  it("calls balance_check with the post context in one unit", async () => {
    const { db } = await read((ctx) => ctx.balances("Stock"))
    const all = sqls(db)
    const at = all.findIndex((c) => c.text === BALANCE_SQL)
    expect(all[at - 1]).toEqual(context("post", "doc", ID))
    expect(all[at]).toEqual({
      text: BALANCE_SQL,
      params: [ID, "document", null],
    })
  })

  it.each([
    ["omitted", undefined, [ID, "document", null]],
    ["document", { at: "document" as const }, [ID, "document", null]],
    ["current", { at: "current" as const }, [ID, "current", null]],
    [
      "date",
      { at: { date: "2026-01-05T10:00:00Z" } },
      [ID, "date", "2026-01-05T10:00:00Z"],
    ],
    [
      "date with an offset and a fraction",
      { at: { date: "2026-01-05T10:00:00.123+02:00" } },
      [ID, "date", "2026-01-05T10:00:00.123+02:00"],
    ],
    // `Date.UTC` читає роки 0–99 як 1900–1999 і відмовив би справжній день.
    [
      "date in a year below 100",
      { at: { date: "0099-03-01T00:00:00Z" } },
      [ID, "date", "0099-03-01T00:00:00Z"],
    ],
  ])("maps `at` %s to the parameters", async (_, options, params) => {
    const { db } = await read((ctx) => ctx.balances("Stock", options))
    expect(balanceCalls(db).map((c) => c.params)).toEqual([params])
  })

  it("accepts a MetadataRef and reads in unpost for undoPosting", async () => {
    const { db } = await read(
      (ctx) => ctx.balances({ kind: "AccumulationRegister", name: "Stock" }),
      act("unpost")
    )
    const all = sqls(db)
    const at = all.findIndex((c) => c.text === BALANCE_SQL)
    expect(all[at - 1]).toEqual(context("unpost", "doc", ID))
  })

  it("sets the context again after a ctx.run of the event", async () => {
    const { db } = await read(async (ctx) => {
      await ctx.run({
        action: "markDeletion",
        object: DOC,
        id: OTHER,
        // Зняття замка не бере: фаза `ctx.run` — одна пара операторів.
        mark: false,
        expectedVersion: 3,
      })
      return ctx.balances("Stock")
    })
    const all = sqls(db)
    const at = all.findIndex((c) => c.text === BALANCE_SQL)
    // Перед читанням — контекст цього документа, не фази `ctx.run`.
    expect(all[at - 1]).toEqual(context("post", "doc", ID))
    expect(JSON.parse(all[at - 3]!.params[0] as string)).toMatchObject({
      action: "markDeletion",
      root: OTHER,
    })
  })

  it("decodes rows by the catalog types without loss", async () => {
    const { rows } = await read((ctx) => ctx.balances("Stock"))
    expect(rows).toEqual([
      {
        org: ORG,
        item: ITEM,
        quantity: "1234567890123456.1200",
        orders: 9007199254740993n,
        lines: 7,
        active: true,
        note: null,
        at: "2026-01-05T10:00:00.000000Z",
        status: "Open",
      },
    ])
  })

  it.each([
    ["an unknown name", "Nowhere", undefined],
    ["a register outside the document references", "Foreign", undefined],
    ["a wrong shape", 42, undefined],
    ["a ref of another kind", { kind: "Catalog", name: "Stock" }, undefined],
    ["an unknown option", "Stock", { since: 1 }],
    ["a bad moment", "Stock", { at: "yesterday" }],
    ["a bad date", "Stock", { at: { date: "not a date" } }],
    // `Date.parse` приймає це, а база відмовила б `22008` (`command.internal`)
    ["an impossible calendar day", "Stock", { at: { date: "2024-02-31" } }],
    ["a bare number", "Stock", { at: { date: "1" } }],
    ["a month name", "Stock", { at: { date: "March 7" } }],
    // Дата без часу: межу дня визначає часовий пояс проєкту, якого T3 не бачить
    ["a calendar date without a time", "Stock", { at: { date: "2024-02-29" } }],
    [
      "a datetime without an offset",
      "Stock",
      { at: { date: "2026-01-05T10:00:00" } },
    ],
    ["an hour out of range", "Stock", { at: { date: "2026-01-05T24:00:00Z" } }],
    [
      "a leap day of a common year",
      "Stock",
      { at: { date: "2026-02-29T10:00:00Z" } },
    ],
  ])("refuses %s with command.invalid", async (_, register, options) => {
    const { db, result } = await run(act("post"), {
      "Document.Doc": {
        posting: async ({ ctx }) => {
          await (ctx.balances as (r: unknown, o?: unknown) => Promise<unknown>)(
            register,
            options
          )
        },
      },
    })
    expect(await failureOf(result)).toEqual({
      fate: "not_applied",
      code: "command.invalid",
    })
    expect(balanceCalls(db)).toEqual([])
  })

  it("is refused outside posting and undoPosting even when the hook catches it", async () => {
    const caught: unknown[] = []
    const { db, result } = await run(
      {
        action: "update",
        object: DOC,
        id: ID,
        values: { code: "B" },
        expectedVersion: 10,
      },
      {
        "Document.Doc": {
          beforeWrite: async ({ ctx, draft }) => {
            // @ts-expect-error `balances` є лише в контексті проведення
            await ctx.balances("Stock").catch((e: unknown) => caught.push(e))
            return draft
          },
        },
      }
    )
    expect(await failureOf(result)).toEqual({
      fate: "not_applied",
      code: "command.internal",
    })
    expect(caught).toHaveLength(1)
    expect(balanceCalls(db)).toEqual([])
  })

  it("fails the command also from onWrite when the hook swallows the refusal", async () => {
    const { result } = await run(
      {
        action: "update",
        object: DOC,
        id: ID,
        values: { code: "B" },
        expectedVersion: 10,
      },
      {
        "Document.Doc": {
          onWrite: async ({ ctx }) => {
            try {
              await (ctx as unknown as PostingContext).balances("Stock")
            } catch {
              // хук проковтнув відмову
            }
          },
        },
      }
    )
    expect(await failureOf(result)).toEqual({
      fate: "not_applied",
      code: "command.internal",
    })
  })

  it("refuses an unknown enumeration label with command.internal (strict decoding)", async () => {
    const { result } = await run(
      act("post"),
      {
        "Document.Doc": {
          posting: async ({ ctx }) => {
            await ctx.balances("Stock")
          },
        },
      },
      JSON.stringify({ ...JSON.parse(BALANCE_ROW), status: "zzz" })
    )
    expect(await failureOf(result)).toEqual({
      fate: "not_applied",
      code: "command.internal",
    })
  })

  it("decodes false and refuses a row outside the catalog with command.internal", async () => {
    const { rows } = await read(
      (ctx) => ctx.balances("Stock"),
      act("post"),
      JSON.stringify({ ...JSON.parse(BALANCE_ROW), active: false })
    )
    expect(rows).toMatchObject([{ active: false }])
    const { result } = await run(
      act("post"),
      {
        "Document.Doc": {
          posting: async ({ ctx }) => {
            await ctx.balances("Stock")
          },
        },
      },
      JSON.stringify({ ...JSON.parse(BALANCE_ROW), active: "t" })
    )
    expect(await failureOf(result)).toEqual({
      fate: "not_applied",
      code: "command.internal",
    })
  })
})

describe("ctx.reject with shortage", () => {
  const shortage = {
    register: { kind: "AccumulationRegister" as const, name: "Stock" },
    resource: "quantity",
    key: { org: ORG, item: ITEM },
  }

  it("reaches command.rejected in process and rolls the post back", async () => {
    const { db, result } = await run(act("post"), {
      "Document.Doc": {
        posting: ({ ctx }) => ctx.reject("not-enough-stock", { shortage }),
      },
    })
    expect(await failureOf(result)).toEqual({
      fate: "not_applied",
      code: "command.rejected",
      reason: "not-enough-stock",
      operation: "post",
      shortage,
      object: DOC,
      problems: [{ code: "not-enough-stock" }],
    })
    expect(sqls(db).at(-1)).toMatchObject({ text: "ROLLBACK" })
  })

  // Місце нестачі звіряється з каталогом у T3; хибне — аномалія
  // хука, як інше зловживання `ctx`, а не відмова застосунку.
  it.each<[string, object]>([
    [
      "a register of the catalog the document does not move",
      { register: { kind: "AccumulationRegister", name: "Foreign" } },
    ],
    [
      "a register outside the catalog",
      { register: { kind: "AccumulationRegister", name: "Missing" } },
    ],
    ["a register by name only", { register: "Stock" }],
    ["a key column as the resource", { resource: "item" }],
    ["an unknown resource", { resource: "weight" }],
    ["a key without one of its columns", { key: { org: ORG } }],
    // Та сама кількість, але чуже ім'я: `encodeColumns` мовчки відкидає
    // невідоме ім'я, і на дріт пішов би неповний ключ.
    ["a key with a wrong column name", { key: { org: ORG, zzz: ITEM } }],
    [
      "a key with a column beyond the key",
      { key: { org: ORG, item: ITEM, quantity: "1" } },
    ],
    [
      "a key value its column cannot carry",
      { key: { org: ORG, item: "not-a-uuid" } },
    ],
  ])("refuses %s as a hook anomaly", async (_, change) => {
    const { log, result } = await run(act("post"), {
      "Document.Doc": {
        posting: ({ ctx }) =>
          ctx.reject("not-enough-stock", {
            shortage: { ...shortage, ...change } as never,
          }),
      },
    })
    expect(await failureOf(result)).toEqual({
      fate: "not_applied",
      code: "command.internal",
    })
    expect(batchesOf(log)).toEqual([[hookFailure()]])
  })

  // Перевірене й віддане — одна копія: геттер хука, що міняє значення між
  // читаннями, інакше проніс би на дріт ключ, якого перевірка не бачила.
  it("checks and keeps one copy of the key", async () => {
    let reads = 0
    const key = {
      org: ORG,
      get item() {
        return reads++ === 0 ? ITEM : "not-a-uuid"
      },
    }
    const { result } = await run(act("post"), {
      "Document.Doc": {
        posting: ({ ctx }) =>
          ctx.reject("not-enough-stock", { shortage: { ...shortage, key } }),
      },
    })
    expect(await failureOf(result)).toEqual({
      fate: "not_applied",
      code: "command.rejected",
      reason: "not-enough-stock",
      operation: "post",
      shortage,
      object: DOC,
      problems: [{ code: "not-enough-stock" }],
    })
  })

  it("keeps the path form of reject", async () => {
    const { result } = await run(act("post"), {
      "Document.Doc": {
        posting: ({ ctx }) => ctx.reject("bad", { path: "code", shortage }),
      },
    })
    expect(await failureOf(result)).toEqual({
      fate: "not_applied",
      code: "command.rejected",
      reason: "bad",
      operation: "post",
      shortage,
      problems: [{ code: "bad", path: "code" }],
      object: DOC,
    })
  })
})
