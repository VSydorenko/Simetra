// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { createElement, type ReactNode } from "react"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import type { DataRuntime } from "simetra/data"
import { DataRuntimeProvider, type RowView } from "simetra/data/react"
import { en } from "simetra/ui/model"
import { createRuntimeHolder } from "../../../data/runtime/holder"
import {
  OBJECTS,
  S,
  TASK,
  key,
  seed,
  settle,
  task,
} from "../../../data/store/__tests__/core-support"
import { T } from "../../../data/store/__tests__/rights-support"
import { createFakeSource } from "../../../data/store/testing/fake-source"
import { serverEvents } from "../../../data/store/testing/server-events"
import {
  createTestRuntime,
  testCatalog,
} from "../../../data/store/testing/test-runtime"
import {
  newPress,
  pressEscape,
  settleFocus,
} from "../../__tests__/dialog.support"
import { HostWindow } from "../../card/host-window"
import { CatalogProvider } from "../../catalog"
import { MessagesProvider } from "../../messages"
import { NavigationProvider } from "../../navigation"
import { SelectedScopeProvider } from "../../selected-scope"
import { ListHost } from "../list-host"
import { PickWindow, type PickWindowProps } from "../pick-window"

// Список у режимі вибору: рядок віддає ключ, і більше не стається нічого.

// jsdom не має розкладки: без висоти області віртуалізатор не малює рядків.
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get: () => 600,
  })
})

const runtimes: DataRuntime[] = []
afterEach(() => {
  cleanup()
  newPress()
  for (const runtime of runtimes.splice(0)) runtime.dispose()
})
const flush = () => act(async () => void (await settle()))

const CLOSED = "It is closed."
/** Рядок із назвою `closed` вибрати не можна. */
const refusal = (row: RowView) =>
  row.state !== "hidden" &&
  row.state !== "removed" &&
  String(row.values.title).startsWith("closed")
    ? CLOSED
    : undefined

async function opened(
  options: {
    pick?: Partial<PickWindowProps>
    search?: boolean
    route?: boolean
    /** Список поза вікном, без вибору. */
    beside?: boolean
  } = {}
) {
  const objects = OBJECTS.map((o) =>
    o.id === task.id
      ? {
          ...o,
          operationFacts: { create: { right: "create" as const } },
          ...(options.search === false
            ? {}
            : {
                search: { fields: ["title"], mode: "startsWith" as const },
              }),
        }
      : o
  )
  const fake = createFakeSource({ objects })
  seed(fake, 1, 4)
  const made = createTestRuntime({ fake, catalog: testCatalog(objects) })
  runtimes.push(made.runtime)
  fake.edit(TASK, key(3), { title: "closed 3" })
  fake.edit(TASK, key(4), { title: "closed 4" })
  const onPick = vi.fn()
  const onCreate = vi.fn()
  const onClose = vi.fn()
  const openCard = vi.fn()
  const newCard = vi.fn()
  const holder = createRuntimeHolder(made.runtime)
  let leaving = false
  const tree = (children?: ReactNode) =>
    createElement(
      MessagesProvider,
      { locale: "en" },
      createElement(
        CatalogProvider,
        { catalog: made.catalog },
        createElement(
          // Рядки — скоупу S: вибір застосунку вікна не звужує.
          SelectedScopeProvider,
          { value: { org: T } },
          createElement(
            NavigationProvider,
            {
              adapter: {
                openCard,
                list: () => undefined,
                newCard: () => (options.route === false ? undefined : newCard),
                useExitGuard: () => {},
                leave: (proceed: () => void) => proceed(),
                openReport: () => undefined,
                useLeaving: () => leaving,
              },
            },
            createElement(
              DataRuntimeProvider,
              { holder },
              options.beside ? createElement(ListHost, { object: TASK }) : null,
              createElement(
                PickWindow,
                {
                  object: TASK,
                  current: key(2),
                  onPick,
                  refusal,
                  onCreate,
                  scope: S,
                  onClose,
                  ...options.pick,
                },
                children
              )
            )
          )
        )
      )
    )
  const view = render(tree())
  await flush()
  await settleFocus()
  const c = document.querySelector<HTMLElement>('[role="dialog"]')!
  const status = () => c.querySelector('[data-status="status"]')!
  return {
    c,
    fake,
    events: serverEvents(made.runtime),
    ...{ onPick, onCreate, onClose, openCard, newCard, status },
    row: (n: number) =>
      c.querySelector<HTMLElement>(`[data-row-key="${key(n)}"] [role="row"]`)!,
    titles: () =>
      [...c.querySelectorAll('[data-row-key] [data-field="title"]')].map(
        (cell) => cell.textContent
      ),
    input: () => c.querySelector<HTMLInputElement>('[role="search"] input')!,
    create: () => c.querySelector<HTMLElement>('[data-action="create"]'),
    over: (children: ReactNode) => view.rerender(tree(children)),
    /** Сторінку покидають, або «Назад» її повернуло. */
    leaving(next: boolean) {
      leaving = next
      view.rerender(tree())
    },
  }
}

