// Звіт у браузері: від меню до чисел і назад (спека звітів §5.6). Пояс проєкту —
// Київ, а сервер і браузер живуть в інших: дні періоду мають бути київські.
// Стани, відмови й розкладку аркуша доводять unit-тести й `report-sheet.spec.ts`.
import { randomUUID } from "node:crypto"
import type { BrowserContext, Page } from "@playwright/test"
import { grantRole, revokeRole } from "../scripts/lib/seed.mts"
import { contextWithCookie, menuLink } from "./browser"
import { expect, test, type App } from "./fixtures"

test.use({ moment: true })

const ROLE = "WarehouseKeeper"
const change = (app: App, step: typeof grantRole) =>
  step(
    app.runtimeAdmin.runtime,
    app.runtimeAdmin.claims.sub,
    app.users.b.id,
    ROLE
  )

/** Довідник і проведена накладна від адміністратора. */
async function seedSales(app: App) {
  const { runtime, claims } = app.runtimeAdmin
  const make = async (name: string, values: Record<string, unknown>) => {
    const id = randomUUID()
    await runtime.run(claims, {
      action: "create",
      object: { kind: "Catalog", name },
      ...{ id, values },
    })
    return id
  }
  const parent = await make("Product", {
    description: "Метизи",
    isFolder: true,
  })
  const bolt = await make("Product", { description: "Болт", parent })
  const nut = await make("Product", { description: "Гайка" })
  const country = await make("Country", { description: "Україна" })
  const client = await make("Client", {
    description: "ТОВ «Гранд-Буд»",
    country,
    owner: app.users.b.id,
  })
  // Видаткову з контрагентом проводять лише з договором
  const deal = async (owner: string) => ({
    client: owner,
    contract: await make("Contract", { description: "Договір", owner }),
  })
  const post = async (
    name: string,
    values: Record<string, unknown>,
    lines: readonly (readonly [string, string])[]
  ) => {
    const id = randomUUID()
    const object = { kind: "Document", name } as const
    await runtime.run(claims, [
      {
        ...{ action: "create", object, id, values },
        tabularSections: {
          lines: lines.map(([product, quantity]) => ({
            ...{ ref: randomUUID(), product, quantity },
            // Без ціни проведення видаткової відмовить
            ...(name === "GoodsIssue" ? { price: "10" } : {}),
          })),
        },
      },
      { action: "post", object, id },
    ])
  }
  await post("GoodsReceipt", { date: "2025-01-10T09:00:00Z" }, [
    [bolt, "100"],
    [nut, "100"],
  ])
  // Рядків більше, ніж вміщає екран: є що згортати й гортати
  for (let i = 0; i < 12; i++) {
    const buyer = await make("Client", {
      description: `Покупець ${String(i + 10)}`,
      owner: app.users.b.id,
    })
    const sold = { date: "2025-05-05T09:00:00Z", ...(await deal(buyer)) }
    await post("GoodsIssue", sold, [
      [bolt, "2"],
      [nut, "1"],
    ])
  }
  // Перша година березня в Києві — ще лютий за Гринвічем
  const winter = { date: "2025-02-28T22:30:00Z", ...(await deal(client)) }
  await post("GoodsIssue", winter, [
    [bolt, "7"],
    [nut, "5"],
  ])
}

test.beforeAll(async ({ app }) => {
  await change(app, grantRole)
  await seedSales(app)
})

/** Рядки аркуша: клітинки через «|». За вікном картки стоять ще рядки списку. */
const lines = (page: Page) =>
  page
    .locator("[data-scroll=sheet] [data-row-key]")
    .evaluateAll((rows) =>
      rows.map((row) =>
        [...row.querySelectorAll("[data-place]")]
          .map((cell) => cell.textContent)
          .join("|")
      )
    )
const SALES = [
  "ТОВ «Гранд-Буд»|12,000",
  "Болт|7,000",
  "Гайка|5,000",
  "Разом|12,000",
]

async function choosePeriod(page: Page, from: string, to: string) {
  await page.getByRole("combobox", { name: "Період" }).click()
  await page.getByRole("option", { name: "Дати" }).click()
  await page.getByRole("textbox", { name: "Від" }).fill(from)
  await page.getByRole("textbox", { name: "До" }).fill(to)
}
/** Варіант: на вузькому екрані — список, на широкому — кнопки. */
async function chooseVariant(page: Page, width: number, name: string) {
  if (width < 760) {
    await page.getByRole("combobox", { name: "Варіант звіту" }).click()
    await page.getByRole("option", { name, exact: true }).click()
    return
  }
  const group = page.getByRole("group", { name: "Варіант звіту" })
  await group.getByRole("button", { name, exact: true }).click()
}
const REPORT_URL = /\/reports\/sales\?view=[0-9a-f]{32}$/
const form = (page: Page) => page.locator('header [data-action="form"]').click()

for (const width of [1280, 390])
  test(`from the menu to the numbers, to a product and back (${width} px)`, async ({
    app,
    browser,
  }) => {
    const context = await contextWithCookie(browser, app, app.users.b.cookie)
    try {
      const page = await context.newPage()
      await page.setViewportSize({ width, height: 800 })
      await page.goto(`${app.origin}/`)
      await page.waitForSelector("html[data-hydrated]")
      if (width < 760)
        await page.getByRole("button", { name: "Меню", exact: true }).click()
      await menuLink(page, "Продажі").click()
      await expect(page).toHaveURL(REPORT_URL)
      await expect(page).toHaveTitle("Продажі — Застосунок із шаблону")
      await expect(page.getByText("Звіт ще не сформовано")).toBeVisible()

      await choosePeriod(page, "01.03.2025", "31.03.2025")
      await form(page)
      await expect.poll(() => lines(page)).toEqual(SALES)
      await expect(page.locator(".simetra-sheet__about")).toContainText(
        /Період01\.03\.2025 – 31\.03\.2025Сформовано\d\d\.\d\d\.\d{4}/
      )
      // Гортається аркуш, а сторінка — ні
      expect(
        await page.evaluate(() => [
          document.documentElement.scrollWidth - innerWidth,
          document.documentElement.scrollHeight - innerHeight,
        ])
      ).toEqual([0, 0])

      await page.getByRole("button", { name: /^Згорнути: ТОВ/ }).click()
      expect(await lines(page)).toEqual([SALES[0], SALES[3]])
      await page.getByRole("button", { name: /^Розгорнути: ТОВ/ }).click()
      await page
        .locator("[data-place]")
        .getByRole("button", { name: "Болт", exact: true })
        .click()
      await expect(page).toHaveURL(/\/products\/[0-9a-f-]{36}/)
      await page.goBack()
      await expect(page).toHaveURL(REPORT_URL)
      expect(await lines(page)).toEqual(SALES)

      // Лютий у Києві цієї накладної не має
      await choosePeriod(page, "01.02.2025", "28.02.2025")
      await form(page)
      await expect(page.getByText("Рухів немає")).toBeVisible()
      expect(await lines(page)).toEqual([])
    } finally {
      await context.close()
    }
  })

