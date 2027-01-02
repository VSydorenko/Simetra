// @vitest-environment jsdom
import { act, fireEvent, render } from "@testing-library/react"
import { createElement, Fragment, type ReactElement } from "react"
import { renderToString } from "react-dom/server"
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"
import { DataRuntimeProvider, useCanEach } from "simetra/data/react"
import {
  CommandFailure,
  catalogIndex,
  operationFromWire,
  standardElementId,
  type CatalogEntry,
  type DocumentBody,
  type WireOperation,
} from "simetra/model"
import { createRuntimeHolder } from "../../../data/runtime/holder"
import {
  TASK,
  key,
  settle,
  isPage,
  org,
  readsOf,
  task,
  taskValues,
} from "../../../data/store/__tests__/core-support"
import { createFakeSource } from "../../../data/store/testing/fake-source"
import {
  createTestRuntime,
  readGrant,
  testCatalog,
} from "../../../data/store/testing/test-runtime"
import { catalogRights } from "../../../model/runtime/__tests__/entries"
import { pressEscape, settleFocus } from "../../__tests__/dialog.support"
import { client, reference, target } from "../../__tests__/ref-targets"
import { CatalogProvider } from "../../catalog"
import { en } from "../../model/messages"
import { NavigationProvider } from "../../navigation"
import {
  ChosenDocument,
  type ChosenDocumentChoice,
} from "../../settings/chosen-document"
import {
  DeviceSettingsProvider,
  useDeviceSetting,
} from "../../settings/device-settings"
import { preloadChoice } from "../../settings/preload-choice"
import { drivenChoice } from "../../settings/__tests__/driven-choice.support"
import {
  OBJECT,
  documentsCatalog,
  documentsEntry,
} from "../../settings/__tests__/documents.support"
import {
  EPOCH,
  at,
  fillColumns,
  flush,
} from "../../settings/__tests__/port.support"
import { LIST_HEIGHT } from "../geometry"
import {
  useListChoice,
  type ListChoice,
  type ListScreenChoice,
} from "../list-choice"
import { availableColumns, usualColumns } from "../list-columns"
import { ListHost, listQuery, type ListHostProps } from "../list-host"
import type { DeclaredField } from "../screen-choice"
import type { LookChoice } from "../table-look"

/** Вибір колонок людиною: від документа в базі до екрана й назад. */

const NO_ACCESS = en["value.missing.unavailable"]
const idOf = (name: string) => standardElementId(task.id, { logicalName: name })
const listed: CatalogEntry = {
  ...task,
  attributes: task.attributes.map((a) => ({ ...a, id: a.id ?? idOf(a.name) })),
}
const id = (name: string) => listed.attributes.find((a) => a.name === name)!.id!

let documents: CatalogEntry
beforeAll(async () => {
  const { rights, ...rest } = documentsEntry(await documentsCatalog())
  expect(rights).toBeDefined()
  documents = rest
})

const undo: (() => void)[] = []
afterEach(() => {
  for (const one of undo.splice(0)) one()
})

/** Тіло, яке пишемо. */
const kept = (choice: object) => ({
  kind: "listVariant",
  format: 4,
  ...choice,
})
const chosen = (...columns: string[]) => kept({ columns })
/** Тіло старішого формату: 3 — без полів над списком, 2 — ще й без вигляду. */
const keptBefore = (format: 2 | 3, choice: object) => ({
  ...kept(choice),
  format,
})
/** Тіло формату 1: самі колонки. */
const chosenBefore = (...columns: string[]) => ({
  kind: "listVariant",
  format: 1,
  columns,
})

async function mount(
  body?: unknown,
  options: {
    denied?: true
    /** Застосунок особистих документів не тримає. */
    nowhere?: true
    /** Вибір прочитав завантажувач маршруту. */
    preloaded?: true
    /** Екран замість списку. */
    screen?: ReactElement
    /** Остання дія перед показом. */
    prepare?(fake: ReturnType<typeof createFakeSource>): void
    /** Об'єкт списку і його цілі замість типових. */
    entry?: CatalogEntry
    targets?: readonly CatalogEntry[]
    seed?(fake: ReturnType<typeof createFakeSource>): void
    list?: Partial<ListHostProps>
  } = {}
) {
  // Право лише на читання: створити свій документ людина не може.
  const store = options.denied
    ? { ...documents, rights: catalogRights() }
    : documents
  const objects = [
    options.entry ?? listed,
    org,
    ...(options.nowhere ? [] : [store]),
    ...(options.targets ?? []),
  ]
  const fake = createFakeSource({ objects, epoch: EPOCH })
  fillColumns(fake)
  if (options.seed === undefined) fake.insert(TASK, taskValues(1))
  else options.seed(fake)
  if (body !== undefined)
    fake.insert(OBJECT, {
      ref: key(500),
      description: "listVariant",
      documentKind: "listVariant",
      target: task.id,
      sharing: "personal",
      deletionMark: false,
      createdAt: at(1),
      updatedAt: at(1),
      body: body as DocumentBody,
    })
  const catalog = testCatalog(objects)
  const { runtime } = createTestRuntime({ fake, catalog })
  undo.push(() => runtime.dispose())
  const serve = fake.server.run
  const run = vi.spyOn(fake.server, "run")
  const read = vi.spyOn(fake.server, "read")
  if (options.preloaded)
    await preloadChoice(
      runtime,
      catalogIndex(catalog.objects),
      "listVariant",
      task.id
    )
  options.prepare?.(fake)
  const openCard = vi.fn()
  const tree = createElement(
    CatalogProvider,
    { catalog },
    createElement(
      NavigationProvider,
      {
        adapter: {
          openCard,
          list: () => undefined,
          newCard: () => undefined,
          openReport: () => undefined,
          useExitGuard: () => {},
          leave: (proceed: () => void) => proceed(),
          useLeaving: () => false,
        },
      },
      createElement(
        DataRuntimeProvider,
        { holder: createRuntimeHolder(runtime) },
        options.screen ??
          createElement(ListHost, { object: TASK, ...options.list })
      )
    )
  )
  // До показу: те, що прочитав маршрут, і нічого більше.
  const served = renderToString(tree)
  const view = render(tree)
  await flush()
  const c = view.container
  const button = (text: string) =>
    [...document.querySelectorAll<HTMLElement>("button")].find((b) =>
      b.textContent?.startsWith(text)
    )!
  return {
    ...view,
    /** Перша розмітка сервера. */
    served,
    fake,
    catalog,
    openCard,
    /** Сервер без підміни. */
    serve,
    run,
    read,
    button,
    headers: () =>
      [
        ...c.querySelectorAll<HTMLElement>("[data-column][role=columnheader]"),
      ].map((h) => h.dataset.column),
    async open() {
      await act(async () => button(en["action.tableSettings"]).click())
      await settleFocus()
    },
    async close() {
      act(pressEscape)
      await settleFocus()
    },
    toggle: (name: string) =>
      act(async () =>
        document
          .querySelector<HTMLInputElement>(
            `[data-region="all-fields"] [data-column="${name}"] input`
          )!
          .click()
      ),
    problem: () =>
      c.querySelector('[data-region="columns-problem"]')?.textContent,
    /** Тіла документів, які не позначено; ключ нового дає його запис. */
    stored: () => {
      const keys = run.mock.calls.flatMap(([request]) => {
        const wire = (request as { operation?: WireOperation }).operation
        const op = wire && operationFromWire(fake.index, wire)
        return op?.ok === true && "id" in op.value
          ? [op.value.id as string]
          : []
      })
      return [...new Set([key(500), ...keys])]
        .flatMap((k) => fake.row(OBJECT, k)?.values ?? [])
        .filter((values) => values.deletionMark !== true)
        .map((values) => values.body)
    },
  }
}

