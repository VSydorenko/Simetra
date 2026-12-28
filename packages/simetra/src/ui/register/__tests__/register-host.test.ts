// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, beforeAll, expect, it, vi } from "vitest"
import type { DataRuntime } from "simetra/data"
import { DataRuntimeProvider } from "simetra/data/react"
import { en } from "simetra/ui/model"
import { createRuntimeHolder } from "../../../data/runtime/holder"
import {
  POSTING_OBJECTS,
  S,
  TASK,
  key,
  registerReads,
  settle,
  taskValues,
} from "../../../data/store/__tests__/core-support"
import {
  grant,
  readRow,
  snapshotOf,
} from "../../../data/store/__tests__/rights-support"
import { createFakeSource } from "../../../data/store/testing/fake-source"
import { serverEvents } from "../../../data/store/testing/server-events"
import {
  createTestRuntime,
  testCatalog,
} from "../../../data/store/testing/test-runtime"
import { catalogRights } from "../../../model/runtime/__tests__/entries"
import { installStyles } from "../../__tests__/stylesheet"
import { CatalogProvider } from "../../catalog"
import { LIST_HEIGHT, ROW_HEIGHT } from "../../list/geometry"
import { NavigationProvider } from "../../navigation"
import type { RegisterSearch } from "../register-address"
import { RegisterHost } from "../register-host"
import { PRICES, SALES, STOCK } from "./registers.support"

const STOCK_NAME = "AccumulationRegister.Stock"
const PRICES_NAME = "InformationRegister.Prices"

const runtimes: DataRuntime[] = []
afterEach(() => {
  cleanup()
  for (const runtime of runtimes.splice(0)) runtime.dispose()
})
// jsdom розкладки не має, а рядки малює віртуалізатор: розміри дають заглушки.
beforeAll(() => {
  installStyles("simetra-virtual")
  const measure = (name: string, value: number) =>
    Object.defineProperty(HTMLElement.prototype, name, {
      configurable: true,
      get: () => value,
    })
  measure("scrollHeight", 3_000 * ROW_HEIGHT)
  measure("clientHeight", LIST_HEIGHT)
  measure("clientWidth", 1000)
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    const height = this.hasAttribute("data-scroll") ? LIST_HEIGHT : ROW_HEIGHT
    return { top: 0, bottom: height, height } as DOMRect
  }
})
const flush = () => act(async () => void (await settle()))

const movement = (n: number, document: string) => ({
  ...{ recorder: { type: TASK, id: document }, lineNumber: n, active: true },
  ...{ org: S, movementType: "Receipt", goods: key(1), note: null },
  ...{ period: `2026-12-25T09:00:${String(n % 60).padStart(2, "0")}Z` },
  quantity: `${n}`,
})
const price = (goods: string, day: string, value: string) => ({
  ...{ goods, period: `${day}T00:00:00Z`, price: value },
})

async function opened(
  register: string,
  fill: (fake: ReturnType<typeof createFakeSource>) => void
) {
  const objects = POSTING_OBJECTS.map((o) => ({
    ...o,
    rights: catalogRights(),
  }))
  const registers = [STOCK, SALES, PRICES]
  const fake = createFakeSource({ objects, registers, epoch: "e".repeat(64) })
  fake.insert(TASK, taskValues(1, { posted: true, deletionMark: false }))
  fill(fake)
  grant(fake, snapshotOf([readRow(S), readRow(S, { object: "organization" })]))
  const catalog = { ...testCatalog(objects), registers }
  const { runtime } = createTestRuntime({ fake, catalog })
  runtimes.push(runtime)
  const openCard = vi.fn()
  const adapter = {
    ...{
      openCard,
      list: () => undefined,
      newCard: () => undefined,
      openReport: () => undefined,
    },
    ...{ useExitGuard: () => {}, leave: (go: () => void) => go() },
    useLeaving: () => false,
  }
  const holder = createRuntimeHolder(runtime)
  const ui = (search?: RegisterSearch) =>
    createElement(
      CatalogProvider,
      { catalog },
      createElement(
        NavigationProvider,
        { adapter },
        createElement(
          DataRuntimeProvider,
          { holder },
          createElement(RegisterHost, {
            ...{ register, today: "2026-12-28" },
            ...(search === undefined ? {} : { search, onSearch: () => {} }),
          })
        )
      )
    )
  const { container, rerender } = render(ui())
  await flush()
  return {
    ...{ fake, runtime, container, openCard },
    show: async (search: RegisterSearch) => {
      rerender(ui(search))
      await flush()
    },
    rows: () => [
      ...container.querySelectorAll<HTMLElement>('[data-row-key] [role="row"]'),
    ],
    text: () => container.textContent,
    sources: () =>
      registerReads(fake, register).map((read) => read.register!.source),
  }
}

it("рух відкриває свій документ, а недоступного документа — ні", async () => {
  const screen = await opened(STOCK_NAME, (fake) =>
    fake.setRegisterRows(STOCK_NAME, "movements", [
      movement(2, key(1)),
      // Такого документа людина не бачить.
      movement(1, key(77)),
    ])
  )
  const [own, foreign] = screen.rows()
  expect(own!.textContent).toContain(en["movements.receipt"])
  fireEvent.click(own!)
  expect(screen.openCard).toHaveBeenCalledExactlyOnceWith(TASK, key(1))
  expect(foreign!.textContent).toContain(en["value.hiddenRef"])
  expect(foreign!.textContent).not.toContain(key(77))
  expect(foreign!.hasAttribute("tabindex")).toBe(false)
  fireEvent.click(foreign!)
  expect(screen.openCard).toHaveBeenCalledTimes(1)
})

