// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest"
import { createDataRuntime, type DataRuntime } from "simetra/data"
import { DataRuntimeProvider } from "simetra/data/react"
import type {
  CatalogEntryReport,
  CatalogFormElement,
  ClientCatalog,
  WireReportRequest,
} from "simetra/model"
import { en } from "simetra/ui/model"
import { failed, ok } from "../../../data/__tests__/support"
import { createRuntimeHolder } from "../../../data/runtime/holder"
import {
  OBJECTS,
  S,
  TASK,
  key,
  settle,
  task,
  taskValues,
} from "../../../data/store/__tests__/core-support"
import { withPeriods } from "../../../model/runtime/__tests__/entries"
import { named } from "../../../data/store/__tests__/result-support"
import {
  grant,
  readRow,
  snapshotOf,
} from "../../../data/store/__tests__/rights-support"
import { createFakeSource } from "../../../data/store/testing/fake-source"
import {
  createTestRuntime,
  testCatalog,
} from "../../../data/store/testing/test-runtime"
import {
  RECORDER_ID,
  catalogEntry,
} from "../../../model/runtime/__tests__/entries"
import { CatalogProvider } from "../../catalog"
import { MessagesProvider } from "../../messages"
import { NavigationProvider } from "../../navigation"
import { DeviceSettingsProvider } from "../../settings/device-settings"
import { CardHost } from "../card-host"
import { CREATE_RIGHTS } from "./new-card.support"

/*
 * Звіт на картці завдання над справжнім ядром: чиї числа надіслано й показано,
 * коли їх немає і коли звіт формує себе сам.
 */

const id = (n: number) => `00000000-0000-4000-8000-${`${n}`.padStart(12, "0")}`
const FIELD = id(702)
const OTHER = id(703)
const variant = (n: number, name: string, filters?: object[]) => ({
  ...{ id: id(n), name, title: { en: name } },
  period: { named: "thisMonth" as const },
  parts: [{ rows: [{ groups: [{ field: OTHER }] }] }],
  ...{ measures: [id(704)], screen: [FIELD, OTHER], format: [] },
  view: { palette: "blue", layout: "steps", total: "bottom" } as const,
  ...(filters && { filters }),
})
const EMPTY = { where: { attribute: OTHER, op: "isNull" } }
const REPORT = {
  ...{ id: id(700), name: "Flow", kindLabel: "flow", title: { en: "Flow" } },
  ...{ readHash: "a".repeat(64), quickSettings: "panel" },
  sources: [{ id: id(701), name: "stock", register: named.id }],
  fields: [
    { id: FIELD, name: "task", title: { en: "Task" } },
    { id: OTHER, name: "lineNumber", title: { en: "Line" } },
  ].map((field) => ({
    ...field,
    from: [{ source: id(701), attribute: field.name }],
  })),
  measures: [
    { id: id(704), name: "one", formula: { type: "number", value: "1" } },
  ],
  variants: [variant(710, "First"), variant(711, "Second", [EMPTY])],
} as CatalogEntryReport

const TITLE: CatalogFormElement = {
  type: "field",
  attribute: id(111),
  movable: true,
}
const FLOW: CatalogFormElement = {
  ...{ type: "report", id: id(600), report: REPORT.id, field: FIELD },
  ...{ variant: id(711), movable: true },
}
const USE = readRow(S, { object: "flow", action: "use" })
const READS = ["task", "organization"].map((object) => readRow(S, { object }))
const mine = (n: number) => ({
  where: { attribute: FIELD, op: "eq", value: key(n) },
})

/** Одне число — номер запису, за яким просили. */
const formed = ({ settings }: WireReportRequest) => {
  const [held] = settings.filters as [ReturnType<typeof mine>]
  const cell = { value: `${Number(held.where.value.slice(-3))}.00` }
  return ok({
    applied: {
      ...{ report: REPORT.id, readHash: REPORT.readHash, settings },
      ...{ period: { from: null, to: null }, scopes: [] },
      formedAt: "2026-12-27T10:00:00Z",
    },
    parts: [
      {
        columns: [{ id: "c", block: 0, measure: id(704), path: [] }],
        rows: [
          {
            ...{ block: 0, level: 1, cells: [cell] },
            key: [{ field: OTHER, value: { type: "value", value: "W" } }],
          },
          { block: 0, level: 0, key: [], cells: [cell] },
        ],
      },
    ],
  })
}

