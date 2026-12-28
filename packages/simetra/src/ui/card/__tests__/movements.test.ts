// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, beforeAll, expect, it } from "vitest"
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
import { NavigationProvider } from "../../navigation"
import { PRICES, SALES, STOCK } from "../../result/__tests__/movements.support"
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

async function opened(posted: boolean) {
  const objects = POSTING_OBJECTS.map((o) => ({
    ...o,
    rights: catalogRights({
      actions: ACTIONS.map((action) => ({
        action,
        extents: [{ form: "any" as const }],
      })),
    }),
  }))
  const registers = [STOCK, SALES, PRICES]
  const fake = createFakeSource({ objects, registers, epoch: "e".repeat(64) })
  fake.insert(TASK, taskValues(1, { posted, deletionMark: false }))
  fake.setRegisterRows(STOCK_NAME, "movements", [movement("5")])
  fake.setRegisterRows("InformationRegister.Prices", "movements", [
    movement("42"),
  ])
  const rights = ACTIONS.map((action) => readRow(S, { action }))
  grant(fake, snapshotOf([...rights, readRow(S, { object: "organization" })]))
  const catalog = { ...testCatalog(objects), registers }
  const { runtime } = createTestRuntime({ fake, catalog })
  runtimes.push(runtime)
  const adapter = {
    openCard: () => {},
    list: () => undefined,
    newCard: () => undefined,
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
  const places = (place: string) =>
    [
      ...document.querySelectorAll(
        `[data-movements="${STOCK_NAME}"] [data-row-key] [data-narrow="${place}"]`
      ),
    ].map((cell) => cell.textContent)
  expect(places("lead")).toHaveLength(1)
  expect(places("value")[0]).toContain("5")
})

it("показує й записи регістра відомостей, який пише документ", async () => {
  const card = await opened(true)
  await card.press("movements.title")
  const prices = document.querySelector(
    '[data-movements="InformationRegister.Prices"]'
  )?.textContent
  expect(prices).toContain("42.000")
  expect(prices).not.toContain(en["movements.receipt"])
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

const manyMovements = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    ...movement("5"),
    lineNumber: i + 1,
  }))

/** Живий регіон під таблицею рухів. */
const said = () =>
  document.querySelector(`[data-movements="${STOCK_NAME}"] > [role="status"]`)

it("«Показати ще» лишає фокус на кнопці, а нову кількість каже живий регіон", async () => {
  const card = await opened(true)
  card.fake.setRegisterRows(STOCK_NAME, "movements", manyMovements(450))
  await card.press("movements.title")
  // Регіон стоїть ще порожнім: інакше диктор зміни не скаже.
  const region = said()
  expect(region?.textContent).toBe("")
  const button = card.button("result.more")!
  button.focus()
  card.fake.hold = ({ register }) => register !== undefined
  await act(async () => void fireEvent.click(button))
  expect(document.activeElement).toBe(button)
  card.fake.hold = undefined
  await act(async () => card.fake.take().answer())
  await flush()
  expect(document.activeElement).toBe(button)
  expect(said()).toBe(region)
  expect(region!.textContent).toBe("Rows shown: 400")
})

it("межу називає з числом показаних, а кнопки тоді немає", async () => {
  const card = await opened(true)
  card.fake.setRegisterRows(STOCK_NAME, "movements", manyMovements(250))
  card.fake.responseRows = 150
  await card.press("movements.title")
  expect(said()?.textContent).toBe(
    "150 records are shown, which is the limit. Narrow the filter."
  )
  expect(card.button("result.more")).toBeUndefined()
})

it("«Показати ще» дочитує рухи і зникає, коли показано всі", async () => {
  const card = await opened(true)
  card.fake.setRegisterRows(
    STOCK_NAME,
    "movements",
    Array.from({ length: 250 }, (_, i) => ({
      ...movement("5"),
      lineNumber: i + 1,
    }))
  )
  await card.press("movements.title")
  const rows = () =>
    document
      .querySelector(`[data-movements="${STOCK_NAME}"] [aria-rowcount]`)
      ?.getAttribute("aria-rowcount")
  // Рядок шапки теж у лічбі.
  expect(rows()).toBe("201")
  await card.press("result.more")
  expect(rows()).toBe("251")
  expect(document.body.textContent).not.toContain(en["result.more"])
})
