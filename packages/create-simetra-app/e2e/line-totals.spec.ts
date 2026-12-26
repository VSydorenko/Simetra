// Смуга підсумків під рядками накладної (#1599) на production-збірці шаблону.
// Числа й розмітку доводять тести `ui`; тут — що застосунок, який назвав
// `total`, показує їх від бази до проведеного документа й на телефоні.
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

const quantityOf = (page: Page, line: number) =>
  page.getByRole("textbox", { name: `Quantity ${line}` })
const totals = (page: Page) => page.locator(".simetra-card__total")
const press = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true }).click()

test("the totals under the lines of a receipt follow what is entered, also once it is posted", async ({
  app,
  browser,
}) => {
  const products = await app.query<{ id: string }>(
    "SELECT id FROM app.product WHERE description IN ('Product 1', 'Product 2') ORDER BY description"
  )
  const receipt = randomUUID()
  const { runtime, claims } = app.runtimeAdmin
  await runtime.run(claims, {
    action: "create",
    object: { kind: "Document", name: "GoodsReceipt" },
    id: receipt,
    values: { date: "2026-12-25T09:00:00Z" },
    tabularSections: {
      lines: [
        { ref: randomUUID(), product: products[0]!.id, quantity: "5" },
        { ref: randomUUID(), product: products[1]!.id, quantity: "2.5" },
      ],
    },
  })

  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  try {
    const page = await context.newPage()
    const open = async () => {
      await page.goto(`${app.origin}/goods-receipts/${receipt}`)
      await page.waitForSelector("html[data-hydrated]")
    }
    await open()
    await expect(totals(page)).toHaveText(["Lines 2", "Total 7.500"])

    await quantityOf(page, 1).fill("1200")
    await expect(totals(page)).toHaveText(["Lines 2", "Total 1,202.500"])

    await page.locator('[data-do="addLine"]').click()
    const product = page.getByRole("combobox", { name: "Product 3" })
    await product.fill("Product 3")
    await page.getByRole("option", { name: "Product 3", exact: true }).click()
    await quantityOf(page, 3).fill("4")
    await expect(totals(page)).toHaveText(["Lines 3", "Total 1,206.500"])

    await page.getByRole("button", { name: "Actions for line 2" }).click()
    await page.getByRole("menuitem", { name: "Remove line" }).click()
    await expect(totals(page)).toHaveText(["Lines 2", "Total 1,204.000"])

    // Неповна сума виглядала б правильною, тож замість неї — «—» і причина
    await quantityOf(page, 2).fill("4x")
    await expect(totals(page)).toHaveText([
      "Lines 2",
      "Total — a number is unfinished or was not accepted",
    ])
    await quantityOf(page, 2).fill("4")
    await expect(totals(page)).toHaveText(["Lines 2", "Total 1,204.000"])

    await press(page, "Save and post")
    await expect(page.locator('[data-hint="posted"]')).toContainText("Posted")
    await open()
    await expect(page.locator('[data-hint="posted"]')).toContainText("Posted")
    await expect(totals(page)).toHaveText(["Lines 2", "Total 1,204.000"])

    await page.setViewportSize({ width: 390, height: 844 })
    const strip = page.locator(".simetra-card__totals")
    await strip.scrollIntoViewIfNeeded()
    await expect(strip).toBeInViewport({ ratio: 1 })
    const box = (await strip.boundingBox())!
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(390)
    expect(
      await strip.evaluate((node) => node.scrollWidth - node.clientWidth)
    ).toBe(0)

    // Рухи проведеного не лишаються в залишку інших сценаріїв
    await press(page, "Undo posting")
    await expect(page.locator('[data-hint="posted"]')).toHaveCount(0)
  } finally {
    await context.close()
    await app.query(
      "DELETE FROM app.goods_receipt_lines WHERE parent_id = $1",
      [receipt]
    )
    await app.query("DELETE FROM app.goods_receipt WHERE id = $1", [receipt])
  }
})
