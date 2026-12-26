// Приклад «Склад» у браузері: від меню до збереженої накладної з рядками.
// Проведення й відмову за залишком доводить `template/test/warehouse.db.test.ts`.
import { grantRole, revokeRole } from "../scripts/lib/seed.mts"
import { contextWithCookie } from "./browser"
import { expect, test, type App } from "./fixtures"

const ROLE = "WarehouseKeeper"

// Застосунок один на воркер: роль складу B має лише на час цього файлу
const change = (app: App, step: typeof grantRole) =>
  step(
    app.runtimeAdmin.runtime,
    app.runtimeAdmin.claims.sub,
    app.users.b.id,
    ROLE
  )
test.beforeAll(({ app }) => change(app, grantRole))
test.afterAll(({ app }) => change(app, revokeRole))

test("a receipt with two lines is created from the menu and shown in the list", async ({
  app,
  browser,
}) => {
  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  try {
    const page = await context.newPage()
    await page.goto(`${app.origin}/`)
    await page.waitForSelector("html[data-hydrated]")
    await page.getByRole("link", { name: "Goods receipts" }).click()
    await page.locator('[data-action="create"]').click()
    await expect(page).toHaveURL(`${app.origin}/goods-receipts/new`)

    await page.getByRole("textbox", { name: "date" }).click()
    await page.keyboard.type("12252026")
    await page.keyboard.press("Tab")
    await page.keyboard.type("0900AM")
    for (const [place, product, quantity] of [
      [1, "Product 3", "3"],
      [2, "Product 4", "2.5"],
    ] as const) {
      await page.locator('[data-do="addLine"]').click()
      // Доступна назва поля рядка — назва колонки й номер рядка
      const field = page.getByRole("combobox", { name: `Product ${place}` })
      await field.fill(product)
      await page.getByRole("option", { name: product, exact: true }).click()
      await expect(field).toHaveValue(product)
      await page
        .getByRole("textbox", { name: `Quantity ${place}` })
        .fill(quantity)
    }
    await page.getByRole("button", { name: "Save", exact: true }).click()
    await expect(page).toHaveURL(/\/goods-receipts\/[0-9a-f-]{36}$/)

    const id = page.url().split("/").at(-1)!
    expect(
      await app.query(
        "SELECT p.description AS product, l.quantity::float8 AS quantity FROM app.goods_receipt_lines l JOIN app.product p ON p.id = l.product_id WHERE l.parent_id = $1 ORDER BY l.line_number",
        [id]
      )
    ).toEqual([
      { product: "Product 3", quantity: 3 },
      { product: "Product 4", quantity: 2.5 },
    ])
    await page.getByRole("link", { name: "Goods receipts" }).click()
    await expect(page.locator(`[data-row-key="${id}"]`)).toBeVisible()
  } finally {
    await context.close()
  }
})