for (const width of [1280, 390])
  test(`two open reports keep their own place, period and numbers (${width} px)`, async ({
    app,
    browser,
  }) => {
    const context = await contextWithCookie(browser, app, app.users.b.cookie)
    try {
      const page = await context.newPage()
      await page.setViewportSize({ width, height: 700 })
      await page.goto(`${app.origin}/reports/sales`)
      await page.waitForSelector("html[data-hydrated]")
      await expect(page).toHaveURL(REPORT_URL)
      await choosePeriod(page, "01.05.2025", "31.05.2025")
      await form(page)
      const group = (n: number, does: "Згорнути" | "Розгорнути") =>
        page.getByRole("button", { name: `${does}: Покупець ${String(n)}` })
      await group(11, "Згорнути").click()
      const row = page.locator("tr[data-row-key]", { hasText: "Покупець 15" })
      // Посередині: під рядком видно його товари, також на низькому аркуші
      await row.evaluate((node) => node.scrollIntoView({ block: "center" }))
      const area = page.locator("[data-scroll=sheet]")
      const top = () => area.evaluate((node) => node.scrollTop)
      const before = await top()
      expect(before).toBeGreaterThan(0)
      const y = async () => (await row.boundingBox())!.y
      const at = await y()
      await row
        .locator("xpath=following-sibling::tr[1]")
        .getByRole("button", { name: "Болт", exact: true })
        .click()
      await expect(page).toHaveURL(/\/products\//)
      await page.goBack()
      await expect.poll(top).toBe(before)
      expect(Math.abs((await y()) - at)).toBeLessThan(2)
      await area.evaluate((node) => (node.scrollTop = 0))
      await expect(group(11, "Розгорнути")).toBeVisible()

      // Той самий звіт ще раз: той самий період, а числа ще формувати
      const first = page.url()
      await page.getByRole("button", { name: "Інші дії зі звітом" }).click()
      await page.getByRole("menuitem", { name: "Відкрити ще раз" }).click()
      await expect(page).not.toHaveURL(first)
      await expect(page).toHaveURL(REPORT_URL)
      await expect(page.getByText("Звіт ще не сформовано")).toBeVisible()
      await expect(page.getByRole("textbox", { name: "Від" })).toHaveValue(
        "01.05.2025"
      )
      await choosePeriod(page, "01.03.2025", "31.03.2025")
      await form(page)
      await expect.poll(() => lines(page)).toEqual(SALES)

      // Перезавантаження: вибране на місці, чисел немає
      await page.reload()
      await page.waitForSelector("html[data-hydrated]")
      await expect(page.getByRole("textbox", { name: "Від" })).toHaveValue(
        "01.03.2025"
      )
      await expect(page.getByText("Звіт ще не сформовано")).toBeVisible()

      const menu = page.locator("[data-region=frame-open]")
      if (width < 760)
        await page.getByRole("button", { name: "Меню", exact: true }).click()
      await expect(
        menu.getByRole("link", {
          name: /^Продажі · За клієнтами й товарами · /,
        })
      ).toHaveCount(2)
      await menu
        .locator("li:has([aria-current])")
        .getByRole("button", { name: /^Закрити/ })
        .click()
      await expect(page).toHaveURL(/\/products\/|\/reports\/sales/)
      await expect(menu.locator('[data-object="Report.Sales"]')).toHaveCount(1)
    } finally {
      await context.close()
    }
  })

for (const width of [1280, 390])
  test(`a client on the screen: only its numbers, off and on, after a reload (${width} px)`, async ({
    app,
    browser,
  }) => {
    const context = await contextWithCookie(browser, app, app.users.b.cookie)
    try {
      const page = await context.newPage()
      await page.setViewportSize({ width, height: 800 })
      await page.goto(`${app.origin}/reports/sales`)
      await page.waitForSelector("html[data-hydrated]")
      await expect(page).toHaveURL(REPORT_URL)
      await choosePeriod(page, "01.01.2025", "31.12.2025")
      // Аркуш малює лише видиме, тож свідчить перший рядок, а не «Разом»
      const first = async () => (await lines(page))[0]
      const OTHER = "Покупець 10|3,000"
      const mark = page.getByRole("checkbox", { name: "Клієнт" })
      const value = page.getByRole("button", { name: /^Клієнт: / })
      await expect(mark).toBeDisabled()

      await value.click()
      await page.getByRole("combobox", { name: "Клієнт" }).fill("ТОВ «Гранд")
      await page.getByRole("option", { name: "ТОВ «Гранд-Буд»" }).click()
      await page.getByRole("button", { name: "Застосувати" }).click()
      await expect(value).toHaveText("Клієнт: ТОВ «Гранд-Буд»")
      await expect(mark).toBeChecked()
      await form(page)
      await expect.poll(() => lines(page)).toEqual(SALES)
      await expect(page.locator(".simetra-sheet__about")).toContainText(
        "ВідбірКлієнт одне з ТОВ «Гранд-Буд»"
      )
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth - innerWidth
        )
      ).toBe(0)

      // Вимкнений нічого не формує сам, а значення тримає й після F5
      await mark.uncheck()
      await expect(page.getByText("Налаштування змінено")).toBeVisible()
      expect(await lines(page)).toEqual(SALES)
      await page.reload()
      await page.waitForSelector("html[data-hydrated]")
      await expect(mark).not.toBeChecked()
      await expect(value).toHaveText("Клієнт: ТОВ «Гранд-Буд»")
      await form(page)
      await expect.poll(first).toBe(OTHER)
      await mark.check()
      await form(page)
      await expect.poll(() => lines(page)).toEqual(SALES)

      // «Змінений» — перший; сам варіант вертає його відбори, а період лишає
      const own = "За клієнтами й товарами"
      if (width < 760) {
        const variant = page.getByRole("combobox", { name: "Варіант звіту" })
        await expect(variant).toContainText("Змінений")
        await variant.click()
        await page.getByRole("option", { name: own }).click()
      } else {
        const group = page.getByRole("group", { name: "Варіант звіту" })
        await expect(group.getByRole("button").first()).toHaveText("Змінений")
        await group.getByRole("button", { name: own }).click()
      }
      await expect.poll(first).toBe(OTHER)
      await expect(value).toHaveText("Клієнт: Не вибрано")
      await expect(page.getByText("Змінений")).toHaveCount(0)
    } finally {
      await context.close()
    }
  })

test("the variant by the group of the product: a field through a reference", async ({
  app,
  browser,
}) => {
  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  try {
    const page = await context.newPage()
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.goto(`${app.origin}/reports/stock`)
    await page.waitForSelector("html[data-hydrated]")
    await page.getByRole("button", { name: "За групами товарів" }).click()
    await choosePeriod(page, "01.03.2025", "31.03.2025")
    await form(page)
    // Гайка групи не має: її рядок — під «порожньо».
    await expect
      .poll(() => lines(page))
      .toEqual([
        "Метизи|100,000|0,000|7,000|93,000",
        "Болт|100,000|0,000|7,000|93,000",
        "порожньо|100,000|0,000|5,000|95,000",
        "Гайка|100,000|0,000|5,000|95,000",
        "Разом|200,000|0,000|12,000|188,000",
      ])
  } finally {
    await context.close()
  }
})

test("the variant by a field the code of the application computes", async ({
  app,
  browser,
}) => {
  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  try {
    const page = await context.newPage()
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.goto(`${app.origin}/reports/sales`)
    await page.waitForSelector("html[data-hydrated]")
    await page.getByRole("button", { name: "За класами ABC" }).click()
    await choosePeriod(page, "01.03.2025", "31.03.2025")
    await form(page)
    // Клас — за всіма продажами: 31 болт із 48 штук, гайки починаються з 65 %.
    await expect
      .poll(() => lines(page))
      .toEqual(["A|12,000", "Болт|7,000", "Гайка|5,000", "Разом|12,000"])
  } finally {
    await context.close()
  }
})

