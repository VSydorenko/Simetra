// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { createElement, useEffect, useState } from "react"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import type { DataRuntime } from "simetra/data"
import { DataRuntimeProvider } from "simetra/data/react"
import {
  standardElementId,
  type CatalogEntry,
  type CatalogEntryAttribute,
} from "simetra/model"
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
import { T } from "../../../data/store/__tests__/rights-support"
import { createFakeSource } from "../../../data/store/testing/fake-source"
import { serverEvents } from "../../../data/store/testing/server-events"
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
  CLOSE_WAYS,
  answer,
  askedQuestion,
  confirmDiscard,
  newPress,
  pressEscape,
  pressMouse,
  settleFocus,
} from "../../__tests__/dialog.support"
import {
  CLIENT,
  CLIENT_ID,
  client,
  reference,
  target,
} from "../../__tests__/ref-targets"
import { CardHost } from "../../card/card-host"
import { CatalogProvider } from "../../catalog"
import { MessagesProvider } from "../../messages"
import { NavigationProvider, type ExitGuard } from "../../navigation"
import { SelectedScopeProvider } from "../../selected-scope"
import { FieldEditor } from "../field"
import type { RowScope } from "../ref-search"

/*
 * Поле посилання в справжній картці над фейковим сервером: дві дії під збігами,
 * вікно вибору й вікно нового запису, а документ довкола лишається як був.
 */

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
const flush = async () => {
  await act(async () => void (await settle(1_000)))
  await settleFocus()
}

const CONTRACT = "Catalog.Contract"
const CONTRACT_ID = "00000000-0000-4000-8000-000000000302"
const CREATABLE = {
  // Без прав у записі каталогу їх судить сервер.
  rights: undefined,
  operationFacts: {
    create: { right: "create" },
    update: { right: "update" },
  },
} as const satisfies Partial<CatalogEntry>
const SCOPED = {
  scopeKindId: task.scopeKindId,
  scopeKindName: task.scopeKindName,
  scopeColumn: task.scopeColumn,
}
const title = catalogEntryAttribute({
  name: "title",
  column: "title",
  required: false,
  maxLength: 10,
})
const SEARCH = { search: { fields: ["title"], mode: "startsWith" as const } }
/** Договір клієнта: у картці його звужує поле `client`. */
const contract = (overrides: Partial<CatalogEntry> = {}): CatalogEntry => {
  const entry = target(CONTRACT_ID, "Catalog", "Contract", title, {
    ...CREATABLE,
    ...SEARCH,
    ...overrides,
  })
  entry.attributes.push(
    reference("client", CLIENT_ID),
    catalogEntryAttribute({
      id: standardElementId(CONTRACT_ID, { logicalName: "deletionMark" }),
      ...{ name: "deletionMark", column: "deletion_mark", type: "Boolean" },
      ...{ maxLength: undefined, required: false },
      ...{ insert: false, update: false },
    })
  )
  return entry
}

interface Options {
  /** The scope of the document; the application has selected `S`. */
  org?: string
  contract?: Partial<CatalogEntry>
  client?: Partial<CatalogEntry>
  /** The attribute `client` of the card. */
  reference?: Partial<CatalogEntryAttribute>
  task?: Partial<CatalogEntry>
  lines?: readonly number[]
  /** The application has selected no scope. */
  noScope?: boolean
  /** No route of a new record. */
  noRoute?: boolean
  /** The field `client` alone, its changes written down, instead of the card. */
  alone?: unknown[]
}

interface AloneState {
  value: string | null
  rowScope: RowScope | undefined
}

