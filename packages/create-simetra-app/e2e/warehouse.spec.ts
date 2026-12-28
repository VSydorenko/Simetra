// Приклад «Склад» у браузері: від меню до збереженої накладної з рядками.
// Рухи й відмову за залишком у базі доводить `template/test/warehouse.db.test.ts`.
import { randomUUID } from "node:crypto"
import type { Page } from "@playwright/test"
import { grantRole, revokeRole } from "../scripts/lib/seed.mts"
import { contextWithCookie, menuLink, placeLink } from "./browser"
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

const quantityOf = (page: Page, line: number) =>
  page.getByRole("textbox", { name: `Quantity ${line}` })
/** Кількість у спокої має масштаб реквізиту: `7.000`. */
const shown = (quantity: number) => quantity.toFixed(3)

/** Кнопка підсумка рядка `line` на вузькій картці: номер і перша колонка. */
const summaryOf = (page: Page, line: number) =>
  page
    .locator("tr[data-line-key]")
    .nth(line - 1)
    .locator("[data-line-toggle]")

/** Дія рядка `line` (від 1) з його меню «…». */
async function lineAction(page: Page, line: number, name: string) {
  await page.getByRole("button", { name: `Actions for line ${line}` }).click()
  await page.getByRole("menuitem", { name, exact: true }).click()
  await expect(page.getByRole("menu")).toHaveCount(0)
}

/** Ціна, яку вимагає рядок видаткової; прибуткова ціни не має. */
const priceIn = (name: string) => (name === "GoodsIssue" ? { price: "10" } : {})

