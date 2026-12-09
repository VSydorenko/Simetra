import {
  runtimeCatalogSchema,
  type ObjectModule,
  type PostingContext,
  type Operation,
  type RuntimeObject,
} from "simetra/model"
import { describe, expect, it } from "vitest"
import { failureOf } from "./fake-database"
import { ID, OTHER, catalog, commandObject, sample } from "./fixtures"
import { OPEN, context, session, setup, type Override } from "./harness"

/**
 * Події `posting` і `undoPosting`, `ctx.balances`, `ctx.reject` з `shortage`
 * (спека документа §5.5). Рівень unit: доводиться порядок і параметри
 * операторів та вердикти T3, а не робота `balance_check` у базі.
 */

const DOC = { kind: "Document" as const, name: "Doc" }
// Ідентифікатори з літерами a–f: нормалізація регістру uuid має що міняти.
const STOCK = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d"
const FOREIGN = "b2c3d4e5-f6a1-4b8c-9d0e-1f2a3b4c5d6e"
const ORG = "ABCDEF01-2345-4678-89AB-CDEF01234567"
const ITEM = "FEDCBA98-7654-4321-8FED-CBA987654321"

const target = (fn: string, ctx: string) => ({
  function: { schema: "public", name: `doc_${fn}` },
  context: ctx,
})
const operations: RuntimeObject["operations"] = {
  create: target("save", "create"),
  update: { ...target("save", "update"), lock: target("lock", "update") },
  markDeletion: target("mark_deletion", "markDeletion"),
  post: {
    ...target("post", "post"),
    recorderForeignKeys: [],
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
const virtual = (name: string) => ({
  id: name === "Stock" ? STOCK : FOREIGN,
  name,
  virtualTables: [
    {
      kind: "balance" as const,
      function: { schema: "public", name: `${name.toLowerCase()}_balance` },
      columns: [
        { name: "org", column: "org_id", type: "uuid" },
        { name: "item", column: "item_id", type: "uuid" },
        { name: "quantity", column: "qty", type: "numeric(18,4)" },
        { name: "orders", column: "orders", type: "bigint" },
        { name: "lines", column: "lines", type: "integer" },
        { name: "active", column: "active", type: "boolean" },
        { name: "note", column: "note", type: "text" },
      ],
      key: ["org_id", "item_id"],
    },
  ],
})
const docCatalog = runtimeCatalogSchema.parse({
  ...catalog,
  objects: [...catalog.objects, doc],
  registers: [virtual("Stock"), virtual("Foreign")],
})

const BALANCE_ROW = {
  org: ORG,
  item: ITEM,
  quantity: "1234567890123456.1200",
  orders: "9007199254740993",
  lines: "7",
  active: "t",
  note: null,
}
const BALANCE_SQL =
  'SELECT c."org_id"::text AS "org", c."item_id"::text AS "item", ' +
  'c."qty"::text AS "quantity", c."orders"::text AS "orders", ' +
  'c."lines"::text AS "lines", c."active"::text AS "active", ' +
  'c."note"::text AS "note" ' +
  'FROM "public"."doc_stock_balance_check"($1::uuid, $2::text, $3::timestamptz) c'

function world() {
  let version = 10
  let isPosted = false
  const override: Override = (text) => {
    if (text.includes("doc_stock_balance_check")) {
      return { rows: [BALANCE_ROW] }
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
  modules: Record<string, ObjectModule<object>>
) => {
  const { db, runtime, log } = await setup(world(), {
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
    op: Operation = act("post")
  ) => {
    const out: { rows?: unknown } = {}
    const { db, result } = await run(op, {
      "Document.Doc": {
        posting: async ({ ctx }) => {
          out.rows = await hook(ctx)
        },
        undoPosting: async ({ ctx }) => {
          out.rows = await hook(ctx)
        },
      },
    })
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
        mark: true,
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
        org: ORG.toLowerCase(),
        item: ITEM.toLowerCase(),
        quantity: "1234567890123456.1200",
        orders: "9007199254740993",
        lines: 7,
        active: true,
        note: null,
      },
    ])
  })

  it.each([
    ["an unknown name", "Nowhere", undefined],
    ["a register outside the document references", "Foreign", undefined],
    ["a wrong shape", 42, undefined],
    ["an unknown option", "Stock", { since: 1 }],
    ["a bad moment", "Stock", { at: "yesterday" }],
    ["a bad date", "Stock", { at: { date: "not a date" } }],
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
      code: "command.invalid",
    })
    expect(balanceCalls(db)).toEqual([])
  })

  it("is refused outside posting and undoPosting", async () => {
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
          beforeWrite: ({ ctx, draft }) => {
            // @ts-expect-error `balances` є лише в контексті проведення
            void ctx.balances("Stock")
            return draft
          },
        },
      }
    )
    expect(await failureOf(result)).toEqual({ code: "command.internal" })
    expect(balanceCalls(db)).toEqual([])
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
      code: "command.rejected",
      reason: "not-enough-stock",
      shortage,
    })
    expect(sqls(db).at(-1)).toMatchObject({ text: "ROLLBACK" })
  })

  it("keeps the path form of reject", async () => {
    const { result } = await run(act("post"), {
      "Document.Doc": {
        posting: ({ ctx }) => ctx.reject("bad", { path: "code", shortage }),
      },
    })
    expect(await failureOf(result)).toEqual({
      code: "command.rejected",
      reason: "bad",
      shortage,
      path: "code",
      pathKind: "attribute",
      object: DOC,
    })
  })
})
