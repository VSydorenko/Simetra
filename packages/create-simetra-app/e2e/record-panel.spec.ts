// Договір у панелі поруч зі списком на production-збірці шаблону: один прохід
// людини. Правила режиму, сторож і стан історії доводять тести `shell`; тут —
// те, чого jsdom не бачить: натиски повз панель, розкладка й F5.
import { randomUUID } from "node:crypto"
import { grantRole, revokeRole } from "../scripts/lib/seed.mts"
import { contextWithCookie } from "./browser"
import { expect, test, type App } from "./fixtures"

const ROLE = "WarehouseKeeper"

// Застосунок один на воркер: право правити договори B має лише на час цього файлу
const change = (app: App, step: typeof grantRole) =>
  step(
    app.runtimeAdmin.runtime,
    app.runtimeAdmin.claims.sub,
    app.users.b.id,
    ROLE
  )
test.beforeAll(({ app }) => change(app, grantRole))
test.afterAll(({ app }) => change(app, revokeRole))

test("a contract opens in a panel beside the live list: search, another row, F5 and Close", async ({
  app,
  browser,
}) => {
  const { runtime, claims } = app.runtimeAdmin
  // Літера першою: самі цифри роутер узяв би в адресі в лапки
  const tag = `t${randomUUID().slice(0, 8)}`
  const create = async (name: string, values: Record<string, unknown>) => {
    const id = randomUUID()
    await runtime.run(claims, {
      action: "create",
      object: { kind: "Catalog", name },
      id,
      values,
    })
    return id
  }
  const owner = await create("Client", { description: `Buyer ${tag}` })
  const first = await create("Contract", { description: `A ${tag} 1`, owner })
  const second = await create("Contract", { description: `A ${tag} 2`, owner })

  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  try {
    const page = await context.newPage()
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    page.on("console", (message) => {
      if (/hydrat|recoverable render error/i.test(message.text()))
        errors.push(message.text())
    })
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.goto(`${app.origin}/contracts`)
    await page.waitForSelector("html[data-hydrated]")

    const row = (id: string) => page.locator(`[data-row-key="${id}"]`)
    // Середина рядка вже під панеллю: натискають видиму частину
    const press = (id: string) =>
      row(id).click({ position: { x: 60, y: 12 }, timeout: 10_000 })
    const panel = page.getByRole("dialog", { name: "Contracts" })
    const question = page.getByRole("alertdialog")
    const description = panel.getByRole("textbox", { name: "description" })
    const search = page.getByRole("textbox", { name: "Search" })

    await press(first)
    await expect(description).toHaveValue(`A ${tag} 1`)
    await expect
      .poll(() => panel.boundingBox())
      .toEqual({ x: 720, y: 0, width: 560, height: 800 })

    // Список поруч живий: пошук із набраним у картці нічого не питає
    await description.fill("Typed")
    await search.fill(tag)
    await expect(page).toHaveURL(new RegExp(`/contracts\\?q=${tag}$`))
    await expect(page.locator("[data-row-key]")).toHaveCount(2)
    await expect(description).toHaveValue("Typed")
    await expect(question).toHaveCount(0)

    await press(second)
    await question.getByRole("button", { name: "Stay" }).click()
    await expect(description).toHaveValue("Typed")
    await press(second)
    await question.getByRole("button", { name: "Leave" }).click()
    await expect(description).toHaveValue(`A ${tag} 2`)
    await expect(row(second).getByRole("row")).toHaveAttribute(
      "aria-selected",
      "true"
    )

    await page.reload()
    await page.waitForSelector("html[data-hydrated]")
    await expect(description).toHaveValue(`A ${tag} 2`)
    await expect(page).toHaveURL(new RegExp(`/contracts\\?q=${tag}$`))
    await panel.getByRole("button", { name: "Close" }).click()
    await expect(panel).toHaveCount(0)
    await expect(search).toHaveValue(tag)
    await expect(page.locator("[data-row-key]")).toHaveCount(2)
    expect(errors).toEqual([])
  } finally {
    await context.close()
    await app.query("DELETE FROM app.contract WHERE owner_id = $1", [owner])
    await app.query("DELETE FROM app.client WHERE id = $1", [owner])
  }
})
