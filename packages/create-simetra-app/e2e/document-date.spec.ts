// Дата документа на production-збірці: пояс проєкту — Київ, пояс браузера
// далекий від нього. День людина вибирає з клавіатури у вікні, час набирає сама
// або лишає базі. Перший документ дня дає час, від якого рахується другий, тож
// справжній час бази видно без годинника тесту.
import type { Browser, Locator, Page } from "@playwright/test"
import { randomUUID } from "node:crypto"
import { grantRole, revokeRole } from "../scripts/lib/seed.mts"
import { contextWithCookie } from "./browser"
import { expect, test, type App } from "./fixtures"
import { PROJECT_ZONE } from "./moment-overlay"

test.use({ moment: true })

const AUTOMATIC = "Час поставиться автоматично"
const POST = /^(Провести|Зберегти й провести)$/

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
const slot = (page: Page) => page.locator('main [data-field-slot="date"]')
const calendar = (page: Page) => page.locator(".simetra-calendar")
const time = (page: Page) =>
  page.getByRole("textbox", { name: "Час", exact: true })

/** `РРРР-ММ-ДД` у поясі проєкту. */
const dayInProject = (moment: Date): string =>
  new Intl.DateTimeFormat("sv-SE", {
    timeZone: PROJECT_ZONE,
    dateStyle: "short",
  }).format(moment)
/**
 * Пояс браузера, чий день зараз не той, що в проєкті: з 13:00 за Києвом — уже
 * завтра, доти — ще вчора.
 */
const BROWSER_ZONE =
  Number(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: PROJECT_ZONE,
      hour: "2-digit",
      hourCycle: "h23",
    }).format(new Date())
  ) >= 13
    ? "Pacific/Kiritimati"
    : "Pacific/Pago_Pago"
/** День тим записом, який дає поле українською. */
const written = (day: string): string => day.split("-").reverse().join(".")
const before = (day: string): string =>
  new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000)
    .toISOString()
    .slice(0, 10)

/** Місцевий час проєкту, з яким документ лежить у базі. */
async function storedAt(app: App, id: string): Promise<string> {
  const [row] = await app.query<{ at: string; posted: boolean }>(
    `SELECT to_char(date AT TIME ZONE '${PROJECT_ZONE}', 'YYYY-MM-DD HH24:MI:SS.US') AS at, posted FROM app.goods_receipt WHERE id = $1`,
    [id]
  )
  expect(row!.posted).toBe(true)
  return row!.at
}

async function contextOfB(
  app: App,
  browser: Browser,
  width: number,
  javaScriptEnabled = true
) {
  const context = await contextWithCookie(browser, app, app.users.b.cookie, {
    timezoneId: BROWSER_ZONE,
    javaScriptEnabled,
  })
  const page = await context.newPage()
  await page.setViewportSize({ width, height: 844 })
  return { context, page }
}

/** Помилки сторінки й гідратації, які вона сказала. */
function errorsOf(page: Page): string[] {
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  page.on("console", (message) => {
    if (/hydrat|recoverable render error/i.test(message.text()))
      errors.push(message.text())
  })
  return errors
}

async function open(page: Page, app: App, path: string): Promise<void> {
  await page.goto(app.origin + path)
  await page.waitForSelector("html[data-hydrated]")
}

/** Сторінка й відкрита панель не гортаються вбік. */
async function expectNoSideScroll(page: Page): Promise<void> {
  const excess = await page.evaluate(() =>
    Math.max(
      ...[
        document.documentElement,
        ...document.querySelectorAll('[role="dialog"]'),
      ].map((node) => node.scrollWidth - node.clientWidth)
    )
  )
  expect(excess).toBe(0)
}

/** `Alt+↓`, попередній день стрілкою, `Enter`; вікно лишається. */
async function pickYesterday(page: Page, today: string): Promise<void> {
  await date(page).focus()
  await page.keyboard.press("Alt+ArrowDown")
  await expect(calendar(page).locator(":focus")).toHaveText(
    String(Number(today.slice(8)))
  )
  await page.keyboard.press("ArrowLeft")
  await page.keyboard.press("Enter")
  await expect(date(page)).toHaveValue(written(before(today)))
  await expect(calendar(page)).toBeVisible()
}

/** «Провести» з клавіатури; повертає id записаного документа. */
async function post(page: Page): Promise<string> {
  const button = page.getByRole("button", { name: POST })
  await button.focus()
  await page.keyboard.press("Enter")
  await expect(page).toHaveURL(/\/goods-receipts\/[0-9a-f-]{36}$/)
  await expect(page.locator('[data-hint="posted"]')).toBeVisible()
  return page.url().split("/").at(-1)!
}

