// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, expect, it } from "vitest"
import { writerOf, type DataRuntime } from "simetra/data"
import { DataRuntimeProvider } from "simetra/data/react"
import type {
  CatalogEntry,
  CatalogForm,
  CatalogFormElement,
  ClientCatalog,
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
import { createFakeSource } from "../../../data/store/testing/fake-source"
import {
  createTestRuntime,
  testCatalog,
} from "../../../data/store/testing/test-runtime"
import {
  SECTION_ID,
  catalogEntry,
  catalogEntryAttribute,
} from "../../../model/runtime/__tests__/entries"
import { CatalogProvider } from "../../catalog"
import { NavigationProvider } from "../../navigation"
import { CardHost } from "../card-host"
import { leaveFocus } from "../focus-handover"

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

async function opened(elements = FORM.elements) {
  const fake = createFakeSource({ objects, epoch: "e".repeat(64) })
  fake.insert(CLIENT, { ref: key(1), title: "Alpha" })
  seed(fake, 1, 1)
  const { runtime, wire } = createTestRuntime({
    fake,
    catalog: testCatalog(objects),
  })
  runtimes.push(runtime)
  const catalog = {
    ...testCatalog(objects),
    // Картка бере з розділу лише форму.
    interface: { objects: [{ id: task.id, form: { ...FORM, elements } }] },
  } as unknown as ClientCatalog
  const adapter = {
    openCard: () => {},
    list: () => undefined,
    newCard: () => undefined,
    useExitGuard: () => {},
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
