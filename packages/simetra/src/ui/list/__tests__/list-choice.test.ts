// @vitest-environment jsdom
import { act, fireEvent, render } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { DataRuntimeProvider } from "simetra/data/react"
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

const chosen = (...columns: string[]) => ({
  kind: "listVariant",
  format: 1,
  columns,
})

async function mount(
  body?: unknown,
  options: {
    denied?: true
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
    store,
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
  const run = vi.spyOn(fake.server, "run")
  const read = vi.spyOn(fake.server, "read")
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
    const o = await mount(chosen(id("status"), "gone#column", id("title")))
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
    // Колонка, якої ця збірка не знає, лишилась у документі.
    expect(o.stored()).toEqual([
      chosen(id("title"), id("subject"), "gone#column"),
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