for (const width of [1280, 390])
  test(`the report on the cards of two clients and of a product (${width} px)`, async ({
    app,
    browser,
  }) => {
    const context = await contextWithCookie(browser, app, app.users.b.cookie)
    try {
      const page = await context.newPage()
      page.setDefaultTimeout(15_000)
      await page.setViewportSize({ width, height: 800 })
      const area = page.locator("[data-scroll=sheet]")
      const about = page.locator(".simetra-sheet__about")
      const open = async (list: string, name: string, tab: string) => {
        await page.goto(`${app.origin}/${list}`)
        await page.waitForSelector("html[data-hydrated]")
        // У довгому списку намальовано лише видимі рядки
        await page.getByRole("textbox", { name: "Пошук" }).fill(name)
        await page.getByText(name, { exact: true }).first().click()
        await page.getByRole("tab", { name: tab, exact: true }).click()
        await expect(about).toBeVisible()
      }
      await open("clients", "ТОВ «Гранд-Буд»", "Продажі")
      // Сформовано сам, за цей місяць: рухів клієнта в ньому немає
      await expect(page.getByText("Рухів немає")).toBeVisible()
      await expect(page.locator("[data-fixed]")).toHaveText(
        "КлієнтТОВ «Гранд-Буд»з картки"
      )
      await expect(about).toContainText("ВідбірКлієнт дорівнює ТОВ «Гранд-Буд»")
      await choosePeriod(page, "01.01.2025", "31.12.2025")
      await form(page)
      const own = ["Болт|7,000", "Гайка|5,000", "Разом|12,000"]
      await expect.poll(() => lines(page)).toEqual(own)

      // Інший варіант: той самий клієнт, а не всі
      await page.getByRole("combobox", { name: "Варіант звіту" }).click()
      await page
        .getByRole("option", { name: "За клієнтами", exact: true })
        .click()
      await choosePeriod(page, "01.01.2025", "31.12.2025")
      await form(page)
      await expect
        .poll(() => lines(page))
        .toEqual(["ТОВ «Гранд-Буд»|12,000", "Разом|12,000"])
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth - innerWidth
        )
      ).toBe(0)

      await open("clients", "Покупець 10", "Продажі")
      await choosePeriod(page, "01.01.2025", "31.12.2025")
      await form(page)
      await expect
        .poll(() => lines(page))
        .toEqual(["Болт|2,000", "Гайка|1,000", "Разом|3,000"])

      await open("products", "Болт", "Продажі")
      await choosePeriod(page, "01.01.2025", "31.12.2025")
      await form(page)
      await expect
        .poll(async () => (await lines(page))[0])
        .toContain("Покупець")
      // Аркуш, довший за межу, гортається сам, а сторінку є за що гортати
      await page.setViewportSize({ width, height: 480 })
      const box = await area.evaluate((node) => [
        node.clientHeight,
        node.scrollHeight,
        innerHeight,
      ])
      expect(box[0]).toBeLessThan(box[1]!)
      expect(box[0]).toBeLessThan(box[2]! * 0.7)
    } finally {
      await context.close()
    }
  })

/** Натиск на число рядка з цією назвою; `at` — колонка чисел. */
const pressNumber = async (page: Page, name: string, at = 0) => {
  await page
    .locator("[data-scroll=sheet] [data-row-key]")
    .filter({ hasText: name })
    .locator("[role=gridcell][data-place]")
    .nth(at)
    .click()
  await expect(page.getByRole("menu")).toBeVisible()
}
const drillBy = async (page: Page, field: string) => {
  await page.getByRole("menuitem", { name: "Розшифрувати…" }).click()
  await page
    .locator("[data-region=report-drill]")
    .getByRole("button", { name: field, exact: true })
    .click()
}

for (const width of [1280, 390])
  test(`from a number to its document and back (${width} px)`, async ({
    app,
    browser,
  }) => {
    const isPhone = width < 760
    // Аркуш мусить гортатись: на телефоні над ним стоять налаштування.
    const height = isPhone ? 800 : 480
    const context = await contextWithCookie(
      browser,
      app,
      app.users.b.cookie,
      isPhone ? { hasTouch: true, isMobile: true } : {}
    )
    try {
      const page = await context.newPage()
      page.setDefaultTimeout(15_000)
      await page.setViewportSize({ width, height })
      await page.goto(`${app.origin}/reports/sales`)
      await page.waitForSelector("html[data-hydrated]")
      await choosePeriod(page, "01.01.2025", "31.12.2025")
      await form(page)
      const area = page.locator("[data-scroll=sheet]")
      await expect(page.locator("[data-row-key]").first()).toBeVisible()
      const parent = page.url()
      // Рядок стоїть нижче за екран: «Назад» мусить вернути й прокрутку.
      await area.evaluate((node) => (node.scrollTop = node.scrollHeight))
      const row = page
        .locator("[data-scroll=sheet] [data-level='1']")
        .filter({ hasText: "ТОВ «Гранд-Буд»" })
      await expect(row).toBeVisible()
      const top = await area.evaluate((node) => node.scrollTop)
      expect(top).toBeGreaterThan(0)

      await pressNumber(page, "ТОВ «Гранд-Буд»")
      if (isPhone) {
        // Нижній аркуш на всю ширину, підменю — на його місці.
        const box = (await page.getByRole("menu").boundingBox())!
        expect([box.x, box.width]).toEqual([0, width])
        expect(Math.round(box.y + box.height)).toBe(height)
        await page.getByRole("menuitem", { name: "Відфільтрувати" }).click()
        await expect(
          page.getByRole("menuitem", { name: "Клієнт: ТОВ «Гранд-Буд»" })
        ).toBeVisible()
        await page.getByRole("menuitem", { name: "Назад" }).click()
      }
      await drillBy(page, "Товар")
      await expect(page).not.toHaveURL(parent)
      await expect(page).toHaveURL(REPORT_URL)
      await expect
        .poll(() => lines(page))
        .toEqual(["Болт|7,000", "Гайка|5,000", "Разом|12,000"])
      await expect(page.locator(".simetra-sheet__about")).toContainText(
        "ВідбірКлієнт дорівнює ТОВ «Гранд-Буд»"
      )

      const products = page.url()
      await pressNumber(page, "Болт")
      await drillBy(page, "Документ")
      await expect
        .poll(async () => (await lines(page)).at(-1))
        .toBe("Разом|7,000")
      const documents = await lines(page)
      expect(documents).toHaveLength(2)
      // Вид, номер і день, як у рядку регістра: самий номер документа не каже.
      expect(documents[0]).toMatch(
        /^Видаткова накладна № \d+ від \d{2}\.\d{2}\.\d{4}\|7,000$/
      )
      const name = page.locator("[data-row-key] [data-place] button").first()
      // На телефоні назва стоїть у дві лінії, і дату видно теж.
      const cut = await name.evaluate(
        (node) =>
          node.scrollHeight > node.clientHeight + 1 ||
          node.scrollWidth > node.clientWidth + 1
      )
      expect(cut).toBe(false)
      await name.click()
      await expect(page).toHaveURL(/\/goods-issues\/[0-9a-f-]{36}/)
      await page.goBack()
      await expect.poll(() => lines(page)).toEqual(documents)
      await page.goBack()
      await expect(page).toHaveURL(products)
      await expect.poll(async () => (await lines(page))[0]).toBe("Болт|7,000")
      await page.goBack()
      await expect(page).toHaveURL(parent)
      await expect(row).toBeVisible()
      await expect.poll(() => area.evaluate((node) => node.scrollTop)).toBe(top)

      // Нова вкладка браузера: налаштування розшифровки є, а чисел немає.
      await page.goto(products)
      await page.waitForSelector("html[data-hydrated]")
      await expect(page.getByText("Звіт ще не сформовано")).toBeVisible()
      await form(page)
      await expect
        .poll(() => lines(page))
        .toEqual(["Болт|7,000", "Гайка|5,000", "Разом|12,000"])
    } finally {
      await context.close()
    }
  })

