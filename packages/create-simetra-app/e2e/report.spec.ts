// Звіт у браузері: від меню до чисел і назад (спека звітів §5.6). Пояс проєкту —
// Київ, а сервер і браузер живуть в інших: дні періоду мають бути київські.
// Стани, відмови й розкладку аркуша доводять unit-тести й `report-sheet.spec.ts`.
import { randomUUID } from "node:crypto"
import type { Page } from "@playwright/test"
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
  const bolt = await make("Product", { description: "Болт" })
  const nut = await make("Product", { description: "Гайка" })
  const client = await make("Client", {
    description: "ТОВ «Гранд-Буд»",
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
