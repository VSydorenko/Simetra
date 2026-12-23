// Форми входу до гідратації (#492): натиск, якого React ще не перехопив,
// браузер надсилає рідним способом. Введене не має стати частиною адреси: вона
// лишається в історії, журналах проксі й заголовку `Referer`. Контекст без
// JavaScript дає саме цей стан без гонки з гідратацією.
import type { Page, Request } from "@playwright/test"
import { PAYLOAD_MAX_BYTES } from "simetra/model"
import { test, expect, withEmailCodeServer } from "./fixtures"
import { send } from "./http"

// Вигадані значення: червоний прогін друкує їх разом з адресою. Пароль — лише
// літери й цифри, тож жодне кодування адреси його не ховає
const PASSWORD = "MadeUpPassword492"
const EMAIL = "native-submit@e2e.test"

/** Адреса несе `@` як `%40`: порівнюється розкодована. */
const readable = (url: string) => decodeURIComponent(url)

/** Натискає кнопку форми й чекає сторінку, яку сервер віддав на рідне надсилання. */
async function submitNatively(
  page: Page,
  method: "password" | "email-code",
  button: string
) {
  const navigations: Request[] = []
  page.on("request", (request) => {
    if (request.isNavigationRequest()) navigations.push(request)
  })
  await Promise.all([
    page.waitForEvent("domcontentloaded", { timeout: 15_000 }),
    page
      .locator(`form[data-method="${method}"]`)
      .getByRole("button", { name: button })
      .click(),
  ])
  // Канонічне перенаправлення роутера можливе: перший запит — сама форма,
  // останній — сторінка, яку бачить людина
  const sent = navigations[0]!
  const shown = await navigations.at(-1)!.response()
  return {
    sent: readable(sent.url() + (sent.postData() ?? "")),
    status: shown?.status(),
  }
}

test("a sign-in form sent before hydration keeps what was typed out of every address", async ({
  app,
  browser,
}) => {
  await withEmailCodeServer(app, async ({ origin }) => {
    const context = await browser.newContext({ javaScriptEnabled: false })
    try {
      const requested: string[] = []
      context.on("request", (request) =>
        requested.push(readable(request.url()))
      )
      const page = await context.newPage()
      const form = (method: string) =>
        page.locator(`form[data-method="${method}"]`)

      await page.goto(`${origin}/login`)
      await form("password").locator('input[name="email"]').fill(EMAIL)
      await form("password").locator('input[name="password"]').fill(PASSWORD)
      const password = await submitNatively(page, "password", "Sign in")
      // Контроль: форма справді надіслалась із заповненим, а людина знову
      // бачить сторінку входу
      expect(password.sent).toContain(PASSWORD)
      expect(password.sent).toContain(EMAIL)
      expect(password.status).toBe(200)
      await expect(form("password")).toBeVisible()
      // `soft`: один червоний прогін показує обидві форми, а не лише першу
      for (const typed of [PASSWORD, EMAIL])
        expect
          .soft(
            readable(page.url()),
            "the page address after the password form"
          )
          .not.toContain(typed)

      await page.goto(`${origin}/login`)
      // Крок коду без JavaScript недосяжний: поле з'являється в цій самій формі
      // лише після відповіді на адресу
      await expect(page.locator('input[name="code"]')).toHaveCount(0)
      await form("email-code").locator('input[name="email"]').fill(EMAIL)
      const code = await submitNatively(page, "email-code", "Send code")
      expect(code.sent).toContain(EMAIL)
      expect(code.status).toBe(200)
      await expect(form("email-code")).toBeVisible()
      expect
        .soft(readable(page.url()), "the page address after the code form")
        .not.toContain(EMAIL)

      for (const typed of [PASSWORD, EMAIL])
        expect(
          requested.filter((url) => url.includes(typed)),
          "requested addresses that carry a typed value"
        ).toEqual([])
    } finally {
      await context.close()
    }
  })
})

// Повний режим журналу: він пише й причину для оператора, тож бачить найбільше
test("a posted sign-in form reaches neither the journal, the server output nor the answer", async ({
  app,
}) => {
  await withEmailCodeServer(
    app,
    async ({ origin, port, output }) => {
      const post = (extra: Record<string, string> = {}) =>
        send(
          { port },
          {
            method: "POST",
            path: "/login",
            headers: {
              "content-type": "application/x-www-form-urlencoded",
              accept: "text/html",
              origin,
            },
            body: new URLSearchParams({
              email: EMAIL,
              password: PASSWORD,
              ...extra,
            }).toString(),
          }
        )
      const shown = await post()
      expect(shown.status).toBe(200)
      expect(shown.text).toContain('data-region="login"')
      const refused = await post({ pad: "x".repeat(PAYLOAD_MAX_BYTES) })
      expect(refused.status).toBe(413)

      // Контроль: журнал пише події саме цієї адреси, і тест їх читає. Відмова
      // йде останньою, тож усе, що сервер написав про перший запит, уже тут
      const { requestId } = JSON.parse(refused.text) as { requestId: string }
      await expect
        .poll(
          () =>
            output()
              .split("\n")
              .filter((line) => line.includes(requestId))
              .join("\n"),
          { timeout: 15_000 }
        )
        .toContain('"host.data-refusal"')
      for (const text of [output(), shown.text, refused.text])
        // Тіло форми несе `@` як `%40`: шукаємо обидва написи
        for (const typed of [PASSWORD, EMAIL, encodeURIComponent(EMAIL)])
          expect(text).not.toContain(typed)
    },
    { SIMETRA_JOURNAL_FULL: "1", SIMETRA_JOURNAL_LEVEL: "debug" }
  )
})
