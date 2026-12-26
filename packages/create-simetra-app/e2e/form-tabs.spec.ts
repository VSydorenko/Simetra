// Картка за оголошеною формою на production-збірці шаблону. Правила вкладок і
// позначок доводять тести `ui`; тут — те, чого jsdom не бачить: недописана дата
// в рідному полі, фокус у вкладці, яка щойно була закрита, і гідратація.
import { grantRole, revokeRole } from "../scripts/lib/seed.mts"
import { contextWithCookie } from "./browser"
import { expect, test, type App } from "./fixtures"

// Застосунок один на воркер: право на накладні B має лише на час цього файлу
const change = (app: App, step: typeof grantRole) =>
  step(
    app.runtimeAdmin.runtime,
    app.runtimeAdmin.claims.sub,
    app.users.b.id,
    "WarehouseKeeper"
  )
test.beforeAll(({ app }) => change(app, grantRole))
test.afterAll(({ app }) => change(app, revokeRole))

const NAME = "Tabs client"

test("a client's tabs keep the input, and a refused save opens the tab with the field", async ({
  app,
  browser,
}) => {
  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  try {
    const page = await context.newPage()
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    page.on("console", (message) => {
      if (/hydrat|recoverable render error/i.test(message.text()))
        errors.push(message.text())
    })
    const tab = (name: string | RegExp) => page.getByRole("tab", { name })
    const save = page.getByRole("button", { name: "Save", exact: true })
    const description = page.locator('[data-field="description"]')
    const phone = page.getByRole("textbox", { name: /phone 1$/i })

    await page.goto(`${app.origin}/clients/new`)
    await page.waitForSelector("html[data-hydrated]")
    await description.fill(NAME)
    await tab("Contacts").click()
    await expect(description).toBeHidden()
    await page.getByRole("button", { name: "Add a line" }).click()
    await page.getByRole("textbox", { name: /name 1$/i }).fill("Ann")
    await phone.fill("101")
    await save.click()
    // Картка запису відкриває ту саму вкладку, де людина була
    await expect(page).toHaveURL(/\/clients\/[0-9a-f-]{36}$/)
    await expect(tab("Contacts")).toHaveAttribute("aria-selected", "true")
    await expect(phone).toHaveValue("101")

    // Порожня назва на закритій вкладці: відмова відкриває її й веде туди фокус
    await tab("Main").click()
    await description.fill("")
    await tab("Contacts").click()
    await phone.fill("202")
    await save.click()
    await expect(tab("Main")).toHaveAttribute("aria-selected", "true")
    await expect(description).toBeFocused()
    await tab("Contacts").click()
    await expect(tab(/^Main\b.*needs a correction$/)).toBeVisible()
    await expect(phone).toHaveValue("202")

    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 })
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth
        )
      ).toBe(true)
    }
    expect(errors).toEqual([])
  } finally {
    await context.close()
    // Інші сценарії бачать рівно `B_ROWS` клієнтів B
    await app.query("DELETE FROM app.client WHERE description = $1", [NAME])
  }
})

const NOTE = "Half-typed date"

test("a half-typed date survives the movements tab", async ({
  app,
  browser,
}) => {
  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  try {
    const page = await context.newPage()
    await page.goto(`${app.origin}/goods-receipts/new`)
    await page.waitForSelector("html[data-hydrated]")
    const date = page.locator('[data-field="date"]')
    await date.fill("2026-12-20T10:00")
    await page.locator('[data-field="comment"]').fill(NOTE)
    await page.getByRole("button", { name: "Save", exact: true }).click()
    await expect(page).toHaveURL(/\/goods-receipts\/[0-9a-f-]{36}$/)

    // Стерта лише перша частина: значення немає, а решту дати поле тримає
    const halfTyped = () =>
      date.evaluate((field) => (field as HTMLInputElement).validity.badInput)
    await date.focus()
    await page.keyboard.press("Backspace")
    await expect.poll(halfTyped).toBe(true)
    await page.getByRole("tab", { name: "Movements" }).click()
    await expect(
      page.locator('[data-hint="movements-not-posted"]')
    ).toBeVisible()
    await page.getByRole("tab", { name: /^Main/ }).click()
    expect(await halfTyped()).toBe(true)
  } finally {
    await context.close()
    await app.query("DELETE FROM app.goods_receipt WHERE comment = $1", [NOTE])
  }
})
