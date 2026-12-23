// Вхід кодом з листа на e2e-збірці шаблону (`build:e2e`, спека тестового входу
// §2): `#mail` веде на файловий транспорт, і лист із кодом читає процес тесту
// скринькою входу `@simetrajs/designer/testing`.
import { createTestMailbox } from "@simetrajs/designer/testing"
import { test, expect, withEmailCodeServer } from "./fixtures"

test("signs in with the code from the mail the e2e build wrote", async ({
  app,
  browser,
}) => {
  await withEmailCodeServer(app, async ({ origin, mailFile }) => {
    const mailbox = createTestMailbox({ file: mailFile })
    await mailbox.clear()
    const context = await browser.newContext()
    try {
      const page = await context.newPage()
      await page.goto(`${origin}/login`)
      await page.waitForSelector("html[data-hydrated]")
      const form = page.locator('form[data-method="email-code"]')
      await form.locator('input[name="email"]').fill(app.users.a.email)
      await form.getByRole("button", { name: "Send code" }).click()

      // Лист іде після відповіді (фонова задача Better Auth): опитування, а не
      // одне читання. Пошук — іншим регістром адреси, ніж її надіслано
      const address = app.users.a.email.toUpperCase()
      await expect
        .poll(() => mailbox.lastMailTo(address), { timeout: 15_000 })
        .toBeDefined()
      const mail = await mailbox.lastMailTo(address)
      expect(mail?.to).toBe(app.users.a.email)
      const code = /\b(\d{6})\b/.exec(mail?.text ?? "")?.[1]
      expect(code).toBeDefined()

      await form.locator('input[name="code"]').fill(code!)
      await form.getByRole("button", { name: "Sign in with code" }).click()
      await expect(page).toHaveURL(/\/clients$/)

      // Сесія — справжня сесія користувача A, а не гостя
      const session = await context.request.get(
        `${origin}/api/auth/get-session`
      )
      expect(session.status()).toBe(200)
      expect(
        ((await session.json()) as { user: { email: string } }).user.email
      ).toBe(app.users.a.email)
    } finally {
      await context.close()
    }
  })
})

// Відповіді входу кодом підмінено: слот коду пускає одну адресу раз на час, а тут
// їх кілька поспіль. Справжній вхід перевіряє тест вище
test("the code step opens empty with the focus in it, a refused address stays", async ({
  app,
  browser,
}) => {
  await withEmailCodeServer(app, async ({ origin }) => {
    for (const way of ["press", "Enter"] as const) {
      const context = await browser.newContext()
      try {
        const page = await context.newPage()
        let refuse = true
        await page.route("**/api/auth/email-otp/send-verification-otp", (r) =>
          r.fulfill(
            refuse
              ? { status: 429, json: {} }
              : { status: 200, json: { success: true } }
          )
        )
        const checked: unknown[] = []
        await page.route("**/api/auth/sign-in/email-otp", (r) => {
          checked.push(r.request().postDataJSON())
          return r.fulfill({ status: 401, json: {} })
        })
        await page.goto(`${origin}/login`)
        await page.waitForSelector("html[data-hydrated]")
        const form = page.locator('form[data-method="email-code"]')
        const email = form.locator('input[name="email"]')
        const code = form.locator('input[name="code"]')
        const send = () =>
          way === "Enter"
            ? email.press("Enter")
            : form.getByRole("button", { name: "Send code" }).click()

        await email.fill("typed@e2e.test")
        await send()
        await expect(page.locator("[data-simetra-error]")).toHaveAttribute(
          "data-simetra-error",
          "command.rate-limited"
        )
        await expect(email).toHaveValue("typed@e2e.test")

        refuse = false
        await send()
        await expect(code).toBeFocused()
        await expect(code).toHaveValue("")

        await code.fill("123456")
        await form.getByRole("button", { name: "Sign in with code" }).click()
        await expect
          .poll(() => checked)
          .toEqual([{ email: "typed@e2e.test", otp: "123456" }])
      } finally {
        await context.close()
      }
    }
  })
})
