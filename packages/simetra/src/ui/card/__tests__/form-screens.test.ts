// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { createElement, type ReactElement } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { DataRuntime } from "simetra/data"
import { DataRuntimeProvider } from "simetra/data/react"
import type { ClientCatalog } from "simetra/model"
import { en, type MessageKey } from "simetra/ui/model"
import { failedWrite } from "../../../data/__tests__/support"
import { createRuntimeHolder } from "../../../data/runtime/holder"
import {
  OBJECTS,
  S,
  TASK,
  key,
  seed,
  settle,
  task,
} from "../../../data/store/__tests__/core-support"
import {
  grant,
  readRow,
  snapshotOf,
} from "../../../data/store/__tests__/rights-support"
import { createFakeSource } from "../../../data/store/testing/fake-source"
import { serverEvents } from "../../../data/store/testing/server-events"
import {
  createTestRuntime,
  testCatalog,
} from "../../../data/store/testing/test-runtime"
import { CommandFailure } from "../../../model/runtime"
import { catalogRights } from "../../../model/runtime/__tests__/entries"
import { CatalogProvider } from "../../catalog"
import { MessagesProvider } from "../../messages"
import { NavigationProvider } from "../../navigation"
import { confirmDiscard } from "../../__tests__/dialog.support"
import { SelectedScopeProvider } from "../../selected-scope"
import { CardHost } from "../card-host"
import { NewCardHost } from "../new-card-host"
import { openOwnNewScreen, openOwnScreen } from "./own-screen"

// Один набір сценаріїв форми над двома екранами: стандартною карткою й власним
// екраном застосунку. Оракул спільний — `run` на дроті й рядок сервера; з
// екрана береться лише те, що видно людині. Новий екран — новий рядок SCREENS.

const K = key(1)
const EPOCH = "e".repeat(64)

type Action = "save" | "cancel" | "takeServer" | "transfer" | "retry"

/** Екран очима людини. */
interface Screen {
  /** Значення в полі; `undefined` — поля не видно. */
  value(field: string): unknown
  /** Серверне значення поруч із введеним; `undefined` — не показано. */
  server(field: string): unknown
  type(field: string, value: string): void
  /** Дії, які екран зараз дає натиснути. */
  offers(): readonly Action[]
  press(action: Action): void
}

type Open = (runtime: DataRuntime, catalog: ClientCatalog) => Screen

const overForm = ({
  frame,
  save,
  close,
}: ReturnType<typeof openOwnScreen>): Screen => {
  closes.push(close)
  const actions = (): Record<Action, (() => boolean) | undefined> => {
    const { state, canSave, cancel, transfer, retry } = frame()
    return {
      save: canSave ? save : undefined,
      cancel: state === "conflict" ? undefined : cancel,
      takeServer: state === "conflict" ? cancel : undefined,
      transfer,
      retry,
    }
  }
  return {
    value: (field) => frame().values[field],
    server: (field) => {
      const { serverRead, edited, shown } = frame()
      if (!serverRead || !edited.has(field)) return undefined
      // Застаріле значення — не те, що зараз на сервері.
      return shown?.staleFields.includes(field)
        ? undefined
        : shown?.values[field]
    },
    type: (field, value) =>
      expect(frame().change([{ field, value }])).toEqual(["ok"]),
    offers: () => ACTIONS.filter((name) => actions()[name] !== undefined),
    press: (name) => expect(actions()[name]?.()).toBe(true),
  }
}

const ownScreen: Open = (runtime, catalog) =>
  overForm(
    openOwnScreen(
      runtime,
      catalog.objects.find(({ id }) => id === task.id)!,
      K
    )
  )
const ownNewScreen: Open = (runtime, catalog) =>
  overForm(
    openOwnNewScreen(
      runtime,
      catalog.objects.find(({ id }) => id === task.id)!,
      S
    )
  )

const LABELS: Record<Action, MessageKey> = {
  save: "action.save",
  cancel: "action.cancel",
  takeServer: "action.takeServer",
  transfer: "action.transfer",
  retry: "action.retry",
}
const ACTIONS = Object.keys(LABELS) as Action[]

