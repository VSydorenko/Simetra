// Ширина колонки списку, регістра й табличної частини в справжньому браузері
// (спека налаштувань інтерфейсу): юніт розмітки не міряє. Тягнуть мишею, пальцем і клавішами, а після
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
    "DELETE FROM app.personal_variants WHERE document_kind IN ('listVariant', 'cardVariant')"
  )
)

const open = async (page: Page, url: string, tab?: string) => {
  await page.goto(url)
  await page.waitForSelector("html[data-hydrated]")
  if (tab !== undefined) await page.getByRole("tab", { name: tab }).click()
  await page
    .locator("[data-row-key], [data-line-key]")
    .filter({ visible: true })
    .first()
    .waitFor()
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

/** Збережені ширини табличних частин: по одному запису на картку. */
const keptSections = async (app: App) =>
  (
    await app.query<{ sections: Record<string, { widths?: object }> }>(
      "SELECT body->'sections' AS sections FROM app.personal_variants WHERE document_kind = 'cardVariant' AND NOT deletion_mark"
    )
  ).map(({ sections }) =>
    Object.values(sections).map(({ widths }) => Object.values(widths ?? {}))
  )

/** Кладе у вибір ширину з більшого екрана: єдину, яку він має. */
const saveWidth = (app: App, kind: string, width: number) =>
  app.query(
    `UPDATE app.personal_variants SET body = regexp_replace(body::text, '("widths": \\{"[^"]+": )\\d+', '\\1' || $2)::jsonb WHERE document_kind = $1 AND NOT deletion_mark`,
    [kind, String(width)]
  )

/** Веде межу на `by` px кількома рухами й не відпускає. */
const pull = async (page: Page, name: string, by: number) => {
  const { x, y } = await middle(handle(page, name))
  await page.mouse.move(x, y)
  await page.mouse.down()
  for (const part of [0.25, 0.5, 0.75, 1])
    await page.mouse.move(x + by * part, y)
}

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
                  "[data-row-key]:first-child .simetra-list__row > .simetra-list__cell, [data-section] tbody tr:first-child > td:not(:last-child)"
                ),
                scroll: document.querySelector(
                  "[data-scroll], .simetra-card__table-box"
                )!.scrollWidth,
              })
            })
          )
      )
  )

/** Колір точок екрана: лінію й тло видно лише намальованими. */
const colors = async (page: Page, points: readonly (readonly number[])[]) => {
  const shot = (await page.screenshot({ scale: "css" })).toString("base64")
  return page.evaluate(
    async ([image, at]) => {
      const blob = await (await fetch(`data:image/png;base64,${image}`)).blob()
      const bitmap = await createImageBitmap(blob)
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
      const context = canvas.getContext("2d")!
      context.drawImage(bitmap, 0, 0)
      return at.map(([x, y]) =>
        context.getImageData(Math.floor(x!), Math.floor(y!), 1, 1).data.join()
      )
    },
    [shot, points] as const
  )
}

/** Лінія за межею колонки `name` на висоті `y`: піксель риски проти сусідніх. */
const hasLine = async (page: Page, name: string, y: number) => {
  const { x } = await middle(handle(page, name))
  const [left, line, right] = await colors(
    page,
    [-1, 0, 1].map((by) => [x + by, y])
  )
  return left === right && line !== left
}

/** Низ цифр у кожному елементі, px екрана: лінія тексту, хоч чим він намальований. */
const textBottoms = async (page: Page, targets: readonly Locator[]) => {
  const boxes = await Promise.all(targets.map((one) => one.boundingBox()))
  const shot = (await page.screenshot({ scale: "css" })).toString("base64")
  return page.evaluate(
    async ([image, areas]) => {
      const blob = await (await fetch(`data:image/png;base64,${image}`)).blob()
      const bitmap = await createImageBitmap(blob)
      const context = new OffscreenCanvas(
        bitmap.width,
        bitmap.height
      ).getContext("2d")!
      context.drawImage(bitmap, 0, 0)
      return areas.map((area) => {
        // Без країв: рамка поля й лінія рядка теж темні
        const [x, y] = [Math.ceil(area!.x) + 2, Math.ceil(area!.y) + 3]
        const width = Math.floor(area!.width) - 5
        const { data } = context.getImageData(
          ...([x, y, width, Math.floor(area!.height) - 6] as const)
        )
        const dark = data.findLastIndex(
          (value, i) => i % 4 === 0 && value < 150
        )
        return dark < 0 ? undefined : y + Math.floor(dark / 4 / width)
      })
    },
    [shot, boxes] as const
  )
}