for (const width of [1280, 390])
  test(`months in the columns: a number, its breakdown and back (${width} px)`, async ({
    app,
    browser,
  }) => {
    const context = await contextWithCookie(browser, app, app.users.b.cookie)
    try {
      const page = await context.newPage()
      page.setDefaultTimeout(15_000)
      await page.setViewportSize({ width, height: 800 })
      await page.goto(`${app.origin}/reports/sales`)
      await page.waitForSelector("html[data-hydrated]")
      await chooseVariant(page, width, "За місяцями")
      await expect(page.getByRole("combobox", { name: "Період" })).toHaveText(
        "Цей рік"
      )
      await choosePeriod(page, "01.01.2025", "31.12.2025")
      await form(page)
      const months = [
        "Болт|7,000|24,000|31,000",
        "Гайка|5,000|12,000|17,000",
        "Разом|12,000|36,000|48,000",
      ]
      await expect.poll(() => lines(page)).toEqual(months)
      const heads = page
        .locator("[data-scroll=sheet]")
        .getByRole("columnheader")
      await expect(heads.filter({ hasText: "березень 2025" })).toBeVisible()
      // Вбік гортається аркуш, а сторінка — ні
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth - innerWidth
        )
      ).toBe(0)
      const parent = page.url()

      // Відбором стають і рядок, і місяць: підсумок дорівнює клітинці
      await pressNumber(page, "Болт")
      await drillBy(page, "Клієнт")
      await expect(page).not.toHaveURL(parent)
      await expect
        .poll(() => lines(page))
        .toEqual(["ТОВ «Гранд-Буд»|7,000", "Разом|7,000"])
      await expect(page.locator(".simetra-sheet__about")).toContainText(
        /Період01\.03\.2025 – 31\.03\.2025.*Товар дорівнює Болт/
      )
      await page.goBack()
      await expect(page).toHaveURL(parent)
      await expect.poll(() => lines(page)).toEqual(months)
    } finally {
      await context.close()
    }
  })

test("a balance and its movements break down to the same numbers; the item of the application opens the sales", async ({
  app,
  browser,
}) => {
  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  try {
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    await page.goto(`${app.origin}/reports/stock`)
    await page.waitForSelector("html[data-hydrated]")
    await choosePeriod(page, "01.02.2025", "31.12.2025")
    await form(page)
    // На початок, прихід, витрата, на кінець.
    const numbers = "100,000|0,000|31,000|69,000"
    await expect.poll(() => lines(page)).toContain(`Болт|${numbers}`)
    const parent = page.url()
    for (const [at, field] of [
      [0, "Місяць"],
      [3, "Документ"],
    ] as const) {
      await pressNumber(page, "Болт", at)
      await drillBy(page, field)
      await expect(page).not.toHaveURL(parent)
      await expect
        .poll(async () => (await lines(page)).at(-1))
        .toBe(`Разом|${numbers}`)
      if (field === "Місяць")
        // Лютий без руху: рядка немає, а його залишок — «на початок» березня.
        expect(await lines(page)).toEqual([
          "березень 2025|100,000|0,000|7,000|93,000",
          "травень 2025|93,000|0,000|24,000|69,000",
          `Разом|${numbers}`,
        ])
      await page.goBack()
      await expect(page).toHaveURL(parent)
    }

    await pressNumber(page, "Болт", 2)
    await page.getByRole("menuitem", { name: "Продажі товару" }).click()
    await expect(page).toHaveURL(REPORT_URL)
    await expect
      .poll(async () => (await lines(page)).at(-1))
      .toBe("Разом|31,000")
  } finally {
    await context.close()
  }
})

test("a number in a card breaks down in a page; «Back» returns the card, its tab and numbers", async ({
  app,
  browser,
}) => {
  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  try {
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    await page.goto(`${app.origin}/clients`)
    await page.waitForSelector("html[data-hydrated]")
    const name = "ТОВ «Гранд-Буд»"
    await page.getByRole("textbox", { name: "Пошук" }).fill(name)
    await page.getByText(name, { exact: true }).first().click()
    await page.getByRole("tab", { name: "Продажі", exact: true }).click()
    await choosePeriod(page, "01.01.2025", "31.12.2025")
    await form(page)
    const own = ["Болт|7,000", "Гайка|5,000", "Разом|12,000"]
    await expect.poll(() => lines(page)).toEqual(own)
    const card = page.url()
    await pressNumber(page, "Болт")
    await drillBy(page, "Документ")
    await expect
      .poll(async () => (await lines(page)).at(-1))
      .toBe("Разом|7,000")
    // Клієнт картки став відбором, який людина може зняти.
    await expect(page.locator(".simetra-sheet__about")).toContainText(name)
    await expect(page.locator("[data-fixed]")).toHaveCount(0)
    await page.goBack()
    await expect(page).toHaveURL(card)
    await expect(
      page.getByRole("tab", { name: "Продажі", exact: true })
    ).toHaveAttribute("aria-selected", "true")
    await expect.poll(() => lines(page)).toEqual(own)
  } finally {
    await context.close()
  }
})

test("all but one client: the sale without a client stays, in the report and in the list", async ({
  app,
  browser,
}) => {
  const { runtime, claims } = app.runtimeAdmin
  const create = async (
    kind: "Catalog" | "Document",
    name: string,
    values: Record<string, unknown>
  ) => {
    const id = randomUUID()
    const object = { kind, name }
    await runtime.run(claims, { action: "create", object, id, values })
    return id
  }
  const [taken, left] = ["Крім нього", "Лишається"]
  const product = await create("Catalog", "Product", { description: "Скоба" })
  // Рік, якого інші сценарії не беруть
  for (const [name, client, quantity] of [
    ["GoodsReceipt", undefined, "50"],
    ["GoodsIssue", taken, "4"],
    ["GoodsIssue", left, "3"],
    ["GoodsIssue", undefined, "2"],
  ] as const) {
    const values: Record<string, unknown> = {
      date: `2024-0${name === "GoodsReceipt" ? 1 : 5}-05T09:00:00Z`,
    }
    if (client !== undefined) {
      const owner = await create("Catalog", "Client", {
        ...{ description: client, owner: app.users.b.id },
      })
      values.client = owner
      values.contract = await create("Catalog", "Contract", {
        ...{ description: "Договір", owner },
      })
    }
    const id = randomUUID()
    const object = { kind: "Document", name } as const
    const price = name === "GoodsIssue" ? { price: "10" } : {}
    await runtime.run(claims, [
      {
        ...{ action: "create", object, id, values },
        tabularSections: {
          lines: [{ ref: randomUUID(), product, quantity, ...price }],
        },
      },
      { action: "post", object, id },
    ])
  }
  /** «Крім» у відкритій формі умови. */
  const except = async (page: Page, field: string) => {
    await page.getByRole("combobox", { name: "Умова" }).click()
    await page.getByRole("option", { name: "крім" }).click()
    await page.getByRole("combobox", { name: field }).fill(taken)
    await page.getByRole("option", { name: taken }).click()
    await page.getByRole("button", { name: "Застосувати" }).click()
  }
  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  try {
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    await page.goto(`${app.origin}/reports/sales`)
    await page.waitForSelector("html[data-hydrated]")
    await choosePeriod(page, "01.01.2024", "31.12.2024")
    await page.getByRole("button", { name: /^Клієнт: / }).click()
    await except(page, "Клієнт")
    await form(page)
    await expect
      .poll(() => lines(page))
      .toEqual([
        "Лишається|3,000",
        "Скоба|3,000",
        "порожньо|2,000",
        "Скоба|2,000",
        "Разом|5,000",
      ])
    await expect(page.locator(".simetra-sheet__about")).toContainText(
      `Клієнт: крім ${taken}`
    )
    // Збережене читається назад тим самим «крім».
    await page.reload()
    await page.waitForSelector("html[data-hydrated]")
    await expect(page.getByRole("button", { name: /^Клієнт: / })).toHaveText(
      `Клієнт: крім ${taken}`
    )

    await page.goto(`${app.origin}/goods-issues`)
    await page.waitForSelector("html[data-hydrated]")
    const clients = () =>
      page
        .locator('[data-row-key] [data-field="client"]')
        .evaluateAll((all) => all.map((one) => one.textContent))
    await expect.poll(clients).toContain(taken)
    await page.getByRole("button", { name: "Відбір", exact: true }).click()
    await page.getByRole("combobox", { name: "Поле" }).click()
    await page.getByRole("option", { name: "Контрагент" }).click()
    await except(page, "Контрагент")
    await expect(page.locator('[data-filter="client"]')).toContainText(
      `крім ${taken}`
    )
    await expect.poll(clients).not.toContain(taken)
    expect(await clients()).toEqual(expect.arrayContaining([left, ""]))
  } finally {
    await context.close()
  }
})

