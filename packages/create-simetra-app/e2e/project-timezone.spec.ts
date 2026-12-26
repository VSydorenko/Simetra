// Дата з часом у поясі проєкту (модель інтерфейсу §5.4) на накладці з
// реквізитом `DateTime`: проєкт у Києві, браузер — у Нью-Йорку. Лише справжній
// браузер знає недописану дату (`validity.badInput`), тож тут вона з
// клавіатури. Суб'єкт — B: його рядків у списку три, і вони перші.
import type { Browser, BrowserContext, Page } from "@playwright/test"
import { contextWithCookie } from "./browser"
import { expect, test, type App } from "./fixtures"
import { PROJECT_ZONE } from "./moment-overlay"

test.use({ moment: true })

const BROWSER_ZONE = "America/New_York"
const SAVE = /Save|Зберегти/
const CANCEL = /Cancel|Скасувати/
const DISCARD = /^(Discard|Відкинути)$/

const card = (id: string) => `/clients/${id}`
const due = (page: Page) => page.locator('input[data-field="dueAt"]')
const description = (page: Page) =>
  page.locator('input[data-field="description"]')
const refusal = (page: Page) =>
  page.locator("[data-field-slot=dueAt] [data-field-error]")
const save = (page: Page) => page.getByRole("button", { name: SAVE })
const cell = (page: Page, id: string) =>
  page.locator(`[data-row-key="${id}"] [data-field="dueAt"]`)
const badInput = (page: Page) =>
  due(page).evaluate((node) => (node as HTMLInputElement).validity.badInput)

/** Рядок B, у якого `due_at` — цей момент. */
async function rowOfB(
  app: App,
  name: string,
  dueAt: string | null
): Promise<string> {
  const [row] = await app.query<{ id: string }>(
    "UPDATE app.client SET due_at = $2 WHERE description = $1 RETURNING id",
    [name, dueAt]
  )
  if (row === undefined) throw new Error(`B has no row "${name}"`)
  return row.id
}

async function stored(app: App, id: string) {
  const [row] = await app.query<{ due: Date | null; description: string }>(
    "SELECT due_at AS due, description FROM app.client WHERE id = $1",
    [id]
  )
  return {
    due: row!.due === null ? null : row!.due.toISOString(),
    description: row!.description,
  }
}

const contextOfB = (app: App, browser: Browser, javaScriptEnabled = true) =>
  contextWithCookie(browser, app, app.users.b.cookie, {
    timezoneId: BROWSER_ZONE,
    javaScriptEnabled,
  })

/** Помилки гідратації, які шаблон пише в консоль (`onRecoverableError`). */
function recoverableErrors(page: Page): string[] {
  const errors: string[] = []
  page.on("console", (message) => {
    if (message.text().includes("recoverable render error"))
      errors.push(message.text())
  })
  return errors
}

async function open(
  context: BrowserContext,
  app: App,
  path: string
): Promise<Page> {
  const page = await context.newPage()
  await page.goto(app.origin + path)
  await page.waitForSelector("html[data-hydrated]")
  return page
}

