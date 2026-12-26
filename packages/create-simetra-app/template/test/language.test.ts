// Застосунок українською: шаблон комітиться з `defaultLocale: "en"`, тож мову
// тут підмінює сам каталог — той самий шлях, яким її дає `generate`.
import { createElement, type ComponentType, type ReactNode } from "react"
import { renderToString } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"

vi.mock("../generated/client-catalog.json", async (importOriginal) => {
  const actual = await importOriginal<{ default: object }>()
  return { default: { ...actual.default, defaultLocale: "uk" } }
})
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useRouter: () => ({}),
  HeadContent: () => null,
  Scripts: () => null,
}))

import { resolveTitle, uk } from "simetra/ui/model"
import { AcceptInvitationView } from "../src/accept-invitation-view"
import { app } from "../src/app"
import { frame } from "../src/frame"
import type { HostScope } from "../src/host-scope"
import { LoginView } from "../src/login-view"
import { RootError } from "../src/root-view"
import { Route } from "../src/routes/__root"

describe('an application with defaultLocale "uk"', () => {
  it("names the sections and the objects of the menu", () => {
    const { locale } = app
    const menu = frame.sections.map(({ subsystem, items }) => [
      resolveTitle("section", subsystem.title, subsystem.name, { locale }),
      ...items.flatMap((item) =>
        item.type === "object" ? [app.title(item.entry)] : []
      ),
    ])
    expect(menu).toEqual([
      ["Продажі", "Клієнти", "Договори", "Країни"],
      ["Склад", "Товари", "Прибуткові накладні", "Видаткові накладні"],
    ])
  })

  it("shows sign-in and the invitation in Ukrainian", () => {
    const methods = { password: true, emailCode: true, providers: [] }
    const login = renderToString(
      createElement(LoginView, { scope: {} as HostScope, methods })
    )
    expect(login).toContain("Пароль")
    expect(login).toContain("Увійти")
    expect(login).toContain("Надіслати код")
    expect(renderToString(createElement(AcceptInvitationView))).toContain(
      "Прийняти запрошення"
    )
  })

  it("says the language in <html lang> and speaks it in the root error", () => {
    const { shellComponent } = Route.options as unknown as {
      shellComponent: ComponentType<{
        children: ReactNode
      }>
    }
    const html = renderToString(
      createElement(
        shellComponent,
        null,
        createElement(RootError, {
          error: new Error("command.unauthenticated"),
          reset: () => undefined,
        })
      )
    )
    expect(html).toContain('<html lang="uk">')
    expect(html).toContain(uk["outcome.unauthenticated"])
  })
})
