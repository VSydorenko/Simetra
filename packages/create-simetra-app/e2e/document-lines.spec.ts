// Новий документ із рядками на накладці `document`, production-збірка, лише
// справжня клавіатура: порядок Tab, фокус на пересунутій кнопці й повтор запису,
// чия відповідь не дійшла, jsdom не доводить. Суб'єкт — B.
import type { Page, Request } from "@playwright/test"
import { contextWithCookie } from "./browser"
import { expect, test, type App } from "./fixtures"
import { decodeResponse } from "./serialization"

test.use({ document: true })

/** Де фокус: `<рядок>.<поле чи дія>`, поза рядками — поле, дія чи напис. */
const focused = (page: Page) =>
  page.evaluate(() => {
    const active = document.activeElement
    if (active === null || active === document.body) return "body"
    const marked = active.closest<HTMLElement>(
      "[data-field], [data-do], [data-action]"
    )
    const name =
      marked?.dataset.field ??
      marked?.dataset.do ??
      marked?.dataset.action ??
      active.textContent?.trim() ??
      ""
    const row = active.closest("[data-line-key]")
    return row === null
      ? name
      : `${[...row.parentElement!.children].indexOf(row)}.${name}`
  })

async function tabTo(page: Page, where: string): Promise<void> {
  const passed: string[] = []
  for (let i = 0; i < 80; i++) {
    await page.keyboard.press("Tab")
    const now = await focused(page)
    if (now === where) return
    passed.push(now)
  }
  throw new Error(`Tab does not reach ${where}: ${passed.join(" → ")}`)
}

const expectFocus = (page: Page, where: string) =>
  expect.poll(() => focused(page)).toBe(where)

/** Вибір у полі посилання, де стоїть фокус. */
async function pick(page: Page, name: string): Promise<void> {
  await page.keyboard.type(name)
  await expect(page.getByRole("option", { name, exact: true })).toBeVisible()
  await page.keyboard.press("ArrowDown")
  await page.keyboard.press("Enter")
  await expect(page.locator(":focus")).toHaveValue(name)
}

/** Список, «Створити» і шапка — з клавіатури. */
async function openNew(page: Page, app: App, comment: string): Promise<void> {
  await page.goto(`${app.origin}/orders`)
  await page.waitForSelector("html[data-hydrated]")
  await tabTo(page, "create")
  await page.keyboard.press("Enter")
  await expect(page).toHaveURL(`${app.origin}/orders/new`)
  await tabTo(page, "date")
  await page.keyboard.type("2026-12-25 09:00")
  await tabTo(page, "client")
  await pick(page, "B-only 1")
  await tabTo(page, "comment")
  await page.keyboard.type(comment)
}

/** «Додати рядок» і вибір товару в ньому. */
async function addLine(
  page: Page,
  place: number,
  product: string
): Promise<void> {
  await tabTo(page, "addLine")
  await page.keyboard.press("Enter")
  await expectFocus(page, `${place}.product`)
  await pick(page, product)
}

const orders = (app: App, comment: string) =>
  app.query<{ id: string; number: string; client: string }>(
    'SELECT o.id, o.number, c.description AS client FROM app."order" o LEFT JOIN app.client c ON c.id = o.client_id WHERE o.comment = $1',
    [comment]
  )

const linesOf = (app: App, comment: string) =>
  app.query<{ id: string; product: string; quantity: number }>(
    'SELECT l.id, p.description AS product, l.quantity::float8 AS quantity FROM app.order_lines l JOIN app."order" o ON o.id = l.parent_id LEFT JOIN app.product p ON p.id = l.product_id WHERE o.comment = $1 ORDER BY l.line_number',
    [comment]
  )

const SAVED = /\/orders\/[0-9a-f-]{36}$/

const isRun = (request: Request): boolean => {
  const { t } = JSON.parse(request.postData() ?? "{}") as { t?: unknown }
  const { data } = decodeResponse(JSON.stringify(t)) as {
    data: { request: { type: string } }
  }
  return data.request.type === "run"
}