test("the same date in the server HTML, after hydration, after a save and a reload", async ({
  app,
  browser,
}) => {
  const id = await rowOfB(app, "B-only 0", "2026-12-31T21:30:00Z")
  const server = await contextOfB(app, browser, false)
  const context = await contextOfB(app, browser)
  try {
    const html = await server.newPage()
    await html.goto(app.origin + card(id))
    await expect(due(html)).toHaveValue("2026-12-31T23:30")
    // Пояс браузера сервер не знає: назву додає лише клієнт
    await expect(html.locator("[data-field-slot=dueAt]")).not.toContainText(
      PROJECT_ZONE
    )
    await html.goto(`${app.origin}/clients`)
    await expect(cell(html, id)).toHaveText("31.12.2026 23:30")

    const list = await context.newPage()
    const errors = recoverableErrors(list)
    await list.goto(`${app.origin}/clients`)
    await list.waitForSelector("html[data-hydrated]")
    // Пояс браузера справді інший
    expect(
      await list.evaluate(
        () => Intl.DateTimeFormat().resolvedOptions().timeZone
      )
    ).toBe(BROWSER_ZONE)
    await expect(cell(list, id)).toHaveText("31.12.2026 23:30")
    await list.goto(app.origin + card(id))
    await list.waitForSelector("html[data-hydrated]")
    await expect(due(list)).toHaveValue("2026-12-31T23:30")
    await expect(list.locator("[data-field-slot=dueAt]")).toContainText(
      PROJECT_ZONE
    )

    // 31 грудня за Києвом, а в поясі браузера — ще ранок того ж дня
    await due(list).focus()
    await list.keyboard.type("12302026")
    await list.keyboard.press("Tab")
    await list.keyboard.type("1145PM")
    await expect(due(list)).toHaveValue("2026-12-30T23:45")
    await save(list).click()
    await expect
      .poll(async () => (await stored(app, id)).due)
      .toBe("2026-12-30T21:45:00.000Z")
    // Доки відповідь у дорозі, сторож виходу спинив би перезавантаження
    await expect(list.locator("[data-region=card]")).toHaveAttribute(
      "data-draft",
      "idle"
    )
    await list.reload()
    await list.waitForSelector("html[data-hydrated]")
    await expect(due(list)).toHaveValue("2026-12-30T23:45")
    await html.goto(app.origin + card(id))
    await expect(due(html)).toHaveValue("2026-12-30T23:45")
    expect(errors).toEqual([])
  } finally {
    await server.close()
    await context.close()
  }
})

// Екран входу малюється без сесії й рантайму даних: мову там дає лише корінь.
test("the project language is in the server HTML and in the first frame", async ({
  app,
  browser,
}) => {
  const signedOut = (javaScriptEnabled: boolean) =>
    browser.newContext({ timezoneId: BROWSER_ZONE, javaScriptEnabled })
  const own = [
    await contextOfB(app, browser, false),
    await contextOfB(app, browser),
  ] as const
  const none = [await signedOut(false), await signedOut(true)] as const
  const pages = [
    [none, "/login", "[data-region=login]", "Увійти"],
    [none, "/", "main a[href='/login']", "Увійти"],
    [
      own,
      "/clients",
      ".simetra-frame-menu__sections a[aria-current=page]",
      "Клієнти",
    ],
    [own, "/clients", "[data-region=list]", "Створити"],
    [own, "/no-such-page", "[data-simetra-not-found]", "Такої сторінки немає"],
  ] as const
  try {
    for (const [[server, context], path, region, text] of pages) {
      const html = await server.newPage()
      await html.goto(app.origin + path)
      const page = await context.newPage()
      const errors = recoverableErrors(page)
      await page.goto(app.origin + path)
      await page.waitForSelector("html[data-hydrated]")
      for (const shown of [html, page]) {
        await expect(shown.locator("html")).toHaveAttribute("lang", "uk")
        await expect(shown.locator(region).first()).toContainText(text)
        await expect(shown).toHaveTitle(/Застосунок із шаблону$/)
      }
      expect(errors).toEqual([])
    }
  } finally {
    for (const context of [...own, ...none]) await context.close()
  }
})

test("a control: another date in the server HTML is a hydration error", async ({
  app,
  browser,
}) => {
  await rowOfB(app, "B-only 0", "2026-12-31T21:30:00Z")
  const context = await contextOfB(app, browser)
  try {
    const page = await context.newPage()
    const errors = recoverableErrors(page)
    let changed = 0
    await page.route(`${app.origin}/clients`, async (route) => {
      const response = await route.fetch()
      const body = await response.text()
      const other = body.replace(">31.12.2026 23:30<", ">31.12.2026 16:30<")
      if (other !== body) changed += 1
      await route.fulfill({ response, body: other })
    })
    await page.goto(`${app.origin}/clients`)
    await page.waitForSelector("html[data-hydrated]")
    expect(changed).toBe(1)
    await expect.poll(() => errors.length).toBeGreaterThan(0)
  } finally {
    await context.close()
  }
})