/** Дерево структури у вікні налаштувань; на телефоні дії стоять у меню словами. */
function structureOf(page: Page) {
  const window = page.getByRole("dialog", { name: "Налаштування: Продажі" })
  const choice = page.locator('[data-region="report-fields"]')
  const item = (name: string) =>
    window.getByRole("treeitem", { name, exact: true })
  const press = async (act: string, item: RegExp) => {
    const menu = window.getByRole("button", { name: "Дії…" })
    if (!(await menu.isVisible()))
      return window.locator(`[data-press="${act}"]`).click()
    await menu.click()
    await page.getByRole("menuitem", { name: item }).click()
    // Дія меню йде, коли воно зникло: натиск на інший рядок раніше перехопив би її.
    await expect(page.getByRole("menu")).toHaveCount(0)
  }
  return {
    ...{ window, choice, item, press },
    select: (name: string) => item(name).click(),
    add: () =>
      window.getByRole("button", { name: "Додати поле" }).first().click(),
    take: async (name: string) => {
      await choice.getByRole("treeitem", { name, exact: true }).click()
      await choice.getByRole("button", { name: "Вибрати" }).click()
      await expect(choice).toHaveCount(0)
    },
    /** Клієнт іде з «клієнт → товар»: спершу вниз, тоді геть. */
    withoutClient: async () => {
      await item("Товар").click()
      await press("swapUp", /^Поміняти місцями з «Клієнт»/)
      await item("Клієнт").click()
      await press("remove", /^Вилучити «Клієнт»/)
      await expect(item("Клієнт")).toHaveCount(0)
    },
  }
}

for (const width of [1280, 390])
  test(`the settings window: groups, a filter, an order and a rule, kept after a reload (${width} px)`, async ({
    app,
    browser,
  }) => {
    const context = await contextWithCookie(
      browser,
      app,
      app.users.b.cookie,
      width < 760 ? { hasTouch: true, isMobile: true } : {}
    )
    try {
      const page = await context.newPage()
      page.setDefaultTimeout(15_000)
      await page.setViewportSize({ width, height: 800 })
      await page.goto(`${app.origin}/reports/sales`)
      await page.waitForSelector("html[data-hydrated]")
      await choosePeriod(page, "01.03.2025", "31.12.2025")
      const window = page.getByRole("dialog", { name: "Налаштування: Продажі" })
      const open = async () => {
        await page.getByRole("button", { name: "Налаштування…" }).click()
        await expect(window).toBeVisible()
      }
      const tab = (name: string) => window.getByRole("tab", { name }).click()
      const choose = async (box: string, option: string) => {
        await window.getByRole("combobox", { name: box }).click()
        await page.getByRole("option", { name: option, exact: true }).click()
      }

      await open()
      const structure = structureOf(page)
      await structure.withoutClient()
      await structure.select("Товар")
      await structure.add()
      await structure.take("Місяць")
      await structure.select("Увесь звіт")
      await tab("Порядок")
      await choose("+ Поле чи показник…", "Кількість")
      await tab("Відбір")
      await window.getByRole("combobox", { name: /^Умова: Товар/ }).click()
      await page.getByRole("option", { name: "крім" }).click()
      await window.getByRole("button", { name: /^Товар: / }).click()
      await page
        .getByRole("combobox", { name: "Товар", exact: true })
        .fill("Гайка")
      await page.getByRole("option", { name: "Гайка" }).click()
      await page.getByRole("button", { name: "Застосувати" }).click()
      await tab("Оформлення")
      await window.getByRole("textbox", { name: "Значення" }).fill("10")
      await window.getByRole("button", { name: "Додати правило" }).click()
      await window.getByRole("button", { name: "Сформувати" }).click()
      await expect(window).toHaveCount(0)
      // Травень — дванадцять накладних по дві; березень — нічна накладна на сім.
      const LINES = [
        "Болт|31,000",
        "березень 2025|7,000",
        "травень 2025|24,000",
        "Разом|31,000",
      ]
      await expect.poll(() => lines(page)).toEqual(LINES)
      const red = page.locator('.simetra-sheet [data-style="red"]')
      await expect(red).toHaveText(["7,000"])

      // Вибране лишається після перезавантаження, і вікно відкриває його ж.
      await page.reload()
      await page.waitForSelector("html[data-hydrated]")
      await form(page)
      await expect.poll(() => lines(page)).toEqual(LINES)
      await expect(red).toHaveText(["7,000"])
      await open()
      await tab("Відбір")
      await expect(window.getByRole("button", { name: /^Товар: / })).toHaveText(
        "Товар: Гайка"
      )
      // «Назад» закриває вікно, а не звіт; зі зміною — спершу питає.
      const address = page.url()
      await page.goBack()
      await expect(window).toHaveCount(0)
      await expect(page).toHaveURL(address)
      await open()
      await structure.select("Місяць")
      await structure.press("remove", /^Вилучити «Місяць»/)
      await page.goBack()
      await page.getByRole("button", { name: "Лишитися", exact: true }).click()
      await expect(window).toBeVisible()
      await window.getByRole("button", { name: "Скасувати" }).click()
      await page.getByRole("button", { name: "Відкинути", exact: true }).click()
      await expect(window).toHaveCount(0)
      expect(await lines(page)).toEqual(LINES)
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth - innerWidth
        )
      ).toBe(0)
    } finally {
      await context.close()
    }
  })

