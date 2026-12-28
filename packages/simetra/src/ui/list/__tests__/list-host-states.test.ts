// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { createElement, Profiler } from "react"
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"
import type { RowView, UseRowsResult } from "simetra/data/react"
import { DataRuntimeProvider } from "simetra/data/react"
import { en } from "simetra/ui/model"
import { createRuntimeHolder } from "../../../data/runtime/holder"
import type { DataRuntime } from "../../../data/runtime/runtime"
import {
  OBJECTS,
  ORG,
  S,
  TASK,
  key,
  seed,
  settle,
} from "../../../data/store/__tests__/core-support"
import { createFakeSource } from "../../../data/store/testing/fake-source"
import { serverEvents } from "../../../data/store/testing/server-events"
import {
  createTestRuntime,
  testCatalog,
} from "../../../data/store/testing/test-runtime"
import { catalogRights } from "../../../model/runtime/__tests__/entries"
import { CatalogProvider } from "../../catalog"
import { NavigationProvider } from "../../navigation"
import { ListHost } from "../list-host"

/*
 * Інваріанти показу схованого: скелетон і порожній стан не стоять поруч зі
 * значеннями попереднього вигляду, `purged` не лишає рядків, а комірка
 * схованого рядка не має ні тексту відмови, ні її коду. Кадр — увесь
 * `document.body` з атрибутами на кожен commit, і кожен доказ спершу показує
 * секрет.
 */

// Стани, яких справжнє ядро не дає разом (виняток безпеки над живими рядками,
// відмова на схованому), накладаються на справжню відповідь `useRows`.
type Patch = Omit<Partial<UseRowsResult>, "rows"> & {
  rows?: (rows: readonly RowView[]) => readonly RowView[]
}
const patch = vi.hoisted(() => ({ current: {} as Patch }))
vi.mock("simetra/data/react", async (original) => {
  const actual = await original<typeof import("simetra/data/react")>()
  return {
    ...actual,
    useRows: (input: Parameters<typeof actual.useRows>[0]): UseRowsResult => {
      const real = actual.useRows(input)
      const { rows, ...rest } = patch.current
      return { ...real, ...rest, rows: rows ? rows(real.rows) : real.rows }
    },
  }
})

// jsdom не має розкладки: без висоти області віртуалізатор не малює рядків.
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get(this: Element) {
      return Number.parseFloat(getComputedStyle(this).height) || 0
    },
  })
})

const runtimes: DataRuntime[] = []
beforeEach(() => {
  patch.current = {}
})
afterEach(() => {
  cleanup()
  for (const runtime of runtimes.splice(0)) runtime.dispose()
})

const flush = () => act(async () => void (await settle()))

async function open(count = 3) {
  const objects = OBJECTS.map((o) => ({ ...o, rights: catalogRights() }))
  const fake = createFakeSource({ objects })
  seed(fake, 1, count)
  fake.insert(ORG, { ref: S })
  const { runtime, catalog } = createTestRuntime({
    fake,
    catalog: testCatalog(objects),
  })
  runtimes.push(runtime)
  const holder = createRuntimeHolder(runtime)
  const nav = {
    openCard: vi.fn(),
    list: vi.fn(),
    newCard: () => undefined,
    openReport: () => undefined,
    useExitGuard: () => {},
    leave: (proceed: () => void) => proceed(),
    useLeaving: () => false,
  }
  const frames: string[] = []
  const ui = (object: string) =>
    createElement(
      Profiler,
      { id: "list", onRender: () => frames.push(document.body.innerHTML) },
      createElement(
        CatalogProvider,
        { catalog },
        createElement(
          NavigationProvider,
          { adapter: nav },
          createElement(
            DataRuntimeProvider,
            { holder },
            createElement(ListHost, { object })
          )
        )
      )
    )
  const view = render(ui(TASK))
  await flush()
  const c = view.container
  const slot = (n: number) =>
    c.querySelector<HTMLElement>(`[data-row-key="${key(n)}"]`)
  return {
    c,
    nav,
    fake,
    holder,
    events: serverEvents(runtime),
    /** Кадри після цієї миті: кожен commit і те, що стоїть зараз. */
    record() {
      const from = frames.length
      return () => {
        expect(frames.length).toBeGreaterThan(from)
        return [...frames.slice(from), document.body.innerHTML]
      }
    },
    show: (next: Patch, object = TASK) => {
      patch.current = next
      view.rerender(ui(object))
    },
    slot,
    row: (n: number) => slot(n)!.querySelector<HTMLElement>("[role=row]")!,
    press: (n: number, label: string) => {
      const button = [...slot(n)!.querySelectorAll("button")].find(
        (b) => b.textContent === label
      )!
      button.focus()
      expect(document.activeElement).toBe(button)
      fireEvent.click(button)
    },
    grid: c.querySelector<HTMLElement>("[role=grid]")!,
    polite: c.querySelector("[data-status=status]")!,
    hasEmpty: () => c.innerHTML.includes(en["state.emptyList"]),
    hasSkeleton: () => c.querySelector("[data-loading=list]") !== null,
    rowCount: () => c.querySelectorAll("[data-row-key]").length,
  }
}

