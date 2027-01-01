// Ширина колонки в справжньому браузері (спека налаштувань інтерфейсу «Колонки
// списку»): юніт розмітки не міряє. Тягнуть мишею, пальцем і клавішами, а після
// перезавантаження ту саму ширину малює вже сервер.
import { randomUUID } from "node:crypto"
import type { BrowserContext, Locator, Page } from "@playwright/test"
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
test.afterEach(({ app }) =>
  app.query(
    "DELETE FROM app.personal_variants WHERE document_kind = 'listVariant'"
  )
)

const open = async (page: Page, url: string) => {
  await page.goto(url)
  await page.waitForSelector("html[data-hydrated]")
  await page.locator("[data-row-key]").first().waitFor()
}
const header = (page: Page, name: string) =>
  page.locator(`[role=columnheader][data-column="${name}"]`)
const handle = (page: Page, name: string) =>
  header(page, name).getByRole("separator")
const middle = async (target: Locator) => {
  const box = (await target.boundingBox())!
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
}

/** Збережені ширини: по одному запису на вибір, скільки б разів його не писали. */
const kept = async (app: App) =>
  (
    await app.query<{ widths: Record<string, number> | null }>(
      "SELECT body->'widths' AS widths FROM app.personal_variants WHERE document_kind = 'listVariant' AND NOT deletion_mark"
    )
  ).map(({ widths }) => Object.values(widths ?? {}))

/** Місце колонок у шапці й у першому рядку та ширина смуги — одним кадром. */
const boxes = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<{ head: number[][]; row: number[][]; scroll: number }>(
        (done) =>
          // Ручка пише раз на кадр, тож міряємо в наступному
          requestAnimationFrame(() =>
            requestAnimationFrame(() => {
              const of = (selector: string) =>
                [...document.querySelectorAll(selector)].map((cell) => {
                  const { left, width } = cell.getBoundingClientRect()
                  return [left, width]
                })
              done({
                head: of("[role=columnheader][data-column]"),
                row: of(
                  "[data-row-key]:first-child .simetra-list__row > .simetra-list__cell"
                ),
                scroll: document.querySelector("[data-scroll]")!.scrollWidth,
              })
            })
          )
      )
  )

const visit = async (
  app: App,
  context: Promise<BrowserContext>,
  run: (page: Page) => Promise<void>
) => {
  const opened = await context
  try {
    const page = await opened.newPage()
    // Вужче за колонки: смуга прокрутки росте з першого ж пікселя
    await page.setViewportSize({ width: 1000, height: 800 })
    await run(page)
  } finally {
    await opened.close()
  }
}

/** Ширина, яку намалював сервер, і та сама після гідратації. */
const reloaded = async (page: Page, url: string, name: string) => {
  const width = () =>
    header(page, name).evaluate((cell) => cell.getBoundingClientRect().width)
  await page.route("**/*.js", (route) => route.abort())
  await page.goto(url)
  const served = await width()
  await page.unroute("**/*.js")
  await open(page, url)
  return [served, await width()]
}

test("a dragged border moves the column with its rows and stays after a reload", async ({
  app,
  browser,
}) => {
  await visit(
    app,
    contextWithCookie(browser, app, app.users.b.cookie),
    async (page) => {
      const url = `${app.origin}/clients`
      await open(page, url)
      const before = await boxes(page)
      expect(before.row).toEqual(before.head)
      const sorted = await header(page, "description").getAttribute("aria-sort")
      const start = await middle(handle(page, "description"))
      // Відпускаємо над кнопкою сортування сусіда: рух порядку не міняє
      const end = {
        x: (await middle(header(page, "status").locator("button"))).x,
        y: start.y,
      }
      const by = Math.round(end.x - start.x)
      expect(by).toBeGreaterThan(20)

      await page.mouse.move(start.x, start.y)
      await page.mouse.down()
      for (const part of [0.25, 0.5, 0.75])
        await page.mouse.move(start.x + by * part, start.y)
      await page.mouse.move(start.x + by, start.y)
      const during = await boxes(page)
      const [lead, ...rest] = before.head
      // Сусіди ширини не міняють, а зсуваються рівно на рух
      const moved = [
        [lead![0], lead![1]! + by],
        ...rest.map(([left, width]) => [left! + by, width]),
      ]
      expect(during.head).toEqual(moved)
      expect(during.row).toEqual(moved)
      expect(during.scroll).toBe(before.scroll + by)
      expect(await kept(app)).toEqual([])

      await page.mouse.up()
      expect(await boxes(page)).toEqual(during)
      await expect.poll(() => kept(app)).toEqual([[lead![1]! + by]])
      expect(await boxes(page)).toEqual(during)
      expect(await header(page, "description").getAttribute("aria-sort")).toBe(
        sorted
      )
      expect(page.url()).toBe(url)

      const width = lead![1]! + by
      expect(await reloaded(page, url, "description")).toEqual([width, width])
    }
  )
})