for (const width of [1280, 390])
  test(`a saved variant: another device, the default one, a conflict, gone after the deletion (${width} px)`, async ({
    app,
    browser,
  }) => {
    test.setTimeout(90_000)
    const contexts: BrowserContext[] = []
    /** Новий пристрій: сховище браузера порожнє, документи — у базі. */
    const device = async (user = app.users.b) => {
      const context = await contextWithCookie(
        browser,
        app,
        user.cookie,
        width < 760 ? { hasTouch: true, isMobile: true } : {}
      )
      contexts.push(context)
      const page = await context.newPage()
      page.setDefaultTimeout(15_000)
      await page.setViewportSize({ width, height: 800 })
      await page.goto(`${app.origin}/reports/sales`)
      await page.waitForSelector("html[data-hydrated]")
      return page
    }
    const more = async (page: Page, item: string) => {
      await page.getByRole("button", { name: "Інші дії зі звітом" }).click()
      await page.getByRole("menuitem", { name: item, exact: true }).click()
    }
    const box = (page: Page) =>
      page.getByRole("combobox", { name: "Варіант звіту" })
    const chosen = (page: Page, name: string) =>
      width < 760
        ? expect(box(page)).toHaveText(name)
        : expect(
            page.locator('[data-variant-id][aria-pressed="true"]')
          ).toHaveText(name)
    const choose = async (page: Page, name: string) => {
      if (width >= 760)
        return page.locator("[data-variant-id]", { hasText: name }).click()
      await box(page).click()
      await page.getByRole("option", { name, exact: true }).click()
    }
    const name = `Мої товари ${width}`
    try {
      const first = await device()
      await choosePeriod(first, "01.03.2025", "31.12.2025")
      await first.getByRole("button", { name: "Налаштування…" }).click()
      const window = first.getByRole("dialog", {
        name: "Налаштування: Продажі",
      })
      await structureOf(first).withoutClient()
      await window.getByRole("button", { name: "Зберегти як варіант…" }).click()
      await first.getByRole("textbox", { name: "Назва" }).fill(name)
      await first.getByRole("button", { name: "Зберегти", exact: true }).click()
      await chosen(first, name)
      const LINES = ["Болт|31,000", "Гайка|17,000", "Разом|48,000"]
      await expect.poll(() => lines(first)).toEqual(LINES)

      // Інший пристрій тієї самої людини: той самий звіт, далі — типово.
      const second = await device()
      await choose(second, name)
      await expect.poll(() => lines(second)).toEqual(LINES)
      await more(second, "Відкривати типово")
      const third = await device()
      await chosen(third, name)
      await form(third)
      await expect.poll(() => lines(third)).toEqual(LINES)

      // Змінено на обох: пізніше збереження чужого не стирає, також після F5.
      await choosePeriod(second, "01.03.2025", "30.04.2025")
      await form(second)
      await second.reload()
      await second.waitForSelector("html[data-hydrated]")
      await choosePeriod(first, "01.05.2025", "31.12.2025")
      await more(first, "Зберегти")
      // Збережено — пункту вже немає: другий пристрій має бути пізнішим.
      await expect(async () => {
        await first.getByRole("button", { name: "Інші дії зі звітом" }).click()
        const items = await first.getByRole("menuitem").allTextContents()
        await first.keyboard.press("Escape")
        expect(items).toContain("Перейменувати…")
        expect(items).not.toContain("Зберегти")
      }).toPass()
      await more(second, "Зберегти")
      await second.getByRole("button", { name: "Відкрити новіший" }).click()
      // Травень і далі: березневих семи вже немає.
      await expect.poll(() => lines(second)).toContain("Болт|24,000")

      // Чужого варіанта людина не бачить.
      const stranger = await device(app.users.a)
      await expect(stranger.locator("body")).not.toContainText(name)

      await more(second, "Видалити варіант…")
      await second
        .getByRole("button", { name: "Видалити", exact: true })
        .click()
      await chosen(second, "Змінений")
      const last = await device()
      await chosen(last, "За клієнтами й товарами")
      expect(
        await last.evaluate(
          () => document.documentElement.scrollWidth - innerWidth
        )
      ).toBe(0)
    } finally {
      for (const context of contexts) await context.close()
    }
  })

for (const width of [1280, 390])
  test(`a list and a table: groups in columns, the order of the tables, a saved variant (${width} px)`, async ({
    app,
    browser,
  }) => {
    const context = await contextWithCookie(
      browser,
      app,
      app.users.b.cookie,
      width < 760 ? { hasTouch: true, isMobile: true } : {}
    )
    try {
      const page = await context.newPage()
      page.setDefaultTimeout(15_000)
      await page.setViewportSize({ width, height: 800 })
      await page.goto(`${app.origin}/reports/sales`)
      await page.waitForSelector("html[data-hydrated]")
      await choosePeriod(page, "01.03.2025", "31.12.2025")
      const more = async (item: string) => {
        await page.getByRole("button", { name: "Інші дії зі звітом" }).click()
        await page.getByRole("menuitem", { name: item, exact: true }).click()
      }
      const window = page.getByRole("dialog", { name: "Налаштування: Продажі" })
      const structure = structureOf(page)

      await page.getByRole("button", { name: "Налаштування…" }).click()
      await structure.withoutClient()
      await structure.press("newTable", /^Нова таблиця/)
      await structure.take("Товар")
      // Без колонок таблиці немає: вікно веде до них і каже, чого бракує.
      await structure.select("Увесь звіт")
      await window.getByRole("tab", { name: "Вигляд" }).click()
      await window.getByRole("radio", { name: "Без кольору" }).check()
      await window.getByRole("checkbox", { name: "Чергувати рядки" }).uncheck()
      await window.getByRole("button", { name: "Сформувати" }).click()
      await expect(
        window.getByRole("treeitem", { name: /^Колонки/, selected: true })
      ).toBeVisible()
      await expect(window.locator('[data-part="refusal"]')).toContainText(
        "Додайте поле в колонки."
      )
      await structure.add()
      await structure.take("Місяць")
      await window.getByRole("treeitem", { name: /^Таблиця/ }).click()
      await structure.press("up", /^Вище/)
      await window.getByRole("button", { name: "Сформувати" }).click()
      await expect(window).toHaveCount(0)
      const LINES = [
        "Болт|7,000|24,000|31,000",
        "Гайка|5,000|12,000|17,000",
        "Разом|12,000|36,000|48,000",
        ...["Болт|31,000", "Гайка|17,000", "Разом|48,000"],
      ]
      await expect.poll(() => lines(page)).toEqual(LINES)

      const name = `Дві таблиці ${width}`
      await more("Зберегти як варіант…")
      await page.getByRole("textbox", { name: "Назва" }).fill(name)
      await page.getByRole("button", { name: "Зберегти", exact: true }).click()
      await expect(page.locator("[data-region=own-variant-name]")).toHaveCount(
        0
      )
      await page.reload()
      await page.waitForSelector("html[data-hydrated]")
      await form(page)
      await expect.poll(() => lines(page)).toEqual(LINES)
      // Без кольору смуги є, доки людина їх не вимкне: вимкнені пережили сторінку
      await expect(page.locator('[data-palette="none"]')).toHaveCount(1)
      await expect(page.locator("[data-stripe]")).toHaveCount(0)
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth - innerWidth
        )
      ).toBe(0)
      await more("Видалити варіант…")
      await page.getByRole("button", { name: "Видалити", exact: true }).click()
    } finally {
      await context.close()
    }
  })

