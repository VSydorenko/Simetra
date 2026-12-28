// Форма запису регістра на production-збірці шаблону, 1280 і 390 px. Стани
// форми й права доводять тести `ui`; тут — те, чого вони не бачать: справжні
// база, ключ, обмеження, чужий запис командою і «Назад» браузера.
import { randomUUID } from "node:crypto"
import type { Browser, Page } from "@playwright/test"
import { grantRole, revokeRole } from "../scripts/lib/seed.mts"
import { contextWithCookie } from "./browser"
import { expect, test, type App } from "./fixtures"

const ROLE = "WarehouseKeeper"
const WIDTHS = [1280, 390] as const
const REGISTER = {
  kind: "InformationRegister",
  name: "ProductPrices",
} as const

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
const form = (page: Page) =>
  page.getByRole("dialog", { name: "Product prices" })
const question = (page: Page) => page.getByRole("alertdialog")
const priceOf = (page: Page) =>
  form(page).getByRole("textbox", { name: "Price" })
const dateOf = (page: Page) => form(page).locator(".simetra-date input").first()
const save = (page: Page) =>
  form(page).getByRole("button", { name: "Save", exact: true })

async function enterDate(page: Page, date: string) {
  await dateOf(page).fill(date)
  await dateOf(page).press("Enter")
}

async function openRecord(page: Page, text: string) {
  await rows(page).filter({ hasText: text }).locator("[role=row]").click()
  await expect(form(page)).toBeVisible()
}

/** Записи товару так, як їх тримає база. */
const stored = (app: App, product: string) =>
  app.query<{ period: string; price: string }>(
    `SELECT to_char(period AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS period,
       price::text AS price
     FROM app.product_prices WHERE product_id = $1 ORDER BY period`,
    [product]
  )

/** Ціна командою іншого користувача, повз сторінку. */
const writeByAdmin = (
  app: App,
  product: string,
  date: string,
  price: string
) => {
  const { runtime, claims } = app.runtimeAdmin
  return runtime.run(claims, {
    action: "write",
    object: REGISTER,
    mode: "merge",
    filter: { product, period: `${date}T00:00:00Z` },
    records: [{ price }],
  })
}

interface Stand {
  page: Page
  product: string
  name: string
  /** Екран регістра з відбором за товаром тесту. */
  open(): Promise<void>
}