describe("рядок у режимі вибору", () => {
  it.each<[string, (row: HTMLElement) => void]>([
    ["натиск", (row) => fireEvent.click(row)],
    ["натиск із Ctrl", (row) => fireEvent.click(row, { ctrlKey: true })],
    ["натиск із Cmd", (row) => fireEvent.click(row, { metaKey: true })],
    ["Enter", (row) => fireEvent.keyDown(row, { key: "Enter" })],
    [
      "Ctrl+Enter",
      (row) => fireEvent.keyDown(row, { key: "Enter", ctrlKey: true }),
    ],
  ])("%s віддає ключ, а картки не відкриває", async (_, press) => {
    const o = await opened()
    const address = window.location.href
    act(() => press(o.row(1)))
    expect(o.onPick.mock.calls).toEqual([[key(1)]])
    expect(o.openCard).not.toHaveBeenCalled()
    expect(window.location.href).toBe(address)
  })

  it("другий натиск подвійного рядка не вибирає", async () => {
    const o = await opened()
    // Перший припав на пункт поля, що й відкрив вікно.
    act(() => void fireEvent.click(o.row(1), { detail: 2 }))
    expect(o.onPick).not.toHaveBeenCalled()
    act(() => void fireEvent.click(o.row(1), { detail: 1 }))
    expect(o.onPick.mock.calls).toEqual([[key(1)]])
  })

  it("поточний рядок вибрано, решту — ні; звичайний список вибору не каже", async () => {
    const o = await opened({ beside: true })
    expect(
      [1, 2, 3].map((n) => o.row(n).getAttribute("aria-selected"))
    ).toEqual(["false", "true", "false"])
    const list = [...document.querySelectorAll('[data-region="list"]')].find(
      (one) => !o.c.contains(one)
    )!
    expect(list.querySelector('[role="grid"]')).not.toBeNull()
    expect(list.querySelector("[aria-selected]")).toBeNull()
  })

  it("непридатний: ключа немає, причину каже смуга стану; інший рядок — вона звучить знову", async () => {
    const o = await opened()
    expect(o.status().textContent).toBe("")
    act(() => void fireEvent.click(o.row(3)))
    expect(o.status().getAttribute("aria-live")).toBe("polite")
    expect(o.status().textContent).toBe(CLOSED)
    // Другого живого регіону стану список не заводить.
    expect(o.c.querySelectorAll("[aria-live]")).toHaveLength(2)
    const said = o.status().querySelector('[data-hint="not-pickable"]')
    act(() => void fireEvent.keyDown(o.row(4), { key: "Enter" }))
    expect(o.status().textContent).toBe(CLOSED)
    expect(o.status().querySelector('[data-hint="not-pickable"]')).not.toBe(
      said
    )
    expect(o.onPick).not.toHaveBeenCalled()
    act(() => void fireEvent.click(o.row(1)))
    expect(o.onPick.mock.calls).toEqual([[key(1)]])
  })

  it("наступна дія зі списком знімає причину", async () => {
    const o = await opened()
    act(() => void fireEvent.click(o.row(3)))
    expect(o.status().textContent).toBe(CLOSED)
    act(
      () =>
        void fireEvent.click(o.c.querySelector('[data-column="title"] button')!)
    )
    await flush()
    // Рядок лишився у вибірці: причину зняла дія, а не його відсутність.
    expect(o.row(3)).not.toBeNull()
    expect(o.status().textContent).toBe("")
  })

  it("рядок судять у мить натиску; став придатним — причина зникає", async () => {
    const o = await opened()
    act(() => void fireEvent.click(o.row(3)))
    o.fake.edit(TASK, key(3), { title: "open" })
    await act(() => o.events.rowStale(TASK, key(3)))
    await flush()
    expect(o.titles()).toContain("open")
    expect(o.status().textContent).toBe("")
    act(() => void fireEvent.click(o.row(3)))
    expect(o.onPick.mock.calls).toEqual([[key(3)]])
  })
})