describe("the columns a person chose", () => {
  it("are shown in their order; a change is shown at once, written once and reads no rows", async () => {
    const o = await mount(
      chosenBefore(id("status"), "gone#column", id("title"))
    )
    expect(o.headers()).toEqual(["status", "title"])
    await o.open()
    const reads = o.read.mock.calls.length
    await o.toggle("subject")
    expect(o.headers()).toEqual(["status", "title", "subject"])
    await o.toggle("status")
    expect(o.headers()).toEqual(["title", "subject"])
    expect(o.read.mock.calls.length).toBe(reads)
    expect(o.run).not.toHaveBeenCalled()
    await o.close()
    await flush()
    expect(o.run).toHaveBeenCalledTimes(1)
    // Колонка, якої ця збірка не знає, лишилась на місці: перед нею нічого немає.
    expect(o.stored()).toEqual([
      chosen("gone#column", id("title"), id("subject")),
    ])
    expect(o.headers()).toEqual(["title", "subject"])
  })

  it("are kept when the page is left right after the choice", async () => {
    const o = await mount()
    await o.open()
    await o.toggle("subject")
    o.unmount()
    await flush()
    expect(o.stored()).toEqual([chosen(id("title"), id("status"))])
  })

  it("the usual columns are kept too when the page is left at once", async () => {
    const o = await mount(chosen(id("status")))
    await o.open()
    act(() => o.button(en["columns.usual"]).click())
    o.unmount()
    await flush()
    expect(o.stored()).toEqual([])
  })

  it("a late refusal of an older write does not bring the old choice back", async () => {
    const o = await mount(chosen(id("title"), id("status"), id("subject")))
    let refuse = () => {}
    o.run.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          refuse = () =>
            reject(
              new CommandFailure({
                code: "command.forbidden",
                fate: "not_applied",
              })
            )
        })
    )
    await o.open()
    await o.toggle("subject")
    await o.close()
    await o.open()
    await o.toggle("status")
    await o.close()
    refuse()
    await flush()
    expect(o.stored()).toEqual([chosen(id("title"))])
    expect(o.headers()).toEqual(["title"])
    expect(o.problem()).toBeUndefined()
  })

  it("the last one stays; the usual columns take the document out", async () => {
    const o = await mount(chosen(id("status")))
    await o.open()
    expect(
      document.querySelector<HTMLInputElement>(
        '[data-region="all-fields"] [data-column="status"] input'
      )!.disabled
    ).toBe(true)
    await act(async () => o.button(en["columns.usual"]).click())
    await flush()
    expect(o.stored()).toEqual([])
    expect(o.headers()).toEqual(["title", "status", "subject"])
  })

  it("a damaged choice: the usual columns, the reason, and no write over it", async () => {
    const o = await mount({ ...chosen(), extra: 1 })
    expect(o.headers()).toEqual(["title", "status", "subject"])
    expect(o.problem()).toContain(en["state.documentDamaged"])
    expect(
      o.button(en["action.tableSettings"]).getAttribute("aria-disabled")
    ).toBe("true")
    expect(o.run).not.toHaveBeenCalled()
  })

  it("without the right to keep a choice: no button and no warning", async () => {
    const o = await mount({ ...chosen(), extra: 1 }, { denied: true })
    expect(o.headers()).toEqual(["title", "status", "subject"])
    expect(o.button(en["action.tableSettings"])).toBeUndefined()
    expect(o.problem()).toBeUndefined()
  })

  it("a refused write leaves the columns on the screen and is repeated", async () => {
    const o = await mount()
    await o.open()
    await o.toggle("subject")
    o.run.mockImplementationOnce(() => {
      throw new CommandFailure({
        code: "command.forbidden",
        fate: "not_applied",
      })
    })
    await o.close()
    await flush()
    expect(o.headers()).toEqual(["title", "status"])
    expect(o.problem()).toContain(en["columns.notSaved"])
    await act(async () => o.button(en["action.retry"]).click())
    await flush()
    expect(o.stored()).toEqual([chosen(id("title"), id("status"))])
    expect(o.problem()).toBeUndefined()
  })

  it("a newer build has written its choice meanwhile: the change stays on the screen, and the person is told to reload", async () => {
    const o = await mount(chosen(id("title"), id("status"), id("subject")))
    const newer = { ...chosen(id("status")), format: 9 }
    o.fake.edit(OBJECT, key(500), { body: newer as unknown as DocumentBody })
    await o.open()
    await o.toggle("subject")
    await o.close()
    await flush()
    expect(o.headers()).toEqual(["title", "status"])
    expect(o.problem()).toContain(en["columns.notSaved"])
    expect(o.problem()).toContain(en["outcome.staleClient"])
    await act(async () => o.button(en["action.retry"]).click())
    await flush()
    expect(o.headers()).toEqual(["title", "status"])
    expect(o.problem()).toContain(en["outcome.staleClient"])
    expect(o.stored()).toEqual([newer])
  })
})

const offered = {
  available: availableColumns(listed, undefined),
  usual: usualColumns(listed, undefined),
}

/** Хук над справжнім документом: ручки, що міняє ширину, хук не знає. */
async function mountHook(
  body?: unknown,
  {
    declared,
    ...options
  }: Parameters<typeof mount>[1] & { declared?: readonly DeclaredField[] } = {}
) {
  const frames: ListScreenChoice[] = []
  const rights: unknown[] = []
  const Probe = ({
    choice,
  }: {
    choice: ChosenDocumentChoice<"listVariant">
  }) => {
    frames.push(useListChoice(offered, choice, declared))
    rights.push(
      ...useCanEach("create", choice.available ? [{ object: OBJECT }] : [])
    )
    return null
  }
  const o = await mount(body, {
    ...options,
    screen: createElement(ChosenDocument<"listVariant">, {
      kind: "listVariant",
      target: task.id,
      anew: false,
      children: (choice) => createElement(Probe, { choice }),
    }),
  })
  const now = () => frames.at(-1)!
  return {
    ...o,
    frames,
    now,
    right: () => rights.at(-1),
    /** Дії одного такту, без кадру між ними. */
    doing: (action: (choice: ListScreenChoice) => void) =>
      act(async () => action(now())),
    names: () => now().columns?.map(({ name }) => name),
    columnsOf: (...names: string[]) =>
      names.map((name) => offered.available.find((c) => c.name === name)!),
  }
}

/** Полотна в jsdom немає: знак тексту — 10 px. Повертає все виміряне. */
function stubCanvas(): string[] {
  const measured: string[] = []
  const spy = vi
    .spyOn(HTMLCanvasElement.prototype, "getContext")
    .mockReturnValue({
      measureText(text: string) {
        measured.push(text)
        return { width: text.length * 10 }
      },
    } as unknown as RenderingContext)
  undo.push(() => spy.mockRestore())
  return measured
}

describe("the widths in the list", () => {
  beforeAll(() => {
    const height = vi
      .spyOn(HTMLElement.prototype, "clientHeight", "get")
      .mockReturnValue(LIST_HEIGHT)
    return () => height.mockRestore()
  })
  const variable = (c: Element, name: string) =>
    c
      .querySelector<HTMLElement>('[role="grid"]')!
      .style.getPropertyValue(`--column-width-${name}`)

  it("are drawn from the choice; all are fitted in the form and go with the defaults", async () => {
    const measured = stubCanvas()
    const o = await mount(kept({ widths: { [id("title")]: 300 } }))
    expect(variable(o.container, "title")).toBe("300px")
    await o.open()
    await act(async () => o.button(en["columns.fit"]).click())
    await o.close()
    await flush()
    const [body] = o.stored() as { columns?: unknown; widths: object }[]
    expect(Object.keys(body!.widths).sort()).toEqual(
      ["title", "status", "subject"].map(id).sort()
    )
    expect(body!.columns).toBeUndefined()
    // Клітинка каже слово переліку, а не його мітку в базі.
    const row = o.container.querySelector('[data-row-key] [role="row"]')!
    for (const cell of row.querySelectorAll(".simetra-list__cell"))
      if (cell.textContent !== "") expect(measured).toContain(cell.textContent)
    await o.open()
    await act(async () => o.button(en["columns.usual"]).click())
    await flush()
    expect(o.stored()).toEqual([])
    expect(variable(o.container, "title")).toBe("var(--spacing-column-lead)")
  })

  it.each([
    ["columns.fit", (stored: readonly unknown[]) => stored.length === 1],
    ["columns.usual", (stored: readonly unknown[]) => stored.length === 0],
  ] as const)(
    "%s leaves the window; «Done» writes at once and gives the focus to its button",
    async (key, isWritten) => {
      stubCanvas()
      const o = await mount(
        key === "columns.fit"
          ? undefined
          : kept({ widths: { [id("title")]: 300 } })
      )
      await o.open()
      await act(async () => o.button(en[key]).click())
      await flush()
      expect(
        document.querySelector('[data-region="table-settings"]')
      ).not.toBeNull()
      await act(async () => o.button(en["action.done"]).click())
      await flush()
      expect(
        document.querySelector('[data-region="table-settings"]')
      ).toBeNull()
      expect(document.activeElement).toBe(
        o.container.querySelector('[data-action="table-settings"]')
      )
      expect(isWritten(o.stored())).toBe(true)
    }
  )

  it("a narrow list has no widths to fit", async () => {
    const sheet = document.createElement("style")
    sheet.textContent = ".simetra-list__head { display: none }"
    document.head.append(sheet)
    undo.push(() => sheet.remove())
    const o = await mount()
    await o.open()
    expect(o.button(en["columns.fit"])).toBeUndefined()
    expect(o.button(en["columns.usual"])).toBeDefined()
  })
})

const settings = () =>
  document.querySelector<HTMLElement>('[data-region="table-settings"]')
const part = (region: "all-fields" | "chosen-columns") =>
  settings()!.querySelector<HTMLElement>(`[data-region="${region}"]`)!
const namesIn = (region: "all-fields" | "chosen-columns") =>
  [...part(region).querySelectorAll<HTMLElement>("[data-column]")].map(
    (one) => one.dataset.column
  )
/** Кнопка рядка «вище», «нижче» чи «прибрати» в складі. */
const inRow = (name: string, action: "up" | "down" | "remove") =>
  part("chosen-columns").querySelector<HTMLElement>(
    `[data-column="${name}"] [data-part="${action}"]`
  )!