test("Escape undoes a drag, an arrow moves the border, a double click fits it", async ({
  app,
  browser,
}) => {
  // Свої рядки — на початку списку, тож у першій порції; найдовша назва між ними
  // остання: завантажена, але поза вікном намальованих
  const longest =
    "A width zz The company with the longest name of them all, Ltd"
  const names = Array.from({ length: 60 }, (_, at) => `A width ${at}`)
  const { runtime, claims } = app.runtimeB
  await runtime.run(
    claims,
    [...names, longest].map((description) => ({
      action: "create" as const,
      object: { kind: "Catalog" as const, name: "Client" },
      id: randomUUID(),
      values: { description, owner: claims.sub },
    }))
  )
  try {
    await visit(
      app,
      contextWithCookie(browser, app, app.users.b.cookie),
      async (page) => {
        await open(page, `${app.origin}/clients`)
        const grip = handle(page, "description")
        const width = async () => (await boxes(page)).head[0]![1]!
        const usual = await width()
        const { x, y } = await middle(grip)
        await page.mouse.move(x, y)
        await page.mouse.down()
        await page.mouse.move(x + 30, y)
        await page.mouse.move(x + 60, y)
        expect(await width()).toBe(usual + 60)
        await page.keyboard.press("Escape")
        expect(await width()).toBe(usual)
        await page.mouse.up()

        await grip.press("ArrowRight")
        await grip.press("Shift+ArrowLeft")
        expect(await width()).toBe(usual - 30)
        // Скасований рух слідів не лишив: записано лише клавіші, одним записом
        await expect.poll(() => kept(app)).toEqual([[usual - 30]])

        const last = page.locator("[data-row-key]", { hasText: longest })
        await expect(last).toHaveCount(0)
        await grip.dblclick()
        await expect
          .poll(async () => (await kept(app))[0])
          .not.toEqual([usual - 30])
        const area = page.locator("[data-scroll]").first()
        await expect
          .poll(async () => {
            await area.evaluate((node) =>
              node.scrollBy({ top: node.clientHeight })
            )
            return last.count()
          })
          .toBe(1)
        const clipped = await page
          .locator(".simetra-list__row > .simetra-list__cell[data-lead]")
          .evaluateAll(
            (cells) =>
              cells.filter((cell) => cell.scrollWidth > cell.clientWidth).length
          )
        expect(clipped).toBe(0)
        const fitted = await width()
        expect(fitted).toBeGreaterThan(usual)
        expect(fitted).toBeLessThan(640)
      }
    )
  } finally {
    await app.query("DELETE FROM app.client WHERE description LIKE 'A width %'")
  }
})

test("a finger drags the border too", async ({ app, browser }) => {
  await visit(
    app,
    contextWithCookie(browser, app, app.users.b.cookie, { hasTouch: true }),
    async (page) => {
      await open(page, `${app.origin}/clients`)
      const before = await boxes(page)
      const { x, y } = await middle(handle(page, "description"))
      const input = await page.context().newCDPSession(page)
      const touch = (
        type: "touchStart" | "touchMove" | "touchEnd",
        at?: number
      ) =>
        input.send("Input.dispatchTouchEvent", {
          type,
          touchPoints: at === undefined ? [] : [{ x: at, y }],
        })
      await touch("touchStart", x)
      for (const by of [20, 40, 60, 80]) await touch("touchMove", x + by)
      const during = await boxes(page)
      await touch("touchEnd")
      const width = before.head[0]![1]! + 80
      expect(during.head[0]![1]).toBe(width)
      expect(await boxes(page)).toEqual(during)
      await expect.poll(() => kept(app)).toEqual([[width]])
    }
  )
})

test("a register keeps the width of its column the same way", async ({
  app,
  browser,
}) => {
  const product = randomUUID()
  await app.runtimeAdmin.runtime.run(app.runtimeAdmin.claims, {
    action: "create",
    object: { kind: "Catalog", name: "Product" },
    id: product,
    values: { description: "Width of a price" },
  })
  await app.query(
    "INSERT INTO app.product_prices (product_id, period, price) VALUES ($1, '2026-01-10', 10), ($1, '2026-02-10', 7171171171711.17)",
    [product]
  )
  try {
    await visit(
      app,
      contextWithCookie(browser, app, app.users.b.cookie),
      async (page) => {
        const url = `${app.origin}/registers/product-prices`
        await open(page, url)
        const at = (await boxes(page)).head
        const { x, y } = await middle(handle(page, "product"))
        await page.mouse.move(x, y)
        await page.mouse.down()
        await page.mouse.move(x + 25, y)
        await page.mouse.move(x + 50, y)
        const during = await boxes(page)
        expect(during.head).toEqual([
          at[0],
          [at[1]![0], at[1]![1]! + 50],
          [at[2]![0]! + 50, at[2]![1]],
        ])
        expect(during.row).toEqual(during.head)
        await page.mouse.up()
        const width = at[1]![1]! + 50
        await expect.poll(() => kept(app)).toEqual([[width]])
        expect(await boxes(page)).toEqual(during)
        expect(await reloaded(page, url, "product")).toEqual([width, width])

        // Полотно не знає цифр однакової ширини, якими таблиця показує числа.
        // Самої клітинки шапки не питаємо: ручка за її краєм навмисне
        const cut = () =>
          page
            .locator(
              ".simetra-list__row > [data-numeric], [data-column] .simetra-sort__title, [data-column] .simetra-list__column-title"
            )
            .evaluateAll(
              (cells) =>
                cells.filter((cell) => cell.scrollWidth > cell.clientWidth)
                  .length
            )
        const grip = handle(page, "price")
        for (let step = 0; step < 2; step++) await grip.press("Shift+ArrowLeft")
        expect(await cut()).toBeGreaterThan(0)
        await grip.dblclick()
        await expect.poll(cut).toBe(0)
      }
    )
  } finally {
    await app.query("DELETE FROM app.product_prices WHERE product_id = $1", [
      product,
    ])
    await app.query("DELETE FROM app.product WHERE id = $1", [product])
  }
})
