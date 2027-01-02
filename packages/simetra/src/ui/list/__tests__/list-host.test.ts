// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, within } from "@testing-library/react"
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import {
  Profiler,
  Suspense,
  createElement,
  startTransition,
  use,
  useState,
  type ReactNode,
} from "react"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import {
  standardElementId,
  type CatalogEntry,
  type CatalogInterfaceObject,
  type ClientCatalog,
} from "simetra/model"
import {
  createRuntimeHolder,
  type RuntimeHolder,
} from "../../../data/runtime/holder"
import type { DataRuntime } from "../../../data/runtime/runtime"
import {
  OBJECTS,
  ORG,
  TASK,
  isPage,
  key,
  org,
  readsOf,
  seed,
  S,
  settle,
  task,
  taskValues,
} from "../../../data/store/__tests__/core-support"
import { createFakeSource } from "../../../data/store/testing/fake-source"
import { cardReader, writerOf } from "simetra/data"
import { DataRuntimeProvider, type RowView } from "simetra/data/react"
import {
  catalogEntryAttribute,
  catalogEntry,
  ORGANIZATION_ID,
  catalogRights,
} from "../../../model/runtime/__tests__/entries"
import { CardHost } from "../../card/card-host"
import { CatalogProvider } from "../../catalog"
import { en, type MessageKey } from "simetra/ui/model"
import { MessagesProvider } from "../../messages"
import { NavigationProvider, type NavigationAdapter } from "../../navigation"
import { SelectedScopeProvider, type SelectedScope } from "../../selected-scope"
import {
  CLIENT,
  CLIENT_ID,
  client,
  reference,
} from "../../__tests__/ref-targets"
import { installStyles } from "../../__tests__/stylesheet"
import { columnVariable } from "../column-width"
import { LIST_HEIGHT, ROW_HEIGHT } from "../geometry"
import {
  ListHost,
  ListRow,
  edgeLoader,
  listQuery,
  resolveList,
  type ListHostProps,
} from "../list-host"
import type { ListSearch } from "../list-address"
import { SelectionPanel } from "../selection-panel"
import { VirtualList } from "../virtual-list"
import { serverEvents } from "../../../data/store/testing/server-events"
import {
  createTestRuntime,
  testCatalog,
} from "../../../data/store/testing/test-runtime"
import { headerColumns } from "../../fields"
import { catalogIndex } from "simetra/model"

// Хост тестується над справжнім рантаймом T4 і фейковим сервером: стани
// рядків і вибірки дає ядро, а не підставлений знімок. Стани мутації
// (`pending`, `failed`, `conflict`, `unknown`) малюються з рядка напряму:
// їх відтворення ядром перевіряють тести T4, а тут — лише показ.

const text = (key: MessageKey) => en[key]

// jsdom не має розкладки: область прокрутки має висоту списку, слоти —
// сталу висоту рядка.
const scrollTops = new WeakMap<Element, number>()
beforeAll(() => installStyles("simetra-virtual"))
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, "scrollTop", {
    configurable: true,
    get(this: Element) {
      return scrollTops.get(this) ?? 0
    },
    set(this: Element, v: number) {
      scrollTops.set(this, v)
    },
  })
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
    configurable: true,
    get: () => 100 * ROW_HEIGHT,
  })
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get: () => LIST_HEIGHT,
  })
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get: () => 1000,
  })
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    if (this.hasAttribute("data-scroll"))
      return { top: 0, bottom: LIST_HEIGHT, height: LIST_HEIGHT } as DOMRect
    return { top: 0, bottom: ROW_HEIGHT, height: ROW_HEIGHT } as DOMRect
  }
})

const runtimes: DataRuntime[] = []
afterEach(() => {
  cleanup()
  for (const runtime of runtimes.splice(0)) runtime.dispose()
})

function makeRuntime(
  options: { windowPage?: number; objects?: ClientCatalog["objects"] } = {}
) {
  // `rights` на записі — умова, за якої звуження прав ховає рядки.
  const objects =
    options.objects ?? OBJECTS.map((o) => ({ ...o, rights: catalogRights() }))
  const fake = createFakeSource({ objects })
  const made = createTestRuntime({
    fake,
    catalog: testCatalog(objects),
    ...(options.windowPage === undefined
      ? {}
      : { limits: { windowPage: options.windowPage } }),
  })
  runtimes.push(made.runtime)
  return {
    fake,
    wire: made.wire,
    runtime: made.runtime,
    catalog: made.catalog,
    events: serverEvents(made.runtime),
  }
}

/** The fake grants its own scope only; rows of a pair without a right do not show. */
function grantAlso({ fake }: ReturnType<typeof makeRuntime>, scope: string) {
  const { scopeSets, rights } = fake.rightsSnapshot
  const twin = <X extends object>(rows: readonly X[]) => [
    ...rows,
    ...rows.map((row) => ({ ...row, scope })),
  ]
  fake.rightsSnapshot = {
    ...fake.rightsSnapshot,
    scopeSets: twin(scopeSets),
    rights: twin(rights),
  }
}

const flush = () => act(async () => void (await settle()))

function navigation() {
  const adapter = {
    openCard: vi.fn<NavigationAdapter["openCard"]>(),
    list: vi.fn(),
    newCard: () => undefined,
    openReport: () => undefined,
    useExitGuard: () => {},
    leave: (proceed: () => void) => proceed(),
    useLeaving: () => false,
  }
  return adapter satisfies NavigationAdapter
}

function mount(
  holder: RuntimeHolder,
  catalog: ClientCatalog,
  nav: NavigationAdapter = navigation(),
  extra?: ReactNode
) {
  return render(
    createElement(
      CatalogProvider,
      { catalog },
      createElement(
        NavigationProvider,
        { adapter: nav },
        createElement(
          DataRuntimeProvider,
          { holder },
          createElement(ListHost, { object: TASK }),
          extra
        )
      )
    )
  )
}

async function ready(options: Parameters<typeof makeRuntime>[0] = {}) {
  const harness = makeRuntime(options)
  seed(harness.fake, 1, 3)
  const holder = createRuntimeHolder(harness.runtime)
  const nav = navigation()
  const view = mount(holder, harness.catalog, nav)
  await flush()
  return { ...harness, holder, nav, view }
}

const rowOf = (c: HTMLElement, n: number) =>
  c.querySelector<HTMLElement>(`[data-row-key="${key(n)}"] [role="row"]`)!
const slotOf = (c: HTMLElement, n: number) =>
  c.querySelector<HTMLElement>(`[data-row-key="${key(n)}"]`)!
// §5.5: `data-state` — на тому самому елементі, що й `data-row-key`.
const stateOf = (row: Element) =>
  row.closest("[data-row-key]")?.getAttribute("data-state")
const panel = (c: HTMLElement) => c.querySelector('[data-region="panel"]')!
/** Комірка стану — остання в рядку. */
const stateCellOf = (row: Element) => {
  const cell = row.lastElementChild!
  expect(cell.getAttribute("role")).toBe("gridcell")
  return cell
}
const button = (c: Element, label: string) =>
  [...c.querySelectorAll("button")].find((b) => b.textContent === label)

describe("геометрія", () => {
  it("CSS-змінна в TypeScript src/ui не має запасного значення", () => {
    const root = join(import.meta.dirname, "../..")
    const files = (
      readdirSync(root, {
        recursive: true,
        encoding: "utf8",
      }) as string[]
    ).filter(
      (f) =>
        /\.tsx?$/.test(f) && !f.includes("__tests__") && !/\.test\./.test(f)
    )
    const uses = files.flatMap((f) =>
      [...readFileSync(join(root, f), "utf8").matchAll(/var\(--[^)]*\)/g)].map(
        (m) => m[0]
      )
    )
    expect(uses.length).toBeGreaterThan(0)
    // Розмір має одного власника — файл стилів: запасного в розмітці немає. Що
    // змінну оголошено, звіряє `theme.test.ts`.
    for (const use of uses) expect(use).toMatch(/^var\(--[\w-]+\)$/)
  })
})