describe("the settings window of a list", () => {
  beforeAll(() => {
    const height = vi
      .spyOn(HTMLElement.prototype, "clientHeight", "get")
      .mockReturnValue(LIST_HEIGHT)
    return () => height.mockRestore()
  })

  it("names the table; every field stands as declared, the search finds by a part of a name", async () => {
    const o = await mount(chosen(id("subject"), id("title")))
    await o.open()
    expect(
      document.querySelector('[role="dialog"]')!.getAttribute("aria-label")
    ).toBe(`Settings: ${document.querySelector("h1")!.textContent}`)
    expect(
      [...document.querySelectorAll('[role="tab"]')].map((one) => [
        one.textContent,
        one.getAttribute("aria-selected"),
      ])
    ).toEqual([
      ["Columns", "true"],
      ["Filter", "false"],
      ["Look", "false"],
    ])
    expect(namesIn("all-fields")).toEqual(["title", "status", "subject"])
    expect(namesIn("chosen-columns")).toEqual(["subject", "title"])
    const search = document.activeElement as HTMLInputElement
    expect(search.type).toBe("search")
    fireEvent.change(search, { target: { value: "TAT" } })
    expect(namesIn("all-fields")).toEqual(["status"])
    fireEvent.change(search, { target: { value: "no such" } })
    expect(namesIn("all-fields")).toEqual([])
    expect(part("all-fields").textContent).toContain(en["report.fieldsNone"])
    expect(namesIn("chosen-columns")).toEqual(["subject", "title"])
  })

  it("moves and removes; the focus stays with the row, and of a removed one goes to its neighbour", async () => {
    const o = await mount()
    await o.open()
    const press = async (name: string, action: "up" | "down" | "remove") => {
      inRow(name, action).focus()
      await act(async () => inRow(name, action).click())
    }
    expect(inRow("title", "up").getAttribute("aria-disabled")).toBe("true")
    expect(inRow("subject", "down").getAttribute("aria-disabled")).toBe("true")
    await press("title", "down")
    expect(o.headers()).toEqual(["status", "title", "subject"])
    expect(document.activeElement).toBe(inRow("title", "down"))
    await press("status", "remove")
    expect(o.headers()).toEqual(["title", "subject"])
    expect(document.activeElement).toBe(inRow("title", "remove"))
    await press("subject", "remove")
    expect(document.activeElement).toBe(inRow("title", "remove"))
    // Порожній список себе не пояснює: остання лишається, і сказано чому.
    await press("title", "remove")
    expect(o.headers()).toEqual(["title"])
    for (const one of [
      inRow("title", "remove"),
      part("all-fields").querySelector('[data-column="title"] input')!,
    ])
      expect(
        document.getElementById(one.getAttribute("aria-describedby")!)
          ?.textContent
      ).toBe(en["columns.last"])
  })

  it("is one on the page: the settings of another table take its place and write its changes", async () => {
    const o = await mount(undefined, {
      screen: createElement(
        Fragment,
        null,
        createElement(ListHost, { object: TASK }),
        createElement(ListHost, { object: TASK })
      ),
    })
    const buttons = () =>
      [
        ...o.container.querySelectorAll<HTMLElement>(
          '[data-action="table-settings"]'
        ),
      ].map((one) => one.getAttribute("aria-expanded"))
    await o.open()
    await o.toggle("subject")
    expect(buttons()).toEqual(["true", "false"])
    const second = o.container.querySelectorAll<HTMLElement>(
      '[data-action="table-settings"]'
    )[1]!
    await act(async () => second.click())
    await settleFocus()
    expect(buttons()).toEqual(["false", "true"])
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1)
    // Фокус уже в новому вікні: попереднє не забрало його на свою кнопку.
    expect(settings()!.contains(document.activeElement)).toBe(true)
    await flush()
    expect(o.stored()).toEqual([chosen(id("title"), id("status"))])
    act(pressEscape)
    await settleFocus()
    expect(document.activeElement).toBe(second)
  })

  it("a press of a row closes it and writes what has changed", async () => {
    const o = await mount()
    await o.open()
    await o.toggle("subject")
    await act(async () =>
      o.container
        .querySelector<HTMLElement>('[data-row-key] [role="row"]')!
        .click()
    )
    expect(o.openCard).toHaveBeenCalledOnce()
    expect(settings()).toBeNull()
    await flush()
    expect(o.stored()).toEqual([chosen(id("title"), id("status"))])
  })

  /** Набирає умову на `title` у вікні, відкритому на «Відборі». */
  const typeTitle = async (
    o: Awaited<ReturnType<typeof mount>>,
    value: string
  ) => {
    await act(async () => o.button(en["action.filter"]).click())
    await settleFocus()
    await act(async () =>
      document
        .querySelector<HTMLInputElement>(
          '[data-region="filter-fields"] [data-column="title"] input'
        )!
        .click()
    )
    await act(
      async () =>
        void fireEvent.change(
          document.querySelector(
            '[data-condition="title"] .simetra-filter-card__value input'
          )!,
          { target: { value } }
        )
    )
  }

  it("a press of a row lets the condition typed just before go first, while the address is still of the list", async () => {
    const done: string[] = []
    const onSearch = vi.fn<NonNullable<ListHostProps["onSearch"]>>(
      (change) => void done.push(JSON.stringify(change({})))
    )
    const o = await mount(undefined, { list: { search: {}, onSearch } })
    o.openCard.mockImplementation(() => void done.push("card"))
    await typeTitle(o, "x")
    await act(async () =>
      o.container
        .querySelector<HTMLElement>('[data-row-key] [role="row"]')!
        .click()
    )
    expect(done).toEqual(['{"filter":{"title":{"contains":"x"}}}', "card"])
  })

  it.each<[string, unknown, Parameters<typeof mount>[1]]>([
    ["nowhere to keep a choice", undefined, { nowhere: true }],
    ["no right to keep one", undefined, { denied: true }],
    ["the choice is damaged", { ...chosen(), extra: 1 }, {}],
  ])(
    "%s: the window has the filter alone, and it acts",
    async (_, body, options) => {
      const o = await mount(body, options)
      await typeTitle(o, "none such")
      expect(document.querySelectorAll('[role="tab"]')).toHaveLength(0)
      expect(document.querySelector('[data-region="all-fields"]')).toBeNull()
      expect(settings()!.textContent).not.toContain(en["columns.usual"])
      await o.close()
      expect(
        o.container.querySelector('[data-filter="title"]')!.textContent
      ).toBe("title: contains «none such»")
      expect(o.container.querySelectorAll("[data-row-key]")).toHaveLength(0)
    }
  )

  it("what is not saved is told in the window too, once for a reader", async () => {
    const o = await mount()
    await o.open()
    await o.toggle("subject")
    o.run.mockImplementationOnce(() => {
      throw new CommandFailure({
        code: "command.forbidden",
        fate: "not_applied",
      })
    })
    await o.close()
    await o.open()
    expect(settings()!.textContent).toContain(en["columns.notSaved"])
    expect(
      [...document.querySelectorAll('[role="status"]')].filter((one) =>
        one.textContent?.includes(en["columns.notSaved"])
      )
    ).toHaveLength(1)
  })

  describe("over the end of the table", () => {
    /** Панель стоїть від `panel`, таблиця — від 200 до 1000, колонки по 400. */
    const layout = (panel: number) => {
      const scrollTo = vi.fn()
      Object.assign(HTMLElement.prototype, { scrollTo })
      const rect = vi
        .spyOn(HTMLElement.prototype, "getBoundingClientRect")
        .mockImplementation(function (this: HTMLElement) {
          const at = [...(this.parentElement?.children ?? [])].indexOf(this)
          return this.role === "dialog"
            ? new DOMRect(panel, 0, 720, 800)
            : this.role === "columnheader"
              ? new DOMRect(200 + at * 400, 0, 400, 30)
              : new DOMRect(200, 0, 800, 500)
        })
      undo.push(() => {
        rect.mockRestore()
        delete (HTMLElement.prototype as Partial<HTMLElement>).scrollTo
      })
      /** Прокрутки таблиці вбік: угору-вниз список гортає сам. */
      return () =>
        scrollTo.mock.calls.flatMap(([to], i) =>
          (to as ScrollToOptions).left === undefined ||
          !(scrollTo.mock.contexts[i] as HTMLElement).matches("[data-scroll]")
            ? []
            : [to as unknown]
        )
    }
    const room = (c: Element) =>
      c
        // Контейнер, чию ширину питає закріплення, а не сама область.
        .querySelector<HTMLElement>('[role="grid"]')!
        .style.getPropertyValue("--spacing-table-cover")

    it("the table gets as much room after its columns; a new column comes into view", async () => {
      const scrolled = layout(700)
      const o = await mount(chosen(id("title")))
      await o.open()
      expect(room(o.container)).toBe("300px")
      await o.toggle("status")
      // Друга колонка кінчається на 1000, а видно до 700.
      const once = [{ left: 300, behavior: "smooth" }]
      expect(scrolled()).toEqual(once)
      await act(async () => inRow("status", "up").click())
      expect(scrolled()).toEqual(once)
      await o.close()
      expect(room(o.container)).toBe("")
    })

    it("a new column wider than what is seen starts after the pinned one, not under it", async () => {
      const scrolled = layout(700)
      const o = await mount(chosen(id("title")))
      o.container
        .querySelector<HTMLElement>("[data-scroll]")!
        .style.setProperty("scroll-padding-left", "374px")
      await o.open()
      await o.toggle("status")
      // Початок колонки — на 600, закріплена кінчається на 574.
      expect(scrolled()).toEqual([{ left: 26, behavior: "smooth" }])
    })

    it("a table covered whole gets no room and is not scrolled", async () => {
      const scrolled = layout(0)
      const o = await mount(chosen(id("title")))
      await o.open()
      await o.toggle("status")
      expect(room(o.container)).toBe("")
      expect(scrolled()).toEqual([])
    })
  })
})

