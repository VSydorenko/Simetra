// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, beforeAll, expect, it, onTestFinished } from "vitest"
import type { DataRuntime } from "simetra/data"
import { DataRuntimeProvider } from "simetra/data/react"
import { en, type MessageKey } from "simetra/ui/model"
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
import { CatalogProvider } from "../../catalog"
import { mockShownWidths } from "../../list/__tests__/shown-width.support"
import { NavigationProvider } from "../../navigation"
import {
  DOC_PRICES,
  SALES,
  STOCK,
} from "../../register/__tests__/registers.support"
import { CardHost } from "../card-host"

const K = key(1)
const STOCK_NAME = "AccumulationRegister.Stock"
const ACTIONS = ["read", "update", "post", "unpost"] as const

const runtimes: DataRuntime[] = []
afterEach(() => {
  cleanup()
  for (const runtime of runtimes.splice(0)) runtime.dispose()
})
// jsdom розкладки не має, а рядки малює віртуалізатор: висоту дає стиль області.
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return this.hasAttribute("data-scroll")
        ? parseFloat(this.style.height)
        : 0
    },
  })
})
const flush = () => act(async () => void (await settle()))

/** Рух документа `K`: `quantity` відрізняє старі рухи від нових. */
const movement = (quantity: string) => ({
  recorder: { type: TASK, id: K },
  ...{ lineNumber: 1, active: true, org: S, movementType: "Receipt" },
  ...{ period: "2026-12-25T09:00:00Z", goods: K, note: null },
  quantity,
})

/** Мітки видів регістрів: ними знімок прав називає регістр. */
const REGISTERS = [STOCK, SALES, DOC_PRICES]
const LABELS = REGISTERS.map((r) => r.kindLabel)

async function opened(posted: boolean, readable = LABELS) {
  const objects = POSTING_OBJECTS.map((o) => ({
    ...o,
    rights: catalogRights({
      actions: ACTIONS.map((action) => ({
        action,
        extents: [{ form: "any" as const }],
      })),
    }),
  }))
  const registers = REGISTERS
  const fake = createFakeSource({ objects, registers, epoch: "e".repeat(64) })
  fake.insert(TASK, taskValues(1, { posted, deletionMark: false }))
  fake.setRegisterRows(STOCK_NAME, "movements", [movement("5")])
  fake.setRegisterRows("InformationRegister.DocPrices", "movements", [
    movement("42"),
  ])
  const rights = [
    ...ACTIONS.map((action) => readRow(S, { action })),
    ...readable.map((object) => readRow(S, { object })),
  ]
  grant(fake, snapshotOf([...rights, readRow(S, { object: "organization" })]))
  const catalog = { ...testCatalog(objects), registers }
  const { runtime } = createTestRuntime({ fake, catalog })
  runtimes.push(runtime)
  const adapter = {
    openCard: () => {},
    list: () => undefined,
    newCard: () => undefined,
    openReport: () => undefined,
    useExitGuard: () => {},
    leave: (proceed: () => void) => proceed(),
    useLeaving: () => false,
  }
  const { container } = render(
    createElement(
      CatalogProvider,
      { catalog },
      createElement(
        NavigationProvider,
        { adapter },
        createElement(
          DataRuntimeProvider,
          { holder: createRuntimeHolder(runtime) },
          createElement(CardHost, { object: TASK, id: K })
        )
      )
    )
  )
  await flush()
  const button = (k: MessageKey) =>
    [...container.querySelectorAll("button")].find(
      (b) => b.textContent === en[k]
    )
  return {
    ...{ fake, runtime, button },
    text: () => container.textContent,
    reads: () => registerReads(fake, STOCK_NAME).length,
    press: async (k: MessageKey) => {
      fireEvent.click(button(k)!)
      await flush()
    },
    table: (name: string) =>
      container.querySelector(`[data-movements="AccumulationRegister.${name}"]`)
        ?.textContent,
  }
}

it("непроведений документ каже, що рухів немає, і не читає", async () => {
  const card = await opened(false)
  expect(card.button("action.post")).toBeDefined()
  await card.press("movements.title")
  expect(card.text()).toContain(en["movements.notPosted"])
  expect(card.reads()).toBe(0)
})

it("читає лише після натиску; порожній регістр каже своє поруч із повним", async () => {
  const card = await opened(true)
  expect(card.button("movements.title")?.getAttribute("aria-selected")).toBe(
    "false"
  )
  expect(card.reads()).toBe(0)
  await card.press("movements.title")
  expect(card.reads()).toBe(1)
  expect(card.table("Stock")).toContain("Stock of goods")
  expect(card.table("Stock")).toContain(en["movements.receipt"])
  expect(card.table("Stock")).toContain("5.000")
  expect(card.table("Stock")).not.toContain(en["movements.empty"])
  expect(card.table("Sales")).toContain(en["movements.empty"])
  // Телефон показує товар і кількість першою лінією.
  const line = (place: string) =>
    [
      ...document.querySelectorAll(
        `[data-movements="${STOCK_NAME}"] [data-row-key] [data-line="${place}"]`
      ),
    ].map((cell) => cell.textContent)
  expect(line("1")).toHaveLength(1)
  expect(line("value")).toEqual(["5.000"])
  // Рядок нічого не відкриває, а гортати клавішами можна.
  const row = document.querySelector(
    `[data-movements="${STOCK_NAME}"] [data-row-key] [role="row"]`
  )!
  expect(row.hasAttribute("tabindex")).toBe(false)
  expect(row.closest("[data-scroll]")?.getAttribute("tabindex")).toBe("0")
})

