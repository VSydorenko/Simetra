// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, beforeAll, expect, it, vi } from "vitest"
import type { DataRuntime } from "simetra/data"
import type { CatalogEntry } from "simetra/model"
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
import { settleFocus } from "../../__tests__/dialog.support"
import { personalDocuments } from "../../card/__tests__/card-choice.support"
import { CatalogProvider } from "../../catalog"
import { LIST_HEIGHT, ROW_HEIGHT } from "../../list/geometry"
import { NavigationProvider } from "../../navigation"
import type { RegisterSearch } from "../register-address"
import { RegisterHost } from "../register-host"
import { OBJECT } from "../../settings/__tests__/documents.support"
import { at } from "../../settings/__tests__/port.support"
import { stubLayout } from "./record.support"
import { DOC_PRICES, PRICES, SALES, STOCK } from "./registers.support"

const STOCK_NAME = "AccumulationRegister.Stock"
const PRICES_NAME = "InformationRegister.Prices"

const runtimes: DataRuntime[] = []
afterEach(() => {
  cleanup()
  for (const runtime of runtimes.splice(0)) runtime.dispose()
})
beforeAll(stubLayout)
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
  fill: (fake: ReturnType<typeof createFakeSource>) => void,
  /** Ще об'єкти каталогу: документи, у яких живе вибір людини. */
  targets: readonly CatalogEntry[] = []
) {
  const objects = [
    ...POSTING_OBJECTS.map((o) => ({ ...o, rights: catalogRights() })),
    ...targets,
  ]
  const registers = [STOCK, SALES, PRICES, DOC_PRICES]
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
  /** Адреса, новіша за показану: її дістає кожна зміна. */
  let latest: RegisterSearch = {}
  const replaced: boolean[] = []
  const onSearch = (
    change: (latest: RegisterSearch) => RegisterSearch,
    { replace }: { replace: boolean }
  ) => {
    latest = change(latest)
    replaced.push(replace)
  }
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
            ...(search === undefined ? {} : { search, onSearch }),
          })
        )
      )
    )
  const { container, rerender } = render(ui())
  await flush()
  return {
    ...{ fake, runtime, container, openCard },
    latest: () => latest,
    replaced,
    show: async (search: RegisterSearch) => {
      latest = search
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

it.each([
  ["миша", (row: HTMLElement) => fireEvent.click(row)],
  ["Enter", (row: HTMLElement) => fireEvent.keyDown(row, { key: "Enter" })],
])(
  "рух, який відкриває документ (%s), закриває «Налаштування…»",
  async (_, press) => {
    const screen = await opened(
      STOCK_NAME,
      (fake) =>
        fake.setRegisterRows(STOCK_NAME, "movements", [movement(1, key(1))]),
      [await personalDocuments()]
    )
    const settings = () =>
      document.querySelector('[data-region="table-settings"]')
    fireEvent.click(
      screen.container.querySelector('[data-action="table-settings"]')!
    )
    await settleFocus()
    expect(settings()).not.toBeNull()
    act(() => void press(screen.rows()[0]!))
    expect(screen.openCard).toHaveBeenCalledExactlyOnceWith(TASK, key(1))
    expect(settings()).toBeNull()
  }
)

it("регістр відомостей, який пишуть документи: рядок і чинний запис відкривають документ", async () => {
  const screen = await opened("InformationRegister.DocPrices", (fake) => {
    fake.setRegisterRows("InformationRegister.DocPrices", "movements", [
      movement(2, key(1)),
      movement(1, key(2)),
    ])
    fake.setRegisterRows("InformationRegister.DocPrices", "sliceLast", [
      movement(1, key(1)),
    ])
  })
  const [first, denied] = screen.rows()
  fireEvent.click(first!)
  expect(screen.openCard).toHaveBeenCalledWith(TASK, key(1))
  // Документа `key(2)` людина не бачить
  expect(denied!.textContent).toContain(en["value.hiddenRef"])
  expect(denied!.hasAttribute("tabindex")).toBe(false)
  fireEvent.click(denied!)
  expect(screen.openCard).toHaveBeenCalledTimes(1)
  // Екран лише читає: дій запису в нього немає
  expect(screen.container.querySelector('[data-action="create"]')).toBeNull()

  await screen.show({ at: "today" })
  expect(screen.rows()).toHaveLength(1)
  fireEvent.click(screen.rows()[0]!)
  expect(screen.openCard).toHaveBeenCalledTimes(2)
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

const button = (container: HTMLElement, text: string) =>
  [...container.querySelectorAll("button")].find(
    (one) => one.textContent === text
  )!

it("дата переживає сортування, а відбір — зміну дати", async () => {
  const screen = await opened(PRICES_NAME, () => {})
  const filter = { price: { from: "1" } }
  await screen.show({ at: "2026-12-01", filter })
  fireEvent.click(button(screen.container, "price"))
  expect(screen.latest()).toEqual({ at: "2026-12-01", filter, sort: "price" })
  const date = screen.container.querySelector<HTMLInputElement>(
    '[data-region="slice"] input[aria-label]'
  )!
  date.focus()
  fireEvent.change(date, { target: { value: "2026-12-05" } })
  fireEvent.keyDown(date, { key: "Enter" })
  expect(screen.latest()).toEqual({ at: "2026-12-05", filter, sort: "price" })
  // Поле те саме: фокус лишається в ньому.
  await screen.show(screen.latest())
  expect(document.activeElement).toBe(date)
  expect(date.value).toBe("2026-12-05")
})

it("хибну дату прибирає та сама кнопка, що й решту відкинутого", async () => {
  const screen = await opened(PRICES_NAME, () => {})
  await screen.show({ at: "2026-02-30" })
  expect(screen.text()).toContain(
    `${en["filter.dropped"]}: ${en["register.date"]}`
  )
  fireEvent.click(button(screen.container, en["action.remove"]))
  expect(screen.latest()).toEqual({})
})

// Назви читаються порціями, а малює рядки віртуалізатор із запасом.
it("рядок поза прочитаною порцією не каже «недоступний» і відкривається", async () => {
  // Документ у кожного рядка свій: спільний прочитала б перша порція.
  const numbers = Array.from({ length: 150 }, (_, i) => i + 1)
  const screen = await opened(STOCK_NAME, (fake) => {
    for (const n of numbers.slice(1))
      fake.insert(TASK, taskValues(n, { posted: true, deletionMark: false }))
    fake.setRegisterRows(
      STOCK_NAME,
      "movements",
      numbers.map((n) => movement(n, key(n)))
    )
  })
  for (const last of [48, 52, 99, 103]) {
    await act(() => {
      const node = screen.container.querySelector<HTMLElement>("[data-scroll]")!
      node.scrollTop = last * ROW_HEIGHT - LIST_HEIGHT
      fireEvent.scroll(node)
    })
    // До `flush`: перший кадр після прокрутки теж правдивий.
    expect(screen.text()).not.toContain(en["value.hiddenRef"])
    expect(screen.rows().every((row) => row.tabIndex === 0)).toBe(true)
    await flush()
    expect(screen.text()).not.toContain(en["value.hiddenRef"])
  }
})

it("рядки нічого не відкривають — гортати клавішами можна саму область", async () => {
  const screen = await opened(STOCK_NAME, (fake) =>
    fake.setRegisterRows(
      STOCK_NAME,
      "movements",
      Array.from({ length: 60 }, (_, i) => movement(i + 1, key(77)))
    )
  )
  expect(screen.rows().some((row) => row.hasAttribute("tabindex"))).toBe(false)
  expect(
    screen.container.querySelector("[data-scroll]")!.getAttribute("tabindex")
  ).toBe("0")
})

it("вузька таблиця лишає шапку, коли двох ліній замало", async () => {
  const wide = async (name: string) =>
    (await opened(name, () => {})).container
      .querySelector("[role=grid]")!
      .hasAttribute("data-wide")
  expect(await wide(STOCK_NAME)).toBe(true)
  expect(await wide(PRICES_NAME)).toBe(false)
})

it("вигляд регістра — вибір людини поверх типового: закріплено першу колонку", async () => {
  const look = async (chosen?: object) => {
    const { container } = await opened(
      STOCK_NAME,
      (fake) => {
        if (chosen === undefined) return
        fake.insert(OBJECT, {
          ...{ ref: key(500), description: "look", sharing: "personal" },
          ...{ documentKind: "listVariant", target: STOCK.id },
          ...{ createdAt: at(1), updatedAt: at(1) },
          deletionMark: false,
          body: { kind: "listVariant", format: 3, look: chosen },
        })
      },
      [await personalDocuments()]
    )
    const grid = container.querySelector("[role=grid]")!
    return ["stripes", "lines", "pinned", "density"].map((name) =>
      grid.getAttribute(`data-${name}`)
    )
  }
  expect(await look()).toEqual([null, null, "", null])
  expect(await look({ stripes: true, pinned: false, dense: true })).toEqual([
    "",
    null,
    null,
    "compact",
  ])
})

it("ширину регістра тягнуть за ручку, а підбір міряє й назву документа", async () => {
  const measured: string[] = []
  const canvas = vi
    .spyOn(HTMLCanvasElement.prototype, "getContext")
    .mockReturnValue({
      measureText(text: string) {
        measured.push(text)
        return { width: text.length * 10 }
      },
    } as unknown as RenderingContext)
  const { container, rows } = await opened(STOCK_NAME, (fake) =>
    fake.setRegisterRows(STOCK_NAME, "movements", [movement(1, key(1))])
  )
  const grid = container.querySelector<HTMLElement>('[role="grid"]')!
  const shown = [
    ...rows()[0]!.querySelectorAll<HTMLElement>(".simetra-list__cell"),
  ]
  const heads = [
    ...container.querySelectorAll<HTMLElement>("[data-column]"),
  ].filter((head) => head.getAttribute("role") === "columnheader")
  heads.forEach((head, at) => {
    const variable = `--column-width-${head.dataset.column}`
    const text = shown[at]!.textContent!
    fireEvent.doubleClick(head.querySelector('[role="separator"]')!)
    expect(grid.style.getPropertyValue(variable)).toMatch(/^\d+px$/)
    // Цифри чисел полотно міряє однакової ширини.
    if (text !== "")
      expect(measured).toContain(
        shown[at]!.hasAttribute("data-numeric")
          ? text.replace(/\d/g, "0")
          : text
      )
  })
  expect(heads.length).toBeGreaterThan(3)
  canvas.mockRestore()
})

it("відбір регістра у вікні: перша зміна — запис історії, далі заміна, а після іншої дати — знову запис", async () => {
  const screen = await opened(PRICES_NAME, () => {})
  await screen.show({ at: "2026-12-01", filter: { price: { from: "1" } } })
  fireEvent.click(
    screen.container.querySelector('[data-filter="price"] button')!
  )
  await settleFocus()
  const type = async (value: string) => {
    const from = document.querySelector(
      '[data-condition="price"] .simetra-filter-card__value input'
    )!
    fireEvent.change(from, { target: { value } })
    fireEvent.keyDown(from, { key: "Enter" })
    await screen.show(screen.latest())
  }
  await type("2")
  await type("3")
  expect(screen.latest()).toEqual({
    at: "2026-12-01",
    filter: { price: { from: "3" } },
  })
  expect(screen.replaced).toEqual([false, true])
  await screen.show({ ...screen.latest(), at: "2026-12-05" })
  await type("4")
  expect(screen.replaced).toEqual([false, true, false])
  expect(screen.latest().at).toBe("2026-12-05")
})

it("поля над таблицею регістра — вибір людини", async () => {
  const body = {
    ...{ kind: "listVariant", format: 4 },
    screen: { fields: [PRICES.fields.find((f) => f.name === "price")!.id] },
  }
  const { container } = await opened(
    PRICES_NAME,
    (fake) =>
      void fake.insert(OBJECT, {
        ...{ ref: key(500), description: "fields", sharing: "personal" },
        ...{ documentKind: "listVariant", target: PRICES.id },
        ...{ createdAt: at(1), updatedAt: at(1), deletionMark: false },
        body,
      }),
    [await personalDocuments()]
  )
  expect(
    [...container.querySelectorAll<HTMLElement>("[data-screen-field]")].map(
      (one) => one.dataset.screenField
    )
  ).toEqual(["price"])
})