/** Дата й рядки в картці нової накладної; `price` — лише у видатковій. */
async function enter(
  page: Page,
  lines: readonly (readonly [
    product: string,
    quantity: string,
    typed?: string,
  ])[],
  price?: string
) {
  await page.getByRole("textbox", { name: "date" }).fill("2026-12-25 09:00")
  for (const [i, [product, quantity, typed = product]] of lines.entries()) {
    await page.locator('[data-do="addLine"]').click()
    // Доступна назва поля рядка — назва колонки й номер рядка
    const field = page.getByRole("combobox", { name: `Product ${i + 1}` })
    await field.fill(typed)
    // Знайдений за кодом варіант каже й код
    await page
      .getByRole("option", { name: new RegExp(`^${product}(?: Code: .+)?$`) })
      .click()
    await expect(field).toHaveValue(product)
    await page
      .getByRole("textbox", { name: `Quantity ${i + 1}` })
      .fill(quantity)
    if (price !== undefined)
      await page.getByRole("textbox", { name: `Price ${i + 1}` }).fill(price)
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
    await menuLink(page, "Goods receipts").click()
    await page.locator('[data-action="create"]').click()
    await expect(page).toHaveURL(`${app.origin}/goods-receipts/new`)
    await expect(page).toHaveTitle(
      "New record — Goods receipt — Template application"
    )

    // Перший товар людина знаходить за кодом, без нулів попереду
    const [product] = await app.query(
      "SELECT code FROM app.product WHERE description = 'Product 3'"
    )
    await enter(page, [
      ["Product 3", "3", String(product!.code).replace(/^0+/, "")],
      ["Product 4", "2.5"],
    ])
    await page.getByRole("button", { name: "Save", exact: true }).click()
    await expect(page).toHaveURL(/\/goods-receipts\/[0-9a-f-]{36}$/)

    await expect(page).toHaveTitle(
      /^No\. \d+ dated [\d-]{10} — Goods receipt — Template application$/
    )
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
    await menuLink(page, "Goods receipts").click()
    const row = page.locator(`[data-row-key="${id}"]`)
    await expect(row).toBeVisible()
    // Номер починається з нулів, а людина набирає лише його кінець
    const number = await row.locator('[data-field="number"]').textContent()
    await page
      .getByRole("textbox", { name: "Search" })
      .fill(number!.replace(/^0+/, ""))
    await expect(page).toHaveURL(/[?&]q=/)
    await expect(row).toBeVisible()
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
        lines: [
          { ref: randomUUID(), product, quantity: "5", ...priceIn(name) },
        ],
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
    const choose = async (name: string) => {
      await press("More actions")
      await page.getByRole("menuitem", { name, exact: true }).click()
    }
    const posted = page.locator('[data-hint="posted"]')
    const shortage = page.locator("[data-shortage]")

    // Товару ще немає: картка каже, чого й де бракує, рухів немає
    await open(`goods-issues/${issue}`)
    await press("Post")
    await expect(shortage).toHaveText(
      "Not enough left: Product — Bolt (Goods in stock, Quantity)."
    )
    expect(await stock()).toEqual([])

    // З правками проводиться те, що видно
    await open(`goods-receipts/${receipt}`)
    // Стерта дата збереженого називає себе біля поля, а не загальним текстом
    const date = page.getByRole("textbox", { name: "date" })
    const saved = await date.inputValue()
    await date.fill("")
    // Доки людина набирає, слова сховані: спершу піти з поля
    await date.press("Tab")
    const refusal = page.locator(
      '[data-field-slot="date"] .simetra-field__error'
    )
    await expect(refusal).toBeVisible()
    await expect(refusal).toContainText("Fill in this field.")
    await date.fill(saved)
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
    // Що документ записав, видно на ньому самому
    const tab = (name: string) => page.getByRole("tab", { name }).click()
    await tab("Movements")
    await expect(page.locator('[data-hint="posted-at"]')).toContainText(
      "Posted"
    )
    const movement = page.locator('[data-movements$=".Stock"] [data-row-key]')
    await expect(movement).toHaveCount(1)
    await expect(movement).toContainText("Expense")
    await expect(movement).toContainText("Bolt")
    await expect(movement).toContainText("5.000")
    // Проведений править та сама кнопка «Зберегти», і він лишається проведений
    await tab("Main")
    await page.getByRole("textbox", { name: "Comment" }).fill("fixed")
    await quantityOf(page, 1).fill("4")
    await tab("Movements")
    await expect(page.locator("[data-hint=movements-of-saved]")).toBeVisible()
    await press("Save")
    await expect(page.locator('[data-region="card"]')).toHaveAttribute(
      "data-draft",
      "idle"
    )
    await expect(posted).toContainText("Posted")
    // Правка рядків перепроводить його: відкриті рухи вже нові
    await expect(movement).toContainText("4.000")
    expect(await stock()).toEqual(["Expense 4", "Receipt 5"])

    // Позначка проведеного скасовує проведення, тож спершу питає
    const marked = page.locator('[data-hint="deletion-marked"]')
    await choose("Mark for deletion")
    await expect(page.getByRole("alertdialog")).toContainText("will be undone")
    await press("Do not mark")
    await expect(posted).toBeVisible()
    expect(await stock()).toEqual(["Expense 4", "Receipt 5"])
    await choose("Mark for deletion")
    await press("Mark")
    await expect(marked).toBeVisible()
    await expect(posted).toHaveCount(0)
    expect(await stock()).toEqual(["Receipt 5"])
    // Без перезавантаження: те саме меню знімає й знову ставить, уже без питання
    await choose("Remove the deletion mark")
    await expect(marked).toHaveCount(0)
    await choose("Mark for deletion")
    await expect(marked).toBeVisible()
    await placeLink(page).click()
    const row = page.locator(`[data-row-key="${issue}"]`)
    await expect(row).toContainText("Marked for deletion")
    // Зняття питання не має й проведення не повертає
    await open(`goods-issues/${issue}`)
    await choose("Remove the deletion mark")
    await expect(marked).toHaveCount(0)
    await expect(posted).toHaveCount(0)
    expect(await stock()).toEqual(["Receipt 5"])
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
    await enter(page, [["Nut", "8"]], "10")
    const post = page.getByRole("button", { name: "Save and post" })
    await post.click()
    await expect(page.locator("[data-shortage]")).toContainText("Nut")
    // Відмова не лишила документа, а введене — на місці
    expect(await issues()).toEqual([])
    await expect(quantityOf(page, 1)).toHaveValue(shown(8))

    await quantityOf(page, 1).fill("5")
    await post.click()
    // Далі це звичайна картка за своєю адресою
    await expect(page).toHaveURL(/\/goods-issues\/[0-9a-f-]{36}$/)
    await expect(page.locator('[data-hint="posted"]')).toContainText("Posted")
    const id = page.url().split("/").at(-1)!
    expect(await issues()).toEqual([{ id, posted: true, quantity: 5 }])
    await placeLink(page).click()
    await expect(page).toHaveURL(address)
    await expect(page.locator(`[data-row-key="${id}"]`)).toBeVisible()
  } finally {
    await context.close()
  }
})

