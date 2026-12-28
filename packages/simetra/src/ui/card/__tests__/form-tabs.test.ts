// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, expect, it, vi } from "vitest"
import { writerOf, type DataRuntime } from "simetra/data"
import { DataRuntimeProvider } from "simetra/data/react"
import type {
  CatalogEntry,
  CatalogForm,
  CatalogFormElement,
  ClientCatalog,
  SourceAdapter,
} from "simetra/model"
import { en } from "simetra/ui/model"
import { failedWrite } from "../../../data/__tests__/support"
import { createRuntimeHolder } from "../../../data/runtime/holder"
import {
  OBJECTS,
  TASK,
  key,
  seed,
  settle,
  task,
} from "../../../data/store/__tests__/core-support"
import {
  createFakeSource,
  type FakeSource,
} from "../../../data/store/testing/fake-source"
import {
  createTestRuntime,
  testCatalog,
} from "../../../data/store/testing/test-runtime"
import {
  SECTION_ID,
  catalogEntry,
  catalogEntryAttribute,
} from "../../../model/runtime/__tests__/entries"
import { CommandFailure } from "../../../model/runtime"
import { CatalogProvider } from "../../catalog"
import { NavigationProvider } from "../../navigation"
import { CardHost } from "../card-host"
import { leaveFocus } from "../focus-handover"
import {
  LOST,
  click,
  opened as openedNew,
  save as saveNew,
  type as typeNew,
  type Opened as OpenedNew,
} from "./new-card.support"

/*
 * Картка за оголошеною формою: «Основне» (title), «More» (rank, client, notes)
 * і вкладка таблиці з однією колонкою. `status` у форму не входить.
 */
const K = key(1)
const uuid = (n: number) => `00000000-0000-4000-8000-000000000${n}`
const CLIENT = "Catalog.Client"
const client: CatalogEntry = catalogEntry({
  ...{ id: uuid(301), name: "Client", kindLabel: "client" },
  table: { schema: "public", name: "client" },
  scopeKindId: undefined,
  scopeKindName: undefined,
  scopeColumn: undefined,
  presentation: { attribute: "title" },
  tabularSections: [],
  attributes: [catalogEntryAttribute({ name: "title", column: "title" })],
})
const plain = { required: false, maxLength: undefined }
const objects = [
  {
    ...task,
    attributes: [
      ...task.attributes,
      catalogEntryAttribute({
        ...{ id: uuid(320), name: "client", column: "client_id", ...plain },
        type: "Ref",
        ref: { object: client.id, constraint: "task_client_id_fkey" },
      }),
      catalogEntryAttribute({
        ...{ id: uuid(321), name: "rank", column: "rank", ...plain },
        type: "Integer",
      }),
    ],
  },
  ...OBJECTS.slice(1),
  client,
]

const own = { movable: true }
const field = (attribute: string): CatalogFormElement => ({
  type: "field",
  attribute,
  ...own,
})
const lines: CatalogFormElement = {
  type: "table",
  section: SECTION_ID,
  children: [{ type: "column", attribute: uuid(115), ...own }],
  ...own,
}
const more: CatalogFormElement = {
  type: "tabs",
  id: uuid(401),
  children: [
    {
      type: "tab",
      id: uuid(402),
      title: { en: "More" },
      children: [field(uuid(321)), field(uuid(320)), field(uuid(114))],
      ...own,
    },
  ],
  ...own,
}
const FORM: CatalogForm = {
  arrangement: "tabs",
  threshold: 4,
  customizable: true,
  elements: [field(uuid(111)), more, lines],
}

const runtimes: DataRuntime[] = []
afterEach(() => {
  cleanup()
  for (const runtime of runtimes.splice(0)) runtime.dispose()
})
const flush = () => act(async () => void (await settle()))

