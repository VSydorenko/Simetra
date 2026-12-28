// Оплата з накладної на production-збірці шаблону: меню картки, заповнена форма,
// проведення, борг. Правила джерела доводять тести `ui`, `shell` і бази; тут —
// справжні гідратація, F5, клавіатура й телефон.
import { randomUUID } from "node:crypto"
import type { Page } from "@playwright/test"
import { grantRole, revokeRole } from "../scripts/lib/seed.mts"
import { contextWithCookie } from "./browser"
import { expect, test, type App } from "./fixtures"

const role = (app: App, step: typeof grantRole) =>
  step(
    app.runtimeAdmin.runtime,
    app.runtimeAdmin.claims.sub,
    app.users.b.id,
    "WarehouseKeeper"
  )
test.beforeAll(({ app }) => role(app, grantRole))
test.afterAll(({ app }) => role(app, revokeRole))

const ISSUE = { kind: "Document", name: "GoodsIssue" } as const

/**
 * Проведена накладна клієнтові B на 50,00. База одна на весь прогін, а інші
 * сценарії лічать рядки B точно, тож `undo` прибирає все створене.
 */
async function issued(app: App) {
  const { runtime, claims } = app.runtimeAdmin
  const [client, contract, product, receipt, issue] = Array.from(
    { length: 5 },
    () => randomUUID()
  ) as [string, string, string, string, string]
  const tag = issue.slice(0, 8)
  const create = (
    kind: "Catalog" | "Document",
    name: string,
    id: string,
    values: Record<string, unknown>,
    lines?: Record<string, unknown>[]
  ) => ({
    action: "create" as const,
    ...{ object: { kind, name }, id, values },
    ...(lines === undefined ? {} : { tabularSections: { lines } }),
  })
  const date = "2026-12-20T09:00:00Z"
  const RECEIPT = { kind: "Document", name: "GoodsReceipt" } as const
  await runtime.run(claims, [
    create("Catalog", "Client", client, {
      ...{ description: `Buyer ${tag}`, owner: app.users.b.id },
    }),
    create("Catalog", "Contract", contract, {
      ...{ description: `Deal ${tag}`, owner: client },
    }),
    create("Catalog", "Product", product, { description: `Bolt ${tag}` }),
    create("Document", "GoodsReceipt", receipt, { date }, [
      { ref: randomUUID(), product, quantity: "5" },
    ]),
    { action: "post", object: RECEIPT, id: receipt },
    create("Document", "GoodsIssue", issue, { date, client, contract }, [
      { ref: randomUUID(), product, quantity: "5", price: "10" },
    ]),
    { action: "post", object: ISSUE, id: issue },
  ])
  const query = <T extends object>(sql: string, params: unknown[]) =>
    app.query<T>(sql, params)
  return {
    ...{ issue, tag },
    debt: async () =>
      (
        await query<{ debt: string }>(
          "SELECT sum(CASE movement_type WHEN 'Receipt' THEN amount ELSE -amount END)::text AS debt FROM app.settlements WHERE client_id = $1",
          [client]
        )
      )[0]!.debt,
    async undo() {
      for (const [name, table, where, id] of [
        ["Payment", "payment", "client_id", client],
        ["GoodsIssue", "goods_issue", "id", issue],
        ["GoodsReceipt", "goods_receipt", "id", receipt],
      ] as const)
        for (const saved of await query<{ id: string; version: string }>(
          `SELECT id, version FROM app.${table} WHERE posted AND ${where} = $1`,
          [id]
        ))
          await runtime.run(claims, {
            action: "unpost",
            object: { kind: "Document", name },
            id: saved.id,
            expectedVersion: Number(saved.version),
          })
      for (const [table, column, id] of [
        ["payment", "client_id", client],
        ["goods_issue_lines", "parent_id", issue],
        ["goods_issue", "id", issue],
        ["goods_receipt_lines", "parent_id", receipt],
        ["goods_receipt", "id", receipt],
        ["contract", "id", contract],
        ["client", "id", client],
        ["product", "id", product],
      ] as const)
        await query(`DELETE FROM app.${table} WHERE ${column} = $1`, [id])
    },
  }
}

const ready = (page: Page) => page.waitForSelector("html[data-hydrated]")
const amount = (page: Page) => page.getByRole("textbox", { name: "Amount" })

for (const width of [1280, 390])
  test(`a payment from a goods issue closes the debt, ${width} px wide`, async ({
    app,
    browser,
  }, testInfo) => {
    const o = await issued(app)
    const context = await contextWithCookie(browser, app, app.users.b.cookie)
    const page = await context.newPage()
    await page.setViewportSize({ width, height: 844 })
    const shot = (name: string) =>
      page.screenshot({
        path: testInfo.outputPath(`based-on-${name}-${width}.png`),
        fullPage: true,
      })
    const errors: string[] = []
    page.on("console", (message) => {
      if (/hydrat|recoverable render error/i.test(message.text()))
        errors.push(message.text())
    })
    try {
      expect(await o.debt()).toBe("50.00")
      await page.goto(`${app.origin}/goods-issues/${o.issue}`)
      await ready(page)
      // Лише клавіатура: кнопка «…», перший пункт
      const more = page.locator('[data-action="more"]').first()
      await more.focus()
      await page.keyboard.press("Enter")
      const item = page.getByRole("menuitem", { name: "Create: Payment" })
      await expect(item).toBeVisible()
      await shot("menu")
      // Відкрите з клавіатури меню стоїть на першому пункті
      await expect(item).toBeFocused()
      await page.keyboard.press("Enter")

      await expect(page).toHaveURL(/\/payments\/new$/)
      await expect(amount(page)).toHaveValue("50.00")
      const line = page.locator('[data-region="card-source"]')
      await expect(line).toContainText("Goods issue")
      await expect(page.getByRole("combobox", { name: "Client" })).toHaveValue(
        `Buyer ${o.tag}`
      )
      // Оновлення сторінки лишає джерело: форма заповнюється знову
      await page.reload()
      await ready(page)
      await expect(amount(page)).toHaveValue("50.00")
      await expect(page.getByRole("combobox", { name: "Client" })).toHaveValue(
        `Buyer ${o.tag}`
      )
      await shot("form")

      await page
        .getByRole("button", { name: "Save and post", exact: true })
        .click()
      await expect(page.locator('[data-hint="posted"]')).toContainText("Posted")
      await expect(page).toHaveURL(/\/payments\/[0-9a-f-]{36}$/)
      expect(await o.debt()).toBe("0.00")
      await page.getByRole("tab", { name: "Movements" }).click()
      const movements = page.getByRole("tabpanel", { name: "Movements" })
      await expect(movements).toContainText("Client settlements")
      await expect(movements.locator("[data-row-key]")).toContainText("50.00")
      await shot("movements")

      // Другу оплату тієї самої накладної платформа не забороняє
      await page.goBack()
      await expect(page).toHaveURL(new RegExp(`/goods-issues/${o.issue}$`))
      await more.click()
      await item.click()
      await expect(amount(page)).toHaveValue("50.00")
      expect(errors).toEqual([])
    } finally {
      // Прибирання — також тоді, коли вкладка не закрилась
      try {
        await context.close()
      } finally {
        await o.undo()
      }
    }
  })