/** Свій товар і накладна з рядками; повертає, як читати рядки й рухи. */
async function given(
  app: App,
  names: readonly string[],
  lines: readonly (readonly [product: number, quantity: string])[]
) {
  const { runtime, claims } = app.runtimeAdmin
  const products = names.map(() => randomUUID())
  for (const [i, description] of names.entries())
    await runtime.run(claims, {
      action: "create",
      object: { kind: "Catalog", name: "Product" },
      id: products[i]!,
      values: { description },
    })
  const receipt = randomUUID()
  const document = (
    name: "GoodsReceipt" | "GoodsIssue",
    id: string,
    of: typeof lines
  ) =>
    ({
      action: "create",
      object: { kind: "Document", name },
      id,
      values: { date: "2026-12-25T09:00:00Z" },
      tabularSections: {
        lines: of.map(([product, quantity]) => ({
          ref: randomUUID(),
          product: products[product]!,
          quantity,
          ...priceIn(name),
        })),
      },
    }) as const
  await runtime.run(claims, document("GoodsReceipt", receipt, lines))
  return {
    receipt,
    /** Проведена видаткова накладна. */
    async issued(of: typeof lines) {
      const id = randomUUID()
      const create = document("GoodsIssue", id, of)
      await runtime.run(claims, [
        create,
        { action: "post", object: create.object, id },
      ])
      return id
    },
    stored: async () =>
      (
        await app.query(
          "SELECT p.description AS product, l.quantity::float8 AS quantity FROM app.goods_receipt_lines l JOIN app.product p ON p.id = l.product_id WHERE l.parent_id = $1 ORDER BY l.line_number",
          [receipt]
        )
      ).map(
        ({ product, quantity }) => `${String(product)} ${String(quantity)}`
      ),
    stock: async () =>
      (
        await app.query(
          "SELECT p.description AS product, s.movement_type AS type, s.quantity::float8 AS quantity FROM app.stock s JOIN app.product p ON p.id = s.product_id WHERE s.product_id = ANY ($1) ORDER BY 1, 2",
          [products]
        )
      ).map((row) => [row.product, row.type, row.quantity].join(" ")),
  }
}

const press = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true }).click()
async function openCard(page: Page, app: App, path: string) {
  await page.goto(`${app.origin}/${path}`)
  await page.waitForSelector("html[data-hydrated]")
}

test("the lines of a saved receipt are changed, added and removed, also once it is posted", async ({
  app,
  browser,
}) => {
  const o = await given(
    app,
    ["Washer", "Screw", "Hinge"],
    [
      [0, "5"],
      [1, "1"],
    ]
  )
  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  try {
    const page = await context.newPage()
    await openCard(page, app, `goods-receipts/${o.receipt}`)
    await quantityOf(page, 1).fill("7")
    await lineAction(page, 2, "Remove line")
    await page.locator('[data-do="addLine"]').click()
    const product = page.getByRole("combobox", { name: "Product 2" })
    await product.fill("Hinge")
    await page.getByRole("option", { name: "Hinge", exact: true }).click()
    await quantityOf(page, 2).fill("4")
    await press(page, "Save")
    await expect.poll(o.stored).toEqual(["Washer 7", "Hinge 4"])

    await page.reload()
    await page.waitForSelector("html[data-hydrated]")
    await expect(quantityOf(page, 1)).toHaveValue(shown(7))
    await expect(product).toHaveValue("Hinge")
    await expect(quantityOf(page, 2)).toHaveValue(shown(4))
    await expect(quantityOf(page, 3)).toHaveCount(0)

    // Проведений править та сама таблиця, і рухи йдуть за рядками
    await press(page, "Post")
    await expect(page.locator('[data-hint="posted"]')).toContainText("Posted")
    await quantityOf(page, 1).fill("10")
    await press(page, "Save")
    await expect.poll(o.stock).toEqual(["Hinge Receipt 4", "Washer Receipt 10"])

    // Брак називає товар; введене на місці, на сервері нічого не змінилось
    const issue = await o.issued([[0, "3"]])
    await openCard(page, app, `goods-issues/${issue}`)
    await quantityOf(page, 1).fill("99")
    await press(page, "Save")
    await expect(page.locator("[data-shortage]")).toContainText("Washer")
    await expect(quantityOf(page, 1)).toHaveValue(shown(99))
    expect(await o.stock()).toEqual([
      "Hinge Receipt 4",
      "Washer Expense 3",
      "Washer Receipt 10",
    ])
  } finally {
    await context.close()
  }
})

