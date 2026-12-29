// Групи «Товарів» на production-збірці шаблону: один прохід людини. Форму
// групи, порядок і права доводять тести `ui`; тут — що команда, адреса й
// справжній сервер сходяться.
import { randomUUID } from "node:crypto"
import { grantRole, revokeRole } from "../scripts/lib/seed.mts"
import { contextWithCookie } from "./browser"
import { expect, test, type App } from "./fixtures"

const ROLE = "WarehouseKeeper"

// Застосунок один на воркер: право правити товари B має лише на час цього файлу
const change = (app: App, step: typeof grantRole) =>
  step(
    app.runtimeAdmin.runtime,
    app.runtimeAdmin.claims.sub,
    app.users.b.id,
    ROLE
  )
test.beforeAll(({ app }) => change(app, grantRole))
test.afterAll(({ app }) => change(app, revokeRole))

test("a folder, a product in it, and only folders as the parent", async ({
  app,
  browser,
}) => {
  const tag = randomUUID().slice(0, 8)
  const folder = `Folder ${tag}`
  const item = `Item ${tag}`
  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  try {
    const page = await context.newPage()
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    page.on("console", (message) => {
      if (/hydrat|recoverable render error/i.test(message.text()))
        errors.push(message.text())
    })
    const description = page.getByRole("textbox", { name: "description" })
    const parent = page.getByRole("combobox", { name: "Folder", exact: true })
    const save = page.getByRole("button", { name: "Save", exact: true })
    const saved = () => expect(page).toHaveURL(/\/products\/[0-9a-f-]{36}$/)
    const stored = () =>
      app.query(
        "SELECT p.description, p.is_folder, f.description AS folder FROM app.product p LEFT JOIN app.product f ON f.id = p.parent_id WHERE p.description LIKE $1 ORDER BY p.description",
        [`%${tag}`]
      )

    await page.goto(`${app.origin}/products`)
    await page.waitForSelector("html[data-hydrated]")
    // Групи засіву стоять перед товарами
    await expect(page.locator("[data-row-key]").first()).toContainText(
      "Fasteners"
    )
    await page.getByRole("button", { name: "Create folder" }).click()
    await expect(page).toHaveURL(`${app.origin}/products/new?folder=true`)
    // Адресу знає сервер: після F5 форма та сама
    await page.reload()
    await page.waitForSelector("html[data-hydrated]")
    await expect(page.getByRole("heading", { level: 1 })).toContainText(
      "folder"
    )
    await description.fill(folder)
    await save.click()
    await saved()
    await expect(page.getByRole("heading", { level: 1 })).toContainText(
      `Products — folder ${folder}`
    )

    await page.goto(`${app.origin}/products/new`)
    await page.waitForSelector("html[data-hydrated]")
    await description.fill(item)
    await parent.fill(folder)
    await page
      .getByRole("option", { name: folder, exact: true })
      .click({ timeout: 10_000 })
    await save.click()
    await saved()
    expect(await stored()).toEqual([
      { description: folder, is_folder: true, folder: null },
      { description: item, is_folder: false, folder },
    ])

    // Батьком пропонують групу, а товар — ні; нове звідси — теж група
    await parent.fill(`Item ${tag}`)
    await expect(
      page.getByRole("option", { name: `Create folder «Item ${tag}»` })
    ).toBeVisible()
    await expect(
      page.getByRole("option", { name: item, exact: true })
    ).toHaveCount(0)
    expect(errors).toEqual([])
  } finally {
    await context.close()
    for (const like of [`Item ${tag}`, folder])
      await app.query("DELETE FROM app.product WHERE description = $1", [like])
  }
})
