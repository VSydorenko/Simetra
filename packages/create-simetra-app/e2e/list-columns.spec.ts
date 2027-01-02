// Колонки списку, які вибрала людина, пам'ятає база (спека налаштувань
// інтерфейсу §5.7): після перезавантаження їх малює вже сервер, без перескоку.
import { randomUUID } from "node:crypto"
import type { Page } from "@playwright/test"
import { grantRole, revokeRole } from "../scripts/lib/seed.mts"
import { contextWithCookie } from "./browser"
import { expect, test, type App } from "./fixtures"

// Застосунок один на воркер: право бачити договори B має лише на час цього файлу
const change = (app: App, step: typeof grantRole) =>
  step(
    app.runtimeAdmin.runtime,
    app.runtimeAdmin.claims.sub,
    app.users.b.id,
    "WarehouseKeeper"
  )
test.beforeAll(({ app }) => change(app, grantRole))
test.afterAll(({ app }) => change(app, revokeRole))

const headers = (page: Page) =>
  page.locator("[role=columnheader][data-column]").allTextContents()

/** Скільки колонок у кожному збереженому виборі: вибір має бути один. */
const kept = async (app: App) =>
  (
    await app.query<{ n: number }>(
      "SELECT jsonb_array_length(body->'columns') AS n FROM app.personal_variants WHERE document_kind = 'listVariant' AND NOT deletion_mark"
    )
  ).map((row) => row.n)

test("the chosen columns are there after a reload, from the first paint", async ({
  app,
  browser,
}) => {
  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  try {
    const page = await context.newPage()
    await page.goto(`${app.origin}/clients`)
    await page.waitForSelector("html[data-hydrated]")
    const usual = await headers(page)

    await page.getByRole("button", { name: "Settings…" }).click()
    const form = page.getByRole("dialog", { name: "Settings: Clients" })
    await form.getByRole("checkbox", { name: "Created at" }).click()
    await form.getByRole("button", { name: "Move up: Created at" }).click()
    const chosen = [...usual.slice(0, -1), "Created at", usual.at(-1)!]
    await expect.poll(() => headers(page)).toEqual(chosen)
    // Перезавантаження з відкритою формою її не закриває: пише пауза
    await expect.poll(() => kept(app)).toEqual([chosen.length])
    await page.reload()
    await page.waitForSelector("html[data-hydrated]")
    expect(await headers(page)).toEqual(chosen)

    // Відкрити картку одразу після зміни: вона не губиться й без паузи. Вікно
    // стоїть поруч і натиску рядка не спиняє
    await page.getByRole("button", { name: "Settings…" }).click()
    await form.getByRole("checkbox", { name: "Code", exact: true }).click()
    chosen.push("Code")
    await expect.poll(() => headers(page)).toEqual(chosen)
    // Таблиця від'їхала до нової колонки, тож натискають видиме, а не початок рядка
    const { y } = (await page.locator("[data-row-key]").first().boundingBox())!
    await page.mouse.click(450, y + 12)
    await expect(page).toHaveURL(/\/clients\/[0-9a-f-]{36}$/)
    await expect.poll(() => kept(app)).toEqual([chosen.length])

    // Перша розмітка — від сервера: скрипти ще не прийшли
    await page.route("**/*.js", (route) => route.abort())
    await page.goto(`${app.origin}/clients`)
    expect(await headers(page)).toEqual(chosen)
    await page.unroute("**/*.js")

    await page.goto(`${app.origin}/clients`)
    await page.waitForSelector("html[data-hydrated]")
    await page.getByRole("button", { name: "Settings…" }).click()
    await page.getByRole("button", { name: "Restore defaults" }).click()
    await expect.poll(() => headers(page)).toEqual(usual)
  } finally {
    await context.close()
    await app.query(
      "DELETE FROM app.personal_variants WHERE document_kind = 'listVariant'"
    )
  }
})