async function pageOfB(app: App, browser: import("@playwright/test").Browser) {
  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  return { context, page: await context.newPage() }
}

test("keyboard only: two lines, moved, a third removed, saved and shown by name", async ({
  app,
  browser,
}) => {
  const COMMENT = "by keyboard"
  const { context, page } = await pageOfB(app, browser)
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  page.on("console", (message) => {
    if (message.text().includes("recoverable render error"))
      errors.push(message.text())
  })
  try {
    await openNew(page, app, COMMENT)
    await addLine(page, 0, "Product 1")
    await tabTo(page, "0.quantity")
    await expect(page.locator(":focus")).toHaveValue("1.000")
    await page.keyboard.press("Enter")
    await expectFocus(page, "1.product")
    await pick(page, "Product 2")
    // Сховане для диктора під датою останнього рядка рамки не розтягує
    expect(
      await page
        .locator(".simetra-card__table-box")
        .evaluate((box) => box.scrollHeight - box.clientHeight)
    ).toBe(0)
    await tabTo(page, "1.quantity")
    await page.keyboard.type("2.5")
    await expect(page.locator(":focus")).toHaveValue("2.5")

    await tabTo(page, "1.more")
    await page.keyboard.press("Enter")
    await expectFocus(page, "lineUp")
    await page.keyboard.press("Enter")
    await expectFocus(page, "0.more")

    await addLine(page, 2, "Product 3")
    await tabTo(page, "2.more")
    await page.keyboard.press("Enter")
    await expectFocus(page, "lineUp")
    await page.keyboard.press("End")
    await expectFocus(page, "removeLine")
    await page.keyboard.press("Enter")
    await expectFocus(page, "1.more")

    await tabTo(page, "Save")
    await page.keyboard.press("Enter")
    await expect(page).toHaveURL(SAVED)

    const [order, ...more] = await orders(app, COMMENT)
    expect(more).toEqual([])
    expect(order).toMatchObject({ client: "B-only 1" })
    expect(await linesOf(app, COMMENT)).toMatchObject([
      { product: "Product 2", quantity: 2.5 },
      { product: "Product 1", quantity: 1 },
    ])
    // Рядки збереженого документа теж правляться: назва — у полі
    const products = page.locator(
      '[data-section="lines"] tbody input[data-field="product"]'
    )
    await expect(products).toHaveCount(2)
    await expect(products.nth(0)).toHaveValue("Product 2")
    await expect(products.nth(1)).toHaveValue("Product 1")

    await page.goto(`${app.origin}/orders`)
    await expect(page.locator(`[data-row-key="${order!.id}"]`)).toContainText(
      order!.number
    )
    expect(errors).toEqual([])
  } finally {
    await context.close()
  }
})

test("the answer is lost after the write: one document, every line once, its card opens", async ({
  app,
  browser,
}) => {
  const COMMENT = "lost answer"
  const { context, page } = await pageOfB(app, browser)
  let lost = 0
  try {
    await page.route(
      `**/_serverFn/${app.functionId("dataFn")}`,
      async (route) => {
        if (lost > 0 || !isRun(route.request())) return route.continue()
        lost++
        await route.fetch()
        await route.abort("connectionreset")
      }
    )
    await openNew(page, app, COMMENT)
    await addLine(page, 0, "Product 1")
    await addLine(page, 1, "Product 2")
    await tabTo(page, "Save")
    await page.keyboard.press("Enter")
    await expect(page).toHaveURL(SAVED)
    expect(lost).toBe(1)
    expect(await orders(app, COMMENT)).toHaveLength(1)
    expect(await linesOf(app, COMMENT)).toMatchObject([
      { product: "Product 1" },
      { product: "Product 2" },
    ])
  } finally {
    await context.close()
  }
})

