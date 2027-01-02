// Тон значення переліку на production-збірці шаблону. Розмітку крапки доводять
// тести `ui`; тут — те, чого jsdom не бачить: каскад стилів (дані з тоном не
// малюються смугою відмови), вузький рядок і намальована крапка.
import type { Locator } from "@playwright/test"
import { contextWithCookie } from "./browser"
import { expect, test } from "./fixtures"

const PHONE = { width: 390, height: 844 }
const NAME = "Tone client"

const style = (
  node: Locator,
  property: "box-shadow" | "width",
  pseudo?: string
) =>
  node.evaluate(
    (element, [name, part]) =>
      getComputedStyle(element, part).getPropertyValue(name!),
    [property, pseudo] as const
  )

test("a toned state shows as a dot by the word and never as a failure", async ({
  app,
  browser,
}) => {
  const context = await contextWithCookie(browser, app, app.users.a.cookie)
  try {
    const page = await context.newPage()
    await page.goto(`${app.origin}/clients`)
    await page.waitForSelector("html[data-hydrated]")
    // Засів кладе стани по черзі: «Client 0» активний, «Client 1» потенційний
    const rowOf = (name: string) =>
      page.locator("[data-row-key]").filter({
        has: page.getByText(name, { exact: true }),
      })
    const dot = (name: string, tone: string) =>
      rowOf(name)
        .locator(`.simetra-mark[data-tone="${tone}"]`)
        .filter({ visible: true })
    await expect(dot("Client 0", "success")).toHaveText("Active")
    await expect(dot("Client 1", "warning")).toHaveText("Lead")
    // `warning` у даних — не «зміну не збережено»: смуги відмови не видно. Тінь
    // рядок має завжди, а смугою її робить лише колір
    const unseen = "rgba(0, 0, 0, 0) 3px 0px 0px 0px inset"
    expect(await style(rowOf("Client 1"), "box-shadow")).toBe(unseen)
    expect(await style(rowOf("Client 0"), "box-shadow")).toBe(unseen)

    await page.setViewportSize(PHONE)
    const state = dot("Client 1", "warning")
    await expect(state).toHaveText("Lead")
    // Праворуч від назви й по висоті рядка, а не другою лінією під нею
    const name = (await rowOf("Client 1")
      .getByText("Client 1", { exact: true })
      .boundingBox())!
    const box = (await state.boundingBox())!
    const row = (await rowOf("Client 1").boundingBox())!
    expect(box.x).toBeGreaterThan(name.x + name.width)
    expect(box.y).toBeLessThan(name.y + name.height)
    expect(row.x + row.width - (box.x + box.width)).toBeLessThan(32)
    expect(parseFloat(await style(state, "width", "::before"))).toBeGreaterThan(
      0
    )

    const card = page.locator("[data-region=card]")
    const status = card.getByRole("combobox", { name: "Status" })
    const save = page.getByRole("button", { name: "Save", exact: true })
    for (const viewport of [{ width: 1280, height: 844 }, PHONE]) {
      await page.setViewportSize(viewport)
      await page.goto(`${app.origin}/clients/new`)
      await page.waitForSelector("html[data-hydrated]")
      await expect(status).toHaveText("Active")
      await expect(
        status.locator('.simetra-mark[data-tone="success"]')
      ).toBeVisible()
    }

    await page.setViewportSize({ width: 1280, height: 844 })
    await page.locator('[data-field="description"]').fill(NAME)
    await save.click()
    await expect(page).toHaveURL(/\/clients\/[0-9a-f-]{36}$/)
    const stored = async () =>
      (
        await app.query<{ status: string }>(
          "SELECT status FROM app.client WHERE description = $1",
          [NAME]
        )
      )[0]?.status
    await expect.poll(stored).toBe("active")

    await status.click()
    await page.getByRole("option", { name: "Archived", exact: true }).click()
    await expect(
      status.locator('.simetra-mark[data-tone="neutral"]')
    ).toHaveText("Archived")
    await save.click()
    await expect.poll(stored).toBe("archived")
  } finally {
    await context.close()
    // Інші сценарії бачать рівно засіяних клієнтів
    await app.query("DELETE FROM app.client WHERE description = $1", [NAME])
  }
})
