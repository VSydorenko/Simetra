// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, beforeAll, expect, it, vi } from "vitest"
import type { DataRuntime } from "simetra/data"
import { DataRuntimeProvider } from "simetra/data/react"
import type {
  CatalogEntry,
  CatalogFormElement,
  ClientCatalog,
} from "simetra/model"
import { en } from "simetra/ui/model"
import { createRuntimeHolder } from "../../../data/runtime/holder"
import {
  OBJECTS,
  S,
  TASK,
  key,
  readsOf,
  settle,
  task,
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
  catalogEntry,
  catalogEntryAttribute,
} from "../../../model/runtime/__tests__/entries"
import {
  askedQuestion,
  confirmDiscard,
  pressEscape,
  settleFocus,
} from "../../__tests__/dialog.support"
import { CatalogProvider } from "../../catalog"
import { MessagesProvider } from "../../messages"
import { NavigationProvider } from "../../navigation"
import { SelectedScopeProvider } from "../../selected-scope"
import { DeviceSettingsProvider } from "../../settings/device-settings"
import { CardHost } from "../card-host"
import { CREATE_RIGHTS } from "./new-card.support"

/*
 * Картка завдання K скоупу S, а вибрано скоуп T. На нього посилаються нотатки:
 * `task` пише створення, `closedBy` — ні. Плани посилаються парою `{ type, id }`.
 */
const K = key(1)
const uuid = (n: number) => `00000000-0000-4000-8000-000000000${n}`
const NOTE = "Catalog.Note"
const PLAN = "Catalog.Plan"
const plain = { required: false, maxLength: undefined }
const { attributes } = catalogEntry()
const toTask = (n: number, name: string, over = {}) =>
  catalogEntryAttribute({
    ...{ id: uuid(n), name, column: `${name}_id`, ...plain },
    type: "Ref",
    ref: { object: task.id, constraint: `note_${name}_fkey` },
    ...over,
  })
const other = (
  n: number,
  name: string,
  title: string,
  links: CatalogEntry["attributes"]
): CatalogEntry =>
  catalogEntry({
    ...{ id: uuid(n), name, kindLabel: name.toLowerCase() },
    title: { en: title },
    table: { schema: "public", name: name.toLowerCase() },
    attributes: [...attributes.slice(0, 2), ...links],
    tabularSections: [],
    rights: CREATE_RIGHTS,
    operationFacts: { create: { right: "create" } },
    search: { fields: ["title"], mode: "startsWith" },
  })
const note = other(501, "Note", "Notes", [
  toTask(511, "task", { title: { en: "Task" } }),
  toTask(512, "closedBy", { title: { en: "Closed by" }, insert: false }),
])
const plan = other(502, "Plan", "Plans", [
  toTask(521, "about", {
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
  }),
])
const list = (id: number, object: CatalogEntry, attribute: number) =>
  ({
    type: "relatedList",
    id: uuid(id),
    object: object.id,
    attribute: uuid(attribute),
    movable: true,
  }) satisfies CatalogFormElement
const TITLE: CatalogFormElement = {
  type: "field",
  attribute: uuid(111),
  movable: true,
}

const runtimes: DataRuntime[] = []
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  scrolledTo.length = 0
  localStorage.clear()
  for (const runtime of runtimes.splice(0)) runtime.dispose()
})
// jsdom розкладки й прокрутки не має, а рядки малює віртуалізатор.
const scrolledTo: Element[] = []
beforeAll(() => {
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolledTo.push(this)
  }
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get: () => 600,
  })
})
const flush = () => act(async () => void (await settle()))

/** Право читати й створювати: `can` — мітка об'єкта й скоуп. */
const rightsOf = (...can: [string, string][]) =>
  snapshotOf([
    ...["task", "organization"].flatMap((object) => [
      readRow(S, { object }),
      readRow(T, { object }),
    ]),
    ...can.flatMap(([object, scope]) => [
      readRow(scope, { object }),
      readRow(scope, { object, action: "create" }),
    ]),
  ])

