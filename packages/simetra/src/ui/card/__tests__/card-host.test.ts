// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import {
  Profiler,
  Suspense,
  createElement,
  startTransition,
  use,
  useEffect,
} from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { ClientCatalog, SourceAdapter } from "simetra/model"
import { cardReader, writerOf, type CardReader } from "simetra/data"
import {
  DataRuntimeProvider,
  useRow,
  useRows,
  useWriter,
  type UseRowResult,
} from "simetra/data/react"
import { failedWrite } from "../../../data/__tests__/support"
import { catalogIndex } from "../../../model/runtime/mapping"
import { createRuntimeHolder } from "../../../data/runtime/holder"
import type { DataRuntime } from "../../../data/runtime/runtime"
import { JOURNAL_MAX } from "../../../data/store/types"
import {
  OBJECTS,
  TASK,
  isCard,
  isSection,
  key,
  seed,
  settle,
  task,
  taskValues,
} from "../../../data/store/__tests__/core-support"
import {
  ORGANIZATION_ID,
  catalogEntry,
  catalogEntryAttribute,
  catalogRights,
} from "../../../model/runtime/__tests__/entries"
import {
  createFakeSource,
  type FakeSource,
} from "../../../data/store/testing/fake-source"
import { serverEvents } from "../../../data/store/testing/server-events"
import {
  createTestRuntime,
  testCatalog,
  type TestRuntimeInit,
} from "../../../data/store/testing/test-runtime"
import { CatalogProvider } from "../../catalog"
import {
  draftOwner,
  en,
  uk,
  type CardDraftState,
  type MessageKey,
} from "simetra/ui/model"
import { MessagesProvider } from "../../messages"
import {
  NavigationProvider,
  type ExitBy,
  type ExitGuard,
  type NavigationAdapter,
} from "../../navigation"
import {
  answer,
  askedQuestion as question,
  confirmDiscard,
  pressEscape,
  settleFocus,
} from "../../__tests__/dialog.support"
import { installStyles } from "../../__tests__/stylesheet"
import { CardHost, cardQuery } from "../card-host"
import { useFormProbe, type FormProbe } from "./form-probe"

// Картка тестується над справжнім рантаймом T4: читання — адаптером
// фейкового сервера, запис — справжнім `useWriter` через транспорт до того
// самого фейка. Стани мутації дає ядро, а не підставлений рядок.

const K = key(1)
// Запис підтверджується в епосі версій бази: без неї відповідь `run` не має
// рядка, який ядро може показати.
const EPOCH = "e".repeat(64)
const text = (k: MessageKey) => en[k]

const runtimes: DataRuntime[] = []
afterEach(() => {
  cleanup()
  for (const runtime of runtimes.splice(0)) runtime.dispose()
})

const flush = () => act(async () => void (await settle()))

function makeRuntime(
  fake: FakeSource,
  adapter?: (fake: FakeSource) => SourceAdapter,
  objects: ClientCatalog["objects"] = OBJECTS,
  limits?: TestRuntimeInit["limits"]
) {
  const made = createTestRuntime({
    fake,
    ...(limits === undefined ? {} : { limits }),
    catalog: testCatalog(objects),
    ...(adapter === undefined ? {} : { adapter }),
  })
  runtimes.push(made.runtime)
  return {
    runtime: made.runtime,
    catalog: made.catalog,
    wire: made.wire,
  }
}

async function opened(
  options: {
    adapter?: (fake: FakeSource) => SourceAdapter
    objects?: ClientCatalog["objects"]
    limits?: TestRuntimeInit["limits"]
    lines?: Parameters<FakeSource["setLines"]>[3]
    /** The card is the page, not an embedded host. */
    page?: boolean
    /** Mounts the bare hook instead of the host, to call its functions. */
    probe?: boolean
    /** Runs over the live runtime before the card is mounted. */
    before?: (runtime: DataRuntime, fake: FakeSource) => Promise<void>
    /** A sibling of the card that suspends forever while it gets this key. */
    suspendOn?: string
    /** The interface language and the application's text function. */
    messages?: Omit<Parameters<typeof MessagesProvider>[0], "children">
  } = {}
) {
  // `rights` на записі — умова, за якої звуження прав ховає рядки.
  const objects =
    options.objects ?? OBJECTS.map((o) => ({ ...o, rights: catalogRights() }))
  const fake = createFakeSource({ objects, epoch: EPOCH })
  seed(fake, 1, 1)
  if (options.lines !== undefined)
    fake.setLines(TASK, K, "lines", options.lines)
  const { runtime, catalog, wire } = makeRuntime(
    fake,
    options.adapter,
    objects,
    options.limits
  )
  await options.before?.(runtime, fake)
  const holder = createRuntimeHolder(runtime)
  // Кожен виклик `useExitGuard` — кадр хоста: останній каже, чи питає він на
  // закритті вкладки.
  const blocks: boolean[] = []
  // Те саме, але лише закомічені кадри: незакомічений рендер переходу теж
  // викликає `useExitGuard`, а охороняє навігацію лише закомічений.
  const committedBlocks: boolean[] = []
  // Сторож кожного кадру: один об'єкт на весь час життя картки.
  const guards: ExitGuard[] = []
  const toList = vi.fn()
  const nav: NavigationAdapter = {
    openCard: vi.fn(),
    list: (object) => () => toList(object),
    newCard: () => undefined,
    openReport: () => undefined,
    useExitGuard: (guard) => {
      const asks = guard.unload()
      blocks.push(asks)
      guards.push(guard)
      useEffect(() => void committedBlocks.push(asks))
    },
    leave: (proceed: () => void) => proceed(),
    useLeaving: () => false,
  }
  // Кадр — commit піддерева картки (як у тесті списку): DOM уже змінено.
  const frames: string[] = []
  const box = { current: null as HTMLDivElement | null }
  const draft = { current: undefined as unknown as FormProbe }
  // Кожен рендер хука: ефект скидання чистить останній кадр, тож витік видно
  // лише в проміжних.
  const drafts: FormProbe[] = []
  const read = { current: undefined as unknown as UseRowResult }
  // Власник чернетки — ключ компонента, як у `CardHost`.
  function OwnedProbe(props: { id: string }) {
    const key = draftOwner(useWriter(), TASK, props.id)
    return createElement(Probe, { key, id: props.id })
  }
  function Probe(props: { id: string }) {
    const row = useRow({ object: TASK, id: props.id })
    read.current = row
    draft.current = useFormProbe({ object: TASK, id: props.id })
    drafts.push(draft.current)
    return null
  }
  // Сусід картки, що на ключі `suspendOn` не дочитується ніколи: перехід на
  // нього лишається незакоміченим.
  const never = new Promise<never>(() => {})
  function Sibling(props: { id: string }) {
    if (props.id === options.suspendOn) use(never)
    return null
  }
  const tree = (id: string, object = TASK) =>
    createElement(
      MessagesProvider,
      options.messages ?? { locale: "en" },
      screen(id, object)
    )
  const screen = (id: string, object: string) =>
    createElement(
      CatalogProvider,
      { catalog },
      createElement(
        NavigationProvider,
        { adapter: nav },
        createElement(
          DataRuntimeProvider,
          { holder },
          createElement(
            Profiler,
            {
              id: "card",
              onRender: () => frames.push(box.current?.outerHTML ?? ""),
            },
            createElement(
              "div",
              {
                ref: (node: HTMLDivElement | null) => void (box.current = node),
              },
              createElement(
                Suspense,
                { fallback: null },
                options.probe === true
                  ? createElement(OwnedProbe, { id })
                  : createElement(CardHost, {
                      object,
                      id,
                      ...(options.page === undefined
                        ? {}
                        : { page: options.page }),
                    }),
                createElement(Sibling, { id })
              )
            )
          )
        )
      )
    )
  const view = render(tree(K))
  await flush()
  const c = view.container
  /** Re-renders the same card host (or probe) with another row key or object. */
  const reopen = (id: string, object?: string) =>
    act(() => void view.rerender(tree(id, object)))
  /** The same re-render inside `startTransition`. */
  const navigate = (id: string) =>
    act(async () => startTransition(() => void view.rerender(tree(id))))
  return {
    fake,
    wire,
    runtime,
    events: serverEvents(runtime),
    holder,
    blocks,
    committedBlocks,
    guards,
    nav,
    toList,
    unmount: view.unmount,
    frames,
    c,
    draft,
    drafts,
    read,
    reopen,
    navigate,
  }
}

type Opened = Awaited<ReturnType<typeof opened>>

const card = (c: HTMLElement) =>
  c.querySelector<HTMLElement>('[data-region="card"]')!
const slot = (c: HTMLElement, name: string) =>
  c.querySelector<HTMLElement>(`[data-field-slot="${name}"]`)!
const input = (c: HTMLElement, name: string) =>
  slot(c, name)?.querySelector<HTMLInputElement>(
    `input[data-field="${name}"], textarea[data-field="${name}"]`
  ) ?? null
// Вимкнена кнопка лишається у фокусі: `disabled` читається з
// `aria-disabled`.
const button = (c: HTMLElement, k: MessageKey) => {
  const found = [...c.querySelectorAll("button")].find(
    (b) => b.textContent === text(k)
  )
  return (
    found &&
    Object.defineProperty(found, "disabled", {
      configurable: true,
      get: () => found.getAttribute("aria-disabled") === "true",
    })
  )
}
const status = (c: HTMLElement) =>
  c.querySelector('[data-status="status"]')?.textContent
const storeAhead = (c: HTMLElement) =>
  c.querySelector('[data-status="status"] [data-hint="store-ahead"]')
    ?.textContent ?? null
/** The refusal without a field: the band says it instead of the state name. */
const reason = (c: HTMLElement) =>
  c.querySelector('[data-status="security"] [data-save-error]')?.textContent
const draftState = (c: HTMLElement) => card(c).getAttribute("data-draft")
const versionOf = (o: Opened) => o.fake.row(TASK, K)!.version

const type = (c: HTMLElement, name: string, value: string) =>
  act(() => void fireEvent.change(input(c, name)!, { target: { value } }))
const click = (c: HTMLElement, k: MessageKey) =>
  act(() => void fireEvent.click(button(c, k)!))

/** The values of the `run` requests sent, by wire field. */
const runs = (o: Opened) =>
  o.wire.calls
    .filter((call) => call.request.type === "run")
    .map(
      (call) =>
        (
          call.request as {
            operation: {
              values: Record<string, unknown>
              expectedVersion: number
            }
          }
        ).operation
    )

/** A foreign change on the server and the re-read that brings it into the store. */
async function foreignChange(o: Opened, values: Record<string, unknown>) {
  await act(() => o.events.foreignChange(TASK, K, values))
  await flush()
}

/**
 * An adapter whose reads wait while `gate.held` is set, until `gate.open()`,
 * and fail while `gate.failing` is set.
 */
function gated() {
  const waiting: (() => void)[] = []
  const gate = {
    held: false,
    failing: false,
    open() {
      gate.held = false
      for (const go of waiting.splice(0)) go()
    },
  }
  const adapter = (fake: FakeSource): SourceAdapter => ({
    capabilities: fake.adapter.capabilities,
    async read(items) {
      if (gate.held) await new Promise<void>((go) => void waiting.push(go))
      if (gate.failing) throw new Error("read failed")
      return fake.adapter.read(items)
    },
  })
  return { gate, adapter }
}

/** An edit and a save through the host or through the bare hook. */
async function editAndSave(o: Opened, via: "host" | "probe", value: string) {
  if (via === "host") type(o.c, "title", value)
  else act(() => o.draft.current.setValue("title", value))
  return async () => {
    if (via === "host") click(o.c, "action.save")
    else act(() => o.draft.current.save())
    await flush()
  }
}

/** Brings the own mutation of the row to `conflict` or `failed`. */
async function reach(
  o: Opened,
  state: "conflict" | "failed",
  via: "host" | "probe"
) {
  const save = await editAndSave(o, via, "mine")
  if (state === "conflict") await foreignChange(o, { title: "theirs" })
  // Повторюваний код: ядро дає `retry`.
  else
    o.wire.replies.push(
      failedWrite({ code: "command.busy", fate: "not_applied" })
    )
  await save()
  expect(o.draft.current?.state ?? draftState(o.c)).toBe(state)
}

/** Fills the journal with writes of other keys that wait for an answer. */
function fillJournal(o: Opened) {
  seed(o.fake, 2, JOURNAL_MAX + 1)
  o.wire.hold = true
  for (let n = 2; n <= JOURNAL_MAX + 1; n++)
    writerOf(o.runtime).update(
      TASK,
      key(n),
      { title: "x" },
      { expectedVersion: o.fake.row(TASK, key(n))!.version }
    )
}

/** What takes the write away from the card (П4-D §5.2, §5.4, `docs/architecture/client-data.md` «Звірка сумісності й контракт сесії»). */
const BLOCKERS: [string, (o: Opened) => Promise<void>][] = [
  [
    "isStale (несумісний клієнт)",
    async (o) => {
      await act(() => o.events.kernelChanged(TASK))
      await flush()
    },
  ],
  [
    "editable = false (поле шапки застаріле)",
    async (o) => {
      // Картка сама дочитує застаріле поле: сервер тримає читання картки,
      // тож стан не минає. Чужа зміна приходить сигналом, а читання ключів
      // віддає шапку без лінивого `notes`.
      await act(() => o.events.fieldStale(TASK, K, { title: "newer" }))
    },
  ],
  [
    "row.stale (застарілий рядок)",
    async (o) => {
      await act(() => o.events.rowStale(TASK, K))
      await flush()
    },
  ],
]

const WRITES: MessageKey[] = ["action.save", "action.transfer", "action.retry"]
const enabledWrites = (c: HTMLElement) =>
  WRITES.filter((k) => button(c, k)?.disabled === false)

/** A card whose tabular section is over the limit. */
const tooLarge = (
  at:
    | { path: string; pathKind: "attribute" | "structural" }
    | { path?: undefined; pathKind?: undefined },
  values: Record<string, unknown> = {}
) =>
  opened({
    lines: [{ ref: key(11), qty: 1 }],
    before: async (_, fake) => void fake.edit(TASK, K, values),
    adapter: (fake) => ({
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
                    ...at,
                  },
                }
              : item
          ),
        }
      },
    }),
  })