describe("ListHost", () => {
  it("показує колонки шапки, рядки й атрибути контракту DOM", async () => {
    const { view } = await ready()
    const c = view.container
    expect(c.querySelector('[data-region="list"]')).not.toBeNull()
    expect(panel(c)).not.toBeNull()
    expect(c.querySelector("[data-scroll]")).not.toBeNull()
    const headers = [...c.querySelectorAll('[role="columnheader"]')].map(
      (h) => h.textContent
    )
    expect(headers).toEqual(["title", "status", "subject", ""])
    // Сортується й перелік, а посилання на два види — ні.
    expect(
      [...c.querySelectorAll('[role="columnheader"]')]
        .filter((header) => header.querySelector("button") !== null)
        .map((header) => header.textContent)
    ).toEqual(["title", "status"])
    const row = rowOf(c, 1)
    expect(stateOf(row)).toBe("synced")
    expect(row.querySelector('[data-field="title"]')?.textContent).toBe("t1")
    // `synced` — без позначки.
    expect(stateCellOf(row).textContent).toBe("")
    // Комірок стільки ж, скільки заголовків: друга комірка стану зсунула б їх.
    expect(row.children).toHaveLength(headers.length)
  })

  it("сітка — внутрішня область із назвою об'єкта, панель поза нею", async () => {
    const { view } = await ready()
    const region = view.container.querySelector('[data-region="list"]')!
    expect(region.hasAttribute("role")).toBe(false)
    const grid = within(view.container).getByRole("grid", { name: "Task" })
    expect(region.contains(grid)).toBe(true)
    expect(grid.contains(panel(view.container))).toBe(false)
    expect(grid.contains(rowOf(view.container, 1))).toBe(true)
    // Живі регіони — лише два регіони стану хоста.
    expect(grid.querySelector("[aria-live], [role=alert]")).toBeNull()
    expect(region.querySelectorAll("[aria-live]")).toHaveLength(2)
  })

  it("data-state стоїть на елементі з data-row-key і лише на ньому", async () => {
    const { view } = await ready()
    const slot = slotOf(view.container, 1)
    expect(slot.getAttribute("data-state")).toBe("synced")
    expect(slot.querySelector("[data-state]")).toBeNull()
  })

  // Маркери стану подання (спека «Споживач поза монорепо» §5.5): тест застосунку
  // чекає їх замість таймера
  it("data-view-state і data-writes: loading без даних, ready й idle після відповіді", async () => {
    const harness = makeRuntime()
    seed(harness.fake, 1, 3)
    const view = mount(createRuntimeHolder(harness.runtime), harness.catalog)
    const region = () =>
      view.container.querySelector<HTMLElement>('[data-region="list"]')!
    expect(region().getAttribute("data-view-state")).toBe("loading")
    expect(region().getAttribute("data-writes")).toBe("idle")
    await flush()
    expect(region().getAttribute("data-view-state")).toBe("ready")
    expect(region().getAttribute("data-writes")).toBe("idle")
  })

  it("data-writes pending, поки запис рядка списку в дорозі, і idle після відповіді", async () => {
    const { view, wire, runtime, fake } = await ready()
    // Відповідь `run` з епохою `null` клієнт не розбирає: запис стоїть, але
    // мутація лишається `unknown` (`docs/architecture/client-write.md` «Помилки»), тож сервер дає епоху primary.
    fake.epoch = "e".repeat(64)
    const region = () =>
      view.container.querySelector<HTMLElement>('[data-region="list"]')!
    expect(region().getAttribute("data-writes")).toBe("idle")
    wire.hold = true
    act(() => {
      void writerOf(runtime).update(
        TASK,
        key(1),
        { title: "mine" },
        { expectedVersion: 1 }
      )
    })
    await flush()
    expect(region().getAttribute("data-writes")).toBe("pending")
    act(() => wire.release())
    await flush()
    expect(region().getAttribute("data-writes")).toBe("idle")
  })

  it("без даних — скелетон, а текст каже стан хоста", () => {
    const { fake, runtime, catalog } = makeRuntime()
    seed(fake, 1, 3)
    const view = mount(createRuntimeHolder(runtime), catalog)
    const slot = view.container.querySelector('[data-loading="list"]')
    expect(slot?.querySelector("[aria-hidden=true]")).not.toBeNull()
    expect(slot?.textContent).toBe("")
    expect(panel(view.container).textContent).toBe(text("state.loading"))
  })

  it("типовий orderBy — за ключем, типовий include — одноцільові Ref колонок", async () => {
    const withOwner = {
      ...task,
      attributes: [
        ...task.attributes,
        {
          ...task.attributes[0]!,
          name: "owner",
          column: "owner_id",
          // Копія опису колонки скоупу, але реквізит для людини.
          service: undefined,
          ref: { object: ORGANIZATION_ID, constraint: "task_owner_id_fkey" },
        },
      ],
    }
    const harness = makeRuntime({ objects: [withOwner, OBJECTS[1]!] })
    harness.fake.insert(ORG, { ref: S })
    harness.fake.insert(TASK, taskValues(1, { owner: S }))
    mount(createRuntimeHolder(harness.runtime), harness.catalog)
    await flush()
    const page = readsOf(harness.fake, TASK).find((r) => isPage(r))!
    expect(page.query).toMatchObject({
      orderBy: [{ attribute: "ref", direction: "asc" }],
      include: ["owner"],
    })
    // Ціль `include` приходить тим самим запитом, окремого читання немає.
    expect(readsOf(harness.fake, ORG)).toHaveLength(0)
  })

  it("where застосунку: видно лише рядки вибраного скоупу; нова посилка тієї самої умови не читає вдруге", async () => {
    const harness = makeRuntime()
    const other = key(901)
    grantAlso(harness, other)
    harness.fake.insert(TASK, taskValues(1))
    harness.fake.insert(TASK, taskValues(2, { org: other }))
    harness.fake.insert(TASK, taskValues(3))
    const holder = createRuntimeHolder(harness.runtime)
    const list = (props: Partial<ListHostProps>) =>
      createElement(
        CatalogProvider,
        { catalog: harness.catalog },
        createElement(
          NavigationProvider,
          { adapter: navigation() },
          createElement(
            DataRuntimeProvider,
            { holder },
            createElement(ListHost, { object: TASK, ...props })
          )
        )
      )
    const shown = (c: HTMLElement) =>
      [...c.querySelectorAll("[data-row-key]")].map((slot) =>
        slot.getAttribute("data-row-key")
      )
    const inScope = () => ({
      where: { attribute: "org", op: "eq" as const, value: S },
    })

    // Без умови видно рядки обох скоупів: другий сховала саме умова.
    const all = render(list({}))
    await flush()
    expect(shown(all.container)).toEqual([key(1), key(2), key(3)])
    all.unmount()

    const { container, rerender } = render(list(inScope()))
    await flush()
    expect(shown(container)).toEqual([key(1), key(3)])
    const read = harness.events.viewRequests(TASK).length
    rerender(list(inScope()))
    await flush()
    expect(shown(container)).toEqual([key(1), key(3)])
    expect(harness.events.viewRequests(TASK)).toHaveLength(read)
  })

  it("вибраний скоуп: лише його рядки, корінь — усі; інше значення — інший вигляд, а незбережена правка картки лишається", async () => {
    const harness = makeRuntime({
      objects: OBJECTS.map((o) => ({
        ...o,
        rights: catalogRights(),
        saveMode: "explicit" as const,
      })),
    })
    const other = key(901)
    grantAlso(harness, other)
    harness.fake.insert(ORG, { ref: S })
    harness.fake.insert(ORG, { ref: other })
    harness.fake.insert(TASK, taskValues(1))
    harness.fake.insert(TASK, taskValues(2, { org: other }))
    harness.fake.insert(TASK, taskValues(3))
    const holder = createRuntimeHolder(harness.runtime)
    const page = (value: SelectedScope) =>
      createElement(
        CatalogProvider,
        { catalog: harness.catalog },
        createElement(
          SelectedScopeProvider,
          { value },
          createElement(
            NavigationProvider,
            { adapter: navigation() },
            createElement(
              DataRuntimeProvider,
              { holder },
              createElement(ListHost, { object: TASK }),
              createElement(ListHost, { object: ORG }),
              createElement(CardHost, { object: TASK, id: key(1) })
            )
          )
        )
      )
    const { container, rerender } = render(page({ org: S }))
    const select = async (value: SelectedScope) => {
      rerender(page(value))
      await flush()
    }
    const shown = (object: string) =>
      [
        ...container.querySelectorAll(
          `[data-region="list"][data-object="${object}"] [data-row-key]`
        ),
      ].map((slot) => slot.getAttribute("data-row-key"))
    await flush()
    expect(shown(TASK)).toEqual([key(1), key(3)])
    expect(shown(ORG)).toHaveLength(2)

    const card = container.querySelector('[data-region="card"]')!
    const title = () =>
      card.querySelector<HTMLInputElement>('input[data-field="title"]')!
    // «Зберегти» активна лише над незбереженою правкою.
    const save = () => button(card, text("action.save"))!
    expect(save().getAttribute("aria-disabled")).toBe("true")
    fireEvent.change(title(), { target: { value: "mine" } })
    expect(save().getAttribute("aria-disabled")).not.toBe("true")

    await select({ org: other })
    expect(shown(TASK)).toEqual([key(2)])
    expect(title().value).toBe("mine")
    // Правка саме незбережена: на сервері досі старе значення.
    expect(harness.fake.row(TASK, key(1))!.values).toMatchObject({
      title: "t1",
    })
    expect(save().getAttribute("aria-disabled")).not.toBe("true")

    await select({})
    expect(shown(TASK)).toEqual([key(1), key(2), key(3)])
  })

  it("інша where над виглядом із пам'яті — місце нового списку, а не попереднього; та сама за значенням — список той самий", async () => {
    const harness = makeRuntime()
    const other = key(901)
    grantAlso(harness, other)
    for (let n = 1; n <= 80; n++)
      harness.fake.insert(TASK, taskValues(n, n > 40 ? { org: other } : {}))
    const holder = createRuntimeHolder(harness.runtime)
    const list = (org: string, extra?: ReactNode) =>
      createElement(
        CatalogProvider,
        { catalog: harness.catalog },
        createElement(
          NavigationProvider,
          { adapter: navigation() },
          createElement(
            DataRuntimeProvider,
            { holder },
            createElement(ListHost, {
              object: TASK,
              where: { attribute: "org", op: "eq", value: org },
            }),
            extra
          )
        )
      )
    // Другий список тримає вигляд іншого скоупу в пам'яті.
    const warm = createElement(ListHost, {
      object: TASK,
      where: { attribute: "org", op: "eq", value: other },
    })
    const { container, rerender } = render(list(S, warm))
    await flush()
    const area = () =>
      container.querySelector<HTMLElement>('[data-scroll="list"]')!
    const first = area()
    act(() => {
      first.scrollTop = 10 * ROW_HEIGHT
      fireEvent.scroll(first)
    })
    rerender(list(S, warm))
    expect(area()).toBe(first)
    expect(area().scrollTop).toBe(10 * ROW_HEIGHT)

    // Фокус стояв у списку, який зникає: на `body` він не лишається.
    act(() =>
      first.querySelector<HTMLElement>('[data-row-key] [role="row"]')!.focus()
    )
    expect(first.contains(document.activeElement)).toBe(true)
    rerender(list(other, warm))
    expect(area()).not.toBe(first)
    expect(area().scrollTop).toBe(0)
    expect(
      area().querySelector("[data-row-key]")!.getAttribute("data-row-key")
    ).toBe(key(41))
    expect(document.activeElement).not.toBe(document.body)
  })

  it("клік і Enter відкривають картку", async () => {
    const { view, nav } = await ready()
    fireEvent.click(rowOf(view.container, 2))
    fireEvent.keyDown(rowOf(view.container, 2), { key: "Enter" })
    expect(nav.openCard.mock.calls).toEqual([
      [TASK, key(2)],
      [TASK, key(2)],
    ])
  })

  it.each([{ ctrlKey: true }, { metaKey: true }])(
    "клік і Enter із %j просять картку сторінкою",
    async (held) => {
      const { view, nav } = await ready()
      fireEvent.click(rowOf(view.container, 2), held)
      fireEvent.keyDown(rowOf(view.container, 2), { key: "Enter", ...held })
      expect(nav.openCard.mock.calls).toEqual([
        [TASK, key(2), { page: true }],
        [TASK, key(2), { page: true }],
      ])
    }
  )

  it("stale рядка — значення видно й «Може бути застарілим»", async () => {
    const { view, events } = await ready()
    await act(() => events.rowStale(TASK, key(1)))
    const row = rowOf(view.container, 1)
    expect(stateOf(row)).toBe("stale")
    expect(stateCellOf(row).textContent).toBe(text("state.stale"))
    expect(row.querySelector('[data-field="title"]')?.textContent).toBe("t1")
  })

  it("застарілий рядок сам не піднімає банера несумісного клієнта", async () => {
    const { view, events } = await ready()
    await act(() => events.rowStale(TASK, key(1)))
    expect(stateOf(rowOf(view.container, 1))).toBe("stale")
    expect(panel(view.container).textContent).not.toContain(
      text("app.updateRequired")
    )
    // Позитивний контроль: об'єкт, позначений несумісним, банер піднімає.
    await act(() => events.kernelChanged(TASK))
    await flush()
    expect(
      panel(view.container).querySelector('[data-app="update-required"]')
        ?.textContent
    ).toBe(text("app.updateRequired"))
  })

  it("несумісний клієнт — одне речення й «Оновити сторінку» в панелі, рядки без значень і без хибної причини", async () => {
    const { view, events } = await ready()
    const c = view.container
    expect(rowOf(c, 1).textContent).toContain("t1")
    await act(() => events.kernelChanged(TASK))
    await flush()
    expect(panel(c).querySelector('[data-status="status"]')!.textContent).toBe(
      text("app.updateRequired")
    )
    expect(
      [...panel(c).querySelectorAll("button")].map((b) => b.textContent)
    ).toEqual([text("action.reloadPage")])
    for (const n of [1, 2, 3]) {
      expect(stateOf(rowOf(c, n))).toBe("hidden")
      expect(slotOf(c, n).textContent).toBe("")
    }
  })

  it("hidden — слот того самого розміру без значень і без відкриття картки", async () => {
    const { view, events, nav } = await ready()
    await act(() => events.rightsNarrowed({ hold: "except-keys" }))
    // Рядок 2 підтверджує звичайне читання ключів: видно лише його, рядок 1 прихований.
    await act(() => events.foreignChange(TASK, key(2), { title: "t2" }))
    const c = view.container
    const row = rowOf(c, 1)
    // Ядро віддає прихований рядок уже без значень (`visibleRow`,
    // `EMPTY_VALUES`) з фактом `hidden`; хост показує `hidden`.
    expect(stateOf(row)).toBe("hidden")
    expect(row.textContent).toBe(text("state.hidden"))
    expect(slotOf(c, 1).textContent).not.toContain("t1")
    // Ні в тексті, ні в атрибутах (підказка, aria-label) значення немає.
    expect(slotOf(c, 1).outerHTML).not.toContain("t1")
    expect(slotOf(c, 1).querySelector("[data-field]")).toBeNull()
    expect(getComputedStyle(slotOf(c, 1)).height).toBe("40px")
    expect(getComputedStyle(slotOf(c, 2)).height).toBe("40px")
    // Рядок 2 підтверджено читанням: його значення видно, прихований лише рядок 1.
    expect(stateOf(rowOf(c, 2))).toBe("synced")
    expect(slotOf(c, 2).textContent).toContain("t2")
    fireEvent.click(row)
    fireEvent.keyDown(row, { key: "Enter" })
    expect(nav.openCard).not.toHaveBeenCalled()
  })

  it("removed — слот без значень, «Прибрати» оновлює склад", async () => {
    const { view, events, nav } = await ready()
    await act(() => events.rowRemoved(TASK, key(2)))
    const c = view.container
    const row = rowOf(c, 2)
    expect(stateOf(row)).toBe("removed")
    expect(stateCellOf(row).textContent).toBe(text("state.removed"))
    expect(slotOf(c, 2).outerHTML).not.toContain("t2")
    expect(slotOf(c, 2).querySelector("[data-field]")).toBeNull()
    expect(getComputedStyle(slotOf(c, 2)).height).toBe("40px")
    expect(getComputedStyle(slotOf(c, 1)).height).toBe("40px")
    // Без незавершеної мутації — лише «Прибрати».
    expect(row.querySelectorAll("button")).toHaveLength(1)
    fireEvent.click(row)
    fireEvent.keyDown(row, { key: "Enter" })
    expect(nav.openCard).not.toHaveBeenCalled()
    fireEvent.click(button(row, text("action.remove"))!)
    await flush()
    expect(c.querySelector(`[data-row-key="${key(2)}"]`)).toBeNull()
    expect(stateOf(rowOf(c, 3))).toBe("synced")
  })

  it("панель: hasNewRows і needsRefresh з діями, refreshing — у живому регіоні", async () => {
    const { view, events, fake } = await ready()
    const c = view.container
    await act(async () => {
      await events.rowInserted(TASK, taskValues(50))
      await events.refreshNeeded(TASK, key(1))
    })
    expect(button(panel(c), text("action.showNew"))).toBeDefined()
    expect(button(panel(c), text("action.refreshList"))).toBeDefined()
    fake.hold = () => true
    fireEvent.click(button(panel(c), text("action.refreshList"))!)
    const polite = panel(c).querySelector('[aria-live="polite"]')!
    expect(polite.textContent).toBe(text("state.refreshing"))
    // Під час оновлення рядки видно.
    expect(rowOf(c, 1).querySelector('[data-field="title"]')?.textContent).toBe(
      "t1"
    )
    fake.hold = undefined
    act(() => fake.deliverAll())
    await flush()
    expect(polite.textContent).toBe("")
    expect(button(panel(c), text("action.showNew"))).toBeUndefined()
    expect(button(panel(c), text("action.refreshList"))).toBeUndefined()
  })

  it("помилка вибірки — код і «Повторити»", async () => {
    const { fake, runtime, catalog } = makeRuntime()
    fake.hold = () => true
    const view = mount(createRuntimeHolder(runtime), catalog)
    await flush()
    act(() => fake.take().fail("command.forbidden"))
    await flush()
    const p = panel(view.container)
    const node = p.querySelector('[data-status="status"] [data-error]')!
    expect(node.getAttribute("data-error")).toBe("command.forbidden")
    expect(node.textContent).toBe(text("outcome.forbidden"))
    expect(view.container.textContent).not.toContain("command.forbidden")
    expect(button(p, text("action.retry"))).toBeDefined()
    const writeText = vi.fn<(code: string) => Promise<void>>(async () => {})
    vi.stubGlobal("navigator", { clipboard: { writeText } })
    await act(async () => {
      fireEvent.click(button(p, text("action.copyCode"))!)
    })
    expect(writeText).toHaveBeenCalledExactlyOnceWith("command.forbidden")
    vi.unstubAllGlobals()
  })

  // #1437: власний рядок лягає й у список, що не завантажився. Край такого
  // списку видно одразу, а сторінка від нього показала б частину як усе.
  it("перше читання збійнуло: помилка лишається поряд із власним рядком, список сторінок не просить, «Повторити» читає з початку", async () => {
    const { fake, runtime, catalog } = makeRuntime()
    fake.epoch = "e".repeat(64)
    seed(fake, 1, 6)
    // Прочитаний рядок поруч: ядро вже знає епоху версій бази.
    const off = cardReader(runtime, { object: TASK, id: key(6) }).subscribe(
      () => {}
    )
    await flush()
    fake.hold = () => true
    const { container } = mount(createRuntimeHolder(runtime), catalog)
    await flush()
    act(() => fake.take().fail("command.unavailable"))
    await flush()
    fake.hold = undefined
    const reads = fake.log.length
    await act(async () => {
      await writerOf(runtime).create(
        TASK,
        { org: S, title: "own" },
        {
          key: key(500),
        }
      ).settled
    })
    await flush()
    expect(rowOf(container, 500)).not.toBeNull()
    // Список коротший за область: браузер сам тримає прокрутку на нулі й
    // показує край, а jsdom чекає події.
    const area = container.querySelector<HTMLElement>("[data-scroll]")!
    for (let i = 0; i < 3; i++) {
      area.scrollTop = 0
      fireEvent.scroll(area)
      await flush()
    }
    const failed = () => container.querySelector("[data-error]")
    expect(failed()?.getAttribute("data-error")).toBe("command.unavailable")
    expect(fake.log).toHaveLength(reads)

    fireEvent.click(button(panel(container), text("action.retry"))!)
    await flush()
    expect(failed()).toBeNull()
    for (const n of [1, 2, 3, 4, 5, 6, 500])
      expect(rowOf(container, n), String(n)).not.toBeNull()
    off()
  })

  it.each([
    ["несумісний клієнт", { code: "command.unavailable" }, true],
    [
      "tabular-too-large",
      { code: "command.invalid", reason: "tabular-too-large" },
      false,
    ],
  ] as const)("помилка вибірки, %s — без «Повторити»", (_n, error, isStale) => {
    const nothing = () => {}
    const view = render(
      createElement(SelectionPanel, {
        onNarrow: () => {},
        view: {
          status: "error",
          error,
          reason: undefined,
          hasNewRows: false,
          needsRefresh: false,
          isStale,
          refresh: nothing,
          showNew: nothing,
        },
        problemRows: 0,
      })
    )
    expect(view.container.querySelector("[data-error]")).not.toBeNull()
    expect(button(view.container, text("action.retry"))).toBeUndefined()
  })

  it("назва об'єкта й заголовки колонок: translate, інакше title мовою, інакше ім'я", async () => {
    const titled = OBJECTS.map((object, i) =>
      i !== 0
        ? object
        : {
            ...object,
            title: { uk: "Завдання" },
            rights: catalogRights(),
            attributes: object.attributes.map((a) =>
              a.name === "status" ? { ...a, title: { uk: "Стан" } } : a
            ),
          }
    )
    const harness = makeRuntime({ objects: titled })
    seed(harness.fake, 1, 1)
    const view = render(
      createElement(
        MessagesProvider,
        {
          locale: "uk",
          translate: (k: string) =>
            k === `catalog.${TASK}.title` ? "Тема" : undefined,
        },
        createElement(
          CatalogProvider,
          { catalog: harness.catalog },
          createElement(
            NavigationProvider,
            { adapter: navigation() },
            createElement(
              DataRuntimeProvider,
              { holder: createRuntimeHolder(harness.runtime) },
              createElement(ListHost, { object: TASK })
            )
          )
        )
      )
    )
    await flush()
    const headers = [
      ...view.container.querySelectorAll('[role="columnheader"]'),
    ].map((h) => h.textContent)
    expect(headers).toEqual(["Тема", "Стан", "subject", ""])
    expect(view.container.querySelector("h1")?.textContent).toBe("Завдання")
  })

  it("purged прибирає значення в тому самому кадрі й оголошує assertive", async () => {
    const harness = makeRuntime()
    seed(harness.fake, 1, 3)
    const holder = createRuntimeHolder(harness.runtime)
    // Кадр — кожен commit піддерева: `onRender` профайлера кличеться в фазі
    // commit, коли DOM уже змінено, і на commit лише дочірнього хоста теж.
    const frames: string[] = []
    const box = { current: null as HTMLDivElement | null }
    const Frames = (props: { children?: ReactNode }) =>
      createElement(
        Profiler,
        {
          id: "list",
          onRender: () => frames.push(box.current?.textContent ?? ""),
        },
        createElement(
          "div",
          { ref: (node: HTMLDivElement | null) => void (box.current = node) },
          props.children
        )
      )
    const view = render(
      createElement(
        CatalogProvider,
        { catalog: harness.catalog },
        createElement(
          NavigationProvider,
          { adapter: navigation() },
          createElement(
            DataRuntimeProvider,
            { holder },
            createElement(
              Frames,
              null,
              createElement(ListHost, { object: TASK })
            )
          )
        )
      )
    )
    await flush()
    expect(frames[frames.length - 1]).toContain("t1")
    const before = frames.length
    act(() => holder.replace(undefined, "signed-out"))
    // Перший кадр після закриття — уже без значень.
    expect(frames[before]).not.toContain("t1")
    expect(frames.slice(before).every((f) => !f.includes("t1"))).toBe(true)
    const p = panel(view.container)
    const assertive = p.querySelector('[aria-live="assertive"]')!
    expect(assertive.textContent).toBe(text("state.purged"))
    expect(assertive.getAttribute("data-reason")).toBe("signed-out")
    expect(button(p, text("action.reloadPage"))).toBeDefined()
    expect(view.container.querySelector("[data-row-key]")).toBeNull()
  })

  it("хост дочитує сторінку, коли крайовий слот видно, і не раніше", async () => {
    // Сторінка з 5 рядків менша за 15 видимих: хост дочитує з ефекту коміту
    // сторінки, доки крайовий слот у виді (#233), і зупиняється, коли вид заповнено.
    const { fake, runtime, catalog } = makeRuntime({ windowPage: 5 })
    seed(fake, 1, 60)
    const view = mount(createRuntimeHolder(runtime), catalog)
    await flush()
    const pages = () => readsOf(fake, TASK).filter((r) => isPage(r)).length
    const filled = pages()
    expect(slotOf(view.container, 15)).not.toBeNull()
    expect(filled * 5).toBeLessThan(60)
    await flush()
    expect(pages()).toBe(filled)
    const scroller = view.container.querySelector<HTMLElement>("[data-scroll]")!
    act(() => {
      scroller.scrollTop = filled * 5 * ROW_HEIGHT - LIST_HEIGHT + ROW_HEIGHT
      fireEvent.scroll(scroller)
    })
    await flush()
    expect(pages()).toBeGreaterThan(filled)
    expect(slotOf(view.container, filled * 5 + 1)).not.toBeNull()
  })

  it("діапазон нової сторінки судить її ж вигляд: заповнений вид сторінки не просить", async () => {
    // Видно 15 рядків. Друга сторінка з 10 заповнює вид і в тому самому кадрі
    // рухає діапазон; суд над попереднім виглядом (10 рядків) узяв би третю.
    const { fake, runtime, catalog } = makeRuntime({ windowPage: 10 })
    seed(fake, 1, 60)
    const view = mount(createRuntimeHolder(runtime), catalog)
    await flush()
    expect(slotOf(view.container, 15)).not.toBeNull()
    const further = readsOf(fake, TASK).filter(
      ({ query }) =>
        query !== undefined && "limit" in query && query.where !== undefined
    )
    expect(further).toHaveLength(1)
  })

  it("прокрутка показаного списку дочитує його, поки кадр іншого списку не закомічено", async () => {
    const { fake, runtime, catalog } = makeRuntime({ windowPage: 5 })
    seed(fake, 1, 60)
    const never = new Promise<void>(() => {})
    let attempts = 0
    const Blocked = () => {
      attempts++
      use(never)
      return null
    }
    let next = () => {}
    // Перехід на іншу умову малює хост і зависає на сусіді: кадр не комітиться.
    const Screen = () => {
      const [other, setOther] = useState(false)
      next = () => startTransition(() => setOther(true))
      return createElement(
        Suspense,
        null,
        createElement(ListHost, {
          object: TASK,
          ...(other
            ? { where: { attribute: "org", op: "eq" as const, value: S } }
            : {}),
        }),
        other ? createElement(Blocked) : null
      )
    }
    const view = render(
      createElement(
        CatalogProvider,
        { catalog },
        createElement(
          NavigationProvider,
          { adapter: navigation() },
          createElement(
            DataRuntimeProvider,
            { holder: createRuntimeHolder(runtime) },
            createElement(Screen)
          )
        )
      )
    )
    await flush()
    const pages = () => readsOf(fake, TASK).filter((r) => isPage(r)).length
    act(() => next())
    await flush()
    expect(attempts).toBeGreaterThan(0)
    expect(slotOf(view.container, 1)).not.toBeNull()
    const filled = pages()
    const scroller = view.container.querySelector<HTMLElement>("[data-scroll]")!
    act(() => {
      scroller.scrollTop = filled * 5 * ROW_HEIGHT - LIST_HEIGHT + ROW_HEIGHT
      fireEvent.scroll(scroller)
    })
    await flush()
    expect(pages()).toBeGreaterThan(filled)
  })
})