async function opened(
  elements: CatalogFormElement[],
  rights = rightsOf(["note", S], ["plan", S]),
  before?: (fake: FakeSource) => void,
  id = K
) {
  const objects = [
    ...OBJECTS.map((o) => ({ ...o, rights: CREATE_RIGHTS })),
    note,
    plan,
  ]
  const fake = createFakeSource({ objects, epoch: "e".repeat(64) })
  fake.insert(TASK, taskValues(1))
  fake.insert(TASK, taskValues(2))
  const row = (n: number, title: string, link: object, org = S) => ({
    ...{ ref: key(n), org, title },
    ...link,
  })
  fake.insert(NOTE, row(11, "alpha", { task: K, closedBy: key(2) }))
  fake.insert(NOTE, row(12, "beta", { task: K, closedBy: K }))
  fake.insert(NOTE, row(13, "gamma", { task: key(2), closedBy: null }))
  fake.insert(PLAN, row(21, "mine", { about: { type: TASK, id: K } }))
  fake.insert(PLAN, row(22, "theirs", { about: { type: TASK, id: key(2) } }))
  grant(fake, rights)
  before?.(fake)
  const { runtime, wire } = createTestRuntime({
    fake,
    catalog: testCatalog(objects),
  })
  runtimes.push(runtime)
  const catalog = {
    ...testCatalog(objects),
    interface: {
      objects: [
        {
          id: task.id,
          form: {
            ...{ arrangement: "auto", threshold: 4, customizable: true },
            elements,
          },
        },
      ],
    },
  } as unknown as ClientCatalog
  const openCard = vi.fn()
  const adapter = {
    openCard,
    list: () => undefined,
    newCard: () => () => {},
    useExitGuard: () => {},
    leave: (proceed: () => void) => proceed(),
    openReport: () => undefined,
    useLeaving: () => false,
  }
  render(
    createElement(
      MessagesProvider,
      { locale: "en" },
      createElement(
        CatalogProvider,
        { catalog },
        createElement(
          SelectedScopeProvider,
          { value: { org: T } },
          createElement(
            NavigationProvider,
            { adapter },
            createElement(
              DataRuntimeProvider,
              { holder: createRuntimeHolder(runtime) },
              createElement(
                DeviceSettingsProvider,
                null,
                createElement(CardHost, { object: TASK, id })
              )
            )
          )
        )
      )
    )
  )
  await flush()
  const card = document.querySelector<HTMLElement>('[data-region="card"]')!
  const panel = () =>
    card.querySelector<HTMLElement>('[role="tabpanel"]:not([hidden])')!
  const window = () => document.querySelector<HTMLElement>('[role="dialog"]')
  const search = () =>
    panel().querySelector<HTMLInputElement>('[role="search"] input')!
  return {
    ...{ card, fake, wire, runtime, openCard, panel, window, search },
    grant: async (next: ReturnType<typeof rightsOf>) => {
      grant(fake, next)
      // Два повернення на вкладку поспіль ядро зливає в одне.
      if (vi.isFakeTimers())
        await act(async () => void (await vi.advanceTimersByTimeAsync(5_000)))
      act(() => {
        runtime.suspend()
        runtime.resume()
      })
      await flush()
    },
    tabs: () => screen.queryAllByRole("tab").map((t) => t.textContent),
    active: () =>
      screen.getAllByRole("tab").find((t) => t.ariaSelected === "true")
        ?.textContent ??
      card.querySelector('[role="tab"][aria-selected="true"]')?.textContent,
    go: async (name: string) => {
      act(() => void fireEvent.click(screen.getByRole("tab", { name })))
      await flush()
    },
    titles: () =>
      [...panel().querySelectorAll('[data-row-key] [data-field="title"]')].map(
        (cell) => cell.textContent
      ),
    row: (n: number) =>
      panel().querySelector<HTMLElement>(
        `[data-row-key="${key(n)}"] [role="row"]`
      )!,
    create: () =>
      panel().querySelector<HTMLButtonElement>('[data-action="create"]'),
    hint: () => panel().querySelector('[data-hint="created"]')?.textContent,
    find: async (text: string) => {
      act(() => void fireEvent.change(search(), { target: { value: text } }))
      act(() => void fireEvent.keyDown(search(), { key: "Enter" }))
      await flush()
    },
    field: (name: string, root: HTMLElement | null = card) =>
      root!.querySelector<HTMLInputElement>(`[data-field="${name}"]`)!,
  }
}
type Opened = Awaited<ReturnType<typeof opened>>

