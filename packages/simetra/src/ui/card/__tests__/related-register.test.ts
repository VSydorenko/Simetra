// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, beforeAll, expect, it, vi, onTestFinished } from "vitest"
import type { DataRuntime } from "simetra/data"
import { DataRuntimeProvider } from "simetra/data/react"
import {
  standardElementId,
  type CatalogEntry,
  type CatalogEntryRegister,
  type ClientCatalog,
} from "simetra/model"
import { en } from "simetra/ui/model"
import { createRuntimeHolder } from "../../../data/runtime/holder"
import { settleFocus } from "../../__tests__/dialog.support"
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
  T,
  grant,
  readRow,
  snapshotOf,
} from "../../../data/store/__tests__/rights-support"
import {
  createFakeSource,
  type FakeSource,
} from "../../../data/store/testing/fake-source"
import {
  createTestRuntime,
  testCatalog,
} from "../../../data/store/testing/test-runtime"
import {
  catalogEntryAttribute,
  catalogRights,
} from "../../../model/runtime/__tests__/entries"
import { CatalogProvider } from "../../catalog"
import { MessagesProvider } from "../../messages"
import { NavigationProvider } from "../../navigation"
import {
  DOC_PRICES,
  PRICES,
  SALES,
  STOCK,
} from "../../register/__tests__/registers.support"
import { RegisterHost } from "../../register/register-host"
import { SelectedScopeProvider } from "../../selected-scope"
import { DeviceSettingsProvider } from "../../settings/device-settings"
import { CardHost } from "../card-host"
import { mockShownWidths } from "../../list/__tests__/shown-width.support"
import { personalDocuments } from "./card-choice.support"

/*
 * Картка завдання 1. Вимір `goods` регістрів посилається на завдання; в
 * `RATES` вимірів два, і перший — пара видів. Колонки бази мають інші
 * імена, ніж поля: ключ каталогу називає колонки.
 */
const uuid = (n: number) => `00000000-0000-4000-8000-000000000${n}`
const PRICES_NAME = "InformationRegister.Prices"
const RATES_NAME = "InformationRegister.Rates"
const STOCK_NAME = "AccumulationRegister.Stock"

const about = catalogEntryAttribute({
  ...{ id: uuid(471), name: "about", column: "about_id", type: "Ref" },
  ref: undefined,
  pair: {
    typeColumn: "about_type",
    targets: [
      { object: { kind: "Catalog", name: "Task" }, label: "task" },
      {
        object: { kind: "Catalog", name: "Organization" },
        label: "organization",
      },
    ],
  },
})
const grade = catalogEntryAttribute({
  ...{ id: uuid(472), name: "grade", column: "grade_code", type: "Text" },
})
const rate = catalogEntryAttribute({
  ...{ id: uuid(473), name: "rate", column: "rate", type: "Integer" },
})
const period = catalogEntryAttribute({
  id: standardElementId(uuid(470), { logicalName: "period" }),
  ...{ name: "period", column: "period", type: "DateTime", notNull: true },
})
const columns = [period, about, grade, rate]
const RATES: CatalogEntryRegister = {
  ...PRICES,
  ...{ id: uuid(470), name: "Rates", kindLabel: "rates" },
  title: { en: "Rates" },
  fields: [
    { ...about, role: "dimension" },
    { ...grade, role: "dimension" },
    { ...rate, role: "resource" },
  ],
  records: { columns, key: ["about_type", "about_id", "grade_code", "period"] },
  virtualTables: [
    {
      ...{ kind: "sliceLast", parameters: ["at"], columns },
      key: ["about_type", "about_id", "grade_code"],
    },
  ],
}

const runtimes: DataRuntime[] = []
beforeAll(() => {
  Element.prototype.scrollIntoView = () => {}
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get: () => 600,
  })
})
afterEach(() => {
  cleanup()
  localStorage.clear()
  for (const runtime of runtimes.splice(0)) runtime.dispose()
})
const flush = () => act(async () => void (await settle()))

const price = (goods: string, day: string, value: string) => ({
  ...{ goods, period: `${day}T00:00:00Z`, price: value },
})
const rated = (id: string, grade: string, day: string, rate: number) => ({
  about: { type: TASK, id },
  ...{ grade, period: `${day}T00:00:00Z`, rate },
})
const movement = (n: number, goods: string) => ({
  ...{ recorder: { type: TASK, id: key(2) }, lineNumber: n, active: true },
  ...{ org: S, movementType: "Receipt", goods, note: null },
  ...{ period: `2026-12-25T09:00:0${n}Z`, quantity: `${n}` },
})
const tab = (id: number, register: CatalogEntryRegister, field: number) => ({
  ...{ type: "relatedList", id: uuid(id), movable: true },
  ...{ object: register.id, attribute: uuid(field) },
})

