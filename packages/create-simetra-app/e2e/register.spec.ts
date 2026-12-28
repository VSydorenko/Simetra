// Екран регістра на production-збірці шаблону: один прохід людини від меню до
// документа, на 1280 і 390 px. Колонки, адресу й право доводять тести `ui` і
// `shell`; тут — справжні права, зріз бази й свіжість після проведення.
import { randomUUID } from "node:crypto"
import type { Page } from "@playwright/test"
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

const rows = (page: Page) =>
  page.locator("[data-region=register] [data-row-key]")
const open = async (page: Page, url: string) => {
  await page.goto(url)
  await page.waitForSelector("html[data-hydrated]")
}

test("from the menu to the prices in force and to the document of a movement", async ({
  app,
  browser,
}) => {
  const { runtime, claims } = app.runtimeAdmin
  const tag = randomUUID().slice(0, 8)
  const product = randomUUID()
  await runtime.run(claims, {
    action: "create",
    object: { kind: "Catalog", name: "Product" },
    id: product,
    values: { description: `Priced ${tag}` },
  })
  await app.query(
    `INSERT INTO app.product_prices (product_id, period, price)
     VALUES ($1, '2026-01-10', 10), ($1, '2026-02-10', 20)`,
    [product]
  )
  const receipt = randomUUID()
  await runtime.run(claims, {
    action: "create",
    object: { kind: "Document", name: "GoodsReceipt" },
    id: receipt,
    values: { date: "2026-12-20T09:00:00Z", comment: tag },
    tabularSections: {
      lines: [{ ref: randomUUID(), product, quantity: "3" }],
    },
  })
  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  try {
    const page = await context.newPage()
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    page.on("console", (message) => {
      if (/hydrat|recoverable render error/i.test(message.text()))
        errors.push(message.text())
    })
    const filter = encodeURIComponent(
      JSON.stringify({ product: { in: [product] } })
    )
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 })
      await open(page, app.origin)
      if (width === 390) await page.locator("[data-action=menu]").click()
      await page
        .locator(
          '[data-region=frame-menu] [data-object="InformationRegister.ProductPrices"]'
        )
        .click()
      await expect(page).toHaveURL(/\/registers\/product-prices/)
      await expect(rows(page).first()).toBeVisible()

      await page.getByRole("button", { name: "Filter", exact: true }).click()
      const form = page.getByRole("dialog", { name: "Filter" })
      await form.getByRole("combobox", { name: "Field" }).click()
      await page.getByRole("option", { name: "Product", exact: true }).click()
      await form
        .getByRole("combobox", { name: "Product" })
        .fill(`Priced ${tag}`)
      await page.getByRole("option", { name: `Priced ${tag}` }).click()
      await form.getByRole("button", { name: "Apply" }).click()
      await expect(rows(page)).toHaveCount(2)
      // Новіша ціна згори
      await expect(rows(page).first()).toContainText("20.00")

      const slice = page.locator("[data-region=slice]")
      await slice.getByRole("combobox").first().click()
      await page.getByRole("option", { name: "In force on" }).click()
      await expect(page).toHaveURL(/at=today/)
      await expect(rows(page)).toHaveCount(1)
      await expect(rows(page)).toContainText("20.00")
      const date = slice.locator(".simetra-date input").first()
      await date.fill("2026-01-31")
      await date.press("Enter")
      await expect(page).toHaveURL(/at=2026-01-31/)
      await expect(rows(page)).toHaveCount(1)
      await expect(rows(page)).toContainText("10.00")
    }

    // Рух видно після проведення, без перезавантаження сторінки
    await page.setViewportSize({ width: 1280, height: 844 })
    await open(page, `${app.origin}/registers/stock?filter=${filter}`)
    await expect(page.locator("[data-region=register]")).toHaveAttribute(
      "data-view-state",
      "ready"
    )
    await expect(rows(page)).toHaveCount(0)
    await page
      .locator('[data-region=frame-menu] [data-object="Document.GoodsReceipt"]')
      .click()
    await page.locator(`[data-row-key="${receipt}"]`).click()
    await page.getByRole("button", { name: "Post", exact: true }).click()
    await page
      .getByRole("button", { name: "Undo posting", exact: true })
      .waitFor()
    await page
      .locator(
        '[data-region=frame-menu] [data-object="AccumulationRegister.Stock"]'
      )
      .click()
    await expect(rows(page)).toHaveCount(1)
    await expect(rows(page)).toContainText("3.000")

    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 })
      await open(page, `${app.origin}/registers/stock?filter=${filter}`)
      await rows(page).locator("[role=row]").click()
      await expect(page).toHaveURL(new RegExp(`/goods-receipts/${receipt}`))
    }
    expect(errors).toEqual([])
  } finally {
    await context.close()
  }
})

test("the card of a product shows its own prices and which one is in force", async ({
  app,
  browser,
}) => {
  const { runtime, claims } = app.runtimeAdmin
  const tag = randomUUID().slice(0, 8)
  const [product, other] = [randomUUID(), randomUUID()]
  for (const [id, name] of [
    [product, `Carded ${tag}`],
    [other, `Other ${tag}`],
  ] as const)
    await runtime.run(claims, {
      action: "create",
      object: { kind: "Catalog", name: "Product" },
      ...{ id, values: { description: name } },
    })
  await app.query(
    `INSERT INTO app.product_prices (product_id, period, price)
     VALUES ($1, '2026-01-10', 10), ($1, '2026-02-10', 20),
       ($1, '2099-01-01', 30), ($2, '2026-02-10', 777)`,
    [product, other]
  )
  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  try {
    const page = await context.newPage()
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 })
      await open(page, `${app.origin}/products/${product}`)
      await page.getByRole("tab", { name: "Product prices" }).click()
      const prices = page.locator("[data-region=register]")
      await expect(prices.locator("[data-row-key]")).toHaveCount(3)
      await expect(prices).not.toContainText("777")
      // Не найновіша: та почне діяти згодом
      const inForce = prices
        .locator("[data-row-key]")
        .filter({ hasText: "In force" })
      await expect(inForce).toHaveCount(1)
      await expect(inForce).toContainText("20.00")
      // Дві колонки вміщаються: вбік гортати нічого
      const beyond = await prices
        .getByRole("grid")
        .evaluate((grid) =>
          Math.max(
            ...[grid, ...grid.querySelectorAll("[data-scroll]")].map(
              (area) => area.scrollWidth - area.clientWidth
            )
          )
        )
      expect(beyond).toBeLessThanOrEqual(0)
    }
  } finally {
    await context.close()
  }
})