const NOTES = list(601, note, 511)

async function typeInWindow(o: Opened, title: string) {
  act(() => void fireEvent.click(o.create()!))
  await flush()
  await settleFocus()
  const input = o.field("title", o.window())
  act(() => void fireEvent.change(input, { target: { value: title } }))
}

async function createNote(o: Opened, title: string) {
  await typeInWindow(o, title)
  const save = [...o.window()!.querySelectorAll("button")].find(
    (b) => b.textContent === en["action.save"]
  )!
  act(() => void fireEvent.click(save))
  await flush()
  await settleFocus()
}

it("вкладка показує лише рядки цього запису в його скоупі й читає, коли її відкрито", async () => {
  const o = await opened([TITLE, NOTES, list(602, plan, 521)])
  expect(o.tabs()).toEqual([en["card.main"], "Notes", "Plans"])
  expect(readsOf(o.fake, NOTE)).toEqual([])
  expect(readsOf(o.fake, PLAN)).toEqual([])

  await o.go("Notes")
  expect(o.titles()).toEqual(["alpha", "beta"])
  expect(readsOf(o.fake, PLAN)).toEqual([])
  await o.go("Plans")
  expect(o.titles()).toEqual(["mine"])

  await o.go("Notes")
  act(() => void fireEvent.click(o.row(12)))
  expect(o.openCard.mock.calls).toEqual([[NOTE, key(12)]])
})

it("заголовок видно, лише коли список на вкладці не сам", async () => {
  const both: CatalogFormElement = {
    ...{ type: "tabs", id: uuid(610), movable: true },
    children: [
      {
        ...{ type: "tab", id: uuid(611), title: { en: "Both" }, movable: true },
        children: [list(603, note, 511), list(604, plan, 521)],
      },
    ],
  }
  const o = await opened([TITLE, NOTES, both])
  const titles = () =>
    [...o.panel().querySelectorAll("h2")].map((h) => [
      h.textContent,
      h.className,
    ])
  await o.go("Notes")
  expect(titles()).toEqual([["Notes", "simetra-hidden-text"]])
  await o.go("Both")
  expect(titles()).toEqual([
    ["Notes", "simetra-list__title"],
    ["Plans", "simetra-list__title"],
  ])
})

it("закрита вкладка тримає пошук, а картка — введене", async () => {
  const o = await opened([TITLE, NOTES])
  act(
    () =>
      void fireEvent.change(o.field("title"), { target: { value: "edited" } })
  )
  await o.go("Notes")
  await o.find("al")
  expect(o.titles()).toEqual(["alpha"])
  await o.go(en["card.main"])
  expect(o.field("title").value).toBe("edited")
  await o.go("Notes")
  expect(o.search().value).toBe("al")
  expect(o.titles()).toEqual(["alpha"])
})

it("право питають у скоупі картки: лише там, де його дано", async () => {
  // У вибраному T права немає на нотатки, а плани можна лише в T.
  const o = await opened(
    [TITLE, NOTES, list(602, plan, 521)],
    rightsOf(["note", S], ["plan", T])
  )
  expect(o.tabs()).toEqual([en["card.main"], "Notes"])
})

it("право забрали — вкладки немає, відкрито першу", async () => {
  vi.useFakeTimers()
  const o = await opened([TITLE, NOTES, list(602, plan, 521)])
  await o.go("Notes")
  await o.grant(rightsOf(["plan", S]))
  expect(o.tabs()).toEqual([en["card.main"], "Plans"])
  expect(o.active()).toBe(en["card.main"])

  // Право повернулось: людина вже працює на іншій вкладці, там і лишається.
  await o.grant(rightsOf(["note", S], ["plan", S]))
  expect(o.tabs()).toEqual([en["card.main"], "Notes", "Plans"])
  expect(o.active()).toBe(en["card.main"])
})