// Перевірка форми запису ще не бачить, а він доходить до сервера, поки людина
// тисне «Зберегти» вдруге: лише так повтор іде до сервера, що вже має документ.
test("the first save arrives late and is repeated: one document, every line once", async ({
  app,
  browser,
}) => {
  const COMMENT = "late and repeated"
  const { context, page } = await pageOfB(app, browser)
  const runs: Request[] = []
  try {
    await page.route(
      `**/_serverFn/${app.functionId("dataFn")}`,
      async (route) => {
        if (!isRun(route.request())) return route.continue()
        runs.push(route.request())
        return runs.length === 1
          ? route.abort("connectionreset")
          : route.continue()
      }
    )
    await openNew(page, app, COMMENT)
    await addLine(page, 0, "Product 1")
    await addLine(page, 1, "Product 2")
    await tabTo(page, "Save")
    await page.keyboard.press("Enter")
    await expect.poll(() => runs.length).toBe(1)
    // Перевірка скінчилась: рядки знову вводяться, введене на місці
    await expect(page.locator('[data-do="addLine"]')).toBeVisible()
    await expect(
      page.locator('[data-section="lines"] input[data-field="product"]')
    ).toHaveCount(2)
    expect(await orders(app, COMMENT)).toEqual([])

    const [first] = runs
    const late = await page.request.fetch(first!.url(), {
      method: first!.method(),
      headers: await first!.allHeaders(),
      data: first!.postData()!,
    })
    expect(late.status()).toBe(200)
    const written = await linesOf(app, COMMENT)
    expect(written).toMatchObject([
      { product: "Product 1" },
      { product: "Product 2" },
    ])

    await tabTo(page, "Save")
    await page.keyboard.press("Enter")
    await expect(page).toHaveURL(SAVED)
    expect(runs).toHaveLength(2)
    expect(await orders(app, COMMENT)).toHaveLength(1)
    expect(await linesOf(app, COMMENT)).toEqual(written)
  } finally {
    await context.close()
  }
})

test("a hidden column with an unfinished date stays last until the date is done", async ({
  app,
  browser,
}) => {
  const { context, page } = await pageOfB(app, browser)
  try {
    await page.goto(`${app.origin}/orders/new`)
    await page.waitForSelector("html[data-hydrated]")
    await page.locator('[data-do="addLine"]').click()
    const lines = page.locator('[data-section="lines"]')
    const columns = () =>
      lines
        .locator("th[data-column]")
        .evaluateAll((cells) =>
          cells.map((cell) => (cell as HTMLElement).dataset.column)
        )
    const usual = await columns()
    expect(usual.at(-1)).not.toBe("deliverOn")
    const date = lines.locator('input[data-field="deliverOn"]')
    await date.fill("2026-12-")
    await date.press("Tab")

    const widths = () =>
      lines
        .locator("th[data-column]")
        .evaluateAll((cells) =>
          cells.map((cell) => cell.getBoundingClientRect().width)
        )
    const before = await widths()
    await page.getByRole("button", { name: "Settings…" }).click()
    const settings = page.getByRole("dialog", { name: "Settings: Lines" })
    // Кінець таблиці виходить з-під вікна, а колонки лишаються своєї ширини
    const edge = (await settings.boundingBox())!.x
    const lastEnd = await lines
      .locator("th[data-column]")
      .last()
      .evaluate((cell) => {
        cell.closest(".simetra-card__table-box")!.scrollLeft = 10_000
        return cell.getBoundingClientRect().right
      })
    expect(lastEnd).toBeLessThanOrEqual(edge)
    expect(await widths()).toEqual(before)
    await settings.getByRole("checkbox", { name: "Deliver on" }).click()
    await page.keyboard.press("Escape")
    const rest = usual.filter((name) => name !== "deliverOn")
    await expect.poll(columns).toEqual([...rest, "deliverOn"])
    await expect(date).toHaveValue("2026-12-")

    await date.fill("2026-12-25")
    await lines.locator('input[data-field="quantity"]').focus()
    await expect.poll(columns).toEqual(rest)
  } finally {
    await context.close()
    await app.query(
      "DELETE FROM app.personal_variants WHERE document_kind = 'cardVariant'"
    )
  }
})