for (const width of [1280, 390])
  test(`what a field has of its own: an order and a filter; any field for a number (${width} px)`, async ({
    app,
    browser,
  }) => {
    const context = await contextWithCookie(
      browser,
      app,
      app.users.b.cookie,
      width < 760 ? { hasTouch: true, isMobile: true } : {}
    )
    try {
      const page = await context.newPage()
      page.setDefaultTimeout(15_000)
      await page.setViewportSize({ width, height: 800 })
      await page.goto(`${app.origin}/reports/sales`)
      await page.waitForSelector("html[data-hydrated]")
      await choosePeriod(page, "01.03.2025", "31.12.2025")
      const structure = structureOf(page)
      const { window, choice } = structure
      await page.getByRole("button", { name: "Налаштування…" }).click()
      await structure.select("Клієнт")
      await window
        .getByRole("combobox", { name: "Упорядкувати «Клієнт»" })
        .click()
      await page
        .getByRole("option", { name: "Кількість: спершу більші" })
        .click()
      await structure.select("Товар")
      await window.getByRole("tab", { name: "Відбір" }).click()
      await window
        .locator('[data-action="add-filter"]')
        .filter({ visible: true })
        .click()
      await structure.take("Товар")
      await window
        .getByRole("button", { name: /^Товар: / })
        .filter({ visible: true })
        .click()
      await page
        .getByRole("combobox", { name: "Товар", exact: true })
        .fill("Болт")
      await page.getByRole("option", { name: "Болт" }).click()
      await page.getByRole("button", { name: "Застосувати" }).click()
      await window.getByRole("button", { name: "Сформувати" }).click()
      await expect(window).toHaveCount(0)
      // Відбір поля звужує лише його рядки: число клієнта те саме.
      await expect
        .poll(async () => (await lines(page)).slice(0, 2))
        .toEqual(["ТОВ «Гранд-Буд»|12,000", "Болт|7,000"])
      expect((await lines(page)).join()).not.toContain("Гайка")

      await page
        .locator("[data-scroll=sheet] [data-row-key]")
        .first()
        .getByText("12,000")
        .click()
      await page.getByRole("menuitem", { name: /^Розшифрувати/ }).click()
      await page.getByRole("button", { name: "Інше поле…" }).click()
      await choice.getByRole("searchbox").fill("країна клієнт")
      await structure.take("Клієнт.Країна")
      await expect
        .poll(() => lines(page))
        .toEqual(["Україна|12,000", "Разом|12,000"])
    } finally {
      await context.close()
    }
  })

for (const width of [1280, 390])
  test(`several fields in one row: added, formed, saved, taken out (${width} px)`, async ({
    app,
    browser,
  }) => {
    const context = await contextWithCookie(
      browser,
      app,
      app.users.b.cookie,
      width < 760 ? { hasTouch: true, isMobile: true } : {}
    )
    try {
      const page = await context.newPage()
      page.setDefaultTimeout(15_000)
      await page.setViewportSize({ width, height: 800 })
      await page.goto(`${app.origin}/reports/sales`)
      await page.waitForSelector("html[data-hydrated]")
      await choosePeriod(page, "01.03.2025", "31.12.2025")
      const structure = structureOf(page)
      const { window, choice } = structure
      const settings = page.getByRole("button", { name: "Налаштування…" })
      const apply = async () => {
        await window.getByRole("button", { name: "Сформувати" }).click()
        await expect(window).toHaveCount(0)
      }
      await settings.click()
      await structure.withoutClient()
      await structure.select("Товар")
      const oneMore = window.getByRole("button", {
        name: "Ще поле в цей рядок…",
      })
      // Без масштабу: вікно ще може відкриватися.
      const heights = () =>
        oneMore.evaluate((button: HTMLElement) => {
          const head = button.parentElement!
          const cross = head.querySelector<HTMLElement>(
            '[data-part="remove-beside"]'
          )
          return {
            head: head.offsetHeight,
            cross: cross?.offsetHeight,
            button: button.offsetHeight,
          }
        })
      const before = await heights()
      await oneMore.click()
      await choice.getByRole("searchbox").fill("група товар")
      await structure.take("Товар.Група")
      await expect(structure.item("Товар, Група")).toBeVisible()
      // Додане поле рядка не вищить, і вкладки під ним не стрибають; хрестик
      // пальцем такий самий, як решта кнопок.
      expect(await heights()).toEqual({ ...before, cross: before.button })
      await apply()
      // Гайка групи не має: порожнє поле того самого товару нічого не каже.
      const PAIR = ["Болт, Метизи|31,000", "Гайка|17,000", "Разом|48,000"]
      await expect.poll(() => lines(page)).toEqual(PAIR)

      const more = async (item: string) => {
        await page.getByRole("button", { name: "Інші дії зі звітом" }).click()
        await page.getByRole("menuitem", { name: item, exact: true }).click()
      }
      await more("Зберегти як варіант…")
      await page
        .getByRole("textbox", { name: "Назва" })
        .fill(`Товар із групою ${width}`)
      await page.getByRole("button", { name: "Зберегти", exact: true }).click()
      await expect(page.locator("[data-region=own-variant-name]")).toHaveCount(
        0
      )
      await page.reload()
      await page.waitForSelector("html[data-hydrated]")
      await form(page)
      await expect.poll(() => lines(page)).toEqual(PAIR)

      await settings.click()
      await structure.select("Товар, Група")
      await window
        .getByRole("button", { name: "Прибрати «Група» з рядка" })
        .click()
      await expect(structure.item("Товар")).toBeVisible()
      await apply()
      await expect
        .poll(() => lines(page))
        .toEqual(["Болт|31,000", "Гайка|17,000", "Разом|48,000"])
      await more("Видалити варіант…")
      await page.getByRole("button", { name: "Видалити", exact: true }).click()
    } finally {
      await context.close()
    }
  })

/** Чистить за собою: збережений варіант бачать і сусідні перевірки. */
for (const width of [1280, 390])
  test(`a field behind a reference: found, formed, saved, filtered by (${width} px)`, async ({
    app,
    browser,
  }) => {
    const context = await contextWithCookie(
      browser,
      app,
      app.users.b.cookie,
      width < 760 ? { hasTouch: true, isMobile: true } : {}
    )
    try {
      const page = await context.newPage()
      page.setDefaultTimeout(15_000)
      await page.setViewportSize({ width, height: 800 })
      await page.goto(`${app.origin}/reports/sales`)
      await page.waitForSelector("html[data-hydrated]")
      await choosePeriod(page, "01.03.2025", "31.12.2025")
      const structure = structureOf(page)
      const { window, choice } = structure
      await page.getByRole("button", { name: "Налаштування…" }).click()
      await structure.select("Клієнт")
      await structure.press("instead", /^Замінити вибране поле/)
      await choice.getByRole("searchbox").fill("країна клієнт")
      await structure.take("Клієнт.Країна")
      await expect(structure.item("Клієнт.Країна")).toBeVisible()
      await window.getByRole("button", { name: "Сформувати" }).click()
      await expect(window).toHaveCount(0)
      const UKRAINE = ["Україна|12,000", "Болт|7,000", "Гайка|5,000"]
      const ALL = [
        ...UKRAINE,
        ...["порожньо|36,000", "Болт|24,000", "Гайка|12,000"],
        "Разом|48,000",
      ]
      const sorted = async () => (await lines(page)).toSorted()
      await expect.poll(sorted).toEqual(ALL.toSorted())

      const more = async (item: string) => {
        await page.getByRole("button", { name: "Інші дії зі звітом" }).click()
        await page.getByRole("menuitem", { name: item, exact: true }).click()
      }
      const name = `За країною ${width}`
      await more("Зберегти як варіант…")
      await page.getByRole("textbox", { name: "Назва" }).fill(name)
      await page.getByRole("button", { name: "Зберегти", exact: true }).click()
      await expect(page.locator("[data-region=own-variant-name]")).toHaveCount(
        0
      )
      await page.reload()
      await page.waitForSelector("html[data-hydrated]")
      await form(page)
      await expect.poll(sorted).toEqual(ALL.toSorted())

      // Відбір за тим самим шляхом: значення вибирають із довідника за ним.
      await page.getByRole("button", { name: "Налаштування…" }).click()
      await window
        .locator('[data-action="add-filter"]')
        .filter({ visible: true })
        .click()
      await choice.getByRole("searchbox").fill("країна клієнт")
      await structure.take("Клієнт.Країна")
      await window
        .getByRole("button", { name: /^Клієнт\.Країна: / })
        .filter({ visible: true })
        .click()
      await page
        .getByRole("combobox", { name: "Клієнт.Країна", exact: true })
        .fill("Укр")
      await page.getByRole("option", { name: "Україна" }).click()
      await page.getByRole("button", { name: "Застосувати" }).click()
      await window.getByRole("button", { name: "Сформувати" }).click()
      await expect(window).toHaveCount(0)
      await expect.poll(sorted).toEqual([...UKRAINE, "Разом|12,000"].toSorted())
      await more("Видалити варіант…")
      await page.getByRole("button", { name: "Видалити", exact: true }).click()
    } finally {
      await context.close()
    }
  })

