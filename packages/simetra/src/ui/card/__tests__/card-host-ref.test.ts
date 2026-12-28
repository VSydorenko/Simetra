// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { createElement, Profiler } from "react"
import { afterEach, describe, expect, it } from "vitest"
import { DataRuntimeProvider } from "simetra/data/react"
import type { CatalogEntry } from "simetra/model"
import { en } from "simetra/ui/model"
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
import { createFakeSource } from "../../../data/store/testing/fake-source"
import {
  createTestRuntime,
  testCatalog,
} from "../../../data/store/testing/test-runtime"
import {
  catalogEntry,
  catalogEntryAttribute,
  catalogEntrySection,
  catalogRights,
} from "../../../model/runtime/__tests__/entries"
import {
  CLIENT,
  CLIENT_ID,
  client,
  reference,
  target,
  readIn,
} from "../../__tests__/ref-targets"
import { CatalogProvider } from "../../catalog"
import { NavigationProvider } from "../../navigation"
import { CardHost } from "../card-host"

/*
 * Поле посилання в картці: ціль читається разом із рядком, людині видно
 * представлення, а не ключ, і пошук цілі звужено скоупом рядка.
 */

const NO_ACCESS = en["value.missing.unavailable"]
const CONTRACT = "Document.Contract"
const INVOICE = "Document.Invoice"
const CONTRACT_ID = "00000000-0000-4000-8000-000000000302"
const INVOICE_ID = "00000000-0000-4000-8000-000000000303"
const OTHER = "00000000-0000-4000-8000-0000000000b2"
const EPOCH = "e".repeat(64)

const contract = target(
  CONTRACT_ID,
  "Document",
  "Contract",
  catalogEntryAttribute({ name: "number", column: "number" })
)
contract.attributes.push(reference("client", CLIENT_ID))
const invoice = target(
  INVOICE_ID,
  "Document",
  "Invoice",
  catalogEntryAttribute({
    name: "number",
    column: "number",
    type: "Integer",
    maxLength: undefined,
  })
)

interface Options {
  client?: CatalogEntry
  task?: Partial<CatalogEntry>
  update?: boolean
  values?: Record<string, unknown>
  /** The clients the lines refer to, by the number of their key. */
  lines?: readonly number[]
  /** Rows of the task beside the one of the card. */
  others?: readonly Record<string, unknown>[]
}

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanup()
  for (const undo of cleanups.splice(0)) undo()
})

const flush = () => act(async () => void (await settle(1_000)))

async function opened(options: Options = {}) {
  const update = options.update ?? true
  const card = catalogEntry({
    rights: catalogRights(),
    attributes: [
      ...task.attributes,
      reference("client", CLIENT_ID, { update }),
      reference("contract", CONTRACT_ID, { update }),
      // Ліниве посилання: картка читає й показує його, тож і ціль — із нею.
      reference("invoice", INVOICE_ID, { update, load: "lazy" }),
    ],
    ...(options.lines === undefined
      ? {}
      : {
          tabularSections: [
            catalogEntrySection({
              attributes: [reference("client", CLIENT_ID)],
            }),
          ],
        }),
    ...options.task,
  })
  const targets = [options.client ?? client(), contract, invoice]
  const objects = [card, ...OBJECTS.slice(1), ...targets]
  const fake = createFakeSource({ objects, epoch: EPOCH })
  fake.insert(CLIENT, { ref: key(11), org: S, title: "Alpha" })
  fake.insert(CLIENT, { ref: key(12), org: S, title: "Beta" })
  fake.insert(CLIENT, { ref: key(13), org: OTHER, title: "Foreign" })
  fake.insert(CONTRACT, { ref: key(14), number: "INV-7", client: key(11) })
  fake.insert(CONTRACT, { ref: key(15), number: "INV-8", client: key(12) })
  fake.insert(INVOICE, { ref: key(16), number: 42 })
  fake.insert(
    TASK,
    taskValues(1, {
      client: key(11),
      contract: key(14),
      invoice: key(16),
      ...options.values,
    })
  )
  for (const [i, values] of (options.others ?? []).entries())
    fake.insert(TASK, taskValues(i + 2, values))
  for (const n of options.lines ?? [])
    if (n >= 1000) fake.insert(CLIENT, { ref: key(n), org: S, title: `C${n}` })
  fake.setLines(
    TASK,
    key(1),
    "lines",
    (options.lines ?? []).map((n, i) => ({
      ...{ ref: key(5000 + i), lineNumber: i + 1, client: key(n) },
    }))
  )
  const { runtime, catalog } = createTestRuntime({
    fake,
    catalog: testCatalog(objects),
  })
  cleanups.push(() => runtime.dispose())
  const holder = createRuntimeHolder(runtime)
  const adapter = {
    openCard() {},
    list: () => undefined,
    newCard: () => undefined,
    openReport: () => undefined,
    useExitGuard() {},
    leave: (proceed: () => void) => proceed(),
    useLeaving: () => false,
  }
  // Текст картки й набране в полях кожного закоміченого кадру; прихований
  // input поля несе ключ для форми, людині його не видно.
  const frames: string[] = []
  const snapshot = () =>
    [
      document.body.textContent,
      ...[
        ...document.body.querySelectorAll<HTMLInputElement>(
          'input[role="combobox"]'
        ),
      ].map(readIn),
    ].join("\n")
  render(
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
            Profiler,
            { id: "card", onRender: () => frames.push(snapshot()) },
            createElement(CardHost, { object: TASK, id: key(1) })
          )
        )
      )
    )
  )
  await flush()
  return {
    fake,
    frames,
    snapshot,
    /** The reads of a target object: its name, `id` and `where`. */
    targetReads: () =>
      fake.log.flatMap((read) =>
        read.query === undefined || read.query.object.name === task.name
          ? []
          : [read.query]
      ),
  }
}