const withState = (n: number, state: string, more: object = {}) =>
  ((rows) =>
    rows.map((row) =>
      row.key === key(n)
        ? ({
            ...row,
            state,
            mutation: { id: "m1", state, error: { code: "secret.code" } },
            ...more,
          } as unknown as RowView)
        : row
    )) satisfies Patch["rows"]

describe("скелетон, порожньо й виняток безпеки", () => {
  it.each([
    ["loading", { status: "loading" }, "skeleton"],
    ["ready", { status: "ready" }, "empty"],
    ["refreshing", { status: "refreshing" }, "empty"],
    ["ready, край не досягнуто", { status: "ready", atEnd: false }, "list"],
    [
      "error",
      { status: "error", error: { code: "command.unavailable" } },
      "list",
    ],
    ["purged", { status: "purged", reason: "signed-out" }, "list"],
  ] as const)(
    "без рядків, %s: стоїть лише належне",
    async (_n, state, body) => {
      const o = await open()
      expect(document.body.innerHTML).toContain("t1")
      const frames = o.record()
      o.show({ ...state, rows: () => [] })
      expect({
        skeleton: o.hasSkeleton(),
        empty: o.hasEmpty(),
        list: o.c.querySelector("[data-scroll]") !== null,
      }).toEqual({
        skeleton: body === "skeleton",
        empty: body === "empty",
        list: body === "list",
      })
      // Значення попереднього вигляду зникли в тому самому кадрі.
      for (const frame of frames()) expect(frame).not.toContain("t1")
    }
  )

  it("purged над живими рядками не лишає жодного", async () => {
    const o = await open()
    expect(document.body.innerHTML).toContain("t1")
    const frames = o.record()
    o.show({ status: "purged", reason: "signed-out" })
    expect(o.rowCount()).toBe(0)
    for (const frame of frames()) expect(frame).not.toContain("t1")
  })

  it("інший об'єкт: під скелетоном немає значень попереднього", async () => {
    const o = await open()
    expect(document.body.innerHTML).toContain("t1")
    o.fake.hold = () => true
    const frames = o.record()
    o.show({}, ORG)
    await flush()
    expect(o.hasSkeleton()).toBe(true)
    for (const frame of frames()) expect(frame).not.toContain("t1")
    o.fake.hold = undefined
    act(() => o.fake.deliverAll())
    await flush()
    expect(o.hasSkeleton()).toBe(false)
    expect(o.rowCount()).toBe(1)
  })

  it("останній рядок прибрано: порожній стан не застає рядків", async () => {
    const o = await open(1)
    await act(() => o.events.rowRemoved(TASK, key(1)))
    expect(o.hasEmpty()).toBe(false)
    const frames = o.record()
    o.press(1, en["action.remove"])
    await flush()
    expect(o.hasEmpty()).toBe(true)
    for (const frame of frames())
      expect(
        frame.includes(en["state.emptyList"]) && frame.includes("data-row-key")
      ).toBe(false)
  })

  // Саму висоту доводить браузер: `theme.spec.ts` шаблону.
  it("розмітка не дає панелі власного розміру в жодному стані", async () => {
    const o = await open()
    const panel = o.c.querySelector<HTMLElement>("[data-region=panel]")!
    for (const state of [
      {},
      { status: "loading" },
      { status: "error", error: { code: "command.unavailable" } },
      { status: "purged", reason: "signed-out" },
      { needsRefresh: true, hasNewRows: true, isStale: true },
    ] as const) {
      o.show(state)
      expect(panel.isConnected).toBe(true)
      expect(panel.className).toBe("simetra-list__panel")
      expect(panel.getAttribute("style")).toBeNull()
    }
  })
})