const scrolled = (area: Locator) => area.evaluate((node) => node.scrollLeft)

/** Знімок закріпленого в рядку: однаковий до й після зсуву — нічого не просвітило. */
const pinnedPart = async (page: Page, row: Locator, cell: Locator) => {
  const [line, first] = [
    (await row.boundingBox())!,
    (await cell.boundingBox())!,
  ]
  const area = (await row
    .locator("xpath=ancestor::*[@data-scroll or @role='region'][1]")
    .boundingBox())!
  return page.screenshot({
    clip: {
      x: area.x + 1,
      y: line.y,
      width: first.x + first.width - area.x - 1,
      height: line.height,
    },
  })
}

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

/** Чия клітинка шапки видна на самій ручці колонки, а чия — посередині `name`. */
const seenInHead = (page: Page, first: string, last: string) =>
  page.evaluate(
    ([pinned, other]) => {
      const head = (name: string) =>
        document.querySelector(`[role=columnheader][data-column="${name}"]`)!
      const at = (node: Element) => {
        const { left, right, top, height } = node.getBoundingClientRect()
        return document
          .elementFromPoint((left + right) / 2, top + height / 2)
          ?.closest("[data-column]")
          ?.getAttribute("data-column")
      }
      const edge = head(pinned!).getBoundingClientRect().right
      const { left, right } = head(other!).getBoundingClientRect()
      return {
        handle: at(head(pinned!).querySelector("[role=separator]")!),
        last: at(head(other!)),
        // Уся, від закріпленої до краю
        isWhole: left >= edge && right > left,
      }
    },
    [first, last] as const
  )