test("a document: the day in the popup, the time typed or left to the database, F5", async ({
  app,
  browser,
}) => {
  const today = dayInProject(new Date())
  const yesterday = before(today)
  const server = await contextOfB(app, browser, 1280, false)
  const wide = await contextOfB(app, browser, 1280)
  const phone = await contextOfB(app, browser, 390)
  try {
    await server.page.goto(`${app.origin}/goods-receipts/new`)
    await expect(date(server.page)).toHaveValue(written(today))

    const page = wide.page
    const errors = errorsOf(page)
    await open(page, app, "/goods-receipts/new")
    // День браузера справді інший
    expect(
      await page.evaluate(() => new Date().toLocaleDateString("sv-SE"))
    ).not.toBe(today)
    // Перший кадр має день сервера, а не пояса браузера
    await expect(date(page)).toHaveValue(written(today))
    await expect(slot(page)).toContainText(AUTOMATIC)

    // Чернетка з набраним не переживає F5: сторінка питає, а нова знов має
    // сьогодні без часу
    await pickYesterday(page, today)
    await page.keyboard.press("Tab")
    await expect(time(page)).toBeFocused()
    await page.keyboard.type("0915")
    await page.keyboard.press("Enter")
    await expect(calendar(page)).toHaveCount(0)
    await expect(date(page)).toBeFocused()
    await expect(date(page)).toHaveValue(`${written(yesterday)} 09:15`)
    const asked: string[] = []
    page.once("dialog", (dialog) => {
      asked.push(dialog.type())
      void dialog.accept()
    })
    await page.reload()
    await page.waitForSelector("html[data-hydrated]")
    expect(asked).toEqual(["beforeunload"])
    await expect(date(page)).toHaveValue(written(today))

    await pickYesterday(page, today)
    await page.keyboard.press("Tab")
    await expect(time(page)).toBeFocused()
    await page.keyboard.type("0915")
    await page.keyboard.press("Enter")
    await expect(slot(page)).not.toContainText(AUTOMATIC)
    const first = await post(page)
    await expect(date(page)).toHaveValue(`${written(yesterday)} 09:15`)
    expect(await storedAt(app, first)).toBe(`${yesterday} 09:15:00.000000`)
    await page.reload()
    await page.waitForSelector("html[data-hydrated]")
    await expect(date(page)).toHaveValue(`${written(yesterday)} 09:15`)
    await expect(page.locator('[data-hint="posted"]')).toBeVisible()

    // Телефон, той самий день без часу: хвилина після першого документа
    const narrow = phone.page
    const phoneErrors = errorsOf(narrow)
    await open(narrow, app, "/goods-receipts/new")
    await expectNoSideScroll(narrow)
    await pickYesterday(narrow, today)
    await expectNoSideScroll(narrow)
    const popup = (await narrow.locator(".simetra-popover").boundingBox())!
    expect(popup.x).toBeGreaterThanOrEqual(0)
    expect(popup.x + popup.width).toBeLessThanOrEqual(390)
    await narrow.keyboard.press("Tab")
    await expect(time(narrow)).toBeFocused()
    await narrow.keyboard.press("Enter")
    await expect(calendar(narrow)).toHaveCount(0)
    await expect(slot(narrow)).toContainText(AUTOMATIC)
    const second = await post(narrow)
    await expect(date(narrow)).toHaveValue(`${written(yesterday)} 09:16`)
    await expect(slot(narrow)).not.toContainText(AUTOMATIC)
    expect(await storedAt(app, second)).toBe(`${yesterday} 09:16:00.000000`)
    await narrow.reload()
    await narrow.waitForSelector("html[data-hydrated]")
    await expect(date(narrow)).toHaveValue(`${written(yesterday)} 09:16`)
    await expectNoSideScroll(narrow)
    await open(narrow, app, "/goods-receipts")
    await expect(narrow.locator(`[data-row-key="${second}"]`)).toBeVisible()
    await expectNoSideScroll(narrow)

    expect([...errors, ...phoneErrors]).toEqual([])
  } finally {
    for (const { context } of [server, wide, phone]) await context.close()
  }
})

test("Esc in the time of the popup closes the popup alone, on a page and in a panel", async ({
  app,
  browser,
}) => {
  const { runtime, claims } = app.runtimeAdmin
  const owner = randomUUID()
  const contract = randomUUID()
  await runtime.run(claims, {
    action: "create",
    object: { kind: "Catalog", name: "Client" },
    id: owner,
    values: { description: "Owner of a panel" },
  })
  await runtime.run(claims, {
    action: "create",
    object: { kind: "Catalog", name: "Contract" },
    id: contract,
    values: { description: "A panel", owner },
  })
  const { context, page } = await contextOfB(app, browser, 1280)
  try {
    const escape = async (field: Locator) => {
      await field.focus()
      await page.keyboard.press("Alt+ArrowDown")
      await expect(calendar(page).locator(":focus")).toHaveCount(1)
      await page.keyboard.press("Tab")
      await expect(time(page)).toBeFocused()
      await page.keyboard.press("Escape")
      await expect(calendar(page)).toHaveCount(0)
      await expect(field).toBeFocused()
    }

    await open(page, app, "/goods-receipts/new")
    await escape(date(page))
    await expect(page).toHaveURL(`${app.origin}/goods-receipts/new`)

    await open(page, app, "/contracts")
    // Середина рядка вже під панеллю: натискають видиму частину
    await page
      .locator(`[data-row-key="${contract}"]`)
      .click({ position: { x: 60, y: 12 }, timeout: 10_000 })
    const panel = page.getByRole("dialog", { name: "Договори" })
    await escape(panel.locator('input[data-field="dueAt"]'))
    await expect(panel).toBeVisible()
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(panel).toBeVisible()
    await expectNoSideScroll(page)
  } finally {
    await context.close()
  }
})
