import { randomUUID } from "node:crypto"
import { contextWithCookie } from "./browser"
import { test, expect } from "./fixtures"
import { grantRole } from "../scripts/lib/seed.mts"

const OUT = process.env.SHOTS_DIR!
test.use({ moment: true })

test("shots", async ({ app, browser }) => {
  const { runtime, claims } = app.runtimeAdmin
  await grantRole(runtime, claims.sub, app.users.b.id, "WarehouseKeeper")
  const make = async (name: string, description: string, over: object = {}) => {
    const id = randomUUID()
    const values = { description, ...(name === "Client" ? { owner: app.users.b.id } : {}), ...over }
    await runtime.run(claims, { action: "create", object: { kind: "Catalog", name }, id, values })
    return id
  }
  const products = [], clients = []
  for (const n of ["Анкер 10×80", "Болт М8", "Дюбель 6×40", "Профіль UD 27", "Саморіз 3,5×35", "Шайба М8"]) products.push(await make("Product", n))
  for (const n of ["ПП «Вектор»", "ТОВ «Гранд-Буд»", "ПП «Майстер»", "ФОП Савчук"]) clients.push(await make("Client", n))
  const contracts: string[] = []
  for (const owner of clients) contracts.push(await make("Contract", "Договір", { owner }))
  const post = async (name: string, values: object, lines: [string, string][]) => {
    const id = randomUUID(), object = { kind: "Document", name }
    await runtime.run(claims, [
      { action: "create", object, id, values, tabularSections: { lines: lines.map(([product, quantity]) => ({ ref: randomUUID(), product, quantity, ...(name === "GoodsIssue" ? { price: "10" } : {}) })) } },
      { action: "post", object, id },
    ])
  }
  const now = new Date(), month = now.toISOString().slice(0, 7)
  await post("GoodsReceipt", { date: `${month}-01T09:00:00Z` }, products.map((p, i) => [p, `${900 + i * 50}`]))
  for (let i = 0; i < 14; i++)
    await post("GoodsIssue", { date: `${month}-0${2 + (i % 7)}T09:00:00Z`, ...(i === 13 ? {} : { client: clients[i % 4], contract: contracts[i % 4] }) },
      [0, 1, 2].map((k) => [products[(i + k * 2) % 6]!, `${5 + ((i * 7 + k * 3) % 40)}`]))

  for (const [width, height] of [[1280, 800], [390, 844]] as const)
    for (const scheme of ["light", "dark"] as const) {
      const phone = width < 760
      const context = await contextWithCookie(browser, app, app.users.b.cookie, phone ? { hasTouch: true, isMobile: true } : {})
      const page = await context.newPage()
      page.setDefaultTimeout(8000)
      await page.setViewportSize({ width, height })
      await page.emulateMedia({ colorScheme: scheme })
      const shot = async (name: string) => { await page.waitForTimeout(350); await page.screenshot({ path: `${OUT}/${name}-${width}-${scheme}.png` }) }
      await page.goto(`${app.origin}/reports/sales`)
      await page.waitForSelector("html[data-hydrated]")
      await page.locator("[data-region=report] [data-action=settings]").click()
      const window = page.locator("[data-region=report-settings]")
      const fields = page.locator("[data-region=report-fields]")
      const item = (name: string) => window.locator("[role=treeitem]").filter({ has: page.locator(".simetra-tree__name").getByText(name, { exact: true }) })
      const field = (name: string) => fields.locator("[role=treeitem]").filter({ has: page.locator(".simetra-tree__name").getByText(name, { exact: true }) }).first()
      const press = async (act: string, words: string) => {
        if (!phone || act === "add") return window.locator(`[data-press=${act}]`).click()
        await window.locator("[data-action=acts]").click()
        await page.locator(`[data-do=${act}]`).click()
      }
      const take = async (name: string) => { await field(name).click(); await fields.locator("[data-action=take]").click(); await expect(fields).toHaveCount(0) }
      await expect(window).toBeVisible()
      await shot("02-open")
      await item("Товар").click()
      await shot("03-field")
      if (phone) { await window.locator("[data-action=acts]").click(); await shot("08-acts"); await page.keyboard.press("Escape") }
      await press("newTable", "")
      await expect(fields).toBeVisible()
      await shot("06-pick")
      await field("Клієнт").locator(".simetra-tree__sign").click()
      await field("Країна").click()
      await shot("06b-deep")
      await field("Клієнт").locator(".simetra-tree__sign").click()
      await field("Товар").locator(".simetra-tree__sign").click()
      await field("Група").click()
      await shot("06c-product")
      await fields.getByRole("searchbox").fill("країна код")
      await shot("07-search")
      await fields.getByRole("searchbox").fill("")
      await take("Клієнт")
      await item("Колонки").click()
      await shot("05-cols")
      await window.locator("[data-action=apply]").click()
      await shot("09-refused")
      await press("add", "")
      await take("Місяць")
      await window.locator("[role=treeitem][aria-level='2']").nth(1).click()
      await window.locator("[data-action=own-measures]:visible").check()
      await shot("04-table")
      await window.getByRole("tab", { name: "Порядок" }).click()
      await shot("12-table-order")
      await window.getByRole("tab", { name: "Відбір" }).click()
      await window.locator("[data-action=add-filter]:visible").click()
      await shot("13-filter-pick")
      await take("Товар")
      await window.getByRole("button", { name: /^Товар: / }).filter({ visible: true }).click()
      await page.getByRole("combobox", { name: "Товар", exact: true }).fill("Болт")
      await page.getByRole("option", { name: "Болт М8" }).click()
      await page.getByRole("button", { name: "Застосувати" }).click()
      await shot("14-table-filter")
      await item("Товар").click()
      await press("add", "")
      await field("Клієнт").click({ force: true })
      await shot("10-twice")
      await fields.getByRole("button", { name: "Скасувати" }).click()
      await window.locator("[data-action=apply]").click()
      await expect(page.locator("[data-part='1'] [data-row-key]").first()).toBeVisible({ timeout: 20000 })
      await shot("11-report")
      await context.close()
    }
})