const runtimes: DataRuntime[] = []
beforeAll(() => {
  // jsdom розкладки не має, а рядки малює віртуалізатор.
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get: () => 600,
  })
})
beforeEach(() => localStorage.clear())
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  for (const runtime of runtimes.splice(0)) runtime.dispose()
})
const flush = () => act(async () => void (await settle()))

async function opened(rights = [...READS, USE], isNamed = true) {
  const objects = OBJECTS.map((one) => ({
    ...one,
    rights: CREATE_RIGHTS,
    ...(isNamed ? { presentation: { attribute: "title" } } : {}),
  }))
  const fake = createFakeSource({ objects, epoch: "e".repeat(64) })
  for (const n of [1, 2]) fake.insert(TASK, taskValues(n, { title: `t${n}` }))
  grant(fake, snapshotOf(rights))
  const parts = { registers: [withPeriods(named)], reports: [REPORT] }
  const catalog = {
    ...{ ...testCatalog(objects), ...parts },
    interface: {
      objects: [
        {
          id: task.id,
          form: {
            ...{ arrangement: "auto", threshold: 4, customizable: true },
            elements: [TITLE, FLOW],
          },
        },
      ],
    },
  } as unknown as ClientCatalog
  const sent: WireReportRequest[] = []
  let refused = false
  // Параметр `recorder` регістра вимагає документа в каталозі рантайму.
  const document = { id: RECORDER_ID, kind: "Document", name: "Doc" } as const
  const plain = {
    ...{ ...testCatalog(objects), ...parts },
    objects: [...objects, catalogEntry({ ...document, kindLabel: "doc" })],
  }
  const { runtime } = createTestRuntime({
    fake,
    catalog: plain,
    create: (options) =>
      createDataRuntime({
        ...{ ...options, catalog: plain },
        transport: async (body, ...rest) => {
          const { request } = body
          if (request.type !== "report") return options.transport(body, ...rest)
          sent.push(request as WireReportRequest)
          return refused
            ? failed({ code: "command.timeout" })
            : formed(request as WireReportRequest)
        },
      }),
  })
  runtimes.push(runtime)
  const adapter = {
    ...{
      openCard: () => {},
      list: () => undefined,
      newCard: () => undefined,
      openReport: () => undefined,
    },
    ...{ useExitGuard: () => {}, leave: (go: () => void) => go() },
    useLeaving: () => false,
  }
  const holder = createRuntimeHolder(runtime)
  const tree = (n: number) =>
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
            { holder },
            createElement(
              DeviceSettingsProvider,
              null,
              createElement(CardHost, { object: TASK, id: key(n) })
            )
          )
        )
      )
    )
  const view = render(tree(1))
  await flush()
  const report = () =>
    view.container.querySelector<HTMLElement>(
      '[role="tabpanel"]:not([hidden]) [data-region="report"]'
    )
  return {
    ...{ fake, sent, report },
    refuse: () => {
      refused = true
    },
    filters: () => sent.map(({ settings }) => settings.filters),
    tabs: () => screen.queryAllByRole("tab").map((tab) => tab.textContent),
    /** Чиї числа видно: число дорівнює номеру запису. */
    shown: () =>
      [
        ...(report()?.querySelectorAll("[data-row-key] [data-place]") ?? []),
      ].map((cell) => cell.textContent),
    go: async (name: string) => {
      act(() => void fireEvent.click(screen.getByRole("tab", { name })))
      await flush()
    },
    card: async (n: number) => {
      view.rerender(tree(n))
      await flush()
    },
    press: async (action: string) => {
      fireEvent.click(report()!.querySelector(`[data-action="${action}"]`)!)
      await flush()
    },
    choose: async (variant: string) => {
      fireEvent.click(
        report()!.querySelector(`[data-variant-id="${variant}"]`)!
      )
      await flush()
    },
    grant: async (rights: typeof READS) => {
      grant(fake, snapshotOf(rights))
      // Два повернення на вкладку поспіль ядро зливає в одне.
      await act(async () => void (await vi.advanceTimersByTimeAsync(5_000)))
      act(() => {
        runtime.suspend()
        runtime.resume()
      })
      await flush()
    },
  }
}

