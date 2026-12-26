// Запис «Товарів» у вікні над списком на production-збірці шаблону: один прохід
// людини. Правила режиму, сторож і стан історії доводять тести `ui` і `shell`;
// тут — те, чого jsdom не бачить: розкладка, прокрутка сторінки, F5 з
// гідратацією й справжнє «Назад».
import { randomUUID } from "node:crypto"
import { grantRole, revokeRole } from "../scripts/lib/seed.mts"
import { contextWithCookie } from "./browser"
import { expect, test, type App } from "./fixtures"

const ROLE = "WarehouseKeeper"

// Застосунок один на воркер: право правити товари B має лише на час цього файлу
const change = (app: App, step: typeof grantRole) =>
  step(
    app.runtimeAdmin.runtime,
    app.runtimeAdmin.claims.sub,
    app.users.b.id,
    ROLE
  )
test.beforeAll(({ app }) => change(app, grantRole))
test.afterAll(({ app }) => change(app, revokeRole))

test("a product opens in a window over the list, keeps the input and survives F5 and Back", async ({
  app,
  browser,
}) => {
  const { runtime, claims } = app.runtimeAdmin
  const id = randomUUID()
  // Товар свій: перший за описом, тож його рядок на виду
  await runtime.run(claims, {
    action: "create",
    object: { kind: "Catalog", name: "Product" },
    id,
    values: { description: "A bolt" },
  })

  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  try {
    const page = await context.newPage()
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    page.on("console", (message) => {
      if (/hydrat|recoverable render error/i.test(message.text()))
        errors.push(message.text())
    })
    await page.setViewportSize({ width: 1280, height: 360 })
    await page.goto(`${app.origin}/products`)
    await page.waitForSelector("html[data-hydrated]")

    const row = page.locator(`[data-row-key="${id}"]`)
    const window_ = page.getByRole("dialog", { name: "Products" })
    const question = page.getByRole("alertdialog")
    const description = window_.getByRole("textbox", { name: "description" })
    const scrolled = () => page.evaluate(() => window.scrollY)
    const focusedRow = () =>
      page.evaluate(
        () =>
          document.activeElement
            ?.closest("[data-row-key]")
            ?.getAttribute("data-row-key") ?? null
      )

    // Сторінку прокручено: вікно відкривається й закривається, а вона стоїть
    await expect(row).toBeVisible()
    // Список сам заповнює екран, тож довшою сторінку робить те, що застосунок
    // поставив під ним
    await page.evaluate(() => {
      document.body.style.paddingBottom = "600px"
    })
    // Лише сторінка й лише настільки, щоб рядок лишився на виду: інакше перед
    // натиском її прокрутив би сам Playwright
    await page.evaluate(() => window.scrollTo(0, 80))
    await expect(row).toBeInViewport({ ratio: 1 })
    const before = await scrolled()
    expect(before).toBe(80)
    // Подвійний натиск лишає вікно відкритим
    await row.dblclick()
    await expect(description).toHaveValue("A bolt")
    await expect(page).toHaveURL(`${app.origin}/products`)
    expect(await scrolled()).toBe(before)
    await window_.getByRole("button", { name: "Close" }).click()
    await expect(window_).toHaveCount(0)
    expect(await scrolled()).toBe(before)
    await expect.poll(focusedRow).toBe(id)

    await page.setViewportSize({ width: 1280, height: 800 })
    await row.click()
    await expect(window_).toBeVisible()
    await description.fill("Changed bolt")
    await page.keyboard.press("Escape")
    await question.getByRole("button", { name: "Stay" }).click()
    await expect(question).toHaveCount(0)
    await expect(description).toHaveValue("Changed bolt")

    // Звузили екран: те саме вікно на весь екран, питання — нижнім аркушем
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(description).toHaveValue("Changed bolt")
    await expect
      .poll(() => window_.boundingBox())
      .toEqual({ x: 0, y: 0, width: 390, height: 844 })
    await page.keyboard.press("Escape")
    await expect
      .poll(async () => {
        const box = await question.boundingBox()
        return box && [box.x, box.width, box.y + box.height]
      })
      .toEqual([0, 390, 844])
    await question.getByRole("button", { name: "Stay" }).click()
    await expect(description).toHaveValue("Changed bolt")

    // F5 із незбереженим питає браузер; після нього вікно на місці, із записом
    // із бази, і гідратація без розбіжностей
    const asked: string[] = []
    page.once("dialog", (dialog) => {
      asked.push(dialog.type())
      void dialog.accept()
    })
    await page.reload()
    await page.waitForSelector("html[data-hydrated]")
    await expect(description).toHaveValue("A bolt")
    expect(asked).toEqual(["beforeunload"])
    expect(errors).toEqual([])

    await page.setViewportSize({ width: 1280, height: 800 })
    await page.goBack()
    await expect(window_).toHaveCount(0)
    await expect(page).toHaveURL(`${app.origin}/products`)
    await expect(row).toBeVisible()
    await expect.poll(focusedRow).toBe(id)

    // На вузькому екрані той самий рядок відкриває сторінку, а не вікно
    await page.setViewportSize({ width: 390, height: 844 })
    await row.click()
    await expect(page).toHaveURL(`${app.origin}/products/${id}`)
    await expect(
      page.getByRole("textbox", { name: "description" })
    ).toHaveValue("A bolt")
    await expect(page.getByRole("dialog")).toHaveCount(0)
    expect(errors).toEqual([])
  } finally {
    await context.close()
  }
})