describe("CardHost — показ", () => {
  // Маркери стану подання (спека «Споживач поза монорепо» §5.5)
  it("data-view-state і data-writes на області картки: ready й idle для прочитаного рядка", async () => {
    const o = await opened()
    expect(card(o.c).getAttribute("data-view-state")).toBe("ready")
    expect(card(o.c).getAttribute("data-writes")).toBe("idle")
    // Внутрішні області картки маркерів не мають
    expect(
      o.c.querySelector('[data-region="card-actions"][data-view-state]')
    ).toBeNull()
  })

  it("data-writes стає pending, поки запис у дорозі, і знову idle після відповіді", async () => {
    const o = await opened()
    type(o.c, "title", "mine")
    o.wire.hold = true
    click(o.c, "action.save")
    await flush()
    expect(draftState(o.c)).toBe("saving")
    expect(card(o.c).getAttribute("data-writes")).toBe("pending")
    act(() => o.wire.release())
    await flush()
    expect(card(o.c).getAttribute("data-writes")).toBe("idle")
    expect(card(o.c).getAttribute("data-view-state")).toBe("ready")
  })

  it("числовий номер у представленні — текст заголовка, а не ключ", async () => {
    const numbered = {
      ...task,
      presentation: { attribute: "number" },
      attributes: [
        ...task.attributes,
        {
          ...task.attributes[1]!,
          name: "number",
          column: "number",
          type: "Integer" as const,
        },
      ],
    }
    const o = await opened({
      objects: [numbered, ...OBJECTS.slice(1)],
      before: async (_, fake) => void fake.edit(TASK, K, { number: 42 }),
    })
    expect(o.c.querySelector(".simetra-card__name")?.textContent).toBe("42")
    // Представлення порожнє: ключ людині нічого не каже.
    cleanup()
    const unnamed = await opened({
      objects: [numbered, ...OBJECTS.slice(1)],
      before: async (_, fake) => void fake.edit(TASK, K, { number: null }),
    })
    expect(unnamed.c.querySelector(".simetra-card__name")?.textContent).toBe(
      en["card.unnamed"]
    )
    // Вбудована картка вкладки браузера не називає.
    expect(document.querySelector("title")).toBeNull()
  })

  it("шапка в порядку каталогу; редаговане лише з update: true; ТЧ у порядку номера рядка, без права зміни лише для читання", async () => {
    // `status` без права зміни: той самий перерахування, але показ.
    const locked = {
      ...task,
      attributes: task.attributes.map((a) =>
        a.name === "status" ? { ...a, update: false } : a
      ),
      tabularSections: task.tabularSections.map((s) => ({
        ...s,
        attributes: s.attributes.map((a) => ({ ...a, update: false })),
      })),
    }
    const o = await opened({
      objects: [locked, ...OBJECTS.slice(1)],
      lines: [
        { ref: key(12), lineNumber: 2, qty: 2 },
        { ref: key(11), lineNumber: 1, qty: 1 },
      ],
    })
    const c = o.c
    const names = [...c.querySelectorAll("[data-field-slot]")].map((s) =>
      s.getAttribute("data-field-slot")
    )
    // Колонка скоупу `org` — службова, тож її в шапці немає.
    expect(names).toEqual(["title", "status", "subject", "notes"])
    expect(input(c, "title")?.value).toBe("t1")
    expect(input(c, "notes")?.value).toBe("body 1")
    expect(slot(c, "status").querySelector("[role=combobox]")).toBeNull()
    expect(
      slot(c, "status").querySelector('[data-field="status"]')
    ).not.toBeNull()
    const lines = [
      ...c.querySelectorAll('[data-section="lines"] tbody tr'),
    ].map((tr) => tr.getAttribute("data-line-key"))
    expect(lines).toEqual([key(11), key(12)])
    expect(c.querySelector('[data-section="lines"] input')).toBeNull()
    // Прокрутна рамка ТЧ доступна з клавіатури й має назву.
    const box = c.querySelector('[data-section="lines"]')!.parentElement!
    expect(box.getAttribute("role")).toBe("region")
    expect(box.tabIndex).toBe(0)
    expect(
      document.getElementById(box.getAttribute("aria-labelledby")!)?.tagName
    ).toBe("H2")
    // Без змін «Зберегти» вимкнено.
    expect(button(c, "action.save")?.disabled).toBe(true)
    // Позитивний контроль: з `update: true` перерахування — `select`, а рядки
    // мають редактори в тому самому порядку.
    cleanup()
    const editable = await opened({
      lines: [
        { ref: key(12), lineNumber: 2, qty: 2 },
        { ref: key(11), lineNumber: 1, qty: 1 },
      ],
    })
    expect(
      [
        ...editable.c.querySelectorAll<HTMLInputElement>(
          '[data-section="lines"] input[data-field="qty"]'
        ),
      ].map((field) => field.value)
    ).toEqual(["1", "2"])
    expect(
      slot(editable.c, "status").querySelector("[role=combobox]")
    ).not.toBeNull()
  })

  // ТЧ за формою `Client.contacts` шаблону: копія колонки прав серед реквізитів.
  it("копії колонки прав немає ні в заголовках, ні в комірках ТЧ; решта — в порядку каталогу", async () => {
    const [lines] = task.tabularSections
    const [qty, comment] = lines!.attributes
    const owner = key(77)
    const contacts = {
      ...task,
      tabularSections: [
        {
          ...lines!,
          attributes: [
            qty!,
            catalogEntryAttribute({
              name: "owner_id",
              column: "owner_id",
              type: "Raw",
              maxLength: undefined,
              required: false,
              insert: false,
              update: false,
              copy: true,
              service: true,
            }),
            comment!,
          ],
        },
      ],
    }
    const { c } = await opened({
      objects: [contacts, ...OBJECTS.slice(1)],
      lines: [
        {
          ref: key(11),
          lineNumber: 1,
          qty: 7,
          owner_id: owner,
          comment: "call",
        },
      ],
    })
    const table = c.querySelector('[data-section="lines"]')!
    const texts = (selector: string) =>
      [...table.querySelectorAll(selector)].map((cell) => cell.textContent)
    expect(texts("thead .simetra-card__column-title").slice(0, 2)).toEqual([
      "qty",
      "comment",
    ])
    expect(
      [...table.querySelectorAll<HTMLInputElement>("tbody input")].map(
        (field) => field.value
      )
    ).toEqual(["7", "call"])
    expect(table.textContent).not.toContain(owner)
  })

  it("підтверджене чинне значення переліку — не правка: «Зберегти» вимкнено", async () => {
    const o = await opened()
    const trigger = slot(o.c, "status").querySelector("[role=combobox]")!
    const options = () => [...document.querySelectorAll("[role=option]")]
    const pick = async (same: boolean) => {
      await act(async () => void fireEvent.click(trigger, { detail: 0 }))
      const item = options().find(
        (i) => (i.textContent === trigger.textContent) === same
      )!
      await act(async () => void fireEvent.keyDown(item, { key: "Enter" }))
    }
    await pick(true)
    expect(button(o.c, "action.save")?.disabled).toBe(true)
    expect(o.blocks.at(-1)).toBe(false)
    // Контроль: інший пункт — правка.
    await pick(false)
    expect(button(o.c, "action.save")?.disabled).toBe(false)
  })

  it("натиск підпису не відкриває списку переліку", async () => {
    const o = await opened()
    const field = slot(o.c, "status")
    await act(async () => void fireEvent.click(field.querySelector("label")!))
    const trigger = field.querySelector("[role=combobox]")!
    expect(trigger.getAttribute("aria-expanded")).toBe("false")
    // Контроль: натиск самої кнопки відкриває.
    await act(async () => void fireEvent.click(trigger, { detail: 0 }))
    expect(trigger.getAttribute("aria-expanded")).toBe("true")
  })

  // Без ТЧ: читання картки тут тримає сервер, і зайвих читань не треба.
  const withoutSections = [
    { ...task, tabularSections: [] },
    ...OBJECTS.slice(1),
  ]

  /** The card over a row of an open list; the read of the card waits for `read()`. */
  async function openedFromList() {
    const o = await opened({
      objects: withoutSections,
      before: async (runtime, fake) => {
        // Окремий відкритий список того самого рантайму.
        const List = () => {
          useRows({ object: TASK })
          return null
        }
        render(
          createElement(
            DataRuntimeProvider,
            { holder: createRuntimeHolder(runtime) },
            createElement(List)
          )
        )
        await flush()
        fake.hold = isCard
      },
    })
    const read = async () => {
      o.fake.hold = undefined
      o.fake.take(isCard).answer()
      await flush()
    }
    return { ...o, read }
  }

  it("#1157: картка з рядка списку — ліниве поле не редаговане, доки не прочитано", async () => {
    const o = await openedFromList()
    expect(input(o.c, "title")?.value).toBe("t1")
    expect(slot(o.c, "notes")).not.toBeNull()
    expect(input(o.c, "notes")).toBeNull()
    // На місці значення — скелетон у слоті того самого розміру, що й редактор.
    const place = () =>
      slot(o.c, "notes").querySelector(".simetra-card__value")!
    const sized = "simetra-card__value simetra-card__value--long"
    expect(place().className).toBe(sized)
    expect(place().querySelector(".simetra-skeleton")).not.toBeNull()
    expect(slot(o.c, "notes").querySelector("[data-field]")).toBeNull()
    expect(o.c.querySelectorAll(".simetra-skeleton")).toHaveLength(1)
    await o.read()
    expect(place().className).toBe(sized)
    expect(o.c.querySelector(".simetra-skeleton")).toBeNull()
    expect(input(o.c, "notes")?.value).toBe("body 1")
    type(o.c, "notes", "mine")
    click(o.c, "action.save")
    await flush()
    expect(o.fake.row(TASK, K)!.values).toMatchObject({ notes: "mine" })
  })

  it("поле, яке чернетка вже тримає, лишається редагованим, коли застаріло; недочитана ТЧ решти не закриває", async () => {
    const o = await opened()
    type(o.c, "notes", "mine")
    await act(() => o.events.fieldStale(TASK, K, { title: "newer" }))
    expect(input(o.c, "notes")?.value).toBe("mine")
    expect(input(o.c, "title")?.value).toBe("newer")
    type(o.c, "notes", "mine too")
    expect(input(o.c, "notes")?.value).toBe("mine too")
  })

  it("прочитане `null` лінивого поля — значення: редактор, а не скелетон", async () => {
    const o = await openedFromList()
    o.fake.edit(TASK, K, { notes: null })
    expect(input(o.c, "notes")).toBeNull()
    await o.read()
    expect(input(o.c, "notes")?.value).toBe("")
    expect(o.c.querySelector(".simetra-skeleton")).toBeNull()
  })

  it("застаріле поле закрите, свіже поле того самого рядка редаговане; «Зберегти» чекає дочитування", async () => {
    const o = await opened({ objects: withoutSections })
    await act(() => o.events.fieldStale(TASK, K, { title: "newer" }))
    expect(input(o.c, "notes")).toBeNull()
    expect(input(o.c, "title")?.value).toBe("newer")
    type(o.c, "title", "mine")
    expect(input(o.c, "title")?.value).toBe("mine")
    expect(button(o.c, "action.save")?.disabled).toBe(true)
  })

  it("шапка новіша за ТЧ: для показу лише застаріле поле, свіже редаговане", async () => {
    const o = await opened()
    expect(input(o.c, "title")).not.toBeNull()
    // Новіша шапка без лінивого `notes` приходить чужою зміною: поле `notes`
    // стає застарілим, а дочитування картки сервер тримає.
    await act(() => o.events.fieldStale(TASK, K, { title: "newer" }))
    expect(input(o.c, "title")?.value).toBe("newer")
    expect(input(o.c, "notes")).toBeNull()
    expect(
      slot(o.c, "notes").querySelector('[data-hint="stale"]')
    ).not.toBeNull()
  })

  // Рядок 18 §5.14 ядра синхронізації: збій першого завантаження не лишає
  // картку без виходу — є дія повтору, як у списку.
  it("збій першого завантаження — дія повтору, натиснута читає ще раз", async () => {
    let broken = true
    let reads = 0
    const o = await opened({
      adapter: (fake) => ({
        capabilities: fake.adapter.capabilities,
        async read(items) {
          reads++
          const answer = await fake.adapter.read(items)
          return broken
            ? {
                ...answer,
                items: answer.items.map(() => ({
                  ok: false as const,
                  error: { code: "command.unavailable" as const },
                })),
              }
            : answer
        },
      }),
    })
    expect(o.c.querySelector("[data-error]")?.getAttribute("data-error")).toBe(
      "command.unavailable"
    )
    expect(button(o.c, "action.retry")).toBeDefined()
    const before = reads
    broken = false
    click(o.c, "action.retry")
    await flush()
    expect(reads).toBeGreaterThan(before)
    expect(o.c.querySelector("[data-error]")).toBeNull()
    expect(button(o.c, "action.retry")).toBeUndefined()
  })

  // Вид шляху задає продюсер: ТЧ називає лише шлях `attribute`;
  // однойменний структурний шлях і чужа ТЧ таблицю не замінюють.
  it.each([
    ["шлях цієї ТЧ", { path: "lines", pathKind: "attribute" }],
    ["без шляху", {}],
  ] as const)(
    "tabular-too-large, %s — причина замість рядків",
    async (_, at) => {
      const o = await tooLarge(at)
      const section = o.c.querySelector('[data-section="lines"]')!
      expect(section.getAttribute("data-section-state")).toBe(
        "tabular-too-large"
      )
      expect(section.textContent).toBe(
        text("outcome.tabularTooLarge") + text("action.copyCode")
      )
      expect(section.querySelector("tr")).toBeNull()
      // Причину каже лише таблиця: у стані картки її немає вдруге.
      expect(o.c.querySelector("[data-error]")).toBeNull()
      expect(status(o.c)).toBe("")
    }
  )

  it.each([
    ["структурний шлях з ім'ям ТЧ", "lines", "structural"],
    ["шлях іншої ТЧ", "other", "attribute"],
  ] as const)(
    "tabular-too-large — %s таблицю не замінює",
    async (_, path, pathKind) => {
      const o = await tooLarge({ path, pathKind })
      const section = o.c.querySelector('[data-section="lines"]')
      expect(section?.getAttribute("data-section-state")).not.toBe(
        "tabular-too-large"
      )
    }
  )
})