it("невидиму ціль виміру каже словами, а не ключем", async () => {
  const screen = await opened(PRICES_NAME, (fake) =>
    fake.setRegisterRows(PRICES_NAME, "records", [
      price(key(88), "2026-12-01", "5"),
    ])
  )
  expect(screen.text()).toContain(en["value.hiddenRef"])
  expect(screen.text()).not.toContain(key(88))
  expect(screen.text()).toContain("5.00")
  // День, а не момент.
  expect(screen.text()).toContain("2026-12-01")
  expect(screen.text()).not.toContain("00:00")
})

it("«Чинні на дату» читає зріз кінцем дня, а перемикач є лише там, де є зріз", async () => {
  const screen = await opened(PRICES_NAME, (fake) => {
    fake.setRegisterRows(PRICES_NAME, "records", [
      price(key(1), "2026-12-01", "5"),
      price(key(1), "2026-11-01", "4"),
    ])
    fake.setRegisterRows(PRICES_NAME, "sliceLast", [
      price(key(1), "2026-12-01", "5"),
    ])
  })
  expect(screen.rows()).toHaveLength(2)
  expect(screen.container.querySelector('[data-region="slice"]')).not.toBeNull()
  await screen.show({ at: "today" })
  expect(screen.rows()).toHaveLength(1)
  expect(screen.sources().at(-1)).toMatchObject({
    virtualTable: "sliceLast",
    at: expect.stringMatching(/^2026-12-28T.*59\.999999Z$/) as string,
  })

  const stock = await opened(STOCK_NAME, () => {})
  expect(stock.container.querySelector('[data-region="slice"]')).toBeNull()
})

// Рядки йдуть до будь-якого перечитування: пам'ять у стані екрана показала б чуже.
it("зміна прав прибирає рядки, доки їх не прочитано наново", async () => {
  const screen = await opened(STOCK_NAME, (fake) =>
    fake.setRegisterRows(STOCK_NAME, "movements", [movement(7, key(1))])
  )
  expect(screen.text()).toContain("7.000")
  screen.fake.hold = ({ register }) => register !== undefined
  await act(() => serverEvents(screen.runtime).rightsReissued())
  expect(screen.text()).not.toContain("7.000")
})

it("ріст лишає ту саму область прокрутки; межа каже, скільки показано", async () => {
  const screen = await opened(STOCK_NAME, (fake) =>
    fake.setRegisterRows(
      STOCK_NAME,
      "movements",
      Array.from({ length: 2_400 }, (_, i) => movement(i + 1, key(1)))
    )
  )
  const area = () =>
    screen.container.querySelector<HTMLElement>("[data-scroll]")!
  const first = area()
  const count = () =>
    screen.container.querySelector("[role=grid]")!.getAttribute("aria-rowcount")
  expect(count()).toBe("-1")
  for (const read of [200, 400, 800, 1_600]) {
    await act(() => {
      const node = area()
      node.scrollTop = read * ROW_HEIGHT - LIST_HEIGHT
      fireEvent.scroll(node)
    })
    await flush()
  }
  expect(area()).toBe(first)
  expect(count()).toBe("2001")
  expect(screen.text()).toContain(
    "Records shown: 2,000. This is the limit, narrow the filter."
  )
})

it("збій росту: край більше не просить, а «Повторити» просить той самий крок", async () => {
  const screen = await opened(STOCK_NAME, (fake) =>
    fake.setRegisterRows(
      STOCK_NAME,
      "movements",
      Array.from({ length: 300 }, (_, i) => movement(i + 1, key(1)))
    )
  )
  const limits = () =>
    registerReads(screen.fake, STOCK_NAME).map((read) => read.register!.limit)
  const scrollTo = async (row: number) => {
    await act(() => {
      const node = screen.container.querySelector<HTMLElement>("[data-scroll]")!
      node.scrollTop = row * ROW_HEIGHT - LIST_HEIGHT
      fireEvent.scroll(node)
    })
    await flush()
  }
  screen.fake.hold = ({ register }) => register !== undefined
  await scrollTo(200)
  expect(limits()).toEqual([201, 401])
  await act(() => screen.fake.take().fail("command.timeout"))
  await flush()
  // Показане лишається, край видно знову й знову.
  for (const row of [190, 200, 180, 200]) await scrollTo(row)
  expect(limits()).toEqual([201, 401])
  expect(screen.rows().length).toBeGreaterThan(0)

  screen.fake.hold = undefined
  const retry = [...screen.container.querySelectorAll("button")].find(
    (button) => button.textContent === en["action.retry"]
  )!
  fireEvent.click(retry)
  await flush()
  expect(limits()).toEqual([201, 401, 401])
  expect(
    screen.container.querySelector("[role=grid]")!.getAttribute("aria-rowcount")
  ).toBe("301")
})
