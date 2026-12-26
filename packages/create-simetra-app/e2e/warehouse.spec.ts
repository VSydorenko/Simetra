// Приклад «Склад» у браузері: від меню до збереженої накладної з рядками.
// Рухи й відмову за залишком у базі доводить `template/test/warehouse.db.test.ts`.
import { randomUUID } from "node:crypto"
import type { Page } from "@playwright/test"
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

/** Дата й рядки в картці нової накладної. */
async function enter(
  page: Page,
  lines: readonly (readonly [product: string, quantity: string])[]
) {
  await page.getByRole("textbox", { name: "date" }).click()
  await page.keyboard.type("12252026")
  await page.keyboard.press("Tab")
  await page.keyboard.type("0900AM")
  for (const [i, [product, quantity]] of lines.entries()) {
    await page.locator('[data-do="addLine"]').click()
    // Доступна назва поля рядка — назва колонки й номер рядка
    const field = page.getByRole("combobox", { name: `Product ${i + 1}` })
    await field.fill(product)
    await page.getByRole("option", { name: product, exact: true }).click()
    await expect(field).toHaveValue(product)
    await page
      .getByRole("textbox", { name: `Quantity ${i + 1}` })
      .fill(quantity)
  }
}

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

    await enter(page, [
      ["Product 3", "3"],
      ["Product 4", "2.5"],
    ])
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
    await page.getByRole("textbox", { name: "Comment" }).fill("fixed")
    await press("Save")
    await expect(page.locator('[data-region="card"]')).toHaveAttribute(
      "data-draft",
      "idle"
    )
    await expect(posted).toContainText("Posted")
    expect(await stock()).toEqual(["Expense 5", "Receipt 5"])
  } finally {
    await context.close()
  }
})

test("a new issue is saved and posted by one press, after its shortage is read and corrected", async ({
  app,
  browser,
}) => {
  const { runtime, claims } = app.runtimeAdmin
  const product = randomUUID()
  const receipt = randomUUID()
  await runtime.run(claims, {
    action: "create",
    object: { kind: "Catalog", name: "Product" },
    id: product,
    values: { description: "Nut" },
  })
  const object = { kind: "Document", name: "GoodsReceipt" } as const
  await runtime.run(claims, [
    {
      action: "create",
      object,
      id: receipt,
      values: { date: "2026-12-25T09:00:00Z" },
      tabularSections: {
        lines: [{ ref: randomUUID(), product, quantity: "5" }],
      },
    },
    { action: "post", object, id: receipt },
  ])
  const issues = () =>
    app.query(
      "SELECT i.id, i.posted, l.quantity::float8 AS quantity FROM app.goods_issue i JOIN app.goods_issue_lines l ON l.parent_id = i.id WHERE l.product_id = $1",
      [product]
    )

  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  try {
    const page = await context.newPage()
    await page.goto(`${app.origin}/goods-issues`)
    await page.waitForSelector("html[data-hydrated]")
    // Список людина вже впорядкувала: до нього ж вона має й повернутись
    const header = page.getByRole("columnheader", { name: "Comment" })
    await header.getByRole("button").click()
    await expect(header).toHaveAttribute("aria-sort", "ascending")
    const address = page.url()
    await page.locator('[data-action="create"]').click()
    await enter(page, [["Nut", "8"]])
    const post = page.getByRole("button", { name: "Save and post" })
    await post.click()
    await expect(page.locator("[data-shortage]")).toContainText("Nut")
    // Відмова не лишила документа, а введене — на місці
    expect(await issues()).toEqual([])
    const quantity = page.getByRole("textbox", { name: "Quantity 1" })
    await expect(quantity).toHaveValue("8.000")

    // Клавішами, як людина: `fill` виділяє текст в одному ході з фокусом, а поле
    // числа тоді ще ставить курсор за текстом без розрядів
    await quantity.click()
    await page.keyboard.press("ControlOrMeta+a")
    await page.keyboard.type("5")
    await post.click()
    // Далі це звичайна картка за своєю адресою
    await expect(page).toHaveURL(/\/goods-issues\/[0-9a-f-]{36}$/)
    await expect(page.locator('[data-hint="posted"]')).toContainText("Posted")
    const id = page.url().split("/").at(-1)!
    expect(await issues()).toEqual([{ id, posted: true, quantity: 5 }])
    await page.getByRole("button", { name: "To list" }).click()
    await expect(page).toHaveURL(address)
    await expect(page.locator(`[data-row-key="${id}"]`)).toBeVisible()
  } finally {
    await context.close()
  }
})
