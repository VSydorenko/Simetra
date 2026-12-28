// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react"
import {
  createBrowserHistory,
  type RouterHistory,
} from "@tanstack/react-router"
import { createElement } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { CatalogEntryAttribute } from "simetra/model"
import type { RegisterHostProps, RegisterRecord } from "simetra/ui"
import { S, key, settle } from "../../data/store/__tests__/core-support"
import {
  catalogEntryAttribute,
  catalogEntryRegister,
} from "../../model/runtime/__tests__/entries"
import { PRICES } from "../../ui/register/__tests__/registers.support"
import { pageLoadOf, registerRecordOver } from "../navigation"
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
beforeEach(() => {
  // jsdom сторінки не прокручує: місце тримає підміна.
  vi.stubGlobal("scrollX", 0)
  vi.stubGlobal("scrollY", 0)
  vi.spyOn(window, "scrollTo").mockImplementation(((to: ScrollToOptions) => {
    vi.stubGlobal("scrollX", to.left)
    vi.stubGlobal("scrollY", to.top)
  }) as typeof window.scrollTo)
})
afterEach(async () => {
  cleanup()
  await settle()
  for (const history of histories.splice(0)) history.destroy()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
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
  // Без очікування: зупинений перехід чекав би вічно, а не червонів.
  let settled: unknown
  act(() => {
    void Promise.resolve(host().onSearch!(change, { replace })).then(
      (now) => (settled = now)
    )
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

const PRICE: RegisterRecord = {
  key: { period: "2026-12-01T00:00:00Z", goods: key(1) },
}
const OTHER: RegisterRecord = {
  key: { period: "2026-12-02T00:00:00Z", goods: key(1) },
}
const NEW: RegisterRecord = { initial: { goods: key(2) } }
const OPENED = { href: PAGE, index: 2 }
const CLOSED = { href: PAGE, index: 1 }

const record = () => host().record!
const open = async (one: RegisterRecord) => {
  act(() => record().onOpen(one))
  await drain()
}
const close = async () => {
  act(() => record().onClose())
  await drain()
}
const step = async (by: "back" | "forward") => {
  act(() => window.history[by]())
  await drain()
}
async function onRecord(one: RegisterRecord = PRICE) {
  const o = await onRegister()
  await open(one)
  expect(record().opened).toEqual(one)
  expect(o.place()).toEqual(OPENED)
  return o
}

describe("запис, відкритий над регістром", () => {
  it.each([
    ["збережений", PRICE],
    ["новий", NEW],
  ])(
    "%s: адреса та сама, «Назад» його закриває, наступне виходить",
    async (_, one) => {
      const o = await onRecord(one)
      await step("back")
      expect(record().opened).toBeUndefined()
      expect(o.place()).toEqual(CLOSED)
      await step("back")
      expect(o.place()).toEqual({ href: "/start", index: 0 })
    }
  )

  it("закриття — крок назад, а подвійне — теж один", async () => {
    const o = await onRecord()
    const steps = vi.spyOn(o.history, "go")
    act(() => {
      record().onClose()
      record().onClose()
    })
    await drain()
    expect(steps).toHaveBeenCalledOnce()
    expect(record().opened).toBeUndefined()
    expect(o.place()).toEqual(CLOSED)
    // Закривати вже нічого: ще один крок вивів би з регістра.
    await close()
    expect(steps).toHaveBeenCalledOnce()
  })

  it("«Вперед» відкриває знову, і закрити його можна знову", async () => {
    const o = await onRecord()
    await close()
    await step("forward")
    expect(record().opened).toEqual(PRICE)
    await close()
    expect(record().opened).toBeUndefined()
    expect(o.place()).toEqual(CLOSED)
  })

  it("подвійне натискання — один крок історії, інший запис стає на місце відкритого", async () => {
    const o = await onRegister()
    act(() => {
      record().onOpen(PRICE)
      record().onOpen(PRICE)
    })
    await drain()
    expect(o.place()).toEqual(OPENED)
    await open(OTHER)
    expect(record().opened).toEqual(OTHER)
    expect(o.place()).toEqual(OPENED)
    await step("back")
    expect(record().opened).toBeUndefined()
    expect(o.place()).toEqual(CLOSED)
  })

  it("сторінка стоїть на місці, коли запис відкривають і закривають", async () => {
    await onRegister()
    window.scrollTo({ left: 7, top: 120 })
    await open(PRICE)
    expect([window.scrollX, window.scrollY]).toEqual([7, 120])
    await close()
    expect([window.scrollX, window.scrollY]).toEqual([7, 120])
  })

  it("F5 закриває форму, і стара з історії вже не відкривається", async () => {
    const before = await onRecord()
    cleanup()
    before.history.destroy()
    expect(window.history.state).toHaveProperty("simetraRecord")
    const o = await pageOver(createBrowserHistory())
    expect(o.place()).toEqual(OPENED)
    expect(record().opened).toBeUndefined()
    await step("back")
    await step("forward")
    expect(o.place()).toEqual(OPENED)
    expect(record().opened).toBeUndefined()
    // Нова сторінка відкриває сама.
    await open(PRICE)
    expect(record().opened).toEqual(PRICE)
    await step("back")
    expect(record().opened).toBeUndefined()
    expect(o.place()).toEqual(OPENED)
  })

  it("зміна адреси поруч лишає форму й не питає; закриття лишає нову адресу", async () => {
    const o = await onRecord()
    const asked = vi.fn(() => true)
    const stop = o.history.block({ blockerFn: asked })
    await search(() => ({ sort: "-price" }))
    expect(record().opened).toEqual(PRICE)
    expect(o.place()).toEqual({
      href: "/prices?sort=-price&tab=mine",
      index: 2,
    })
    await close()
    expect(record().opened).toBeUndefined()
    expect(o.place()).toEqual({
      href: "/prices?sort=-price&tab=mine",
      index: 2,
    })
    expect(asked).not.toHaveBeenCalled()
    stop()
  })

  it("інший запис питає сторожа: незбережене в першому лишається", async () => {
    const o = await onRecord()
    const stop = o.history.block({ blockerFn: () => true })
    await open(OTHER)
    expect(record().opened).toEqual(PRICE)
    stop()
  })

  it("той самий запис удруге незбереженого не питає, а хибний відкритого не закриває", async () => {
    const o = await onRecord()
    const asked = vi.fn(() => false)
    const stop = o.history.block({ blockerFn: asked })
    await open(PRICE)
    await open({ key: { goods: key(1) } })
    expect(asked).not.toHaveBeenCalled()
    expect(record().opened).toEqual(PRICE)
    stop()
  })

  it("людина вже йде далі: ні закриття, ні відкриття її не спиняє", async () => {
    const o = await onRecord()
    await o.go({ to: "/slow" })
    // Доки сторінка вантажиться, форма ще на екрані.
    expect(record().opened).toEqual(PRICE)
    await close()
    await open(OTHER)
    expect(o.place()).toEqual({ href: "/slow", index: 3 })
    act(() => o.arrive())
    await drain()
    expect(o.place()).toEqual({ href: "/slow", index: 3 })
  })
})

describe("стан історії — чужий вхід", () => {
  const column = (n: number, over: Partial<CatalogEntryAttribute>) =>
    catalogEntryAttribute({
      id: `00000000-0000-4000-8000-00000000050${n}`,
      ...over,
    })
  /** Скоуп, вимір на кілька об'єктів, період; колонки звуться не як реквізити. */
  const register = catalogEntryRegister({
    ...{ kind: "InformationRegister", name: "Rates", movements: undefined },
    records: {
      columns: [
        column(1, { name: "org", column: "org_id", service: true }),
        column(2, {
          ...{ name: "party", column: "party_id" },
          pair: { typeColumn: "party_type", targets: [] },
        }),
        column(3, { name: "period", column: "period_at" }),
        column(4, { name: "rate", column: "rate" }),
      ],
      key: ["org_id", "party_type", "party_id", "period_at"],
    },
  })
  const party = { type: "Catalog.Task", id: key(1) }
  const full = { org: S, party, period: "2026-12-01T00:00:00Z" }
  const over = (own: object) => ({
    simetraRecord: {
      ...{
        object: "InformationRegister.Rates",
        page: "p",
        record: { key: full },
      },
      ...own,
    },
  })
  const judged = (state: object) => {
    const text = registerRecordOver(state, register, "p")
    return text === undefined ? undefined : (JSON.parse(text) as unknown)
  }

  it.each<[string, object]>([
    ["увесь ключ", { key: full }],
    ["ключ без скоупу", { key: { party, period: full.period } }],
    ["порожній вимір", { key: { ...full, party: null } }],
    ["новий із частиною вимірів", { initial: { party } }],
    ["новий без вимірів", { initial: {} }],
  ])("%s — відкрито", (_, one) => {
    expect(judged(over({ record: one }))).toEqual(one)
  })

  it("порядок полів запису не міняє", () => {
    const { period } = full
    const turned = { period, party: { id: party.id, type: party.type }, org: S }
    expect(
      registerRecordOver(over({ record: { key: turned } }), register, "p")
    ).toBe(registerRecordOver(over({}), register, "p"))
  })

  it.each<[string, object]>([
    ["немає", {}],
    ["текст", { simetraRecord: "x" }],
    ["null", { simetraRecord: null }],
    ["інший регістр", over({ object: "InformationRegister.Prices" })],
    ["інше завантаження сторінки", over({ page: "q" })],
    ["без мітки сторінки", over({ page: undefined })],
    ["без запису", over({ record: undefined })],
    ["ні ключа, ні нового", over({ record: {} })],
    ["і ключ, і новий", over({ record: { key: full, initial: {} } })],
    ["невідома частина", over({ record: { values: full } })],
    ["ключ — перелік", over({ record: { initial: [] } })],
    ["ресурс у ключі", over({ record: { key: { ...full, rate: "1" } } })],
    ["ресурс у новому", over({ record: { initial: { rate: "1" } } })],
    ["колонка замість реквізиту", over({ record: { initial: { org_id: S } } })],
    ["частина ключа", over({ record: { key: { org: S, party } } })],
    ["об'єкт", over({ record: { key: { ...full, period: {} } } })],
    ["не JSON", over({ record: { key: { ...full, period: 1n } } })],
    ["не число", over({ record: { key: { ...full, period: NaN } } })],
    ["невизначене", over({ record: { key: { ...full, period: undefined } } })],
    [
      "посилання без типу",
      over({ record: { key: { ...full, party: key(1) } } }),
    ],
    [
      "зайве в посиланні",
      over({ record: { key: { ...full, party: { ...party, name: "x" } } } }),
    ],
    [
      "ключ посилання — не текст",
      over({ record: { key: { ...full, party: { ...party, id: 1 } } } }),
    ],
    [
      "тип посилання — не текст",
      over({ record: { key: { ...full, party: { ...party, type: 1 } } } }),
    ],
  ])("%s — форми немає", (_, state) => {
    expect(judged(state)).toBeUndefined()
  })

  it("регістр рухів записів не має", () => {
    const movements = { ...register, records: undefined }
    const state = over({ record: { key: {} } })
    expect(registerRecordOver(state, movements, "p")).toBeUndefined()
  })

  it("на сторінці: свій стан форму відкриває, чужий — ні", async () => {
    const o = await onRegister()
    const page = pageLoadOf(o.router)
    const goods = { goods: key(1) }
    for (const [object, one, opened] of [
      ["InformationRegister.Prices", { initial: goods }, true],
      ["InformationRegister.Rates", { initial: goods }, false],
      ["InformationRegister.Prices", { initial: { price: "1" } }, false],
    ] as const) {
      const simetraRecord = { object, record: one, page }
      await o.go({ to: ".", search: true, state: { simetraRecord } })
      expect(record().opened, object).toEqual(opened ? one : undefined)
    }
  })
})