describe("the section «Look» of a list", () => {
  /** Екран `page` px: область від 232, панель 720 px — чи на весь екран. */
  const screenOf = (page: number) => {
    const size = { page }
    const rect = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        const panel = size.page <= 760 ? size.page : 720
        const menu = size.page <= 760 ? 0 : 232
        return this.role === "dialog"
          ? new DOMRect(size.page - panel, 0, panel, 800)
          : new DOMRect(menu, 0, size.page - menu, 500)
      })
    vi.stubGlobal("matchMedia", () => ({ matches: size.page <= 760 }))
    undo.push(() => {
      rect.mockRestore()
      vi.unstubAllGlobals()
    })
    return (next: number) => {
      size.page = next
      act(() => void window.dispatchEvent(new Event("resize")))
    }
  }
  const look = () =>
    settings()!.querySelector<HTMLElement>('[data-region="table-look"]')!
  const switches = () =>
    [...look().querySelectorAll<HTMLInputElement>("input")].map((one) => [
      one.closest<HTMLElement>("[data-look]")!.dataset.look,
      one.checked,
    ])
  const box = (name: string) =>
    look().querySelector<HTMLInputElement>(`[data-look="${name}"] input`)!
  const press = (name: string) => act(async () => box(name).click())
  const wordsOf = (name: string) => {
    const ref = box(name).getAttribute("aria-describedby")
    return ref === null ? null : document.getElementById(ref)!.textContent
  }
  const WAITS = "Takes effect when you close the settings."
  const openLook = async (o: Awaited<ReturnType<typeof mount>>) => {
    await o.open()
    await act(async () =>
      settings()!.querySelector<HTMLElement>('[data-tab="look"]')!.click()
    )
  }

  it("shows what is in force; a switch acts and is written at once, as its value", async () => {
    screenOf(1920)
    const o = await mount()
    await openLook(o)
    const grid = o.container.querySelector('[role="grid"]')!
    expect(switches()).toEqual([
      ["stripes", false],
      ["lines", false],
      ["pinned", true],
      ["dense", false],
    ])
    for (const [name, attribute, body] of [
      ["stripes", "data-stripes", { stripes: true }],
      ["lines", "data-lines", { stripes: true, lines: true }],
      ["pinned", "data-pinned", { stripes: true, lines: true, pinned: false }],
    ] as const) {
      const was = grid.hasAttribute(attribute)
      await press(name)
      expect(grid.hasAttribute(attribute)).toBe(!was)
      await flush()
      expect(o.stored()).toStrictEqual([kept({ look: body })])
    }
    await press("dense")
    expect(grid.getAttribute("data-density")).toBe("compact")
    await press("dense")
    expect(grid.getAttribute("data-density")).toBe("comfortable")
    await flush()
    const all = { stripes: true, lines: true, pinned: false, dense: false }
    expect(o.stored()).toStrictEqual([kept({ look: all })])
  })

  it("«Restore defaults» of the section takes the look alone, of the columns — all but it", async () => {
    screenOf(1920)
    const columns = [id("subject"), id("title")]
    const widths = { [id("title")]: 300 }
    const o = await mount(kept({ columns, widths, look: { stripes: true } }))
    await openLook(o)
    expect(settings()!.textContent).toContain(en["tableLook.usualNote"])
    expect(o.button(en["columns.fit"])).toBeUndefined()
    await act(async () => o.button(en["columns.usual"]).click())
    await flush()
    expect(o.stored()).toStrictEqual([kept({ columns, widths })])
    expect(switches()[0]).toEqual(["stripes", false])
    expect(o.headers()).toEqual(["subject", "title"])
  })

  it("the window opens on the columns; the other section loses nothing typed", async () => {
    const o = await mount()
    await o.open()
    const search = document.activeElement as HTMLInputElement
    fireEvent.change(search, { target: { value: "tat" } })
    const tab = (name: string) =>
      act(async () =>
        settings()!.querySelector<HTMLElement>(`[data-tab="${name}"]`)!.click()
      )
    await tab("look")
    expect(look().closest("[hidden]")).toBeNull()
    expect(part("all-fields").closest("[hidden]")).not.toBeNull()
    await tab("columns")
    expect(search.isConnected).toBe(true)
    expect(search.value).toBe("tat")
    await o.close()
    await o.open()
    expect(part("all-fields").closest("[hidden]")).toBeNull()
  })

  it("a pinned column under the window says when it acts, and only then", async () => {
    // Ліворуч від вікна 488 px із 1208.
    const resize = screenOf(1440)
    await openLook(await mount())
    expect(wordsOf("pinned")).toBe(WAITS)
    await press("pinned")
    expect(wordsOf("pinned")).toBeNull()
    expect(look().textContent).not.toContain(WAITS)
    await press("pinned")
    expect(wordsOf("pinned")).toBe(WAITS)
    // 1572 - 720 - 232 = 620: з цієї ширини закріплення діє й поруч.
    resize(1571)
    expect(wordsOf("pinned")).toBe(WAITS)
    resize(1572)
    expect(wordsOf("pinned")).toBeNull()
    // Таблицю накрито цілком.
    resize(900)
    expect(wordsOf("pinned")).toBe(WAITS)
  })

  it("what the table has not is not offered, also after the window has changed", async () => {
    const resize = screenOf(1920)
    const o = await mount()
    await openLook(o)
    const names = () => switches().map(([name]) => name)
    expect(names()).toEqual(["stripes", "lines", "pinned", "dense"])
    // Шапка ще є, як у регістра, а ширини для закріплення вже немає.
    resize(851)
    expect(names()).toEqual(["stripes", "lines", "dense"])
    resize(390)
    expect(names()).toEqual(["stripes", "lines"])
    const sheet = document.createElement("style")
    sheet.textContent = ".simetra-list__head { display: none }"
    document.head.append(sheet)
    undo.push(() => sheet.remove())
    resize(389)
    expect(names()).toEqual(["stripes"])
    await press("stripes")
    await flush()
    // Сховане не стерто й не дописано.
    expect(o.stored()).toStrictEqual([kept({ look: { stripes: true } })])
  })

  it("not chosen, the density is the one of all tables", async () => {
    screenOf(1920)
    undo.push(() => {
      localStorage.clear()
      document.documentElement.removeAttribute("data-density")
    })
    let setDensity: (next: "compact") => void
    const General = () => {
      ;[, setDensity] = useDeviceSetting("density")
      return null
    }
    const o = await mount(undefined, {
      screen: createElement(
        DeviceSettingsProvider,
        null,
        createElement(General),
        createElement(ListHost, { object: TASK })
      ),
    })
    await openLook(o)
    expect(switches().at(-1)).toEqual(["dense", false])
    act(() => setDensity("compact"))
    expect(switches().at(-1)).toEqual(["dense", true])
    await press("dense")
    expect(switches().at(-1)).toEqual(["dense", false])
    await flush()
    expect(o.stored()).toStrictEqual([kept({ look: { dense: false } })])
  })
})

