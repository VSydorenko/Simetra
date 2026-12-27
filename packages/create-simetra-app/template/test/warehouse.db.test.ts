import { randomUUID } from "node:crypto"
import {
  createTestRuntime,
  createTestUser,
  type RunDatabase,
  type TestRuntime,
  type TestUserRuntime,
} from "@simetrajs/designer/testing"
import { betterAuth } from "better-auth"
import { runtimeCatalogSchema } from "simetra/model"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import catalogJson from "../generated/runtime-catalog.json" with { type: "json" }
import { authSchemaOptions } from "../scripts/auth-options.mjs"
import { runSimetra } from "../scripts/run-process.mjs"
import config from "../simetra.config"
import { objectModules } from "../src/server/object-modules"
import { asAdmin, openRunDatabase } from "./run-database"

// DB-рівень: залишок рахує тригер підсумків, а відмова модуля має відкотити
// рухи тієї самої транзакції. Мапа — та сама, що в рантаймі застосунку, права —
// лише роль складу
const RECEIPT = { kind: "Document", name: "GoodsReceipt" } as const
const ISSUE = { kind: "Document", name: "GoodsIssue" } as const

// Тип — зі схеми, а не з файлу: без демо каталог звітів не має, а тест лишається
const runtimeCatalog = runtimeCatalogSchema.parse(catalogJson)

let db: RunDatabase | undefined
let testRuntime: TestRuntime | undefined
let keeper: TestUserRuntime
let keeperId: string

const query = (sql: string, params: unknown[]) =>
  asAdmin(db!.name, async (client) => (await client.query(sql, params)).rows)

async function product(): Promise<string> {
  const id = randomUUID()
  await keeper.run({
    action: "create",
    object: { kind: "Catalog", name: "Product" },
    id,
    values: { description: "Bolt" },
  })
  return id
}

/** Проведена накладна з одним рядком; повертає її ключ. */
async function posted(
  object: typeof RECEIPT | typeof ISSUE,
  item: string,
  quantity: string,
  id = randomUUID(),
  values: Record<string, unknown> = {}
): Promise<string> {
  await keeper.run([
    {
      action: "create",
      object,
      id,
      values: { date: "2026-12-25T09:00:00Z", ...values },
      tabularSections: {
        lines: [{ ref: randomUUID(), product: item, quantity }],
      },
    },
    { action: "post", object, id },
  ])
  return id
}

const movementsOf = (item: string) =>
  query(
    "SELECT movement_type, quantity::float8 AS quantity FROM app.stock WHERE product_id = $1 ORDER BY 1",
    [item]
  )

/** Відмова модуля з товаром і ресурсом, яких не вистачило. */
const shortageOf = (item: string) => ({
  error: {
    code: "command.rejected",
    reason: "stock-shortage",
    shortage: {
      register: { kind: "AccumulationRegister", name: "Stock" },
      resource: "quantity",
      key: { product: item },
    },
  },
})

beforeAll(async () => {
  db = await openRunDatabase()
  const { id: user } = await createTestUser(db, {
    auth: (pool) =>
      betterAuth(
        authSchemaOptions(pool, {
          origin: "http://localhost:3000",
          secret: "simetra-warehouse-test-better-auth-secret",
        })
      ),
    email: "keeper@example.test",
  })
  await runSimetra(
    [
      "rights-maintenance",
      JSON.stringify({
        action: "firstGlobalAssignment",
        user,
        role: "WarehouseKeeper",
      }),
      config.metadataDir,
      "--yes",
    ],
    db.urls.owner
  )
  testRuntime = await createTestRuntime({
    db,
    catalog: runtimeCatalog,
    objectModules,
  })
  keeper = testRuntime.as({ id: user })
  keeperId = user
}, 240_000)

afterAll(async () => {
  await testRuntime?.close()
  await db?.drop()
}, 60_000)