test("one settings window for two tables of a page; it closes without a jump", async ({
  app,
  browser,
}) => {
  const { context, page } = await pageOfB(app, browser)
  page.setDefaultTimeout(10_000)
  try {
    await page.setViewportSize({ width: 1440, height: 600 })
    await page.goto(`${app.origin}/two-lists`)
    await page.waitForSelector("html[data-hydrated]")
    const buttons = page.getByRole("button", { name: "Settings…" })
    const windows = page.getByRole("dialog")
    await buttons.first().click()
    await expect(windows).toHaveAccessibleName("Settings: Products")
    // Друга таблиця нижче за екран: до неї гортають, вікно стоїть
    await buttons.last().scrollIntoViewIfNeeded()
    await buttons.last().focus()
    // Кожен кадр зміни таблиці: вікно стоїть на своєму місці й не зникає
    await page.evaluate(() => {
      const seen: (number | null)[] = []
      Object.assign(window, { seen })
      const step = () => {
        const shown = document.querySelector('[role="dialog"]')
        seen.push(shown && shown.getBoundingClientRect().left)
        if (seen.length < 30) requestAnimationFrame(step)
      }
      requestAnimationFrame(step)
    })
    await page.keyboard.press("Enter")
    await expect(windows).toHaveCount(1)
    await expect(windows).toHaveAccessibleName("Settings: Clients")
    await expect(windows.getByRole("searchbox")).toBeFocused()
    const seen = () =>
      page.evaluate(() => (window as unknown as { seen: number[] }).seen)
    await expect.poll(async () => (await seen()).length).toBe(30)
    expect(new Set(await seen())).toEqual(new Set([720]))

    const place = () =>
      page.evaluate(() => [
        window.scrollY,
        ...[...document.querySelectorAll("[data-scroll]")].map(
          (area) => area.scrollTop
        ),
      ])
    const before = await place()
    await windows.getByRole("button", { name: "Done" }).click()
    await expect(windows).toHaveCount(0)
    await expect(buttons.last()).toBeFocused()
    expect(await place()).toEqual(before)
  } finally {
    await context.close()
  }
})

test("Esc in a cell of a card in a window closes the settings over it, and the cell keeps what is typed", async ({
  app,
  browser,
}) => {
  const { context, page } = await pageOfB(app, browser)
  page.setDefaultTimeout(10_000)
  try {
    await page.goto(`${app.origin}/orders/new`)
    await page.waitForSelector("html[data-hydrated]")
    const client = page.getByRole("combobox", { name: "Client" })
    await client.click()
    await page.keyboard.type("Window client")
    await page.getByRole("option", { name: "Create «Window client»" }).click()
    const card = page.getByRole("dialog", { name: "Clients", exact: true })
    await card.getByRole("tab", { name: "Contacts" }).click()
    await card.locator('[data-do="addLine"]').click()
    const cell = card.locator('input[data-field="name"]')
    await cell.fill("Ann")
    await card.getByRole("button", { name: "Settings…" }).click()
    const settings = page.getByRole("dialog", { name: "Settings: Contacts" })
    await expect(settings.getByRole("searchbox")).toBeFocused()
    // `Enter` у пошуку поля рядка не додає
    await page.keyboard.press("Enter")
    await settings.getByRole("button", { name: "Move up: Phone" }).click()
    await cell.focus()
    await page.keyboard.press("Escape")
    await expect(settings).toHaveCount(0)
    await expect(card).toBeVisible()
    await expect(cell).toBeFocused()
    await expect(cell).toHaveValue("Ann")
    await expect(card.locator("[data-line-key]")).toHaveCount(1)
  } finally {
    await context.close()
    await app.query(
      "DELETE FROM app.personal_variants WHERE document_kind = 'cardVariant'"
    )
  }
})
