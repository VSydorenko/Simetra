// Палітра й «Створити» смуги на production-збірці шаблону: один прохід самою
// клавіатурою, телефон і людина без права. Правила пошуку, межі запиту й
// «Створити» доводять тести `ui/palette` і `shell`; тут — справжні клавіші,
// фокус, розкладка й запити.
import { randomUUID } from "node:crypto"
import type { Browser, Page } from "@playwright/test"
import { grantRole, revokeRole } from "../scripts/lib/seed.mts"
import { contextWithCookie, index, watchDataFn } from "./browser"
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

const tag = randomUUID().slice(0, 8)
const NAME = `Palette ${tag}`
const product = randomUUID()
const receipt = randomUUID()

test.beforeAll(async ({ app }) => {
  await change(app, grantRole)
  const { runtime, claims } = app.runtimeAdmin
  await runtime.run(claims, {
    action: "create",
    object: { kind: "Catalog", name: "Product" },
    id: product,
    values: { description: NAME },
  })
  await runtime.run(claims, {
    action: "create",
    object: { kind: "Document", name: "GoodsReceipt" },
    id: receipt,
    values: { date: "2026-12-01T09:00:00.000Z", comment: tag },
  })
})
test.afterAll(async ({ app }) => {
  await app.query("DELETE FROM app.goods_receipt WHERE id = $1", [receipt])
  await app.query("DELETE FROM app.product WHERE id = $1", [product])
  await change(app, revokeRole)
})

const palette = (page: Page) =>
  page.getByRole("dialog", { name: "Search and commands" })
const lines = (page: Page, group: string) =>
  palette(page).locator(`[data-group="${group}"] [data-line]`)

async function opened(
  app: App,
  browser: Browser,
  path: string,
  user: "a" | "b",
  width = 1280
) {
  const context = await contextWithCookie(browser, app, app.users[user].cookie)
  const page = await context.newPage()
  await page.setViewportSize({ width, height: 844 })
  await page.goto(app.origin + path)
  await page.waitForSelector("html[data-hydrated]")
  return { context, page }
}

async function ask(page: Page, text: string) {
  await page.keyboard.press("Control+k")
  await expect(palette(page).getByRole("combobox")).toBeFocused()
  await page.keyboard.type(text)
}

test("the keyboard alone: a record, an unsaved edit, a document by its short number, a list and a new record", async ({
  app,
  browser,
}) => {
  const { context, page } = await opened(app, browser, "/", "b")
  try {
    await ask(page, NAME)
    await expect(lines(page, "records")).toHaveText([`${NAME}Product`])
    await page.keyboard.press("Enter")
    await expect(page).toHaveURL(`${app.origin}/products/${product}`)

    const field = page.locator('input[data-field="description"]')
    await field.fill(`${NAME} edited`)
    await ask(page, "Countries")
    await page.keyboard.press("Escape")
    await expect(palette(page)).toHaveCount(0)
    await expect(field).toBeFocused()

    await ask(page, "Countries")
    await expect(lines(page, "sections")).toHaveCount(1)
    await page.keyboard.press("Enter")
    const question = page.getByRole("alertdialog")
    await expect(question).toBeVisible()
    // Поверх питання палітра не відкривається
    await page.keyboard.press("Control+k")
    await expect(palette(page)).toHaveCount(0)
    await question.getByRole("button", { name: "Stay" }).press("Enter")
    await expect(field).toHaveValue(`${NAME} edited`)
    await expect(field).toBeFocused()

    const [{ number }] = (await app.query<{ number: string }>(
      "SELECT number FROM app.goods_receipt WHERE id = $1",
      [receipt]
    )) as [{ number: string }]
    // Палітра питає з двох знаків, а в чистій базі номер має один
    await ask(page, String(Number(number)).padStart(2, "0"))
    const found = lines(page, "records").filter({ hasText: number })
    await expect(found.filter({ hasText: "Goods receipt" })).toHaveCount(1)
    await page.keyboard.press("Escape")

    await ask(page, tag)
    // Частина назви знаходить запис і в палітрі, а не лише у списку
    await expect(lines(page, "records")).toHaveText([`${NAME}Product`])
    const inProducts = lines(page, "lists").first()
    await expect(inProducts).toContainText(`Search for «${tag}» in the list`)
    await expect(inProducts).toContainText("Products")
    await expect(async () => {
      await page.keyboard.press("ArrowDown")
      await expect(inProducts).toHaveAttribute("data-highlighted", "", {
        timeout: 200,
      })
    }).toPass()
    await page.keyboard.press("Enter")
    await question.getByRole("button", { name: "Leave" }).press("Enter")
    await expect(page).toHaveURL(new RegExp(`/products\\?q=.*${tag}`))
    await expect(
      page.locator("main [data-region=list] [data-row-key]")
    ).toHaveCount(1)

    await ask(page, "create: contract")
    await expect(lines(page, "commands")).toHaveCount(1)
    await page.keyboard.press("Enter")
    await expect(page).toHaveURL(`${app.origin}/contracts/new`)
  } finally {
    await context.close()
  }
})