describe("the widths a person set", () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())
  const pass = async (ms: number) => {
    act(() => vi.advanceTimersByTime(ms))
    await flush()
  }

  it("are kept without the columns, so a new declaration still acts", async () => {
    const o = await mountHook()
    await o.doing((c) => c.setWidths({ [id("title")]: 300 }, "now"))
    await flush()
    expect(o.stored()).toStrictEqual([kept({ widths: { [id("title")]: 300 } })])
    expect(o.names()).toEqual(["title", "status", "subject"])
  })

  it("are written while the right to keep them is still being read", async () => {
    const o = await mountHook(undefined, {
      // Право є лише в знімку, а знімка ще немає.
      denied: true,
      prepare: (fake) => {
        fake.rightsError = { code: "command.unavailable" }
      },
    })
    expect(o.right()).toBe("awaiting-snapshot")
    await o.doing((c) => c.setWidths({ [id("title")]: 300 }, "now"))
    await flush()
    expect(o.stored()).toStrictEqual([kept({ widths: { [id("title")]: 300 } })])
  })

  it.each<[string, object, Record<string, number>, object?]>([
    ["1", chosenBefore(id("status"), "gone#column", id("title")), {}],
    [
      "2",
      keptBefore(2, {
        columns: [id("status"), "gone#column", id("title")],
        widths: { [id("status")]: 90, "gone#column": 150 },
      }),
      { [id("status")]: 90, "gone#column": 150 },
    ],
    [
      "3",
      keptBefore(3, {
        columns: [id("status"), "gone#column", id("title")],
        widths: { [id("status")]: 90 },
        look: { lines: true, pinned: false },
      }),
      { [id("status")]: 90 },
      { lines: true, pinned: false },
    ],
  ])(
    "a choice of format %s is read whole, the first save writes format 4, and the next one loses nothing of it",
    async (_, body, widths, look) => {
      const o = await mountHook(body)
      expect(o.names()).toEqual(["status", "title"])
      expect(o.now().widths).toEqual(widths)
      await o.doing((c) => c.setWidths({ [id("title")]: 300 }, "now"))
      await flush()
      const first = {
        columns: [id("status"), "gone#column", id("title")],
        widths: { ...widths, [id("title")]: 300 },
        ...(look && { look }),
      }
      expect(o.stored()).toStrictEqual([kept(first)])
      await o.doing((c) => c.edit!.screen!.show(o.columnsOf("subject")))
      await o.doing((c) => c.edit!.screen!.setTitle(id("subject"), "About"))
      await o.doing((c) => c.edit!.save())
      await flush()
      const screen = {
        fields: [id("subject")],
        titles: { [id("subject")]: "About" },
      }
      expect(o.stored()).toStrictEqual([kept({ ...first, screen })])
      // Новий показ читає записане, а не власні зміни.
      const again = await mountHook(o.stored()[0])
      expect(again.names()).toEqual(["status", "title"])
      expect(again.now().look).toMatchObject(look ?? {})
      expect(again.now().fields?.map(({ title }) => title)).toEqual(["About"])
      await again.doing((c) => c.setWidths({ [id("status")]: 100 }, "now"))
      await flush()
      expect(again.stored()).toStrictEqual([
        kept({
          ...first,
          widths: { ...first.widths, [id("status")]: 100 },
          screen,
        }),
      ])
    }
  )

  it.each([
    ["turned on", { stripes: true }],
    // Вимкнене — теж вибір: без нього діяло б типове.
    ["turned off", { pinned: false }],
  ])(
    "a look alone, %s, is a choice: it is read and stays under every change",
    async (_, look) => {
      const o = await mountHook(kept({ look }))
      expect(o.now().problem).toBeUndefined()
      expect(o.names()).toEqual(["title", "status", "subject"])
      await o.doing((c) => c.setWidths({ [id("title")]: 300 }, "now"))
      await flush()
      const widths = { [id("title")]: 300 }
      expect(o.stored()).toStrictEqual([kept({ widths, look })])
      await o.doing((c) => {
        c.edit!.show(o.columnsOf("title"))
        c.edit!.save()
      })
      await flush()
      const columns = [id("title")]
      expect(o.stored()).toStrictEqual([kept({ columns, widths, look })])
      await o.doing((c) => c.edit!.reset())
      await flush()
      expect(o.now().widths).toEqual({})
      expect(o.names()).toEqual(["title", "status", "subject"])
      expect(o.stored()).toStrictEqual([kept({ look })])
    }
  )

  it.each([
    [
      "the usual one of a list; no density of its own — the general one acts",
      undefined,
      { stripes: false, lines: false, pinned: true },
    ],
    [
      "the choice over the usual one",
      { stripes: true, pinned: false, dense: false },
      { stripes: true, lines: false, pinned: false, dense: false },
    ],
  ])("the look is %s", async (_, look, shown) => {
    const o = await mountHook(kept({ widths: { [id("title")]: 300 }, look }))
    expect(o.now().look).toStrictEqual(shown)
  })

  it("a look without a value or empty never gets to the body", async () => {
    const unset = { stripes: undefined } as unknown as LookChoice
    const o = await mountHook(kept({ widths: { [id("title")]: 300 } }))
    await o.doing((c) => c.edit!.setLook(unset))
    await flush()
    const widths = { [id("title")]: 300 }
    expect(o.stored()).toStrictEqual([kept({ widths })])
    await o.doing((c) => c.edit!.reset())
    await flush()
    expect(o.stored()).toEqual([])
  })

  it("what this build does not know and a hidden column stay in the body", async () => {
    const widths = { "gone#column": 150, [id("status")]: 200 }
    const o = await mountHook(
      kept({ columns: [id("title"), "gone#column", id("status")], widths })
    )
    await o.doing((c) => c.edit!.show(o.columnsOf("title")))
    await o.doing((c) => c.setWidths({ [id("title")]: 300 }, "now"))
    await flush()
    // Сховане з вибору зникло, невідоме лишилось.
    expect(o.stored()).toStrictEqual([
      kept({
        columns: [id("title"), "gone#column"],
        widths: { ...widths, [id("title")]: 300 },
      }),
    ])
  })

  it("changes of one tick, and one made while a write is not answered, all get into the body", async () => {
    const o = await mountHook(kept({ widths: { [id("subject")]: 100 } }))
    let answer = () => {}
    o.run.mockImplementationOnce(
      (...request) =>
        new Promise((resolve) => {
          answer = () => resolve(o.serve(...request))
        })
    )
    await o.doing((c) => {
      c.edit!.show(o.columnsOf("title", "status"))
      c.setWidths({ [id("title")]: 300 }, "now")
    })
    expect(o.run).toHaveBeenCalledTimes(1)
    await o.doing((c) => c.setWidths({ [id("status")]: 200 }, "now"))
    // Перший запис ще без відповіді: другий чекає на нього.
    expect(o.run).toHaveBeenCalledTimes(1)
    answer()
    await flush()
    expect(o.stored()).toStrictEqual([
      kept({
        columns: [id("title"), id("status")],
        widths: {
          [id("subject")]: 100,
          [id("title")]: 300,
          [id("status")]: 200,
        },
      }),
    ])
    expect(o.now().problem).toBeUndefined()
  })

  it("a series is written once, a second after its last step", async () => {
    const o = await mountHook()
    const step = (width: number) =>
      o.doing((c) => c.setWidths({ [id("title")]: width }, "after-pause"))
    await step(210)
    await pass(900)
    await step(220)
    expect(o.now().widths).toEqual({ [id("title")]: 220 })
    await pass(900)
    expect(o.run).not.toHaveBeenCalled()
    await pass(100)
    expect(o.run).toHaveBeenCalledTimes(1)
    await o.doing((c) => c.edit!.save())
    await pass(5_000)
    expect(o.run).toHaveBeenCalledTimes(1)
    expect(o.stored()).toStrictEqual([kept({ widths: { [id("title")]: 220 } })])
  })

  it("the page is left before the pause has passed — written at once", async () => {
    const o = await mountHook()
    await o.doing((c) => c.setWidths({ [id("title")]: 210 }, "after-pause"))
    expect(o.run).not.toHaveBeenCalled()
    o.unmount()
    await flush()
    expect(o.stored()).toStrictEqual([kept({ widths: { [id("title")]: 210 } })])
  })

  it("are whole px within the limits whatever the caller gives", async () => {
    const o = await mountHook()
    await o.doing((c) =>
      c.setWidths(
        { [id("title")]: 120.6, [id("status")]: 3, [id("subject")]: 9_000 },
        "now"
      )
    )
    await flush()
    expect(o.stored()).toStrictEqual([
      kept({
        widths: {
          [id("title")]: 121,
          [id("status")]: 60,
          [id("subject")]: 2000,
        },
      }),
    ])
  })

  it("the usual columns take the widths out too", async () => {
    const o = await mountHook(
      kept({ columns: [id("status")], widths: { [id("status")]: 200 } })
    )
    await o.doing((c) => c.edit!.reset())
    expect(o.now().widths).toEqual({})
    await flush()
    expect(o.stored()).toEqual([])
    expect(o.now().widths).toEqual({})
    expect(o.names()).toEqual(["title", "status", "subject"])
  })

  it("are there in the first frame when the route has read the choice", async () => {
    const o = await mountHook(kept({ widths: { [id("title")]: 300 } }), {
      preloaded: true,
    })
    expect(o.frames[0]!.widths).toEqual({ [id("title")]: 300 })
    expect(o.frames[0]!.columns).toBeDefined()
  })

  it("the markup of the server has the look already", async () => {
    const o = await mount(
      kept({ look: { stripes: true, pinned: false, dense: true } }),
      { preloaded: true }
    )
    const page = document.createElement("div")
    page.innerHTML = o.served
    const grid = page.querySelector('[role="grid"]')!
    expect(
      ["stripes", "lines", "pinned", "density"].map((name) =>
        grid.getAttribute(`data-${name}`)
      )
    ).toEqual(["", null, null, "compact"])
  })

  const unreadable = { ...chosen(), extra: 1 }
  it.each<[string, unknown, Parameters<typeof mount>[1], string | undefined]>([
    ["a damaged choice", unreadable, {}, "damaged"],
    ["a newer format", { ...chosen(), format: 9 }, {}, "format-unknown"],
    ["no right to keep it", undefined, { denied: true }, undefined],
    ["no place to keep it", undefined, { nowhere: true }, undefined],
  ])(
    "%s: they act until the screen is closed and are not written",
    async (_name, body, options, problem) => {
      const o = await mountHook(body, options)
      expect(o.now().problem?.kind).toBe(problem)
      expect(o.now().edit).toBeUndefined()
      await o.doing((c) => c.setWidths({ [id("title")]: 300 }, "now"))
      await o.doing((c) => c.setWidths({ [id("status")]: 200 }, "after-pause"))
      await pass(2_000)
      expect(o.now().widths).toEqual({
        [id("title")]: 300,
        [id("status")]: 200,
      })
      expect(o.now().problem?.kind).toBe(problem)
      expect(o.names()).toEqual(["title", "status", "subject"])
      o.unmount()
      await flush()
      expect(o.run).not.toHaveBeenCalled()
    }
  )

  it("a damaged choice taken out by the person: the widths go, the next one is kept", async () => {
    const o = await mountHook(unreadable)
    await o.doing((c) => c.setWidths({ [id("title")]: 300 }, "now"))
    await o.doing((c) => {
      if (c.problem?.kind === "damaged") c.problem.reset()
    })
    await flush()
    expect(o.now().widths).toEqual({})
    expect(o.stored()).toEqual([])
    await o.doing((c) => c.setWidths({ [id("status")]: 200 }, "now"))
    await flush()
    expect(o.stored()).toStrictEqual([
      kept({ widths: { [id("status")]: 200 } }),
    ])
  })

  /** Ширину поставлено, доки вибір читався; далі його прочитано. */
  async function setBeforeRead() {
    const o = await mountHook(chosen(id("status")), {
      prepare: (fake) => {
        fake.hold = (read) => read.query?.object.name === documents.name
      },
    })
    expect(o.fake.pending.length).toBeGreaterThan(0)
    expect(o.names()).toBeUndefined()
    await o.doing((c) => c.setWidths({ [id("title")]: 300 }, "now"))
    expect(o.run).not.toHaveBeenCalled()
    o.fake.hold = undefined
    act(() => o.fake.deliverAll())
    await flush()
    return o
  }

  it("set while the choice was not read do not hide the columns read later", async () => {
    const o = await setBeforeRead()
    expect(o.names()).toEqual(["status"])
    expect(o.now().widths).toEqual({ [id("title")]: 300 })
    await o.doing((c) => c.setWidths({ [id("title")]: 310 }, "now"))
    await flush()
    expect(o.now().widths).toEqual({ [id("title")]: 310 })
    expect(o.stored()).toStrictEqual([
      kept({ columns: [id("status")], widths: { [id("title")]: 310 } }),
    ])
  })

  it("set before the choice was read go with the usual columns and do not come back", async () => {
    const o = await setBeforeRead()
    expect(o.now().widths).toEqual({ [id("title")]: 300 })
    await o.doing((c) => c.edit!.reset())
    expect(o.now().widths).toEqual({})
    await flush()
    expect(o.stored()).toEqual([])
    await o.doing((c) => c.setWidths({ [id("status")]: 200 }, "now"))
    await flush()
    expect(o.stored()).toStrictEqual([
      kept({ widths: { [id("status")]: 200 } }),
    ])
  })
})

