// Відбір і сортування списку живуть в адресі (спека моделі інтерфейсу §5.5).
// Один прохід людини: відібрати → сортувати → картка → «До списку» →
// посилання в новій вкладці.
import type { Page } from "@playwright/test"
import { contextWithCookie, index, placeLink } from "./browser"
import { expect, test } from "./fixtures"

const names = (page: Page) =>
  page.locator('[data-row-key] [data-field="description"]').allTextContents()

test("a filtered and sorted list survives a card and opens from its link", async ({
  app,
  browser,
}) => {
  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  try {
    const page = await context.newPage()
    await page.goto(`${app.origin}/clients`)
    await page.waitForSelector("html[data-hydrated]")

    await page.getByRole("button", { name: "Filter", exact: true }).click()
    const settings = page.getByRole("dialog", { name: "Settings: Clients" })
    await settings.getByRole("checkbox", { name: "Description" }).check()
    await settings.getByRole("textbox", { name: "Description" }).fill("b-ONLY")
    const chip = page.locator('[data-filter="description"]')
    await expect(chip).toContainText("contains «b-ONLY»")
    await expect
      .poll(async () => (await names(page)).every((n) => n.includes("B-only")))
      .toBe(true)
    await settings.getByRole("button", { name: "Done" }).click()
    await expect(settings).toHaveCount(0)

    // Типовий порядок — за назвою; натиск веде одразу до спадання.
    const header = page.getByRole("columnheader", { name: "Description" })
    await expect(header).toHaveAttribute("aria-sort", "ascending")
    const ascending = await names(page)
    expect(ascending.length).toBeGreaterThan(1)
    await header.getByRole("button").click()
    await expect(header).toHaveAttribute("aria-sort", "descending")
    const descending = [...ascending].reverse()
    await expect.poll(() => names(page)).toEqual(descending)
    const address = page.url()

    await page.locator("[data-row-key]").first().click()
    await expect(page).toHaveURL(/\/clients\/[0-9a-f-]{36}$/)
    await placeLink(page).click()
    await expect(page).toHaveURL(address)
    await expect.poll(() => names(page)).toEqual(descending)

    const other = await context.newPage()
    await other.goto(address)
    await expect.poll(() => names(other)).toEqual(descending)
    await expect(other.locator('[data-filter="description"]')).toBeVisible()

    // Мітки є вже у відповіді сервера: гідратація таблиці не зсуває
    const grid = (one: Page) => one.getByRole("grid").boundingBox()
    await other.waitForSelector("html[data-hydrated]")
    const still = await contextWithCookie(browser, app, app.users.b.cookie, {
      javaScriptEnabled: false,
    })
    try {
      const plain = await still.newPage()
      await plain.goto(address)
      await expect(plain.locator('[data-filter="description"]')).toBeVisible()
      expect((await grid(plain))!.y).toBe((await grid(other))!.y)
    } finally {
      await still.close()
    }

    // Рядок пошуку: слова в будь-якому порядку, разом із відбором
    await other.goto(`${app.origin}/clients`)
    await other.waitForSelector("html[data-hydrated]")
    const search = other.getByRole("textbox", { name: "Search" })
    await search.fill("ONLY b-")
    await expect
      .poll(() => new URL(other.url()).searchParams.get("q"))
      .toBe("ONLY b-")
    const searched = other.url()
    await expect(other.locator("[data-searching]")).toHaveCount(0)
    await other.locator("[data-row-key]").first().click()
    await expect(other).toHaveURL(/\/clients\/[0-9a-f-]{36}$/)
    await placeLink(other).click()
    await expect(other).toHaveURL(searched)
    await expect(search).toHaveValue("ONLY b-")

    await search.fill("no such client")
    await expect(
      other.getByText("Nothing found for the search: «no such client»")
    ).toBeVisible()
    await other.getByRole("button", { name: "Clear search" }).last().click()
    await expect(search).toHaveValue("")
    await expect(other.locator("[data-row-key]").first()).toBeVisible()
  } finally {
    await context.close()
  }
})