test("a role taken away: the numbers go, and the refusal names the report", async ({
  app,
  browser,
}) => {
  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  try {
    const page = await context.newPage()
    await page.goto(`${app.origin}/reports/sales`)
    await page.waitForSelector("html[data-hydrated]")
    await choosePeriod(page, "01.03.2025", "31.03.2025")
    await form(page)
    await expect.poll(() => lines(page)).toEqual(SALES)
    await change(app, revokeRole)
    await form(page)
    await expect(page.getByRole("alert")).toContainText(
      "Немає права сформувати цей звіт"
    )
    expect(await lines(page)).toEqual([])
  } finally {
    await context.close()
  }
})

/** Кадри вікон — у теці прогону: звіряють із макетом очима. */
test("a field the code computes in the choice of a field: its object, the mark, a filter by it", async ({
  app,
  browser,
}, testInfo) => {
  test.setTimeout(240_000)
  // Сусідня перевірка роль забирає.
  await change(app, grantRole)
  const MARKED = "Клас ABC. додав розробник"
  try {
    for (const width of [1280, 390]) {
      const context = await contextWithCookie(browser, app, app.users.b.cookie)
      try {
        const page = await context.newPage()
        page.setDefaultTimeout(15_000)
        await page.setViewportSize({ width, height: 783 })
        await page.goto(`${app.origin}/reports/sales`)
        await page.waitForSelector("html[data-hydrated]")
        const shot = async (name: string) => {
          for (const theme of ["light", "dark"]) {
            await page.evaluate(
              (value) =>
                document.documentElement.setAttribute("data-theme", value),
              theme
            )
            await page.screenshot({
              path: testInfo.outputPath(`${name}-${theme}-${width}.png`),
              animations: "disabled",
            })
          }
          await page.evaluate(() =>
            document.documentElement.removeAttribute("data-theme")
          )
        }
        await choosePeriod(page, "01.03.2025", "31.03.2025")
        const structure = structureOf(page)
        const { window, choice } = structure
        const item = (name: string) =>
          choice.getByRole("treeitem", { name, exact: true })
        const openProduct = async () => {
          await item("Товар").locator(".simetra-tree__sign").click()
          await item(MARKED).scrollIntoViewIfNeeded()
        }
        await page.getByRole("button", { name: "Налаштування…" }).click()
        // «Додати поле» всьому звіту: жоден рядок вибору тут не відмовлений.
        await structure.add()
        // Кроки періоду відкриті одразу: без них «Товар» і його поля в кадрі.
        await item("Період").locator(".simetra-tree__sign").click()
        await openProduct()
        // Останнє серед реквізитів свого об'єкта: далі вже наступний корінь.
        const names = await choice
          .getByRole("treeitem")
          .evaluateAll((rows) =>
            rows.map((row) => row.getAttribute("aria-label") ?? row.textContent)
          )
        expect(names[names.indexOf(MARKED) + 1]).toBe("Документ")
        await item("Товар").hover()
        await shot("pick")
        await choice.getByRole("searchbox").fill("клас")
        await expect(item(`Товар.${MARKED}`)).toBeVisible()
        await shot("search")
        await choice.getByRole("button", { name: "Скасувати" }).click()
        await structure.select("Клієнт")
        await structure.press("instead", /^Замінити вибране поле/)
        await choice.getByRole("searchbox").fill("клас")
        await structure.take(`Товар.${MARKED}`)
        // Поза вибором поле звичайне.
        await expect(structure.item("Товар.Клас ABC")).toBeVisible()
        await window.getByRole("button", { name: "Сформувати" }).click()
        await expect(window).toHaveCount(0)
        const BY_CLASS = [
          "A|12,000",
          "Болт|7,000",
          "Гайка|5,000",
          "Разом|12,000",
        ]
        await expect.poll(() => lines(page)).toEqual(BY_CLASS)

        const filterBy = async (value: string) => {
          await window
            .getByRole("button", { name: /^Товар\.Клас ABC: / })
            .filter({ visible: true })
            .click()
          await page.getByRole("dialog").last().getByRole("textbox").fill(value)
        }
        await page.getByRole("button", { name: "Налаштування…" }).click()
        // Вибір, «Від» і «До» у вікні на комп'ютері стоять в один рядок.
        const tops = await window
          .locator(".simetra-lines__line > .simetra-period")
          .evaluate((period) =>
            [...period.querySelectorAll("[role=combobox], input")]
              .filter((one) => one.getClientRects().length > 0)
              .map((one) => Math.round(one.getBoundingClientRect().top))
          )
        if (width === 1280) expect(new Set(tops).size).toBe(1)
        // Вибір періоду стоїть під вибором умови, за дат і за назви.
        // Обидва місця — одним заміром: вікно ще росте, і між двома воно зсувається.
        const expectAligned = async () => {
          const lefts = await window.evaluate(
            (root, selectors) => {
              const isSeen = (one: Element) => one.getClientRects().length > 0
              return selectors.map((selector) => {
                const one = [...root.querySelectorAll(selector)].find(isSeen)
                return one && Math.round(one.getBoundingClientRect().x)
              })
            },
            [
              ".simetra-lines__line > .simetra-period .simetra-select",
              ".simetra-lines__line > .simetra-select",
            ]
          )
          expect(lefts).not.toContain(undefined)
          if (width === 1280) expect(lefts[0]).toBe(lefts[1])
        }
        await expectAligned()
        await shot("period")
        if (width === 1280) {
          // Помилка під датою не зсуває вибір: він лишається в рядку з полями.
          const to = window.getByRole("textbox", { name: "До" })
          await to.fill("31.0")
          await to.press("Tab")
          await expect(to).toHaveAttribute("aria-invalid", "true")
          const top = async (one: typeof to) =>
            Math.round((await one.boundingBox())!.y)
          const select = window.locator(
            ".simetra-lines__line > .simetra-period .simetra-select"
          )
          expect(await top(select)).toBe(await top(to))
          await shot("period-unfinished")
          await to.fill("31.03.2025")
          await to.press("Tab")
        }
        await window
          .locator('[data-action="add-filter"]')
          .filter({ visible: true })
          .click()
        await openProduct()
        await structure.take(MARKED)
        // Обидва товари — класу A: за «B» рядків не лишається, за «A» вертаються всі.
        await filterBy("B")
        await shot("filter")
        await page.getByRole("button", { name: "Застосувати" }).click()
        await window.getByRole("button", { name: "Сформувати" }).click()
        await expect(page.getByText("Рухів немає")).toBeVisible()
        await page.getByRole("button", { name: "Налаштування…" }).click()
        await filterBy("A")
        await page.getByRole("button", { name: "Застосувати" }).click()
        await window.getByRole("button", { name: "Сформувати" }).click()
        await expect.poll(() => lines(page)).toEqual(BY_CLASS)
        await shot("sheet")

        await chooseVariant(page, width, "За класами ABC")
        await page.getByRole("button", { name: "Налаштування…" }).click()
        await expect(structure.item("Товар.Клас ABC")).toBeVisible()
        await shot("window")
        await expectAligned()
        await shot("period-named")
      } finally {
        await context.close()
      }
    }
  } finally {
    // Як після сусідньої перевірки: база воркера спільна з іншими файлами.
    await change(app, revokeRole)
  }
})