describe("ListRow — стани мутації", () => {
  // Ціль `Ref` з представленням: значення посилання показується текстом цілі,
  // тож шлях `refs` — теж значення, яке `hidden` мусить сховати.
  const owner = {
    ...task.attributes[0]!,
    name: "owner",
    column: "owner_id",
    // Копія опису колонки скоупу, але реквізит для людини.
    service: undefined,
    ref: { object: ORGANIZATION_ID, constraint: "task_owner_id_fkey" },
  }
  const withOwner = { ...task, attributes: [...task.attributes, owner] }
  const target = {
    ...OBJECTS[1]!,
    attributes: [
      { ...task.attributes[1]!, name: "description", column: "description" },
    ],
    presentation: { attribute: "description" },
  }
  const catalog = catalogIndex([withOwner, target])
  const columns = headerColumns(withOwner)
  const values = { title: "secret", status: null, subject: null, owner: S }
  const refs = {
    owner: {
      key: S,
      version: 1,
      values: { description: "secret-ref" },
      state: "synced",
      stale: false,
      staleFields: [],
      fields: {},
    },
  }
  const mutation = {
    id: "m1",
    state: "failed",
    error: { code: "secret.code" },
  }
  // Об'єкт навмисно несе значення, ціль і мутацію за будь-якого `state`:
  // кейс `hidden` доводить, що показ їх не читає.
  const synced = (over: Record<string, unknown>): RowView =>
    ({
      key: key(1),
      version: 1,
      values,
      refs,
      state: "synced",
      stale: false,
      staleFields: [],
      fields: {},
      mutation,
      ...over,
    }) as Record<string, unknown> as RowView
  // Рядок малюється в слоті `VirtualList`, як у хості: `data-state` дає слот.
  const draw = (row: RowView, onOpen = vi.fn(), onRemove = vi.fn()) =>
    render(
      createElement(VirtualList, {
        rows: [row],
        height: LIST_HEIGHT,
        setVisibleRange: () => {},
        rowState: (r: RowView) => r.state,
        renderRow: (r: RowView) =>
          createElement(ListRow, {
            row: r,
            index: 0,
            columns,
            catalog,
            onOpen,
            onRemove,
          }),
      })
    ).container.querySelector<HTMLElement>('[role="row"]')!

  it.each([
    ["synced", undefined],
    ["pending", "state.pending"],
    ["unknown", "state.unknown"],
    ["failed", "state.failed"],
    ["conflict", "state.conflict"],
    ["stale", "state.stale"],
  ] as const)("%s — значення й ключ %s", (state, messageKey) => {
    const row = draw(synced({ state }))
    expect(stateOf(row)).toBe(state)
    expect(stateCellOf(row).textContent).toBe(
      messageKey === undefined ? "" : text(messageKey)
    )
    expect(row.querySelector('[data-field="title"]')?.textContent).toBe(
      "secret"
    )
    // Позитивний контроль для кейсу `hidden`: шлях `refs` показує ціль.
    expect(row.querySelector('[data-field="owner"]')?.textContent).toBe(
      "secret-ref"
    )
  })

  it("посилання на ціль із числовим номером показує номер, а не ключ", () => {
    const numbered = {
      ...target,
      attributes: [
        {
          ...task.attributes[1]!,
          name: "number",
          column: "number",
          type: "BigInt" as const,
        },
      ],
      presentation: { attribute: "number" },
    }
    const row = render(
      createElement(ListRow, {
        row: synced({
          refs: { owner: { ...refs.owner, values: { number: 42n } } },
        }),
        index: 0,
        columns,
        catalog: catalogIndex([withOwner, numbered]),
        onOpen: vi.fn(),
        onRemove: vi.fn(),
      })
    ).container
    expect(row.querySelector('[data-field="owner"]')?.textContent).toBe("42")
  })

  it.each(["pending", "conflict"] as const)(
    "stale: true на %s — назва стану мутації й підказка застарілості",
    (state) => {
      const row = draw(synced({ state, stale: true }))
      const cell = stateCellOf(row)
      expect(stateOf(row)).toBe(state)
      expect(cell.querySelector('[data-hint="stale"]')?.textContent).toBe(
        text("state.stale")
      )
      expect(cell.textContent).toBe(
        text(`state.${state}`) + text("state.stale")
      )
    }
  )

  it("без stale: true підказки застарілості немає; на stale-рядку — лише назва", () => {
    const conflict = draw(synced({ state: "conflict" }))
    expect(conflict.querySelector('[data-hint="stale"]')).toBeNull()
    cleanup()
    const stale = draw(synced({ state: "stale", stale: true }))
    expect(stale.querySelector('[data-hint="stale"]')).toBeNull()
    expect(stateCellOf(stale).textContent).toBe(text("state.stale"))
  })

  it("failed — код відмови в data-error, видно назву стану з гліфом; картку відкриває одна дія", () => {
    const onOpen = vi.fn()
    const row = draw(
      synced({
        state: "failed",
        mutation: { ...mutation, error: { code: "command.forbidden" } },
      }),
      onOpen
    )
    const cell = stateCellOf(row)
    expect(cell.getAttribute("data-error")).toBe("command.forbidden")
    // Причину показує картка, а не підказка комірки.
    expect(row.outerHTML).not.toContain(text("outcome.forbidden"))
    expect(cell.querySelector("svg")).not.toBeNull()
    expect(cell.textContent).toBe(text("state.failed"))
    // Кнопка копіювання — лише в картці й панелі.
    expect(button(row, text("action.copyCode"))).toBeUndefined()
    fireEvent.click(cell)
    fireEvent.keyDown(row, { key: "Enter" })
    expect(onOpen.mock.calls).toEqual([
      [key(1), false],
      [key(1), false],
    ])
  })

  it.each([
    ["post", false, "Could not be posted"],
    ["post", true, "Not saved and not posted"],
    ["update", true, "Not saved"],
    ["create", true, "Not saved"],
    ["unpost", false, "Not saved"],
    ["markDeletion", false, "Not saved"],
  ])("failed після %s (правки: %s) каже «%s»", (action, carries, said) => {
    const row = synced({
      state: "failed",
      mutation: { ...mutation, action, carries },
    })
    const cell = stateCellOf(draw(row))
    expect(cell.textContent).toBe(said)
  })

  it.each(["synced", "pending", "failed", "conflict", "unknown", "stale"])(
    "hidden над %s — без значень",
    (state) => {
      const onOpen = vi.fn()
      const row = draw(
        synced({ state: "hidden", mutation: { ...mutation, state } }),
        onOpen
      )
      const slot = row.closest<HTMLElement>("[data-row-key]")!
      expect(stateOf(row)).toBe("hidden")
      expect(row.textContent).toBe(text("state.hidden"))
      expect(row.querySelector("[data-field]")).toBeNull()
      const cell = stateCellOf(row)
      expect(cell.hasAttribute("title")).toBe(false)
      expect(cell.hasAttribute("data-error")).toBe(false)
      // Ні значення, ні ціль посилання, ні код відмови — навіть в атрибутах.
      for (const secret of ["secret", "secret-ref", "secret.code"])
        expect(slot.outerHTML).not.toContain(secret)
      fireEvent.click(row)
      fireEvent.keyDown(row, { key: "Enter" })
      expect(onOpen).not.toHaveBeenCalled()
    }
  )

  it("removed з незавершеною мутацією — «Прибрати» і «Скасувати»", () => {
    const cancel = vi.fn()
    const onRemove = vi.fn()
    const row = draw(
      {
        key: key(1),
        state: "removed",
        mutation: {
          id: "m1",
          state: "conflict",
          error: { code: "command.conflict" },
          cancel,
        },
      } as RowView,
      vi.fn(),
      onRemove
    )
    expect(stateOf(row)).toBe("removed")
    fireEvent.click(button(row, text("action.remove"))!)
    fireEvent.click(button(row, text("action.cancel"))!)
    expect(onRemove).toHaveBeenCalledOnce()
    expect(cancel).toHaveBeenCalledOnce()
  })
})

