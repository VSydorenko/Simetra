// Код форми видаткової накладної на production-збірці шаблону: сума рядка й
// документа змінюється, щойно людина закінчила правку. Правила виклику й відмови
// доводять тести `ui`; тут — справжній фокус, окремий шматок коду й база.
import { randomUUID } from "node:crypto"
import type { Page } from "@playwright/test"
import { grantRole, revokeRole } from "../scripts/lib/seed.mts"
import { contextWithCookie, menuLink } from "./browser"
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

const cell = (page: Page, name: string, line: number) =>
  page.getByRole("textbox", { name: `${name} ${line}`, exact: true })
const total = (page: Page) =>
  page.locator('[data-field-slot="amount"] input[data-field="amount"]')
const notice = (page: Page) => page.locator("[data-form-code]")
const save = (page: Page) =>
  page.getByRole("button", { name: "Save", exact: true }).click()

/** Накладна з двома рядками: 2 × 10 і 1 × 10. */
async function issued(app: App) {
  const products = await app.query<{ id: string }>(
    "SELECT id FROM app.product WHERE description IN ('Product 1', 'Product 2') ORDER BY description"
  )
  const issue = randomUUID()
  const { runtime, claims } = app.runtimeAdmin
  await runtime.run(claims, {
    action: "create",
    object: { kind: "Document", name: "GoodsIssue" },
    id: issue,
    values: { date: "2026-12-25T09:00:00Z" },
    tabularSections: {
      lines: products.map(({ id }, i) => ({
        ...{ ref: randomUUID(), product: id },
        ...{ quantity: String(2 - i), price: "10" },
      })),
    },
  })
  return {
    issue,
    stored: async () => ({
      total: (
        await app.query<{ amount: string }>(
          "SELECT amount::text FROM app.goods_issue WHERE id = $1",
          [issue]
        )
      )[0]!.amount,
      lines: (
        await app.query<{ amount: string }>(
          "SELECT amount::text FROM app.goods_issue_lines WHERE parent_id = $1 ORDER BY line_number",
          [issue]
        )
      ).map(({ amount }) => amount),
    }),
    remove: async () => {
      await app.query(
        "DELETE FROM app.goods_issue_lines WHERE parent_id = $1",
        [issue]
      )
      await app.query("DELETE FROM app.goods_issue WHERE id = $1", [issue])
    },
  }
}

for (const width of [1280, 390])
  test(`the amounts of a goods issue follow a completed edit, ${width} px wide`, async ({
    app,
    browser,
  }, testInfo) => {
    const o = await issued(app)
    const context = await contextWithCookie(browser, app, app.users.b.cookie)
    try {
      const page = await context.newPage()
      await page.setViewportSize({ width, height: 844 })
      const isNarrow = width < 620
      /** Вузька картка показує поля лише відкритого рядка. */
      const openLine = async () => {
        if (isNarrow)
          await page
            .locator("tr[data-line-key] [data-line-toggle]")
            .first()
            .click()
      }
      /** Сума другого рядка: на вузькій картці він згорнутий, поле лишається. */
      const amounts = page.locator(
        'tr[data-line-key] input[data-field="amount"]'
      )
      const neighbour = amounts.nth(1)
      await page.goto(`${app.origin}/goods-issues/${o.issue}`)
      await page.waitForSelector("html[data-hydrated]")
      await openLine()
      await expect(total(page)).toHaveValue("30.00")

      // Доки набирають, суми стоять; вихід рахує рядок і документ
      await cell(page, "Price", 1).fill("12.5")
      await expect(cell(page, "Amount", 1)).toHaveValue("20.00")
      await cell(page, "Quantity", 1).click()
      await expect(cell(page, "Amount", 1)).toHaveValue("25.00")
      await expect(total(page)).toHaveValue("35.00")
      // Перелік, відкритий тим самим натиском, запис коду форми не закриває
      await cell(page, "Quantity", 1).fill("3")
      await page.getByRole("combobox", { name: "Product 1" }).click()
      // За розміткою: відкритий перелік ховає решту сторінки від ролей
      await expect(amounts.first()).toHaveValue("37.50")
      await expect(
        page.getByRole("option", { name: "Product 2", exact: true })
      ).toBeVisible()
      await page.keyboard.press("Escape")
      await expect(page.getByRole("option")).toHaveCount(0)

      await cell(page, "Quantity", 1).fill("4")
      await page.keyboard.press("Tab")
      await expect(cell(page, "Amount", 1)).toHaveValue("50.00")
      await expect(total(page)).toHaveValue("60.00")
      await expect(neighbour).toHaveValue("10.00")
      await expect(cell(page, "Price", 1)).toBeFocused()

      // Вихід веде в саму клітинку, яку пише код: фокус і виділення на місці
      await page.keyboard.type("15")
      await page.keyboard.press("Tab")
      const amount = cell(page, "Amount", 1)
      await expect(amount).toHaveValue("60.00")
      await expect(amount).toBeFocused()
      expect(
        await amount.evaluate((node: HTMLInputElement) => [
          node.selectionStart,
          node.selectionEnd,
        ])
      ).toEqual([0, "60.00".length])
      await expect(total(page)).toHaveValue("70.00")
      await page.screenshot({
        path: testInfo.outputPath(`form-change-${width}.png`),
        fullPage: true,
      })

      await save(page)
      await expect.poll(o.stored).toEqual({
        total: "70.00",
        lines: ["60.00", "10.00"],
      })
      // Картка вже знає про успіх: перехід далі не спитає про незбережене
      await expect(
        page.getByRole("button", { name: "Cancel", exact: true })
      ).toHaveCount(0)
      await expect(amount).toHaveValue("60.00")
      await expect(total(page)).toHaveValue("70.00")

      // Відкрито знову: на широкому екрані — зі списку, без нової сторінки
      if (isNarrow) await page.reload()
      else {
        await menuLink(page, "Goods issues").click()
        await page.locator(`[data-row-key="${o.issue}"]`).click()
      }
      await page.waitForSelector("html[data-hydrated]")
      await expect(total(page)).toHaveValue("70.00")
      await openLine()
      // «Зберегти» з фокусом у полі: пораховане йде тим самим натиском
      await cell(page, "Quantity", 1).fill("1")
      await save(page)
      await expect(cell(page, "Amount", 1)).toHaveValue("15.00")
      await expect(neighbour).toHaveValue("10.00")
      await expect(total(page)).toHaveValue("25.00")
      await expect.poll(o.stored).toEqual({
        total: "25.00",
        lines: ["15.00", "10.00"],
      })
      await expect(notice(page)).toHaveCount(0)
    } finally {
      await context.close()
      await o.remove()
    }
  })

test("the form code did not load: what is typed stays, and the retry counts it", async ({
  app,
  browser,
}) => {
  const o = await issued(app)
  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  try {
    const page = await context.newPage()
    const chunk = "**/GoodsIssue.form-*.js"
    await page.route(chunk, (route) => route.abort())
    await page.goto(`${app.origin}/goods-issues/${o.issue}`)
    await page.waitForSelector("html[data-hydrated]")
    await expect(notice(page)).toContainText(
      "The code of this form did not load."
    )
    await cell(page, "Quantity", 1).fill("5")
    await cell(page, "Price", 1).click()
    await expect(total(page)).toHaveValue("30.00")

    await page.unroute(chunk)
    await notice(page).getByRole("button", { name: "Retry" }).click()
    await expect(notice(page)).toHaveCount(0)
    await expect(cell(page, "Amount", 1)).toHaveValue("50.00")
    await expect(total(page)).toHaveValue("60.00")
  } finally {
    await context.close()
    await o.remove()
  }
})