const combobox = (name: string) =>
  screen.getByRole<HTMLInputElement>("combobox", { name })
const shown = (name: string) =>
  document.querySelector(
    `[data-field-slot="${name}"] .simetra-card__value span[data-field]`
  )?.textContent
/** Підписи цілей у полях рядків. */
const lineTexts = () =>
  [
    ...document.querySelectorAll<HTMLInputElement>(
      '[data-section="lines"] tbody input[role="combobox"]'
    ),
  ].map(readIn)
const open = async (name: string) => {
  const input = combobox(name)
  act(() => input.focus())
  await act(async () => void fireEvent.keyDown(input, { key: "ArrowDown" }))
  await flush()
  return input
}
/** Маршруту нового запису тут немає, тож під збігами — лише вибір зі списку. */
const PICK = en["ref.pickFromList"]
const offered = () =>
  screen.queryAllByRole("option").map((option) => option.textContent)
const listStatus = () =>
  document
    .querySelector(".simetra-combobox__status")!
    .textContent!.replace("\u2060", "")
const whereOf = (query: object) => ("where" in query ? query.where : undefined)

describe("CardHost — ціль посилання разом із рядком", () => {
  it("labels come with the card read: no view of a target of its own", async () => {
    const o = await opened()
    expect(combobox("client").value).toBe("Alpha")
    expect(combobox("contract").value).toBe("INV-7")
    // Числовий номер вибором не знаходять: лише показ.
    expect(shown("invoice")).toBe("42")
    expect(screen.queryByRole("combobox", { name: "invoice" })).toBeNull()
    expect(o.targetReads()).toEqual([])
    for (const frame of o.frames) expect(frame).not.toContain(key(11))
  })

  it("a read-only reference shows the presentation, not the key", async () => {
    const o = await opened({ update: false })
    for (const name of ["client", "contract", "invoice"]) {
      expect(screen.queryByRole("combobox", { name })).toBeNull()
    }
    expect(["client", "contract", "invoice"].map(shown)).toEqual([
      "Alpha",
      "INV-7",
      "42",
    ])
    expect(o.targetReads()).toEqual([])
  })

  it.each([
    ["editable", true],
    ["read-only", false],
  ])("%s: a target that is not there is «no access»", async (_, update) => {
    await opened({ update, values: { client: key(19) } })
    expect(update ? readIn(combobox("client")) : shown("client")).toBe(
      NO_ACCESS
    )
  })

  it("a line shows the presentation of its target, and «no access» when there is none", async () => {
    await opened({ lines: [11, 19, 12] })
    expect(lineTexts()).toEqual(["Alpha", NO_ACCESS, "Beta"])
  })

  it("300 lines with 300 targets are shown: the view limit of the core is not reached", async () => {
    const lines = Array.from({ length: 300 }, (_, i) => 1000 + i)
    await opened({ lines })
    expect(lineTexts()).toEqual(lines.map((n) => `C${n}`))
  }, 30_000)

  it("a document with a text number is found by typing the number", async () => {
    await opened()
    const input = await open("contract")
    await act(
      async () =>
        void fireEvent.input(input, {
          target: { value: "INV-8" },
          inputType: "insertText",
        })
    )
    await act(() => new Promise((done) => setTimeout(done, 300)))
    await flush()
    expect(offered()).toEqual(["INV-8", PICK])
  })

  it("the server value beside an edit is a presentation too", async () => {
    const o = await opened()
    await open("client")
    await act(
      async () =>
        void fireEvent.click(screen.getByRole("option", { name: "Beta" }))
    )
    await flush()
    o.fake.edit(TASK, key(1), { client: key(13) })
    await act(
      async () =>
        void fireEvent.click(screen.getByRole("button", { name: "Save" }))
    )
    await flush()
    expect(document.querySelector('[data-server="client"]')!.textContent).toBe(
      "Foreign"
    )
    expect(combobox("client").value).toBe("Beta")
  })

  it("a target that is not there keeps its words through a save", async () => {
    const o = await opened({ values: { client: key(19) } })
    const before = o.frames.length
    await act(
      async () =>
        void fireEvent.change(
          document.querySelector('input[data-field="title"]')!,
          { target: { value: "other" } }
        )
    )
    await act(
      async () =>
        void fireEvent.click(screen.getByRole("button", { name: "Save" }))
    )
    await flush()
    const frames = [...o.frames.slice(before), o.snapshot()]
    expect(o.fake.row(TASK, key(1))!.values.title).toBe("other")
    for (const frame of frames) expect(frame).toContain(NO_ACCESS)
  })

  it("a chosen and saved target never shows its key", async () => {
    const o = await opened()
    await open("client")
    const before = o.frames.length
    await act(
      async () =>
        void fireEvent.click(screen.getByRole("option", { name: "Beta" }))
    )
    await flush()
    await act(
      async () =>
        void fireEvent.click(screen.getByRole("button", { name: "Save" }))
    )
    await flush()
    expect(o.fake.row(TASK, key(1))!.values.client).toBe(key(12))
    expect(combobox("client").value).toBe("Beta")
    const frames = [...o.frames.slice(before), o.snapshot()]
    expect(frames.length).toBeGreaterThan(1)
    for (const frame of frames) expect(frame).not.toContain(key(12))
  })
})