describe("edgeLoader", () => {
  it.each([
    ["narrow-filter: waits for a person", "narrow-filter", 0],
    ["a plain limit of time: reads on", undefined, 1],
  ])("%s", (_, reason, calls) => {
    const view = {
      rows: [],
      status: "error" as const,
      error: {
        code: "command.timeout" as const,
        ...(reason === undefined ? {} : { reason }),
      },
      atStart: false,
      atEnd: false,
      setVisibleRange: vi.fn(),
      loadBefore: vi.fn(),
      loadAfter: vi.fn(),
    }
    edgeLoader(() => view)({ first: 0, last: 0 })
    expect(view.loadAfter).toHaveBeenCalledTimes(calls)
    expect(view.loadBefore).toHaveBeenCalledTimes(calls)
  })

  it("кличе loadBefore раз, коли видно крайовий слот @before", () => {
    const rows = Array.from({ length: 30 }, (_, i) => ({
      key: key(i + 1),
      version: 1,
      values: {},
      state: "synced" as const,
      stale: false as const,
      staleFields: [],
      fields: {},
    }))
    const view = {
      rows,
      status: "ready" as const,
      atStart: false,
      atEnd: true,
      setVisibleRange: vi.fn(),
      loadBefore: vi.fn(),
      loadAfter: vi.fn(),
    }
    render(
      createElement(VirtualList, {
        rows,
        atStart: false,
        atEnd: true,
        height: LIST_HEIGHT,
        setVisibleRange: edgeLoader(() => view),
        renderRow: () => null,
      })
    )
    expect(view.loadBefore).toHaveBeenCalledOnce()
    expect(view.loadAfter).not.toHaveBeenCalled()
    expect(view.setVisibleRange).toHaveBeenCalled()
  })
})