test("a cleared month of a saved date writes nothing and erases nothing", async ({
  app,
  browser,
}) => {
  const id = await rowOfB(app, "B-only 1", "2026-12-31T21:30:00Z")
  const context = await contextOfB(app, browser)
  try {
    const page = await open(context, app, card(id))
    await due(page).focus()
    await page.keyboard.press("Backspace")
    expect(await badInput(page)).toBe(true)
    await expect(refusal(page)).toBeVisible()
    await expect(save(page)).toHaveAttribute("aria-disabled", "true")
    // Решта набраного ціла: дописаний місяць дає всю дату
    await page.keyboard.type("10")
    await expect(due(page)).toHaveValue("2026-10-31T23:30")
    await expect(refusal(page)).toHaveCount(0)

    await due(page).focus()
    await page.keyboard.press("Backspace")
    await expect(refusal(page)).toBeVisible()
    await page.getByRole("button", { name: CANCEL }).click()
    // Картка питає, перш ніж скинути введене
    await page.getByRole("button", { name: DISCARD }).click()
    await expect(due(page)).toHaveValue("2026-12-31T23:30")
    await expect(refusal(page)).toHaveCount(0)
    expect((await stored(app, id)).due).toBe("2026-12-31T21:30:00.000Z")
  } finally {
    await context.close()
  }
})

test("a date cleared in every part is saved as empty by one click", async ({
  app,
  browser,
}) => {
  const id = await rowOfB(app, "B-only 1", "2026-12-31T21:30:00Z")
  const context = await contextOfB(app, browser)
  try {
    const page = await open(context, app, card(id))
    await due(page).focus()
    // Місяць, день, рік, година, хвилини, AM/PM
    await page.keyboard.press("Backspace")
    for (let part = 1; part < 6; part += 1) {
      await page.keyboard.press("Tab")
      await page.keyboard.press("Backspace")
    }
    expect(await badInput(page)).toBe(false)
    // Фокус із поля не виводили
    await expect(due(page)).toBeFocused()
    await expect(refusal(page)).toHaveCount(0)
    await expect(save(page)).not.toHaveAttribute("aria-disabled", "true")
    await save(page).click()
    await expect.poll(async () => (await stored(app, id)).due).toBeNull()
  } finally {
    await context.close()
  }
})

test("a partly typed empty date is refused, not saved as empty", async ({
  app,
  browser,
}) => {
  const id = await rowOfB(app, "B-only 2", null)
  const context = await contextOfB(app, browser)
  try {
    const page = await open(context, app, card(id))
    await description(page).fill("B-only 2 edited")
    await due(page).focus()
    await page.keyboard.type("1231")
    expect(await badInput(page)).toBe(true)
    await expect(save(page)).not.toHaveAttribute("aria-disabled", "true")
    // Сполучення клавіш, що зберігало б, коли фокус ще в полі
    await page.keyboard.press("Control")
    await expect(refusal(page)).toBeVisible()
    await expect(save(page)).toHaveAttribute("aria-disabled", "true")
    // Набране лишається й після виходу з поля
    await description(page).focus()
    expect(await badInput(page)).toBe(true)

    // Без клавіші відмову дає втрата фокуса: ще до натискання «Зберегти»
    await page.getByRole("button", { name: CANCEL }).click()
    // Картка питає, перш ніж скинути введене
    await page.getByRole("button", { name: DISCARD }).click()
    await expect(refusal(page)).toHaveCount(0)
    expect(await badInput(page)).toBe(false)
    await description(page).fill("B-only 2 edited")
    await due(page).focus()
    await page.keyboard.type("1231")
    await expect(refusal(page)).toHaveCount(0)
    await save(page).click()
    await expect(refusal(page)).toBeVisible()
    expect(await badInput(page)).toBe(true)
    await expect(page.locator("[data-region=card]")).toHaveAttribute(
      "data-draft",
      "idle"
    )
    expect(await stored(app, id)).toEqual({
      due: null,
      description: "B-only 2",
    })
  } finally {
    await context.close()
  }
})