test("the filter in the settings: one «Back» takes all of it away, a label opens its condition", async ({
  app,
  browser,
}) => {
  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  try {
    const page = await context.newPage()
    await page.goto(`${app.origin}/clients`)
    await page.waitForSelector("html[data-hydrated]")
    const clean = page.url()
    const settings = page.getByRole("dialog", { name: "Settings: Clients" })
    const value = settings.getByRole("textbox", { name: "Description" })
    const chip = page.locator('[data-filter="description"]')
    const filter = () => new URL(page.url()).searchParams.get("filter")

    await page.getByRole("button", { name: "Filter", exact: true }).click()
    await expect(settings.getByRole("searchbox")).toBeFocused()
    await settings.getByRole("checkbox", { name: "Description" }).check()
    // Умова без значення ще не діє: мітки немає
    await expect(value).toBeVisible()
    await expect(chip).toHaveCount(0)
    await value.fill("b-")
    await expect(chip).toContainText("contains «b-»")
    await value.pressSequentially("only", { delay: 300 })
    await expect(chip).toContainText("contains «b-only»")
    await expect(value).toBeFocused()
    await page.goBack()
    await expect(page).toHaveURL(clean)
    await expect(chip).toHaveCount(0)
    await expect(
      settings.getByRole("checkbox", { name: "Description" })
    ).not.toBeChecked()

    // Закриття паузи не чекає
    await settings.getByRole("checkbox", { name: "Description" }).check()
    await value.fill("b-only")
    await page.keyboard.press("Escape")
    await expect(settings).toHaveCount(0)
    await expect(chip).toContainText("contains «b-only»")

    await chip.getByRole("button", { name: /contains/ }).click()
    await expect(value).toBeFocused()
    await expect(value).toHaveValue("b-only")
    // Натиск рядка закриває вікно, а недослане лишається в адресі списку
    await value.fill("b-onl")
    await page
      .locator("[data-row-key]")
      .first()
      .click({ position: { x: 40, y: 12 } })
    await expect(page).toHaveURL(/\/clients\/[0-9a-f-]{36}$/)
    await expect(settings).toHaveCount(0)
    await page.goBack()
    await expect.poll(filter).toContain('b-onl"')
  } finally {
    await context.close()
  }
})

test("the fields over a list, by the mouse: each has its own «Back», a list of marks acts at once", async ({
  app,
  browser,
}) => {
  const entry = index.byRef.get("Document.GoodsIssue")!
  const idOf = (name: string) =>
    entry.attributes.find((one) => one.name === name)!.id
  const clean = () =>
    app.query(
      "DELETE FROM app.personal_variants WHERE document_kind = 'listVariant'"
    )
  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  try {
    const page = await context.newPage()
    page.setDefaultTimeout(10_000)
    const open = async () => {
      await page.goto(`${app.origin}/goods-issues`)
      await page.waitForSelector("html[data-hydrated]")
    }
    await open()
    // Склад полів ставимо в базі: документ вибору створює перша зміна вигляду.
    await page.getByRole("button", { name: "Settings…" }).click()
    const settings = page.getByRole("dialog", { name: /^Settings: / })
    await settings.getByRole("tab", { name: "Look" }).click()
    await settings.getByRole("checkbox", { name: "Stripe the rows" }).check()
    await settings.getByRole("button", { name: "Done" }).click()
    await expect
      .poll(() =>
        app.query(
          "SELECT 1 FROM app.personal_variants WHERE document_kind = 'listVariant' AND NOT deletion_mark"
        )
      )
      .toHaveLength(1)
    await app.query(
      "UPDATE app.personal_variants SET body = body || $1::jsonb WHERE document_kind = 'listVariant'",
      [
        JSON.stringify({
          format: 4,
          screen: { fields: ["date", "comment", "client"].map(idOf) },
        }),
      ]
    )
    await open()
    const field = (name: string) =>
      page.locator(`[data-screen-field="${name}"]`)
    const filter = () =>
      JSON.parse(new URL(page.url()).searchParams.get("filter") ?? "{}") as {
        comment?: unknown
        date?: unknown
        client?: { in: string[] }
      }
    await field("date").getByRole("button").first().click()
    const popover = page.getByRole("dialog", { name: "Date" })
    await popover.getByRole("textbox", { name: "From" }).click()
    await page.keyboard.type("2026-12-05")
    await field("comment").getByRole("textbox").click()
    await expect.poll(filter).toEqual({ date: { from: "2026-12-05" } })
    await page.keyboard.type("bolt", { delay: 30 })
    await expect
      .poll(filter)
      .toEqual({ date: { from: "2026-12-05" }, comment: { contains: "bolt" } })
    await page.goBack()
    await expect.poll(filter).toEqual({ date: { from: "2026-12-05" } })
    await expect(field("comment").getByRole("textbox")).toHaveValue("")
    await page.goBack()
    await expect.poll(filter).toEqual({})

    await field("client").getByRole("button").first().click()
    const list = page.getByRole("listbox", { name: "Client" })
    await expect(page.getByPlaceholder("Find")).toBeFocused()
    await list.getByRole("option").first().click()
    await expect.poll(() => filter().client?.in).toHaveLength(1)
    await expect(list.getByRole("option", { selected: true })).toHaveCount(1)
    await page.keyboard.press("ArrowDown")
    await page.keyboard.press("Enter")
    await expect.poll(() => filter().client?.in).toHaveLength(2)
    await page.keyboard.press("Escape")
    await expect(list).toBeHidden()
    await expect(field("client").getByRole("button").first()).toBeFocused()
    await page.goBack()
    await expect.poll(filter).toEqual({})
  } finally {
    await context.close()
    await clean()
  }
})
