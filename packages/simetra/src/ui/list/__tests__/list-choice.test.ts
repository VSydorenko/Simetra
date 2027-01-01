// @vitest-environment jsdom
import { act, fireEvent, render } from "@testing-library/react"
import {
  createElement,
  Fragment,
  useMemo,
  useState,
  type ReactElement,
} from "react"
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
import { client, reference, target } from "../../__tests__/ref-targets"
import { CatalogProvider } from "../../catalog"
import { en } from "../../model/messages"
import { NavigationProvider } from "../../navigation"
import {
  ChosenDocument,
  type ChosenDocumentChoice,
} from "../../settings/chosen-document"
import { preloadChoice } from "../../settings/preload-choice"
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
import { useListChoice, type ListChoice } from "../list-choice"
import { availableColumns, usualColumns } from "../list-columns"
import { ListHost, listQuery, type ListHostProps } from "../list-host"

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
  format: 3,
  ...choice,
})
const chosen = (...columns: string[]) => kept({ columns })
/** Тіло формату 2: без вигляду. */
const keptBefore = (choice: object) => ({ ...kept(choice), format: 2 })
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
  const view = render(
    createElement(
      CatalogProvider,
      { catalog },
      createElement(
        NavigationProvider,
        {
          adapter: {
            openCard: vi.fn(),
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
  )
  await flush()
  const c = view.container
  const button = (text: string) =>
    [...document.querySelectorAll<HTMLElement>("button")].find((b) =>
      b.textContent?.startsWith(text)
    )!
  return {
    ...view,
    fake,
    catalog,
    /** Сервер без підміни. */
    serve,
    run,
    read,
    button,
    headers: () =>
      [
        ...c.querySelectorAll<HTMLElement>("[data-column][role=columnheader]"),
      ].map((h) => h.dataset.column),
    open: () => act(async () => button(en["action.columns"]).click()),
    close: () =>
      act(async () => {
        fireEvent.keyDown(document.querySelector(".simetra-columns")!, {
          key: "Escape",
        })
      }),
    toggle: (name: string) =>
      act(async () =>
        document
          .querySelector<HTMLInputElement>(
            `.simetra-columns [data-column="${name}"] input`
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
        '.simetra-columns [data-column="status"] input'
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
    expect(o.button(en["action.columns"]).getAttribute("aria-disabled")).toBe(
      "true"
    )
    expect(o.run).not.toHaveBeenCalled()
  })

  it("without the right to keep a choice: no button and no warning", async () => {
    const o = await mount({ ...chosen(), extra: 1 }, { denied: true })
    expect(o.headers()).toEqual(["title", "status", "subject"])
    expect(o.button(en["action.columns"])).toBeUndefined()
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
})

const offered = {
  available: availableColumns(listed, undefined),
  usual: usualColumns(listed, undefined),
}

/** Хук над справжнім документом: ручки, що міняє ширину, хук не знає. */
async function mountHook(
  body?: unknown,
  options: Parameters<typeof mount>[1] = {}
) {
  const frames: ListChoice[] = []
  const rights: unknown[] = []
  const Probe = ({
    choice,
  }: {
    choice: ChosenDocumentChoice<"listVariant">
  }) => {
    frames.push(useListChoice(offered, choice))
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
    doing: (action: (choice: ListChoice) => void) =>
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
    "%s closes the form: the focus is on its button, the change is written",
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
      expect(document.querySelector(".simetra-columns")).toBeNull()
      expect(document.activeElement).toBe(
        o.container.querySelector('[data-action="columns"]')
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

  it.each<[string, object, Record<string, number>]>([
    ["1", chosenBefore(id("status"), "gone#column", id("title")), {}],
    [
      "2",
      keptBefore({
        columns: [id("status"), "gone#column", id("title")],
        widths: { [id("status")]: 90, "gone#column": 150 },
      }),
      { [id("status")]: 90, "gone#column": 150 },
    ],
  ])(
    "a choice of format %s is read whole, and the first save writes format 3",
    async (_, body, widths) => {
      const o = await mountHook(body)
      expect(o.names()).toEqual(["status", "title"])
      expect(o.now().widths).toEqual(widths)
      await o.doing((c) => c.setWidths({ [id("title")]: 300 }, "now"))
      await flush()
      expect(o.stored()).toStrictEqual([
        kept({
          columns: [id("status"), "gone#column", id("title")],
          widths: { ...widths, [id("title")]: 300 },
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

  const unreadable = { ...chosen(), extra: 1 }
  it.each<[string, unknown, Parameters<typeof mount>[1], string | undefined]>([
    ["a damaged choice", unreadable, {}, "damaged"],
    ["a newer format", { ...chosen(), format: 4 }, {}, "format-unknown"],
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
  type Choice = Extract<
    ChosenDocumentChoice<"listVariant">,
    { available: true }
  >
  type Body = DocumentBody<"listVariant">
  const frames: ListChoice[] = []
  const written: Body[] = []
  let read: (body: Body) => void
  const Probe = () => {
    const [{ body, version }, setRead] = useState({
      body: chosen(...columns) as Body,
      version: 1,
    })
    read = (next) => setRead({ body: next, version: version + 1 })
    const current = useMemo<Choice["current"]>(
      () => ({
        state: "ready",
        id: key(500),
        base: { version, versionEpoch: EPOCH, bodySeen: true },
        body,
      }),
      [body, version]
    )
    const [actions] = useState<Pick<Choice, "set" | "clear">>(() => ({
      // Відповіді ще немає: зміни вважають себе незаписаними.
      set: (next) => {
        written.push(next)
        return new Promise(() => {})
      },
      clear: () => new Promise(() => {}),
    }))
    frames.push(
      useListChoice(offered, {
        available: true,
        object: OBJECT,
        current,
        ...actions,
      })
    )
    return null
  }
  await mount(undefined, { screen: createElement(Probe) })
  const now = () => frames.at(-1)!
  return {
    now,
    written,
    read: (body: object) => act(async () => read(body as Body)),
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
  it("a column this build does not know stays where it was when its own written body is read before the answer", async () => {
    const [a, c, b] = [id("title"), id("subject"), id("status")]
    const gone = "gone/path"
    const o = await mountDriven(a, gone, c)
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
  })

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