async function opened(options: Options = {}) {
  const byClient = reference("contract", CONTRACT_ID, {
    choice: [{ attribute: "client", from: "client" }],
  })
  const card = catalogEntry({
    attributes: [
      ...task.attributes,
      reference("client", CLIENT_ID, options.reference),
      byClient,
    ],
    tabularSections: [
      catalogEntrySection({
        attributes: [
          reference("contract", CONTRACT_ID, {
            choice: [{ attribute: "client", from: "client", header: true }],
          }),
          catalogEntryAttribute({
            ...{ name: "note", column: "note", required: false },
          }),
        ],
      }),
    ],
    ...options.task,
  })
  const objects = [
    card,
    ...OBJECTS.slice(1),
    client({
      ...CREATABLE,
      ...SEARCH,
      attributes: [task.attributes[0]!, title],
      ...options.client,
    }),
    contract(options.contract),
  ]
  const fake = createFakeSource({ objects, epoch: "e".repeat(64) })
  fake.insert(CLIENT, { ref: key(11), org: S, title: "Alpha" })
  fake.insert(CLIENT, { ref: key(12), org: S, title: "Beta" })
  fake.insert(CLIENT, { ref: key(13), org: T, title: "Foreign" })
  const seedContract = (n: number, title: string, client: number) =>
    fake.insert(CONTRACT, {
      ...{ ref: key(n), org: S, title, client: key(client) },
      deletionMark: title.endsWith("old"),
    })
  seedContract(21, "A one", 11)
  seedContract(22, "A two", 11)
  seedContract(23, "A old", 11)
  seedContract(24, "B one", 12)
  fake.insert(
    TASK,
    taskValues(1, {
      ...{ org: options.org ?? S, client: key(11), contract: key(21) },
    })
  )
  fake.setLines(
    TASK,
    key(1),
    "lines",
    (options.lines ?? []).map((n, i) => ({
      ...{ ref: key(5000 + i), lineNumber: i + 1, contract: key(n) },
      note: `n${i}`,
    }))
  )
  const made = createTestRuntime({ fake, catalog: testCatalog(objects) })
  runtimes.push(made.runtime)
  const guards: ExitGuard[] = []
  const newCard = vi.fn()
  const adapter = {
    openCard: vi.fn(),
    list: () => undefined,
    newCard: () => (options.noRoute === true ? undefined : newCard),
    useExitGuard: (guard: ExitGuard) =>
      useEffect(() => {
        guards.push(guard)
        return () => void guards.splice(guards.indexOf(guard), 1)
      }, [guard]),
    leave: (proceed: () => void) => proceed(),
    openReport: () => undefined,
    useLeaving: () => false,
  }
  const { alone } = options
  /** Whether each change of the field alone completed the edit. */
  const completed: boolean[] = []
  const host: { set?: (next: Partial<AloneState>) => void } = {}
  function Alone() {
    const [state, setState] = useState<AloneState>({
      value: null,
      rowScope: { kind: "org", value: S },
    })
    host.set = (next) => setState((last) => ({ ...last, ...next }))
    return createElement(FieldEditor, {
      ...state,
      "aria-labelledby": "client",
      attribute: reference("client", CLIENT_ID),
      record: { values: {} },
      onChange: (next, error, done) => {
        alone!.push(error === undefined ? next : [next, error.reason])
        completed.push(done === true)
      },
    })
  }
  render(
    createElement(
      MessagesProvider,
      { locale: "en" },
      createElement(
        CatalogProvider,
        { catalog: made.catalog },
        createElement(
          SelectedScopeProvider,
          { value: options.noScope === true ? {} : { org: S } },
          createElement(
            NavigationProvider,
            { adapter },
            createElement(
              DataRuntimeProvider,
              { holder: createRuntimeHolder(made.runtime) },
              alone === undefined
                ? createElement(CardHost, { object: TASK, id: key(1) })
                : createElement(Alone)
            )
          )
        )
      )
    )
  )
  await flush()
  return {
    fake,
    newCard,
    completed,
    /** The host gives the field alone another value or scope. */
    set: async (next: Partial<AloneState>) => {
      act(() => host.set!(next))
      await flush()
    },
    wire: made.wire,
    events: serverEvents(made.runtime),
    /** «Назад»: сторожів питають згори, і наступного — після згоди попереднього. */
    back: (proceed: () => void) => {
      const released = new Set<ExitGuard>()
      const pass = () => {
        for (const guard of [...guards].reverse()) {
          if (released.has(guard)) continue
          const resume = () => {
            released.add(guard)
            pass()
          }
          if (guard.inApp(resume, "history") === "stay") return
        }
        proceed()
      }
      act(pass)
    },
    /** The writes sent, by the object. */
    created: () =>
      made.wire.calls.flatMap(({ request }) => {
        if (request.type !== "run") return []
        const operation = request.operation as {
          action: string
          id: string
          values: Record<string, unknown>
        }
        return operation.action === "create" ? [operation] : []
      }),
    saved: () => fake.row(TASK, key(1))!.values,
  }
}

const doc = () => document.querySelector<HTMLElement>('[data-region="card"]')!
/** The field of the header of the document, not of a window or a line. */
const field = (name: string) =>
  doc().querySelector<HTMLInputElement>(
    `[data-field-slot="${name}"] input[data-field="${name}"]`
  )!
/** The field that stands without a card. */
const only = () =>
  document.querySelector<HTMLInputElement>('input[role="combobox"]')!