it("право забрали, коли у вікні вже набрано, — введене лишається", async () => {
  const o = await opened([TITLE, NOTES])
  await o.go("Notes")
  await typeInWindow(o, "long text")
  await o.grant(
    snapshotOf([readRow(S), readRow(S, { object: "organization" })])
  )
  expect(o.tabs()).toEqual([])
  expect(o.field("title", o.window()).value).toBe("long text")
})

it("доки права невідомі: непоказана вкладка чекає, показана лишається", async () => {
  vi.useFakeTimers()
  const o = await opened([TITLE, NOTES], undefined, (fake) => {
    fake.rightsError = { code: "command.unavailable" }
  })
  const wait = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms)
      await settle()
    })
  const answer = () => o.runtime.can("read", NOTE, { scope: S })
  expect(answer()).toBe("awaiting-snapshot")
  expect(o.tabs()).toEqual([])
  for (let i = 0; i < 50; i++) await wait(200)
  expect(answer()).toBe("server-decides")
  expect(o.tabs()).toEqual([en["card.main"], "Notes"])

  o.fake.rightsError = undefined
  o.fake.holdRights = true
  act(() => {
    o.runtime.suspend()
    o.runtime.resume()
  })
  await wait(20)
  expect(answer()).toBe("awaiting-snapshot")
  expect(o.tabs()).toEqual([en["card.main"], "Notes"])
})

it("«Створити» — у вікні над карткою: зв'язок і скоуп уже є, введене ціле", async () => {
  const o = await opened([TITLE, NOTES])
  act(
    () =>
      void fireEvent.change(o.field("title"), { target: { value: "edited" } })
  )
  await o.go("Notes")
  await createNote(o, "aaa")
  const written = o.wire.calls.flatMap(({ request }) =>
    request.type === "run" ? [request.operation] : []
  )
  expect(written).toMatchObject([
    {
      action: "create",
      object: note.id,
      // Скоуп їде колонкою, а не окремим полем запиту.
      values: { title: "aaa", task_id: K, org_id: S },
    },
  ])
  expect(o.window()).toBeNull()
  expect(askedQuestion()).toBeNull()
  expect([...o.titles()].sort()).toEqual(["aaa", "alpha", "beta"])
  expect(o.hint()).toBe(en["list.created"])
  expect(document.activeElement?.textContent).toContain("aaa")
  await vi.waitFor(() => expect(scrolledTo).toEqual([document.activeElement]))
  expect(o.field("title").value).toBe("edited")
})

it("вікно з введеним питає, перш ніж закритись", async () => {
  const o = await opened([TITLE, NOTES])
  await o.go("Notes")
  await createNote(o, "aaa")
  const said = () => o.panel().querySelector('[data-hint="created"]')
  const first = said()
  await typeInWindow(o, "x")
  // Слова про попередній створений під новим вікном уже неправда.
  expect(said()).toBeNull()
  act(pressEscape)
  expect(askedQuestion()).not.toBeNull()
  expect(o.window()).not.toBeNull()
  act(confirmDiscard)
  await flush()
  expect(o.window()).toBeNull()
  expect(said()).toBeNull()
  await createNote(o, "bbb")
  expect(said()).not.toBe(first)
  expect(o.hint()).toBe(en["list.created"])
})

it("нове не підпало під пошук — людина читає, що його збережено", async () => {
  const o = await opened([TITLE, NOTES])
  await o.go("Notes")
  await o.find("al")
  await createNote(o, "zzz")
  expect(o.titles()).toEqual(["alpha"])
  expect(o.hint()).toBe(en["list.createdNotShown"])
  expect(document.activeElement).toBe(o.create())
  await o.find("")
  expect([...o.titles()].sort()).toEqual(["alpha", "beta", "zzz"])
  expect(o.hint()).toBeUndefined()
})

it("посилання, якого створення не пише, «Створити» не пропонує", async () => {
  const o = await opened([TITLE, NOTES, list(605, note, 512)])
  expect(o.tabs()).toEqual([en["card.main"], "Notes: Task", "Notes: Closed by"])
  await o.go("Notes: Task")
  expect(o.create()).not.toBeNull()
  await o.go("Notes: Closed by")
  expect(o.titles()).toEqual(["beta"])
  expect(o.create()).toBeNull()
})

