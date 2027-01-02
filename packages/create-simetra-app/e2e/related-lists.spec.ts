// Пов'язані списки вкладками картки на production-збірці шаблону: один прохід
// людини від клієнта до його договорів. Умову, скоуп і права доводять тести
// `ui`; тут — те, чого jsdom не бачить: довгий список у картці, місце нового
// рядка на екрані, фокус після вікна й справжній перехід зі сторожем.
import { randomUUID } from "node:crypto"
import { grantRole, revokeRole } from "../scripts/lib/seed.mts"
import { contextWithCookie } from "./browser"
import { expect, test, type App } from "./fixtures"

// Застосунок один на воркер: договори A бачить лише в цьому файлі
const change = (app: App, step: typeof grantRole) =>
  step(
    app.runtimeAdmin.runtime,
    app.runtimeAdmin.claims.sub,
    app.users.a.id,
    "WarehouseKeeper"
  )
test.afterAll(({ app }) => change(app, revokeRole))

const MANY = 1000

test("a client's contracts are a tab: create over the card, open, and leave with a question", async ({
  app,
  browser,
}) => {
  const { runtime, claims } = app.runtimeAdmin
  const tag = randomUUID().slice(0, 8)
  const client = randomUUID()
  await runtime.run(claims, {
    action: "create",
    object: { kind: "Catalog", name: "Client" },
    id: client,
    values: { description: `Buyer ${tag}`, owner: app.users.a.id },
  })
  await app.query(
    `INSERT INTO app.contract (id, code, description, owner_id)
     SELECT gen_random_uuid(), $1 || n, 'Deal ' || lpad(n::text, 4, '0'), $2
     FROM generate_series(1, ${MANY}) AS n`,
    [tag.slice(0, 5), client]
  )
  const context = await contextWithCookie(browser, app, app.users.a.cookie)
  try {
    const page = await context.newPage()
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    page.on("console", (message) => {
      if (/hydrat|recoverable render error/i.test(message.text()))
        errors.push(message.text())
    })
    const tab = (name: string) => page.getByRole("tab", { name })
    const rows = page.locator("[data-related] [data-row-key]")
    const window_ = page.getByRole("dialog", { name: "Contracts" })
    const question = page.getByRole("alertdialog")
    const open = async () => {
      await page.goto(`${app.origin}/clients/${client}`)
      await page.waitForSelector("html[data-hydrated]")
    }

    // Права читати договори ще немає — немає й вкладки
    await open()
    await expect(tab("Contacts")).toBeVisible()
    await expect(tab("Contracts")).toHaveCount(0)

    await change(app, grantRole)
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 })
      await open()
      const description = page.locator('[data-field="description"]')
      // Друге коло: картка пам'ятає вкладку з першого
      await tab("Main").click()
      await description.fill(`Edited ${tag}`)
      await tab("Contracts").click()
      await expect(rows.first()).toContainText("Deal 000")
      // Довгий список картки не тягне: у DOM лише видиме, а сторінка коротка
      expect(await rows.count()).toBeLessThan(60)
      expect(
        await page.evaluate(() => {
          const { scrollWidth, scrollHeight } = document.documentElement
          return scrollWidth <= innerWidth && scrollHeight < 3 * innerHeight
        })
      ).toBe(true)

      await page.locator('[data-related] [data-action="create"]').click()
      await expect(
        window_.getByRole("combobox", { name: "Owner" })
      ).toHaveValue(`Buyer ${tag}`)
      // Стоїть перед показаними: місце нового — над першим видимим рядком
      const name = `Deal 0000 ${width}`
      await window_.locator('[data-field="description"]').fill(name)
      await window_.getByRole("button", { name: "Save", exact: true }).click()
      await expect(window_).toHaveCount(0)
      const created = page.getByRole("row", { name: new RegExp(name) })
      await expect(created).toBeFocused()
      await expect(created).toBeInViewport({ ratio: 0.9 })
      await expect(page.locator('[data-hint="created"]')).toHaveText(
        "The record is saved"
      )

      // Незбережене в картці ціле, а перехід на сторінку договору питає
      await created.click()
      await expect(question).toBeVisible()
      await question.getByRole("button", { name: "Stay" }).click()
      await tab("Main").click()
      await expect(description).toHaveValue(`Edited ${tag}`)
      await tab("Contracts").click()
      await page.getByRole("row", { name: new RegExp(name) }).click()
      await question.getByRole("button", { name: "Leave" }).click()
      await expect(page).toHaveURL(/\/contracts\/[0-9a-f-]{36}$/)
      await expect(page.locator('input[data-field="description"]')).toHaveValue(
        name
      )

      // «Назад» і F5 вертають туди, де людина була
      const contracts = async () => {
        await expect(tab("Contracts")).toHaveAttribute("aria-selected", "true")
        await expect(rows.first()).toContainText("Deal 000")
      }
      await page.goBack()
      await contracts()
      await page.reload()
      await page.waitForSelector("html[data-hydrated]")
      await contracts()
    }
    expect(errors).toEqual([])
  } finally {
    await context.close()
    await app.query("DELETE FROM app.contract WHERE owner_id = $1", [client])
    await app.query("DELETE FROM app.client WHERE id = $1", [client])
  }
})