const lineFields = (name = "contract") => [
  ...doc().querySelectorAll<HTMLInputElement>(
    `[data-section="lines"] tbody input[data-field="${name}"]`
  ),
]
const rowCount = () =>
  doc().querySelectorAll('[data-section="lines"] [data-line-key]').length
const dialogs = () => [
  ...document.querySelectorAll<HTMLElement>('[role="dialog"]'),
]
const top = () => dialogs().at(-1)!
const inTop = (name: string) =>
  top().querySelector<HTMLInputElement>(`input[data-field="${name}"]`)!
const search = () =>
  top().querySelector<HTMLInputElement>('[role="search"] input')!
const offered = () =>
  screen.queryAllByRole("option").map((option) => option.textContent)
const listed = () =>
  [...top().querySelectorAll('[data-row-key] [data-field="title"]')].map(
    (cell) => cell.textContent
  )
const row = (n: number) =>
  top().querySelector<HTMLElement>(`[data-row-key="${key(n)}"] [role="row"]`)!
const press = async (input: Element, name: string) => {
  await act(async () => void fireEvent.keyDown(input, { key: name }))
  await flush()
}
const click = async (element: Element) => {
  await act(async () => void fireEvent.click(element))
  await flush()
}
const open = async (input: HTMLInputElement) => {
  act(() => input.focus())
  await press(input, "ArrowDown")
}
const type = async (input: HTMLInputElement, value: string) => {
  act(() => input.focus())
  await act(
    async () =>
      void fireEvent.input(input, {
        target: { value },
        inputType: "insertText",
      })
  )
  // Пауза набору минула, і відповідь прийшла.
  await act(() => new Promise((done) => setTimeout(done, 300)))
  await flush()
}
const act_ = (name: string) => click(screen.getByRole("option", { name }))
const button = (within: Element, text: string) =>
  [...within.querySelectorAll("button")].find((b) => b.textContent === text)!
const PICK = en["ref.pickFromList"]
const CREATE = en["action.create"]
const refusalOf = (input: Element) =>
  input.getAttribute("aria-invalid") === "true"
    ? document.getElementById(
        input.getAttribute("aria-describedby")!.split(" ")[0]!
      )!.textContent
    : undefined
const NOT_CHOSEN = en["ref.notChosen"]

describe("дві дії під збігами", () => {
  it("стоять після збігів; «Створити» несе набране, а без нього — лише дію", async () => {
    await opened()
    const input = field("contract")
    await open(input)
    expect(offered()).toEqual(["A one", "A two", PICK, CREATE])
    await type(input, " A t ")
    expect(offered().slice(-2)).toEqual([PICK, `${CREATE} «A t»`])
    await type(input, "zz")
    expect(offered()).toEqual([PICK, `${CREATE} «zz»`])
  })

  it("стрілка й Enter відкривають вікно, а значення поля не міняють", async () => {
    const o = await opened()
    const input = field("contract")
    await open(input)
    // Другий збіг, тоді дія.
    await press(input, "ArrowDown")
    await press(input, "ArrowDown")
    await press(input, "Enter")
    expect(dialogs()).toHaveLength(1)
    expect(screen.queryByRole("listbox")).toBeNull()
    expect(input.value).toBe("A one")
    expect(o.created()).toHaveLength(0)
  })

  it("Enter без підсвіченого пункту нічого не відкриває", async () => {
    const o = await opened()
    const input = field("contract")
    await type(input, "zz")
    await press(input, "Enter")
    expect(dialogs()).toHaveLength(0)
    expect(input.value).toBe("zz")
    expect(o.created()).toHaveLength(0)
  })

  it("без маршруту нового запису — лише вибір", async () => {
    await opened({ noRoute: true })
    await open(field("contract"))
    expect(offered()).toEqual(["A one", "A two", PICK])
    await act_(PICK)
    expect(button(top(), CREATE)).toBeUndefined()
  })

  it("скоуп нового ще не вибрано — «Створити» лише у вікні, з причиною", async () => {
    await opened({
      client: SCOPED,
      noScope: true,
      reference: {
        ref: { ...reference("client", CLIENT_ID).ref!, crossScope: true },
      },
    })
    await open(field("client"))
    expect(offered()).toEqual(["Alpha", "Beta", "Foreign", PICK])
    await act_(PICK)
    expect(button(top(), CREATE).getAttribute("aria-disabled")).toBe("true")
    expect(top().textContent).toContain(en["state.chooseScope"])
  })

  it("доступ до цілі втрачено — жодної дії", async () => {
    const o = await opened({
      client: { ...SCOPED, rights: catalogRights() },
    })
    await open(field("client"))
    expect(offered()).toContain(PICK)
    await act(() => o.events.accessLost())
    await flush()
    expect(offered()).toEqual([])
  })

  it("скоуп рядка невідомий — жодної дії, причина та сама", async () => {
    await opened({ client: SCOPED, task: { scopeKindName: undefined } })
    await open(field("client"))
    expect(offered()).toEqual([])
    expect(
      document.querySelector(".simetra-combobox__status")!.textContent
    ).toContain(en["ref.unknownScope"])
  })
})

