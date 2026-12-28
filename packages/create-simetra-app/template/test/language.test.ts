// Застосунок українською: шаблон комітиться з `defaultLocale: "en"`, тож мову
// тут підмінює сам каталог — той самий шлях, яким її дає `generate`.
import {
  createMemoryHistory,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router"
import { createElement } from "react"
import { renderToString } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"

vi.mock("../generated/client-catalog.json", async (importOriginal) => {
  const actual = await importOriginal<{ default: object }>()
  return { default: { ...actual.default, defaultLocale: "uk" } }
})
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  // Екрани входу тут стоять без роутера: переходів вони не роблять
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
import { Route } from "../src/routes/__root"

describe('an application with defaultLocale "uk"', () => {
  it("names the sections and the objects of the menu", () => {
    const { locale } = app
    const menu = frame.sections.map(({ subsystem, items }) => [
      resolveTitle("section", subsystem.title, subsystem.name, { locale }),
      ...items.flatMap((item) => {
        if (item.type === "object") return [app.title(item.entry)]
        // `app.title` знає лише об'єкти, назву регістра несе його запис
        return item.type === "register"
          ? [
              resolveTitle("register", item.entry.title, item.entry.name, {
                locale,
              }),
            ]
          : []
      }),
    ])
    expect(menu).toEqual([
      [
        "Продажі",
        "Клієнти",
        "Договори",
        "Країни",
        "Оплати",
        "Ціни товарів",
        "Рухи продажів",
        "Розрахунки з клієнтами",
      ],
      [
        "Склад",
        "Товари",
        "Прибуткові накладні",
        "Видаткові накладні",
        "Товари на складі",
      ],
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

  it("says the language in <html lang> and speaks it in the root error", async () => {
    // Справжній корінь, чий `beforeLoad` упав: документ і текст відмови малює він
    const router = createRouter({
      routeTree: Route,
      history: createMemoryHistory({ initialEntries: ["/"] }),
      context: {
        host: {
          establish: () => Promise.reject(new Error("command.unauthenticated")),
        },
      } as never,
    })
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined)
    await router.load()
    const html = renderToString(
      createElement(RouterProvider, { router: router as never })
    )
    error.mockRestore()
    expect(html).toContain('<html lang="uk">')
    expect(html).toContain(uk["outcome.unauthenticated"])
  })
})