async function opened(
  elements = FORM.elements,
  /** Сервер не віддає рядків ТЧ: їх забагато. */
  tooLarge = false
) {
  const fake = createFakeSource({ objects, epoch: "e".repeat(64) })
  fake.insert(CLIENT, { ref: key(1), title: "Alpha" })
  seed(fake, 1, 1)
  fake.setLines(TASK, K, "lines", [{ ref: key(11), lineNumber: 1, qty: 1 }])
  const { runtime, wire } = createTestRuntime({
    fake,
    catalog: testCatalog(objects),
    ...(tooLarge ? { adapter: withoutLines } : {}),
  })
  runtimes.push(runtime)
  const catalog = {
    ...testCatalog(objects),
    // Картка бере з розділу лише форму.
    interface: {
      objects: [
        {
          id: task.id,
          singularTitle: { en: "One task" },
          form: { ...FORM, elements },
        },
      ],
    },
  } as unknown as ClientCatalog
  const adapter = {
    openCard: () => {},
    list: () => undefined,
    newCard: () => undefined,
    openReport: () => undefined,
    useExitGuard: () => {},
    leave: (proceed: () => void) => proceed(),
    useLeaving: () => false,
  }
  const { container: c } = render(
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
  const input = (name: string) =>
    c.querySelector<HTMLInputElement>(`[data-field="${name}"]`)!
  const tab = (name: string) =>
    screen.getByRole("tab", { name: new RegExp(`^${name}`) })
  return {
    ...{ c, fake, wire, runtime, input, tab },
    open: () =>
      screen.getAllByRole("tab").find((t) => t.ariaSelected === "true")
        ?.textContent ??
      c.querySelector('[role="tab"][aria-selected="true"]')?.textContent,
    go: (name: string) => act(() => void fireEvent.click(tab(name))),
    type: (name: string, value: string) =>
      act(() => void fireEvent.change(input(name), { target: { value } })),
    save: async () => {
      const save = screen.getByRole("button", { name: en["action.save"] })
      act(() => {
        save.focus()
        fireEvent.click(save)
      })
      await flush()
    },
    refuse: (path: string) =>
      wire.replies.push(
        failedWrite({
          ...{ code: "command.invalid", path },
          ...{ pathKind: "attribute", fate: "not_applied" },
        })
      ),
  }
}
/** Читання ТЧ сервер відхиляє за розміром. */
const withoutLines = (fake: FakeSource): SourceAdapter => ({
  capabilities: fake.adapter.capabilities,
  async read(items) {
    const answer = await fake.adapter.read(items)
    return {
      ...answer,
      items: answer.items.map((item, i) =>
        "tabularSection" in (items[i]!.query as object)
          ? {
              ok: false as const,
              error: {
                code: "command.invalid" as const,
                reason: "tabular-too-large",
                ...{ path: "lines", pathKind: "attribute" as const },
              },
            }
          : item
      ),
    }
  },
})
const REFUSED = en["card.tabRefused"]
const UNDECIDED = en["card.tabUndecided"]

it("розділи стоять вкладками; таблиця має лише колонки форми", async () => {
  const o = await opened()
  expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual([
    en["card.main"],
    "More",
    "lines",
  ])
  expect(o.input("status")).toBeNull()
  o.go("lines")
  const table = screen.getByRole("table", { name: "lines" })
  expect(table.textContent).toContain("qty")
  expect(table.textContent).not.toContain("comment")
})

it("набране, але не вибране посилання переживає перемикання вкладок", async () => {
  const o = await opened()
  o.go("More")
  const typed = o.input("client")
  act(() => typed.focus())
  await act(
    async () => void fireEvent.change(typed, { target: { value: "Al" } })
  )
  o.go("Main")
  await flush()
  o.go("More")
  expect(o.input("client")).toBe(typed)
  expect(typed.value).toBe("Al")
})

it("відмова власного запису відкриває вкладку й дає фокус полю", async () => {
  const o = await opened()
  o.go("More")
  o.type("rank", "5")
  o.go("Main")
  o.refuse("rank")
  await o.save()
  expect(o.open()).toBe("More")
  expect(document.activeElement).toBe(o.input("rank"))
})

it("відмова в рядках відкриває вкладку таблиці", async () => {
  const o = await opened()
  o.type("title", "mine")
  o.refuse("lines")
  await o.save()
  expect(o.open()).toBe("lines")
})

it("недописане на закритій вкладці позначає її", async () => {
  const o = await opened()
  o.go("More")
  o.type("rank", "5x")
  expect(o.tab("More").textContent).toBe("More")
  o.go("Main")
  expect(o.tab("More").textContent).toBe(`More, ${REFUSED}`)
  expect(
    screen
      .getByRole("button", { name: en["action.save"] })
      .getAttribute("aria-disabled")
  ).toBe("true")
})

it("відмова запису поза карткою вкладки не перемикає, а позначає", async () => {
  const o = await opened()
  o.refuse("rank")
  act(
    () =>
      void writerOf(o.runtime).update(
        TASK,
        K,
        { rank: 7 },
        { expectedVersion: o.fake.row(TASK, K)!.version }
      )
  )
  await flush()
  expect(o.open()).toBe(en["card.main"])
  expect(o.tab("More").textContent).toBe(`More, ${REFUSED}`)
})

it("конфлікт у полі на закритій вкладці позначає її", async () => {
  const o = await opened()
  o.go("More")
  o.type("rank", "5")
  o.go("Main")
  expect(o.tab("More").textContent).toBe("More")
  // Без сигналу: картка пише зі старою базою, і сервер каже `conflict`.
  o.fake.edit(TASK, K, { rank: 9 })
  await o.save()
  expect(o.c.querySelector('[data-draft="conflict"]')).not.toBeNull()
  expect(o.tab("More").textContent).toBe(`More, ${UNDECIDED}`)
  expect(o.open()).toBe(en["card.main"])
})

it.each([
  ["поле", "status", "status", FORM.elements],
  ["таблиця", "lines", "lines", [field(uuid(111)), more]],
])(
  "%s поза формою: відмову з назвою каже смуга",
  async (_, path, name, form) => {
    const o = await opened(form)
    o.type("title", "mine")
    o.refuse(path)
    await o.save()
    const band = o.c.querySelector("[data-save-error]")
    expect(band?.textContent).toContain(name)
    expect(o.open()).toBe(en["card.main"])
  }
)

it("картка збереженого нового запису відкриває ту саму вкладку", async () => {
  const form = document.createElement("div")
  form.innerHTML =
    '<button data-tab="00000000-0000-4000-8000-000000000402" data-active></button>' +
    '<div data-field-slot="rank"><input /></div>'
  document.body.append(form)
  form.querySelector("input")!.focus()
  leaveFocus(TASK, K, form)
  form.remove()
  const o = await opened()
  expect(o.open()).toBe("More")
})

it("недописане в рядку на закритій вкладці позначає її", async () => {
  const o = await opened()
  o.go("lines")
  o.type("qty", "5x")
  o.go("Main")
  expect(o.tab("lines").textContent).toBe(`lines, ${REFUSED}`)
})

it("відмова в рядках лишається позначкою, коли людина пішла з вкладки", async () => {
  const o = await opened()
  o.type("title", "mine")
  o.refuse("lines")
  await o.save()
  o.go("Main")
  expect(o.tab("lines").textContent).toBe(`lines, ${REFUSED}`)
})

it("рядки, що чекають вибору боку, позначають вкладку", async () => {
  const o = await opened()
  o.go("lines")
  o.type("qty", "5")
  o.go("Main")
  o.fake.setLines(TASK, K, "lines", [{ ref: key(11), lineNumber: 1, qty: 9 }])
  o.fake.edit(TASK, K, { title: "theirs" })
  await o.save()
  expect(o.c.querySelector('[data-draft="conflict"]')).not.toBeNull()
  expect(o.tab("lines").textContent).toBe(`lines, ${UNDECIDED}`)
})

it("у конфлікті рядків вкладка з назвою таблиці однаково каже, чиї вони", async () => {
  const o = await opened()
  o.go("lines")
  const heading = screen.getByRole("heading", { name: "lines" })
  expect(heading.className).toBe("simetra-hidden-text")
  o.type("qty", "5")
  o.fake.setLines(TASK, K, "lines", [{ ref: key(11), lineNumber: 1, qty: 9 }])
  o.fake.edit(TASK, K, { title: "theirs" })
  await o.save()
  const mine = screen.getByRole("heading", { name: en["lines.yours"] })
  expect(mine.className).not.toBe("simetra-hidden-text")
})

it("вкладка з іншою назвою лишає назву своєї єдиної таблиці", async () => {
  await opened([
    field(uuid(111)),
    {
      ...(more as Extract<CatalogFormElement, { type: "tabs" }>),
      children: [
        {
          type: "tab",
          id: uuid(402),
          title: { en: "Goods" },
          children: [lines],
          ...own,
        },
      ],
    },
  ])
  act(() => void fireEvent.click(screen.getByRole("tab", { name: "Goods" })))
  expect(screen.getByRole("heading", { name: "lines" }).className).toBe(
    "simetra-card__section-title"
  )
})

it("завелику таблицю на закритій вкладці видно з позначки", async () => {
  const o = await opened(undefined, true)
  expect(o.tab("lines").textContent).toBe(`lines, ${en["card.tabUnread"]}`)
})

/** Поле, якого новий запис ще не показує: створення його не пише. */
const serial = catalogEntryAttribute({
  ...{ id: uuid(322), name: "serial", column: "serial", ...plain },
  ...{ insert: false, update: false },
})
const withSerial = { attributes: [...task.attributes, serial] }
const tabNamed = (name: string) =>
  screen.queryByRole("tab", { name: new RegExp(`^${name}`) })
const text: CatalogFormElement = {
  type: "text",
  id: uuid(403),
  text: { en: "Note" },
  ...own,
}
const onMore = (attribute: string): CatalogFormElement => ({
  ...(more as Extract<CatalogFormElement, { type: "tabs" }>),
  children: [
    {
      type: "tab",
      id: uuid(402),
      title: { en: "More" },
      children: [field(attribute)],
      ...own,
    },
  ],
})

it("поле, що з'явилось після збереження, не монтує наново решти", async () => {
  const o = await openedNew({
    entry: withSerial,
    form: [field(serial.id!), text, field(uuid(111))],
  })
  const title = o.input("title")
  typeNew(o, "title", "mine")
  await saveNew(o)
  expect(o.c.querySelector('[data-field-slot="serial"]')).not.toBeNull()
  expect(o.input("title")).toBe(title)
})

it("«Основне», що з'явилось після збереження, не забирає відкритої вкладки", async () => {
  const o = await openedNew({
    entry: withSerial,
    form: [field(serial.id!), onMore(uuid(111))],
  })
  expect(tabNamed("Main")).toBeNull()
  typeNew(o, "title", "mine")
  await saveNew(o)
  expect(tabNamed("Main")).not.toBeNull()
  expect(tabNamed("More")!.getAttribute("aria-selected")).toBe("true")
})

/** `title` пише лише створення, а рядок знайдено після другої спроби. */
async function leftOut(): Promise<OpenedNew> {
  const o = await openedNew({
    entry: {
      attributes: task.attributes.map((a) =>
        a.name === "title" ? { ...a, update: false } : a
      ),
    },
    form: [field(uuid(114)), onMore(uuid(111))],
  })
  typeNew(o, "title", "A")
  let late = async () => {}
  vi.spyOn(o.fake.server, "run").mockImplementationOnce(async (request) => {
    late = async () => void (await o.run(request))
    throw new CommandFailure(LOST)
  })
  await saveNew(o)
  await late()
  typeNew(o, "title", "B")
  await saveNew(o)
  click(o, "action.transfer")
  await flush()
  return o
}

it("поле, якого не записано після перенесення, позначає вкладку", async () => {
  const o = await leftOut()
  act(() => void fireEvent.click(tabNamed("Main")!))
  expect(o.c.querySelector('[data-left-out="title"]')).not.toBeNull()
  expect(tabNamed("More")!.textContent).toBe(`More, ${UNDECIDED}`)
})

it("назва в однині стоїть над іменем запису, назва групи — над її полями", async () => {
  await opened([
    {
      type: "group",
      id: uuid(404),
      title: { en: "Extra" },
      children: [field(uuid(111))],
      ...own,
    },
  ])
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
    "One task Untitled"
  )
  const extra = screen.getByRole("group", { name: "Extra" })
  expect(extra.querySelector('[data-field="title"]')).not.toBeNull()
  // Одна вкладка смуги не має
  expect(screen.queryByRole("tablist")).toBeNull()
})