it("показує й записи регістра відомостей, який пише документ", async () => {
  const card = await opened(true)
  await card.press("movements.title")
  const prices = document.querySelector(
    '[data-movements="InformationRegister.DocPrices"]'
  )?.textContent
  expect(prices).toContain("42.000")
  expect(prices).not.toContain(en["movements.receipt"])
})

it("регістр без права читати розділу не має й не читається; без жодного вкладка каже це", async () => {
  const card = await opened(true, [DOC_PRICES.kindLabel])
  await card.press("movements.title")
  expect(card.table("Stock")).toBeUndefined()
  expect(card.reads()).toBe(0)
  expect(card.text()).toContain("42.000")
  expect(card.text()).not.toContain(en["movements.denied"])
  cleanup()
  const blind = await opened(true, [])
  await blind.press("movements.title")
  expect(blind.text()).toContain(en["movements.denied"])
  expect(document.querySelectorAll("[data-movements]")).toHaveLength(0)
})

// Сигналу регістра тут немає: застосунок може не мати сервісу сигналів.
it("скасоване й проведене знову показує нові рухи без сигналу", async () => {
  const card = await opened(true)
  await card.press("movements.title")
  await card.press("action.unpost")
  expect(card.table("Stock")).toBeUndefined()
  card.fake.setRegisterRows(STOCK_NAME, "movements", [movement("7")])
  await card.press("action.post")
  expect(card.table("Stock")).toContain("7.000")
  expect(card.table("Stock")).not.toContain("5.000")
})

it("кожен показ вкладки — одне читання", async () => {
  const card = await opened(true)
  await card.press("movements.title")
  expect(card.reads()).toBe(1)
  const other = [
    ...document.querySelectorAll<HTMLElement>('[role="tab"]'),
  ].find((tab) => tab.getAttribute("aria-selected") === "false")!
  fireEvent.click(other)
  await flush()
  card.fake.setRegisterRows(STOCK_NAME, "movements", [movement("8")])
  await card.press("movements.title")
  expect(card.table("Stock")).toContain("8.000")
  expect(card.reads()).toBe(2)
})

// Правка проведеного перепроводить його, а секція весь час відкрита.
it("нова версія проведеного документа перечитує відкриті рухи", async () => {
  const card = await opened(true)
  await card.press("movements.title")
  card.fake.setRegisterRows(STOCK_NAME, "movements", [movement("9")])
  await act(() =>
    serverEvents(card.runtime).foreignChange(TASK, K, { title: "other" })
  )
  await flush()
  expect(card.table("Stock")).toContain("9.000")
  expect(card.reads()).toBe(2)
})

// Право на регістр зникло, а право на документ — ні: рядки йдуть до будь-якого
// перечитування, тож пам'ять у стані секції показала б чуже.
it("зміна прав прибирає рухи з екрана, доки їх не прочитано наново", async () => {
  const card = await opened(true)
  await card.press("movements.title")
  expect(card.table("Stock")).toContain("5.000")
  // Відповідь на нове читання рухів затримано: картка вже прочитана наново.
  card.fake.hold = ({ register }) => register !== undefined
  await act(() => serverEvents(card.runtime).rightsReissued())
  expect(card.fake.pending).not.toHaveLength(0)
  expect(card.table("Stock")).toContain("Stock of goods")
  expect(card.table("Stock")).not.toContain("5.000")
})

it("ширина колонки рухів міняється й лишається після перечитування", async () => {
  const card = await opened(true)
  await card.press("movements.title")
  const region = document.querySelector(`[data-movements="${STOCK_NAME}"]`)!
  const head = region.querySelector<HTMLElement>('[role="columnheader"]')!
  const width = () =>
    region
      .querySelector<HTMLElement>('[role="grid"]')!
      .style.getPropertyValue(`--column-width-${head.dataset.column}`)
  const shown = mockShownWidths()
  onTestFinished(() => shown.mockRestore())
  fireEvent.keyDown(head.querySelector('[role="separator"]')!, {
    key: "ArrowRight",
    shiftKey: true,
  })
  expect(width()).toBe("240px")
  await act(() =>
    serverEvents(card.runtime).foreignChange(TASK, K, { title: "other" })
  )
  await flush()
  expect(card.reads()).toBe(2)
  expect(width()).toBe("240px")
})
