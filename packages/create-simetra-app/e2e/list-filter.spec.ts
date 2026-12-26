// Відбір і сортування списку живуть в адресі (спека моделі інтерфейсу §5.5).
// Один прохід людини: відібрати → сортувати → картка → «До списку» →
// посилання в новій вкладці.
import type { Page } from "@playwright/test"
import { contextWithCookie } from "./browser"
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
    const form = page.getByRole("dialog", { name: "Filter" })
    await form.getByRole("combobox", { name: "Field" }).click()
    await page.getByRole("option", { name: "Description" }).click()
    await form.getByRole("textbox", { name: "Description" }).fill("b-ONLY")
    await form.getByRole("button", { name: "Apply" }).click()
    const chip = page.locator('[data-filter="description"]')
    await expect(chip).toContainText("contains «b-ONLY»")
    await expect
      .poll(async () => (await names(page)).every((n) => n.includes("B-only")))
      .toBe(true)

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
    await page.getByRole("button", { name: "To list" }).click()
    await expect(page).toHaveURL(address)
    await expect.poll(() => names(page)).toEqual(descending)

    const other = await context.newPage()
    await other.goto(address)
    await expect.poll(() => names(other)).toEqual(descending)
    await expect(other.locator('[data-filter="description"]')).toBeVisible()
  } finally {
    await context.close()
  }
})