it("the tab forms the numbers of its record once, when it is opened", async () => {
  const o = await opened()
  expect(o.tabs()).toEqual([en["card.main"], "Flow"])
  expect(o.sent).toEqual([])
  await o.go("Flow")
  expect(o.filters()).toEqual([[mine(1), EMPTY]])
  expect(o.sent[0]!.settings.variant).toBe(id(711))
  expect(o.shown()).toContain("1.00")
  expect(o.report()!.querySelector('[data-action="settings"]')).not.toBeNull()
  await o.go(en["card.main"])
  await o.go("Flow")
  expect(o.shown()).toContain("1.00")
  expect(o.sent).toHaveLength(1)
})

it("the record is said beside the period and over the numbers, and cannot be taken off", async () => {
  const o = await opened()
  await o.go("Flow")
  const held = o.report()!.querySelector("[data-fixed]")!
  expect(held.textContent).toBe(`Taskt1${en["report.fixed"]}`)
  expect(held.querySelector("input, button")).toBeNull()
  // Поле стоїть у `screen` варіанта, а другого рядка для нього немає.
  expect(o.report()!.querySelector(`[data-field-id="${FIELD}"]`)).toBeNull()
  expect(o.report()!.querySelector("dl")!.textContent).toContain(
    "FilterTask equals t1 and Line is empty"
  )
})

// Ціль без назви для пошуку в формі не вибрати, а закріплене лише показують.
it("a record that cannot be picked by typing is said too", async () => {
  const o = await opened([...READS, USE], false)
  await o.go("Flow")
  expect(o.report()!.querySelector("[data-fixed]")!.textContent).toContain(
    en["report.fixed"]
  )
  expect(o.report()!.querySelector(`[data-field-id="${FIELD}"]`)).toBeNull()
})

it("after a refusal a changed period waits for «Form»", async () => {
  const o = await opened()
  o.refuse()
  await o.go("Flow")
  expect(o.report()!.dataset.status).toBe("failed")
  // Відбір варіанта вимкнено: відмова була про попередні налаштування.
  fireEvent.click(
    o.report()!.querySelector(`[data-field-id="${OTHER}"] input`)!
  )
  await flush()
  expect(o.report()!.dataset.status).toBe("idle")
  expect(o.sent).toHaveLength(1)
})

it("another variant keeps the record and is not «Changed»", async () => {
  const o = await opened()
  await o.go("Flow")
  await o.choose(id(710))
  expect(o.filters()[1]).toEqual([mine(1)])
  expect(o.report()!.textContent).not.toContain(en["report.changedVariant"])
})

it("the card of another record never shows the numbers of this one", async () => {
  const o = await opened()
  await o.go("Flow")
  expect(o.shown()).toContain("1.00")
  await o.card(2)
  await o.go("Flow")
  expect(o.shown()).toContain("2.00")
  expect(o.shown()).not.toContain("1.00")
  expect(o.filters()).toEqual([
    [mine(1), EMPTY],
    [mine(2), EMPTY],
  ])
  await o.card(1)
  await o.go("Flow")
  expect(o.shown()).toContain("1.00")
  expect(o.sent).toHaveLength(2)
})

it("without the right there is neither the tab nor a request; a lost one takes both away", async () => {
  const without = await opened(READS)
  expect(without.tabs()).toEqual([])
  expect(without.sent).toEqual([])
  cleanup()
  vi.useFakeTimers()
  const o = await opened()
  await o.go("Flow")
  await o.grant(READS)
  expect(o.report()).toBeNull()
  // Право вернулось, а числа — ні: формує їх лише людина.
  await o.grant([...READS, USE])
  await o.go("Flow")
  expect(o.shown()).toEqual([])
  expect(o.report()!.dataset.status).toBe("cleared")
  expect(o.sent).toHaveLength(1)
  await o.press("form")
  expect(o.sent).toHaveLength(2)
})
