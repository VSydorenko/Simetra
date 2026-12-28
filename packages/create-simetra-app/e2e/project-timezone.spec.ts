// Дата з часом у поясі проєкту (модель інтерфейсу §5.4) на накладці з
// реквізитом `DateTime`: проєкт у Києві й українською, браузер — у Нью-Йорку й
// англійською. Суб'єкт — B: його рядків у списку три, і вони перші.
import type { Browser, BrowserContext, Page } from "@playwright/test"
import { grantRole, revokeRole } from "../scripts/lib/seed.mts"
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
/** Людина заміняє весь текст поля з клавіатури. */
async function retype(page: Page, text: string): Promise<void> {
  await due(page).focus()
  await page.keyboard.press("Control+a")
  await page.keyboard.type(text)
}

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
    await expect(due(html)).toHaveValue("31.12.2026 23:30")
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
    await expect(due(list)).toHaveValue("31.12.2026 23:30")
    await expect(list.locator("[data-field-slot=dueAt]")).toContainText(
      PROJECT_ZONE
    )

    // 31 грудня за Києвом, а в поясі браузера — ще ранок того ж дня
    await retype(list, "30.12.2026 23:45")
    await expect(due(list)).toHaveValue("30.12.2026 23:45")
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
    await expect(due(list)).toHaveValue("30.12.2026 23:45")
    await html.goto(app.origin + card(id))
    await expect(due(html)).toHaveValue("30.12.2026 23:45")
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

test("a part of a saved date erased writes nothing and erases nothing", async ({
  app,
  browser,
}) => {
  const id = await rowOfB(app, "B-only 1", "2026-12-31T21:30:00Z")
  const context = await contextOfB(app, browser)
  try {
    const page = await open(context, app, card(id))
    await due(page).focus()
    await page.keyboard.press("End")
    await page.keyboard.press("Backspace")
    // Слова чекають, поки людина піде далі, а зберегти вже не можна
    await expect(refusal(page)).toBeHidden()
    await expect(save(page)).toHaveAttribute("aria-disabled", "true")
    await page.keyboard.press("Tab")
    await expect(refusal(page)).toBeVisible()
    await expect(due(page)).toHaveValue("31.12.2026 23:3")
    // Решта набраного ціла: дописана цифра дає всю дату
    await due(page).focus()
    await page.keyboard.press("End")
    await page.keyboard.type("5")
    await expect(due(page)).toHaveValue("31.12.2026 23:35")
    await expect(refusal(page)).toHaveCount(0)

    await page.keyboard.press("Backspace")
    await page.keyboard.press("Tab")
    await expect(refusal(page)).toBeVisible()
    await page.getByRole("button", { name: CANCEL }).click()
    // Картка питає, перш ніж скинути введене
    await page.getByRole("button", { name: DISCARD }).click()
    await expect(due(page)).toHaveValue("31.12.2026 23:30")
    await expect(refusal(page)).toHaveCount(0)
    expect((await stored(app, id)).due).toBe("2026-12-31T21:30:00.000Z")
  } finally {
    await context.close()
  }
})

test("an erased date is saved as empty by one click", async ({
  app,
  browser,
}) => {
  const id = await rowOfB(app, "B-only 1", "2026-12-31T21:30:00Z")
  const context = await contextOfB(app, browser)
  try {
    const page = await open(context, app, card(id))
    await due(page).focus()
    await page.keyboard.press("Control+a")
    await page.keyboard.press("Backspace")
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
    await page.keyboard.type("3112")
    await expect(refusal(page)).toBeHidden()
    // Сполучення клавіш, що зберігало б, коли фокус ще в полі
    await page.keyboard.press("Control")
    await expect(refusal(page)).toBeVisible()
    await expect(save(page)).toHaveAttribute("aria-disabled", "true")
    // Набране лишається й після виходу з поля
    await description(page).focus()
    await expect(due(page)).toHaveValue("3112")

    await page.getByRole("button", { name: CANCEL }).click()
    // Картка питає, перш ніж скинути введене
    await page.getByRole("button", { name: DISCARD }).click()
    await expect(refusal(page)).toHaveCount(0)
    await expect(due(page)).toHaveValue("")
    await description(page).fill("B-only 2 edited")
    await due(page).focus()
    await page.keyboard.type("3112")
    // «Зберегти» вже вимкнено: натиск лише веде фокус із поля
    await save(page).click({ force: true })
    await expect(refusal(page)).toBeVisible()
    await expect(due(page)).toHaveValue("3112")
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

test("the calendar speaks the language of the application in a window too, and Esc closes it alone", async ({
  app,
  browser,
}) => {
  const id = await rowOfB(app, "B-only 0", null)
  // Договір править лише роль складу: B має її на час цього сценарію
  const change = (step: typeof grantRole) =>
    step(
      app.runtimeAdmin.runtime,
      app.runtimeAdmin.claims.sub,
      app.users.b.id,
      "WarehouseKeeper"
    )
  await change(grantRole)
  const context = await contextOfB(app, browser)
  const calendar = (page: Page) => page.locator(".simetra-calendar")
  try {
    const page = await open(context, app, card(id))
    await due(page).focus()
    // Лише цифри: на клавіатурі телефона крапки може не бути
    await page.keyboard.type("251220261430")
    await page.keyboard.press("Alt+ArrowDown")
    await expect(calendar(page).locator(":focus")).toHaveText("25")
    await expect(
      calendar(page).locator(".simetra-calendar__month")
    ).toContainText("грудень 2026")
    await expect(calendar(page).locator("th").first()).toHaveText("П")
    await page.keyboard.press("ArrowLeft")
    await page.keyboard.press("Enter")
    await page.getByRole("button", { name: "Готово", exact: true }).click()
    await expect(due(page)).toBeFocused()
    await expect(due(page)).toHaveValue("24.12.2026 14:30")

    await page.goto(`${app.origin}/contracts/new`)
    await page.waitForSelector("html[data-hydrated]")
    await page.locator('input[data-field="owner"]').fill("Нова")
    await page.getByRole("option", { name: "Створити «Нова»" }).click()
    const window = page.locator(".simetra-dialog--window")
    const inside = window.locator('input[data-field="dueAt"]')
    await inside.focus()
    await page.keyboard.press("Alt+ArrowDown")
    await expect(calendar(page).locator(":focus")).toHaveCount(1)
    await page.keyboard.press("Enter")
    await page.getByRole("button", { name: "Готово", exact: true }).click()
    // Дня без часу замало: його дописують, а курсор уже за датою
    await expect(inside).toBeFocused()
    await page.keyboard.type("0915")
    await page.keyboard.press("Alt+ArrowDown")
    await expect(calendar(page).locator(":focus")).toHaveCount(1)
    await page.keyboard.press("Escape")
    await expect(calendar(page)).toHaveCount(0)
    await expect(window).toHaveCount(1)
    await expect(inside).toBeFocused()
    await page.keyboard.press("Tab")
    await expect(inside).toHaveValue(/^\d\d\.\d\d\.\d{4} 09:15$/)
  } finally {
    await context.close()
    await change(revokeRole)
  }
})