describe("схований рядок", () => {
  it("комірка не має ні тексту відмови, ні data-error, хоч мутація лишилась", async () => {
    const o = await open()
    o.show({ rows: withState(1, "failed") })
    expect(o.slot(1)!.innerHTML).toContain('data-error="secret.code"')
    expect(o.slot(1)!.textContent).toContain(en["state.failed"])
    expect(o.slot(1)!.textContent).toContain("t1")
    const frames = o.record()
    // Рядок навмисно несе і значення, і мутацію: показ їх не читає.
    o.show({
      rows: withState(1, "hidden", {
        mutation: {
          id: "m1",
          state: "failed",
          error: { code: "secret.code" },
        },
      }),
    })
    expect(o.slot(1)!.textContent).toBe(en["state.hidden"])
    for (const frame of frames())
      for (const secret of [
        "t1",
        "secret.code",
        "data-error",
        en["state.failed"],
      ])
        expect(frame).not.toContain(secret)
  })
})

describe("ввічливий регіон", () => {
  it("каже число рядків failed і conflict і мовчить, коли воно те саме", async () => {
    const o = await open()
    const label = en["state.problemRows"]
    const changes: MutationRecord[] = []
    const watcher = new MutationObserver((list) => changes.push(...list))
    watcher.observe(o.polite, {
      childList: true,
      characterData: true,
      subtree: true,
    })
    const said = () => {
      const count = changes.length + watcher.takeRecords().length
      changes.length = 0
      return count
    }
    expect(o.polite.textContent).toBe("")
    o.show({ rows: withState(1, "failed") })
    expect(o.polite.textContent).toBe(`${label}: 1`)
    expect(said()).toBeGreaterThan(0)
    // Інший рядок і інший стан, число те саме.
    o.show({ rows: withState(2, "conflict") })
    expect(o.polite.textContent).toBe(`${label}: 1`)
    o.show({ rows: withState(3, "failed") })
    expect(said()).toBe(0)
    o.show({
      rows: (rows) => withState(1, "failed")(withState(2, "conflict")(rows)),
    })
    expect(o.polite.textContent).toBe(`${label}: 2`)
    expect(said()).toBeGreaterThan(0)
    // Сховані, вилучені й ті, що пишуться, — не проблема.
    o.show({
      rows: (rows) => withState(1, "pending")(withState(2, "hidden")(rows)),
    })
    expect(o.polite.textContent).toBe("")
    watcher.disconnect()
  })
})

// У DOM лише вікно рядків, тож число й місце кожного диктору каже розмітка.
describe("розмір і номери сітки", () => {
  const count = (c: Element) =>
    c.querySelector("[role=grid]")!.getAttribute("aria-rowcount")
  const numbers = (c: Element) =>
    [...c.querySelectorAll("[role=grid] [role=row]")].map((row) => [
      row.closest<HTMLElement>("[data-row-key]")?.dataset.rowKey ?? "head",
      Number(row.getAttribute("aria-rowindex")),
    ])

  it("рядок має номер за місцем у даних, а не у вікні", async () => {
    const o = await open(60)
    const scroll = o.c.querySelector<HTMLElement>("[data-scroll]")!
    act(() => {
      scroll.scrollTop = 1200
      fireEvent.scroll(scroll)
    })
    // Заголовок — перший, тож рядок n стоїть під номером n + 1.
    const [head, ...rows] = numbers(o.c)
    expect(head).toEqual(["head", 1])
    expect(rows).toContainEqual([key(31), 32])
    expect(rows).toEqual(
      Array.from({ length: rows.length }, (_, i) => {
        const n = Number(rows[0]![1]) - 1 + i
        return [key(n), n + 1]
      })
    )
    expect(o.slot(1)).toBeNull()
  })

  it("число рядків — із заголовком; -1, доки край не досягнуто", async () => {
    const o = await open()
    expect(count(o.c)).toBe("4")
    for (const edge of [{ atStart: false }, { atEnd: false }]) {
      o.show(edge)
      expect(count(o.c)).toBe("-1")
    }
    o.show({ status: "loading", rows: () => [] })
    expect(count(o.c)).toBe("-1")
  })

  it.each([
    ["hidden", []],
    ["removed", [1]],
  ] as const)(
    "комірки рядка %s мають номери колонок",
    async (state, before) => {
      const o = await open()
      const columns = o.c.querySelectorAll("[role=columnheader]").length
      o.show({ rows: withState(2, state) })
      expect(
        [...o.row(2).querySelectorAll("[role=gridcell]")].map((cell) =>
          Number(cell.getAttribute("aria-colindex"))
        )
      ).toEqual([...before, columns])
    }
  )
})