describe("вибір зі списку", () => {
  it("вікно показує рівно те, що й перелік", async () => {
    await opened()
    await open(field("contract"))
    const quick = offered().slice(0, -2)
    await act_(PICK)
    expect(listed()).toEqual(quick)
    expect(quick).toEqual(["A one", "A two"])
    expect(row(21).getAttribute("aria-selected")).toBe("true")
  })

  it("скоуп рядка звужує обох, а вибраний у застосунку — жодного", async () => {
    await opened({ client: SCOPED })
    await open(field("client"))
    expect(offered().slice(0, -2)).toEqual(["Alpha", "Beta"])
    await act_(PICK)
    expect(listed()).toEqual(["Alpha", "Beta"])
    cleanup()
    await opened({
      client: SCOPED,
      reference: {
        ref: {
          ...reference("client", CLIENT_ID).ref!,
          crossScope: true,
        },
      },
    })
    await open(field("client"))
    expect(offered().slice(0, -2)).toEqual(["Alpha", "Beta", "Foreign"])
    await act_(PICK)
    expect(listed()).toEqual(["Alpha", "Beta", "Foreign"])
  })

  it("вибране — у цьому полі, решта документа й фокус на місці", async () => {
    const o = await opened()
    fireEvent.change(field("title"), { target: { value: "mine" } })
    await open(field("contract"))
    await act_(PICK)
    await click(row(22))
    expect(dialogs()).toHaveLength(0)
    expect(field("contract").value).toBe("A two")
    expect(field("client").value).toBe("Alpha")
    expect(field("title").value).toBe("mine")
    expect(document.activeElement).toBe(field("contract"))
    // Перехід далі відмови не дає: вибір є.
    act(() => field("title").focus())
    expect(refusalOf(field("contract"))).toBeUndefined()
    await click(button(doc(), en["action.save"]))
    expect(o.saved()).toMatchObject({
      ...{ title: "mine", client: key(11), contract: key(22) },
    })
  })

  it("рядок, що вийшов з умови під вікном, не вибирається, і вікно каже чому", async () => {
    // Скоуп — щоб чужа зміна рядка дійшла до клієнта.
    const o = await opened({ contract: SCOPED })
    await open(field("contract"))
    await act_(PICK)
    await act(() =>
      o.events.foreignChange(CONTRACT, key(22), { client: key(12) })
    )
    await flush()
    expect(row(22)).not.toBeNull()
    await click(row(22))
    expect(dialogs()).toHaveLength(1)
    expect(top().textContent).toContain(en["ref.notOffered"])
    expect(field("contract").value).toBe("A one")
    await click(row(21))
    expect(dialogs()).toHaveLength(0)
    expect(field("contract").value).toBe("A one")
  })

  it.each(CLOSE_WAYS)(
    "набране: у пошуку вікна, під вікном без відмови; %s — «не вибрано»",
    async (_, close) => {
      await opened()
      const input = field("contract")
      await type(input, "A t")
      await act_(PICK)
      expect(search().value).toBe("A t")
      expect(listed()).toEqual(["A two"])
      expect(input.value).toBe("A t")
      expect(refusalOf(input)).toBeUndefined()
      await act(async () => close())
      await flush()
      expect(dialogs()).toHaveLength(0)
      expect(document.activeElement).toBe(input)
      expect(input.value).toBe("A t")
      expect(refusalOf(input)).toBe(NOT_CHOSEN)
      await press(input, "Escape")
      expect(input.value).toBe("A one")
      expect(refusalOf(input)).toBeUndefined()
    }
  )

  it("нічого не набрано — закрите вікно лишає поле як було", async () => {
    await opened()
    const input = field("contract")
    await open(input)
    await act_(PICK)
    act(pressEscape)
    await flush()
    expect(input.value).toBe("A one")
    expect(refusalOf(input)).toBeUndefined()
    // Поле працює далі.
    await open(input)
    expect(offered()).toHaveLength(4)
  })

  it("два натиски в одну мить дають одне значення", async () => {
    const changes: unknown[] = []
    const o = await opened({ alone: changes })
    await open(only())
    await act_(PICK)
    const [one, two] = [row(11), row(12)]
    act(() => {
      fireEvent.click(two)
      fireEvent.click(one)
    })
    await flush()
    expect(changes).toEqual([key(12)])
    expect(o.completed).toEqual([true])
  })

  it("збігів більше, ніж показано: поле з діями радить і список", async () => {
    const o = await opened({ alone: [] })
    for (let n = 100; n < 121; n++)
      o.fake.insert(CLIENT, { ref: key(n), org: S, title: `Many ${n}` })
    await open(only())
    expect(
      document.querySelector(".simetra-combobox__status")!.textContent
    ).toContain(en["ref.partOrPick"])
    // Дії — одразу за показаними місцями, а не за прочитаними.
    expect(offered().slice(19)).toEqual([
      expect.stringContaining("Many"),
      en["ref.pickFromList"],
      en["action.create"],
    ])
  })

  it("скоуп рядка став невідомий — вікна зі списком немає, поле працює далі", async () => {
    const changes: unknown[] = []
    const o = await opened({ alone: changes, client: SCOPED })
    await type(only(), "Al")
    await act_(PICK)
    expect(listed()).toEqual(["Alpha"])
    await o.set({ rowScope: undefined })
    expect(dialogs()).toHaveLength(0)
    expect(only().value).toBe("Al")
    expect(changes).toEqual([[null, "ref-not-chosen"]])
    await open(only())
    expect(
      document.querySelector(".simetra-combobox__status")!.textContent
    ).toContain(en["ref.unknownScope"])
  })

  it("збіги не прочитано, і фокус стояв на «Повторити» — після вікна він у полі", async () => {
    const o = await opened()
    o.fake.hold = (read) => read.object === CONTRACT
    await open(field("contract"))
    act(() => o.fake.take().fail("command.internal"))
    await flush()
    o.fake.hold = undefined
    act(() => screen.getByRole("button", { name: en["action.retry"] }).focus())
    await act_(PICK)
    expect(listed()).toEqual(["A one", "A two"])
    act(pressEscape)
    await flush()
    expect(document.activeElement).toBe(field("contract"))
  })
})

