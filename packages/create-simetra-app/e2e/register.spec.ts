// Екран регістра на production-збірці шаблону: один прохід людини від меню до
// документа, на 1280 і 390 px. Колонки, адресу й право доводять тести `ui` і
// `shell`; тут — справжні права, зріз бази й свіжість після проведення.
import { randomUUID } from "node:crypto"
import type { Page } from "@playwright/test"
import { grantRole, revokeRole } from "../scripts/lib/seed.mts"
import {
  contextWithCookie,
  framesFromRows,
  recordFrames,
  serverRendered,
  watchDataFn,
} from "./browser"
import { expect, test, type App } from "./fixtures"
import { send } from "./http"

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
      const form = page.getByRole("dialog", { name: /^Settings: / })
      await form.getByRole("checkbox", { name: "Product", exact: true }).check()
      await form
        .getByRole("combobox", { name: "Product", exact: true })
        .fill(`Priced ${tag}`)
      await page.getByRole("option", { name: `Priced ${tag}` }).click()
      await expect(page).toHaveURL(new RegExp(product))
      await form.getByRole("button", { name: "Done" }).click()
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

test("the card of a product shows its own prices, which one is in force, and takes a new one", async ({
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
    for (const [width, count, price] of [
      [1280, 3, "20.00"],
      [390, 4, "25.00"],
    ] as const) {
      await page.setViewportSize({ width, height: 844 })
      await open(page, `${app.origin}/products/${product}`)
      await page.getByRole("tab", { name: "Product prices" }).click()
      const prices = page.locator("[data-region=register]")
      await expect(prices.locator("[data-row-key]")).toHaveCount(count)
      await expect(prices).not.toContainText("777")
      // Не найновіша: та почне діяти згодом
      const inForce = prices
        .locator("[data-row-key]")
        .filter({ hasText: "In force" })
      await expect(inForce).toHaveCount(1)
      await expect(inForce).toContainText(price)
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

      // Колонок тут не вибирають, а вікно відбору те саме
      if (width === 1280) {
        await prices.getByRole("button", { name: "Filter" }).click()
        const filter = page.getByRole("dialog", { name: /^Settings: / })
        await expect(filter.getByRole("tab")).toHaveCount(0)
        await filter.getByRole("checkbox", { name: "Price" }).check()
        await filter.getByLabel("From", { exact: true }).fill("15")
        await expect(prices.locator("[data-row-key]")).toHaveCount(2)
        await filter.getByRole("button", { name: "Reset filter" }).click()
        await expect(prices.locator("[data-row-key]")).toHaveCount(3)
        await page.keyboard.press("Escape")
        await expect(filter).toHaveCount(0)
      }

      // Нова ціна — цього товару: його видно, а вибрати інший нічим
      const form = page.locator("[data-region=record]")
      if (width === 1280)
        await prices.getByRole("button", { name: "Add", exact: true }).click()
      else await inForce.getByRole("row").click()
      const goods = form.locator('[data-field-slot="product"]')
      await expect(goods).toContainText(`Carded ${tag}`)
      await expect(goods.locator("input")).toHaveCount(0)
      const next = width === 1280 ? "25.00" : "26.50"
      await form.locator('[data-field-slot="price"] input').fill(next)
      await form.getByRole("button", { name: "Save", exact: true }).click()
      await expect(form).toHaveCount(0)
      await expect(prices.locator("[data-row-key]")).toHaveCount(4)
      await expect(inForce).toHaveCount(1)
      await expect(inForce).toContainText(next)
      await expect(inForce.getByRole("row")).toBeFocused()
    }
  } finally {
    await context.close()
    const goods = [[product, other]]
    await app.query(
      "DELETE FROM app.product_prices WHERE product_id = ANY($1)",
      goods
    )
    await app.query("DELETE FROM app.product WHERE id = ANY($1)", goods)
  }
})

// Рядки їдуть разом зі сторінкою, тож усе, що сервер поклав у розмітку, вже в
// браузері: чужого там не має бути жодного сліду.
test("the server HTML carries the movements of this person only; then one read and silence", async ({
  app,
  browser,
}) => {
  const { runtime, claims } = app.runtimeAdmin
  const tag = randomUUID().slice(0, 8)
  const [product, receipt] = [randomUUID(), randomUUID()]
  await runtime.run(claims, {
    action: "create",
    object: { kind: "Catalog", name: "Product" },
    id: product,
    values: { description: `Moved ${tag}` },
  })
  const document = { kind: "Document", name: "GoodsReceipt" } as const
  await runtime.run(claims, [
    {
      action: "create",
      object: document,
      id: receipt,
      values: { date: "2026-12-21T09:00:00Z", comment: tag },
      tabularSections: {
        lines: [{ ref: randomUUID(), product, quantity: "7.125" }],
      },
    },
    { action: "post", object: document, id: receipt },
  ])
  const filter = encodeURIComponent(
    JSON.stringify({ product: { in: [product] } })
  )
  const path = `/registers/stock?filter=${filter}`
  const { a, b } = app.users

  const own = await serverRendered(browser, app, b.cookie, path)
  expect(own.rows).toHaveLength(1)
  expect(own.rows[0]).toContain(`Moved ${tag}`)
  expect(own.rows[0]).toContain("7.125")
  // Назву документа ще не питали: рядок каже його вид, а не «недоступний».
  expect(own.rows[0]).toContain("Goods receipt")
  expect(own.rows[0]).not.toContain("unavailable record")

  const foreign = await send(app, { path, headers: { cookie: a.cookie } })
  expect(foreign.status).toBe(200)
  expect(foreign.text).toContain('data-region="register"')
  for (const trace of [receipt, "7.125"])
    expect(foreign.text).not.toContain(trace)

  const context = await contextWithCookie(browser, app, b.cookie)
  try {
    const page = await context.newPage()
    await recordFrames(page, "frame")
    const errors: string[] = []
    page.on("console", (message) => {
      if (/hydrat|recoverable render error/i.test(message.text()))
        errors.push(message.text())
    })
    const log = watchDataFn(page, app)
    await page.goto(app.origin + path)
    await page.waitForSelector("html[data-hydrated]")
    await expect(
      page.locator('[data-region="register"][data-view-state="ready"]')
    ).toBeVisible()
    await expect(rows(page).first()).toContainText("Goods receipt")
    await page.waitForTimeout(1_500)
    await log.flush()
    const frames = await framesFromRows(page)
    expect(frames.some((frame) => frame.hydrated)).toBe(true)
    for (const frame of frames) expect(frame.keys).toEqual(own.keys)
    expect(frames[0]!.rows).toEqual(own.rows)
    expect(errors).toEqual([])
    // Рядки регістра їдуть звіркою, поруч із `version` і `rights`.
    const read = log.calls.filter(({ text }) => text.includes("7.125"))
    expect(read).toHaveLength(1)
    expect(read[0]!.items.slice(0, 2)).toEqual(["rights", "version"])
  } finally {
    await context.close()
  }
})