describe("вікно вибору", () => {
  it("рядки всіх скоупів, висота вікна й жодної назви вкладки", async () => {
    document.title = "Document"
    const o = await opened()
    expect(o.titles()).toHaveLength(4)
    expect(
      o.c.querySelector('[data-region="list"]')!.parentElement!.className
    ).toBe("simetra-dialog__body")
    expect(o.c.querySelector('[data-region="list"]')!.classList).toContain(
      "simetra-list--page"
    )
    expect(document.title).toBe("Document")
  })

  it("відкривається з текстом пошуку; «Створити» віддає те, що стоїть у полі зараз", async () => {
    const o = await opened({ pick: { text: "closed" } })
    expect(o.input().value).toBe("closed")
    expect(o.titles()).toEqual(["closed 3", "closed 4"])
    act(() => void fireEvent.click(o.create()!))
    // Пауза набору ще не минула: список про «bolt» не знає.
    fireEvent.change(o.input(), { target: { value: "bolt " } })
    act(() => void fireEvent.click(o.create()!))
    expect(o.onCreate.mock.calls).toEqual([["closed"], ["bolt"]])
    expect(o.newCard).not.toHaveBeenCalled()
  })

  it("об'єкт без пошуку: початкового тексту немає ні в умові, ні серед відкинутого", async () => {
    const o = await opened({ search: false, pick: { text: "closed" } })
    expect(o.titles()).toHaveLength(4)
    expect(o.c.textContent).not.toContain(en["filter.dropped"])
    act(() => void fireEvent.click(o.create()!))
    expect(o.onCreate.mock.calls).toEqual([[""]])
  })

  it("«Створити» за чинним правилом: без скоупу вимкнене, без маршруту чи дії викликача його немає", async () => {
    const noScope = await opened({ pick: { scope: undefined } })
    expect(noScope.create()!.getAttribute("aria-disabled")).toBe("true")
    act(() => void fireEvent.click(noScope.create()!))
    expect(noScope.onCreate).not.toHaveBeenCalled()
    cleanup()
    expect((await opened({ route: false })).create()).toBeNull()
    cleanup()
    expect(
      (await opened({ pick: { onCreate: undefined } })).create()
    ).toBeNull()
  })

  it("Esc закриває лише верхнє вікно", async () => {
    const o = await opened()
    const onClose = vi.fn()
    o.over(createElement(HostWindow, { label: "Over", onClose }))
    await settleFocus()
    act(pressEscape)
    expect(onClose).toHaveBeenCalledOnce()
    expect(o.onClose).not.toHaveBeenCalled()
    o.over(null)
    await settleFocus()
    act(pressEscape)
    expect(o.onClose).toHaveBeenCalledOnce()
  })

  it("сторінку покидають — список натисків не бере; «Назад» вертає живий", async () => {
    const o = await opened({ beside: true })
    const inert = () => o.row(1).closest("[inert]")
    expect(inert()).toBeNull()
    o.leaving(true)
    expect(inert()).not.toBeNull()
    expect(o.create()!.closest("[inert]")).not.toBeNull()
    // Живий регіон стану й «Закрити» — поза міткою, список поза вікном теж.
    expect(o.status().closest("[inert]")).toBeNull()
    const grids = [...document.querySelectorAll('[role="grid"]')]
    expect(
      grids.map((one) => [o.c.contains(one), one.closest("[inert]") !== null])
    ).toEqual([
      [false, false],
      [true, true],
    ])
    // `fireEvent` натискає й під `inert`: рядок мовчить і тоді.
    act(() => void fireEvent.click(o.row(1)))
    act(() => void fireEvent.keyDown(o.row(1), { key: "Enter" }))
    expect(o.onPick).not.toHaveBeenCalled()
    o.leaving(false)
    expect(inert()).toBeNull()
    act(() => void fireEvent.click(o.row(1)))
    expect(o.onPick.mock.calls).toEqual([[key(1)]])
  })

  it("назва вікна — назва об'єкта", async () => {
    const o = await opened()
    expect(o.c.getAttribute("aria-label")).toBe("Task")
    expect(
      o.c.querySelector(`[aria-label="${en["action.close"]}"]`)
    ).not.toBeNull()
  })
})
