// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react"
import type { RouterHistory } from "@tanstack/react-router"
import { createElement } from "react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { RegisterHostProps } from "simetra/ui"
import { settle } from "../../data/store/__tests__/core-support"
import { PRICES } from "../../ui/register/__tests__/registers.support"
import { registerRoute } from "../routes"
import { withPrices } from "./frame.support"
import { browserHistory, harness, memoryRouter, route } from "./support"

// Справжній хост; лише видно, що йому дав маршрут.
const given = vi.hoisted(() => ({ props: undefined as unknown }))
vi.mock("simetra/ui", async (original) => {
  const ui = await original<typeof import("simetra/ui")>()
  return {
    ...ui,
    RegisterHost: (props: RegisterHostProps) => {
      given.props = props
      return createElement(ui.RegisterHost, props)
    },
  }
})
const host = () => given.props as RegisterHostProps

const histories: RouterHistory[] = []
beforeEach(() => void vi.spyOn(window, "scrollTo").mockReturnValue())
afterEach(async () => {
  cleanup()
  await settle()
  for (const history of histories.splice(0)) history.destroy()
  vi.restoreAllMocks()
})

/** Дає дійти переходам історії jsdom: кожен — таймер, відкіт — ще один. */
const drain = () =>
  act(async () => {
    for (let n = 0; n < 12; n++) {
      await new Promise<void>((done) => setTimeout(done, 0))
      await settle()
    }
  })

const PAGE = "/prices?at=2026-12-01&sort=price&tab=mine"

/** The application over the browser history as it is now. */
async function pageOver(history: RouterHistory) {
  histories.push(history)
  const made = harness({ registers: [PRICES] })
  withPrices(made)
  let arrive = () => {}
  const slow = new Promise<void>((done) => (arrive = done))
  const prices = made.app.register({
    kind: "InformationRegister",
    name: "Prices",
  })
  const { router, element } = memoryRouter({
    app: made.app,
    data: made.holder,
    history,
    initial: "",
    routes: (root) => [
      route(root, "/start", { component: () => null }),
      route(root, "/slow", { loader: () => slow, component: () => null }),
      route(root, "/prices", registerRoute(prices)),
    ],
  })
  const { container } = render(element)
  await drain()
  return {
    router,
    history,
    container,
    arrive: () => arrive(),
    go: async (to: object) => {
      act(() => void router.navigate(to as never))
      await drain()
    },
    /** Адреса вкладки й номер запису історії. */
    place: () => ({
      href: window.location.pathname + window.location.search,
      index: (window.history.state as { __TSR_index: number }).__TSR_index,
    }),
  }
}

/** Історія /start (0), регістр (1); регістр показано. */
async function onRegister(state: object = {}) {
  const o = await pageOver(browserHistory("/start"))
  await o.go({ to: PAGE, state })
  expect(o.place()).toEqual({ href: PAGE, index: 1 })
  expect(o.container.querySelector('[data-region="register"]')).not.toBeNull()
  return o
}

const search = async (
  change: Parameters<NonNullable<RegisterHostProps["onSearch"]>>[0],
  replace = false
) => {
  let settled: unknown
  await act(async () => {
    settled = await host().onSearch!(change, { replace })
  })
  await drain()
  return settled
}

it("зміна адреси прибирає зняте, а параметр застосунку лишає", async () => {
  const o = await onRegister()
  expect(host().search).toMatchObject({ at: "2026-12-01", sort: "price" })
  const settled = await search((latest) => {
    expect(latest).toEqual({ at: "2026-12-01", sort: "price" })
    return { sort: "-price" }
  })
  expect(settled).toEqual({ sort: "-price" })
  expect(o.router.latestLocation.search).toEqual({
    sort: "-price",
    tab: "mine",
  })
  expect(o.place().index).toBe(2)
  await search(() => ({}), true)
  expect(o.place()).toEqual({ href: "/prices?tab=mine", index: 2 })
})

it("на чужу адресу, куди людина вже йде, регістр не пише", async () => {
  const o = await onRegister()
  await o.go({ to: "/slow" })
  expect(host().search).toMatchObject({ at: "2026-12-01", sort: "price" })
  await search(() => ({ sort: "-price" }))
  expect(o.place()).toEqual({ href: "/slow", index: 2 })
  act(() => o.arrive())
  await drain()
})