describe("новий запис", () => {
  it("відкривається з назвою й умовою поля; створене — у полі, документ цілий", async () => {
    const o = await opened()
    fireEvent.change(field("title"), { target: { value: "mine" } })
    await type(field("contract"), "New")
    await act_(`${CREATE} «New»`)
    expect(dialogs()).toHaveLength(1)
    expect(inTop("title").value).toBe("New")
    expect(inTop("client").value).toBe("Alpha")
    expect(field("contract").value).toBe("New")
    expect(refusalOf(field("contract"))).toBeUndefined()
    await click(button(top(), en["action.save"]))
    expect(dialogs()).toHaveLength(0)
    expect(o.created()).toHaveLength(1)
    expect(o.created()[0]!.values).toEqual({
      title: "New",
      client_id: key(11),
    })
    expect(field("contract").value).toBe("New")
    expect(field("title").value).toBe("mine")
    expect(document.activeElement).toBe(field("contract"))
    expect(refusalOf(field("contract"))).toBeUndefined()
    await click(button(doc(), en["action.save"]))
    expect(o.saved()).toMatchObject({
      ...{ title: "mine", contract: o.created()[0]!.id },
    })
  })

  it("власника змінено у вікні — створене все одно в полі", async () => {
    const o = await opened()
    await open(field("contract"))
    await act_(CREATE)
    await open(inTop("client"))
    await act_("Beta")
    await click(button(top(), en["action.save"]))
    expect(o.created()[0]!.values).toMatchObject({ client_id: key(12) })
    await click(button(doc(), en["action.save"]))
    expect(o.saved().contract).toBe(o.created()[0]!.id)
  })

  it("з вікна вибору — з текстом його пошуку; створене закриває обидва", async () => {
    const o = await opened()
    await type(field("contract"), "New")
    await act_(PICK)
    fireEvent.change(search(), { target: { value: "Newer" } })
    await click(button(top(), CREATE))
    expect(dialogs()).toHaveLength(2)
    expect(inTop("title").value).toBe("Newer")
    await click(button(top(), en["action.save"]))
    expect(dialogs()).toHaveLength(0)
    expect(field("contract").value).toBe("Newer")
    expect(document.activeElement).toBe(field("contract"))
    expect(o.created()).toHaveLength(1)
    expect(o.newCard).not.toHaveBeenCalled()
  })

  it("Esc над вибором вертає вибір із його пошуком, а набране — без відмови", async () => {
    await opened()
    await type(field("contract"), "A")
    await act_(PICK)
    await type(search(), "A t")
    await click(button(top(), CREATE))
    act(pressEscape)
    await flush()
    expect(dialogs()).toHaveLength(1)
    expect(search().value).toBe("A t")
    expect(field("contract").value).toBe("A")
    expect(refusalOf(field("contract"))).toBeUndefined()
    await click(row(22))
    expect(field("contract").value).toBe("A two")
  })

  it("введене у вікні питає; «Лишитися» береже все, згода лишає набране з відмовою", async () => {
    const o = await opened()
    await type(field("contract"), "New")
    await act_(`${CREATE} «New»`)
    fireEvent.change(inTop("title"), { target: { value: "Newest" } })
    act(pressEscape)
    expect(askedQuestion()).not.toBeNull()
    act(pressEscape)
    await flush()
    expect(inTop("title").value).toBe("Newest")
    expect(field("contract").value).toBe("New")
    act(pressEscape)
    act(confirmDiscard)
    await flush()
    expect(dialogs()).toHaveLength(0)
    expect(field("contract").value).toBe("New")
    expect(refusalOf(field("contract"))).toBe(NOT_CHOSEN)
    expect(o.created()).toHaveLength(0)
  })

  it("поки питання чекало, поле дістало інше значення — воно й лишається", async () => {
    const changes: unknown[] = []
    const o = await opened({ alone: changes })
    await type(only(), "New")
    await act_(`${CREATE} «New»`)
    fireEvent.change(inTop("title"), { target: { value: "Newest" } })
    act(pressEscape)
    expect(askedQuestion()).not.toBeNull()
    await o.set({ value: key(12) })
    act(confirmDiscard)
    await flush()
    expect(dialogs()).toHaveLength(0)
    expect(changes).toEqual([[key(12), "ref-not-chosen"]])
  })

  it.each<[string, true | undefined, string]>([
    ["скоуп рядка", undefined, T],
    ["crossScope — вибраний у застосунку", true, S],
  ])("%s дістає й новий з вікна вибору", async (_, crossScope, scope) => {
    const o = await opened({
      client: SCOPED,
      reference: {
        ref: {
          ...reference("client", CLIENT_ID).ref!,
          ...(crossScope === undefined ? {} : { crossScope }),
        },
      },
      // Документ — іншого скоупу, ніж вибраний.
      org: T,
    })
    await type(field("client"), "New")
    await act_(PICK)
    await click(button(top(), CREATE))
    await click(button(top(), en["action.save"]))
    expect(o.created().map(({ values }) => values.org_id)).toEqual([scope])
    expect(field("client").value).toBe("New")
  })
})