describe("картка — запис", () => {
  it("«Зберегти» шле лише змінені атрибути з expectedVersion = база; правка блокує навігацію", async () => {
    const o = await opened()
    const v = versionOf(o)
    expect(o.blocks.at(-1)).toBe(false)
    type(o.c, "title", "mine")
    expect(o.blocks.at(-1)).toBe(true)
    expect(button(o.c, "action.save")?.disabled).toBe(false)
    click(o.c, "action.save")
    await flush()
    expect(runs(o)).toHaveLength(1)
    expect(Object.keys(runs(o)[0]!.values)).toEqual(["title"])
    expect(runs(o)[0]!.expectedVersion).toBe(v)
    expect(o.fake.row(TASK, K)!.values).toMatchObject({ title: "mine" })
    expect(draftState(o.c)).toBe("idle")
    expect(o.blocks.at(-1)).toBe(false)
  })

  it("відповідь на ревізію A не перезаписує правок ревізії B; база — версія результату", async () => {
    const o = await opened()
    type(o.c, "title", "A")
    type(o.c, "notes", "A notes")
    o.wire.hold = true
    click(o.c, "action.save")
    await flush()
    // Під час збереження поле показує чернетку, «Зберегти» вимкнено.
    expect(draftState(o.c)).toBe("saving")
    expect(status(o.c)).toBe(text("state.pending"))
    expect(button(o.c, "action.save")?.disabled).toBe(true)
    type(o.c, "title", "B")
    expect(input(o.c, "title")?.value).toBe("B")
    act(() => o.wire.release())
    await flush()
    expect(o.fake.row(TASK, K)!.values).toMatchObject({
      title: "A",
      notes: "A notes",
    })
    const resultVersion = versionOf(o)
    // Поле без правки після A — підтверджене; правка B лишилась.
    expect(input(o.c, "title")?.value).toBe("B")
    expect(input(o.c, "notes")?.value).toBe("A notes")
    // Власний запис підняв версію рядка, але не випередив чернетки.
    expect(o.frames.some((f) => f.includes("store-ahead"))).toBe(false)
    expect(o.blocks.at(-1)).toBe(true)
    click(o.c, "action.save")
    await flush()
    const second = runs(o)[1]!
    expect(Object.keys(second.values)).toEqual(["title"])
    expect(second.expectedVersion).toBe(resultVersion)
    expect(o.fake.row(TASK, K)!.values).toMatchObject({ title: "B" })
    expect(o.blocks.at(-1)).toBe(false)
  })

  /**
   * Saves `first`, edits `title` while the save is in flight and lets the
   * answer land; `meanwhile` runs after the server commit and before the
   * re-read that confirms it.
   */
  async function editedWhileSaving(
    first: "notes" | "status",
    meanwhile: (o: Opened) => void = () => {}
  ) {
    const { gate, adapter } = gated()
    const o = await opened({ adapter, probe: true })
    act(() => void o.draft.current.setValue(first, "Closed"))
    o.wire.hold = true
    act(() => o.draft.current.save())
    await flush()
    act(() => void o.draft.current.setValue("title", "mine"))
    gate.held = true
    act(() => o.wire.release())
    await flush()
    const own = versionOf(o)
    expect(o.fake.row(TASK, K)!.values).toMatchObject({ [first]: "Closed" })
    meanwhile(o)
    act(() => gate.open())
    await flush()
    expect(o.draft.current.edited).toEqual(new Set(["title"]))
    return { o, own }
  }
  const saveAgain = async (o: Opened) => {
    act(() => o.draft.current.save())
    await flush()
  }

  const expectConflict = async (o: Opened, own: number) => {
    expect(o.read.current.version).toBeGreaterThan(own)
    expect(o.draft.current).toMatchObject({
      base: { version: own, versionEpoch: EPOCH },
      storeAhead: true,
    })
    await saveAgain(o)
    expect(runs(o)[1]!.expectedVersion).toBe(own)
    expect(o.draft.current.state).toBe("conflict")
    expect(o.fake.row(TASK, K)!.values).toMatchObject({ title: "theirs" })
  }

  // Ліниве поле рядок відповіді не несе, тож запис осідає перечитуванням.
  it("#1150: чужа зміна між власним записом лінивого поля і його перечитуванням — conflict, чуже ціле", async () => {
    const { o, own } = await editedWhileSaving("notes", (o) =>
      o.fake.edit(TASK, K, { title: "theirs" })
    )
    await expectConflict(o, own)
  })

  it("контроль #1150: звичайне поле осідає рядком відповіді; чужа зміна після того — conflict", async () => {
    const { o, own } = await editedWhileSaving("status")
    await foreignChange(o, { title: "theirs" })
    await expectConflict(o, own)
  })

  it("введене, якого форма не прийняла, не зникає мовчки: картка каже про це до наступного прийнятого", async () => {
    let reader: CardReader | undefined
    const o = await opened({
      before: async (runtime) => {
        reader = cardReader(runtime, { object: TASK, id: K })
      },
    })
    const lost = () =>
      o.c.querySelector('[data-status="status"] [data-hint="input-lost"]')
        ?.textContent ?? null
    type(o.c, "title", "mine")
    expect(lost()).toBeNull()
    // Ядро вже знає про новішу версію рядка, а нового кадру ще немає: людина
    // пише в старий.
    const release = reader!.subscribe(() => {
      if (reader!.getSnapshot().writable !== "stale-row") return
      release()
      fireEvent.change(input(o.c, "notes")!, { target: { value: "typed" } })
    })
    await act(() => o.events.rowStale(TASK, K))
    expect(lost()).toBe(text("state.inputLost"))
    expect(input(o.c, "title")?.value).toBe("mine")
    // Поле, яке чернетка вже тримає, приймає правку й тепер.
    type(o.c, "title", "mine too")
    expect(lost()).toBeNull()
  })

  /** Кожен запис ніс лише шапку, а рядок ТЧ на сервері лишився. */
  const expectHeaderOnly = (o: Opened, titles: string[]) => {
    expect(runs(o).map(({ values }) => values)).toEqual(
      titles.map((title) => ({ title }))
    )
    for (const run of runs(o)) expect(run).not.toHaveProperty("tabularSections")
    expect(o.fake.row(TASK, K)!.values).toMatchObject({ title: titles.at(-1) })
    expect(o.fake.linesOf(TASK, K, "lines")).toMatchObject([{ qty: 1 }])
  }

  it("після збереження ТЧ ще перечитується: фокус лишається в полі, а шапку можна зберегти ще раз", async () => {
    const o = await opened({
      // Без лінивого поля: доки воно дочитується, «Зберегти» чекає саме його.
      objects: [
        {
          ...task,
          attributes: task.attributes.filter((a) => a.load !== "lazy"),
        },
        ...OBJECTS.slice(1),
      ],
      lines: [{ ref: key(11), qty: 1 }],
    })
    const title = input(o.c, "title")!
    title.focus()
    type(o.c, "title", "first")
    o.fake.hold = isSection
    click(o.c, "action.save")
    await flush()
    // Стан досягнуто: шапка вже нова, а рядки ще ні.
    expect(o.fake.row(TASK, K)!.values).toMatchObject({ title: "first" })
    expect(o.fake.pending.length).toBeGreaterThan(0)
    expect(draftState(o.c)).toBe("idle")
    expect(document.activeElement).toBe(title)
    type(o.c, "title", "second")
    expect(input(o.c, "title")).toBe(title)
    expect(title.value).toBe("second")
    // І зберегти можна, рядків не чекаючи: на дріт вони не йдуть.
    click(o.c, "action.save")
    await flush()
    expect(o.fake.pending.length).toBeGreaterThan(0)
    expectHeaderOnly(o, ["first", "second"])
  })

  it("ТЧ понад межу рядків: шапку правлять і зберігають, рядки на сервері цілі", async () => {
    const o = await tooLarge({})
    type(o.c, "title", "mine")
    click(o.c, "action.save")
    await flush()
    expectHeaderOnly(o, ["mine"])
    expect(draftState(o.c)).toBe("idle")
  })

  it("друге «Зберегти» тієї самої події не шле запису вдруге", async () => {
    const o = await opened({ probe: true })
    act(() => void o.draft.current.setValue("title", "mine"))
    act(() => {
      o.draft.current.save()
      o.draft.current.save()
    })
    await flush()
    expect(runs(o)).toHaveLength(1)
    expect(o.draft.current.state).toBe("idle")
  })

  it("незакомічений кадр іншого рядка не дає правці своєї версії базою", async () => {
    const other = key(2)
    const o = await opened({
      probe: true,
      suspendOn: other,
      before: async (runtime, fake) => {
        seed(fake, 2, 2)
        fake.edit(TASK, other, { title: "edited" })
        // Незакомічений кадр не підписується, тож рядок має вже бути в сховищі.
        await runtime.preload({ kind: "card", object: TASK, key: other })
      },
    })
    const shown = versionOf(o)
    // Дії людини — з показаного кадру: проба бачить і незакомічений.
    const committed = o.draft.current
    await o.navigate(other)
    expect(o.read.current.version).toBe(o.fake.row(TASK, other)!.version)
    expect(o.read.current.version).not.toBe(shown)
    expect(o.draft.current).not.toBe(committed)
    act(() => void committed.setValue("title", "mine"))
    act(() => committed.save())
    await flush()
    expect(runs(o)[0]!.expectedVersion).toBe(shown)
  })

  it("#1150: без чужої зміни друге збереження після лінивого поля проходить", async () => {
    const { o, own } = await editedWhileSaving("notes")
    expect(o.draft.current).toMatchObject({
      base: { version: own, versionEpoch: EPOCH },
      storeAhead: false,
    })
    await saveAgain(o)
    expect(runs(o)[1]!.expectedVersion).toBe(own)
    expect(o.draft.current.state).toBe("idle")
    expect(o.fake.row(TASK, K)!.values).toMatchObject({ title: "mine" })
  })

  describe("версія власного запису з іншої епохи — версії немає", () => {
    /** A card whose next save is answered in another row version epoch. */
    async function versionless() {
      const o = await opened({ probe: true })
      const base = versionOf(o)
      const run = o.fake.server.run.bind(o.fake.server)
      vi.spyOn(o.fake.server, "run").mockImplementationOnce(async (request) => {
        const value = (await run(request)) as object
        return { ...value, epoch: "f".repeat(64) }
      })
      act(() => void o.draft.current.setValue("title", "mine"))
      o.wire.hold = true
      act(() => o.draft.current.save())
      await flush()
      const answered = async () => {
        act(() => o.wire.release())
        await flush()
        expect(versionOf(o)).toBeGreaterThan(base)
        expect(o.read.current.version).toBe(versionOf(o))
      }
      return { o, base, answered }
    }

    it("правки лишились — база не рухається, наступне збереження дає conflict", async () => {
      const { o, base, answered } = await versionless()
      act(() => void o.draft.current.setValue("title", "later"))
      await answered()
      expect(o.draft.current).toMatchObject({
        base: { version: base, versionEpoch: EPOCH },
        storeAhead: true,
      })
      await saveAgain(o)
      expect(runs(o)[1]!.expectedVersion).toBe(base)
      expect(o.draft.current.state).toBe("conflict")
      expect(o.fake.row(TASK, K)!.values).toMatchObject({ title: "mine" })
    })

    it("правок не лишилось — нова правка бере базу з показаного рядка", async () => {
      const { o, answered } = await versionless()
      await answered()
      expect(o.draft.current.base).toBeUndefined()
      act(() => void o.draft.current.setValue("title", "later"))
      expect(o.draft.current.base).toEqual({
        version: versionOf(o),
        versionEpoch: EPOCH,
      })
      await saveAgain(o)
      expect(o.draft.current.state).toBe("idle")
      expect(o.fake.row(TASK, K)!.values).toMatchObject({ title: "later" })
    })
  })

  it("#227: чернетка на v5, сховище отримало v6 перечитуванням — збереження дає conflict, не тихий перезапис", async () => {
    const o = await opened()
    const v5 = versionOf(o)
    type(o.c, "title", "mine")
    await foreignChange(o, { title: "theirs" })
    const v6 = versionOf(o)
    expect(v6).toBeGreaterThan(v5)
    // Сховище вже показує v6, а поле — чернетку.
    expect(input(o.c, "title")?.value).toBe("mine")
    expect(storeAhead(o.c)).toBe(text("state.storeAhead"))
    const warned = o.frames.length
    click(o.c, "action.save")
    await flush()
    expect(runs(o)[0]!.expectedVersion).toBe(v5)
    // Далі говорить сам `conflict`, а після «Перенести мої зміни» — нова база.
    const quiet = () =>
      expect(
        o.frames.slice(warned).every((f) => !f.includes("store-ahead"))
      ).toBe(true)
    quiet()
    expect(draftState(o.c)).toBe("conflict")
    expect(o.fake.row(TASK, K)).toMatchObject({
      version: v6,
      values: { title: "theirs" },
    })
    // `conflict`: правки лишились, серверний рядок — поруч, дві дії.
    expect(input(o.c, "title")?.value).toBe("mine")
    expect(
      slot(o.c, "title").querySelector('[data-server="title"]')?.textContent
    ).toBe("theirs")
    expect(status(o.c)).toBe("")
    expect(reason(o.c)).toBe(text("outcome.conflict"))
    expect(button(o.c, "action.takeServer")).toBeDefined()
    // «Перенести мої зміни» — нова база з поточного серверного рядка.
    const sent = runs(o).length
    click(o.c, "action.transfer")
    await flush()
    expect(runs(o)).toHaveLength(sent)
    click(o.c, "action.save")
    await flush()
    expect(runs(o)[1]!.expectedVersion).toBe(v6)
    expect(o.fake.row(TASK, K)!.values).toMatchObject({ title: "mine" })
    expect(draftState(o.c)).toBe("idle")
    quiet()
  })

  it("«Взяти серверне» в conflict — один кадр назад до серверного рядка", async () => {
    const o = await opened()
    type(o.c, "title", "mine")
    await foreignChange(o, { title: "theirs" })
    click(o.c, "action.save")
    await flush()
    expect(draftState(o.c)).toBe("conflict")
    click(o.c, "action.takeServer")
    const before = o.frames.length
    confirmDiscard()
    expect(o.frames.length).toBe(before + 1)
    expect(input(o.c, "title")?.value).toBe("theirs")
    expect(draftState(o.c)).toBe("idle")
    // Знято саму мутацію в журналі, а не лише чернетку.
    expect(card(o.c).getAttribute("data-state")).toBe("synced")
    expect(o.blocks.at(-1)).toBe(false)
  })

  it("ЗП-1: failed лишає правки; command.invalid з path — біля поля; без «Повторити»; «Скасувати» — один кадр", async () => {
    const o = await opened()
    type(o.c, "title", "bad")
    type(o.c, "notes", "kept")
    o.wire.replies.push(
      failedWrite({
        code: "command.invalid",
        path: "title",
        pathKind: "attribute",
        fate: "not_applied",
      })
    )
    click(o.c, "action.save")
    await flush()
    expect(draftState(o.c)).toBe("failed")
    expect(status(o.c)).toBe(text("state.failed"))
    expect(input(o.c, "title")?.value).toBe("bad")
    expect(input(o.c, "notes")?.value).toBe("kept")
    expect(o.blocks.at(-1)).toBe(true)
    expect(
      slot(o.c, "title")
        .querySelector("[data-field-error]")
        ?.getAttribute("data-field-error")
    ).toBe("command.invalid")
    expect(slot(o.c, "notes").querySelector("[data-field-error]")).toBeNull()
    // Неповторюваний код: ядро не дає `retry`, тож кнопки немає зовсім.
    expect(button(o.c, "action.retry")).toBeUndefined()
    expect(button(o.c, "action.cancel")).toBeDefined()
    click(o.c, "action.cancel")
    const before = o.frames.length
    confirmDiscard()
    expect(o.frames.length).toBe(before + 1)
    expect(input(o.c, "title")?.value).toBe("t1")
    expect(input(o.c, "notes")?.value).toBe("body 1")
    expect(draftState(o.c)).toBe("idle")
    expect(card(o.c).getAttribute("data-state")).toBe("synced")
    expect(o.c.querySelector("[data-field-error]")).toBeNull()
    expect(o.blocks.at(-1)).toBe(false)
  })

  // Текст — значення: він стоїть на місці відмови й зникає разом із рядком.
  it.each([
    ["біля поля", ["title"], (text: string) => text],
    ["над формою", [undefined], (text: string) => text],
    [
      "у переліку смуги",
      ["title", undefined, undefined],
      (text: string) => `${text}${text}`,
    ],
  ] as const)(
    "причина словами застосунку — %s; з утратою доступу її немає в жодному кадрі",
    async (name, paths, words) => {
      const TEXT = "Client Daisy is closed"
      const o = await opened()
      type(o.c, "title", "bad")
      o.wire.replies.push(
        failedWrite({
          code: "command.rejected",
          reason: "client-closed",
          fate: "not_applied",
          problems: paths.map((path) => ({
            code: "client-closed",
            message: { en: TEXT },
            ...(path === undefined ? {} : { path }),
          })),
        })
      )
      click(o.c, "action.save")
      await flush()
      const said = {
        "біля поля": slot(o.c, "title").querySelector("[data-field-error]"),
        "над формою": o.c.querySelector("[data-save-error]"),
        "у переліку смуги": o.c.querySelector(".simetra-card__reasons"),
      }[name]
      expect(said?.textContent).toBe(words(TEXT))
      const before = o.frames.length
      await act(async () => void (await o.events.accessLost()))
      expect(o.c.textContent).not.toContain(TEXT)
      const later = o.frames.slice(before)
      expect(later.length).toBeGreaterThan(0)
      expect(later.every((frame) => !frame.includes(TEXT))).toBe(true)
    }
  )

  // «Заповніть це поле» каже щось лише поруч із назвою місця.
  it.each<[string, (string | undefined)[], [string, string][]]>([
    ["поле", ["title"], [["[data-field-error]", en["outcome.fillIn"]]]],
    [
      "фаза без місця",
      [undefined],
      [["[data-save-error]", en["outcome.rejected"]]],
    ],
    [
      "ТЧ цілком",
      ["lines"],
      [["[data-section-error]", en["outcome.rejected"]]],
    ],
    [
      "клітинка",
      ["lines.0.qty"],
      [["[data-field-error]", en["outcome.fillIn"]]],
    ],
    [
      "рядок, якого форма не має: колонку названо",
      ["lines.7.qty"],
      [["[data-section-error]", `qty: ${en["outcome.fillIn"]}`]],
    ],
    [
      "поле й невідоме місце",
      ["title", undefined],
      [
        ["[data-refusal-reason]", en["outcome.rejected"]],
        ["[data-field-error]", en["outcome.fillIn"]],
      ],
    ],
  ])("чого бракує, без слів застосунку: %s", async (_, paths, expected) => {
    const o = await opened({ lines: [{ ref: key(11), lineNumber: 1, qty: 1 }] })
    type(o.c, "title", "bad")
    o.wire.replies.push(
      failedWrite({
        code: "command.rejected",
        reason: "fill.required",
        fate: "not_applied",
        problems: paths.map((path) => ({
          code: "fill.required",
          ...(path === undefined ? {} : { path }),
        })),
      })
    )
    click(o.c, "action.save")
    await flush()
    const said = [
      ...o.c.querySelectorAll(
        "[data-field-error], [data-save-error], [data-section-error], [data-refusal-reason]"
      ),
    ].filter((one) => one.querySelector("[data-reasons]") === null)
    expect(said.map(({ textContent }) => textContent)).toEqual(
      expected.map(([, words]) => words)
    )
    expected.forEach(([at], i) => expect(said[i]!.matches(at)).toBe(true))
  })

  // Структурний шлях може збігатися з іменем поля (`action`, `values`, …):
  // біля поля його показувати не можна (#349).
  it("failed зі структурним path не підсвічує однойменне поле", async () => {
    const o = await opened()
    type(o.c, "title", "bad")
    o.wire.replies.push(
      failedWrite({
        code: "command.invalid",
        path: "title",
        pathKind: "structural",
        fate: "not_applied",
      })
    )
    click(o.c, "action.save")
    await flush()
    expect(draftState(o.c)).toBe("failed")
    expect(o.c.querySelector("[data-field-error]")).toBeNull()
  })

  it("відмова кодека T0 — біля поля, «Зберегти» вимкнено до виправлення", async () => {
    const o = await opened()
    type(o.c, "title", "x".repeat(101))
    expect(
      slot(o.c, "title")
        .querySelector("[data-field-error]")
        ?.getAttribute("data-field-error")
    ).toBe("command.invalid")
    expect(button(o.c, "action.save")?.disabled).toBe(true)
    type(o.c, "title", "ok")
    expect(slot(o.c, "title").querySelector("[data-field-error]")).toBeNull()
    expect(button(o.c, "action.save")?.disabled).toBe(false)
  })

  // ЗП-2: «Повторити» не слало б пізнішої правки, тож з правками його немає.
  // Два коди перечитують ключ: «Зберегти» тоді чекає в черзі, а не губиться.
  it.each([
    ["command.busy", 0],
    ["command.internal", 1],
    ["command.unavailable", 1],
  ] as const)(
    "ЗП-2: %s — «Повторити» немає; «Зберегти» до кінця перечитування записує поточні значення",
    async (code, reads) => {
      const o = await opened()
      type(o.c, "title", "again")
      o.fake.hold = () => true
      o.wire.replies.push(failedWrite({ code, fate: "not_applied" }))
      click(o.c, "action.save")
      await flush()
      expect(draftState(o.c)).toBe("failed")
      expect(o.fake.pending).toHaveLength(reads)
      expect(button(o.c, "action.retry")).toBeUndefined()
      type(o.c, "title", "second")
      click(o.c, "action.save")
      await flush()
      o.fake.hold = undefined
      while (o.fake.pending.length > 0) {
        o.fake.take(() => true).answer()
        await flush()
      }
      expect(runs(o)).toHaveLength(2)
      expect(o.fake.row(TASK, K)!.values).toMatchObject({ title: "second" })
      expect(draftState(o.c)).toBe("idle")
      expect(card(o.c).getAttribute("data-state")).toBe("synced")
      expect(o.blocks.at(-1)).toBe(false)
    }
  )

  it("ЗП-1: failed з неповторюваним кодом — retry() хука нічого не шле", async () => {
    const o = await opened({ probe: true })
    const save = await editAndSave(o, "probe", "denied")
    o.wire.replies.push(
      failedWrite({ code: "command.forbidden", fate: "not_applied" })
    )
    await save()
    expect(o.draft.current.state).toBe("failed")
    expect(o.draft.current.retry).toBeUndefined()
    const sent = runs(o).length
    act(() => o.draft.current.retry?.())
    await flush()
    expect(runs(o)).toHaveLength(sent)
    expect(o.draft.current.state).toBe("failed")
  })

  it("unknown — «Скасувати показ» (dismiss); чернетка лишається", async () => {
    const o = await opened()
    type(o.c, "title", "maybe")
    o.wire.replies.push(new Error("network"))
    click(o.c, "action.save")
    await flush()
    expect(draftState(o.c)).toBe("unknown")
    // Наслідок каже смуга відмови: назва стану поруч суперечила б їй.
    expect(status(o.c)).toBe("")
    // Запис міг відбутися: тексту «спробуйте ще раз» тут немає.
    expect(o.c.querySelector("[data-save-error]")?.textContent).toBe(
      text("outcome.fateUnknown")
    )
    expect(button(o.c, "action.copyCode")).toBeDefined()
    click(o.c, "action.dismiss")
    expect(draftState(o.c)).toBe("idle")
    expect(input(o.c, "title")?.value).toBe("maybe")
    expect(o.blocks.at(-1)).toBe(true)
  })
})