describe("межі include списку", () => {
  const CLIENT = "Catalog.Client"
  const clientId = "00000000-0000-4000-8000-000000000301"
  const client = catalogEntry({
    id: clientId,
    name: "Client",
    kindLabel: "client",
    table: { schema: "public", name: "client" },
    presentation: { attribute: "title" },
    tabularSections: [],
  })
  const reference = (name: string, id: string, object = clientId) =>
    catalogEntryAttribute({
      id,
      name,
      column: `${name}_id`,
      type: "Ref",
      required: false,
      maxLength: undefined,
      ref: { object, constraint: `task_${name}_id_fkey` },
    })
  const many = Array.from(
    { length: 17 },
    (_, i) => `r${String(i + 1).padStart(2, "0")}`
  )

  it("17 посилань і ціль поза каталогом: список читається, решта — слова, вигляду цілей немає", async () => {
    const entry = {
      ...task,
      attributes: [
        ...task.attributes,
        reference(
          "assignee",
          "00000000-0000-4000-8000-000000000320",
          "00000000-0000-4000-8000-000000000399"
        ),
        ...many.map((name, i) =>
          reference(
            name,
            `00000000-0000-4000-8000-0000000005${String(i).padStart(2, "0")}`
          )
        ),
      ],
    }
    const objects = [entry, ...OBJECTS.slice(1), client]
    const harness = makeRuntime({ objects })
    harness.fake.insert(CLIENT, {
      ref: key(9),
      org: S,
      title: "Alpha",
      notes: "",
    })
    // Ціль сімнадцятої колонки не приносить ніхто інший, тож будь-який вигляд
    // цілі мусив би її прочитати: читання рахують вигляди без доступу до ядра.
    harness.fake.insert(CLIENT, {
      ref: key(7),
      org: S,
      title: "Beta",
      notes: "",
    })
    seed(harness.fake, 1, 1)
    harness.fake.edit(TASK, key(1), {
      assignee: key(8),
      ...Object.fromEntries(many.map((name) => [name, key(9)])),
      r17: key(7),
    })
    const view = mount(
      createRuntimeHolder(harness.runtime),
      harness.catalog,
      navigation()
    )
    await flush()
    const columns = headerColumns(entry).map((c) => c.name)
    const cells = rowOf(view.container, 1).querySelectorAll('[role="gridcell"]')
    const cell = (name: string) => cells[columns.indexOf(name)]!.textContent
    expect(cell("r01")).toBe("Alpha")
    expect(cell("r16")).toBe("Alpha")
    expect(cell("r17")).toBe("The name could not be read")
    expect(cell("assignee")).toBe("no access")
    // Список цілей сам не читає.
    expect(harness.events.viewRequests(CLIENT)).toHaveLength(0)
  })
})