it("область рядків — за вмістом і лише частина екрана; порожня — коротка", async () => {
  const o = await opened([TITLE, NOTES])
  await o.go("Notes")
  const area = () => o.panel().querySelector<HTMLElement>("[data-scroll]")!
  const height = (rows: number) =>
    `min(calc(var(--spacing-table-head) + ${rows} * var(--spacing-row)), var(--spacing-area-max))`
  expect(area().style.maxHeight).toBe(height(2))
  for (let n = 31; n < 61; n++)
    o.fake.insert(NOTE, {
      ...{ ref: key(n), org: S, title: `many ${n}`, task: K, closedBy: null },
    })
  await o.find("many")
  expect(area().style.maxHeight).toBe(height(10))
  await o.find("nothing")
  const still = o.panel().querySelector<HTMLElement>(".simetra-list__still")!
  expect([still.style.height, still.style.minHeight]).toEqual(["", height(3)])
})

it("картка пам'ятає вкладку свого запису; «Основне» її забуває", async () => {
  const elements = [TITLE, NOTES, list(602, plan, 521)]
  const again = (id = K) => {
    cleanup()
    return opened(elements, undefined, undefined, id)
  }
  const first = await opened(elements)
  await first.go("Notes")
  expect((await again()).active()).toBe("Notes")
  // Інший запис того самого об'єкта — своя пам'ять.
  expect((await again(key(2))).active()).toBe(en["card.main"])
  const back = await again()
  expect(back.titles()).toEqual(["alpha", "beta"])
  await back.go(en["card.main"])
  expect((await again()).active()).toBe(en["card.main"])
})

it("запам'ятованої вкладки вже немає — відкрито першу", async () => {
  const o = await opened([TITLE, NOTES, list(602, plan, 521)])
  await o.go("Notes")
  cleanup()
  // Форма змінилась.
  const other = await opened([TITLE, list(602, plan, 521)])
  expect(other.active()).toBe(en["card.main"])
  cleanup()
  // Право забрано.
  const denied = await opened(
    [TITLE, NOTES, list(602, plan, 521)],
    rightsOf(["plan", S])
  )
  expect(denied.active()).toBe(en["card.main"])
})

it("доки права читаються, запам'ятована вкладка чекає: рядків не читає, іншої не відкриває", async () => {
  // Другий список — на оголошеній вкладці: чекає вона, а не він сам.
  const declared: CatalogFormElement = {
    ...{ type: "tabs", id: uuid(620), movable: true },
    children: [
      {
        ...{ type: "tab", id: uuid(621), title: { en: "Own" }, movable: true },
        children: [list(602, plan, 521)],
      },
    ],
  }
  const elements = [TITLE, NOTES, declared]
  await (await opened(elements)).go("Notes")
  cleanup()
  // Знімка прав немає, а картку вже прочитано: сервер відмовляє саме в ньому.
  const fail = (fake: FakeSource) =>
    void (fake.rightsError = { code: "command.unavailable" })
  vi.useFakeTimers()
  const answered = async (o: Opened) => {
    for (let i = 0; i < 50; i++)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200)
        await settle()
      })
    expect(o.runtime.can("read", NOTE, { scope: S })).toBe("server-decides")
  }
  const o = await opened(elements, undefined, fail)
  expect(o.tabs()).toEqual([en["card.main"], "Notes"])
  expect(o.active()).toBe("Notes")
  expect(o.panel().querySelector('[data-loading="related"]')).not.toBeNull()
  expect(readsOf(o.fake, NOTE)).toEqual([])
  await answered(o)
  expect(o.active()).toBe("Notes")
  expect(o.panel().querySelector('[data-loading="related"]')).toBeNull()
  expect(readsOf(o.fake, NOTE)).not.toEqual([])

  cleanup()
  const chosen = await opened(elements, undefined, fail)
  await chosen.go(en["card.main"])
  await answered(chosen)
  expect(chosen.tabs()).toEqual([en["card.main"], "Notes", "Own"])
  expect(chosen.active()).toBe(en["card.main"])

  await chosen.go("Own")
  cleanup()
  const own = await opened(elements, undefined, fail)
  expect(own.tabs()).toEqual([en["card.main"], "Own"])
  expect(own.active()).toBe("Own")
})