describe("картка — одна охорона запису: «Зберегти», перенесення, повтор", () => {
  describe.each(["conflict", "failed"] as const)("%s", (state) => {
    it.each(BLOCKERS)(
      "%s — жодна дія запису не ввімкнена",
      async (name, block) => {
        const o = await opened()
        await reach(o, state, "host")
        await block(o)
        // Несумісний клієнт ховає рядок (`docs/architecture/client-data.md`
        // «Звірка сумісності й контракт сесії»): чернетка переходить у `hidden`.
        expect(draftState(o.c)).toBe(
          name.startsWith("isStale") ? "hidden" : state
        )
        // Перенесення нічого не пише й судить лише змінене поле, а застаріле
        // тут інше: «Зберегти» й після нього чекатиме дочитування.
        expect(enabledWrites(o.c)).toEqual(
          state === "conflict" && name.includes("поле шапки застаріле")
            ? ["action.transfer"]
            : []
        )
      }
    )

    it.each(BLOCKERS)(
      "%s — «Зберегти», перенесення й повтор форми нічого не шлють",
      async (_, block) => {
        const o = await opened({ probe: true })
        await reach(o, state, "probe")
        await block(o)
        expect(o.draft.current.canSave).toBe(false)
        const sent = runs(o).length
        act(() => {
          o.draft.current.save()
          o.draft.current.transferAndSave()
          o.draft.current.retry?.()
        })
        await flush()
        expect(runs(o)).toHaveLength(sent)
      }
    )

    // Позитивний контроль: без перешкоди та сама дія хука шле запис.
    it("без перешкоди — дія хука шле запис", async () => {
      const o = await opened({ probe: true })
      await reach(o, state, "probe")
      const sent = runs(o).length
      act(() =>
        state === "conflict"
          ? o.draft.current.transferAndSave()
          : o.draft.current.save()
      )
      await flush()
      expect(runs(o)).toHaveLength(sent + 1)
    })
  })

  // Введене з відмовою кодека не можна послати ні поточним, ні старим: людина
  // виправляє його або скасовує.
  it("ЗП-2: після відмови введене з відмовою кодека не шле ніщо; «Скасувати» є", async () => {
    const o = await opened()
    await reach(o, "failed", "host")
    type(o.c, "title", "x".repeat(101))
    expect(
      slot(o.c, "title").querySelector("[data-field-error]")
    ).not.toBeNull()
    expect(enabledWrites(o.c)).toEqual([])
    expect(button(o.c, "action.cancel")?.disabled).toBe(false)
  })

  it("conflict до перечитування — без серверного значення й «Перенести мої зміни»; після — обидва з новою версією", async () => {
    const { gate, adapter } = gated()
    const o = await opened({ adapter })
    type(o.c, "title", "mine")
    // Чужа зміна на сервері, якої сховище ще не бачило.
    o.fake.edit(TASK, K, { title: "theirs" })
    const v6 = versionOf(o)
    gate.held = true
    click(o.c, "action.save")
    await flush()
    expect(draftState(o.c)).toBe("conflict")
    expect(o.c.querySelector("[data-server]")).toBeNull()
    expect(button(o.c, "action.transfer")?.disabled).not.toBe(false)
    // «Взяти серверне» — те саме «Скасувати»: перечитування не чекає.
    expect(button(o.c, "action.takeServer")?.disabled).toBe(false)
    expect(status(o.c)).toBe(text("state.refreshing"))
    act(() => gate.open())
    await flush()
    expect(
      slot(o.c, "title").querySelector('[data-server="title"]')?.textContent
    ).toBe("theirs")
    expect(status(o.c)).toBe("")
    expect(reason(o.c)).toBe(text("outcome.conflict"))
    expect(button(o.c, "action.transfer")?.disabled).toBe(false)
    expect(button(o.c, "action.takeServer")?.disabled).toBe(false)
    const sent = runs(o).length
    click(o.c, "action.transfer")
    await flush()
    expect(runs(o)).toHaveLength(sent)
    click(o.c, "action.save")
    await flush()
    expect(runs(o)[1]!.expectedVersion).toBe(v6)
    expect(draftState(o.c)).toBe("idle")
  })
})

describe("картка — перечитування і відмова стану запису", () => {
  it("перечитування після conflict упало, і власне читання картки теж — «Повторити»; після нього серверне й «Перенести мої зміни» з новою версією", async () => {
    const { gate, adapter } = gated()
    const o = await opened({ adapter })
    type(o.c, "title", "mine")
    o.fake.edit(TASK, K, { title: "theirs" })
    const v6 = versionOf(o)
    gate.failing = true
    click(o.c, "action.save")
    await flush()
    expect(draftState(o.c)).toBe("conflict")
    expect(o.c.querySelector("[data-server]")).toBeNull()
    // Збій перечитування ключа лишає вимогу, і картка вже читала себе сама. Її
    // помилка дає «Повторити»; «оновити» робила б те саме.
    expect(button(o.c, "action.refreshCard")).toBeUndefined()
    expect(button(o.c, "action.retry")?.disabled).toBe(false)
    gate.failing = false
    click(o.c, "action.retry")
    await flush()
    expect(
      slot(o.c, "title").querySelector('[data-server="title"]')?.textContent
    ).toBe("theirs")
    expect(button(o.c, "action.refreshCard")).toBeUndefined()
    expect(input(o.c, "title")?.value).toBe("mine")
    const sent = runs(o).length
    click(o.c, "action.transfer")
    await flush()
    expect(runs(o)).toHaveLength(sent)
    click(o.c, "action.save")
    await flush()
    expect(runs(o).at(-1)!.expectedVersion).toBe(v6)
    expect(draftState(o.c)).toBe("idle")
  })

  it("читання чужої зміни упало — картка перечитує себе сама: «Зберегти» діє, «оновити» немає", async () => {
    const { gate, adapter } = gated()
    // Пауза після збою — десята частка інтервалу.
    const o = await opened({
      adapter,
      limits: { revalidateIntervalMs: 2_000 },
    })
    type(o.c, "title", "mine")
    gate.failing = true
    await foreignChange(o, { title: "theirs" })
    expect(o.c.querySelector("[data-error]")).not.toBeNull()
    expect(storeAhead(o.c)).toBeNull()
    expect(button(o.c, "action.refreshCard")).toBeUndefined()
    gate.failing = false
    // Нову шапку може принести читання ТЧ, а збій знімає власне перечитування
    // шапки, яке йде окремо: сама новіша шапка ще не кінець.
    await act(() =>
      vi.waitFor(() => {
        expect(storeAhead(o.c)).not.toBeNull()
        expect(o.c.querySelector("[data-error]")).toBeNull()
      }, 10_000)
    )
    expect(button(o.c, "action.refreshCard")).toBeUndefined()
    expect(input(o.c, "title")?.value).toBe("mine")
    expect(button(o.c, "action.save")?.disabled).toBe(false)
  })

  it("позначка `needsRefresh` вигляду дії «оновити» картці не дає", async () => {
    const o = await opened()
    await act(() => o.events.refreshNeeded(TASK, K))
    expect(button(o.c, "action.save")?.disabled).toBe(true)
    expect(button(o.c, "action.refreshCard")).toBeUndefined()
  })

  // Відмова до журналу (`refused`): новий запис робить «Зберегти», «Повторити» немає.
  it("журнал повний — код data.journal-full у наполегливому регіоні, правки лишаються; «Зберегти» шле ще раз, з відмовою кодека вимкнена", async () => {
    const o = await opened()
    type(o.c, "title", "mine")
    fillJournal(o)
    const sent = runs(o).length
    click(o.c, "action.save")
    await flush()
    expect(runs(o)).toHaveLength(sent)
    expect(draftState(o.c)).toBe("failed")
    const assertive = o.c.querySelector('[data-status="security"]')!
    expect(
      assertive
        .querySelector("[data-save-error]")
        ?.getAttribute("data-save-error")
    ).toBe("data.journal-full")
    expect(o.c.querySelector("[data-field-error]")).toBeNull()
    expect(input(o.c, "title")?.value).toBe("mine")
    expect(o.blocks.at(-1)).toBe(true)
    expect(button(o.c, "action.retry")).toBeUndefined()
    expect(button(o.c, "action.cancel")).toBeDefined()
    expect(button(o.c, "action.save")?.disabled).toBe(false)
    // Запис шле поточні правки, тож відмова кодека його вимикає.
    type(o.c, "title", "x".repeat(101))
    expect(button(o.c, "action.save")?.disabled).toBe(true)
    type(o.c, "title", "mine")
    expect(button(o.c, "action.save")?.disabled).toBe(false)
    // Журнал звільнився: «Зберегти» шле ту саму чернетку.
    act(() => o.wire.release())
    await flush()
    click(o.c, "action.save")
    await flush()
    expect(o.fake.row(TASK, K)!.values).toMatchObject({ title: "mine" })
    expect(draftState(o.c)).toBe("idle")
    expect(o.c.querySelector("[data-save-error]")).toBeNull()
  })

  it("refused на застарілому рядку — «Зберегти» вимкнено, «Повторити» немає", async () => {
    const o = await opened()
    type(o.c, "title", "mine")
    fillJournal(o)
    click(o.c, "action.save")
    await flush()
    expect(draftState(o.c)).toBe("failed")
    expect(button(o.c, "action.save")?.disabled).toBe(false)
    await act(() => o.events.rowStale(TASK, K))
    await flush()
    expect(status(o.c)).toContain(text("state.stale"))
    expect(draftState(o.c)).toBe("failed")
    expect(button(o.c, "action.save")?.disabled).toBe(true)
    expect(button(o.c, "action.retry")).toBeUndefined()
    // Мутації в журналі немає, тож відмову знімає лише сама чернетка.
    click(o.c, "action.cancel")
    confirmDiscard()
    expect(draftState(o.c)).toBe("idle")
    expect(o.c.querySelector("[data-save-error]")).toBeNull()
    expect(slot(o.c, "title").textContent).not.toContain("mine")
  })
})