describe("the fields over a list", () => {
  beforeAll(() => {
    const height = vi
      .spyOn(HTMLElement.prototype, "clientHeight", "get")
      .mockReturnValue(LIST_HEIGHT)
    return () => height.mockRestore()
  })

  const declared: readonly DeclaredField[] = [
    { id: id("status"), kind: "except", title: { en: "State" } },
    { id: id("title"), kind: "starts" },
  ]
  const shown = (o: { now(): ListScreenChoice }) =>
    o.now().fields?.map(({ column, kind, title }) => [column.name, kind, title])
  const DECLARED = [
    ["status", "except", { en: "State" }],
    ["title", "starts", undefined],
  ]

  it("are the declared ones until the person chooses; the first change writes the whole order", async () => {
    const o = await mountHook(undefined, { declared })
    expect(shown(o)).toEqual(DECLARED)
    await o.doing((c) => {
      c.edit!.screen!.show(o.columnsOf("status", "title", "subject"))
      c.edit!.save()
    })
    await flush()
    expect(shown(o)?.map(([name]) => name)).toEqual([
      "status",
      "title",
      "subject",
    ])
    expect(o.stored()).toStrictEqual([
      kept({
        screen: { fields: [id("status"), id("title"), id("subject")] },
      }),
    ])
  })

  it("a kind or a title alone leaves the order to the developer", async () => {
    const o = await mountHook(undefined, { declared })
    await o.doing((c) => c.edit!.screen!.setKind(id("title"), "eq"))
    await o.doing((c) => {
      c.edit!.screen!.setTitle(id("status"), " Stage\n")
      c.edit!.save()
    })
    await flush()
    expect(shown(o)).toEqual([
      ["status", "except", "Stage"],
      ["title", "eq", undefined],
    ])
    const kinds = { [id("title")]: "eq" }
    expect(o.stored()).toStrictEqual([
      kept({ screen: { kinds, titles: { [id("status")]: "Stage" } } }),
    ])
    // Порожня назва — знову оголошена, і порожніх назв у тілі немає.
    await o.doing((c) => {
      c.edit!.screen!.setTitle(id("status"), " ")
      c.edit!.save()
    })
    await flush()
    expect(shown(o)?.[0]).toEqual(DECLARED[0])
    expect(o.stored()).toStrictEqual([kept({ screen: { kinds } })])
  })

  it("all taken off: the choice alone keeps the declared ones away", async () => {
    const o = await mountHook(undefined, { declared })
    await o.doing((c) => {
      c.edit!.screen!.show([])
      c.edit!.save()
    })
    await flush()
    const body = kept({ screen: { fields: [] } })
    expect(o.stored()).toStrictEqual([body])
    const again = await mountHook(body, { declared })
    expect(again.now().problem).toBeUndefined()
    expect(again.now().fields).toEqual([])
    await again.doing((c) => c.setWidths({ [id("title")]: 300 }, "now"))
    await flush()
    expect(again.stored()).toStrictEqual([
      kept({ widths: { [id("title")]: 300 }, screen: { fields: [] } }),
    ])
  })

  it("only ids this build does not know: no fields, and the body stays whole", async () => {
    const screen = { fields: ["gone/a", "gone"], kinds: { gone: "range" } }
    const o = await mountHook(kept({ screen }), { declared })
    expect(o.now().fields).toEqual([])
    await o.doing((c) => c.edit!.setLook({ lines: true }))
    await flush()
    expect(o.stored()).toStrictEqual([kept({ look: { lines: true }, screen })])
  })

  it.each([
    ["columns", "columns", "widths"],
    ["look", "look"],
    ["fields", "screen"],
  ] as const)(
    "the defaults of the %s leave all the rest",
    async (what, ...gone) => {
      const body = {
        columns: [id("title"), "gone#column"],
        widths: { [id("title")]: 300 },
        look: { stripes: true },
        screen: {
          fields: [id("title"), "gone/path"],
          kinds: { [id("title")]: "eq" },
          titles: { [id("title")]: "About" },
        },
      }
      const o = await mountHook(kept(body), { declared })
      expect(shown(o)).toEqual([["title", "eq", "About"]])
      await o.doing((c) => {
        if (what === "columns") c.edit!.reset()
        else if (what === "look") c.edit!.resetLook()
        else c.edit!.screen!.reset()
      })
      await flush()
      expect(o.stored()).toStrictEqual([
        kept(
          Object.fromEntries(
            Object.entries(body).filter(
              ([part]) => !(gone as readonly string[]).includes(part)
            )
          )
        ),
      ])
      if (what === "fields") expect(shown(o)).toEqual(DECLARED)
    }
  )

  it.each<[string, unknown, Parameters<typeof mount>[1]]>([
    ["a damaged choice", { ...chosen(), extra: 1 }, {}],
    ["no right to keep it", undefined, { denied: true }],
    ["no place to keep it", undefined, { nowhere: true }],
  ])("%s: the declared ones act, and nothing changes them", async (...at) => {
    const [, body, options] = at
    const o = await mountHook(body, { ...options, declared })
    expect(shown(o)).toEqual(DECLARED)
    expect(o.now().edit).toBeUndefined()
  })

  it("are not there until the choice is read", async () => {
    const o = await mountHook(kept({ screen: { fields: [] } }), {
      declared,
      prepare: (fake) => {
        fake.hold = (read) => read.query?.object.name === documents.name
      },
    })
    expect(o.now().fields).toBeUndefined()
    o.fake.hold = undefined
    act(() => o.fake.deliverAll())
    await flush()
    expect(o.now().fields).toEqual([])
  })

  it("are the same object after the widths, the look and the columns have changed", async () => {
    const screen = { fields: [id("title")], titles: { [id("title")]: "A" } }
    const o = await mountHook(kept({ screen }), { declared })
    const before = o.now().fields
    expect(before).toHaveLength(1)
    await o.doing((c) => c.setWidths({ [id("title")]: 300 }, "now"))
    await o.doing((c) => c.edit!.setLook({ lines: true }))
    await o.doing((c) => {
      c.edit!.show(o.columnsOf("title"))
      c.edit!.save()
    })
    await flush()
    expect(o.stored()).toHaveLength(1)
    expect(o.stored()[0]).toMatchObject({ columns: [id("title")], screen })
    expect(o.now().fields).toBe(before)
  })
})

/** Два списки одного об'єкта на одній сторінці: документ у них один. */
async function mountTwo(body?: unknown) {
  const frames: ListChoice[][] = [[], []]
  const Probe = (props: {
    at: number
    choice: ChosenDocumentChoice<"listVariant">
  }) => {
    frames[props.at]!.push(useListChoice(offered, props.choice))
    return null
  }
  const o = await mount(body, {
    screen: createElement(
      Fragment,
      null,
      ...[0, 1].map((at) =>
        createElement(ChosenDocument<"listVariant">, {
          key: at,
          kind: "listVariant",
          target: task.id,
          anew: false,
          children: (choice) => createElement(Probe, { at, choice }),
        })
      )
    ),
  })
  const now = (at: number) => frames[at]!.at(-1)!
  return {
    ...o,
    frames,
    now,
    /** Зміна, яку записано й прочитано. */
    width: async (at: number, name: string, width: number) => {
      await act(async () => now(at).setWidths({ [id(name)]: width }, "now"))
      await flush()
    },
  }
}