async function opened(
  fill: (fake: FakeSource) => void,
  readable: readonly string[] = ["prices", "rates", "stock"],
  ui: (
    card: ReturnType<typeof createElement>
  ) => ReturnType<typeof createElement> = (card) => card,
  /** Ще об'єкти каталогу: документи, у яких живе вибір людини. */
  targets: readonly CatalogEntry[] = []
) {
  const objects = [
    ...POSTING_OBJECTS.map((o) => ({ ...o, rights: catalogRights() })),
    ...targets,
  ]
  const registers = [STOCK, SALES, PRICES, RATES, DOC_PRICES]
  const fake = createFakeSource({ objects, registers, epoch: "e".repeat(64) })
  for (const n of [1, 2])
    fake.insert(TASK, taskValues(n, { posted: true, deletionMark: false }))
  fill(fake)
  grant(
    fake,
    snapshotOf(
      ["task", "organization", ...readable].map((object) =>
        readRow(S, { object })
      )
    )
  )
  const catalog = {
    ...testCatalog(objects),
    registers,
    interface: {
      objects: [
        {
          id: objects[0]!.id,
          form: {
            ...{ arrangement: "auto", threshold: 4, customizable: true },
            elements: [
              { type: "field", attribute: uuid(111), movable: true },
              tab(601, PRICES, 451),
              tab(602, RATES, 471),
              tab(603, STOCK, 412),
              tab(604, DOC_PRICES, 432),
            ],
          },
        },
      ],
    },
  } as unknown as ClientCatalog
  const { runtime } = createTestRuntime({
    fake,
    catalog: { ...testCatalog(objects), registers },
  })
  runtimes.push(runtime)
  const openCard = vi.fn()
  const adapter = {
    ...{ openCard, list: () => undefined, newCard: () => undefined },
    ...{ useExitGuard: () => {}, leave: (go: () => void) => go() },
    useLeaving: () => false,
    openReport: () => undefined,
  }
  render(
    createElement(
      MessagesProvider,
      { locale: "en" },
      createElement(
        CatalogProvider,
        { catalog },
        createElement(
          NavigationProvider,
          { adapter },
          createElement(
            DataRuntimeProvider,
            { holder: createRuntimeHolder(runtime) },
            createElement(
              DeviceSettingsProvider,
              null,
              ui(
                createElement(
                  SelectedScopeProvider,
                  { value: { org: T } },
                  createElement(CardHost, { object: TASK, id: key(1) })
                )
              )
            )
          )
        )
      )
    )
  )
  await flush()
  const panel = () =>
    document.querySelector<HTMLElement>('[role="tabpanel"]:not([hidden])')!
  const rows = () => [
    ...panel().querySelectorAll<HTMLElement>('[data-row-key] [role="row"]'),
  ]
  return {
    ...{ fake, runtime, openCard, panel, rows },
    /** Вкладки форми: «Рухи» дає платформа. */
    tabs: () =>
      screen
        .queryAllByRole("tab")
        .map((one) => one.textContent)
        .filter((one) => one !== en["movements.title"]),
    go: async (name: string) => {
      act(() => void fireEvent.click(screen.getByRole("tab", { name })))
      await flush()
    },
    press: async (name: string) => {
      const button = [...panel().querySelectorAll("button")].find(
        (one) => one.textContent === name
      )!
      act(() => void fireEvent.click(button))
      await flush()
    },
    /** «Усі записи» → «Чинні на дату», сьогодні. */
    slice: async () => {
      const select = panel().querySelector<HTMLElement>('[role="combobox"]')!
      await act(async () => void fireEvent.click(select, { detail: 0 }))
      const option = await screen.findByRole("option", {
        name: en["register.inForce"],
      })
      await act(async () => void fireEvent.keyDown(option, { key: "Enter" }))
      await flush()
    },
    /** Рядки з позначкою: текст рядка без неї. */
    acting: () =>
      rows()
        .filter((row) => row.textContent!.includes(en["register.acts"]))
        .map((row) => row.textContent!.replace(en["register.acts"], "")),
    heads: () =>
      [...panel().querySelectorAll("[data-column]")].map(
        (one) => (one as HTMLElement).dataset.column
      ),
  }
}