describe("запис створено, а вікно закривають", () => {
  it("читання ще в дорозі — створене в полі", async () => {
    const o = await opened()
    await type(field("contract"), "New")
    await act_(`${CREATE} «New»`)
    o.fake.hold = (read) => read.object === CONTRACT
    await click(button(top(), en["action.save"]))
    expect(dialogs()).toHaveLength(1)
    act(pressEscape)
    o.fake.hold = undefined
    while (o.fake.pending.length > 0) act(() => o.fake.take().answer())
    await flush()
    expect(dialogs()).toHaveLength(0)
    expect(refusalOf(field("contract"))).toBeUndefined()
    await click(button(doc(), en["action.save"]))
    expect(o.created()).toHaveLength(1)
    expect(o.saved().contract).toBe(o.created()[0]!.id)
  })

  it("літеру набрано, доки запис їхав, — створене в полі, правки немає", async () => {
    const o = await opened()
    await type(field("contract"), "New")
    await act_(`${CREATE} «New»`)
    o.wire.hold = true
    await click(button(top(), en["action.save"]))
    fireEvent.change(inTop("title"), { target: { value: "Newer" } })
    o.wire.hold = false
    await act(async () => o.wire.release())
    await flush()
    act(pressEscape)
    act(confirmDiscard)
    await flush()
    expect(dialogs()).toHaveLength(0)
    expect(field("contract").value).toBe("New")
    expect(refusalOf(field("contract"))).toBeUndefined()
  })
})