describe("колонка-посилання без рядка цілі", () => {
  const withClient = {
    ...task,
    rights: catalogRights(),
    attributes: [...task.attributes, reference("client", CLIENT_ID)],
  }
  const objects = [withClient, ...OBJECTS.slice(1), client()]

  const cell = (c: HTMLElement, n: number) =>
    rowOf(c, n)?.querySelector('[data-field="client"]')?.textContent

  // `seen` — тексти комірки `watched` у кожному закоміченому кадрі.
  function opened(value: string, watched = 1) {
    const harness = makeRuntime({ objects })
    const { fake, runtime, catalog } = harness
    fake.epoch = "e".repeat(64)
    fake.insert(CLIENT, { ref: key(11), org: S, title: "Alpha" })
    fake.insert(TASK, taskValues(1, { client: value }))
    const holder = createRuntimeHolder(runtime)
    const seen: (string | undefined)[] = []
    const list = (where?: ListHostProps["where"]) =>
      createElement(
        CatalogProvider,
        { catalog },
        createElement(
          NavigationProvider,
          { adapter: navigation() },
          createElement(
            DataRuntimeProvider,
            { holder },
            createElement(
              Profiler,
              {
                id: "list",
                onRender: () => seen.push(cell(document.body, watched)),
              },
              createElement(ListHost, { object: TASK, where })
            )
          )
        )
      )
    return { ...harness, seen, list }
  }

  describe("sorting by the name of the target", () => {
    const hiddenKey = key(19)
    // Ціль зі скоупом: рядок чужого людина не бачить. Шлях веде лише через
    // реквізити з `id`.
    const scoped = client({
      scopeKindId: task.scopeKindId,
      scopeKindName: task.scopeKindName,
      scopeColumn: task.scopeColumn,
      attributes: [
        task.attributes[0]!,
        catalogEntryAttribute({ id: key(900), name: "title", column: "title" }),
      ],
    })
    const objects = [withClient, ...OBJECTS.slice(1), scoped]
    const TITLES = { 1: key(12), 2: hiddenKey, 3: null, 4: key(11) }

    async function sorted(
      props: Pick<ListHostProps, "search" | "onSearch" | "orderBy"> = {}
    ) {
      const harness = makeRuntime({ objects })
      const { fake, runtime, catalog } = harness
      fake.insert(CLIENT, { ref: key(11), org: S, title: "Alpha" })
      fake.insert(CLIENT, { ref: key(12), org: S, title: "Beta" })
      // Рядок цілі є, а людина його не бачить: чужий скоуп.
      fake.insert(CLIENT, { ref: hiddenKey, org: key(999), title: "Secret" })
      fake.setObjectScopes(CLIENT, [S])
      for (const [n, client] of Object.entries(TITLES))
        fake.insert(TASK, taskValues(Number(n), { client }))
      const { container } = render(
        createElement(
          CatalogProvider,
          { catalog },
          createElement(
            NavigationProvider,
            { adapter: navigation() },
            createElement(
              DataRuntimeProvider,
              { holder: createRuntimeHolder(runtime) },
              createElement(ListHost, { object: TASK, ...props })
            )
          )
        )
      )
      await flush()
      const header = () =>
        container.querySelector<HTMLElement>('[data-column="client"]')!
      const press = async () => {
        act(() => header().querySelector("button")!.click())
        await flush()
      }
      const shown = () =>
        [...container.querySelectorAll('[data-field="client"]')].map(
          (one) => one.textContent
        )
      return { ...harness, container, header, press, shown }
    }

    it("a press sorts both ways; the empty and the hidden stand last, and nothing tells the hidden target", async () => {
      const { container, header, press, shown } = await sorted()
      await press()
      expect(header().getAttribute("aria-sort")).toBe("ascending")
      expect(shown()).toEqual(["Alpha", "Beta", "", "no access"])
      await press()
      expect(header().getAttribute("aria-sort")).toBe("descending")
      expect(shown()).toEqual(["Beta", "Alpha", "", "no access"])
      expect(container.innerHTML).not.toContain("Secret")
      expect(container.innerHTML).not.toContain(hiddenKey)
    })

    it("the address names the column, never the target", async () => {
      let search: ListSearch = {}
      const { press } = await sorted({
        search,
        onSearch: (change) => void (search = change(search)),
      })
      await press()
      expect(search).toEqual({ sort: "client" })
    })

    it("the press, the address and the route are read by one rule", async () => {
      const wanted = [
        { attribute: "client.title", direction: "desc", nulls: "last" },
      ]
      const catalog = catalogIndex(objects)
      const at = (options: Parameters<typeof listQuery>[2]) =>
        listQuery(withClient, catalog, options).orderBy
      const address = (sort: string) => ({
        address: { search: { sort }, timezone: "UTC" },
      })
      expect(at(address("-client"))).toEqual(wanted)
      expect(
        at({ orderBy: [{ attribute: "client", direction: "desc" }] })
      ).toEqual(wanted)
      expect(at(address("-title"))).toEqual([
        { attribute: "title", direction: "desc", nulls: "last" },
      ])
      // Посилання на кілька видів порядку не має, а шлях — ще не колонка.
      for (const sort of ["subject", "client.title"])
        expect(
          resolveList(withClient, catalog, address(sort)).address.dropped
        ).toEqual([sort])
    })

    it("a list too long for the order says to narrow it and reads on only for a person", async () => {
      const { container, press, fake } = await sorted()
      fake.hold = (read) => read.query !== undefined
      await press()
      act(() =>
        fake.take().fail({ code: "command.timeout", reason: "narrow-filter" })
      )
      fake.hold = undefined
      await flush()
      expect(panel(container).textContent).toContain(
        text("outcome.tooManyRows")
      )
      // Дія веде в розділ «Відбір», а не закриває шапки.
      act(() => button(panel(container), text("action.narrowFilter"))!.click())
      await flush()
      expect(
        container
          .querySelector('[data-action="filter"]')
          ?.getAttribute("aria-expanded")
      ).toBe("true")
      await press()
      expect(panel(container).textContent).not.toContain(
        text("outcome.tooManyRows")
      )
    })
  })

  // Власний рядок лягає у список, чиє читання ще в дорозі, раніше за ціль.
  async function createOwn(o: ReturnType<typeof opened>, target = key(11)) {
    await act(async () => {
      void writerOf(o.runtime).create(
        TASK,
        { org: S, title: "own", client: target },
        { key: key(500) }
      )
    })
    await flush()
  }
  const viewState = (c: HTMLElement) =>
    c.querySelector('[data-region="list"]')!.getAttribute("data-view-state")

  it("ціль ще читається — ключа немає в жодному кадрі", async () => {
    const o = opened(key(11), 500)
    // Прочитаний рядок поруч: ядро вже знає епоху версій бази.
    const off = cardReader(o.runtime, { object: TASK, id: key(1) }).subscribe(
      () => {}
    )
    await flush()
    o.fake.hold = (read) => read.query !== undefined
    const { container } = render(o.list())
    await flush()
    await createOwn(o)
    // Стан досягнуто: рядок показано, а цілі ще немає.
    expect(viewState(container)).toBe("refreshing")
    expect(cell(container, 500)).toBe("")
    o.fake.hold = undefined
    act(() => o.fake.deliverAll())
    await flush()
    expect(cell(container, 500)).toBe("Alpha")
    expect(o.seen).not.toContain(key(11))
    off()
  })

  it("інша умова над тим самим хостом — нове перше читання", async () => {
    const o = opened(key(11), 500)
    o.fake.insert(CLIENT, { ref: key(12), org: S, title: "Beta" })
    const { container, rerender } = render(o.list())
    await flush()
    expect(cell(container, 1)).toBe("Alpha")
    // Цілі власного рядка попередній список не читав.
    o.fake.hold = (read) => read.query !== undefined
    rerender(o.list({ attribute: "title", op: "eq", value: "own" }))
    await flush()
    await createOwn(o, key(12))
    expect(viewState(container)).toBe("refreshing")
    expect(cell(container, 500)).toBe("")
    o.fake.hold = undefined
    act(() => o.fake.deliverAll())
    await flush()
    expect(cell(container, 500)).toBe("Beta")
    expect(o.seen).not.toContain(key(12))
  })

  it("перше читання не вдалося — «назву не прочитано», а не «немає доступу»", async () => {
    const o = opened(key(11), 500)
    const off = cardReader(o.runtime, { object: TASK, id: key(1) }).subscribe(
      () => {}
    )
    await flush()
    o.fake.hold = (read) => read.query !== undefined
    const { container } = render(o.list())
    await flush()
    await createOwn(o)
    expect(cell(container, 500)).toBe("")
    let failed = 0
    await act(async () => {
      for (; o.fake.pending.length > 0; failed++) {
        o.fake.take().fail("command.unavailable")
        await settle()
      }
    })
    expect(failed).toBeGreaterThan(0)
    expect(cell(container, 500)).toBe("The name could not be read")
    off()
  })

  it("рядка цілі немає — «немає доступу», і перечитування списку його не гасить", async () => {
    const o = opened(key(19))
    const { container } = render(o.list())
    await flush()
    expect(cell(container, 1)).toBe("no access")
    await act(() => o.events.refreshNeeded(TASK, key(1)))
    const before = o.seen.length
    o.fake.hold = () => true
    fireEvent.click(button(panel(container), text("action.refreshList"))!)
    expect(viewState(container)).toBe("refreshing")
    o.fake.hold = undefined
    act(() => o.fake.deliverAll())
    await flush()
    const frames = o.seen.slice(before)
    expect(frames.length).toBeGreaterThan(0)
    expect(new Set(frames)).toEqual(new Set(["no access"]))
  })

  it("ціль видалено — «немає доступу»", async () => {
    const o = opened(key(11))
    const { container } = render(o.list())
    await flush()
    expect(cell(container, 1)).toBe("Alpha")
    await act(async () => {
      await o.events.rowRemoved(CLIENT, key(11))
      await o.events.refreshNeeded(TASK, key(1))
    })
    fireEvent.click(button(panel(container), text("action.refreshList"))!)
    await flush()
    expect(cell(container, 1)).toBe("no access")
  })

  it("ціль схована — порожньо, поки ядро її перечитує", () => {
    const row = {
      key: key(1),
      version: 1,
      values: { client: key(11) },
      state: "synced",
      stale: false,
      staleFields: [],
      fields: {},
      refs: { client: { key: key(11), state: "hidden", values: {} } },
    } as unknown as RowView
    const { catalog } = makeRuntime({ objects })
    const { container } = render(
      createElement(ListRow, {
        row,
        index: 0,
        columns: headerColumns(withClient),
        catalog: catalogIndex(catalog.objects),
        onOpen: () => {},
        onRemove: () => {},
      })
    )
    expect(container.querySelector('[data-field="client"]')!.textContent).toBe(
      ""
    )
  })
})