describe("картка — закриття, сховування, несумісний клієнт", () => {
  it("purged скидає чернетку в тому самому кадрі й показує причину", async () => {
    const o = await opened()
    type(o.c, "title", "mine")
    const before = o.frames.length
    const blocked = o.blocks.length
    act(() => o.holder.replace(undefined, "signed-out"))
    // Перший кадр після закриття — без значень чернетки й без блокування.
    expect(o.frames.slice(before).every((f) => !f.includes("mine"))).toBe(true)
    expect(o.blocks[blocked]).toBe(false)
    const security = o.c.querySelector('[data-status="security"]')!
    expect(security.textContent).toBe(text("state.purged"))
    expect(security.getAttribute("data-reason")).toBe("signed-out")
    expect(button(o.c, "action.reloadPage")).toBeDefined()
    // Новий рантайм з тим самим рядком: чернетки вже немає.
    const next = makeRuntime(o.fake)
    act(() => o.holder.replace(next.runtime))
    await flush()
    expect(input(o.c, "title")?.value).toBe("t1")
    expect(o.blocks.at(-1)).toBe(false)
  })

  it("purged втратою доступу й нове відкриття: чернетка не повертається", async () => {
    const o = await opened({ probe: true })
    act(() => o.draft.current.setValue("title", "mine"))
    expect(o.draft.current.edited).toEqual(new Set(["title"]))
    let giveBack = async () => {}
    await act(async () => {
      giveBack = await o.events.accessLost()
    })
    expect(o.draft.current.state).toBe("purged")
    await act(() => giveBack())
    expect(o.draft.current.state).toBe("purged")
    const before = o.drafts.length
    act(() => o.read.current.refresh())
    await flush()
    expect(o.read.current.row?.state).toBe("synced")
    expect(o.draft.current.values).toMatchObject({ title: "t1" })
    const drafts = o.drafts.slice(before)
    expect(drafts.some((d) => d.values.title === "mine")).toBe(false)
    expect(drafts.flatMap((d) => [...d.edited])).toEqual([])
  })

  it("removed скидає чернетку: «Запис недоступний», без значень", async () => {
    const o = await opened()
    type(o.c, "title", "mine")
    const before = o.frames.length
    const blocked = o.blocks.length
    await act(() => o.events.rowRemoved(TASK, K))
    await flush()
    expect(o.frames.slice(before).every((f) => !f.includes("mine"))).toBe(true)
    expect(o.blocks[blocked]).toBe(false)
    expect(status(o.c)).toBe(text("card.unavailable"))
    expect(o.c.querySelector("[data-field-slot]")).toBeNull()
    expect(button(o.c, "action.save")).toBeUndefined()
  })

  it("запису немає: до читання — скелетон, після — слова й «До списку», також без сторінки", async () => {
    const { gate, adapter } = gated()
    const o = await opened({
      adapter,
      before: async (_, fake) => {
        gate.held = true
        fake.remove(TASK, K)
      },
    })
    expect(o.c.querySelector('[data-loading="card"]')).not.toBeNull()
    expect(status(o.c)).not.toBe(text("card.unavailable"))
    act(() => gate.open())
    await flush()
    expect(status(o.c)).toBe(text("card.unavailable"))
    // Перечитування нічого не міняє: кнопка з фокусом лишається.
    const back = button(o.c, "action.openList")!
    back.focus()
    gate.held = true
    act(() => {
      // Той самий вигляд, що й у картки: перечитати його може й інший читач.
      cardReader(o.runtime, {
        ...{ object: TASK, id: K },
        ...cardQuery(task, catalogIndex(OBJECTS)),
      }).refresh()
    })
    await flush()
    expect(card(o.c).getAttribute("data-view-state")).toBe("refreshing")
    expect(status(o.c)).toBe(text("card.unavailable"))
    expect(document.activeElement).toBe(back)
    act(() => gate.open())
    await flush()
    expect(document.activeElement).toBe(back)
    click(o.c, "action.openList")
    expect(o.toList).toHaveBeenCalledExactlyOnceWith(TASK)
  })

  it("вбудована картка шляху до списку не дає: вихід каже той, хто її вбудував", async () => {
    const o = await opened()
    expect(button(o.c, "action.openList")).toBeUndefined()
  })

  it("removed: єдина дія «До списку» відкриває список, у DOM немає значень, сторож не питає", async () => {
    const o = await opened({ page: true })
    // Контроль: до видалення значення видно, а з правкою вихід сторож тримає
    for (const value of ["t1", "body 1"])
      expect(card(o.c).outerHTML).toContain(value)
    type(o.c, "title", "secret-draft")
    expect(card(o.c).outerHTML).toContain("secret-draft")
    const values = ["secret-draft", "t1", "body 1"]
    expect(o.guards.at(-1)!.unload()).toBe(true)

    await act(() => o.events.rowRemoved(TASK, K))
    await flush()
    for (const value of values) expect(o.c.innerHTML).not.toContain(value)
    // Дій немає: лишається посилання на список.
    expect(o.c.querySelector('[data-region="card-actions"]')).toBeNull()
    expect(o.toList).not.toHaveBeenCalled()
    click(o.c, "action.openList")
    expect(o.toList).toHaveBeenCalledExactlyOnceWith(TASK)
    const guard = o.guards.at(-1)!
    expect(guard.unload()).toBe(false)
    let answer: string | undefined
    act(() => void (answer = guard.inApp(() => {}, "link")))
    expect(answer).toBe("leave")
    expect(question()).toBeNull()
  })

  it("hidden — ні значень рядка, ні чернетки в DOM; «Зберегти» вимкнено; чернетку збережено", async () => {
    const o = await opened()
    type(o.c, "title", "secret-draft")
    await foreignChange(o, { title: "t1-newer" })
    expect(storeAhead(o.c)).toBe(text("state.storeAhead"))
    await act(() => o.events.rightsNarrowed({ hold: true }))
    expect(storeAhead(o.c)).toBeNull()
    const html = card(o.c).outerHTML
    for (const secret of ["secret-draft", "t1", "body 1"])
      expect(html).not.toContain(secret)
    expect(o.c.querySelector("[data-field]")).toBeNull()
    expect(status(o.c)).toBe(text("state.hidden"))
    expect(draftState(o.c)).toBe("hidden")
    expect(button(o.c, "action.save")?.disabled).toBe(true)
    expect(button(o.c, "action.cancel")).toBeDefined()
    // Чернетка жива: навігація блокується, а після перечитування поле знову
    // показує правку.
    expect(o.blocks.at(-1)).toBe(true)
    await act(() => o.events.release())
    await flush()
    expect(draftState(o.c)).toBe("idle")
    expect(input(o.c, "title")?.value).toBe("secret-draft")
  })

  // Довша за межу `title`: правка, яку відхиляє кодек.
  const SECRET = "secret-draft".repeat(10)

  // Інваріант показу: у жодному кадрі після події немає ні правок, ні значень
  // рядка й ТЧ, ні відмов. DOM хоста й значення хука — окремо: шапки на
  // `hidden` немає, тож обхід у самому хуку DOM не видає. DOM-випадок
  // `purged` доводить не `shown`, а перемонтування: `holder.replace` міняє
  // ключ власника картки. Умову `purged` у `shown` перевіряє окремий тест хука.
  describe.each<
    [string, CardDraftState, (o: Opened) => Promise<void>, boolean]
  >([
    [
      "схований правами рядок",
      "hidden",
      (o) => act(() => o.events.rightsNarrowed({ hold: true })),
      true,
    ],
    [
      "removed",
      "purged",
      (o) => act(() => o.events.rowRemoved(TASK, K)),
      false,
    ],
    [
      "purged",
      "purged",
      async (o) => act(() => o.holder.replace(undefined, "signed-out")),
      false,
    ],
  ])("%s — брудна чернетка з відмовами", (_, state, event, kept) => {
    // Відмова запису й відмова кодека живуть у різних місцях хука (журнал
    // і сама чернетка), тож потрібні обидві: одна не видала б обходу другої.
    async function refused(via: "host" | "probe") {
      const o = await opened({
        probe: via === "probe",
        lines: [{ ref: key(11), lineNumber: 1, qty: 7341 }],
      })
      o.wire.replies.push(
        failedWrite({
          code: "command.invalid",
          // Не про поле: правка поля такої відмови з показу не знімає.
          path: "values",
          pathKind: "structural",
          fate: "not_applied",
        })
      )
      await (
        await editAndSave(o, via, "first")
      )()
      if (via === "host") type(o.c, "title", SECRET)
      else
        act(() =>
          o.draft.current.setValue("title", SECRET, {
            code: "command.invalid",
            path: "title",
            pathKind: "attribute",
          })
        )
      return o
    }

    it("DOM хоста — жодного значення й відмови в кожному кадрі", async () => {
      const o = await refused("host")
      const secrets = [
        SECRET,
        "body 1",
        // Запис із розрядами: сирого числа в показі немає ніколи.
        "7,341",
        "data-field-error",
        "data-save-error",
      ]
      // Позитивний контроль: до події картка все це показує.
      for (const secret of secrets) expect(o.frames.at(-1)).toContain(secret)
      const before = o.frames.length
      await event(o)
      const frames = o.frames.slice(before)
      expect(frames.length).toBeGreaterThan(0)
      for (const frame of frames)
        for (const secret of [...secrets, "t1"])
          expect(frame).not.toContain(secret)
      expect(draftState(o.c)).toBe(state)
      expect(o.blocks.at(-1)).toBe(kept)
    })

    it("хук — values, fieldErrors, error і base порожні в кожному кадрі", async () => {
      const o = await refused("probe")
      expect(o.draft.current.values).toMatchObject({ title: SECRET })
      expect(o.draft.current.fieldErrors).toHaveProperty("title")
      expect(o.draft.current.error?.code).toBe("command.invalid")
      expect(o.draft.current.base).toEqual({
        version: versionOf(o),
        versionEpoch: EPOCH,
      })
      const before = o.drafts.length
      await event(o)
      const drafts = o.drafts.slice(before)
      expect(drafts.length).toBeGreaterThan(0)
      for (const { values, fieldErrors, error, base } of drafts)
        expect({ values, fieldErrors, error, base }).toEqual({
          values: {},
          fieldErrors: {},
          error: undefined,
          base: undefined,
        })
      expect(o.draft.current.state).toBe(state)
      expect(o.draft.current.edited).toEqual(new Set(kept ? ["title"] : []))
    })
  })

  // `edited` під `removed` порожнє й без скидання, тож скидання видно лише на
  // рядку, що повернувся.
  it("removed скидає чернетку: рядок, що повернувся, не має старої правки", async () => {
    const o = await opened({ probe: true })
    act(() => o.draft.current.setValue("title", "old-draft"))
    expect(o.draft.current.edited).toEqual(new Set(["title"]))
    await act(() => o.events.rowRemoved(TASK, K))
    expect(o.read.current.row?.state).toBe("removed")
    await act(async () => {
      await o.events.rowInserted(TASK, taskValues(1, { title: "back" }))
      o.read.current.refresh()
      await settle()
    })
    expect(o.read.current.row?.state).toBe("synced")
    expect(o.draft.current.values).toMatchObject({ title: "back" })
    expect(o.draft.current.edited).toEqual(new Set())
  })

  it("isStale (несумісний клієнт) — «Потрібне оновлення застосунку» замість «Зберегти», ні значень рядка, ні чернетки в DOM", async () => {
    const o = await opened()
    type(o.c, "title", "mine-draft")
    await act(() => o.events.kernelChanged(TASK))
    await flush()
    expect(button(o.c, "action.save")).toBeUndefined()
    expect(o.c.querySelector('[data-app="update-required"]')?.textContent).toBe(
      text("app.updateRequired")
    )
    // Одне речення: доступ не мінявся, а перечитати цей клієнт не може.
    expect(status(o.c)).toBe(text("app.updateRequired"))
    expect(button(o.c, "action.reloadPage")).toBeDefined()
    // Правка ще в чернетці: перезавантаження браузер зупинить питанням.
    expect(o.guards.at(-1)!.unload()).toBe(true)
    expect(input(o.c, "title")).toBeNull()
    // Клієнт не може перевірити права несумісного об'єкта: значень рядка й
    // чернетки в DOM немає (так само, як у `hidden`).
    const html = card(o.c).outerHTML
    for (const secret of ["mine-draft", "t1", "body 1"])
      expect(html).not.toContain(secret)
  })

  it("застарілий рядок — підказка й «Зберегти» вимкнено, без банера несумісного клієнта", async () => {
    const o = await opened()
    type(o.c, "title", "mine")
    await act(() => o.events.rowStale(TASK, K))
    expect(status(o.c)).toContain(text("state.stale"))
    expect(button(o.c, "action.save")?.disabled).toBe(true)
    expect(o.c.querySelector('[data-app="update-required"]')).toBeNull()
  })
})

/** A second object with the attributes of `task` and its own table. */
const PROJECT = "Catalog.Project"
const project = catalogEntry({
  id: "00000000-0000-4000-8000-000000000106",
  name: "Project",
  kindLabel: "project",
  table: { schema: "public", name: "project" },
  tabularSections: [],
})

/** The runtime of another subject over its own server: the same key, another title. */
function otherRuntime() {
  const fake = createFakeSource({ objects: OBJECTS, epoch: EPOCH })
  seed(fake, 1, 1)
  // Дві правки: версія B вища за версію A навіть після власного запису A.
  fake.edit(TASK, K, { title: "b-0" })
  fake.edit(TASK, K, { title: "b-title" })
  return { fake, ...makeRuntime(fake) }
}

