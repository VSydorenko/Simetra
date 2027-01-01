// Колонки списку, які вибрала людина, пам'ятає база (спека налаштувань
// інтерфейсу §5.7): після перезавантаження їх малює вже сервер, без перескоку.
import type { Page } from "@playwright/test"
import { contextWithCookie } from "./browser"
import { expect, test, type App } from "./fixtures"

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

    await page.getByRole("button", { name: "Columns", exact: true }).click()
    const form = page.getByRole("dialog", { name: "Columns" })
    await form.getByRole("switch", { name: "Created at" }).click()
    await form.getByRole("button", { name: "Move up: Created at" }).click()
    const chosen = [...usual.slice(0, -1), "Created at", usual.at(-1)!]
    await expect.poll(() => headers(page)).toEqual(chosen)
    // Перезавантаження з відкритою формою її не закриває: пише пауза
    await expect.poll(() => kept(app)).toEqual([chosen.length])
    await page.reload()
    await page.waitForSelector("html[data-hydrated]")
    expect(await headers(page)).toEqual(chosen)

    // Відкрити картку одразу після зміни: він не губиться й без паузи
    await page.getByRole("button", { name: "Columns", exact: true }).click()
    await form.getByRole("switch", { name: "Code", exact: true }).click()
    chosen.push("Code")
    await expect.poll(() => headers(page)).toEqual(chosen)
    await page.keyboard.press("Escape")
    await page.locator("[data-row-key]").first().click()
    await expect(page).toHaveURL(/\/clients\/[0-9a-f-]{36}$/)
    await expect.poll(() => kept(app)).toEqual([chosen.length])

    // Перша розмітка — від сервера: скрипти ще не прийшли
    await page.route("**/*.js", (route) => route.abort())
    await page.goto(`${app.origin}/clients`)
    expect(await headers(page)).toEqual(chosen)
    await page.unroute("**/*.js")

    await page.goto(`${app.origin}/clients`)
    await page.waitForSelector("html[data-hydrated]")
    await page.getByRole("button", { name: "Columns", exact: true }).click()
    await page.getByRole("button", { name: "Restore defaults" }).click()
    await expect.poll(() => headers(page)).toEqual(usual)
  } finally {
    await context.close()
    await app.query(
      "DELETE FROM app.personal_variants WHERE document_kind = 'listVariant'"
    )
  }
})