test("a line added in another window is not lost: the save is a conflict", async ({
  app,
  browser,
}) => {
  const o = await given(app, ["Rivet", "Clamp"], [[0, "5"]])
  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  try {
    const [mine, theirs] = [await context.newPage(), await context.newPage()]
    for (const page of [mine, theirs])
      await openCard(page, app, `goods-receipts/${o.receipt}`)
    await quantityOf(mine, 1).fill("6")

    await theirs.locator('[data-do="addLine"]').click()
    await theirs.getByRole("combobox", { name: "Product 2" }).fill("Clamp")
    await theirs.getByRole("option", { name: "Clamp", exact: true }).click()
    await quantityOf(theirs, 2).fill("2")
    await press(theirs, "Save")
    await expect.poll(o.stored).toEqual(["Rivet 5", "Clamp 2"])

    await press(mine, "Save")
    await expect(mine.locator('[data-region="card"]')).toHaveAttribute(
      "data-draft",
      "conflict"
    )
    await expect(quantityOf(mine, 1)).toHaveValue(shown(6))
    expect(await o.stored()).toEqual(["Rivet 5", "Clamp 2"])
  } finally {
    await context.close()
  }
})

test("two people change one receipt: the second sees both sets of lines and keeps their own", async ({
  app,
  browser,
}) => {
  const { runtime, claims } = app.runtimeAdmin
  const [rivet, pin, receipt, line] = Array.from({ length: 4 }, () =>
    randomUUID()
  ) as [string, string, string, string]
  for (const [id, description] of [
    [rivet, "Rivet"],
    [pin, "Split pin"],
  ] as const)
    await runtime.run(claims, {
      action: "create",
      object: { kind: "Catalog", name: "Product" },
      id,
      values: { description },
    })
  await runtime.run(claims, {
    action: "create",
    object: { kind: "Document", name: "GoodsReceipt" },
    id: receipt,
    values: { date: "2026-12-25T09:00:00Z" },
    tabularSections: { lines: [{ ref: line, product: rivet, quantity: "5" }] },
  })
  const stored = () =>
    app.query(
      "SELECT id, product_id, quantity::float8 AS quantity FROM app.goods_receipt_lines WHERE parent_id = $1 ORDER BY line_number",
      [receipt]
    )

  const mine = await contextWithCookie(browser, app, app.users.b.cookie)
  const theirs = await contextWithCookie(browser, app, app.users.b.cookie)
  try {
    const open = async (context: typeof mine) => {
      const page = await context.newPage()
      await page.goto(`${app.origin}/goods-receipts/${receipt}`)
      await page.waitForSelector("html[data-hydrated]")
      return page
    }
    const [me, other] = [await open(mine), await open(theirs)]
    const save = (page: Page) =>
      page.getByRole("button", { name: "Save", exact: true }).click()
    const quantity = me.getByRole("textbox", { name: "Quantity 1" })
    await quantity.fill("6")

    // Інша людина прибирає цей рядок і ставить свій
    await lineAction(other, 1, "Remove line")
    await other.locator('[data-do="addLine"]').click()
    const product = other.getByRole("combobox", { name: "Product 1" })
    await product.fill("Split pin")
    await other.getByRole("option", { name: "Split pin", exact: true }).click()
    await other.getByRole("textbox", { name: "Quantity 1" }).fill("7")
    await save(other)
    await expect
      .poll(async () => (await stored()).map((l) => l.quantity))
      .toEqual([7])

    await save(me)
    // Та сама дія стоїть двічі: угорі картки й поруч із вибором рядків
    const transfer = me
      .getByRole("group", { name: "Lines" })
      .getByRole("button", { name: "Transfer my changes" })
    await expect(
      me.getByRole("rowheader", { name: "1 only in yours" })
    ).toBeVisible()
    const server = me.getByRole("table", { name: "Lines on the server" })
    await expect(server).toContainText("only on the server")
    await expect(server).toContainText("Split pin")
    await expect(transfer).toHaveAttribute("aria-disabled", "true")

    await me.getByRole("button", { name: "Keep mine" }).click()
    await transfer.click()
    await expect(server).toHaveCount(0)
    // Перенесення ще нічого не записало
    expect((await stored()).map((l) => l.quantity)).toEqual([7])
    await save(me)
    await expect
      .poll(stored)
      .toEqual([{ id: line, product_id: rivet, quantity: 6 }])
  } finally {
    await mine.close()
    await theirs.close()
  }
})

