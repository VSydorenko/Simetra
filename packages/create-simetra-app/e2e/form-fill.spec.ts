// Ціна з регістра на дату накладної, на production-збірці шаблону: хук `filling` на сервері, відповідь у
// відкритій формі. Протокол і відмови доводять тести `ui`; тут — справжні фокус,
// виділення, повільна мережа й база.
import { randomUUID } from "node:crypto"
import type { Browser, Page, Request } from "@playwright/test"
import { grantRole, revokeRole } from "../scripts/lib/seed.mts"
import { contextWithCookie } from "./browser"
import { expect, test, type App } from "./fixtures"
import { decodeResponse } from "./serialization"

const role = (app: App, step: typeof grantRole) =>
  step(
    app.runtimeAdmin.runtime,
    app.runtimeAdmin.claims.sub,
    app.users.b.id,
    "WarehouseKeeper"
  )
test.beforeAll(({ app }) => role(app, grantRole))
test.afterAll(({ app }) => role(app, revokeRole))

const isFill = (request: Request): boolean => {
  const { t } = JSON.parse(request.postData() ?? "{}") as { t?: unknown }
  const { data } = decodeResponse(JSON.stringify(t)) as {
    data: { request: { type: string } }
  }
  return data.request.type === "fill"
}

const cell = (page: Page, name: string, line = 1) =>
  page.getByRole("textbox", { name: `${name} ${line}`, exact: true })
const amount = (page: Page) =>
  page.locator('tr[data-line-key] [data-field="amount"]').first()
const total = (page: Page) =>
  page.locator('[data-field-slot="amount"] [data-field="amount"]')
const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true })
const status = (page: Page) => page.locator('[data-status="status"]')
const FILLING = "Filling in the values…"

async function choose(page: Page, product: string, line = 1) {
  await page.getByRole("combobox", { name: `Product ${line}` }).fill(product)
  await page
    .getByRole("option", { name: new RegExp(`^${product}(?: |$)`) })
    .click()
}

/**
 * Два товари з цінами; першого десять на складі. Назви власні в кожного тесту:
 * документи й товари лишаються, бо база живе один прогін.
 */
async function goods(app: App) {
  const { runtime, claims } = app.runtimeAdmin
  const [bolt, nut, receipt] = [randomUUID(), randomUUID(), randomUUID()]
  const named = (name: string) => `Priced ${name} ${receipt.slice(0, 8)}`
  const RECEIPT = { kind: "Document", name: "GoodsReceipt" } as const
  for (const [id, description, was, price] of [
    [bolt, named("bolt"), "10", "12.5"],
    [nut, named("nut"), "35", "40"],
  ] as const) {
    await runtime.run(claims, {
      action: "create",
      object: { kind: "Catalog", name: "Product" },
      id,
      values: { description },
    })
    await app.query(
      `INSERT INTO app.product_prices (product_id, period, price)
       VALUES ($1, '2026-01-10', $2), ($1, '2026-02-10', $3)`,
      [id, was, price]
    )
  }
  await runtime.run(claims, [
    {
      action: "create",
      object: RECEIPT,
      id: receipt,
      values: { date: "2026-12-25T09:00:00Z" },
      tabularSections: {
        lines: [{ ref: randomUUID(), product: bolt, quantity: "10" }],
      },
    },
    { action: "post", object: RECEIPT, id: receipt },
  ])
  const linesOf = () =>
    app.query<{ parent: string; price: string; amount: string }>(
      "SELECT parent_id AS parent, price::text, amount::text FROM app.goods_issue_lines WHERE product_id = ANY($1)",
      [[bolt, nut]]
    )
  return {
    ...{ bolt: named("bolt"), nut: named("nut"), linesOf },
    /** Рухи складу бачать інші сценарії тієї самої бази: проведене скасовано. */
    async undo() {
      const issues = (await linesOf()).map(({ parent }) => parent)
      for (const [name, table, ids] of [
        ["GoodsIssue", "goods_issue", issues],
        ["GoodsReceipt", "goods_receipt", [receipt]],
      ] as const)
        for (const { id, version } of await app.query<{
          id: string
          version: string
        }>(
          `SELECT id, version FROM app.${table} WHERE posted AND id = ANY($1)`,
          [ids]
        ))
          await runtime.run(claims, {
            action: "unpost",
            object: { kind: "Document", name },
            id,
            expectedVersion: Number(version),
          })
    },
  }
}