describe("колонки списку", () => {
  const markId = standardElementId(task.id, { logicalName: "deletionMark" })
  // Стиль проєкту — `snake_case`: позначку впізнають за id.
  const marked: CatalogEntry = {
    ...task,
    presentation: { attribute: "title" },
    rights: catalogRights(),
    attributes: [
      ...task.attributes.map((a) => ({
        ...a,
        id: a.id ?? standardElementId(task.id, { logicalName: a.name }),
      })),
      catalogEntryAttribute({
        id: markId,
        name: "deletion_mark",
        column: "deletion_mark",
        type: "Boolean",
        maxLength: undefined,
        insert: false,
        update: false,
      }),
      catalogEntryAttribute({
        id: standardElementId(task.id, { logicalName: "posted" }),
        name: "is_posted",
        column: "is_posted",
        type: "Boolean",
        maxLength: undefined,
        insert: false,
        update: false,
      }),
    ],
  }

  it("відбір і порядок за непоказаною колонкою діють і мають мітки; позначений рядок названо", async () => {
    const harness = makeRuntime({
      objects: [marked, { ...org, rights: catalogRights() }],
    })
    for (const n of [1, 2])
      harness.fake.insert(TASK, {
        ...taskValues(n),
        deletion_mark: n === 2,
        is_posted: n === 2,
      })
    const { container: c } = render(
      createElement(
        CatalogProvider,
        { catalog: harness.catalog },
        createElement(
          NavigationProvider,
          { adapter: navigation() },
          createElement(
            DataRuntimeProvider,
            { holder: createRuntimeHolder(harness.runtime) },
            createElement(ListHost, {
              object: TASK,
              search: {
                sort: "-deletion_mark",
                filter: { deletion_mark: { eq: true } },
              },
              onSearch: vi.fn(),
            })
          )
        )
      )
    )
    await flush()
    const headers = [...c.querySelectorAll('[role="columnheader"]')]
    expect(headers.map((h) => h.textContent)).not.toContain("deletion_mark")
    expect(rowOf(c, 1)).toBeNull()
    expect(rowOf(c, 2).textContent).toContain(text("state.deletionMarked"))
    // Ознаки стану — теж за id: вузький рядок каже їх словами в комірці стану.
    expect(
      [...rowOf(c, 2).querySelectorAll(".simetra-list__marks > *")].map(
        (mark) => mark.textContent
      )
    ).toEqual([text("state.deletionMarked"), text("posting.posted")])
    expect(c.querySelector('[data-filter="deletion_mark"]')).not.toBeNull()
    expect(
      c.querySelector('[data-region="order"][data-needed]')?.textContent
    ).toContain("deletion_mark")
  })

  // Вузький рядок ховає колонки після третьої: разом із назвою там зникли б
  // позначка й слово стану.
  it("назва четвертою колонкою: позначку несе перша, слово стану — комірка стану", async () => {
    const coded: CatalogEntry = {
      ...marked,
      attributes: [
        ...marked.attributes,
        catalogEntryAttribute({
          id: "00000000-0000-4000-8000-0000000000c0",
          ...{ name: "code", column: "code" },
        }),
      ],
    }
    const harness = makeRuntime({
      objects: [coded, { ...org, rights: catalogRights() }],
    })
    harness.fake.insert(TASK, {
      ...taskValues(1),
      code: "c",
      deletion_mark: true,
      is_posted: true,
    })
    const idOf = (name: string) =>
      coded.attributes.find((a) => a.name === name)!.id!
    const presentation = {
      id: task.id,
      list: { columns: ["status", "subject", "code", "title"].map(idOf) },
      elements: { attributes: [], relatedLists: [] },
    } as unknown as CatalogInterfaceObject
    const { container: c } = mount(createRuntimeHolder(harness.runtime), {
      ...harness.catalog,
      interface: {
        objects: [presentation],
      } as unknown as NonNullable<ClientCatalog["interface"]>,
    })
    await flush()
    const [first, , , fourth] = rowOf(c, 1).children
    expect(fourth!.hasAttribute("data-lead")).toBe(true)
    expect(first!.hasAttribute("data-bearer")).toBe(true)
    expect(first!.textContent).toContain(text("state.deletionMarked"))
    expect(rowOf(c, 1).lastElementChild!.textContent).toContain(
      text("posting.posted")
    )
  })

  it.each([
    [true, false, "posting.posted", ["posting.posted"]],
    [false, false, "posting.notPosted", ["posting.notPosted"]],
    // Позначений проведеним не буває: у вузькому рядку досить позначки.
    [false, true, "posting.notPosted", ["state.deletionMarked"]],
  ] as const)(
    "проведений: %s, позначений: %s — стан словом у колонці й у вузькому рядку",
    async (is_posted, deletion_mark, inColumn, inState) => {
      const harness = makeRuntime({
        objects: [marked, { ...org, rights: catalogRights() }],
      })
      harness.fake.insert(TASK, {
        ...taskValues(1),
        deletion_mark,
        is_posted,
      })
      const { container: c } = mount(
        createRuntimeHolder(harness.runtime),
        harness.catalog
      )
      await flush()
      const at = [...c.querySelectorAll('[role="columnheader"]')].findIndex(
        (header) => header.getAttribute("data-column") === "is_posted"
      )
      expect(at).toBeGreaterThan(1)
      const cells = rowOf(c, 1).children
      expect(cells[at]!.textContent).toBe(text(inColumn))
      expect(
        [...cells[cells.length - 1]!.querySelectorAll(".simetra-mark")].map(
          (mark) => mark.textContent
        )
      ).toEqual(inState.map((key) => text(key)))
    }
  )

  it("підбір ширини рахує крапку ознаки і знак групи перед назвою", async () => {
    const canvas = vi
      .spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockReturnValue({
        measureText: (one: string) => ({ width: one.length * 10 }),
      } as unknown as RenderingContext)
    const grouped: CatalogEntry = {
      ...marked,
      attributes: [
        ...marked.attributes,
        catalogEntryAttribute({
          id: standardElementId(task.id, { logicalName: "isFolder" }),
          ...{ name: "is_folder", column: "is_folder", type: "Boolean" },
          maxLength: undefined,
        }),
      ],
    }
    const harness = makeRuntime({
      objects: [grouped, { ...org, rights: catalogRights() }],
    })
    harness.fake.insert(TASK, {
      ...taskValues(1, { title: "twelve chars" }),
      ...{ deletion_mark: false, is_posted: false, is_folder: true },
    })
    const { container: c } = mount(
      createRuntimeHolder(harness.runtime),
      harness.catalog
    )
    await flush()
    const fitted = (name: string) => {
      fireEvent.doubleClick(
        c.querySelector(`[data-column="${name}"] > [role="separator"]`)!
      )
      return c
        .querySelector<HTMLElement>('[role="grid"]')!
        .style.getPropertyValue(columnVariable(name))
    }
    expect(fitted("title")).toBe(`${12 * 10 + 24}px`)
    expect(fitted("is_posted")).toBe(
      `${text("posting.notPosted").length * 10 + 14}px`
    )
    canvas.mockRestore()
  })

  // Вузький рядок має дві лінії, на другій — дві колонки: стан із крапкою стоїть праворуч і лінії не
  // займає. Яка клітинка — лінія, каже `data-line`; широкий рядок має всі.
  it.each<[string, object, boolean]>([
    ["обидва значення", { title: "t", notes: "n", org: S }, true],
    ["друге порожнє", { title: "t", notes: "", org: S }, false],
    ["третє порожнє", { title: "t", notes: "n", org: null }, false],
  ])("крапка другої лінії ділить лише показане: %s", (_, values, isDivided) => {
    const { container } = render(
      createElement(ListRow, {
        row: {
          ...{ key: key(1), version: 1, values, state: "synced" },
          ...{ stale: false, staleFields: [], fields: {} },
        } as unknown as RowView,
        index: 0,
        columns: ["title", "notes", "org"].map((name) => ({
          name,
          attribute: task.attributes.find((a) => a.name === name)!,
        })),
        catalog: catalogIndex([task]),
        onOpen: () => {},
        onRemove: () => {},
      })
    )
    expect(container.querySelector("[data-after]") !== null).toBe(isDivided)
  })

  it.each<[string, readonly string[], object, string[], string[]]>([
    [
      "перша колонка з тонами — праворуч, друга лишається в лінії",
      ["title", "stage", "grade", "notes", "org"],
      { stage: "Won", grade: "Low" },
      ["title", "grade", "notes"],
      ["posting.posted", "Won:success"],
    ],
    [
      "перелік без тонів місця не міняє",
      ["title", "plain", "stage"],
      { plain: "Low", stage: "Won" },
      ["title", "plain"],
      ["posting.posted", "Won:success"],
    ],
    [
      "значення без тону — саме слово",
      ["stage", "title", "notes"],
      { stage: "Lost" },
      ["title", "notes"],
      ["posting.posted", "Lost"],
    ],
    [
      "порожнє — нічого",
      ["title", "stage", "notes"],
      { stage: null },
      ["title", "notes"],
      ["posting.posted"],
    ],
    [
      "ознака третьою не стає: її слово праворуч",
      ["title", "notes", "is_posted", "plain"],
      { plain: "Low" },
      ["title", "notes", "plain"],
      ["posting.posted"],
    ],
    [
      "єдина колонка називає рядок і лишається в лінії",
      ["stage"],
      { stage: "Won" },
      ["stage"],
      ["posting.posted"],
    ],
  ])("вузький рядок: %s", (_, names, values, lines, marks) => {
    const enumeration = (name: string, tone?: "success" | "danger") =>
      catalogEntryAttribute({
        name,
        column: name,
        type: "Ref",
        maxLength: undefined,
        enumValues: [
          { name: "Won", label: "won", ...(tone && { tone }) },
          { name: "Low", label: "low", ...(tone && { tone }) },
          { name: "Lost", label: "lost" },
        ],
      })
    const attributes = [
      ...task.attributes,
      enumeration("stage", "success"),
      enumeration("grade", "danger"),
      enumeration("plain"),
      catalogEntryAttribute({
        ...{ name: "is_posted", column: "is_posted", type: "Boolean" },
        maxLength: undefined,
      }),
    ]
    const columns = names.map((name) => ({
      name,
      attribute: attributes.find((a) => a.name === name)!,
    }))
    const { container } = render(
      createElement(ListRow, {
        row: {
          key: key(1),
          version: 1,
          values: { title: "t", notes: "n", is_posted: true, ...values },
          state: "synced",
          stale: false,
          staleFields: [],
          fields: {},
        } as unknown as RowView,
        index: 0,
        columns,
        flags: [{ name: "is_posted", word: "posting.posted", tone: "success" }],
        catalog: catalogIndex([task]),
        onOpen: () => {},
        onRemove: () => {},
      })
    )
    const [row] = container.children
    const cells = [...row!.children].slice(0, -1)
    const shownIn = (cell: Element) => names[cells.indexOf(cell)]
    expect(cells).toHaveLength(names.length)
    expect(
      cells
        .filter((cell) => cell.hasAttribute("data-line"))
        .map((cell) => [cell.getAttribute("data-line"), shownIn(cell)])
    ).toEqual(lines.map((name, i) => [i === 0 ? "1" : "2", name]))
    expect(
      [...row!.querySelectorAll(".simetra-list__marks > *")].map((mark) => {
        const dot = mark.querySelector(".simetra-mark")
        return dot === null
          ? mark.textContent
          : `${mark.textContent}:${dot.getAttribute("data-tone")}`
      })
    ).toEqual(marks.map((one) => (one === "posting.posted" ? text(one) : one)))
  })

  // Шапка їде в області рядків, а інший порядок монтує її наново.
  it("сортування з клавіатури лишає фокус на колонці й місце вбік; мітки порядку немає", async () => {
    const { view } = await ready()
    const c = view.container
    const header = () =>
      c.querySelector<HTMLElement>('[data-column="title"] button')!
    const area = () => c.querySelector<HTMLElement>("[data-scroll]")!
    for (const sorted of ["ascending", "descending"]) {
      const before = area()
      act(() => {
        before.scrollLeft = 120
        fireEvent.scroll(before)
        header().focus()
      })
      act(() => header().click())
      await flush()
      expect(area()).not.toBe(before)
      expect(area().scrollLeft).toBe(120)
      expect(document.activeElement).toBe(header())
      expect(header().closest("[aria-sort]")?.getAttribute("aria-sort")).toBe(
        sorted
      )
    }
    expect(c.querySelector('[data-region="order"][data-needed]')).toBeNull()
  })
})