describe("фокус, чий елемент зник", () => {
  it.each([
    ["середній → наступний", 3, [2], 2, 3],
    ["останній → попередній", 3, [3], 3, 2],
    ["єдиний → список", 1, [1], 1, undefined],
    ["наступного теж не стало → попередній", 3, [2, 3], 2, 1],
  ] as const)("%s", async (_n, count, removed, pressed, target) => {
    const o = await open(count)
    for (const n of removed) await act(() => o.events.rowRemoved(TASK, key(n)))
    o.fake.hold = () => true
    o.press(pressed, en["action.remove"])
    await flush()
    // Поки рядок стоїть, фокус лишається на його кнопці.
    expect(o.slot(pressed)!.contains(document.activeElement)).toBe(true)
    o.fake.hold = undefined
    act(() => o.fake.deliverAll())
    await flush()
    expect(o.slot(pressed)).toBeNull()
    expect(document.activeElement).toBe(
      target === undefined ? o.grid : o.row(target)
    )
  })

  // Перечитування монтує список наново, а тут він той самий: область прокрутки
  // не перехоплює фокуса, який належить сусідові.
  it("рядок зник із даних того самого списку — фокус на наступному", async () => {
    const o = await open()
    o.row(2).focus()
    o.show({ rows: (rows) => rows.filter((row) => row.key !== key(2)) })
    expect(o.slot(2)).toBeNull()
    expect(document.activeElement).toBe(o.row(3))
  })

  // Новий вузол фокус дістав би знову, але диктор прочитав би рядок удруге.
  it("рядок утратив значення — той самий елемент із фокусом", async () => {
    const o = await open()
    const row = o.row(2)
    row.focus()
    o.show({ rows: withState(2, "removed") })
    expect(row.className).toContain("closed")
    expect(o.row(2)).toBe(row)
    expect(document.activeElement).toBe(row)
  })

  it("прокрутка винесла рядок за вікно — фокус на області прокрутки", async () => {
    const o = await open(60)
    const scroll = o.c.querySelector<HTMLElement>("[data-scroll]")!
    const scrollTo = (top: number) =>
      act(() => {
        scroll.scrollTop = top
        fireEvent.scroll(scroll)
      })
    o.row(1).focus()
    expect(document.activeElement).toBe(o.row(1))
    // Рядок іще у вікні віртуалізатора — фокус на ньому.
    scrollTo(80)
    expect(document.activeElement).toBe(o.row(1))
    scrollTo(1200)
    expect(o.slot(1)).toBeNull()
    expect(document.activeElement).toBe(scroll)
    scrollTo(1800)
    expect(document.activeElement).toBe(scroll)
  })

  it("зникла кнопка панелі «Повторити» — фокус на сітці", async () => {
    const o = await open()
    o.show({ status: "error", error: { code: "command.unavailable" } })
    const retry = [
      ...o.c.querySelectorAll<HTMLElement>("[data-region=panel] button"),
    ].find((b) => b.textContent === en["action.retry"])!
    retry.focus()
    o.show({ status: "refreshing" })
    expect(retry.isConnected).toBe(false)
    expect(document.activeElement).toBe(o.grid)
  })

  it("невдале оновлення, фокус пішов, рядок зник згодом — нічого не рухається", async () => {
    const o = await open()
    await act(() => o.events.rowRemoved(TASK, key(2)))
    o.fake.hold = () => true
    o.press(2, en["action.remove"])
    await flush()
    act(() => o.fake.take().fail("command.forbidden"))
    await flush()
    // Рядок і фокус стоять: оновлення не вдалось.
    expect(o.slot(2)!.contains(document.activeElement)).toBe(true)
    act(() => (document.activeElement as HTMLElement).blur())
    o.show({ rows: (rows) => rows.filter((row) => row.key !== key(2)) })
    expect(o.slot(2)).toBeNull()
    expect(document.activeElement).toBe(document.body)
  })

  it("хто вже працює деінде, місця не втрачає", async () => {
    const o = await open()
    const field = document.createElement("input")
    document.body.append(field)
    await act(() => o.events.rowRemoved(TASK, key(2)))
    o.press(2, en["action.remove"])
    field.focus()
    await flush()
    expect(o.slot(2)).toBeNull()
    expect(document.activeElement).toBe(field)
    field.remove()
  })

  it("зникла лише кнопка «Скасувати» — фокус на самому рядку", async () => {
    const o = await open()
    const cancel = vi.fn()
    o.show({
      rows: withState(2, "removed", {
        mutation: { id: "m1", state: "conflict", cancel },
      }),
    })
    o.press(2, en["action.cancel"])
    expect(cancel).toHaveBeenCalledOnce()
    o.show({ rows: withState(2, "removed", { mutation: undefined }) })
    expect(document.activeElement).toBe(o.row(2))
  })
})