describe("what the screen has changed gives way to what is read", () => {
  it.each([
    ["no document yet", undefined],
    ["a document of format 1", chosenBefore(id("title"), "gone#column")],
  ])(
    "two lists of one object, %s: neither loses what the other chose",
    async (_, body) => {
      const o = await mountTwo(body)
      const columns = body && { columns: body.columns }
      await o.width(0, "title", 300)
      await o.width(1, "status", 200)
      expect(o.now(0).widths).toEqual({
        [id("title")]: 300,
        [id("status")]: 200,
      })
      await o.width(0, "title", 310)
      const widths = { [id("title")]: 310, [id("status")]: 200 }
      expect(o.stored()).toStrictEqual([kept({ ...columns, widths })])
      expect(o.now(1).widths).toEqual(widths)
      // Своє записане вже не діє: чужа пізніша зміна тієї ж колонки — діє.
      await o.width(1, "title", 320)
      expect(o.now(0).widths).toEqual({ ...widths, [id("title")]: 320 })
      await act(async () => o.now(1).edit!.reset())
      await flush()
      expect(o.stored()).toEqual([])
      expect(o.now(0).widths).toEqual({})
    }
  )

  it.each([
    ["the first choice", undefined],
    ["a later one", kept({ widths: { [id("title")]: 200 } })],
  ])(
    "%s: nothing old is shown between the change and its reading",
    async (_, body) => {
      const o = await mountHook(body)
      o.fake.hold = () => true
      const from = o.frames.length
      await o.doing((c) => c.setWidths({ [id("title")]: 300 }, "now"))
      await flush()
      // Запис підтверджено, а читання ще стоять.
      expect(o.stored()).toStrictEqual([
        kept({ widths: { [id("title")]: 300 } }),
      ])
      expect(o.now().widths).toEqual({ [id("title")]: 300 })
      o.fake.hold = undefined
      act(() => o.fake.deliverAll())
      await flush()
      const shown = o.frames.slice(from + 1).map(({ widths }) => widths)
      expect(shown.length).toBeGreaterThan(0)
      for (const widths of shown) expect(widths).toEqual({ [id("title")]: 300 })
    }
  )

  it("a change not written yet stays over what another list has written", async () => {
    const o = await mountTwo(kept({ widths: { [id("title")]: 200 } }))
    await o.width(0, "title", 300)
    o.run.mockImplementationOnce(() => {
      throw new CommandFailure({
        code: "command.forbidden",
        fate: "not_applied",
      })
    })
    await o.width(0, "status", 150)
    expect(o.now(0).problem?.kind).toBe("not-saved")
    await o.width(1, "subject", 220)
    expect(o.now(0).widths).toEqual({
      [id("title")]: 300,
      [id("status")]: 150,
      [id("subject")]: 220,
    })
    await act(async () => {
      const { problem } = o.now(0)
      if (problem?.kind === "not-saved") problem.retry()
    })
    await flush()
    expect(o.now(0).problem).toBeUndefined()
    expect(o.stored()).toStrictEqual([
      kept({
        widths: {
          [id("title")]: 300,
          [id("subject")]: 220,
          [id("status")]: 150,
        },
      }),
    ])
  })

  it("a change made between the write and its acknowledgement stays when the written one is read", async () => {
    const o = await mountHook()
    let answer = () => {}
    o.run.mockImplementationOnce(
      (...request) =>
        new Promise((resolve) => {
          answer = () => resolve(o.serve(...request))
        })
    )
    await o.doing((c) => c.setWidths({ [id("title")]: 300 }, "now"))
    await o.doing((c) => c.setWidths({ [id("status")]: 200 }, "after-pause"))
    const from = o.frames.length
    const widths = { [id("title")]: 300, [id("status")]: 200 }
    answer()
    await flush()
    expect(o.frames.length).toBeGreaterThan(from)
    for (const frame of o.frames.slice(from))
      expect(frame.widths).toEqual(widths)
    // Записано ще лише першу.
    expect(o.stored()).toStrictEqual([kept({ widths: { [id("title")]: 300 } })])
    await o.doing((c) => c.edit!.save())
    await flush()
    expect(o.stored()).toStrictEqual([kept({ widths })])
  })

  it("a failed reading under a change not written yet loses nothing of the body", async () => {
    const frames: ListChoice[] = []
    let isBroken = false
    const Probe = (props: { choice: ChosenDocumentChoice<"listVariant"> }) => {
      const { choice } = props
      const current = {
        state: "failed",
        error: { code: "command.unavailable" },
        retry: undefined,
      } as const
      frames.push(
        useListChoice(
          offered,
          choice.available && isBroken ? { ...choice, current } : choice
        )
      )
      return null
    }
    const o = await mount(kept({ widths: { [id("subject")]: 100 } }), {
      screen: createElement(ChosenDocument<"listVariant">, {
        kind: "listVariant",
        target: task.id,
        anew: false,
        children: (choice) => createElement(Probe, { choice }),
      }),
    })
    const now = () => frames.at(-1)!
    await act(async () =>
      now().setWidths({ [id("title")]: 300 }, "after-pause")
    )
    isBroken = true
    await act(async () => now().setWidths({ [id("status")]: 200 }, "now"))
    await flush()
    const widths = {
      [id("subject")]: 100,
      [id("title")]: 300,
      [id("status")]: 200,
    }
    expect(now().widths).toEqual(widths)
    expect(o.stored()).toStrictEqual([kept({ widths })])
  })

  it("no right to keep a choice: the usual columns do not wait for the body", async () => {
    const o = await mount(chosen(id("status")), {
      denied: true,
      // Право приходить з переліком; стоїть лише тіло.
      prepare: (fake) => {
        fake.hold = ({ query }) =>
          query?.object.name === documents.name && "id" in query
      },
    })
    expect(o.fake.pending.length).toBeGreaterThan(0)
    expect(o.headers()).toEqual(["title", "status", "subject"])
    o.fake.hold = undefined
    act(() => o.fake.deliverAll())
    await flush()
    expect(o.headers()).toEqual(["status"])
  })
})

/** Писар над документом, який веде тест: прочитане й відповідь запису — його. */
async function mountDriven(...columns: string[]) {
  const { useChoice, written, read } = drivenChoice<"listVariant">(
    chosen(...columns)
  )
  const frames: ListChoice[] = []
  const Probe = () => {
    frames.push(useListChoice(offered, useChoice()))
    return null
  }
  await mount(undefined, { screen: createElement(Probe) })
  const now = () => frames.at(-1)!
  return {
    now,
    written,
    read,
    show: (...names: string[]) =>
      act(async () =>
        now().edit!.show(
          names.map((name) => offered.available.find((c) => c.name === name)!)
        )
      ),
    save: () => act(async () => now().edit!.save()),
  }
}

describe("the order of the columns under repeated changes", () => {
  it.each([
    ["the first frame", true],
    // Маршрут вибору не прочитав: перший кадр мав інше тіло.
    ["a later frame", false],
  ])(
    "a column this build does not know, read by %s, stays where it was when its own written body is read before the answer",
    async (_, isFirst) => {
      const [a, c, b] = [id("title"), id("subject"), id("status")]
      const gone = "gone/path"
      const o = await mountDriven(...(isFirst ? [a, gone, c] : [a]))
      if (!isFirst) await o.read(chosen(a, gone, c))
      await o.show("title")
      await o.show("title", "status")
      await o.show("status", "title")
      await o.show("status")
      await o.save()
      expect(o.written.at(-1)).toStrictEqual(chosen(b, gone))
      // Той самий ланцюг змін лягає на тіло, яке його вже має.
      await o.read(o.written.at(-1)!)
      expect(o.now().columns?.map(({ name }) => name)).toEqual(["status"])
      await act(async () => o.now().setWidths({ [b]: 200 }, "now"))
      expect(o.written).toHaveLength(2)
      expect(o.written.at(-1)).toStrictEqual(
        kept({ columns: [b, gone], widths: { [b]: 200 } })
      )
    }
  )

  it("several changes of one tick: each counts from the one before it", async () => {
    const o = await mountDriven(id("title"), "gone/path", id("subject"))
    const of = (...names: string[]) =>
      names.map((name) => offered.available.find((c) => c.name === name)!)
    await act(async () => {
      const { edit } = o.now()
      edit!.show(of("title", "status"))
      edit!.show(of("status", "title"))
      edit!.show(of("status"))
      edit!.save()
    })
    expect(o.written.at(-1)).toStrictEqual(chosen(id("status"), "gone/path"))
  })

  it("a look set while its own written body is read is the one that was set", async () => {
    const o = await mountDriven(id("title"))
    await act(async () => o.now().edit!.setLook({ stripes: true }))
    const body = { columns: [id("title")], look: { stripes: true } }
    expect(o.written).toStrictEqual([kept(body)])
    // Та сама зміна лягає на тіло, яке її вже має.
    await o.read(o.written[0]!)
    expect(o.now().look.stripes).toBe(true)
    await act(async () => o.now().edit!.setLook({ lines: false }))
    expect(o.written.at(-1)).toStrictEqual(
      kept({ ...body, look: { stripes: true, lines: false } })
    )
  })

  it("the columns are the same object when the body read anew has changed the look or the widths", async () => {
    const columns = [id("title"), "gone/path", id("status")]
    const o = await mountDriven(...columns)
    const before = o.now().columns
    expect(before).toHaveLength(2)
    await o.read(kept({ columns: [...columns], look: { stripes: true } }))
    expect(o.now().columns).toBe(before)
    const widths = { [id("title")]: 300 }
    await o.read(kept({ columns: [...columns], widths }))
    expect(o.now().widths).toEqual(widths)
    expect(o.now().columns).toBe(before)
    await o.read(chosen(id("status"), id("title")))
    expect(o.now().columns?.map(({ name }) => name)).toEqual([
      "status",
      "title",
    ])
  })
})

