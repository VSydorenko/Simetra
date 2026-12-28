// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react"
import { StrictMode, createElement } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { MetadataRef } from "simetra/model"
import type { SelectedScope } from "simetra/ui"
import { en } from "simetra/ui/model"
import {
  S,
  key,
  registerReads,
  settle,
} from "../../data/store/__tests__/core-support"
import { PRICES, STOCK } from "../../ui/register/__tests__/registers.support"
import { registerRoute } from "../routes"
import { harness, memoryRouter, route } from "./support"

/*
 * Маршрут регістра: рядки читає завантажувач, а хост підписується на той самий
 * вигляд (`docs/architecture/page-hosts.md` «Екран регістра»).
 */

const stock = { kind: "AccumulationRegister", name: "Stock" } as const
const prices = { kind: "InformationRegister", name: "Prices" } as const
const nameOf = ({ kind, name }: MetadataRef) => `${kind}.${name}`

const flush = () => act(async () => void (await settle()))
beforeEach(() => void vi.spyOn(window, "scrollTo").mockReturnValue())
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

async function opened(
  register: MetadataRef,
  options: {
    search?: Record<string, unknown>
    selectedScope?: SelectedScope
    anonymous?: true
  } = {}
) {
  const h = harness({ registers: [STOCK, PRICES] })
  const row = { goods: key(1), period: "2026-12-01T00:00:00Z", price: "5" }
  h.fake.setRegisterRows(nameOf(prices), "records", [row])
  h.fake.setRegisterRows(nameOf(prices), "sliceLast", [row])
  const query = Object.entries(options.search ?? {}).map(
    ([name, value]) =>
      `${name}=${encodeURIComponent(typeof value === "string" ? value : JSON.stringify(value))}`
  )
  const { router, element } = memoryRouter({
    ...{ app: h.app, holder: h.holder },
    data: options.anonymous ? null : h.holder,
    ...(options.selectedScope && { selectedScope: options.selectedScope }),
    initial: `/register?${query.join("&")}`,
    routes: (root) => [
      route(root, "/register", registerRoute(h.app.register(register))),
      route(root, "/other", { component: () => null }),
    ],
  })
  const reads = () => registerReads(h.fake, nameOf(register))
  await router.load()
  return { ...h, router, element, reads }
}
const state = (container: HTMLElement) =>
  container
    .querySelector('[data-region="register"]')
    ?.getAttribute("data-view-state")

it.each<
  [string, MetadataRef, Record<string, unknown>, SelectedScope | undefined]
>([
  ["без адреси", stock, {}, undefined],
  ["зі скоупом із шапки", stock, {}, { org: S }],
  [
    "відбір і порядок",
    stock,
    { filter: { goods: { in: [key(1)] } }, sort: "-quantity" },
    { org: S },
  ],
  [
    "відбір за видом руху",
    stock,
    { filter: { movementType: { in: ["Receipt"] } } },
    undefined,
  ],
  ["хибна дата", prices, { at: "2026-02-30" }, undefined],
  ["дата регістра без зрізу", stock, { at: "today" }, undefined],
  ["хибний відбір", prices, { filter: { nope: { in: ["1"] } } }, undefined],
])(
  "хост показує те, що прочитав завантажувач, без свого читання: %s",
  async (_, register, search, selectedScope) => {
    const { element, reads } = await opened(register, {
      ...{ search },
      ...(selectedScope && { selectedScope }),
    })
    expect(reads()).toHaveLength(1)
    const { container } = render(createElement(StrictMode, null, element))
    await flush()
    expect(state(container)).toBe("ready")
    expect(reads()).toHaveLength(1)
    // Форма несе й скоуп: читання одне, тож і хост питав ним.
    const where = JSON.stringify(reads()[0]!.register!.where ?? null)
    expect(where.includes(S)).toBe(selectedScope !== undefined)
  }
)

it("зріз на дату завантажувач не читає: сторінка його не чекає", async () => {
  const { element, reads } = await opened(prices, { search: { at: "today" } })
  expect(reads()).toHaveLength(0)
  render(element)
  await flush()
  expect(reads()).toHaveLength(1)
  expect(reads()[0]!.register!.source).toMatchObject({
    virtualTable: "sliceLast",
  })
})

describe("розмітка сервера", () => {
  const loaded = (h: ReturnType<typeof harness>) =>
    registerRoute(h.app.register(prices)).loader.handler({
      ...{ context: { data: h.holder }, deps: {} },
    })
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it.each([
    ["має рядки", undefined, 1],
    ["у браузері перехід їх не чекає", window, 0],
  ])("%s", async (_, browser, results) => {
    const h = harness({ registers: [PRICES] })
    vi.stubGlobal("window", browser)
    await loaded(h)
    expect(h.runtime.dehydrate().core.results).toHaveLength(results)
  })

  it("повільного читання чекає не довше за секунду", async () => {
    const h = harness({ registers: [PRICES] })
    vi.stubGlobal("window", undefined)
    h.fake.hold = (read) => read.register !== undefined
    let done = false
    const page = loaded(h).then(() => (done = true))
    await vi.advanceTimersByTimeAsync(999)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await page
    expect(h.runtime.dehydrate().core.results).toEqual([])
  })
})

it("перехід не чекає повільного читання, і хост бере саме його", async () => {
  const { router, element, reads, fake } = await opened(prices)
  const { container } = render(element)
  await flush()
  fake.hold = (read) => read.register !== undefined
  await act(() =>
    router.navigate({
      ...{ to: "/register", search: { sort: "price" } },
    } as never)
  )
  await flush()
  expect(state(container)).toBe("loading")
  await act(async () => {
    fake.take().answer()
    await settle()
  })
  expect(state(container)).toBe("ready")
  expect(reads()).toHaveLength(2)
})

it("повторний вхід читає наново, хоч вигляд ще тримається", async () => {
  const { router, element, reads, fake } = await opened(prices)
  const { container } = render(element)
  await flush()
  const go = async (to: string) => {
    await act(() => router.navigate({ to } as never))
    await flush()
  }
  await go("/other")
  fake.setRegisterRows(nameOf(prices), "records", [])
  await go("/register")
  expect(reads()).toHaveLength(2)
  expect(state(container)).toBe("ready")
  expect(container.textContent).toContain(en["register.empty"])
})

it("без рантайму нічого не читає, а збій читання сторінки не валить", async () => {
  const anonymous = await opened(prices, { anonymous: true })
  expect(anonymous.reads()).toHaveLength(0)
  expect(anonymous.router.state.matches.at(-1)!.loaderData).toEqual({
    today: expect.stringMatching(/^\d{4}-\d\d-\d\d$/) as string,
  })

  const { router, fake, element } = await opened(prices)
  render(element)
  await flush()
  fake.hold = (read) => read.register !== undefined
  const moved = router.navigate({
    ...{ to: "/register", search: { sort: "price" } },
  } as never)
  await settle()
  fake.take().fail("command.unavailable")
  await act(() => moved)
  expect(router.state.matches.map(({ status }) => status)).not.toContain(
    "error"
  )
})