describe("CardHost — скоуп рядка в пошуку цілі", () => {
  // Ціль того самого виду скоупу, що й рядок картки.
  const scoped = client({
    scopeKindId: task.scopeKindId,
    scopeKindName: task.scopeKindName,
    scopeColumn: task.scopeColumn,
  })

  it("narrows the target by the scope of the row of the card", async () => {
    const o = await opened({ client: scoped })
    await open("client")
    expect(o.targetReads().map(whereOf)).toEqual([
      { attribute: "org", op: "eq", value: S },
    ])
    expect(offered()).toEqual(["Alpha", "Beta", PICK])
  })

  it("an unknown scope of the row reads no target and says why", async () => {
    const o = await opened({
      client: scoped,
      task: { scopeKindName: undefined },
    })
    await open("client")
    expect(offered()).toEqual([])
    expect(listStatus()).toBe(
      "The scope of this row is not known yet, so no matches are offered"
    )
    expect(o.targetReads()).toEqual([])
  })
})

describe("CardHost — перелік за полями запису", () => {
  const choose = (name: string) =>
    act(async () => void fireEvent.click(screen.getByRole("option", { name })))

  it("another client: the contract and its label stay, the list is new, a late answer offers nothing", async () => {
    const o = await opened({
      task: {
        attributes: [
          ...task.attributes,
          reference("client", CLIENT_ID),
          reference("contract", CONTRACT_ID, {
            choice: [{ attribute: "client", from: "client" }],
          }),
        ],
      },
    })
    o.fake.hold = (read) => read.object === CONTRACT
    const input = await open("contract")
    expect(o.fake.pending).toHaveLength(1)
    await act(async () => void fireEvent.keyDown(input, { key: "Escape" }))
    await open("client")
    await choose("Beta")
    await flush()
    // Правку ще не збережено: діє робоче значення.
    expect(o.fake.row(TASK, key(1))!.values.client).toBe(key(11))
    expect(combobox("contract").value).toBe("INV-7")

    await open("contract")
    const [late, current] = [...o.fake.pending]
    expect(o.targetReads().slice(-1).map(whereOf)).toEqual([
      { attribute: "client", op: "eq", value: key(12) },
    ])
    await act(async () => late!.answer())
    await flush()
    expect(offered()).toEqual([])
    await act(async () => current!.answer())
    await flush()
    expect(offered()).toEqual(["INV-8", PICK])

    o.fake.hold = undefined
    await act(
      async () =>
        void fireEvent.keyDown(combobox("contract"), { key: "Escape" })
    )
    await act(
      async () =>
        void fireEvent.click(screen.getByRole("button", { name: "Save" }))
    )
    await flush()
    expect(o.fake.row(TASK, key(1))!.values).toMatchObject({
      client: key(12),
      contract: key(14),
    })
    expect(combobox("contract").value).toBe("INV-7")
  })

  it("a parent that is no folder stays; the list offers folders without the record", async () => {
    await opened({
      task: {
        presentation: { attribute: "title" },
        attributes: [
          ...task.attributes,
          reference("parent", task.id, { id: `${task.id}#parent` }),
          catalogEntryAttribute({
            id: `${task.id}#isFolder`,
            name: "isFolder",
            column: "is_folder",
            type: "Boolean",
            maxLength: undefined,
          }),
        ],
      },
      values: { title: "Self", parent: key(3), isFolder: true },
      others: [
        { title: "Folder", isFolder: true },
        { title: "Item", isFolder: false },
      ],
    })
    expect(combobox("parent").value).toBe("Item")
    await open("parent")
    expect(offered()).toEqual(["Folder", PICK])
    expect(combobox("parent").value).toBe("Item")
  })
})