describe("нижнє вікно зберіглось, а над ним — друге з введеним", () => {
  /** Two windows; the save of the lower one has just succeeded. */
  const saved = async (whileSaving = () => {}) => {
    const o = await opened()
    await type(field("contract"), "New")
    await act_(`${CREATE} «New»`)
    o.wire.hold = true
    await click(button(top(), en["action.save"]))
    whileSaving()
    await open(inTop("client"))
    await act_(CREATE)
    fireEvent.change(inTop("title"), { target: { value: "Upper" } })
    o.wire.hold = false
    await act(async () => o.wire.release())
    await flush()
    expect(o.created()).toHaveLength(1)
    return o
  }
  const untouched = () => {
    expect(dialogs()).toHaveLength(2)
    expect(inTop("title").value).toBe("Upper")
    expect(askedQuestion()).toBeNull()
  }

  it("верхнє стоїть, питання немає; закрите верхнє віддає ключ нижнього", async () => {
    await saved()
    untouched()
    act(pressEscape)
    act(confirmDiscard)
    await flush()
    expect(dialogs()).toHaveLength(0)
    expect(field("contract").value).toBe("New")
    expect(refusalOf(field("contract"))).toBeUndefined()
  })

  it("закриття нижнього, яке чекало збереження, верхнього теж не прибирає", async () => {
    await saved(() => act(pressEscape))
    untouched()
    act(pressEscape)
    act(confirmDiscard)
    await flush()
    expect(dialogs()).toHaveLength(0)
    expect(field("contract").value).toBe("New")
  })

  it("створене верхнім — правка нижнього: воно лишається, а ключ віддає його закриття", async () => {
    const o = await saved()
    await click(button(top(), en["action.save"]))
    expect(o.created()).toHaveLength(2)
    expect(dialogs()).toHaveLength(1)
    expect(inTop("client").value).toBe("Upper")
    expect(field("contract").value).toBe("New")
    act(pressEscape)
    act(confirmDiscard)
    await flush()
    expect(dialogs()).toHaveLength(0)
    expect(refusalOf(field("contract"))).toBeUndefined()
    await click(button(doc(), en["action.save"]))
    expect(o.saved().contract).toBe(o.created()[0]!.id)
  })
})

describe("рядки документа", () => {
  it("вибране стає лише в той рядок, з якого відкрито вікно", async () => {
    const o = await opened({ lines: [21, 21, 21] })
    await open(lineFields()[1]!)
    await act_(PICK)
    await click(row(22))
    expect(lineFields().map((one) => one.value)).toEqual([
      ...["A one", "A two", "A one"],
    ])
    expect(field("contract").value).toBe("A one")
    expect(document.activeElement).toBe(lineFields()[1])
    await click(button(doc(), en["action.save"]))
    expect(
      o.fake.linesOf(TASK, key(1), "lines").map((line) => line.contract)
    ).toEqual([key(21), key(22), key(21)])
  })

  it("другий натиск подвійного на рядку вікна документа під ним не дістає", async () => {
    await opened({ lines: [21, 21] })
    await open(lineFields()[0]!)
    await act_(PICK)
    pressMouse(row(22))
    expect(dialogs()).toHaveLength(0)
    const under = doc().querySelector('[data-do="addLine"]')!
    pressMouse(under, 2)
    await flush()
    expect(lineFields().map((one) => one.value)).toEqual(["A two", "A one"])
    pressMouse(under)
    await flush()
    expect(rowCount()).toBe(3)
  })

  it("Enter на дії й у полях вікна рядка документа не додає", async () => {
    await opened({ lines: [21] })
    const input = lineFields()[0]!
    await type(input, "New")
    await press(input, "ArrowDown")
    await press(input, "ArrowDown")
    await press(input, "Enter")
    expect(dialogs()).toHaveLength(1)
    expect(inTop("title").value).toBe("New")
    act(() => inTop("title").focus())
    await press(inTop("title"), "Enter")
    expect(rowCount()).toBe(1)
    act(pressEscape)
    await flush()
    // Фокус — у полі рядка, а не на рамці таблиці.
    expect(document.activeElement).toBe(lineFields()[0])
    // Саме правило Enter живе: з іншого поля рядок додається.
    await press(lineFields("note")[0]!, "Enter")
    expect(rowCount()).toBe(2)
  })

  it("рядок видалено, доки запис їде, — ключ нікуди не стає", async () => {
    const o = await opened({ lines: [21, 21] })
    await open(lineFields()[0]!)
    await act_(CREATE)
    o.wire.hold = true
    await click(button(top(), en["action.save"]))
    await click(doc().querySelector('[data-line-key] [data-action="more"]')!)
    const remove = () =>
      document.querySelector('[role="menuitem"][data-do="removeLine"]')
    await waitFor(() => expect(remove()).not.toBeNull())
    await click(remove()!)
    // Дія йде, коли меню вже зникло.
    await waitFor(() => expect(rowCount()).toBe(1))
    await flush()
    expect(dialogs()).toHaveLength(0)
    o.wire.hold = false
    await act(async () => o.wire.release())
    await flush()
    expect(o.created()).toHaveLength(1)
    expect(lineFields().map((one) => one.value)).toEqual(["A one"])
    expect(field("contract").value).toBe("A one")
  })
})

