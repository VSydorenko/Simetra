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
import { objectModules } from "../generated/object-modules.server"
import { asAdmin, openRunDatabase } from "./run-database"

// DB-рівень: залишок рахує тригер підсумків, а відмова модуля має відкотити
// рухи тієї самої транзакції. Мапа — та сама, що в рантаймі застосунку, права —
// лише роль складу
const RECEIPT = { kind: "Document", name: "GoodsReceipt" } as const
const ISSUE = { kind: "Document", name: "GoodsIssue" } as const
const PAYMENT = { kind: "Document", name: "Payment" } as const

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
        lines: [
          {
            ref: randomUUID(),
            product: item,
            quantity,
            // Ціна — лише у видатковій
            ...(object === ISSUE ? { price: "10" } : {}),
          },
        ],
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

/** Контрагент з одним договором: без договору накладну йому не провести. */
async function buyer(): Promise<{ client: string; contract: string }> {
  const [client, contract] = [randomUUID(), randomUUID()]
  await query(
    "INSERT INTO app.client (id, code, description, owner_id) VALUES ($1, $2, 'Buyer', $3)",
    [client, client.slice(0, 8), keeperId]
  )
  await query(
    "INSERT INTO app.contract (id, code, description, owner_id) VALUES ($1, $2, 'Deal', $3)",
    [contract, contract.slice(0, 8), client]
  )
  return { client, contract }
}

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

  describe("amounts of an issue", () => {
    const amountsOf = async (id: string) => ({
      document: (
        await query("SELECT amount::text FROM app.goods_issue WHERE id = $1", [
          id,
        ])
      )[0]?.amount,
      lines: (
        await query(
          "SELECT amount::text FROM app.goods_issue_lines WHERE parent_id = $1 ORDER BY line_number",
          [id]
        )
      ).map((line) => line.amount),
    })
    const line = (item: string, values: Record<string, string>) => ({
      ...values,
      ref: randomUUID(),
      product: item,
    })
    const issue = (
      lines: Record<string, string>[],
      amount = "999",
      id = randomUUID()
    ) =>
      keeper
        .run({
          action: "create",
          object: ISSUE,
          id,
          values: { date: "2026-12-25T09:00:00Z", amount },
          tabularSections: { lines },
        })
        .then(() => id)
    const versionOf = async (id: string): Promise<number> =>
      (
        await query("SELECT version::int FROM app.goods_issue WHERE id = $1", [
          id,
        ])
      )[0]!.version
    const change = async (id: string, input: Record<string, unknown>) => {
      await keeper.run({
        action: "update",
        object: ISSUE,
        id,
        expectedVersion: await versionOf(id),
        ...input,
      } as Parameters<typeof keeper.run>[0])
    }

    it("are counted by the server, whatever the client sends", async () => {
      const item = await product()
      const first = line(item, { quantity: "0.333", price: "1.50" })
      const second = line(item, { quantity: "3", price: "10.50" })
      const id = await issue([
        { ...first, amount: "999" },
        { ...second, amount: "999" },
      ])
      expect(await amountsOf(id)).toEqual({
        document: "32.00",
        lines: ["0.50", "31.50"],
      })
      await change(id, {
        values: { amount: "1" },
        tabularSections: {
          lines: [{ ...second, quantity: "4", amount: "1" }],
        },
        deleteIds: { lines: [first.ref] },
      })
      expect(await amountsOf(id)).toEqual({
        document: "42.00",
        lines: ["42.00"],
      })
    }, 60_000)

    it("stay as saved when only the header is written", async () => {
      const item = await product()
      const id = await issue([line(item, { quantity: "3", price: "10.50" })])
      await change(id, { values: { amount: "1", comment: "kept" } })
      await change(id, { values: { amount: "2" } })
      expect(await amountsOf(id)).toEqual({
        document: "31.50",
        lines: ["31.50"],
      })
      expect(
        await query("SELECT comment FROM app.goods_issue WHERE id = $1", [id])
      ).toEqual([{ comment: "kept" }])
    }, 60_000)

    // Пропущений ключ рядка ядро лишає збереженим, `null` — очищує. Id рядка
    // великими літерами — той самий рядок
    it.each([
      ["only a quantity", { quantity: "4" }, "42.00", "42.00"],
      ["only a price", { price: "2" }, "6.00", "6.00"],
      ["no factor", {}, "31.50", "31.50"],
      ["a cleared price", { price: null }, null, "0.00"],
    ])(
      "follow the stored line when an update sends %s",
      async (_name, sent, amount, total) => {
        const saved = line(await product(), { quantity: "3", price: "10.50" })
        const id = await issue([saved])
        await change(id, {
          tabularSections: {
            lines: [{ ref: saved.ref.toUpperCase(), ...sent }],
          },
        })
        expect(await amountsOf(id)).toEqual({
          document: total,
          lines: [amount],
        })
      },
      60_000
    )

    // Без форми: агент чи імпорт ціни не назвав
    it("take the price in force on the date of the document", async () => {
      const item = await product()
      await query(
        `INSERT INTO app.product_prices (product_id, period, price)
         SELECT $1, date_trunc('day', day::timestamp AT TIME ZONE $2, $2), price
         FROM (VALUES ('2026-01-10 12:00', 10), ('2026-02-10 12:00', 20)) p (day, price)`,
        [item, runtimeCatalog.timezone]
      )
      const pricesOn = async (date: string) => {
        const id = randomUUID()
        await keeper.run({
          action: "create",
          object: ISSUE,
          id,
          values: { date },
          tabularSections: { lines: [line(item, { quantity: "3" })] },
        })
        return (await amountsOf(id)).lines
      }
      expect(await pricesOn("2026-01-20T09:00:00Z")).toEqual(["30.00"])
      // День без часу бере й ціну, що діє від цього дня
      expect(await pricesOn("2026-02-10")).toEqual(["60.00"])
      expect(await pricesOn("2026-01-01T09:00:00Z")).toEqual([null])
    }, 60_000)

    // Обов'язкове документа судить проведення: чернетку без ціни зберегти можна
    it("without a price the posting is refused and names the price", async () => {
      const id = await issue([line(await product(), { quantity: "3" })])
      await expect(
        keeper.run({
          action: "post",
          object: ISSUE,
          id,
          expectedVersion: await versionOf(id),
        })
      ).rejects.toMatchObject({
        error: {
          // Сума без ціни теж порожня: обидві причини разом.
          problems: [
            { code: "fill.required-on-post", path: "lines.0.price" },
            { code: "fill.required-on-post", path: "lines.0.amount" },
          ],
        },
      })
    }, 60_000)
  })

  // Чернетку зберігають і так: бракує лише для проведення, і саме воно каже де
  describe("an issue that is not complete", () => {
    const saved = async (
      values: Record<string, unknown>,
      prices: readonly string[]
    ) => {
      const item = await product()
      await posted(RECEIPT, item, "5")
      const id = randomUUID()
      await keeper.run({
        action: "create",
        object: ISSUE,
        id,
        values: { date: "2026-12-25T09:00:00Z", ...values },
        tabularSections: {
          lines: prices.map((price) => ({
            ref: randomUUID(),
            product: item,
            quantity: "1",
            price,
          })),
        },
      })
      const post = async () => {
        const [stored] = await query(
          "SELECT version::int FROM app.goods_issue WHERE id = $1",
          [id]
        )
        return keeper.run({
          action: "post",
          object: ISSUE,
          id,
          expectedVersion: stored.version,
        })
      }
      return { item, post }
    }

    it("is refused at the contract when it has a client, and posted with one", async () => {
      const { client, contract } = await buyer()
      const without = await saved({ client }, ["10"])
      await expect(without.post()).rejects.toMatchObject({
        error: {
          code: "command.rejected",
          reason: "contract-missing",
          problems: [
            {
              path: "contract",
              message: {
                uk: "Вкажіть договір: без нього накладну цьому контрагентові не провести",
              },
            },
          ],
        },
      })
      expect(await movementsOf(without.item)).toHaveLength(1)
      const complete = await saved({ client, contract }, ["10"])
      await complete.post()
      expect(await movementsOf(complete.item)).toHaveLength(2)
    }, 60_000)

    it("is refused at the price of the line that has none", async () => {
      const { item, post } = await saved({}, ["10", "0"])
      await expect(post()).rejects.toMatchObject({
        error: {
          code: "command.rejected",
          reason: "price-missing",
          problems: [
            {
              path: "lines.1.price",
              message: { uk: "Вкажіть ціну: без неї товар не продати" },
            },
          ],
        },
      })
      expect(await movementsOf(item)).toHaveLength(1)
    }, 60_000)
  })

  // Права тут теж під перевіркою: звіт формує роль складу, а не адміністратор
  // Борг клієнта за договором: накладна додає, оплата знімає
  it("a payment filled from an issue closes the debt, and the debt follows the issue", async () => {
    const item = await product()
    const { client, contract } = await buyer()
    await posted(RECEIPT, item, "9")
    const debt = async () =>
      (
        await query(
          "SELECT COALESCE(sum(CASE movement_type WHEN 'Receipt' THEN amount ELSE -amount END), 0)::text AS debt FROM app.settlements WHERE client_id = $1 AND contract_id = $2",
          [client, contract]
        )
      )[0].debt
    const run = async (
      object: typeof ISSUE | typeof PAYMENT,
      table: string,
      id: string,
      operation: Record<string, unknown>
    ) => {
      const [saved] = await query(
        `SELECT version::int FROM app.${table} WHERE id = $1`,
        [id]
      )
      await keeper.run({
        ...{ object, id, expectedVersion: saved.version },
        ...operation,
      } as Parameters<typeof keeper.run>[0])
    }

    const issue = await posted(ISSUE, item, "5", undefined, {
      client,
      contract,
    })
    expect(await debt()).toBe("50.00")
    // Без клієнта боргу немає: рух залежить від умови
    await posted(ISSUE, item, "1")

    const session = { sub: keeperId, is_anonymous: false } as const
    const filled = await testRuntime!.runtime.fill(session, {
      object: PAYMENT,
      target: { new: true },
      cause: { type: "new" },
      source: { object: ISSUE, id: issue },
    })
    expect(filled.values).toEqual({ client, contract, amount: "50.00" })
    const payment = randomUUID()
    await keeper.run([
      {
        action: "create",
        object: PAYMENT,
        id: payment,
        values: filled.values!,
      },
      { action: "post", object: PAYMENT, id: payment },
    ])
    expect(await debt()).toBe("0.00")

    // Сума проведеної накладної змінилась, і борг за нею
    const [line] = await query(
      "SELECT id FROM app.goods_issue_lines WHERE parent_id = $1",
      [issue]
    )
    await run(ISSUE, "goods_issue", issue, {
      action: "update",
      tabularSections: { lines: [{ ref: line.id, quantity: "6" }] },
    })
    expect(await debt()).toBe("10.00")
    await run(PAYMENT, "payment", payment, { action: "unpost" })
    expect(await debt()).toBe("60.00")
    await run(ISSUE, "goods_issue", issue, { action: "unpost" })
    expect(await debt()).toBe("0")

    // Джерелом оплати є лише накладна
    await expect(
      testRuntime!.runtime.fill(session, {
        object: PAYMENT,
        target: { new: true },
        cause: { type: "new" },
        source: { object: RECEIPT, id: issue },
      })
    ).rejects.toMatchObject({
      error: { code: "command.invalid", path: "source" },
    })
  }, 60_000)

  it("counts an issue without a client as a row of its own in the sales report, until it is undone", async () => {
    const item = await product()
    const { client, contract } = await buyer()
    await posted(RECEIPT, item, "5")
    await posted(ISSUE, item, "3", undefined, { client, contract })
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