// Чернетка належить парі (рантайм, рядок): пряма заміна рантайму (інший
// суб'єкт, SSR-знімок) не проходить через `purged`, тож чернетка A інакше
// лягла б на рядок B і пішла б його транспортом.
describe("картка — заміна рантайму чи рядка скидає чернетку", () => {
  it.each([
    ["видима чернетка", false],
    ["чернетка під hidden", true],
  ])(
    "%s — після holder.replace(B) у DOM немає правки A, поле показує B, запису немає",
    async (_, hide) => {
      const o = await opened()
      type(o.c, "title", "mine")
      if (hide) {
        await act(() => o.events.rightsNarrowed({ hold: true }))
      }
      const b = otherRuntime()
      const before = o.frames.length
      const blocked = o.blocks.length
      act(() => o.holder.replace(b.runtime))
      await flush()
      expect(o.frames.slice(before).every((f) => !f.includes("mine"))).toBe(
        true
      )
      expect(o.blocks.slice(blocked).every((dirty) => !dirty)).toBe(true)
      expect(input(o.c, "title")?.value).toBe("b-title")
      expect(draftState(o.c)).toBe("idle")
      expect(button(o.c, "action.save")?.disabled).toBe(true)
      click(o.c, "action.save")
      await flush()
      expect(b.wire.calls.filter((c) => c.request.type === "run")).toEqual([])
    }
  )

  it("пізній settled мутації A після заміни не змінює картку B", async () => {
    const o = await opened()
    type(o.c, "title", "mine")
    o.wire.hold = true
    click(o.c, "action.save")
    await flush()
    expect(draftState(o.c)).toBe("saving")
    const b = otherRuntime()
    const before = o.frames.length
    act(() => o.holder.replace(b.runtime))
    await flush()
    // Спроба A не показується на B ні кадру.
    expect(
      o.frames.slice(before).some((f) => f.includes('data-draft="saving"'))
    ).toBe(false)
    act(() => o.wire.release())
    await flush()
    expect(draftState(o.c)).toBe("idle")
    expect(o.c.querySelector("[data-save-error]")).toBeNull()
    expect(input(o.c, "title")?.value).toBe("b-title")
    // Нова чернетка на B базується на версії B (не A) і йде транспортом B.
    const versionB = b.fake.row(TASK, K)!.version
    expect(versionB).not.toBe(versionOf(o))
    type(o.c, "title", "on-b")
    click(o.c, "action.save")
    await flush()
    const sent = b.wire.calls
      .filter((c) => c.request.type === "run")
      .map((c) => c.request as { operation: { expectedVersion: number } })
    expect(sent.map((r) => r.operation.expectedVersion)).toEqual([versionB])
    expect(b.fake.row(TASK, K)!.values).toMatchObject({ title: "on-b" })
  })

  it("CardHost з іншим id — чернетку скинуто, навігація не блокується", async () => {
    const o = await opened()
    seed(o.fake, 2, 2)
    type(o.c, "title", "mine")
    const before = o.frames.length
    o.reopen(key(2))
    await flush()
    expect(o.frames.slice(before).every((f) => !f.includes("mine"))).toBe(true)
    expect(input(o.c, "title")?.value).toBe("t2")
    expect(o.blocks.at(-1)).toBe(false)
    expect(button(o.c, "action.save")?.disabled).toBe(true)
  })

  it("перемонтована картка показує відмову з журналу з «Повторити» й «Скасувати»; «Скасувати» знімає її", async () => {
    const o = await opened()
    seed(o.fake, 2, 2)
    await reach(o, "failed", "host")
    o.reopen(key(2))
    await flush()
    o.reopen(K)
    await flush()
    expect(card(o.c).getAttribute("data-state")).toBe("failed")
    expect(draftState(o.c)).toBe("failed")
    expect(button(o.c, "action.retry")?.disabled).toBe(false)
    expect(button(o.c, "action.cancel")).toBeDefined()
    click(o.c, "action.cancel")
    confirmDiscard()
    await flush()
    expect(card(o.c).getAttribute("data-state")).toBe("synced")
    expect(draftState(o.c)).toBe("idle")
    expect(input(o.c, "title")?.value).toBe("t1")
  })

  it("перемонтована картка над conflict з журналу — «Взяти серверне» знімає його; «Перенести мої зміни» без правок вимкнено", async () => {
    const o = await opened()
    seed(o.fake, 2, 2)
    await reach(o, "conflict", "host")
    o.reopen(key(2))
    await flush()
    o.reopen(K)
    await flush()
    expect(card(o.c).getAttribute("data-state")).toBe("conflict")
    const refusal = () => {
      expect(draftState(o.c)).toBe("conflict")
      // Чекати перечитування нічого: правок і бази в чернетки немає.
      expect(status(o.c)).toBe("")
      expect(reason(o.c)).toBe(text("outcome.conflict"))
      expect(button(o.c, "action.refreshCard")).toBeUndefined()
      expect(button(o.c, "action.transfer")?.disabled).toBe(true)
      expect(button(o.c, "action.takeServer")?.disabled).toBe(false)
    }
    refusal()
    // Правка після перемонтування — нова чернетка: чужої відмови вона не
    // показує, а «Скасувати» скидає лише її.
    type(o.c, "notes", "later")
    expect(draftState(o.c)).toBe("idle")
    expect(button(o.c, "action.save")?.disabled).toBe(false)
    expect(button(o.c, "action.transfer")).toBeUndefined()
    expect(button(o.c, "action.takeServer")).toBeUndefined()
    click(o.c, "action.cancel")
    confirmDiscard()
    await flush()
    expect(card(o.c).getAttribute("data-state")).toBe("conflict")
    expect(input(o.c, "notes")?.value).toBe("body 1")
    refusal()
    click(o.c, "action.takeServer")
    confirmDiscard()
    await flush()
    expect(card(o.c).getAttribute("data-state")).toBe("synced")
    expect(draftState(o.c)).toBe("idle")
    expect(input(o.c, "title")?.value).toBe("theirs")
  })

  it("CardHost з іншим object і тим самим id — чернетку скинуто, запису немає", async () => {
    const o = await opened({ objects: [...OBJECTS, project] })
    o.fake.insert(PROJECT, taskValues(1, { title: "p1" }))
    type(o.c, "title", "mine")
    const before = o.frames.length
    o.reopen(K, PROJECT)
    await flush()
    expect(o.frames.slice(before).every((f) => !f.includes("mine"))).toBe(true)
    expect(card(o.c).getAttribute("data-object")).toBe(PROJECT)
    expect(input(o.c, "title")?.value).toBe("p1")
    expect(o.blocks.at(-1)).toBe(false)
    expect(button(o.c, "action.save")?.disabled).toBe(true)
    click(o.c, "action.save")
    await flush()
    expect(runs(o)).toEqual([])
  })

  it("незакомічений перехід на інший id не чіпає поточної чернетки; закомічений — скидає її", async () => {
    const o = await opened({ suspendOn: key(3) })
    seed(o.fake, 2, 3)
    const v = versionOf(o)
    type(o.c, "title", "mine")
    // Перехід на key(3) не комітиться ніколи: сусід чекає вічно.
    const before = o.frames.length
    await o.navigate(key(3))
    await flush()
    expect(o.frames.length).toBe(before)
    expect(card(o.c).getAttribute("data-key")).toBe(K)
    // Картка K працює далі: правка видна, dirty, «Зберегти» шле з базою K.
    // Після незакоміченого переходу кожен кадр React знову пробує перехід, а
    // той призупиняється: тому дії — в асинхронному `act`.
    await act(async () => {
      fireEvent.change(input(o.c, "title")!, { target: { value: "mine-2" } })
    })
    expect(input(o.c, "title")?.value).toBe("mine-2")
    expect(o.committedBlocks.at(-1)).toBe(true)
    expect(button(o.c, "action.save")?.disabled).toBe(false)
    o.wire.hold = true
    await act(async () => {
      fireEvent.click(button(o.c, "action.save")!)
      await settle()
    })
    expect(runs(o)).toHaveLength(1)
    expect(runs(o)[0]!.values).toEqual({ title: "mine-2" })
    expect(runs(o)[0]!.expectedVersion).toBe(v)
    await act(async () => {
      o.wire.release()
      await settle()
    })
    expect(o.fake.row(TASK, K)!.values).toMatchObject({ title: "mine-2" })
    await act(async () => {
      fireEvent.change(input(o.c, "title")!, { target: { value: "mine-3" } })
    })
    // Закомічений перехід на key(2): чиста чернетка без жодного кадру старої.
    const committed = o.frames.length
    o.reopen(key(2))
    await flush()
    expect(card(o.c).getAttribute("data-key")).toBe(key(2))
    expect(o.frames.slice(committed).every((f) => !f.includes("mine"))).toBe(
      true
    )
    expect(input(o.c, "title")?.value).toBe("t2")
    expect(o.committedBlocks.at(-1)).toBe(false)
    expect(button(o.c, "action.save")?.disabled).toBe(true)
  })

  it("values хука порожні під hidden і після purged", async () => {
    const o = await opened({ probe: true })
    act(() => o.draft.current.setValue("title", "mine"))
    await act(() => o.events.rightsNarrowed({ hold: true }))
    expect(o.draft.current.state).toBe("hidden")
    expect(o.draft.current.values).toEqual({})
    act(() => o.holder.replace(undefined, "signed-out"))
    expect(o.draft.current.state).toBe("purged")
    expect(o.draft.current.values).toEqual({})
  })
})