test("the settings beside a list: the last column comes out from under them, a press of another row closes them", async ({
  app,
  browser,
}) => {
  const { runtime, claims } = app.runtimeAdmin
  const create = async (name: string, values: Record<string, unknown>) => {
    const id = randomUUID()
    await runtime.run(claims, {
      ...{ action: "create", object: { kind: "Catalog", name }, id, values },
    })
    return id
  }
  const owner = await create("Client", { description: "Settings owner" })
  const first = await create("Contract", { description: "AA 1", owner })
  const second = await create("Contract", { description: "AA 2", owner })
  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  try {
    const page = await context.newPage()
    page.setDefaultTimeout(10_000)
    await page.setViewportSize({ width: 1440, height: 800 })
    await page.goto(`${app.origin}/contracts`)
    await page.waitForSelector("html[data-hydrated]")
    const settings = page.getByRole("dialog", { name: /^Settings: / })
    const button = page.getByRole("button", { name: "Settings…" })
    const press = (id: string) =>
      page
        .locator(`[data-row-key="${id}"]`)
        .click({ position: { x: 60, y: 12 } })
    const scroll = () =>
      page.locator("[data-scroll]").evaluate((area) => ({
        left: area.scrollLeft,
        most: area.scrollWidth - area.clientWidth,
      }))
    const before = await scroll()
    const widths = () =>
      page
        .locator("[role=columnheader][data-column]")
        .evaluateAll((all) =>
          all.map((one) => one.getBoundingClientRect().width)
        )
    const usual = await widths()

    await button.click()
    await expect
      .poll(() => settings.boundingBox())
      .toEqual({ x: 720, y: 0, width: 720, height: 800 })
    await expect(settings.getByRole("searchbox")).toBeFocused()
    expect(await widths()).toEqual(usual)
    // Нова колонка стає в кінець, а він під вікном: таблиця їде до неї сама.
    // Поруч із вікном видно менше, ніж треба закріпленій, тож місце — усе її
    await settings.getByRole("checkbox", { name: "Created at" }).click()
    const added = page.locator("[role=columnheader][data-column=createdAt]")
    await expect
      .poll(async () => {
        const { x, width } = (await added.boundingBox())!
        return Math.round(x + width)
      })
      .toBe(720)
    // Прокрутка до неї плавна: рівняють місце, коли вона стала
    let last = -1
    await expect
      .poll(async () => {
        const { left } = await scroll()
        const isStill = left === last
        last = left
        return isStill
      })
      .toBe(true)
    await page.keyboard.press("Escape")
    await expect(settings).toHaveCount(0)
    await expect(button).toBeFocused()
    // Порожнього місця вже немає, а таблиця зсувається лише на те, чого не стало
    const after = await scroll()
    expect(after.most).toBeLessThanOrEqual(before.most + 200)
    expect(after.left).toBe(Math.min(last, after.most))

    // Картка вже стоїть поруч: під вікном налаштувань її зміни не видно
    const card = page.getByRole("dialog", { name: "Contracts", exact: true })
    const description = card.getByRole("textbox", { name: "description" })
    await press(first)
    await expect(description).toHaveValue("AA 1")
    // Кнопка може бути під карткою: натискають клавішею
    await button.focus()
    await page.keyboard.press("Enter")
    await expect(settings).toBeVisible()
    await press(second)
    await expect(settings).toHaveCount(0)
    await expect(description).toHaveValue("AA 2")
  } finally {
    await context.close()
    await app.query("DELETE FROM app.contract WHERE id = ANY($1)", [
      [first, second],
    ])
    await app.query("DELETE FROM app.client WHERE id = $1", [owner])
    await app.query(
      "DELETE FROM app.personal_variants WHERE document_kind = 'listVariant'"
    )
  }
})