test("a phone: the line buttons are on the screen, and Cancel asks before the input goes", async ({
  app,
  browser,
}) => {
  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  try {
    const page = await context.newPage()
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(`${app.origin}/goods-receipts/new`)
    await page.waitForSelector("html[data-hydrated]")
    await enter(page, [["Product 3", "3"]])
    const quantity = page.getByRole("textbox", { name: "Quantity 1" })
    const actions = page.getByRole("button", { name: "Actions for line 1" })
    // Без прокрутки рамки таблиці вбік
    const box = (await actions.boundingBox())!
    expect(box.x + box.width).toBeLessThanOrEqual(390)
    await expect(quantity).toBeInViewport({ ratio: 1 })

    // Межу числа поле каже саме, до збереження
    await quantity.fill("-3")
    await quantity.press("Tab")
    await expect(page.getByText("Must be greater than zero.")).toBeVisible()
    await quantity.fill("3")
    await quantity.press("Tab")
    await expect(page.getByText("Must be greater than zero.")).toHaveCount(0)

    // Невибраний клієнт лишається з відмовою, а перший натиск під полем діє
    const client = page.getByRole("combobox", { name: "Client" })
    await client.click()
    await page.keyboard.type("nobody")
    await page.locator('[data-do="addLine"]').click()
    await expect(client).toHaveValue("nobody")
    await expect(page.getByRole("combobox", { name: "Product 2" })).toHaveCount(
      1
    )
    await lineAction(page, 2, "Remove line")

    await page.getByRole("button", { name: "Cancel" }).click()
    await page.getByRole("button", { name: "Stay" }).click()
    // Другий рядок, доки його не видалили, згорнув перший
    await summaryOf(page, 1).click()
    await expect(quantity).toHaveValue("3.000")
    await lineAction(page, 1, "Remove line")
    await expect(quantity).toHaveCount(0)
  } finally {
    await context.close()
  }
})

test("a line reads as text and does not move: at rest, in focus and while it is saved", async ({
  app,
  browser,
}) => {
  const o = await given(
    app,
    ["Long washer", "Wing nut"],
    [
      [0, "5"],
      [1, "1"],
    ]
  )
  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  try {
    const page = await context.newPage()
    await page.setViewportSize({ width: 1280, height: 900 })
    await openCard(page, app, `goods-receipts/${o.receipt}`)
    const quantity = quantityOf(page, 1)
    await expect(quantity).toHaveValue("5.000")
    /** Верх і висота обох рядків. */
    const rows = () =>
      page.locator("tr[data-line-key]").evaluateAll((all) =>
        all.map((row) => {
          const { top, height } = row.getBoundingClientRect()
          return [top - row.parentElement!.getBoundingClientRect().top, height]
        })
      )
    const border = () =>
      quantity.evaluate((input) => getComputedStyle(input).borderTopColor)
    // Останній рядок дільника не має: під ним лінія низу рамки
    const still = [
      [0, 36],
      [36, 36],
    ]
    expect(await rows()).toEqual(still)
    expect(await border()).toBe("rgba(0, 0, 0, 0)")

    await quantity.click()
    await expect.poll(border).not.toBe("rgba(0, 0, 0, 0)")
    expect(await rows()).toEqual(still)
    await quantity.fill("7")

    // Доки запис іде, у клітинках — показ
    let release = () => {}
    const held = new Promise<void>((go) => (release = go))
    await page.route("**/_serverFn/**", async (route) => {
      await held
      await route.continue()
    })
    await press(page, "Save")
    await expect(quantity).toHaveCount(0)
    expect(await rows()).toEqual(still)
    release()
    await expect(quantity).toHaveValue("7.000")
    expect(await rows()).toEqual(still)
  } finally {
    await context.close()
  }
})