describe("CardHost — стан, дії й фокус", () => {
  const primary = (c: HTMLElement) =>
    [...c.querySelectorAll('[data-variant="primary"]')].map(
      (b) => b.textContent
    )
  /** The tone of the band the polite region stands in; `null` — no band. */
  const band = (c: HTMLElement) =>
    c
      .querySelector('[data-status="status"]')!
      .closest(".simetra-notice")!
      .getAttribute("data-tone")

  const invalid = (path: string) =>
    failedWrite({
      code: "command.invalid",
      path,
      pathKind: "attribute",
      fate: "not_applied",
    })
  /** A press of «Save» with the focus on it; the answer waits for `answer`. */
  async function pressed(o: Opened) {
    type(o.c, "title", "mine")
    o.wire.hold = true
    const save = button(o.c, "action.save")!
    save.focus()
    click(o.c, "action.save")
    await flush()
    expect(draftState(o.c)).toBe("saving")
    expect(document.activeElement).toBe(save)
    return {
      save,
      async answer(reply: ReturnType<typeof failedWrite>) {
        o.wire.replies.push(reply)
        act(() => o.wire.release())
        await flush()
        expect(draftState(o.c)).toBe("failed")
      },
    }
  }

  it("одна первинна дія — «Зберегти»; у роботі вона зайнята, а форма не зсунута смугою", async () => {
    const o = await opened()
    const { save } = await pressed(o)
    expect(primary(o.c)).toEqual([text("action.save")])
    expect(save.getAttribute("aria-busy")).toBe("true")
    expect(status(o.c)).toBe(text("state.pending"))
    expect(band(o.c)).toBeNull()
    act(() => o.wire.release())
    await flush()
    expect(save.getAttribute("aria-busy")).toBeNull()
  })

  it("новіший рядок під час правки — смуга", async () => {
    const o = await opened()
    type(o.c, "title", "mine")
    expect(band(o.c)).toBeNull()
    await foreignChange(o, { title: "theirs" })
    expect(storeAhead(o.c)).toBe(text("state.storeAhead"))
    expect(band(o.c)).toBe("warning")
  })

  it.each([
    ["title", "input"],
    // У вибору це кнопка, а не прихований input форми.
    ["status", "[role=combobox]"],
    ["notes", "textarea"],
  ])(
    "відмова поля %s — фокус на ньому, опис каже причину; власних регіонів поле не має",
    async (name, control) => {
      const o = await opened()
      await (await pressed(o)).answer(invalid(name))
      const field = slot(o.c, name).querySelector(control)!
      expect(document.activeElement).toBe(field)
      expect(field.getAttribute("aria-invalid")).toBe("true")
      expect(field.getAttribute("aria-expanded")).not.toBe("true")
      expect(
        // Далі в описі — позначка обов'язкового.
        document.getElementById(
          field.getAttribute("aria-describedby")!.split(" ")[0]!
        )?.textContent
      ).toBe(text("outcome.invalid"))
      expect(o.c.querySelector("[data-save-error]")).toBeNull()
      expect(o.c.querySelector("[role=alert]")).toBeNull()
      expect(slot(o.c, name).querySelector("[aria-live]")).toBeNull()
    }
  )

  it("фокус впав на body — теж на поле з відмовою", async () => {
    const o = await opened()
    const { save, answer } = await pressed(o)
    save.blur()
    expect(document.activeElement).toBe(document.body)
    await answer(invalid("title"))
    expect(document.activeElement).toBe(input(o.c, "title"))
  })

  it("відмов кілька — фокус на першому полі в порядку картки", async () => {
    const o = await opened()
    const { answer } = await pressed(o)
    type(o.c, "title", "x".repeat(101))
    await answer(invalid("notes"))
    expect(document.activeElement).toBe(input(o.c, "title"))
  })

  it("фокус деінде — в іншому полі картки чи поза нею — лишається", async () => {
    const outside = document.body.appendChild(document.createElement("input"))
    try {
      for (const elsewhere of [
        (o: Opened) => input(o.c, "notes")!,
        () => outside,
      ]) {
        const o = await opened()
        const { answer } = await pressed(o)
        elsewhere(o).focus()
        await answer(invalid("title"))
        expect(document.activeElement).toBe(elsewhere(o))
        cleanup()
      }
    } finally {
      outside.remove()
    }
  })

  it("відмова без поля — у наполегливому регіоні, фокус лишається на «Зберегти»", async () => {
    const o = await opened()
    const { save, answer } = await pressed(o)
    await answer(
      failedWrite({ code: "command.forbidden", fate: "not_applied" })
    )
    expect(
      o.c.querySelector('[data-status="security"] [data-save-error]')
        ?.textContent
    ).toBe(text("outcome.forbidden"))
    expect(document.activeElement).toBe(save)
    // Причину вже каже смуга: «Не збережено» поруч її повторило б.
    expect(status(o.c)).toBe("")
  })

  it("застарілість рядка видно й тоді, коли причину каже смуга", async () => {
    const o = await opened()
    await reach(o, "failed", "host")
    await act(() => o.events.rowStale(TASK, K))
    await flush()
    expect(reason(o.c)).toBe(text("outcome.tryAgain"))
    expect(status(o.c)).toBe(text("state.stale"))
  })

  it.each<[string, MessageKey, (o: Opened) => Promise<void>]>([
    [
      "hidden",
      "state.hidden",
      (o) => act(() => o.events.rightsNarrowed({ hold: true })),
    ],
    [
      "removed",
      "card.unavailable",
      (o) => act(() => o.events.rowRemoved(TASK, K)),
    ],
    // Конфлікт запису поза карткою: власної відмови, а з нею й смуги, немає.
    [
      "conflict без власної відмови",
      "state.conflict",
      async (o) => {
        seed(o.fake, 2, 2)
        await reach(o, "conflict", "host")
        o.reopen(key(2))
        await flush()
        o.reopen(K)
        await flush()
        type(o.c, "notes", "later")
      },
    ],
  ])("%s — назва стану смугою", async (_, name, event) => {
    const o = await opened()
    expect(band(o.c)).toBeNull()
    await event(o)
    expect(status(o.c)).toBe(text(name))
    expect(reason(o.c)).toBeUndefined()
    expect(band(o.c)).toBe("warning")
  })

  it("картка лише для читання показує довге значення цілком", async () => {
    const remove = installStyles("simetra-card__value")
    try {
      const title = "Довга назва ".repeat(8).trim()
      const o = await opened({
        objects: [
          {
            ...task,
            attributes: task.attributes.map((a) => ({ ...a, update: false })),
          },
          ...OBJECTS.slice(1),
        ],
        before: async (_, fake) => void fake.edit(TASK, K, { title }),
      })
      const view = slot(o.c, "title").querySelector<HTMLElement>(
        '[data-field="title"]'
      )!
      expect(input(o.c, "title")).toBeNull()
      expect(view.textContent).toBe(title)
      for (const node of [view, view.parentElement!]) {
        // Значення переноситься, а не обрізається.
        const { overflow, whiteSpace } = getComputedStyle(node)
        expect(overflow).not.toBe("hidden")
        expect(whiteSpace).not.toBe("nowrap")
      }
    } finally {
      remove()
    }
  })

  it("«Зараз на сервері» над лінивим полем — скелетон, доки значення не прийшло", async () => {
    const o = await opened({
      objects: [{ ...task, tabularSections: [] }, ...OBJECTS.slice(1)],
    })
    type(o.c, "notes", "mine")
    o.wire.hold = true
    click(o.c, "action.save")
    await flush()
    // Сигнал дочитує шапку без лінивого поля, а читання картки сервер тримає.
    await act(() =>
      o.events.fieldStale(TASK, K, { title: "theirs", notes: "their notes" })
    )
    act(() => o.wire.release())
    await flush()
    const place = () =>
      slot(o.c, "notes").querySelector(".simetra-card__server")
    // Шапку вже перечитано, ліниве поле ще ні.
    expect(input(o.c, "title")?.value).toBe("theirs")
    expect(draftState(o.c)).toBe("conflict")
    expect(place()?.textContent).toContain(text("state.onServer"))
    expect(place()?.querySelector(".simetra-skeleton")).not.toBeNull()
    expect(o.c.querySelector('[data-server="notes"]')).toBeNull()
    expect(o.c.innerHTML).not.toContain("body 1")
    await act(() => o.events.release())
    await flush()
    expect(o.c.querySelector('[data-server="notes"]')?.textContent).toBe(
      "their notes"
    )
  })

  // Шлях може назвати реквізит, якого в картці немає: мовчати про відмову не
  // можна.
  it("відмова реквізиту, якого картка не показує, — у наполегливому регіоні", async () => {
    const o = await opened()
    await (await pressed(o)).answer(invalid("org"))
    // Поля в картці немає, тож реквізит називає смуга.
    expect(
      o.c.querySelector('[data-status="security"] [data-save-error]')
        ?.textContent
    ).toBe(`org: ${text("outcome.invalid")}`)
  })

  it("посилання на ціль без текстового представлення — показ: відмову каже регіон із назвою поля", async () => {
    const CLIENT_ID = "00000000-0000-4000-8000-000000000301"
    const target = catalogEntry({
      id: CLIENT_ID,
      name: "Client",
      table: { schema: "public", name: "client" },
      rights: catalogRights(),
      presentation: undefined,
      scopeKindId: undefined,
      scopeKindName: undefined,
      scopeColumn: undefined,
      tabularSections: [],
      attributes: [catalogEntryAttribute({ name: "title", column: "title" })],
    })
    const reference = catalogEntryAttribute({
      id: "00000000-0000-4000-8000-000000000320",
      name: "client",
      column: "client_id",
      type: "Ref",
      required: false,
      maxLength: undefined,
      ref: { object: CLIENT_ID, constraint: "task_client_id_fkey" },
    })
    const o = await opened({
      objects: [
        {
          ...task,
          rights: catalogRights(),
          attributes: [...task.attributes, reference],
        },
        ...OBJECTS.slice(1),
        target,
      ],
    })
    type(o.c, "title", "mine")
    o.wire.replies.push(
      failedWrite({
        code: "command.invalid",
        path: "client",
        pathKind: "attribute",
        fate: "not_applied",
      })
    )
    click(o.c, "action.save")
    await flush()
    expect(draftState(o.c)).toBe("failed")
    expect(slot(o.c, "client").querySelector("input")).toBeNull()
    expect(reason(o.c)).toBe(`client: ${text("outcome.invalid")}`)
    expect(o.c.querySelector("[data-field-error]")).toBeNull()
    const labels = [...o.c.querySelectorAll<HTMLLabelElement>("label[for]")]
    expect(labels.length).toBeGreaterThan(0)
    for (const label of labels) {
      expect(document.getElementById(label.htmlFor)).not.toBeNull()
    }
  })

  // Без редактора відмову ні з чим зв'язати: диктор не дійшов би до неї.
  describe("відмова поля, яке стало лише для читання", () => {
    /** Назва поля з його підпису: смуга мусить казати ту саму. */
    const label = (o: Opened) =>
      slot(o.c, "title").querySelector("label")!.textContent
    async function readOnlyRefusal() {
      const o = await opened()
      o.wire.replies.push(invalid("title"))
      act(
        () =>
          void writerOf(o.runtime).update(
            TASK,
            K,
            { title: "other" },
            { expectedVersion: versionOf(o) }
          )
      )
      await flush()
      // Поки поле редаговане, відмова — його опис.
      expect(o.c.querySelectorAll("[data-field-error]")).toHaveLength(1)
      expect(o.c.querySelector("[data-save-error]")).toBeNull()
      await act(() => o.events.rowStale(TASK, K))
      await flush()
      expect(input(o.c, "title")).toBeNull()
      return o
    }

    it("її каже наполегливий регіон, один раз", async () => {
      const o = await readOnlyRefusal()
      expect(o.c.querySelector("[data-field-error]")).toBeNull()
      expect(
        o.c.querySelector('[data-status="security"] [data-save-error]')
          ?.textContent
      ).toBe(`${label(o)}: ${text("outcome.invalid")}`)
      expect(label(o)).not.toBe("")
      expect(o.c.querySelectorAll("[data-save-error]")).toHaveLength(1)
    })

    it.each<[string, (o: Opened) => Promise<void>]>([
      ["hidden", (o) => act(() => o.events.rightsNarrowed({ hold: true }))],
      ["removed", (o) => act(() => o.events.rowRemoved(TASK, K))],
      [
        "purged",
        async (o) => act(() => o.holder.replace(undefined, "signed-out")),
      ],
    ])(
      "%s — ні тексту, ні назви поля, ні коду відмови, ні значень",
      async (_, event) => {
        const o = await readOnlyRefusal()
        const secrets = [
          text("outcome.invalid"),
          `${label(o)}: `,
          `>${label(o)}<`,
          "data-save-error",
          "command.invalid",
          "t1",
          "body 1",
        ]
        for (const secret of secrets) expect(o.frames.at(-1)).toContain(secret)
        const before = o.frames.length
        await event(o)
        const frames = o.frames.slice(before)
        expect(frames.length).toBeGreaterThan(0)
        for (const frame of frames)
          for (const secret of [...secrets, "other"])
            expect(frame).not.toContain(secret)
      }
    )
  })

  it("відмова запису поза карткою фокуса не рухає", async () => {
    const o = await opened()
    o.wire.replies.push(invalid("title"))
    act(
      () =>
        void writerOf(o.runtime).update(
          TASK,
          K,
          { title: "other" },
          { expectedVersion: versionOf(o) }
        )
    )
    await flush()
    expect(
      slot(o.c, "title").querySelector("[data-field-error]")
    ).not.toBeNull()
    expect(document.activeElement).toBe(document.body)
  })

  it("дія у фокусі зникла — фокус на картці, а відмова поля веде його далі", async () => {
    const o = await opened()
    await reach(o, "failed", "host")
    button(o.c, "action.cancel")!.focus()
    o.wire.hold = true
    click(o.c, "action.save")
    await flush()
    expect(button(o.c, "action.cancel")).toBeUndefined()
    expect(document.activeElement).toBe(card(o.c))
    o.wire.replies.push(invalid("title"))
    act(() => o.wire.release())
    await flush()
    expect(document.activeElement).toBe(input(o.c, "title"))
    button(o.c, "action.cancel")!.focus()
    click(o.c, "action.cancel")
    confirmDiscard()
    expect(button(o.c, "action.cancel")).toBeUndefined()
    expect(document.activeElement).toBe(card(o.c))
  })
})

/** The code is nowhere a person reads: text, `title`, `aria-label`. */
function expectNoCode(root: HTMLElement, code: string) {
  expect(root.textContent).not.toContain(code)
  for (const node of root.querySelectorAll("[title], [aria-label]")) {
    expect(node.getAttribute("title") ?? "").not.toContain(code)
    expect(node.getAttribute("aria-label") ?? "").not.toContain(code)
  }
}

describe("CardHost — тексти замість кодів (UI-3а)", () => {
  const writeText = vi.fn<(code: string) => Promise<void>>(async () => {})
  const withClipboard = () => {
    writeText.mockClear()
    vi.stubGlobal("navigator", { clipboard: { writeText } })
  }
  afterEach(() => void vi.unstubAllGlobals())

  async function refused(error: Parameters<typeof failedWrite>[0]) {
    const o = await opened()
    type(o.c, "title", "mine")
    o.wire.replies.push(failedWrite(error))
    click(o.c, "action.save")
    await flush()
    return o
  }

  it("відмова біля «Зберегти» — текст, код у data-* і в буфері", async () => {
    withClipboard()
    const o = await refused({ code: "command.forbidden", fate: "not_applied" })
    const alert = o.c.querySelector("[data-save-error]")!
    expect(alert.getAttribute("data-save-error")).toBe("command.forbidden")
    expect(alert.textContent).toBe(text("outcome.forbidden"))
    expectNoCode(o.c, "command.forbidden")
    await act(async () => click(o.c, "action.copyCode"))
    expect(writeText).toHaveBeenCalledExactlyOnceWith("command.forbidden")
  })

  it("конфлікт пов'язаного об'єкта — звичайна відмова своїм текстом, введене на місці", async () => {
    const o = await refused({
      code: "command.conflict",
      object: ORGANIZATION_ID,
      fate: "not_applied",
    })
    expect(reason(o.c)).toBe(text("outcome.relatedConflict"))
    const band = o.c
      .querySelector("[data-save-error]")!
      .closest(".simetra-notice")!
    expect(band.getAttribute("data-tone")).toBe("danger")
    expect(draftState(o.c)).toBe("failed")
    expect(input(o.c, "title")?.value).toBe("mine")
    expect(button(o.c, "action.save")!.disabled).toBe(false)
    expect(button(o.c, "action.takeServer")).toBeUndefined()
  })

  it("відмова сервера біля поля — текст, код лише в атрибуті, без кнопки", async () => {
    const o = await refused({
      code: "command.invalid",
      path: "title",
      pathKind: "attribute",
      fate: "not_applied",
    })
    const field = slot(o.c, "title")
    const alert = field.querySelector("[data-field-error]")!
    expect(alert.getAttribute("data-field-error")).toBe("command.invalid")
    expect(alert.textContent).toBe(text("outcome.invalid"))
    expectNoCode(o.c, "command.invalid")
    expect(button(o.c, "action.copyCode")).toBeUndefined()
  })

  it("відмова кодека вводу — текст без кнопки копіювання", async () => {
    const o = await opened()
    type(o.c, "title", "x".repeat(101))
    const field = slot(o.c, "title")
    expect(field.querySelector("[data-field-error]")?.textContent).toBe(
      text("outcome.invalid")
    )
    expect(button(field, "action.copyCode")).toBeUndefined()
  })

  it("без clipboard чи з його відмовою кнопка мовчки нічого не робить", async () => {
    vi.stubGlobal("navigator", {})
    const o = await refused({ code: "command.forbidden", fate: "not_applied" })
    const failures: unknown[] = []
    const onError = (event: Event) => {
      event.preventDefault()
      failures.push(event)
    }
    const onRejection = (reason: unknown) => void failures.push(reason)
    window.addEventListener("error", onError)
    window.addEventListener("unhandledrejection", onError)
    // jsdom події відхиленого проміса не шле: її дає лише Node.
    process.on("unhandledRejection", onRejection)
    try {
      click(o.c, "action.copyCode")
      vi.stubGlobal("navigator", {
        clipboard: { writeText: () => Promise.reject(new Error("denied")) },
      })
      click(o.c, "action.copyCode")
      await flush()
      await new Promise((done) => setTimeout(done, 0))
      expect(failures).toEqual([])
    } finally {
      window.removeEventListener("error", onError)
      window.removeEventListener("unhandledrejection", onError)
      process.off("unhandledRejection", onRejection)
    }
  })

  // Рядок показує відмову запису поза карткою, а стан власної спроби чернетки
  // називає `label` картки.
  async function behindForeignRefusal() {
    const o = await opened()
    o.wire.replies.push(
      failedWrite({ code: "command.busy", fate: "not_applied" })
    )
    act(
      () =>
        void writerOf(o.runtime).update(
          TASK,
          K,
          { notes: "other" },
          { expectedVersion: versionOf(o) }
        )
    )
    await flush()
    expect(card(o.c).getAttribute("data-state")).toBe("failed")
    type(o.c, "title", "mine")
    return o
  }

  it("власна спроба в дорозі за відмови поза карткою — «Saving…»", async () => {
    const o = await behindForeignRefusal()
    o.wire.hold = true
    click(o.c, "action.save")
    await flush()
    expect(card(o.c).getAttribute("data-state")).toBe("failed")
    expect(draftState(o.c)).toBe("saving")
    expect(status(o.c)).toBe(text("state.pending"))
  })

  it("власна спроба без відповіді за відмови поза карткою — unknown", async () => {
    const o = await behindForeignRefusal()
    o.wire.replies.push(new Error("network"))
    click(o.c, "action.save")
    await flush()
    expect(card(o.c).getAttribute("data-state")).toBe("failed")
    expect(draftState(o.c)).toBe("unknown")
    expect(status(o.c)).toBe("")
    expect(reason(o.c)).toBe(text("outcome.fateUnknown"))
  })

  it("помилка читання — текст, код лише в data-error, кнопка поза живим регіоном", async () => {
    withClipboard()
    const o = await opened({
      adapter: (fake) => ({
        capabilities: fake.adapter.capabilities,
        async read(items) {
          const answer = await fake.adapter.read(items)
          return {
            ...answer,
            items: answer.items.map(() => ({
              ok: false as const,
              error: { code: "command.unavailable" as const },
            })),
          }
        },
      }),
    })
    const node = o.c.querySelector("[data-error]")!
    expect(node.getAttribute("data-error")).toBe("command.unavailable")
    expect(status(o.c)).toBe(text("outcome.tryAgain"))
    expectNoCode(o.c, "command.unavailable")
    await act(async () => click(o.c, "action.copyCode"))
    expect(writeText).toHaveBeenCalledExactlyOnceWith("command.unavailable")
  })

  const titled: ClientCatalog["objects"] = OBJECTS.map((object, i) =>
    i !== 0
      ? object
      : {
          ...object,
          attributes: object.attributes.map((a) =>
            a.name === "title" ? { ...a, title: { uk: "Назва" } } : a
          ),
          tabularSections: object.tabularSections.map((s) => ({
            ...s,
            attributes: s.attributes.map((a) =>
              a.name === "qty" ? { ...a, title: { en: "Quantity" } } : a
            ),
          })),
        }
  )

  it("підпис поля й колонки ТЧ — translate, інакше title, інакше ім'я", async () => {
    const label = (o: Opened, name: string) =>
      slot(o.c, name).querySelector("label")?.textContent
    const headers = (o: Opened) =>
      [
        ...o.c.querySelectorAll(
          '[data-section="lines"] .simetra-card__column-title'
        ),
      ].map((th) => th.textContent)
    const own = await opened({ objects: titled, messages: { locale: "uk" } })
    expect(label(own, "title")).toBe("Назва")
    expect(label(own, "notes")).toBe("notes")
    expect(headers(own)).toContain("Quantity")
    const names = (o: Opened) =>
      [...o.c.querySelectorAll("h1, h2")].map((h) => h.textContent)
    // Представлення в записі каталогу немає, тож картка каже «Без назви».
    expect(names(own)).toEqual([`Task ${uk["card.unnamed"]}`, "lines"])
    expect(button(own.c, "action.save")).toBeUndefined()
    expect(own.c.textContent).toContain(uk["action.save"])
    cleanup()
    const keys: Record<string, string> = {
      [`catalog.${TASK}`]: "Задача",
      [`catalog.${TASK}.title`]: "Тема",
      [`catalog.${TASK}.lines`]: "Рядки",
      [`catalog.${TASK}.lines.qty`]: "Штук",
    }
    const app = await opened({
      objects: titled,
      messages: { locale: "uk", translate: (k) => keys[k] ?? k },
    })
    expect(label(app, "title")).toBe("Тема")
    expect(label(app, "notes")).toBe("notes")
    expect(headers(app)).toContain("Штук")
    expect(names(app)).toEqual([`Задача ${uk["card.unnamed"]}`, "Рядки"])
  })
})

