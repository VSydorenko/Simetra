// Приклад «Склад» у браузері: від меню до збереженої накладної з рядками.
// Рухи й відмову за залишком у базі доводить `template/test/warehouse.db.test.ts`.
import { randomUUID } from "node:crypto"
import { grantRole, revokeRole } from "../scripts/lib/seed.mts"
import { contextWithCookie } from "./browser"
import { expect, test, type App } from "./fixtures"

const ROLE = "WarehouseKeeper"

// Застосунок один на воркер: роль складу B має лише на час цього файлу
const change = (app: App, step: typeof grantRole) =>
  step(
    app.runtimeAdmin.runtime,
    app.runtimeAdmin.claims.sub,
    app.users.b.id,
    ROLE
  )
test.beforeAll(({ app }) => change(app, grantRole))
test.afterAll(({ app }) => change(app, revokeRole))

test("a receipt with two lines is created from the menu and shown in the list", async ({
  app,
  browser,
}) => {
  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  try {
    const page = await context.newPage()
    await page.goto(`${app.origin}/`)
    await page.waitForSelector("html[data-hydrated]")
    await page.getByRole("link", { name: "Goods receipts" }).click()
    await page.locator('[data-action="create"]').click()
    await expect(page).toHaveURL(`${app.origin}/goods-receipts/new`)

    await page.getByRole("textbox", { name: "date" }).click()
    await page.keyboard.type("12252026")
    await page.keyboard.press("Tab")
    await page.keyboard.type("0900AM")
    for (const [place, product, quantity] of [
      [1, "Product 3", "3"],
      [2, "Product 4", "2.5"],
    ] as const) {
      await page.locator('[data-do="addLine"]').click()
      // Доступна назва поля рядка — назва колонки й номер рядка
      const field = page.getByRole("combobox", { name: `Product ${place}` })
      await field.fill(product)
      await page.getByRole("option", { name: product, exact: true }).click()
      await expect(field).toHaveValue(product)
      await page
        .getByRole("textbox", { name: `Quantity ${place}` })
        .fill(quantity)
    }
    await page.getByRole("button", { name: "Save", exact: true }).click()
    await expect(page).toHaveURL(/\/goods-receipts\/[0-9a-f-]{36}$/)

    const id = page.url().split("/").at(-1)!
    expect(
      await app.query(
        "SELECT p.description AS product, l.quantity::float8 AS quantity FROM app.goods_receipt_lines l JOIN app.product p ON p.id = l.product_id WHERE l.parent_id = $1 ORDER BY l.line_number",
        [id]
      )
    ).toEqual([
      { product: "Product 3", quantity: 3 },
      { product: "Product 4", quantity: 2.5 },
    ])
    await page.getByRole("link", { name: "Goods receipts" }).click()
    await expect(page.locator(`[data-row-key="${id}"]`)).toBeVisible()
  } finally {
    await context.close()
  }
})

test("a person posts a receipt, reads the shortage, undoes the posting and posts again", async ({
  app,
  browser,
}) => {
  const { runtime, claims } = app.runtimeAdmin
  // Товар свій: залишок інших випадків цього файлу сюди не заходить
  const product = randomUUID()
  const receipt = randomUUID()
  const issue = randomUUID()
  await runtime.run(claims, {
    action: "create",
    object: { kind: "Catalog", name: "Product" },
    id: product,
    values: { description: "Bolt" },
  })
  for (const [name, id] of [
    ["GoodsReceipt", receipt],
    ["GoodsIssue", issue],
  ] as const)
    await runtime.run(claims, {
      action: "create",
      object: { kind: "Document", name },
      id,
      values: { date: "2026-12-25T09:00:00Z" },
      tabularSections: {
        lines: [{ ref: randomUUID(), product, quantity: "5" }],
      },
    })
  const stock = async () =>
    (
      await app.query(
        "SELECT movement_type AS type, quantity::float8 AS quantity FROM app.stock WHERE product_id = $1 ORDER BY 1",
        [product]
      )
    ).map(({ type, quantity }) => `${String(type)} ${String(quantity)}`)

  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  try {
    const page = await context.newPage()
    const open = async (path: string) => {
      await page.goto(`${app.origin}/${path}`)
      await page.waitForSelector("html[data-hydrated]")
    }
    const press = (name: string) =>
      page.getByRole("button", { name, exact: true }).click()
    const posted = page.locator('[data-hint="posted"]')
    const shortage = page.locator("[data-shortage]")

    // Порожня дата називає себе біля поля, а не загальним текстом
    await open("goods-receipts/new")
    await press("Save")
    await expect(page.locator('[data-field-slot="date"]')).toContainText(
      "Fill in this field."
    )

    // Товару ще немає: картка каже, чого й де бракує, рухів немає
    await open(`goods-issues/${issue}`)
    await press("Post")
    await expect(shortage).toHaveText(
      " Not enough: Quantity, Stock; Product: Bolt"
    )
    expect(await stock()).toEqual([])

    // З правками проводиться те, що видно
    await open(`goods-receipts/${receipt}`)
    await page.getByRole("textbox", { name: "Comment" }).fill("first")
    await press("Save and post")
    await expect(posted).toContainText("Posted")
    const comment = "SELECT comment FROM app.goods_receipt WHERE id = $1"
    expect(await app.query(comment, [receipt])).toEqual([{ comment: "first" }])
    expect(await stock()).toEqual(["Receipt 5"])

    await open(`goods-issues/${issue}`)
    await press("Post")
    await expect(posted).toContainText("Posted")

    // Товар уже видано: ні скасувати прихід, ні загубити введене
    await open(`goods-receipts/${receipt}`)
    await press("Undo posting")
    await expect(shortage).toContainText("Bolt")
    await expect(posted).toBeVisible()
    expect(await stock()).toEqual(["Expense 5", "Receipt 5"])

    await open(`goods-issues/${issue}`)
    await press("Undo posting")
    await expect(posted).toHaveCount(0)
    expect(await stock()).toEqual(["Receipt 5"])
    await page.getByRole("textbox", { name: "Comment" }).fill("again")
    await press("Save and post")
    await expect(posted).toContainText("Posted")
    // Проведений править та сама кнопка «Зберегти», і він лишається проведений
    // Що документ записав, видно на ньому самому
    await press("Movements")
    const movement = page.locator('[data-movements$=".Stock"] [data-row-key]')
    await expect(movement).toHaveCount(1)
    await expect(movement).toContainText("Expense")
    await expect(movement).toContainText("Bolt")
    await expect(movement).toContainText("5.000")
    await page.getByRole("textbox", { name: "Comment" }).fill("fixed")
    await press("Save")
    await expect(page.locator('[data-region="card"]')).toHaveAttribute(
      "data-draft",
      "idle"
    )
    await expect(posted).toContainText("Posted")
    await expect(movement).toContainText("5.000")
    expect(await stock()).toEqual(["Expense 5", "Receipt 5"])
  } finally {
    await context.close()
  }
})