const pricesOf = (fake: FakeSource) => {
  const own = [
    price(key(1), "2099-01-01", "9"),
    price(key(1), "2026-02-01", "5"),
    price(key(1), "2026-01-01", "4"),
  ]
  fake.setRegisterRows(PRICES_NAME, "records", [
    ...own,
    price(key(2), "2026-03-01", "777"),
  ])
  fake.setRegisterRows(PRICES_NAME, "sliceLast", [
    own[1]!,
    price(key(2), "2026-03-01", "777"),
  ])
}

it("вкладка показує записи лише цього запису, і кожен запит звужено виміром", async () => {
  const o = await opened(pricesOf)
  expect(o.tabs()).toEqual([
    en["card.main"],
    "Prices",
    "Rates",
    "Stock of goods",
  ])
  expect(registerReads(o.fake, PRICES_NAME)).toEqual([])
  await o.go("Prices")
  expect(o.rows()).toHaveLength(3)
  expect(o.panel().textContent).not.toContain("777")
  // Вимір у кожному рядку той самий: його немає ні в шапці, ні у відборі.
  expect(o.heads()).toEqual(["period", "price"])

  await o.press("price")
  await o.slice()
  expect(o.rows()).toHaveLength(1)
  const reads = registerReads(o.fake, PRICES_NAME)
  expect(reads.map(({ register }) => register!.source)).toContainEqual(
    "records"
  )
  expect(reads.length).toBeGreaterThan(3)
  for (const { register } of reads)
    expect(register!.where).toEqual({
      ...{ attribute: "goods", op: "eq", value: key(1) },
    })
})

it("«Діє» стоїть на записі, чинному сьогодні, а не на найновішому", async () => {
  const o = await opened(pricesOf)
  await o.go("Prices")
  expect(o.acting()).toEqual([expect.stringContaining("5.00")])
  // Зріз сам каже, що діє: другого запиту й позначок там немає.
  await o.slice()
  expect(o.acting()).toEqual([])
})

// Застосунок без сигналів: чинний запис змінив хтось інший.
it("нове читання записів перечитує й чинний", async () => {
  const o = await opened(pricesOf)
  await o.go("Prices")
  const newer = price(key(1), "2026-03-01", "6")
  o.fake.setRegisterRows(PRICES_NAME, "records", [
    newer,
    price(key(1), "2026-02-01", "5"),
  ])
  o.fake.setRegisterRows(PRICES_NAME, "sliceLast", [newer])
  await o.press("price")
  expect(o.acting()).toEqual([expect.stringContaining("6.00")])
})

it("вимір-пара й другий вимір: чинний запис — на кожен ключ", async () => {
  const o = await opened((fake) => {
    const own = [
      rated(key(1), "retail", "2026-02-01", 11),
      rated(key(1), "retail", "2026-01-01", 12),
      rated(key(1), "bulk", "2026-01-01", 13),
      rated(key(1), "bulk", "2025-12-01", 14),
    ]
    const other = rated(key(2), "retail", "2026-01-01", 15)
    fake.setRegisterRows(RATES_NAME, "records", [...own, other])
    fake.setRegisterRows(RATES_NAME, "sliceLast", [own[0]!, own[2]!, other])
  })
  await o.go("Rates")
  expect(o.rows()).toHaveLength(4)
  expect(o.acting()).toEqual([
    expect.stringContaining("11"),
    expect.stringContaining("13"),
  ])
})

it("зріз упав — позначок немає, а записи є", async () => {
  const o = await opened(pricesOf)
  o.fake.hold = ({ register }) =>
    register !== undefined && typeof register.source !== "string"
  await o.go("Prices")
  await act(() => o.fake.take().fail("command.timeout"))
  await flush()
  expect(o.rows()).toHaveLength(3)
  expect(o.acting()).toEqual([])
})

it("зріз не весь — позначок немає зовсім", async () => {
  const o = await opened((fake) => {
    const own = Array.from({ length: 201 }, (_, i) =>
      rated(key(1), `g${i}`, "2026-01-01", i)
    )
    fake.setRegisterRows(RATES_NAME, "records", own)
    fake.setRegisterRows(RATES_NAME, "sliceLast", own)
  })
  await o.go("Rates")
  expect(o.rows().length).toBeGreaterThan(0)
  expect(o.acting()).toEqual([])
})