test("a phone: a line folds into a summary, and what is half-typed stays open", async ({
  app,
  browser,
}) => {
  const o = await given(
    app,
    ["Flat washer", "Cap nut"],
    [
      [0, "5"],
      [1, "1"],
    ]
  )
  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  try {
    const page = await context.newPage()
    await page.setViewportSize({ width: 390, height: 844 })
    await openCard(page, app, `goods-receipts/${o.receipt}`)
    const product = (line: number) =>
      page.getByRole("combobox", { name: `Product ${line}` })
    // Згорнуті поля не доступні ні клавіатурі, ні диктору
    await expect(summaryOf(page, 1)).toHaveAccessibleName("1 Flat washer")
    await expect(product(1)).toHaveCount(0)
    const row = page.locator("tr[data-line-key]").first()
    await expect(row).toContainText("5.000")
    expect((await row.boundingBox())!.height).toBeLessThanOrEqual(85)

    await summaryOf(page, 1).click()
    await expect(summaryOf(page, 1)).toHaveAttribute("aria-expanded", "true")
    await product(1).click()
    await page.keyboard.press("ControlOrMeta+a")
    await page.keyboard.type("nobody")
    // Натиск на інший рядок: перший каже відмову й лишається
    await summaryOf(page, 2).click()
    await expect(quantityOf(page, 2)).toBeVisible()
    await expect(product(1)).toHaveValue("nobody")
    await expect(product(1)).toHaveAttribute("aria-invalid", "true")

    // Поворот: на широкій картці видно всі поля, кнопок підсумка немає
    await page.setViewportSize({ width: 1100, height: 800 })
    await expect(summaryOf(page, 1)).toBeHidden()
    await expect(product(1)).toHaveValue("nobody")
    await expect(product(2)).toBeVisible()
    // Пишуть на широкій: після повороту поле на екрані й тримає фокус
    await quantityOf(page, 2).fill("4")
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(quantityOf(page, 2)).toBeFocused()
    await expect(quantityOf(page, 2)).toHaveValue("4")
    await expect(product(1)).toHaveValue("nobody")
  } finally {
    await context.close()
  }
})

