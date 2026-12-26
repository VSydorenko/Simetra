// Переноси рядка в однорядкових реквізитах на production-збірці шаблону.
// Правила доводять тести `ui`; тут — те, чого jsdom не бачить: справжнє поле,
// клавіші, висота рядка таблиці й текст у базі.
import { contextWithCookie } from "./browser"
import { expect, test } from "./fixtures"

const NAME = "Breaks client"

test("an edit keeps the line breaks of a field and of a cell; a cell grows from the first focus on and takes no press from the button below", async ({
  app,
  browser,
}) => {
  const context = await contextWithCookie(browser, app, app.users.b.cookie)
  const like = `${NAME}%`
  try {
    const page = await context.newPage()
    const save = page.getByRole("button", { name: "Save", exact: true })
    const description = page.locator('[data-field="description"]')
    const person = page.getByRole("textbox", { name: /name 1$/i })
    await page.goto(`${app.origin}/clients/new`)
    await page.waitForSelector("html[data-hydrated]")
    await description.fill(NAME)
    await page.getByRole("tab", { name: "Contacts" }).click()
    await page.getByRole("button", { name: "Add a line" }).click()
    await person.fill("Ann")
    await save.click()
    await expect(page).toHaveURL(/\/clients\/[0-9a-f-]{36}$/)
    const id = page.url().split("/").at(-1)!
    // Так пише імпорт із Windows
    await app.query("UPDATE app.client SET description = $2 WHERE id = $1", [
      id,
      `${NAME}\r\ntwo\r\nthree`,
    ])
    await app.query(
      "UPDATE app.client_contacts SET name = $2 WHERE parent_id = $1",
      [id, "Ann\r\nLee\r\nJr"]
    )

    await page.reload()
    await page.waitForSelector("html[data-hydrated]")
    // Картка пам'ятає вкладку «Контакти», на якій її збережено
    await page.getByRole("tab", { name: "Main" }).click()
    await expect(description).toHaveValue(`${NAME}\ntwo\nthree`)
    await description.press("ControlOrMeta+End")
    await page.keyboard.type("!")
    await page.getByRole("tab", { name: "Contacts" }).click()
    const height = async () => (await person.boundingBox())!.height
    const row = (await page
      .getByRole("textbox", { name: /phone 1$/i })
      .boundingBox())!.height
    expect(await height()).toBe(row)
    await person.press("ControlOrMeta+End")
    expect(await height()).toBeGreaterThan(row)
    await page.keyboard.press("Enter")
    await page.keyboard.type("x")
    await expect(
      page.locator('[data-section="contacts"] [data-line-key]')
    ).toHaveCount(1)
    // Клітинка, що згорнулася б, забрала б натиск у кнопки під таблицею
    await page.getByRole("button", { name: "Add a line" }).click()
    await expect(
      page.locator('[data-section="contacts"] [data-line-key]')
    ).toHaveCount(2)
    await save.click()
    const saved = async () => [
      ...(await app.query("SELECT description FROM app.client WHERE id = $1", [
        id,
      ])),
      ...(await app.query(
        "SELECT name FROM app.client_contacts WHERE parent_id = $1 ORDER BY line_number LIMIT 1",
        [id]
      )),
    ]
    await expect
      .poll(saved)
      .toEqual([
        { description: `${NAME}\r\ntwo\r\nthree!` },
        { name: "Ann\r\nLee\r\nJr\r\nx" },
      ])
  } finally {
    await context.close()
    // Інші сценарії бачать рівно `B_ROWS` клієнтів B
    await app.query("DELETE FROM app.client WHERE description LIKE $1", [like])
  }
})