describe("рівні", () => {
  it("над вікном вибору — лише новий запис, і поле в ньому має самі збіги", async () => {
    await opened()
    await open(field("contract"))
    await act_(PICK)
    await click(button(top(), CREATE))
    expect(dialogs()).toHaveLength(2)
    await type(inTop("client"), "zz")
    expect(offered()).toEqual([])
    expect(
      document.querySelector(".simetra-combobox__status")!.textContent
    ).toContain(en["ref.noMatches"])
  })

  it("поле нового запису, відкритого з поля, вибирає у вікні, а створити третім не дає", async () => {
    await opened()
    await open(field("contract"))
    await act_(CREATE)
    await open(inTop("client"))
    expect(offered()).toEqual(["Alpha", "Beta", "Foreign", PICK, CREATE])
    await act_(PICK)
    expect(dialogs()).toHaveLength(2)
    expect(button(top(), CREATE)).toBeUndefined()
    await click(row(12))
    expect(dialogs()).toHaveLength(1)
    // Вибране — у полі вікна, а не документа.
    expect(inTop("client").value).toBe("Beta")
    expect(field("client").value).toBe("Alpha")
  })
})

describe("«Назад» із відкритими вікнами", () => {
  /** An edited document under a window with an edited new record. */
  const bothEdited = async () => {
    const o = await opened()
    fireEvent.change(field("title"), { target: { value: "mine" } })
    await type(field("contract"), "New")
    await act_(`${CREATE} «New»`)
    fireEvent.change(inTop("title"), { target: { value: "Newest" } })
    const gone = vi.fn()
    o.back(gone)
    return gone
  }
  const asked = () =>
    askedQuestion()?.querySelector(".simetra-dialog__subject")?.textContent
  const OF_WINDOW = `Contract: ${en["card.new"]}`
  const OF_DOCUMENT = `Task: ${en["card.unnamed"]}`
  const leave = () => button(askedQuestion()!, en["exit.leave"])

  it("питає вікно, тоді документ; «Лишитися» береже обох і набране", async () => {
    const gone = await bothEdited()
    expect(asked()).toBe(OF_WINDOW)
    act(() => answer(en["exit.leave"]))
    await flush()
    expect(asked()).toBe(OF_DOCUMENT)
    expect(gone).not.toHaveBeenCalled()
    act(() => answer(en["exit.stay"]))
    await flush()
    expect(gone).not.toHaveBeenCalled()
    expect(inTop("title").value).toBe("Newest")
    expect(field("title").value).toBe("mine")
    expect(field("contract").value).toBe("New")
  })

  it("подвійний натиск «Вийти» і затиснутий Enter відповідають лише вікну", async () => {
    const gone = await bothEdited()
    pressMouse(leave())
    expect(asked()).toBe(OF_DOCUMENT)
    pressMouse(leave(), 2)
    expect(asked()).toBe(OF_DOCUMENT)
    for (const label of [en["exit.stay"], en["exit.leave"]])
      expect(
        fireEvent.keyDown(button(askedQuestion()!, label), {
          key: "Enter",
          repeat: true,
        })
      ).toBe(false)
    await flush()
    expect(asked()).toBe(OF_DOCUMENT)
    expect(gone).not.toHaveBeenCalled()
    expect(inTop("title").value).toBe("Newest")
    expect(field("title").value).toBe("mine")
    pressMouse(leave())
    expect(gone).toHaveBeenCalledOnce()
  })

  it("над вікном вибору питає сам документ", async () => {
    const o = await opened()
    fireEvent.change(field("title"), { target: { value: "mine" } })
    await type(field("contract"), "A")
    await act_(PICK)
    const gone = vi.fn()
    o.back(gone)
    expect(askedQuestion()).not.toBeNull()
    act(() => answer(en["exit.stay"]))
    await flush()
    expect(gone).not.toHaveBeenCalled()
    expect(listed()).toEqual(["A one", "A two"])
    expect(field("contract").value).toBe("A")
  })
})