describe("warehouse sample", () => {
  it("refuses an issue over the balance with its product and leaves no movements of it", async () => {
    const item = await product()
    await posted(RECEIPT, item, "3")
    const id = randomUUID()
    await expect(posted(ISSUE, item, "5", id)).rejects.toMatchObject(
      shortageOf(item)
    )
    expect(await movementsOf(item)).toEqual([
      { movement_type: "Receipt", quantity: 3 },
    ])
    await posted(ISSUE, item, "3")
    expect(await movementsOf(item)).toEqual([
      { movement_type: "Expense", quantity: 3 },
      { movement_type: "Receipt", quantity: 3 },
    ])
  }, 60_000)

  it("refuses to save a posted receipt below what is already issued", async () => {
    const item = await product()
    const receipt = await posted(RECEIPT, item, "3")
    await posted(ISSUE, item, "2")
    const [line] = await query(
      "SELECT l.id, d.version::int FROM app.goods_receipt_lines l JOIN app.goods_receipt d ON d.id = l.parent_id WHERE d.id = $1",
      [receipt]
    )
    await expect(
      keeper.run({
        action: "update",
        object: RECEIPT,
        id: receipt,
        expectedVersion: line.version,
        tabularSections: {
          lines: [{ ref: line.id, product: item, quantity: "1" }],
        },
      })
    ).rejects.toMatchObject(shortageOf(item))
    expect(await movementsOf(item)).toEqual([
      { movement_type: "Expense", quantity: 2 },
      { movement_type: "Receipt", quantity: 3 },
    ])
  }, 60_000)

  it("refuses to undo a receipt whose goods are already issued", async () => {
    const item = await product()
    const receipt = await posted(RECEIPT, item, "3")
    await posted(ISSUE, item, "2")
    const [saved] = await query(
      "SELECT version::int FROM app.goods_receipt WHERE id = $1",
      [receipt]
    )
    await expect(
      keeper.run({
        action: "unpost",
        object: RECEIPT,
        id: receipt,
        expectedVersion: saved.version,
      })
    ).rejects.toMatchObject(shortageOf(item))
    expect(await movementsOf(item)).toHaveLength(2)
  }, 60_000)

  // Права тут теж під перевіркою: звіт формує роль складу, а не адміністратор
  it("counts an issue without a client as a row of its own in the sales report, until it is undone", async () => {
    const item = await product()
    const client = randomUUID()
    await query(
      "INSERT INTO app.client (id, code, description, owner_id) VALUES ($1, $2, 'Buyer', $3)",
      [client, client.slice(0, 8), keeperId]
    )
    await posted(RECEIPT, item, "5")
    await posted(ISSUE, item, "3", undefined, { client })
    const without = await posted(ISSUE, item, "2")

    const report = runtimeCatalog.reports!.find(({ name }) => name === "Sales")!
    const { id: variant, parts, measures } = report.variants[0]!
    const productField = report.fields.find(({ name }) => name === "product")!
    const sales = async () => {
      const result = await testRuntime!.runtime.report(
        { sub: keeperId, is_anonymous: false },
        {
          report: report.id,
          settings: {
            variant,
            parts,
            measures,
            period: { from: "2026-12-25", to: "2026-12-25" },
            // База спільна для тестів файла: лише власний товар
            filters: [
              { where: { attribute: productField.id, op: "eq", value: item } },
            ],
          },
        }
      )
      return result.parts[0]!.rows.filter(({ level }) => level < 2)
        .map(({ key, cells }) => {
          const value = key[0]?.value
          const group =
            value === undefined
              ? "total"
              : // Недоступний клієнт теж несе `id`: назву роль має бачити
                "id" in value
                ? `${value.type} ${value.id}`
                : value.type
          return [group, cells[0]]
        })
        .sort()
    }
    expect(await sales()).toEqual(
      [
        ["total", { value: "5.000" }],
        [`ref ${client}`, { value: "3.000" }],
        ["empty", { value: "2.000" }],
      ].sort()
    )

    const [saved] = await query(
      "SELECT version::int FROM app.goods_issue WHERE id = $1",
      [without]
    )
    await keeper.run({
      action: "unpost",
      object: ISSUE,
      id: without,
      expectedVersion: saved.version,
    })
    expect(await sales()).toEqual(
      [
        ["total", { value: "3.000" }],
        [`ref ${client}`, { value: "3.000" }],
      ].sort()
    )
  }, 60_000)
})
