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