/** Вмикає перемикачі вигляду у вікні «Налаштування» й закриває його. */
const look = async (page: Page, ...names: string[]) => {
  await page.getByRole("button", { name: "Settings…" }).click()
  const settings = page.getByRole("dialog", { name: /^Settings: / })
  await settings.getByRole("tab", { name: "Look" }).click()
  for (const name of names)
    await settings.getByRole("checkbox", { name }).check()
  await settings.getByRole("button", { name: "Done" }).click()
  await expect(settings).toHaveCount(0)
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
      await look(page, "Stripe the rows", "Lines between columns")
      // Вигляд лишається після перезавантаження, і ширини він не зачіпає
      expect(await reloaded(page, url, "description")).toEqual([width, width])

      // Закріплену накриває все, що під неї заїжджає: смуга, наведення, текст
      const area = page.locator("[data-scroll]")
      const row = page.locator("[data-row-key]").nth(1)
      const cell = row.locator(".simetra-list__cell").first()
      await row.hover({ position: { x: 40, y: 20 } })
      const rested = await pinnedPart(page, row, cell)
      const mark = await middle(handle(page, "description"))
      const { y } = await middle(page.locator("[data-row-key]").first())
      const [head, before1, line, after1] = await colors(page, [
        [mark.x, mark.y],
        [mark.x - 1, y],
        [mark.x, y],
        [mark.x + 1, y],
      ])
      // Лінія — рівно під рискою ручки, завширшки в піксель
      expect(before1).toBe(after1)
      expect(line).not.toBe(before1)
      expect(head).not.toBe(before1)
      const shift = await area.evaluate((node) => {
        node.scrollLeft = node.scrollWidth
        return node.scrollLeft
      })
      expect(shift).toBeGreaterThan(100)
      await expect(area).toHaveAttribute("data-moved", "")
      expect((await pinnedPart(page, row, cell)).equals(rested)).toBe(true)
      // Ручка закріпленої лишається зверху, а фокус сусіда виходить з-під неї
      expect(await middle(handle(page, "description"))).toEqual(mark)
      const hit = await page.evaluate(
        ([x, at]) =>
          document
            .elementFromPoint(x!, at!)
            ?.closest("[data-column]")
            ?.getAttribute("data-column"),
        [mark.x + 2, mark.y]
      )
      expect(hit).toBe("description")
      // Закріплену видно всю: фокус у ній таблиці не зсуває
      await header(page, "description").locator("button").focus()
      expect.soft(await scrolled(area)).toBe(shift)
      expect.soft(await hasLine(page, "country", y)).toBe(true)
      const next = header(page, "status").locator("button")
      await next.focus()
      expect((await next.boundingBox())!.x).toBeGreaterThan(mark.x)

      // Інша щільність лишає перший видимий рядок на місці
      const firstRow = () =>
        area.evaluate((node) => {
          const top =
            node.getBoundingClientRect().top +
            node.querySelector(".simetra-virtual__header")!.clientHeight
          const seen = [...node.querySelectorAll("[data-row-key]")].find(
            (one) => one.getBoundingClientRect().bottom > top + 1
          )!
          return [
            seen.getAttribute("data-row-key"),
            Math.round(seen.getBoundingClientRect().top - top),
          ]
        })
      // Прокрутка міняє рядки в розмітці: того, який міряють, на мить немає
      const rowHeight = async () => (await row.boundingBox())?.height
      await area.evaluate((node) => {
        node.scrollTop = 20 * 40
      })
      await expect.poll(rowHeight).toBe(40)
      const was = await firstRow()
      await look(page, "Compact rows")
      await expect.poll(rowHeight).toBe(34)
      await expect.poll(firstRow).toEqual(was)

      // Ширина з великого екрана: 748 px видно, тож показано 748 - 250 - 24
      const shown = async () =>
        (await header(page, "description").boundingBox())!
      const grip = handle(page, "description")
      await saveWidth(app, "listVariant", 960)
      await open(page, url)
      expect((await shown()).width).toBe(474)
      await expect(grip).toHaveAttribute("aria-valuenow", "474")
      const { left, right, tail } = await area.evaluate((node) => {
        node.scrollLeft = node.scrollWidth
        const at = node.getBoundingClientRect()
        const state = node
          .querySelector(".simetra-list__head > :last-child")!
          .getBoundingClientRect()
        // За останньою колонкою ще стоїть стан рядка: до неї вертаються трохи
        node.scrollLeft -= state.width
        return { left: at.left, right: at.right, tail: at.right - state.right }
      })
      // Ширина рядка — з показаної: лишається тільки відступ сторінки
      expect(tail).toBe(24)
      expect((await shown()).x).toBe(left + 24)
      const edge = (await middle(grip)).x
      expect(right - edge).toBeGreaterThanOrEqual(200)
      const names = await page
        .locator("[role=columnheader][data-column]")
        .evaluateAll((all) =>
          all.map((one) => one.getAttribute("data-column")!)
        )
      expect(await seenInHead(page, "description", names.at(-1)!)).toEqual({
        ...{ handle: "description", last: names.at(-1), isWhole: true },
      })
      const beside = header(page, "status").locator("button")
      await beside.focus()
      expect((await beside.boundingBox())!.x).toBeGreaterThan(edge)

      // Рух за межу нічого не пише, крок назад видно одразу
      await pull(page, "description", 60)
      await page.mouse.up()
      await grip.press("ArrowRight")
      expect((await shown()).width).toBe(474)
      await page.setViewportSize({ width: 1600, height: 800 })
      await expect.poll(async () => (await shown()).width).toBe(960)
      await page.setViewportSize({ width: 1000, height: 800 })
      await expect.poll(async () => (await shown()).width).toBe(474)
      // Довше за паузу запису
      await page.waitForTimeout(1_500)
      expect(await kept(app)).toEqual([[960]])
      await grip.press("ArrowLeft")
      expect((await shown()).width).toBe(464)
      await expect.poll(() => kept(app)).toEqual([[464]])

      // Без закріплення межі немає
      await saveWidth(app, "listVariant", 960)
      await open(page, url)
      await page
        .getByRole("grid")
        .evaluate((grid) => grid.removeAttribute("data-pinned"))
      expect((await shown()).width).toBe(960)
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

test("a section of a document: a dragged border, the lines typed in, a reload", async ({
  app,
  browser,
}) => {
  const [product, issue] = [randomUUID(), randomUUID()]
  const { runtime, claims } = app.runtimeAdmin
  await runtime.run(claims, [
    {
      action: "create",
      object: { kind: "Catalog", name: "Product" },
      id: product,
      values: { description: "Width of a line" },
    },
    {
      action: "create",
      object: { kind: "Document", name: "GoodsIssue" },
      id: issue,
      values: { date: "2026-12-20T09:00:00Z" },
      tabularSections: {
        // Довше за два екрани: далекі рядки руху не бачать
        lines: Array.from({ length: 80 }, () => ({
          ...{ ref: randomUUID(), product, price: "10.00", quantity: "1" },
        })),
      },
    },
  ])
  try {
    await visit(
      app,
      contextWithCookie(browser, app, app.users.b.cookie),
      async (page) => {
        // Колонки частини вужчі за колонки списку, тож і вікно вужче, але ще з шапкою
        await page.setViewportSize({ width: 940, height: 800 })
        const url = `${app.origin}/goods-issues/${issue}`
        await open(page, url)
        const save = page.getByRole("button", { name: "Save", exact: true })
        await expect(save).toBeDisabled()
        const before = await boxes(page)
        expect(before.row).toEqual(before.head)
        const far = () =>
          page.evaluate(() => {
            const rows = [
              ...document.querySelectorAll('[data-section="lines"] tbody > tr'),
            ]
            return {
              hidden: rows.filter(
                (row) => getComputedStyle(row).display === "none"
              ).length,
              foot: document
                .querySelector('[data-do="addLine"]')!
                .getBoundingClientRect().top,
            }
          })
        const still = await far()
        expect(still.hidden).toBe(0)
        const [lead, ...rest] = before.head
        await pull(page, "product", 60)
        const during = await boxes(page)
        // Далекі рядки не малюються, а низ таблиці стоїть, де стояв
        const moving = await far()
        expect(moving.hidden).toBeGreaterThan(0)
        expect(moving.foot).toBe(still.foot)
        // Сусіди ширини не міняють, а зсуваються рівно на рух
        expect(during.head).toEqual([
          [lead![0], lead![1]! + 60],
          ...rest.map(([left, width]) => [left! + 60, width]),
        ])
        expect(during.row).toEqual(during.head)
        expect(during.scroll).toBe(before.scroll + 60)
        await page.mouse.up()
        expect(await boxes(page)).toEqual(during)
        expect(await far()).toEqual(still)
        const width = lead![1]! + 60
        await expect.poll(() => keptSections(app)).toEqual([[[width]]])
        expect(await boxes(page)).toEqual(during)
        // Ширина — вибір людини, а не зміна документа
        await expect(save).toBeDisabled()
        expect(await reloaded(page, url, "product")).toEqual([width, width])

        const quantity = page
          .locator('[data-section="lines"] input[data-field="quantity"]')
          .first()
        await quantity.fill("7")
        await pull(page, "product", -40)
        await page.mouse.up()
        await expect.poll(() => keptSections(app)).toEqual([[[width - 40]]])
        await expect(quantity).toHaveValue(/^7/)
        await expect(save).toBeEnabled()

        // Рядки кінчаються на лінії «Add line», а номер і числа, які лише
        // показують, стоять на лінії тексту полів
        const ends = () =>
          page.evaluate(() => [
            [...document.querySelectorAll("[data-line-key]")]
              .at(-1)!
              .getBoundingClientRect().bottom,
            document
              .querySelector(".simetra-card__table-foot")!
              .getBoundingClientRect().top,
          ])
        const measured = page.locator("[data-line-key]").nth(1)
        const number = measured.locator("th")
        await page.setViewportSize({ width: 1440, height: 800 })
        const [rowsEnd, footStart] = await ends()
        expect(rowsEnd).toBe(footStart)
        const wide = await textBottoms(page, [
          measured.locator('input[data-field="quantity"]'),
          number,
          measured.locator("[data-numeric].simetra-card__value--view"),
        ])
        expect(wide).toEqual([wide[0], wide[0], wide[0]])
        await page.setViewportSize({ width: 390, height: 800 })
        await measured.scrollIntoViewIfNeeded()
        const total = measured.locator('[data-summary="total"]')
        const folded = await textBottoms(page, [total, number])
        expect(folded).toEqual([folded[0], folded[0]])
        // Складений рядок колонок не має, тож і ліній між ними
        expect(
          await total.evaluate((cell) => getComputedStyle(cell).boxShadow)
        ).toBe("none")
        await page.setViewportSize({ width: 940, height: 800 })
        await page.evaluate(() => window.scrollTo(0, 0))

        // Вигляд: «…» і закріплене стоять на місці й непрозорі, поле з фокусом
        // виходить з-під них, а набране лишається
        const box = page.locator(".simetra-card__table-box")
        const row = page.locator("[data-line-key]").nth(1)
        const more = row.locator('[data-action="more"]')
        const first = row.locator("td").first()
        const moreAt = (await more.boundingBox())!
        await more.focus()
        expect.soft(await scrolled(box)).toBe(0)
        await look(page, "Pin the first column")
        expect(await scrolled(box)).toBe(0)
        const mark = await middle(handle(page, "product"))
        const lineY = (await middle(row)).y
        const around = [-1, 0, 1].map((by) => [mark.x + by, lineY])
        const [left, line, right] = await colors(page, around)
        expect(left).toBe(right)
        expect(line).not.toBe(left)
        const rested = await pinnedPart(page, row, first)
        const shift = await box.evaluate((node) => {
          node.scrollLeft = node.scrollWidth
          return node.scrollLeft
        })
        expect(shift).toBeGreaterThan(40)
        await expect(box).toHaveAttribute("data-moved", "")
        expect((await pinnedPart(page, row, first)).equals(rested)).toBe(true)
        expect(await more.boundingBox()).toEqual(moreAt)
        // Лінія — і за останньою колонкою, а під шапкою вона без розриву
        const end = (await more.locator("xpath=ancestor::td").boundingBox())!
        // В іншому рядку: тут «…» має контур фокуса поруч із лінією
        const other = (await middle(page.locator("[data-line-key]").nth(3))).y
        expect.soft(await hasLine(page, "amount", other)).toBe(true)
        const under = (await header(page, "amount").boundingBox())!
        const border = await colors(
          page,
          [0, 1, 3, 5, 7, 20].map((by) => [
            end.x + by,
            under.y + under.height - 0.5,
          ])
        )
        expect.soft(new Set(border).size).toBe(1)
        // У закріпленому полі пишуть, дивлячись на дальні колонки
        const pinnedField = row.locator('input[data-field="product"]')
        // Мишею, а не `click()`: той спершу сам підводить поле під край смуги
        const at = await middle(pinnedField)
        await page.mouse.click(at.x, at.y)
        await expect(pinnedField).toBeFocused()
        await page.keyboard.type("W")
        expect.soft(await scrolled(box)).toBe(shift)
        await page.keyboard.press("Escape")
        const second = row.locator('input[data-field="quantity"]')
        await second.focus()
        // Межа колонки — лівий край пікселя, посеред якого стоїть риска
        expect((await second.boundingBox())!.x).toBeGreaterThanOrEqual(
          Math.floor(mark.x)
        )
        expect((await row.boundingBox())!.height).toBe(36)
        const price = row.locator('input[data-field="price"]')
        // Найдовше звичне число стоїть цілим
        await price.fill("999999999.99")
        await price.blur()
        expect(
          await price.evaluate(
            (input: HTMLInputElement) => input.scrollWidth - input.clientWidth
          )
        ).toBe(0)
        await expect(quantity).toHaveValue(/^7/)

        await page.getByRole("button", { name: "Settings…" }).click()
        const form = page.getByRole("dialog", { name: /^Settings: / })
        await expect(
          form.getByRole("checkbox", { name: "Price" })
        ).toBeDisabled()
        await expect(
          form.getByRole("checkbox", { name: "Amount" })
        ).toBeEnabled()

        // Ширина з великого екрана: видно початок назви, номер, «Суму» й «…»
        await saveWidth(app, "cardVariant", 960)
        await open(page, url)
        const grip = handle(page, "product")
        await box.evaluate((node) => (node.scrollLeft = node.scrollWidth))
        expect(await seenInHead(page, "product", "amount")).toEqual({
          ...{ handle: "product", last: "amount", isWhole: true },
        })
        const place = async (target: Locator) => (await target.boundingBox())!
        const [frame, numberAt, pinned, actions] = [
          await place(box),
          await place(row.locator("th")),
          await place(first),
          await place(more),
        ]
        expect(numberAt.x).toBe(frame.x)
        const name = row.locator('input[data-field="product"]')
        await expect(name).toHaveValue("Width of a line")
        expect((await place(name)).x).toBe(pinned.x)
        expect(numberAt.x + numberAt.width).toBe(pinned.x)
        expect(actions.x - (pinned.x + pinned.width)).toBeGreaterThanOrEqual(
          200
        )
        await grip.press("ArrowLeft")
        expect((await place(first)).width).toBe(pinned.width - 10)
      }
    )
  } finally {
    await app.query("DELETE FROM app.goods_issue WHERE id = $1", [issue])
    await app.query("DELETE FROM app.product WHERE id = $1", [product])
  }
})

test("a section of a catalog: a dragged border, a hidden column keeps its data", async ({
  app,
  browser,
}) => {
  const client = randomUUID()
  const { runtime, claims } = app.runtimeB
  await runtime.run(claims, {
    action: "create",
    object: { kind: "Catalog", name: "Client" },
    id: client,
    values: { description: "Width of contacts", owner: claims.sub },
    tabularSections: {
      contacts: [{ ref: randomUUID(), name: "Ann", phone: "101" }],
    },
  })
  try {
    await visit(
      app,
      contextWithCookie(browser, app, app.users.b.cookie),
      async (page) => {
        const url = `${app.origin}/clients/${client}`
        await open(page, url, "Contacts")
        const names = () =>
          page
            .locator('[data-section="contacts"] th[data-column]')
            .evaluateAll((cells) =>
              cells.map((cell) => (cell as HTMLElement).dataset.column)
            )
        const width = (await boxes(page)).head[0]![1]! + 30
        await pull(page, "name", 30)
        expect((await boxes(page)).head[0]![1]).toBe(width)
        await page.mouse.up()
        await expect.poll(() => keptSections(app)).toEqual([[[width]]])

        await page.getByRole("button", { name: "Settings…" }).click()
        const form = page.getByRole("dialog", { name: /^Settings: / })
        await form.getByRole("button", { name: "Move up: Phone" }).click()
        await expect.poll(names).toEqual(["phone", "name"])
        await form.getByRole("checkbox", { name: "Phone" }).click()
        await expect.poll(names).toEqual(["name"])
        await page.keyboard.press("Escape")
        await page
          .locator('[data-section="contacts"] input[data-field="name"]')
          .fill("Ann Lee")
        await page.getByRole("button", { name: "Save", exact: true }).click()
        await expect
          .poll(() =>
            app.query(
              "SELECT name, phone FROM app.client_contacts WHERE parent_id = $1",
              [client]
            )
          )
          .toEqual([{ name: "Ann Lee", phone: "101" }])

        await open(page, url, "Contacts")
        expect(await names()).toEqual(["name"])
        expect((await boxes(page)).head[0]![1]).toBe(width)
      }
    )
  } finally {
    await app.query("DELETE FROM app.client WHERE id = $1", [client])
  }
})