/** Свій товар і вкладка користувача B; за собою прибирає і те, і те. */
async function withProduct(
  app: App,
  browser: Browser,
  width: number,
  run: (stand: Stand) => Promise<void>
) {
  const { runtime, claims } = app.runtimeAdmin
  const product = randomUUID()
  const name = `Recorded ${product.slice(0, 8)}`
  await runtime.run(claims, {
    action: "create",
    object: { kind: "Catalog", name: "Product" },
    id: product,
    values: { description: name },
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
    await page.setViewportSize({ width, height: 844 })
    const filter = encodeURIComponent(
      JSON.stringify({ product: { in: [product] } })
    )
    await run({
      ...{ page, product, name },
      async open() {
        await page.goto(
          `${app.origin}/registers/product-prices?filter=${filter}`
        )
        await page.waitForSelector("html[data-hydrated]")
        await expect(page.locator("[data-region=register]")).toHaveAttribute(
          "data-view-state",
          "ready"
        )
      },
    })
    expect(errors).toEqual([])
  } finally {
    await context.close()
    await app.query("DELETE FROM app.product_prices WHERE product_id = $1", [
      product,
    ])
    await app.query("DELETE FROM app.product WHERE id = $1", [product])
  }
}

for (const width of WIDTHS) {
  test.describe(`at ${width} px`, () => {
    test("a person adds a price, changes it and its date, and deletes it", async ({
      app,
      browser,
    }) => {
      await withProduct(app, browser, width, async (stand) => {
        const { page, product, name } = stand
        // Без відбору: товар людина обирає у формі сама
        await page.goto(`${app.origin}/registers/product-prices`)
        await page.waitForSelector("html[data-hydrated]")
        const mine = rows(page).filter({ hasText: name })

        await page.getByRole("button", { name: "Add", exact: true }).click()
        const field = form(page).getByRole("combobox", { name: "Product" })
        await field.fill(name)
        await page.getByRole("option", { name, exact: true }).click()
        await enterDate(page, "2026-03-10")
        await priceOf(page).fill("10")
        await save(page).click()
        await expect(form(page)).toHaveCount(0)
        await expect(mine).toHaveCount(1)
        await expect(mine).toContainText("10.00")

        await page.reload()
        await page.waitForSelector("html[data-hydrated]")
        await expect(mine).toContainText("10.00")

        await openRecord(page, name)
        await expect(priceOf(page)).toHaveValue("10.00")
        await priceOf(page).fill("12.50")
        await save(page).click()
        await expect(form(page)).toHaveCount(0)
        await expect(mine).toContainText("12.50")
        expect(await stored(app, product)).toEqual([
          { period: "2026-03-10", price: "12.50" },
        ])

        const before = await mine.textContent()
        await openRecord(page, name)
        await expect(priceOf(page)).toHaveValue("12.50")
        await enterDate(page, "2026-04-15")
        await save(page).click()
        await expect(form(page)).toHaveCount(0)
        // Один рядок і вже не той: старої дати немає
        await expect(mine).toHaveCount(1)
        await expect(mine).not.toHaveText(before!)
        expect(await stored(app, product)).toEqual([
          { period: "2026-04-15", price: "12.50" },
        ])

        await openRecord(page, name)
        await expect(priceOf(page)).toHaveValue("12.50")
        await form(page)
          .getByRole("button", { name: "Delete", exact: true })
          .click()
        await expect(question(page)).toContainText(name)
        // Дату питання каже так само, як рядок
        const date = (await mine.locator("[role=row]").innerText()).match(
          /[^\n\t]*2026[^\n\t]*/
        )?.[0]
        expect(date).toBeDefined()
        await expect(question(page)).toContainText(date!.trim())
        await expect(question(page)).toContainText("12.50")
        await question(page)
          .getByRole("button", { name: "Delete", exact: true })
          .click()
        await expect(form(page)).toHaveCount(0)
        await expect(mine).toHaveCount(0)
        expect(await stored(app, product)).toEqual([])
      })
    })

    test("adding on a taken date offers to open the record that has it", async ({
      app,
      browser,
    }) => {
      await withProduct(app, browser, width, async (stand) => {
        const { page, product } = stand
        await writeByAdmin(app, product, "2026-03-10", "10")
        await stand.open()

        await page.getByRole("button", { name: "Add", exact: true }).click()
        await enterDate(page, "2026-03-10")
        await priceOf(page).fill("77")
        await save(page).click()
        await expect(form(page)).toContainText(
          "There is already a record for this date"
        )
        await form(page).getByRole("button", { name: "Open it" }).click()
        // Набране пропало б, тож спершу питає
        await question(page).getByRole("button", { name: "Leave" }).click()
        await expect(question(page)).toHaveCount(0)
        await expect(priceOf(page)).toHaveValue("10.00")
        await expect(
          form(page).getByRole("button", { name: "Delete", exact: true })
        ).toBeVisible()
        expect(await stored(app, product)).toEqual([
          { period: "2026-03-10", price: "10.00" },
        ])
      })
    })

    for (const [choice, price] of [
      ["Keep mine", "15.00"],
      ["Take theirs", "99.00"],
    ] as const)
      test(`someone else's change: ${choice}`, async ({ app, browser }) => {
        await withProduct(app, browser, width, async (stand) => {
          const { page, product, name } = stand
          await writeByAdmin(app, product, "2026-03-10", "10")
          await stand.open()
          await openRecord(page, name)
          await expect(priceOf(page)).toHaveValue("10.00")
          await priceOf(page).fill("15")
          await writeByAdmin(app, product, "2026-03-10", "99")
          await save(page).click()

          await expect(form(page)).toContainText(
            "Someone else changed the record"
          )
          // Видно обидві: набрану в полі й чужу поруч
          await expect(priceOf(page)).toHaveValue(/^15(\.00)?$/)
          await expect(form(page).locator("[data-server=price]")).toContainText(
            "99.00"
          )
          expect(await stored(app, product)).toEqual([
            { period: "2026-03-10", price: "99.00" },
          ])

          await form(page).getByRole("button", { name: choice }).click()
          if (choice === "Keep mine") await expect(form(page)).toHaveCount(0)
          else {
            await expect(priceOf(page)).toHaveValue("99.00")
            await expect(form(page).locator("[data-server=price]")).toHaveCount(
              0
            )
            await expect(form(page)).not.toContainText(
              "Someone else changed the record"
            )
          }
          await expect(rows(page)).toContainText(price)
          expect(await stored(app, product)).toEqual([
            { period: "2026-03-10", price },
          ])
        })
      })

    test("a double press of Save writes one record", async ({
      app,
      browser,
    }) => {
      await withProduct(app, browser, width, async (stand) => {
        const { page, product } = stand
        await stand.open()
        await page.getByRole("button", { name: "Add", exact: true }).click()
        await enterDate(page, "2026-03-10")
        await priceOf(page).fill("10")
        // Один запис у базі дав би й ключ: тому рахуємо самі спроби запису
        let writes = 0
        page.on("request", (request) => {
          if (
            request.url().includes(app.functionId("dataFn")) &&
            request.postData()?.includes("merge")
          )
            writes += 1
        })
        await save(page).dblclick()
        await expect(form(page)).toHaveCount(0)
        await expect(page.locator("[data-hint=created]")).toHaveText(
          "The record is saved"
        )
        await expect(rows(page)).toHaveCount(1)
        expect(writes).toBe(1)
        expect(await stored(app, product)).toEqual([
          { period: "2026-03-10", price: "10.00" },
        ])
      })
    })

    test("a negative price is refused at its field and stays typed", async ({
      app,
      browser,
    }) => {
      await withProduct(app, browser, width, async (stand) => {
        const { page, product } = stand
        await stand.open()
        await page.getByRole("button", { name: "Add", exact: true }).click()
        await enterDate(page, "2026-03-10")
        await priceOf(page).fill("-5")
        await save(page).click()
        const reason = form(page).locator(
          "[data-field-slot=price] [data-field-error]"
        )
        await expect(reason).toBeVisible()
        await expect(priceOf(page)).toHaveValue(/^-5(\.00)?$/)
        await expect(priceOf(page)).toHaveAttribute("aria-invalid", "true")
        expect(await stored(app, product)).toEqual([])
        // Саме причина, а не загальне «порушено правило даних»
        await expect(reason).toContainText("Must be zero or greater.")
      })
    })
  })
}

test("Back closes the form on a narrow screen and asks about typed input", async ({
  app,
  browser,
}) => {
  await withProduct(app, browser, 390, async (stand) => {
    const { page, product, name } = stand
    await writeByAdmin(app, product, "2026-03-10", "10")
    await stand.open()
    const address = page.url()

    await openRecord(page, name)
    await page.goBack()
    await expect(form(page)).toHaveCount(0)
    await expect(page).toHaveURL(address)
    await expect(rows(page)).toHaveCount(1)

    await openRecord(page, name)
    await priceOf(page).fill("15")
    // Сторож повертає запис історії: `goBack` чекав би переходу, якого немає
    await page.evaluate(() => history.back())
    await question(page).getByRole("button", { name: "Stay" }).click()
    await expect(question(page)).toHaveCount(0)
    await expect(priceOf(page)).toHaveValue("15.00")

    await page.evaluate(() => history.back())
    await question(page).getByRole("button", { name: "Leave" }).click()
    await expect(form(page)).toHaveCount(0)
    await expect(page).toHaveURL(address)
    await expect(rows(page)).toContainText("10.00")
    expect(await stored(app, product)).toEqual([
      { period: "2026-03-10", price: "10.00" },
    ])
  })
})