// Понад межу `include` одного читання: сімнадцять посилань на клієнта.
const MANY = Array.from(
  { length: 17 },
  (_, i) => `r${String(i + 1).padStart(2, "0")}`
)
const manyReferences = (update: boolean) => ({
  attributes: [
    ...task.attributes,
    ...MANY.map((name, i) =>
      reference(name, CLIENT_ID, {
        id: `00000000-0000-4000-8000-0000000005${String(i).padStart(2, "0")}`,
        update,
      })
    ),
  ],
})
// Сімнадцяте — понад `include`, і ціль у нього своя: інакше поле взяло б рядок,
// уже прочитаний разом із карткою, і нічого не читало б саме.
const manyValues = Object.fromEntries(
  MANY.map((name, i) => [name, key(i < 16 ? 11 : 12)])
)

describe("CardHost — межі include", () => {
  it("a reference whose target is not in the client catalog: the card renders", async () => {
    await opened({
      task: {
        attributes: [
          ...task.attributes,
          reference("client", CLIENT_ID),
          reference("assignee", "00000000-0000-4000-8000-000000000399"),
        ],
      },
      values: { assignee: key(19) },
    })
    expect(combobox("client").value).toBe("Alpha")
    // Ціль без контракту: назви не дізнатись, ключа не видно.
    expect(shown("assignee")).toBe(NO_ACCESS)
  })

  it.each([
    ["editable", true],
    ["read-only", false],
  ])(
    "%s: more references than one read includes — the card reads, the field reads the rest",
    async (_, update) => {
      const o = await opened({
        task: manyReferences(update),
        values: manyValues,
      })
      // Відхилене читання шапки лишає картку з відмовою й «Повторити».
      expect(document.body.textContent).not.toContain("not accepted")
      const label = (name: string) =>
        update ? combobox(name).value : shown(name)
      expect(MANY.map(label)).toEqual(
        MANY.map((_, i) => (i < 16 ? "Alpha" : "Beta"))
      )
      for (const frame of o.frames) expect(frame).not.toContain(key(12))
    }
  )
})