/** Сторінка B, на якій відповідь `fill` можна притримати. */
async function opened(app: App, browser: Browser, width: number) {
  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  const page = await context.newPage()
  await page.setViewportSize({ width, height: 844 })
  const held: (() => void)[] = []
  let holding = false
  await page.route(
    `**/_serverFn/${app.functionId("dataFn")}`,
    async (route) => {
      if (holding && isFill(route.request()))
        await new Promise<void>((resolve) => held.push(resolve))
      await route.continue()
    }
  )
  return {
    context,
    page,
    hold: () => void (holding = true),
    async release() {
      await expect.poll(() => held.length).toBeGreaterThan(0)
      holding = false
      for (const go of held.splice(0)) go()
    },
  }
}

for (const width of [1280, 390]) {
  test(`product, price, amount, posting, ${width} px wide`, async ({
    app,
    browser,
  }, testInfo) => {
    const o = await goods(app)
    const { context, page, hold, release } = await opened(app, browser, width)
    try {
      // Повільний сервер: форма каже, що заповнюється, і вводити ще не дає
      hold()
      await page.goto(`${app.origin}/goods-issues/new`)
      await page.waitForSelector("html[data-hydrated]")
      await expect(status(page)).toHaveText(FILLING)
      const comment = page.getByRole("textbox", { name: "Comment" })
      await expect(comment).toHaveCount(0)
      await page.screenshot({
        path: testInfo.outputPath(`form-fill-opening-${width}.png`),
        fullPage: true,
      })
      await release()
      await expect(comment).toBeVisible()
      await expect(status(page)).toHaveText("")

      // Другий рядок ще порожній: ціни першого він не спиняє
      await page.locator('[data-do="addLine"]').click()
      await page.locator('[data-do="addLine"]').click()
      // На телефоні відкритий лише один рядок: вертаємось у перший
      if (width === 390)
        await page.getByRole("button", { name: "1", exact: true }).click()
      await choose(page, o.bolt)
      await expect(cell(page, "Price")).toHaveValue("12.50")
      await cell(page, "Quantity").fill("4")
      await page.keyboard.press("Tab")
      await expect(amount(page)).toHaveText("50.00")
      await expect(total(page)).toHaveText("50.00")
      // Ціна, введена після товару, — людини: кількість її не чіпає
      await cell(page, "Price").fill("10")
      await cell(page, "Quantity").fill("6")
      await page.keyboard.press("Tab")
      await expect(cell(page, "Price")).toHaveValue("10.00")
      await expect(total(page)).toHaveText("60.00")
      await page.screenshot({
        path: testInfo.outputPath(`form-fill-${width}.png`),
        fullPage: true,
      })

      // Порожній рядок проведення не проходить: кожна його клітинка каже, що її
      // не заповнено, крім суми, яку рахує код
      const lines = page.locator("tr[data-line-key]")
      const band = page.locator("[data-reasons]")
      await button(page, "Save and post").click()
      await expect(band).toHaveText("Not saved and not posted. Reasons: 3")
      const empty = page.getByRole("combobox", { name: "Product 2" })
      await expect(empty).toBeFocused()
      for (const field of [
        empty,
        cell(page, "Quantity", 2),
        cell(page, "Price", 2),
      ])
        await expect(field).toHaveAccessibleDescription(/Fill in this field\./)
      await expect(lines.nth(1).locator("[data-field-error]")).toHaveCount(3)
      await expect(lines.nth(0).locator("[data-field-error]")).toHaveCount(0)
      expect(await o.linesOf()).toEqual([])
      await page.screenshot({
        path: testInfo.outputPath(`form-fill-empty-line-${width}.png`),
        fullPage: true,
      })
      await lines.nth(1).locator('[data-action="more"]').click()
      await page.locator('[role="menuitem"][data-do="removeLine"]').click()
      await expect(lines).toHaveCount(1)
      // Прибраний рядок забрав свої причини
      await expect(band).toHaveCount(0)
      await button(page, "Save and post").click()
      await expect(page.locator('[data-hint="posted"]')).toContainText("Posted")
      expect(await o.linesOf()).toMatchObject([
        { price: "10.00", amount: "60.00" },
      ])
    } finally {
      await context.close()
      await o.undo()
    }
  })

  test(`a slow price: into the focused field, and into a save pressed at once, ${width} px wide`, async ({
    app,
    browser,
  }, testInfo) => {
    const o = await goods(app)
    const { context, page, hold, release } = await opened(app, browser, width)
    try {
      await page.goto(`${app.origin}/goods-issues/new`)
      await page.waitForSelector("html[data-hydrated]")
      await page.locator('[data-do="addLine"]').click()
      await cell(page, "Quantity").fill("2")

      // Людина вже в ціні, коли вона приходить: фокус і виділення на місці
      hold()
      await choose(page, o.bolt)
      const price = cell(page, "Price")
      await cell(page, "Quantity").focus()
      await page.keyboard.press("Tab")
      await expect(price).toBeFocused()
      await release()
      await expect(price).toHaveValue("12.50")
      await expect(price).toBeFocused()
      expect(
        await price.evaluate((node: HTMLInputElement) => [
          node.selectionStart,
          node.selectionEnd,
        ])
      ).toEqual([0, "12.50".length])
      await expect(total(page)).toHaveText("25.00")

      // Ціну введено, доки сервер ще рахує: лишається вона, а суми — за нею
      hold()
      await choose(page, o.nut)
      await price.fill("7")
      await page.keyboard.press("Tab")
      await release()
      await expect(status(page)).toHaveText("")
      await expect(price).toHaveValue("7.00")
      await expect(amount(page)).toHaveText("14.00")
      await expect(total(page)).toHaveText("14.00")
      await button(page, "Save").click()
      await expect(page).toHaveURL(/\/goods-issues\/[0-9a-f-]{36}$/)
      expect(await o.linesOf()).toMatchObject([
        { price: "7.00", amount: "14.00" },
      ])

      // «Зберегти» одразу після вибору: натиск чекає ціни й не губиться
      // Картка збереженого на телефоні рядків не розкриває
      if (width === 390) await page.locator("[data-line-toggle]").click()
      hold()
      await choose(page, o.bolt)
      await button(page, "Save").click()
      await expect(button(page, "Save")).toHaveAttribute("aria-busy", "true")
      await expect(status(page)).toHaveText(FILLING)
      await page.screenshot({
        path: testInfo.outputPath(`form-fill-waits-${width}.png`),
        fullPage: true,
      })
      expect(await o.linesOf()).toMatchObject([{ price: "7.00" }])
      await release()
      await expect
        .poll(() => o.linesOf())
        .toMatchObject([{ price: "12.50", amount: "25.00" }])
    } finally {
      await context.close()
      await o.undo()
    }
  })

  test(`another date keeps the prices, a product chosen then takes the price of that date, ${width} px wide`, async ({
    app,
    browser,
  }) => {
    const o = await goods(app)
    const { context, page } = await opened(app, browser, width)
    const date = page.locator('main input[data-field="date"]')
    /** Ціна рядка; на телефоні відкрито лише один рядок, тож спершу він. */
    const priceOf = async (line: number, value: string) => {
      const price = cell(page, "Price", line)
      if (!(await price.isVisible()))
        await page
          .locator("[data-line-toggle]")
          .nth(line - 1)
          .click()
      await expect(price).toHaveValue(value)
      return price
    }
    try {
      await page.goto(`${app.origin}/goods-issues/new`)
      await page.waitForSelector("html[data-hydrated]")
      for (const [i, product] of [o.bolt, o.nut].entries()) {
        await page.locator('[data-do="addLine"]').click()
        await choose(page, product, i + 1)
        await cell(page, "Quantity", i + 1).fill("2")
        await page.keyboard.press("Tab")
      }
      await priceOf(1, "12.50")
      await priceOf(2, "40.00")
      await date.fill("2026-01-20")
      await page.keyboard.press("Tab")
      await choose(page, o.bolt, 2)
      await priceOf(2, "10.00")
      await priceOf(1, "12.50")
      await expect(total(page)).toHaveText("45.00")

      await button(page, "Save").click()
      await expect(page).toHaveURL(/\/goods-issues\/[0-9a-f-]{36}$/)
      expect((await o.linesOf()).map(({ price }) => price).sort()).toEqual([
        "10.00",
        "12.50",
      ])
    } finally {
      await context.close()
      await o.undo()
    }
  })
}