for (const width of [1280, 390])
  test(`an incomplete issue says everything it lacks at once, ${width} px wide`, async ({
    app,
    browser,
  }, testInfo) => {
    const { runtime, claims } = app.runtimeAdmin
    const tag = randomUUID().slice(0, 8)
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
    const client = await create("Client", { description: `Buyer ${tag}` })
    const deal = `Deal ${tag}`
    await create("Contract", { description: deal, owner: client })
    const product = await create("Product", { description: `Rivet ${tag}` })
    const date = "2026-12-25T09:00:00Z"
    const [issue, receipt] = [randomUUID(), randomUUID()]
    // Бракує договору й ціни двох рядків: перший рядок — цілий
    await runtime.run(claims, {
      action: "create",
      object: { kind: "Document", name: "GoodsIssue" },
      id: issue,
      values: { date, client },
      tabularSections: {
        lines: ["10", "0", "0"].map((price) => ({
          ref: randomUUID(),
          product,
          quantity: "1",
          price,
        })),
      },
    })
    const isPosted = async () =>
      (
        await app.query<{ posted: boolean }>(
          "SELECT posted FROM app.goods_issue WHERE id = $1",
          [issue]
        )
      )[0]!.posted
    const context = await contextWithCookie(browser, app, app.users.b.cookie)
    try {
      const page = await context.newPage()
      await page.setViewportSize({ width, height: 844 })
      const isNarrow = width < 620
      await openCard(page, app, `goods-issues/${issue}`)
      const picture = (name: string) =>
        page.screenshot({
          path: testInfo.outputPath(`${name}-${width}.png`),
          fullPage: true,
        })
      const band = page.locator("[data-reasons]")
      const next = page.getByRole("button", { name: "Go to the next reason" })
      const contract = page.getByRole("combobox", { name: "Contract" })
      const price = (line: number) =>
        page.getByRole("textbox", { name: `Price ${line}`, exact: true })
      const cells = page.locator(
        'tr[data-line-key] td:has(input[data-field="price"])'
      )
      const words = "Enter a price: goods are not sold without one"
      const wide = isNarrow
        ? undefined
        : (await cells.nth(1).boundingBox())!.width

      // Один натиск — усі причини, кожна біля свого місця; фокус на першій
      await press(page, "Post")
      await expect(band).toHaveText("Not posted. Reasons: 3")
      await expect(contract).toBeFocused()
      await expect(contract).toHaveAccessibleDescription(
        /Choose a contract: an issue to this client is not posted without one/
      )
      const lines = page.locator("tr[data-line-key]")
      await expect(cells.nth(1)).toContainText(words)
      await expect(cells.nth(2)).toContainText(words)
      await expect(cells.nth(0)).not.toContainText(words)
      // На телефоні перший рядок із причиною розгорнуто, решта каже число
      await expect(price(2)).toBeVisible()
      if (isNarrow) {
        await expect(price(3)).toBeHidden()
        await expect(lines.nth(2).locator("[data-line-reasons]")).toHaveText(
          "Reasons: 1"
        )
        await expect(lines.nth(2).locator("[data-line-reasons]")).toBeVisible()
      }
      await picture("reasons")

      // Далі за порядком форми, на телефоні рядок розгортається сам; потім по колу
      for (const line of [2, 3]) {
        await next.click()
        await expect(price(line)).toBeFocused()
        await expect(price(line)).toBeInViewport({ ratio: 1 })
        await expect(price(line)).toHaveAccessibleDescription(new RegExp(words))
        await expect(cells.nth(line - 1)).toContainText(words)
        await expect(
          cells.nth(line - 1).getByText(words, { exact: true })
        ).toBeVisible()
      }
      await picture("next")
      await next.click()
      await expect(contract).toBeFocused()
      // Довгі слова переносяться: ні колонка, ні сторінка ширшою не стає
      if (wide !== undefined)
        expect((await cells.nth(1).boundingBox())!.width).toBeCloseTo(wide, 0)
      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth -
            document.documentElement.clientWidth
        )
      ).toBe(0)
      expect(await isPosted()).toBe(false)

      // Виправлене зникає одразу, з останнім — і смуга
      await contract.fill(deal)
      await page.getByRole("option", { name: deal, exact: true }).click()
      await expect(band).toHaveText("Not posted. Reasons: 2")
      await next.click()
      await expect(price(2)).toBeFocused()
      await price(2).fill("5")
      await price(2).press("Tab")
      await expect(band).toHaveText("Not posted. Reasons: 1")
      await next.click()
      await expect(price(3)).toBeFocused()
      await price(3).fill("5")
      await price(3).press("Tab")
      await expect(band).toHaveCount(0)
      await expect(next).toHaveCount(0)
      await expect(cells.getByText(words)).toHaveCount(0)

      // Залишок не належить жодному полю: слова застосунку над формою
      await press(page, "Save and post")
      await expect(page.locator("[data-shortage]")).toContainText(
        `Rivet ${tag}`
      )
      await expect(
        page.getByText("There will not be enough goods in stock.")
      ).toBeVisible()
      await picture("stock")
      expect(await isPosted()).toBe(false)

      const object = { kind: "Document", name: "GoodsReceipt" } as const
      await runtime.run(claims, [
        {
          action: "create",
          object,
          id: receipt,
          values: { date },
          tabularSections: {
            lines: [{ ref: randomUUID(), product, quantity: "3" }],
          },
        },
        { action: "post", object, id: receipt },
      ])
      await press(page, "Save and post")
      await expect(page.locator('[data-hint="posted"]')).toContainText("Posted")
      expect(await isPosted()).toBe(true)
    } finally {
      await context.close()
      // Спершу видаткова: приходу, з якого вже видано, не скасувати
      for (const [name, table, id] of [
        ["GoodsIssue", "goods_issue", issue],
        ["GoodsReceipt", "goods_receipt", receipt],
      ] as const)
        for (const { version } of await app.query<{ version: number }>(
          `SELECT version::int AS version FROM app.${table} WHERE posted AND id = $1`,
          [id]
        ))
          await runtime.run(claims, {
            action: "unpost",
            object: { kind: "Document", name },
            id,
            expectedVersion: version,
          })
      for (const [table, key, id] of [
        ["goods_issue_lines", "parent_id", issue],
        ["goods_issue", "id", issue],
        ["goods_receipt_lines", "parent_id", receipt],
        ["goods_receipt", "id", receipt],
        ["contract", "owner_id", client],
        ["client", "id", client],
        ["product", "id", product],
      ])
        await app.query(`DELETE FROM app.${table} WHERE ${key} = $1`, [id])
    }
  })