// Автора пише система: у типових колонках його немає, і читати «Користувачів»
// заради нього не можна (#230).
describe("an author column", () => {
  // jsdom не має розкладки: без висоти області список не малює рядків.
  beforeAll(() => {
    const height = vi
      .spyOn(HTMLElement.prototype, "clientHeight", "get")
      .mockReturnValue(LIST_HEIGHT)
    return () => height.mockRestore()
  })
  const PEOPLE = "Catalog.People"
  const PEOPLE_ID = "00000000-0000-4000-8000-000000000302"
  const authorId = idOf("createdBy")
  const authored: CatalogEntry = {
    ...listed,
    attributes: [
      ...listed.attributes,
      reference("client", client().id),
      reference("createdBy", PEOPLE_ID, {
        id: authorId,
        insert: false,
        update: false,
      }),
    ],
  }
  const people = target(PEOPLE_ID, "Catalog", "People", {
    ...client().attributes[1]!,
  })
  const options = {
    entry: authored,
    targets: [client(), people],
    seed: (fake: ReturnType<typeof createFakeSource>) => {
      fake.insert("Catalog.Client", { ref: key(301), title: "Acme" })
      for (const [n, title] of [
        [11, "Ann"],
        [12, "Bob"],
      ] as const)
        fake.insert(PEOPLE, { ref: key(n), title })
      for (const [n, createdBy] of [
        [1, key(11)],
        [2, key(12)],
        [3, key(11)],
        // Автора, якого читати не можна, відповідь не несе: у клітинці слова.
        [4, key(13)],
      ] as const)
        fake.insert(TASK, taskValues(n, { client: key(301), createdBy }))
    },
  }
  const cells = (o: { container: HTMLElement }, name: string) =>
    [...o.container.querySelectorAll(`[role=row] [data-field="${name}"]`)].map(
      (cell) => cell.textContent
    )
  // Без повторів: список з будь-яким `include` тут читає ту саму сторінку двічі
  // тим самим запитом, хоч автора в об'єкті й немає. Цей блок судить склад.
  /** Різні `include`, з якими сервер читав сторінки списку. */
  const includes = (o: Awaited<ReturnType<typeof mount>>) => [
    ...new Map(
      readsOf(o.fake, TASK)
        .filter((r) => isPage(r))
        .map(({ query }) => {
          const { include } = query as { include?: readonly string[] }
          return [String(include), include]
        })
    ).values(),
  ]

  it("not shown — its target is not read; switched on — read once, the list is not read again", async () => {
    const o = await mount(undefined, options)
    expect(o.headers()).not.toContain("createdBy")
    expect(cells(o, "client")).toEqual(["Acme", "Acme", "Acme", "Acme"])
    expect(includes(o)).toEqual([["client"]])
    expect(readsOf(o.fake, PEOPLE)).toHaveLength(0)

    await o.open()
    const before = readsOf(o.fake, TASK).length
    o.fake.mode = "manual"
    await o.toggle("createdBy")
    // Рядки стоять, а клітинка порожня, доки ціль читається.
    expect(cells(o, "title")).toHaveLength(4)
    expect(cells(o, "createdBy")).toEqual(["", "", "", ""])
    o.fake.mode = "auto"
    act(() => o.fake.deliverAll())
    await flush()
    expect(cells(o, "createdBy")).toEqual(["Ann", "Bob", "Ann", NO_ACCESS])
    expect(readsOf(o.fake, PEOPLE)).toHaveLength(1)
    expect(readsOf(o.fake, TASK)).toHaveLength(before)
  })

  it("chosen earlier — the list is read by the query of the loader", async () => {
    const o = await mount(chosen(id("title"), authorId), options)
    expect(o.headers()).toEqual(["title", "createdBy"])
    expect(cells(o, "createdBy")).toEqual(["Ann", "Bob", "Ann", NO_ACCESS])
    const { include } = listQuery(authored, catalogIndex(o.catalog.objects))
    expect(include).toEqual(["client"])
    expect(includes(o)).toEqual([include])
    expect(readsOf(o.fake, PEOPLE)).toHaveLength(1)
  })

  it("whose object may not be read — «no access», not a failure to read the name", async () => {
    const o = await mount(chosen(id("title"), authorId), {
      ...options,
      seed: (fake) => {
        options.seed(fake)
        const grant = readGrant([authored, client(), people])
        fake.rightsSnapshot = {
          ...grant,
          rights: grant.rights.filter((r) => r.object !== people.kindLabel),
        }
        fake.rightsVersion = "1".repeat(64)
        fake.hold = (read) => read.query?.object.name === "People"
      },
    })
    expect(o.fake.pending.length).toBeGreaterThan(0)
    await act(async () => {
      while (o.fake.pending.length > 0) {
        o.fake.take().fail("command.forbidden")
        await settle()
      }
    })
    expect(cells(o, "createdBy")).toEqual(Array(4).fill(NO_ACCESS))
  })

  it("with the include of the application — no name and no key, nothing is read apart", async () => {
    const o = await mount(chosen(id("title"), authorId), {
      ...options,
      list: { include: ["client"] },
    })
    expect(cells(o, "createdBy")).toEqual(
      Array(4).fill(en["record.unreadable"])
    )
    expect(readsOf(o.fake, PEOPLE)).toHaveLength(0)
  })

  it("declared — comes with the rows, ahead of the columns not declared", async () => {
    const catalog = catalogIndex([authored, client(), people])
    const presentationById = new Map([
      [authored.id, { id: authored.id, list: { columns: [authorId] } }],
    ])
    expect(
      listQuery(authored, { ...catalog, presentationById } as never).include
    ).toEqual(["createdBy", "client"])
  })
})

describe("the fields over a list", () => {
  beforeAll(() => {
    const height = vi
      .spyOn(HTMLElement.prototype, "clientHeight", "get")
      .mockReturnValue(LIST_HEIGHT)
    return () => height.mockRestore()
  })

  const fieldsIn = (page: ParentNode) =>
    [...page.querySelectorAll<HTMLElement>("[data-screen-field]")].map(
      (one) => one.dataset.screenField
    )
  const input = (o: Awaited<ReturnType<typeof mount>>, name: string) =>
    o.container.querySelector<HTMLInputElement>(
      `[data-screen-field="${name}"] input`
    )!
  const screen = (...names: string[]) =>
    kept({ screen: { fields: names.map(id) } })

  it("the markup of the server has them with the columns; while the choice is read there are none", async () => {
    const served = async (preloaded?: true) => {
      const o = await mount(
        screen("title"),
        preloaded === undefined ? {} : { preloaded }
      )
      const page = document.createElement("div")
      page.innerHTML = o.served
      expect(fieldsIn(o.container)).toEqual(["title"])
      return fieldsIn(page)
    }
    expect(await served(true)).toEqual(["title"])
    expect(await served()).toEqual([])
  })

  it("other fields, kinds and titles read no rows", async () => {
    // Вибір міняє сусід на тій самій сторінці, як інший список чи вікно.
    let edit: ListScreenChoice["edit"]
    const Neighbour = ({
      choice,
    }: {
      choice: ChosenDocumentChoice<"listVariant">
    }) => {
      edit = useListChoice(offered, choice).edit
      return null
    }
    const o = await mount(screen("title"), {
      screen: createElement(
        Fragment,
        null,
        createElement(ListHost, { object: TASK }),
        createElement(ChosenDocument<"listVariant">, {
          ...{ kind: "listVariant", target: task.id, anew: false },
          children: (choice) => createElement(Neighbour, { choice }),
        })
      ),
    })
    const before = readsOf(o.fake, TASK).length
    expect(before).toBeGreaterThan(0)
    const column = (name: string) =>
      offered.available.find((one) => one.name === name)!
    await act(async () => {
      edit!.screen!.show([column("status"), column("title")])
      edit!.screen!.setKind(id("title"), "starts")
      edit!.screen!.setTitle(id("title"), "Named")
      edit!.save()
    })
    await flush()
    expect(fieldsIn(o.container)).toEqual(["status", "title"])
    expect(input(o, "title").placeholder).toBe(en["filter.starts"])
    expect(input(o, "title").labels![0]!.textContent).toBe("Named")
    expect(readsOf(o.fake, TASK)).toHaveLength(before)
  })

  it("a press of a row does not lose what is typed: the filter goes first, while the address is still of the list", async () => {
    const done: string[] = []
    const onSearch = vi.fn<NonNullable<ListHostProps["onSearch"]>>(
      (change) => void done.push(JSON.stringify(change({})))
    )
    const o = await mount(screen("title"), { list: { search: {}, onSearch } })
    o.openCard.mockImplementation(() => void done.push("card"))
    act(() => input(o, "title").focus())
    fireEvent.change(input(o, "title"), { target: { value: "x" } })
    const row = o.container.querySelector<HTMLElement>(
      '[data-row-key] [role="row"]'
    )!
    await act(async () => {
      // Браузер забирає фокус на `mousedown`, до самого натиску.
      fireEvent.pointerDown(row)
      input(o, "title").blur()
      row.click()
    })
    expect(done).toEqual(['{"filter":{"title":{"contains":"x"}}}', "card"])
  })

  it.each<[string, ListHostProps["where"], string[]]>([
    [
      "gives the value of a field: it is not offered",
      { and: [{ attribute: "title", op: "eq", value: "Title 1" }] },
      ["status"],
    ],
    [
      "only narrows it: it stays",
      { attribute: "title", op: "startsWith", value: "T" },
      ["title", "status"],
    ],
  ])("the place %s", async (_, where, expected) => {
    const o = await mount(screen("title", "status"), {
      list: { where: where! },
    })
    expect(fieldsIn(o.container)).toEqual(expected)
  })
})
