// Вікна поля посилання на production-збірці шаблону: один прохід людини в
// накладній на широкому екрані й на телефоні. Правила режиму вибору, умови,
// рівні й чергу сторожів доводять тести `ui` і `shell`; тут — те, чого jsdom не
// бачить: розкладка аркуша, справжній подвійний натиск, фокус і «Назад».
import { randomUUID } from "node:crypto"
import type { Browser, Locator, Page } from "@playwright/test"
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

/** `Tab`, доки фокус не стане на `target`. */
async function tabTo(page: Page, target: Locator): Promise<void> {
  for (let i = 0; i < 40; i++) {
    if (await target.evaluate((node) => node === document.activeElement)) return
    await page.keyboard.press("Tab")
  }
  await expect(target).toBeFocused()
}

async function pass(
  app: App,
  browser: Browser,
  size: { width: number; height: number }
): Promise<void> {
  const narrow = size.width < 620
  // Товар свій: мітка в середині назви відрізає чужі й обидва проходи
  const tag = randomUUID().slice(0, 8)
  const picked = randomUUID()
  const pickedName = `Bolt M10 ${tag}`
  // Рядків стільки, щоб один лежав там, де стояв пункт «Pick from the list»:
  // туди й припадає другий натиск подвійного
  const others = Array.from(
    { length: 11 },
    (_, i) => `Nut M10 ${tag} ${i + 10}`
  )
  for (const [id, description] of [
    [picked, pickedName],
    ...others.map((name) => [randomUUID(), name] as const),
  ] as const)
    await app.runtimeAdmin.runtime.run(app.runtimeAdmin.claims, {
      action: "create",
      object: { kind: "Catalog", name: "Product" },
      id,
      values: { description },
    })

  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  try {
    const page = await context.newPage()
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text())
    })
    await page.setViewportSize(size)
    // Картка відкривається переходом у застосунку: інакше «Назад» перезавантажив
    // би сторінку, і замість двох питань спитав би браузер
    await page.goto(`${app.origin}/goods-issues`)
    await page.waitForSelector("html[data-hydrated]")
    await page.locator('[data-action="create"]').click()
    await expect(page).toHaveURL(`${app.origin}/goods-issues/new`)

    // Поля документа — за розміткою: під модальним вікном ролей у них немає
    const comment = page.locator('input[data-field="comment"]')
    const products = page.locator(
      '[data-section="lines"] input[data-field="product"]'
    )
    const addLine = page.locator('[data-do="addLine"]')
    const windows = page.getByRole("dialog", { name: "Products" })
    const option = (name: string) =>
      page.getByRole("option", { name, exact: true })
    await comment.fill("Kept note")

    // Вибір мишею за серединою назви: перелік і вікно знаходять те саме
    await addLine.click()
    const first = products.nth(0)
    await first.fill(`M10 ${tag}`)
    await expect(page.getByRole("option")).toHaveText([
      pickedName,
      ...others,
      "Pick from the list",
      `Create «M10 ${tag}»`,
    ])
    await option("Pick from the list").scrollIntoViewIfNeeded()
    // Подвійний натиск відкриває вікно й нічого в ньому не вибирає
    const at = await option("Pick from the list").boundingBox()
    const [x, y] = [at!.x + at!.width / 2, at!.y + at!.height / 2]
    await page.mouse.click(x, y)
    await expect(windows.getByRole("textbox", { name: "Search" })).toHaveValue(
      `M10 ${tag}`
    )
    const row = windows.locator(`[data-row-key="${picked}"]`)
    await expect(row).toBeVisible()
    // Другий натиск подвійного: той самий пункт миші, під ним уже рядок
    await expect
      .poll(() =>
        page.evaluate(
          ([left, top]) =>
            document.elementFromPoint(left!, top!)?.closest("[data-row-key]") !=
            null,
          [x, y]
        )
      )
      .toBe(true)
    await page.mouse.down({ clickCount: 2 })
    await page.mouse.up({ clickCount: 2 })
    await expect(windows).toHaveCount(1)
    await expect(first).toHaveValue(`M10 ${tag}`)
    const box = () =>
      windows.boundingBox().then((b) => b && { ...b, bottom: b.y + b.height })
    if (narrow) {
      // Нижній аркуш: на всю ширину, до низу, а над ним видно край документа
      await expect
        .poll(async () => {
          const b = await box()
          return b && [b.x, b.width, b.bottom, b.y > 0, b.y < size.height / 4]
        })
        .toEqual([0, size.width, size.height, true, true])
    }
    await row.click()
    await expect(windows).toHaveCount(0)
    await expect(first).toHaveValue(pickedName)
    await expect(first).toBeFocused()
    await expect(comment).toHaveValue("Kept note")

    // Новий товар із рядка — лише клавіатурою
    await tabTo(page, addLine)
    await page.keyboard.press("Enter")
    const second = products.nth(1)
    await expect(second).toBeFocused()
    await page.keyboard.type(`M12 ${tag}`)
    await expect(option(`Create «M12 ${tag}»`)).toBeVisible()
    await page.keyboard.press("ArrowDown")
    await page.keyboard.press("ArrowDown")
    await page.keyboard.press("Enter")
    const description = windows.getByRole("textbox", { name: "description" })
    await expect(description).toHaveValue(`M12 ${tag}`)
    if (narrow) {
      await expect
        .poll(() => windows.boundingBox())
        .toEqual({ x: 0, y: 0, width: size.width, height: size.height })
    }
    await tabTo(page, description)
    await page.keyboard.press("End")
    await page.keyboard.type(" washer")
    const created = `M12 ${tag} washer`
    await expect(description).toHaveValue(created)

    // «Назад» із незбереженим у двох місцях: питає вікно, тоді документ
    const question = page.getByRole("alertdialog")
    const stay = question.getByRole("button", { name: "Stay" })
    await page.goBack()
    await expect(stay).toBeFocused()
    await question.evaluate((node) => node.setAttribute("data-first", ""))
    await page.keyboard.press("Tab")
    await expect(question.getByRole("button", { name: "Leave" })).toBeFocused()
    await page.keyboard.press("Enter")
    await expect(page.locator("[data-first]")).toHaveCount(0)
    await expect(stay).toBeFocused()
    await page.keyboard.press("Enter")
    await expect(question).toHaveCount(0)
    await expect(page).toHaveURL(`${app.origin}/goods-issues/new`)
    await expect(description).toHaveValue(created)
    await expect(comment).toHaveValue("Kept note")
    await expect(first).toHaveValue(pickedName)

    await tabTo(
      page,
      windows.getByRole("button", { name: "Save", exact: true })
    )
    await page.keyboard.press("Enter")
    await expect(windows).toHaveCount(0)
    await expect(second).toHaveValue(created)
    await expect(second).toBeFocused()
    await expect(first).toHaveValue(pickedName)
    await expect(comment).toHaveValue("Kept note")
    await expect(page).toHaveURL(`${app.origin}/goods-issues/new`)
    expect(
      await app.query(
        "SELECT description FROM app.product WHERE description = $1",
        [created]
      )
    ).toHaveLength(1)
    expect(errors).toEqual([])
  } finally {
    await context.close()
    // Застосунок один на всі сценарії: товари цього прогону впізнає мітка
    await app.query("DELETE FROM app.product WHERE description LIKE $1", [
      `%${tag}%`,
    ])
  }
}

test("a goods issue line picks a product in a window and creates one by keyboard", async ({
  app,
  browser,
}) => {
  await pass(app, browser, { width: 1280, height: 800 })
})

test("the same on a phone: the list is a bottom sheet, the new product takes the screen", async ({
  app,
  browser,
}) => {
  await pass(app, browser, { width: 390, height: 844 })
})