const overHost =
  (host: ReactElement): Open =>
  (runtime, catalog) => {
    const { container } = render(
      createElement(
        MessagesProvider,
        { locale: "en" },
        createElement(
          CatalogProvider,
          { catalog },
          createElement(
            NavigationProvider,
            {
              adapter: {
                openCard: vi.fn(),
                list: vi.fn(),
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
              createElement(SelectedScopeProvider, { value: { org: S } }, host)
            )
          )
        )
      )
    )
    const input = (field: string) =>
      container.querySelector<HTMLInputElement>(`[data-field="${field}"]`)
    const button = (name: Action) =>
      [...container.querySelectorAll("button")].find(
        (b) =>
          b.textContent === en[LABELS[name]] &&
          b.getAttribute("aria-disabled") !== "true"
      )
    return {
      value: (field) => input(field)?.value,
      server: (field) =>
        container.querySelector(`[data-server="${field}"]`)?.textContent ??
        undefined,
      type: (field, value) =>
        act(() => void fireEvent.change(input(field)!, { target: { value } })),
      offers: () => ACTIONS.filter((name) => button(name) !== undefined),
      press: (name) => {
        expect(button(name), name).toBeDefined()
        act(() => void fireEvent.click(button(name)!))
        // Картка питає; власний екран вирішує про це сам.
        if (name === "cancel" || name === "takeServer") confirmDiscard()
      },
    }
  }

const cardScreen = overHost(createElement(CardHost, { object: TASK, id: K }))
const newCardScreen = overHost(createElement(NewCardHost, { object: TASK }))

const NEW_SCREENS: [string, Open][] = [
  ["стандартна картка", newCardScreen],
  ["власний екран", ownNewScreen],
]
const SCREENS: [string, Open][] = [
  ["стандартна картка", cardScreen],
  ["власний екран", ownScreen],
]

const closes: (() => void)[] = []
const runtimes: DataRuntime[] = []
afterEach(() => {
  cleanup()
  for (const close of closes.splice(0)) close()
  for (const runtime of runtimes.splice(0)) runtime.dispose()
})

const flush = () => act(async () => void (await settle()))

async function opened(open: Open, screens = 1, title = "t1") {
  const objects = OBJECTS.map((o) => ({
    ...o,
    rights: catalogRights({
      actions: [
        { action: "read", extents: [{ form: "any" }] },
        { action: "create", extents: [{ form: "any" }] },
      ],
    }),
  }))
  const fake = createFakeSource({ objects, epoch: EPOCH })
  grant(fake, snapshotOf([readRow(S), readRow(S, { action: "create" })]))
  seed(fake, 1, 1)
  const made = createTestRuntime({
    fake,
    catalog: testCatalog(objects),
    // Збійне читання картка повторює за десяту частку інтервалу.
    limits: { revalidateIntervalMs: 2_000 },
  })
  runtimes.push(made.runtime)
  const all = Array.from({ length: screens }, () =>
    open(made.runtime, made.catalog)
  )
  await flush()
  for (const screen of all) expect(screen.value("title") ?? "").toBe(title)
  const events = serverEvents(made.runtime)
  return {
    all,
    fake,
    screen: all[0]!,
    wire: made.wire,
    runtime: made.runtime,
    events,
    /** Значення кожного `run`, що пішов на сервер. */
    runs: () =>
      made.wire.calls.flatMap(({ request }) =>
        request.type === "run"
          ? [(request.operation as { values: unknown }).values]
          : []
      ),
    server: () => fake.row(TASK, K)!.values as Record<string, unknown>,
    async foreign(values: Record<string, unknown>) {
      await act(() => events.foreignChange(TASK, K, values))
      await flush()
    },
  }
}

/** Конфлікт, у якому людина бачить обидва значення. */
async function conflicted(open: Open) {
  const o = await opened(open)
  o.screen.type("title", "mine")
  await o.foreign({ title: "theirs" })
  o.screen.press("save")
  await flush()
  expect(o.runs()).toHaveLength(1)
  expect(o.server()).toMatchObject({ title: "theirs" })
  expect(o.screen.value("title")).toBe("mine")
  expect(o.screen.server("title")).toBe("theirs")
  return o
}

describe.each(SCREENS)("форма наявного рядка: %s", (_, open) => {
  it("«Зберегти» шле лише змінене одним записом; без правок його немає", async () => {
    const o = await opened(open)
    expect(o.screen.offers()).toEqual([])
    o.screen.type("title", "mine")
    expect(o.screen.offers()).toEqual(["save", "cancel"])
    o.screen.press("save")
    await flush()
    expect(o.runs()).toEqual([{ title: "mine" }])
    expect(o.server()).toMatchObject({ title: "mine", notes: "body 1" })
    expect(o.screen.value("title")).toBe("mine")
    expect(o.screen.offers()).toEqual([])
  })

  it("«Скасувати» повертає значення сервера й нічого не пише", async () => {
    const o = await opened(open)
    o.screen.type("title", "mine")
    o.screen.press("cancel")
    await flush()
    expect(o.screen.value("title")).toBe("t1")
    expect(o.runs()).toEqual([])
  })

  it("конфлікт, «Перенести мої зміни»: запису немає, далі «Зберегти» пише рівно раз", async () => {
    const o = await conflicted(open)
    o.screen.press("transfer")
    await flush()
    expect(o.runs()).toHaveLength(1)
    expect(o.server()).toMatchObject({ title: "theirs" })
    expect(o.screen.value("title")).toBe("mine")
    o.screen.press("save")
    await flush()
    expect(o.runs()).toHaveLength(2)
    expect(o.server()).toMatchObject({ title: "mine" })
  })

  it("перенести можна лише тоді, коли серверне значення стоїть біля кожного зміненого поля", async () => {
    const o = await opened(open)
    o.screen.type("title", "mine")
    o.screen.type("notes", "my notes")
    await o.foreign({ title: "theirs", notes: "their notes" })
    o.screen.press("save")
    await flush()
    expect(o.screen.server("title")).toBe("theirs")
    expect(o.screen.server("notes")).toBe("their notes")
    expect(o.screen.offers()).toContain("transfer")
    // Новіша шапка вже тут, а довге поле ще читається.
    await act(() =>
      o.events.fieldStale(TASK, K, { title: "newer", notes: "newer notes" })
    )
    expect(o.screen.server("title")).toBe("newer")
    expect(o.screen.server("notes")).toBeUndefined()
    expect(o.screen.offers()).not.toContain("transfer")
    await act(async () => {
      await o.events.release()
      await vi.waitFor(
        () => expect(o.screen.server("notes")).toBe("newer notes"),
        10_000
      )
    })
    expect(o.screen.value("notes")).toBe("my notes")
    expect(o.screen.offers()).toContain("transfer")
  })

  it("конфлікт, «Взяти серверне»: правок немає, чуже значення ціле", async () => {
    const o = await conflicted(open)
    o.screen.press("takeServer")
    await flush()
    expect(o.screen.value("title")).toBe("theirs")
    expect(o.screen.offers()).toEqual([])
    expect(o.runs()).toHaveLength(1)
    expect(o.server()).toMatchObject({ title: "theirs" })
  })

  it("відмова: «Повторити» немає, «Зберегти» шле поточні значення", async () => {
    const o = await opened(open)
    o.screen.type("title", "first")
    o.wire.replies.push(
      failedWrite({ code: "command.busy", fate: "not_applied" })
    )
    o.screen.press("save")
    await flush()
    expect(o.screen.value("title")).toBe("first")
    expect(o.screen.offers()).toEqual(["save", "cancel"])
    o.screen.type("title", "second")
    o.screen.press("save")
    await flush()
    expect(o.runs()).toEqual([{ title: "first" }, { title: "second" }])
    expect(o.server()).toMatchObject({ title: "second" })
  })

  it("правка під час збереження лишається в полі й іде наступним записом", async () => {
    const o = await opened(open)
    o.screen.type("title", "first")
    o.wire.hold = true
    o.screen.press("save")
    await flush()
    expect(o.runs()).toHaveLength(1)
    o.screen.type("title", "second")
    act(() => o.wire.release())
    await flush()
    expect(o.server()).toMatchObject({ title: "first" })
    expect(o.screen.value("title")).toBe("second")
    o.screen.press("save")
    await flush()
    expect(o.server()).toMatchObject({ title: "second" })
  })

  it("доступ звужено: значень не видно; повернувся — введене на місці", async () => {
    const o = await opened(open)
    o.screen.type("title", "mine")
    await act(() => o.events.rightsNarrowed({ hold: true }))
    await flush()
    expect(o.screen.value("title")).toBeUndefined()
    expect(o.screen.offers()).not.toContain("save")
    await act(() => o.events.release())
    await flush()
    expect(o.screen.value("title")).toBe("mine")
  })

  it("доступ забрано: введене зникло й на сервер не пішло", async () => {
    const o = await opened(open)
    o.screen.type("title", "mine")
    await act(async () => void (await o.events.accessLost()))
    await flush()
    expect(o.screen.value("title")).toBeUndefined()
    expect(o.screen.offers()).toEqual([])
    expect(o.runs()).toEqual([])
  })

  it("два екрани одного рядка: друге збереження чужої правки не затирає", async () => {
    const o = await opened(open, 2)
    const [a, b] = o.all as [Screen, Screen]
    a.type("title", "from a")
    b.type("notes", "from b")
    a.press("save")
    await flush()
    b.press("save")
    await flush()
    expect(o.runs()).toHaveLength(2)
    expect(o.server()).toMatchObject({ title: "from a", notes: "body 1" })
    expect(b.value("notes")).toBe("from b")
    expect(b.offers()).toContain("transfer")
  })
})

describe.each(NEW_SCREENS)("форма нового запису: %s", (_, open) => {
  async function started() {
    const o = await opened(open, 1, "")
    const served = o.fake.server.run.bind(o.fake.server)
    let lost = false
    o.fake.server.run = async (request) => {
      const { operation } = request as unknown as {
        operation: { values: object }
      }
      // Поле, якого не дали, база заповнює сама; фейк колонок не знає.
      Object.assign(operation, { values: { notes: null, ...operation.values } })
      const answer = await served(request)
      if (!lost) return answer
      lost = false
      throw new CommandFailure({ code: "command.unavailable", fate: "unknown" })
    }
    /** Ключі всіх спроб створення. */
    const keys = () =>
      o.wire.calls.flatMap(({ request }) =>
        request.type === "run" ? [(request.operation as { id: string }).id] : []
      )
    return {
      ...o,
      keys,
      loseAnswer: () => void (lost = true),
      row: () => o.fake.row(TASK, keys()[0]!)?.values,
    }
  }

  it("«Зберегти» створює один рядок, і форма показує його", async () => {
    const o = await started()
    o.screen.type("title", "mine")
    expect(o.screen.offers()).toEqual(["save", "cancel"])
    o.screen.press("save")
    await flush()
    expect(o.keys()).toHaveLength(1)
    expect(o.row()).toMatchObject({ title: "mine" })
    expect(o.screen.value("title")).toBe("mine")
  })

  it("відповідь загублено, поле змінено: різницю видно, другого рядка немає", async () => {
    const o = await started()
    o.screen.type("title", "mine")
    o.loseAnswer()
    o.wire.hold = true
    o.screen.press("save")
    o.screen.type("title", "later")
    await flush()
    act(() => o.wire.release())
    await flush()
    expect(o.screen.value("title")).toBe("later")
    expect(o.screen.server("title")).toBe("mine")
    o.screen.press("transfer")
    await flush()
    expect(o.keys()).toHaveLength(1)
    o.screen.press("save")
    await flush()
    expect(new Set(o.keys()).size).toBe(1)
    expect(o.row()).toMatchObject({ title: "later" })
  })

  it("відмова: введене ціле, «Зберегти» шле той самий ключ", async () => {
    const o = await started()
    o.screen.type("title", "mine")
    o.wire.replies.push(
      failedWrite({ code: "command.busy", fate: "not_applied" })
    )
    o.screen.press("save")
    await flush()
    expect(o.screen.value("title")).toBe("mine")
    o.screen.press("save")
    await flush()
    expect(new Set(o.keys()).size).toBe(1)
    expect(o.keys()).toHaveLength(2)
    expect(o.row()).toMatchObject({ title: "mine" })
  })
})
