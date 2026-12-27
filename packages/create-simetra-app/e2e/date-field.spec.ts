// Поле дати на production-збірці: календар у картці, у рядку документа й над
// відбором, телефон. Вікно запису й мова застосунку проти мови браузера —
// `project-timezone.spec.ts`; читання набраного доводять тести `ui/model` і
// `ui/fields`. Тут — справжні фокус, `Esc`, `Tab`, окремий шматок календаря й
// розкладка.
import type { Browser, Page } from "@playwright/test"
import { grantRole, revokeRole } from "../scripts/lib/seed.mts"
import { contextWithCookie } from "./browser"
import { expect, test, type App } from "./fixtures"

// Накладка дає документ із датою в рядках
test.use({ document: true })

const change = (app: App, step: typeof grantRole) =>
  step(
    app.runtimeAdmin.runtime,
    app.runtimeAdmin.claims.sub,
    app.users.b.id,
    "WarehouseKeeper"
  )
test.beforeAll(({ app }) => change(app, grantRole))
test.afterAll(({ app }) => change(app, revokeRole))

const date = (page: Page) => page.locator('main input[data-field="date"]')
const calendar = (page: Page) => page.locator(".simetra-calendar")

async function opened(app: App, browser: Browser, path: string, width = 1280) {
  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  const page = await context.newPage()
  await page.setViewportSize({ width, height: 844 })
  await page.goto(app.origin + path)
  await page.waitForSelector("html[data-hydrated]")
  return { context, page }
}

test("a document: Alt+Down opens the calendar, the day leaves the clock, Esc closes the calendar alone", async ({
  app,
  browser,
}) => {
  const { context, page } = await opened(app, browser, "/goods-receipts/new")
  try {
    await date(page).fill("2026-12-05 14:30")
    await page.keyboard.press("Alt+ArrowDown")
    await expect(calendar(page)).toBeVisible()
    await expect(calendar(page).locator(":focus")).toHaveText("5")
    await page.keyboard.press("Escape")
    await expect(calendar(page)).toHaveCount(0)
    await expect(date(page)).toBeFocused()
    await expect(date(page)).toHaveValue("2026-12-05 14:30")

    await page.keyboard.press("Alt+ArrowDown")
    await expect(calendar(page).locator(":focus")).toHaveText("5")
    await page.keyboard.press("ArrowRight")
    await page.keyboard.press("Enter")
    // День вікна не закриває: далі час і «Done»
    await expect(calendar(page)).toBeVisible()
    await expect(date(page)).toHaveValue("2026-12-06 14:30")
    await page.getByRole("button", { name: "Done", exact: true }).click()
    await expect(calendar(page)).toHaveCount(0)
    await expect(date(page)).toBeFocused()
    await page.keyboard.press("Tab")
    await expect(page.locator(":focus")).not.toHaveAttribute(
      "data-action",
      "calendar"
    )
  } finally {
    await context.close()
  }
})

test("one stop of Tab in a line; the calendar in a line and over the filter closes alone", async ({
  app,
  browser,
}) => {
  const { context, page } = await opened(app, browser, "/orders/new")
  try {
    await page.locator('[data-do="addLine"]').click()
    const line = page.locator("[data-line-key]").first()
    const day = line.locator('input[data-field="deliverOn"]')
    const height = async (of: string) =>
      (await line.locator(of).boundingBox())!.height
    expect(await height('input[data-field="deliverOn"]')).toBe(
      await height('input[data-field="note"]')
    )
    await day.focus()
    await page.keyboard.type("20261205")
    await page.keyboard.press("Alt+ArrowDown")
    await expect(calendar(page).locator(":focus")).toHaveText("5")
    await page.keyboard.press("Escape")
    await expect(day).toBeFocused()
    await page.keyboard.press("Tab")
    await expect(line.locator('input[data-field="note"]')).toBeFocused()
    await expect(day).toHaveValue("2026-12-05")

    await page.goto(`${app.origin}/orders`)
    await page.waitForSelector("html[data-hydrated]")
    await page.locator('[data-action="filter"]').click()
    const form = page.locator(".simetra-popover form")
    await expect(form).toBeVisible()
    const bound = form.locator(".simetra-date input").first()
    if ((await bound.count()) === 0) {
      await form.getByRole("combobox").first().click()
      await page.getByRole("option", { name: "Date", exact: true }).click()
      await form.getByRole("combobox").last().click()
      await page.getByRole("option", { name: "Dates" }).click()
    }
    await bound.focus()
    await page.keyboard.press("Alt+ArrowDown")
    await expect(calendar(page).locator(":focus")).toHaveCount(1)
    await page.keyboard.press("Escape")
    await expect(calendar(page)).toHaveCount(0)
    await expect(form).toBeVisible()
    await page.keyboard.press("Alt+ArrowDown")
    await page.keyboard.press("Enter")
    await expect(form).toBeVisible()
    await expect(bound).toHaveValue(/^\d{4}-\d\d-\d\d$/)
  } finally {
    await context.close()
  }
})

test("a phone: digits alone, the size of the field and of a day, the calendar inside the screen", async ({
  app,
  browser,
}) => {
  const { context, page } = await opened(
    app,
    browser,
    "/goods-receipts/new",
    390
  )
  try {
    await expect(date(page)).toHaveAttribute("inputmode", "numeric")
    await expect(date(page)).toHaveAttribute("placeholder", "YYYY-MM-DD hh:mm")
    expect(
      await date(page).evaluate((node) => getComputedStyle(node).fontSize)
    ).toBe("16px")
    expect((await date(page).boundingBox())!.height).toBeGreaterThanOrEqual(44)
    // Новий документ відкривається з сьогоднішнім днем
    await date(page).fill("")
    await date(page).pressSequentially("202612051430")
    await date(page).blur()
    await expect(date(page)).toHaveValue("2026-12-05 14:30")
    const button = page
      .locator('main .simetra-date [data-action="calendar"]')
      .first()
    expect((await button.boundingBox())!.width).toBeGreaterThanOrEqual(40)
    await button.click()
    const box = (await calendar(page).boundingBox())!
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(390)
    // Вікно — за вмістом, а не завширшки зі звичайний поповер
    const popup = (await page.locator(".simetra-popover").boundingBox())!
    expect(popup.width - box.width).toBeLessThan(40)
    const day = calendar(page).getByText("6", { exact: true }).first()
    expect((await day.boundingBox())!.width).toBeGreaterThanOrEqual(40)
    await day.click()
    await expect(date(page)).toHaveValue("2026-12-06 14:30")
    const time = page.getByRole("textbox", { name: "Time", exact: true })
    const done = page.getByRole("button", { name: "Done", exact: true })
    for (const target of [time, done]) {
      const area = (await target.boundingBox())!
      expect(area.height).toBeGreaterThanOrEqual(40)
      expect(area.x + area.width).toBeLessThanOrEqual(390)
    }
    await done.click()
    await expect(calendar(page)).toHaveCount(0)
  } finally {
    await context.close()
  }
})