test("the look: a switch acts at once and stays after a reload; the pinned column waits for the room", async ({
  app,
  browser,
}) => {
  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  try {
    const page = await context.newPage()
    page.setDefaultTimeout(10_000)
    const grid = page.getByRole("grid")
    const area = page.locator("[data-scroll], .simetra-list__still")
    const settings = page.getByRole("dialog", { name: "Settings: Clients" })
    const box = (name: string) => settings.getByRole("checkbox", { name })
    const pin = "Pin the first column"
    const words = "Takes effect when you close the settings."
    const openLook = async () => {
      await page.getByRole("button", { name: "Settings…" }).click()
      await settings.getByRole("tab", { name: "Look" }).click()
    }
    /** Місце першої колонки й зсув таблиці. */
    const first = () =>
      area.evaluate((node) => ({
        x: node.querySelector("[data-column]")!.getBoundingClientRect().left,
        left: node.scrollLeft,
      }))
    await page.setViewportSize({ width: 1440, height: 800 })
    await page.goto(`${app.origin}/clients`)
    await page.waitForSelector("html[data-hydrated]")
    // Ширше за екран і без вікна
    const grip = page.locator("[data-column=description] [role=separator]")
    for (let step = 0; step < 12; step++) await grip.press("Shift+ArrowRight")
    const { x } = await first()
    await area.evaluate((node) => (node.scrollLeft = 150))
    expect(await first()).toEqual({ x, left: 150 })

    await openLook()
    await expect(box(pin)).toBeChecked()
    await expect(box(pin)).toHaveAccessibleDescription(words)
    expect(await first()).toEqual({ x: x - 150, left: 150 })
    await box("Stripe the rows").check()
    await box("Lines between columns").check()
    await expect(grid).toHaveAttribute("data-stripes", "")
    await page.keyboard.press("Escape")
    await expect(settings).toHaveCount(0)
    expect(await first()).toEqual({ x, left: 150 })

    // 1920: місця вистачає й поруч із вікном
    await page.setViewportSize({ width: 1920, height: 800 })
    await openLook()
    await expect(box(pin)).toHaveAccessibleDescription("")
    expect((await first()).x).toBe(x)
    await expect(settings.getByText(words)).toHaveCount(0)
    await page.setViewportSize({ width: 1440, height: 800 })
    await expect(box(pin)).toHaveAccessibleDescription(words)
    // Меню згортають і при відкритому вікні: видима частина ширшає сама
    await page.getByRole("button", { name: "Collapse the menu" }).click()
    await expect(box(pin)).toHaveAccessibleDescription("")
    await page.getByRole("button", { name: "Expand the menu" }).click()
    await expect(box(pin)).toHaveAccessibleDescription(words)
    await settings.getByRole("button", { name: "Done" }).click()

    // Перша розмітка — від сервера: скрипти ще не прийшли
    await expect
      .poll(() =>
        app.query(
          "SELECT body->'look' AS look FROM app.personal_variants WHERE document_kind = 'listVariant' AND NOT deletion_mark"
        )
      )
      .toEqual([{ look: { stripes: true, lines: true } }])
    await page.route("**/*.js", (route) => route.abort())
    await page.goto(`${app.origin}/clients`)
    await expect(grid).toHaveAttribute("data-stripes", "")
    await expect(grid).toHaveAttribute("data-lines", "")
    expect(
      await page
        .locator("[data-column=description]")
        .evaluate((cell) => getComputedStyle(cell).position)
    ).toBe("sticky")
    await page.setViewportSize({ width: 800, height: 800 })
    expect(
      await page
        .locator("[data-column=description]")
        .evaluate((cell) => getComputedStyle(cell).position)
    ).not.toBe("sticky")
    await page.unroute("**/*.js")

    await page.setViewportSize({ width: 390, height: 800 })
    await page.goto(`${app.origin}/clients`)
    await page.waitForSelector("html[data-hydrated]")
    await openLook()
    await expect(settings.getByRole("checkbox")).toHaveCount(1)
    await expect(box("Stripe the rows")).toBeChecked()
  } finally {
    await context.close()
    await app.query(
      "DELETE FROM app.personal_variants WHERE document_kind = 'listVariant'"
    )
  }
})

test("Esc closes the settings before the pick window they stand over", async ({
  app,
  browser,
}) => {
  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  try {
    const page = await context.newPage()
    page.setDefaultTimeout(10_000)
    await page.goto(`${app.origin}/contracts/new`)
    await page.waitForSelector("html[data-hydrated]")
    await page.locator('input[data-field="owner"]').click()
    await page.getByRole("option", { name: "Pick from the list" }).click()
    const settings = page.getByRole("dialog", { name: /^Settings: / })
    const list = page.getByRole("dialog", { name: "Clients", exact: true })
    await expect(list).toBeVisible()
    await list.getByRole("button", { name: "Settings…" }).click()
    await expect(settings.getByRole("searchbox")).toBeFocused()
    // Натиск повз, у самому вікні вибору й біля нього, не закриває нічого
    await page.mouse.click(20, 20)
    await expect(settings).toBeVisible()
    await expect(list).toBeVisible()
    // Набране в пошуку списку `Esc` лише стирає, вікно стоїть
    const search = list.getByRole("textbox", { name: "Search" })
    await search.fill("B-only")
    await page.keyboard.press("Escape")
    await expect(search).toHaveValue("")
    await expect(settings).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(settings).toHaveCount(0)
    await expect(list).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(list).toHaveCount(0)
  } finally {
    await context.close()
  }
})