test("a phone: the icons of the bar, the whole screen, nothing sideways", async ({
  app,
  browser,
}) => {
  const { context, page } = await opened(app, browser, "/clients", "b", 390)
  try {
    const sideways = () =>
      page.evaluate(() => {
        const root = document.documentElement
        return root.scrollWidth - root.clientWidth
      })
    expect(await sideways()).toBe(0)
    await page.locator('[data-action="search"]').click()
    await palette(page).getByRole("combobox").fill(NAME)
    await expect(lines(page, "records")).toHaveCount(1)
    expect(await palette(page).boundingBox()).toEqual({
      ...{ x: 0, y: 0 },
      ...{ width: 390, height: 844 },
    })
    const row = await lines(page, "records").boundingBox()
    expect(row!.height).toBeGreaterThanOrEqual(44)
    expect(await sideways()).toBe(0)
    await palette(page).getByRole("button", { name: "Close" }).click()
    await expect(palette(page)).toHaveCount(0)

    await page.locator('[data-action="create-menu"]').click()
    await page.getByRole("menuitem", { name: "Client", exact: true }).click()
    await expect(page).toHaveURL(`${app.origin}/clients/new`)
  } finally {
    await context.close()
  }
})

test("without the right to read documents: no section, no «Create», no request", async ({
  app,
  browser,
}) => {
  const { context, page } = await opened(app, browser, "/clients", "a")
  try {
    await page.waitForLoadState("networkidle")
    const log = watchDataFn(page, app)
    await ask(page, "goods")
    await expect(lines(page, "lists").first()).toBeVisible()
    await expect(lines(page, "sections")).toHaveCount(0)
    await expect(lines(page, "commands")).toHaveCount(0)
    // Збігів за індексом немає, тож за першою хвилею йде скан
    await expect.poll(async () => (await log.flush(), log.calls.length)).toBe(2)
    const idOf = (ref: string) => index.byRef.get(ref)!.id
    const asked = log.calls.flatMap(({ objects }) => objects)
    expect(asked).toContain(idOf("Catalog.Client"))
    expect(asked).not.toContain(idOf("Document.GoodsReceipt"))
    expect(asked).not.toContain(idOf("Document.GoodsIssue"))
  } finally {
    await context.close()
  }
})

for (const width of [1280, 390])
  test(`the open pages and the theme, ${width} px`, async ({
    app,
    browser,
  }) => {
    const { context, page } = await opened(
      app,
      browser,
      `/products/${product}`,
      "b",
      width
    )
    const show = () => page.locator('[data-action="search"]').click()
    const html = page.locator("html")
    try {
      await expect(
        page.locator('[data-region="frame-open"] [data-title="named"]')
      ).toHaveCount(1)
      await page.goto(`${app.origin}/clients`)
      await page.waitForSelector("html[data-hydrated]")
      await show()
      await expect(lines(page, "open")).toHaveText([`${NAME}Product`])
      await expect(lines(page, "records")).toHaveCount(0)

      await palette(page).getByRole("combobox").fill("theme")
      await expect(lines(page, "commands")).toHaveText([
        "Theme: Light",
        "Theme: Dark",
      ])
      await lines(page, "commands").filter({ hasText: "Dark" }).click()
      await expect(html).toHaveAttribute("data-theme", "dark")
      await page.reload()
      await page.waitForSelector("html[data-hydrated]")
      await expect(html).toHaveAttribute("data-theme", "dark")

      await show()
      await expect(
        lines(page, "commands").filter({ hasText: "Theme" })
      ).toHaveText(["Theme: Light", "Theme: As in the system"])
      await lines(page, "open").click()
      await expect(page).toHaveURL(`${app.origin}/products/${product}`)
    } finally {
      await context.close()
    }
  })

test("the key of the search is one line inside the field; a long hint gives way", async ({
  app,
  browser,
}) => {
  const { context, page } = await opened(app, browser, "/clients", "b")
  try {
    const hint = page.locator(".simetra-frame-search__text")
    const measured = () =>
      page.locator(".simetra-frame-search").evaluate((field) => {
        const key = field.querySelector("kbd")!
        const words = field.querySelector("span")!
        const text = document.createRange()
        text.selectNodeContents(key)
        const [outer, inner] = [field, key].map((one) =>
          one.getBoundingClientRect()
        )
        return {
          lines: text.getClientRects().length,
          cut: words.scrollWidth > words.clientWidth,
          inside:
            inner!.top >= outer!.top &&
            inner!.bottom <= outer!.bottom &&
            inner!.right <= outer!.right,
        }
      })
    const own = (await hint.textContent())!
    // 1001 — найвужче вікно, у якому поле ще має слова
    for (const width of [1280, 1001])
      for (const text of [own, "Знайти або виконати", own.repeat(4)]) {
        await page.setViewportSize({ width, height: 844 })
        await hint.evaluate(async (node, next) => {
          node.textContent = next
          // Кириличний файл шрифту браузер бере лише з першою літерою з нього:
          // доти міряли б ширину запасного шрифту. Розкладка змушує почати
          // завантаження, і лише тоді `ready` його чекає
          node.getBoundingClientRect()
          await document.fonts.ready
        }, text)
        expect(await measured(), `${width}: ${text}`).toEqual({
          lines: 1,
          // Підказка платформи обома мовами вміщується цілою
          cut: text.length > 40,
          inside: true,
        })
      }
  } finally {
    await context.close()
  }
})