test("a refused save and post stands in the list beside the state of the document, uncut", async ({
  app,
  browser,
}, testInfo) => {
  const { runtime, claims } = app.runtimeAdmin
  const [client, issue] = [randomUUID(), randomUUID()]
  await runtime.run(claims, [
    {
      action: "create",
      object: { kind: "Catalog", name: "Client" },
      id: client,
      values: { description: "Buyer without a contract" },
    },
    {
      action: "create",
      object: { kind: "Document", name: "GoodsIssue" },
      id: issue,
      values: { date: "2026-12-25T09:00:00Z", client },
    },
  ])
  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  try {
    for (const width of [1280, 390]) {
      const page = await context.newPage()
      await page.setViewportSize({ width, height: 844 })
      await openCard(page, app, `goods-issues/${issue}`)
      await page.getByRole("textbox", { name: "Comment" }).fill("later")
      await press(page, "Save and post")
      await expect(page.locator("[data-reasons]")).toHaveText(
        "Not saved and not posted. Reasons: 1"
      )
      await placeLink(page).click()
      await page.getByRole("button", { name: "Leave" }).click()

      const row = page.locator(`[data-row-key="${issue}"]`)
      const state = row.locator(".simetra-list__state-name")
      await expect(state).toHaveText("Not saved and not posted")
      // Стан документа каже своє: на телефоні — над цими словами
      await expect(
        row.getByText("Not posted", { exact: true }).filter({ visible: true })
      ).toHaveCount(1)
      await state.scrollIntoViewIfNeeded()
      expect(
        await state.evaluate((node) => {
          const [text, slot] = [node, node.parentElement!].map((one) =>
            one.getBoundingClientRect()
          )
          return [
            node.scrollWidth - node.clientWidth,
            Math.max(0, text!.bottom - slot!.bottom),
          ]
        })
      ).toEqual([0, 0])
      await page.screenshot({
        path: testInfo.outputPath(`list-refused-${width}.png`),
      })
      await page.close()
    }
  } finally {
    await context.close()
    await app.query("DELETE FROM app.goods_issue WHERE id = $1", [issue])
    await app.query("DELETE FROM app.client WHERE id = $1", [client])
  }
})

// Ріст результату в браузері: 250 рухів — 200, прокрутка до краю — решта.
test("the movements of a long document are read further by scrolling, 1280 and 390 px", async ({
  app,
  browser,
}, testInfo) => {
  const { runtime, claims } = app.runtimeAdmin
  const product = randomUUID()
  const receipt = randomUUID()
  const receiptOf = {
    object: { kind: "Document", name: "GoodsReceipt" },
    id: receipt,
  } as const
  await runtime.run(claims, {
    action: "create",
    object: { kind: "Catalog", name: "Product" },
    id: product,
    values: { description: "Washer" },
  })
  // Проведення пише рух на кожен рядок: 250 рядків — 250 рухів.
  await runtime.run(claims, [
    {
      action: "create",
      ...receiptOf,
      values: { date: "2026-12-25T09:00:00Z" },
      tabularSections: {
        lines: Array.from({ length: 250 }, () => ({
          ref: randomUUID(),
          product,
          quantity: "1",
        })),
      },
    },
    { action: "post", ...receiptOf },
  ])
  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  try {
    const page = await context.newPage()
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 })
      // Нова вкладка сторінки — новий клієнт: вигляд знову з першого кроку.
      await openCard(page, app, `goods-receipts/${receipt}`)
      await page.getByRole("tab", { name: "Movements" }).click()
      const stock = page.locator('[data-movements$=".Stock"]')
      // Рядки віртуалізовано: їх число каже сітка, разом із шапкою; `-1` —
      // рядки ще є.
      const grid = stock.getByRole("grid")
      await expect(grid).toHaveAttribute("aria-rowcount", "-1")
      await stock.locator("[data-scroll]").evaluate((area) => {
        area.scrollTop = area.scrollHeight
      })
      await expect(grid).toHaveAttribute("aria-rowcount", "251")
      await page.screenshot({
        path: testInfo.outputPath(`movements-${width}.png`),
        fullPage: true,
      })
      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth -
            document.documentElement.clientWidth
        )
      ).toBe(0)
    }
  } finally {
    await context.close()
    const [saved] = await app.query(
      "SELECT version::int AS version FROM app.goods_receipt WHERE id = $1",
      [receipt]
    )
    await runtime.run(claims, {
      action: "unpost",
      ...receiptOf,
      expectedVersion: Number(saved!.version),
    })
    for (const [table, key, id] of [
      ["goods_receipt_lines", "parent_id", receipt],
      ["goods_receipt", "id", receipt],
      ["product", "id", product],
    ])
      await app.query(`DELETE FROM app.${table} WHERE ${key} = $1`, [id])
    expect(
      await app.query("SELECT 1 FROM app.stock WHERE product_id = $1", [
        product,
      ])
    ).toEqual([])
  }
})