describe("CardHost — сторож виходу", () => {
  it("«Скасувати» з уведеним питає; «Лишитися» береже все, без уведеного питання немає", async () => {
    const o = await opened()
    type(o.c, "title", "mine")
    click(o.c, "action.cancel")
    expect(question()?.textContent).toContain(text("discard.title"))
    expect(input(o.c, "title")?.value).toBe("mine")
    answer(text("exit.stay"))
    expect(question()).toBeNull()
    expect(input(o.c, "title")?.value).toBe("mine")
    click(o.c, "action.cancel")
    confirmDiscard()
    expect(input(o.c, "title")?.value).toBe("t1")
    expect(question()).toBeNull()
    expect(button(o.c, "action.cancel")).toBeUndefined()
  })

  const guardOf = (o: Opened) => o.guards.at(-1)!
  /** Asks the guard as the adapter does; `moved` is the repeated move. */
  function leave(o: Opened, by: ExitBy = "link") {
    const moved = vi.fn()
    let answer: "leave" | "stay" | undefined
    act(() => void (answer = guardOf(o).inApp(moved, by)))
    return { moved, answer }
  }
  /** A card whose own save waits for the answer of the server. */
  async function saving(o: Opened) {
    type(o.c, "title", "mine")
    o.wire.hold = true
    click(o.c, "action.save")
    await flush()
    expect(draftState(o.c)).toBe("saving")
  }
  const answered = async (o: Opened) => {
    act(() => o.wire.release())
    await flush()
  }

  it("чиста картка відпускає; з правкою — питання, фокус на «Лишитися»", async () => {
    const o = await opened()
    expect(leave(o)).toMatchObject({ answer: "leave" })
    expect(guardOf(o).unload()).toBe(false)
    type(o.c, "title", "mine")
    const { answer, moved } = leave(o)
    expect(answer).toBe("stay")
    expect(guardOf(o).unload()).toBe(true)
    expect(question()?.textContent).toContain(text("exit.title"))
    await settleFocus()
    expect(document.activeElement).toBe(button(question()!, "exit.stay"))
    expect(moved).not.toHaveBeenCalled()
  })

  it("сторож один на картку: кадри його не міняють", async () => {
    const o = await opened()
    type(o.c, "title", "mine")
    type(o.c, "title", "mine too")
    leave(o)
    expect(o.guards.length).toBeGreaterThan(2)
    expect(new Set(o.guards).size).toBe(1)
  })

  it.each<[string, () => void]>([
    ["«Лишитися»", () => answer(text("exit.stay"))],
    ["Esc", pressEscape],
  ])(
    "%s — картка лишається, фокус там, де був; збереження її не закриває",
    async (_, stay) => {
      const o = await opened()
      type(o.c, "title", "mine")
      input(o.c, "title")!.focus()
      const { moved } = leave(o)
      stay()
      expect(question()).toBeNull()
      await settleFocus()
      expect(document.activeElement).toBe(input(o.c, "title"))
      click(o.c, "action.save")
      await flush()
      expect(draftState(o.c)).toBe("idle")
      expect(o.blocks.at(-1)).toBe(false)
      expect(moved).not.toHaveBeenCalled()
    }
  )

  it("повторний Esc — питання зникло, наступний перехід питає знову", async () => {
    const o = await opened()
    type(o.c, "title", "mine")
    leave(o)
    pressEscape()
    pressEscape()
    await settleFocus()
    expect(question()).toBeNull()
    leave(o)
    expect(question()).not.toBeNull()
  })

  it.each<ExitBy>(["link", "history"])(
    "«Вийти» повторює останній зупинений перехід один раз (%s)",
    async (by) => {
      const o = await opened()
      type(o.c, "title", "mine")
      const first = leave(o)
      const last = leave(o, by)
      answer(text("exit.leave"))
      expect(question()).toBeNull()
      expect(last.moved).toHaveBeenCalledTimes(1)
      act(() => o.unmount())
      expect(last.moved).toHaveBeenCalledTimes(1)
      expect(first.moved).not.toHaveBeenCalled()
    }
  )

  it.each<[ExitBy, number]>([
    ["link", 1],
    ["history", 0],
  ])(
    "під час збереження — без питання; після успіху %s повторено %i раз",
    async (by, times) => {
      const o = await opened()
      await saving(o)
      const { answer, moved } = leave(o, by)
      expect(answer).toBe("stay")
      expect(question()).toBeNull()
      expect(guardOf(o).unload()).toBe(true)
      expect(moved).not.toHaveBeenCalled()
      await answered(o)
      expect(moved).toHaveBeenCalledTimes(times)
      expect(question()).toBeNull()
    }
  )

  it("відмова збереження після зупинки — питання; без відповіді ніхто не виходить", async () => {
    const o = await opened()
    await saving(o)
    const { moved } = leave(o)
    o.wire.replies.push(
      failedWrite({ code: "command.busy", fate: "not_applied" })
    )
    await answered(o)
    expect(draftState(o.c)).toBe("failed")
    expect(question()).not.toBeNull()
    expect(moved).not.toHaveBeenCalled()
  })

  it("правка після посилання — питання вже під час збереження", async () => {
    const o = await opened()
    await saving(o)
    type(o.c, "title", "later")
    leave(o)
    expect(question()).not.toBeNull()
  })

  it("правка й перехід тієї самої події — питання, кадру ще не було", async () => {
    const o = await opened()
    const moved = vi.fn()
    act(() => {
      fireEvent.change(input(o.c, "title")!, { target: { value: "mine" } })
      expect(guardOf(o).inApp(moved, "link")).toBe("stay")
    })
    expect(question()).not.toBeNull()
  })

  it("«Зберегти» й перехід тієї самої події — чекає, а не питає; вихід після успіху", async () => {
    const o = await opened()
    type(o.c, "title", "mine")
    o.wire.hold = true
    const moved = vi.fn()
    act(() => {
      fireEvent.click(button(o.c, "action.save")!)
      expect(guardOf(o).inApp(moved, "link")).toBe("stay")
    })
    expect(question()).toBeNull()
    await answered(o)
    expect(moved).toHaveBeenCalledTimes(1)
  })

  it("#807: перемонтована картка з відмовою журналу питає; «Скасувати» відпускає", async () => {
    const o = await opened()
    seed(o.fake, 2, 2)
    await reach(o, "failed", "host")
    o.reopen(key(2))
    await flush()
    expect(leave(o).answer).toBe("leave")
    o.reopen(K)
    await flush()
    expect(draftState(o.c)).toBe("failed")
    expect(guardOf(o).unload()).toBe(true)
    expect(leave(o).answer).toBe("stay")
    expect(question()).not.toBeNull()
    answer(text("exit.stay"))
    click(o.c, "action.cancel")
    confirmDiscard()
    await flush()
    expect(leave(o).answer).toBe("leave")
  })

  /** Записи звуться своїм `title`. */
  const named = OBJECTS.map((object) => ({
    ...object,
    rights: catalogRights(),
    ...(object.id === task.id && {
      presentation: { attribute: "title" },
    }),
  }))
  /** Перший рядок тексту питання: про яку картку мова. */
  const subject = () =>
    question()?.querySelector(".simetra-dialog__subject")?.textContent

  it("питання про вихід і про скидання називають об'єкт і запис", async () => {
    const o = await opened({ objects: named })
    type(o.c, "notes", "mine")
    leave(o)
    expect(subject()).toBe("Task: t1")
    // Диктор читає назву разом із текстом: вона в описі вікна.
    const description = question()!.getAttribute("aria-describedby")!
    expect(document.getElementById(description)?.textContent).toBe(
      `Task: t1 ${text("exit.text")}`
    )
    answer(text("exit.stay"))
    click(o.c, "action.cancel")
    expect(question()?.textContent).toContain(text("discard.title"))
    expect(subject()).toBe("Task: t1")
  })

  it("hidden за відкритого питання — питання лишається й значень не називає", async () => {
    const o = await opened({ objects: named })
    type(o.c, "notes", "secret")
    leave(o)
    expect(subject()).toBe("Task: t1")
    await act(() => o.events.rightsNarrowed({ hold: true }))
    expect(draftState(o.c)).toBe("hidden")
    expect(subject()).toBe("Task")
    // Разом із порталом питання.
    expect(document.body.innerHTML).not.toContain("secret")
    expect(document.body.textContent).not.toContain("t1")
    expect(leave(o).answer).toBe("stay")
  })

  it("removed за відкритого питання — питання закрито, зупинене посилання пішло", async () => {
    const o = await opened()
    type(o.c, "title", "mine")
    const { moved } = leave(o)
    await act(() => o.events.rowRemoved(TASK, K))
    await flush()
    expect(question()).toBeNull()
    expect(moved).toHaveBeenCalledTimes(1)
  })

  // Рантайм, закритий сам, дає кадр `purged` тій самій картці; заміна в
  // тримачі — розмонтування.
  const CLOSINGS: [string, (o: Opened) => void][] = [
    ["кадр purged", (o) => o.runtime.dispose()],
    ["розмонтування", (o) => o.holder.replace(undefined, "signed-out")],
  ]
  describe.each(CLOSINGS)("закриття картки: %s", (_, close) => {
    it.each<ExitBy>(["link", "history"])(
      "показаний перехід забуто (%s)",
      async (by) => {
        const o = await opened()
        type(o.c, "title", "mine")
        const { moved } = leave(o, by)
        expect(question()).not.toBeNull()
        act(() => close(o))
        expect(draftState(o.c)).toBe("purged")
        expect(question()).toBeNull()
        act(() => o.unmount())
        expect(moved).not.toHaveBeenCalled()
      }
    )

    // Рантайм уже закрито, правки скинуто: втрачати нічого, а зупинений
    // перехід на вхід ніхто б не повторив.
    it.each<ExitBy>(["link", "history"])(
      "перехід у тому самому такті, до кадру, проходить одразу (%s)",
      async (by) => {
        const o = await opened()
        type(o.c, "title", "mine")
        const moved = vi.fn()
        act(() => {
          close(o)
          expect(guardOf(o).unload()).toBe(false)
          expect(guardOf(o).inApp(moved, by)).toBe("leave")
        })
        expect(draftState(o.c)).toBe("purged")
        expect(question()).toBeNull()
        expect(moved).not.toHaveBeenCalled()
      }
    )
  })

  it("запис поза чернеткою й вихід тієї самої події — чекає без питання; вихід після успіху", async () => {
    const o = await opened()
    o.wire.hold = true
    const moved = vi.fn()
    act(() => {
      writerOf(o.runtime).update(
        TASK,
        K,
        { notes: "x" },
        { expectedVersion: versionOf(o) }
      )
      expect(guardOf(o).unload()).toBe(true)
      expect(guardOf(o).inApp(moved, "link")).toBe("stay")
    })
    expect(question()).toBeNull()
    await answered(o)
    expect(moved).toHaveBeenCalledTimes(1)
  })

  it("пропущений перехід забуває зупинений, а не повторює його слідом", async () => {
    const o = await opened()
    type(o.c, "title", "mine")
    const stopped = leave(o)
    // Правки вже скинуто, а кадру без них ще немає: новий перехід проходить.
    act(() => {
      o.holder.replace(undefined, "signed-out")
      expect(guardOf(o).inApp(vi.fn(), "link")).toBe("leave")
    })
    act(() => o.unmount())
    expect(stopped.moved).not.toHaveBeenCalled()
  })

  it("сторож розмонтованої картки відпускає перехід, який тримав хтось інший", async () => {
    const o = await opened()
    type(o.c, "title", "mine")
    const guard = guardOf(o)
    act(() => o.unmount())
    expect(guard.inApp(vi.fn(), "link")).toBe("leave")
  })
})

describe("текст із переносами рядка", () => {
  const TITLE = "one\r\ntwo"
  // Мішані переноси: імпорт склеїв тексти з різних систем.
  const NOTES = "a\r\nb\nc\rd"
  const broken = async () => {
    const o = await opened()
    await foreignChange(o, { title: TITLE, notes: NOTES })
    expect(input(o.c, "title")!.tagName).toBe("TEXTAREA")
    return o
  }

  it("правка іншої частини лишає кожен перенос, яким він був", async () => {
    const o = await broken()
    type(o.c, "title", "one\ntwo!")
    type(o.c, "notes", "a\nb\nc\nd!")
    click(o.c, "action.save")
    await flush()
    expect(o.fake.row(TASK, K)!.values).toMatchObject({
      title: `${TITLE}!`,
      notes: `${NOTES}!`,
    })
  })

  it("не торкнуте поле не йде на сервер; правка туди й назад дає рівно початкове", async () => {
    const o = await broken()
    type(o.c, "notes", "a\nb\nc\ndx")
    type(o.c, "notes", "a\nb\nc\nd")
    click(o.c, "action.save")
    await flush()
    expect(runs(o).map(({ values }) => values)).toEqual([{ notes: NOTES }])
    expect(o.fake.row(TASK, K)!.values).toMatchObject({ title: TITLE })
  })
})