// Два документи того самого моменту: чинний — один.
it("регістр, який пишуть документи: «Діє» розрізняє документи", async () => {
  const at = { period: "2026-12-25T09:00:00Z" }
  const rows = [
    { ...movement(1, key(1)), ...at, quantity: "5" },
    {
      ...{ ...movement(1, key(1)), ...at, quantity: "6" },
      recorder: { type: TASK, id: key(1) },
    },
  ]
  const o = await opened(
    (fake) => {
      const name = "InformationRegister.DocPrices"
      fake.setRegisterRows(name, "movements", rows)
      fake.setRegisterRows(name, "sliceLast", [rows[1]!])
    },
    [DOC_PRICES.kindLabel]
  )
  await o.go("DocPrices")
  expect(o.rows()).toHaveLength(2)
  expect(o.acting()).toEqual([expect.stringContaining("6.000")])
})

it("рухи: зрізу не питає, рух відкриває документ", async () => {
  const o = await opened((fake) =>
    fake.setRegisterRows(STOCK_NAME, "movements", [
      movement(2, key(1)),
      movement(1, key(2)),
    ])
  )
  await o.go("Stock of goods")
  expect(o.rows()).toHaveLength(1)
  expect(
    registerReads(o.fake, STOCK_NAME).map(({ register }) => register!.source)
  ).toEqual(["movements"])
  // Скоуп — рядка картки, хоч вибрано інший.
  expect(registerReads(o.fake, STOCK_NAME)[0]!.register!.where).toEqual({
    and: [
      { attribute: "org", op: "eq", value: S },
      { attribute: "goods", op: "eq", value: key(1) },
    ],
  })
  fireEvent.click(o.rows()[0]!)
  expect(o.openCard).toHaveBeenCalledExactlyOnceWith(TASK, key(2))
})

it("без права read на регістр немає ні вкладки, ні запиту", async () => {
  const o = await opened(pricesOf, ["rates"])
  expect(o.tabs()).toEqual([en["card.main"], "Rates"])
  expect(registerReads(o.fake, PRICES_NAME)).toEqual([])
})

// Вибір колонок спільний для регістра: вкладка без виміру прибрала б його там.
it("вкладка колонок не вибирає, і сторінка регістра лишається з усіма", async () => {
  const o = await opened(
    pricesOf,
    undefined,
    (card) =>
      createElement(
        "div",
        null,
        card,
        createElement(
          "section",
          null,
          createElement(RegisterHost, {
            ...{ register: PRICES_NAME, today: "2026-12-28" },
          })
        )
      ),
    [await personalDocuments()]
  )
  await o.go("Prices")
  const page = document.querySelector("section")!
  const button = (root: Element) =>
    root.querySelector('[data-action="table-settings"]')
  // Без кнопки на сторінці її відсутність у картці нічого не доводить.
  expect(button(page)).not.toBeNull()
  expect(button(o.panel())).toBeNull()
  expect(
    [...page.querySelectorAll<HTMLElement>("[data-column]")].map(
      (one) => one.dataset.column
    )
  ).toEqual(["period", "goods", "price"])
})

it("відбір і дата переживають перехід на іншу вкладку", async () => {
  const o = await opened(pricesOf)
  await o.go("Prices")
  await o.slice()
  await o.go("Rates")
  await o.go("Prices")
  expect(o.rows()).toHaveLength(1)
})

it("полів над таблицею вкладка не має, а чинна умова має мітку", async () => {
  const o = await opened(pricesOf)
  await o.go("Prices")
  const press = async (element: Element | null) => {
    await act(async () => void fireEvent.click(element!))
    await settleFocus()
  }
  await press(o.panel().querySelector('[data-action="filter"]'))
  await press(
    document.querySelector(
      '[data-region="filter-fields"] [data-column="price"] input'
    )
  )
  const from = document.querySelector(
    '[data-condition="price"] .simetra-filter-card__value input'
  )!
  fireEvent.change(from, { target: { value: "1" } })
  await act(async () => void fireEvent.keyDown(from, { key: "Enter" }))
  expect(o.panel().querySelector('[data-filter="price"]')).not.toBeNull()
  expect(o.panel().querySelector("[data-screen-field]")).toBeNull()
})

it("ширина колонки діє без кнопки «Налаштування…»", async () => {
  const o = await opened(pricesOf)
  await o.go("Prices")
  const head = o.panel().querySelector<HTMLElement>('[role="columnheader"]')!
  const width = () =>
    o
      .panel()
      .querySelector<HTMLElement>('[role="grid"]')!
      .style.getPropertyValue(`--column-width-${head.dataset.column}`)
  const shown = mockShownWidths()
  onTestFinished(() => shown.mockRestore())
  fireEvent.keyDown(head.querySelector('[role="separator"]')!, {
    key: "ArrowRight",
    shiftKey: true,
  })
  expect(width()).toBe("240px")
})
