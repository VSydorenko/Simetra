// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { createElement, StrictMode } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { writerOf, type DataRuntime } from "simetra/data"
import { DataRuntimeProvider } from "simetra/data/react"
import type { CatalogEntry, CommandError, RightsSnapshot } from "simetra/model"
import { en, type FormController, type MessageKey } from "simetra/ui/model"
import { failedWrite } from "../../../data/__tests__/support"
import { createRuntimeHolder } from "../../../data/runtime/holder"
import {
  OBJECTS,
  S,
  TASK,
  isCard,
  key,
  org,
  seed,
  settle,
  task,
} from "../../../data/store/__tests__/core-support"
import {
  T,
  grant,
  readRow,
  snapshotOf,
} from "../../../data/store/__tests__/rights-support"
import { createFakeSource } from "../../../data/store/testing/fake-source"
import {
  createTestRuntime,
  testCatalog,
} from "../../../data/store/testing/test-runtime"
import { CommandFailure } from "../../../model/runtime"
import { catalogRights } from "../../../model/runtime/__tests__/entries"
import { CatalogProvider } from "../../catalog"
import { MessagesProvider } from "../../messages"
import { NavigationProvider, type ExitGuard } from "../../navigation"
import { SelectedScopeProvider, type SelectedScope } from "../../selected-scope"
import { documentServer } from "../../model/__tests__/document-server"
import { stubDialog } from "../../__tests__/dialog-stub"
import { NewCardHost } from "../new-card-host"

// Екран нового запису над справжнім ядром. Правила форми судять тести
// контролера; тут — що бачить людина, у який скоуп іде запис і коли міняється
// адреса. Оракул запису — `run` на дроті й рядок сервера.

const CREATE_RIGHTS = catalogRights({
  actions: [
    { action: "read", extents: [{ form: "any" }] },
    { action: "create", extents: [{ form: "any" }] },
  ],
})
const LOST: CommandError = { code: "command.unavailable", fate: "unknown" }

// Хук справжній: тест лише бере його контролер, бо полів для рядків ТЧ на
// екрані ще немає.
let form: FormController | undefined
vi.mock("../use-new-card-form", async (importOriginal) => {
  const real = await importOriginal<typeof import("../use-new-card-form")>()
  return {
    useNewCardForm: (input: Parameters<typeof real.useNewCardForm>[0]) => {
      const made = real.useNewCardForm(input)
      form = made.form
      return made
    },
  }
})

stubDialog()

const REPLACE = {
  replace: true,
  still: expect.any(Function) as () => boolean,
}
const runtimes: DataRuntime[] = []
afterEach(() => {
  cleanup()
  for (const runtime of runtimes.splice(0)) runtime.dispose()
  vi.restoreAllMocks()
})
const flush = () => act(async () => void (await settle()))

async function opened(
  options: {
    entry?: Partial<CatalogEntry>
    scope?: SelectedScope
    object?: string
    strict?: boolean
    /** Знімок прав людини; без нього прав не судимо. */
    rights?: RightsSnapshot
    /** Читання прав стоїть, доки тест його не відпустить. */
    holdRights?: boolean
  } = {}
) {
  const { rights } = options
  const objects = OBJECTS.map((plain) => ({
    ...plain,
    ...(rights === undefined ? {} : { rights: CREATE_RIGHTS }),
  })).map((o) =>
    o.id === task.id
      ? { ...o, ...options.entry }
      : { ...o, rootCreate: true as const }
  )
  const fake = createFakeSource({ objects, epoch: "e".repeat(64) })
  seed(fake, 1, 1)
  if (rights !== undefined) grant(fake, rights)
  if (options.holdRights === true) fake.holdRights = true
  const catalog = testCatalog(objects)
  const made = createTestRuntime({ fake, catalog })
  runtimes.push(made.runtime)
  const server = documentServer(made, TASK)
  const { run } = fake.server
  // Людина прийшла зі списку: епоху версій сесія вже знає.
  const release = made.runtime.preload({
    kind: "card",
    object: TASK,
    key: key(1),
  })
  await settle()
  void release
  const holder = createRuntimeHolder(made.runtime)
  const openCard = vi.fn()
  const openList = vi.fn()
  const guards: ExitGuard[] = []
  const tree = (scope: SelectedScope) => {
    const body = createElement(
      MessagesProvider,
      { locale: "en" },
      createElement(
        CatalogProvider,
        { catalog },
        createElement(
          SelectedScopeProvider,
          { value: scope },
          createElement(
            NavigationProvider,
            {
              adapter: {
                openCard,
                openList,
                newCard: () => undefined,
                useExitGuard: (guard: ExitGuard) => void guards.push(guard),
              },
            },
            createElement(
              DataRuntimeProvider,
              { holder },
              createElement(NewCardHost, { object: options.object ?? TASK })
            )
          )
        )
      )
    )
    return options.strict ? createElement(StrictMode, null, body) : body
  }
  const view = render(tree(options.scope ?? { org: S }))
  await flush()
  const c = view.container
  const button = (k: MessageKey) =>
    [...c.querySelectorAll("button")].find((b) => b.textContent === en[k])
  return {
    c,
    fake,
    holder,
    runtime: made.runtime,
    /** Ще один живий рантайм того самого сервера: інший користувач. */
    another: () => {
      const next = createTestRuntime({ fake, catalog })
      runtimes.push(next.runtime)
      return next.runtime
    },
    /** Скоуп, назву якого видно над полями. */
    shownScope: () =>
      c.querySelector<HTMLElement>('[data-region="card-scope"]')?.dataset.scope,
    wire: made.wire,
    server,
    form: () => form!,
    openCard,
    openList,
    run,
    button,
    enabled: (k: MessageKey) =>
      button(k) !== undefined &&
      button(k)!.getAttribute("aria-disabled") !== "true",
    input: (name: string) =>
      c.querySelector<HTMLInputElement>(`[data-field="${name}"]`),
    slots: () =>
      [...c.querySelectorAll<HTMLElement>("[data-field-slot]")].map(
        (slot) => slot.dataset.fieldSlot
      ),
    stage: () =>
      c.querySelector<HTMLElement>('[data-region="card"]')!.dataset.stage,
    status: () => c.querySelector('[data-status="status"]')?.textContent,
    leaves: () => guards.at(-1)!.inApp(() => {}, "link"),
    select: async (scope: SelectedScope) => {
      view.rerender(tree(scope))
      await flush()
    },
    loseAnswer: () =>
      vi.spyOn(fake.server, "run").mockImplementationOnce(async (request) => {
        await run(request)
        throw new CommandFailure(LOST)
      }),
    rightsChanged: async () => {
      made.runtime.resume()
      await settle()
    },
    runs: () =>
      made.wire.calls.flatMap(({ request }) =>
        request.type === "run"
          ? [
              request.operation as {
                action: string
                id: string
                values: Record<string, unknown>
              },
            ]
          : []
      ),
  }
}
type Opened = Awaited<ReturnType<typeof opened>>

const type = (o: Opened, name: string, value: string) =>
  act(() => void fireEvent.change(o.input(name)!, { target: { value } }))
const click = (o: Opened, k: MessageKey) =>
  act(() => void fireEvent.click(o.button(k)!))
const save = async (o: Opened) => {
  click(o, "action.save")
  await flush()
}

describe("NewCardHost — створення", () => {
  it.each([false, true])(
    "ввести, зберегти: один запис у вибраному скоупі, адреса — картка з ключем (StrictMode: %s)",
    async (strict) => {
      const o = await opened({ strict })
      expect(o.stage()).toBe("new")
      expect(o.leaves()).toBe("leave")
      expect(o.c.querySelector('[data-region="card-scope"]')).not.toBeNull()
      // Носій скоупу — не поле форми.
      expect(o.slots()).not.toContain("org")
      type(o, "title", "first")
      expect(o.leaves()).toBe("stay")
      await save(o)
      expect(o.runs()).toMatchObject([
        { action: "create", values: { org_id: S, title: "first" } },
      ])
      const { id } = o.runs()[0]!
      expect(o.fake.row(TASK, id)!.values).toMatchObject({ title: "first" })
      expect(o.openCard).toHaveBeenCalledTimes(1)
      expect(o.openCard).toHaveBeenCalledWith(TASK, id, REPLACE)
    }
  )

  it("подвійне «Зберегти» — один запис", async () => {
    const o = await opened()
    type(o, "title", "first")
    act(() => {
      fireEvent.click(o.button("action.save")!)
      fireEvent.click(o.button("action.save")!)
    })
    await flush()
    expect(o.runs()).toHaveLength(1)
  })

  it("набране під час збереження лишається; адреса чекає другого збереження", async () => {
    const o = await opened()
    type(o, "title", "first")
    o.wire.hold = true
    click(o, "action.save")
    type(o, "title", "second")
    await flush()
    act(() => o.wire.release())
    await flush()
    expect(o.input("title")!.value).toBe("second")
    expect(o.openCard).not.toHaveBeenCalled()
    expect(o.leaves()).toBe("stay")
    await save(o)
    expect(o.runs().map(({ action }) => action)).toEqual(["create", "update"])
    expect(o.fake.row(TASK, o.runs()[0]!.id)!.values).toMatchObject({
      title: "second",
    })
    expect(o.openCard).toHaveBeenCalledTimes(1)
  })

  it("відмова поля: введене на місці, причина під полем; повтор іде з тим самим ключем", async () => {
    const o = await opened()
    type(o, "title", "bad")
    o.wire.replies.push(
      failedWrite({
        code: "command.invalid",
        path: "title",
        pathKind: "attribute",
        fate: "not_applied",
      })
    )
    await save(o)
    expect(o.input("title")!.value).toBe("bad")
    expect(
      o.c.querySelector('[data-field-slot="title"] [data-field-error]')
    ).not.toBeNull()
    type(o, "title", "good")
    await save(o)
    const [a, b] = o.runs()
    expect(b!.id).toBe(a!.id)
    expect(o.fake.row(TASK, a!.id)!.values).toMatchObject({ title: "good" })
  })
})

describe("NewCardHost — порт створення", () => {
  const packets = ({ wire }: Pick<Opened, "wire">) =>
    wire.calls.flatMap(({ request }) =>
      request.type === "run" ? [request.operation] : []
    )

  it.each([
    [TASK, { org: S }, { org: S, title: "first" }],
    ["Catalog.Organization", {}, {}],
  ] as const)(
    "%s без рядків: пакет той самий, що в `create` записувача",
    async (object, scope, values) => {
      const o = await opened({ object, scope })
      if (object === TASK) type(o, "title", "first")
      await save(o)
      const id = o.runs()[0]!.id as string | undefined
      expect(id === undefined).toBe(object !== TASK)
      await act(async () => {
        writerOf(o.runtime).create(
          object,
          values,
          id === undefined ? {} : { key: id }
        )
        await settle()
      })
      const [own, plain, ...rest] = packets(o)
      expect(plain).toBeDefined()
      expect(rest).toEqual([])
      expect(own).toEqual(plain)
      expect(own).not.toHaveProperty("tabularSections")
    }
  )
})

describe("NewCardHost — у чернетці лише рядки ТЧ", () => {
  it("вибраний скоуп змінили: рядок лишається й пишеться зі своїм скоупом", async () => {
    const o = await opened()
    act(() => {
      const added = o
        .form()
        .getState()
        .change([{ section: "lines", type: "add" }])
      expect(added).toEqual(["ok"])
    })
    const { edited, sections } = o.form().getState()
    expect(edited.size).toBe(0)
    const { key: line } = sections.lines!.lines[0]!
    act(() => expect(o.leaves()).toBe("stay"))
    await o.select({ org: T })
    expect(o.shownScope()).toBe(S)
    await save(o)
    expect(o.runs()).toMatchObject([{ values: { org_id: S } }])
    expect(o.server.sent()).toMatchObject([[{ id: line }]])
    expect(o.server.lines()).toMatchObject([{ ref: line }])
    // Рядки записано й прочитано: втрачати нічого, картка стає на місце.
    expect(o.openCard).toHaveBeenCalledWith(TASK, o.runs()[0]!.id, REPLACE)
  })
})

describe("NewCardHost — доки картка запису вантажиться", () => {
  it("набране в цей час лишає форму на місці; після збереження перехід питають знову", async () => {
    const o = await opened()
    type(o, "title", "first")
    await save(o)
    const still = () =>
      (o.openCard.mock.lastCall![2] as { still(): boolean }).still()
    expect(still()).toBe(true)
    const early = (o.openCard.mock.lastCall![2] as { still(): boolean }).still
    type(o, "title", "second")
    expect(early()).toBe(false)
    await save(o)
    expect(o.openCard).toHaveBeenCalledTimes(2)
    expect(still()).toBe(true)
    // Людина пішла сама: пізнє завантаження її не повертає.
    cleanup()
    expect(still()).toBe(false)
  })
})

describe("NewCardHost — наслідок невідомий", () => {
  it("порожню форму збережено, скоуп змінено під час польоту: повтор іде з тим самим ключем", async () => {
    const o = await opened()
    vi.spyOn(o.fake.server, "run").mockImplementationOnce(async () => {
      throw new CommandFailure(LOST)
    })
    o.wire.hold = true
    click(o, "action.save")
    await o.select({ org: T })
    act(() => o.wire.release())
    await flush()
    expect(o.stage()).toBe("new")
    await save(o)
    expect(o.runs()).toHaveLength(2)
    expect(new Set(o.runs().map(({ id }) => id)).size).toBe(1)
  })

  it("корінь скоупу: наслідок сказано і після «Скасувати показ», зберегти вдруге не можна", async () => {
    const o = await opened({ object: "Catalog.Organization", scope: {} })
    o.loseAnswer()
    await save(o)
    expect(o.stage()).toBe("final")
    expect(o.leaves()).toBe("stay")
    expect(o.c.textContent).toContain(en["outcome.fateUnknown"])
    click(o, "action.dismiss")
    expect(o.status()).toBe(en["outcome.fateUnknown"])
    expect(o.button("action.save")).toBeUndefined()
    expect(o.button("action.openList")).toBeDefined()
    expect(o.leaves()).toBe("leave")
    expect(o.runs()).toHaveLength(1)
  })

  it("відповідь загублено: рядок знайдено, запис один", async () => {
    const o = await opened()
    type(o, "title", "first")
    o.loseAnswer()
    await save(o)
    expect(o.runs()).toHaveLength(1)
    expect(o.openCard).toHaveBeenCalledWith(TASK, o.runs()[0]!.id, REPLACE)
  })

  it("доки читання не вдалось: введене видно, зберегти не можна, є «Прочитати ще раз»; вихід питає", async () => {
    const o = await opened()
    type(o, "title", "first")
    o.loseAnswer()
    o.fake.hold = isCard
    await save(o)
    expect(o.stage()).toBe("checking")
    expect(o.input("title")!.value).toBe("first")
    expect(o.button("action.save")).toBeUndefined()
    expect(o.leaves()).toBe("stay")
    for (let i = 0; i < 5 && o.button("action.reread") === undefined; i++) {
      if (o.fake.pending.length > 0)
        act(() => o.fake.take(isCard).fail("command.unavailable"))
      await flush()
    }
    o.fake.hold = undefined
    click(o, "action.reread")
    await flush()
    expect(o.runs()).toHaveLength(1)
    expect(o.openCard).toHaveBeenCalledTimes(1)
  })

  it("чернетку змінено: конфлікт із серверним значенням, «Перенести» нічого не пише", async () => {
    const o = await opened()
    type(o, "title", "first")
    o.loseAnswer()
    o.wire.hold = true
    click(o, "action.save")
    type(o, "title", "second")
    await flush()
    act(() => o.wire.release())
    await flush()
    expect(o.input("title")!.value).toBe("second")
    expect(o.c.querySelector('[data-server="title"]')!.textContent).toBe(
      "first"
    )
    expect(o.openCard).not.toHaveBeenCalled()
    click(o, "action.transfer")
    await flush()
    expect(o.runs()).toHaveLength(1)
    await save(o)
    expect(o.runs()).toHaveLength(2)
    expect(o.openCard).toHaveBeenCalledTimes(1)
  })
})

describe("NewCardHost — поле лише для створення", () => {
  /** `title` пише лише створення; рядок знайдено після другої спроби. */
  async function differs() {
    const o = await opened({
      entry: {
        attributes: task.attributes.map((a) =>
          a.name === "title" ? { ...a, update: false } : a
        ),
      },
    })
    type(o, "title", "A")
    // Перша спроба ще в дорозі: відповіді немає, рядка теж.
    let late = async () => {}
    vi.spyOn(o.fake.server, "run").mockImplementationOnce(async (request) => {
      late = async () => void (await o.run(request))
      throw new CommandFailure(LOST)
    })
    await save(o)
    expect(o.stage()).toBe("new")
    await late()
    type(o, "title", "B")
    await save(o)
    return o
  }

  it("до «Перенести» сказано, що поле не перенесеться; після — що не записано; адреса чекає «Зрозуміло»", async () => {
    const o = await differs()
    expect(
      o.c.querySelector('[data-hint="not-transferable"]')!.textContent
    ).toBe(en["state.notTransferable"])
    click(o, "action.transfer")
    await flush()
    const left = o.c.querySelector('[data-left-out="title"]')!.textContent
    expect(left).toContain("B")
    expect(left).toContain("A")
    expect(o.openCard).not.toHaveBeenCalled()
    expect(o.leaves()).toBe("leave")
    click(o, "action.acknowledge")
    await flush()
    expect(o.openCard).toHaveBeenCalledTimes(1)
  })
})

describe("NewCardHost — склад і скоуп", () => {
  it("реквізиту без права створення не показано", async () => {
    const o = await opened({
      entry: {
        attributes: task.attributes.map((a) =>
          a.name === "title" ? { ...a, insert: false } : a
        ),
      },
    })
    expect(o.slots()).not.toContain("title")
    expect(o.slots()).toContain("notes")
  })

  it("об'єкт із табличною частиною: на її місці сказано, що рядки ще не вводяться", async () => {
    const o = await opened()
    expect(task.tabularSections.length).toBeGreaterThan(0)
    expect(
      [...o.c.querySelectorAll('[data-section-state="new"]')].map(
        (place) => place.textContent
      )
    ).toEqual(task.tabularSections.map(() => en["state.linesLater"]))
  })

  it("скоуп не вибрано: форми немає, сказано, що вибрати; вибір відкриває її", async () => {
    const o = await opened({ scope: {} })
    expect(o.c.querySelector('[data-hint="scope-missing"]')!.textContent).toBe(
      `${en["state.chooseScope"]}: ${org.name}`
    )
    expect(o.input("title")).toBeNull()
    await o.select({ org: S })
    type(o, "title", "first")
    await save(o)
    expect(o.runs()[0]!.values).toMatchObject({ org_id: S })
  })

  it("вибраний скоуп змінили: змінена форма пише у свій, порожня — у новий", async () => {
    const edited = await opened()
    type(edited, "title", "mine")
    await edited.select({ org: T })
    expect(edited.input("title")!.value).toBe("mine")
    // Видно той скоуп, у який запис піде, а не щойно вибраний.
    expect(edited.shownScope()).toBe(S)
    await save(edited)
    expect(edited.runs()[0]!.values).toMatchObject({ org_id: S })

    const empty = await opened()
    await empty.select({ org: T })
    expect(empty.shownScope()).toBe(T)
    type(empty, "title", "mine")
    await save(empty)
    expect(empty.runs()[0]!.values).toMatchObject({ org_id: T })
  })

  it("вид скоупу з іменем `constructor`: успадковане — не вибір", async () => {
    const o = await opened({
      entry: { scopeKindName: "constructor" },
      scope: {},
    })
    expect(o.input("title")).toBeNull()
    expect(o.c.querySelector('[data-hint="scope-missing"]')).not.toBeNull()
  })

  it("рантайм замінено іншим живим: форма нова, введеного немає", async () => {
    const o = await opened()
    type(o, "title", "secret")
    act(() => o.holder.replace(o.another()))
    await flush()
    expect(o.input("title")!.value).toBe("")
    expect(o.leaves()).toBe("leave")
  })

  it("рантайм закрито: введеного на екрані немає", async () => {
    const o = await opened()
    type(o, "title", "secret")
    act(() => o.holder.replace(undefined, "signed-out"))
    await flush()
    expect(o.c.innerHTML).not.toContain("secret")
    expect(o.c.querySelector('[data-reason="signed-out"]')).not.toBeNull()
    expect(o.input("title")).toBeNull()
  })
})

describe("NewCardHost — права", () => {
  it("до вибраного скоупу людина не належить: форми немає, є відмова й шлях до списку", async () => {
    const o = await opened({
      rights: snapshotOf([readRow(T, { action: "create" })], [T]),
    })
    expect(o.input("title")).toBeNull()
    expect(o.c.querySelector('[data-hint="create-denied"]')).not.toBeNull()
    click(o, "action.openList")
    expect(o.openList).toHaveBeenCalledWith(TASK)
  })

  it("доки форми немає, екран іде за вибором: дозволений скоуп відкриває її, забраний вибір просить вибрати", async () => {
    const o = await opened({
      scope: { org: S },
      rights: snapshotOf([readRow(T, { action: "create" })], [T]),
    })
    expect(o.input("title")).toBeNull()
    await o.select({ org: T })
    expect(o.input("title")).not.toBeNull()
    expect(o.shownScope()).toBe(T)
    // Порожня форма пішла за вибором у заборонений скоуп і назад.
    await o.select({ org: S })
    expect(o.c.querySelector('[data-hint="create-denied"]')).not.toBeNull()
    await o.select({ org: T })
    expect(o.input("title")).not.toBeNull()
    await o.select({ org: S })
    await o.select({})
    expect(o.c.querySelector('[data-hint="scope-missing"]')).not.toBeNull()
  })

  it("доки прав не прочитано, форми немає: початкові значення не мали б власника", async () => {
    const o = await opened({
      rights: snapshotOf([readRow(S), readRow(S, { action: "create" })]),
      holdRights: true,
    })
    expect(o.stage()).toBe("closed")
    expect(o.input("title")).toBeNull()
    act(() => o.fake.releaseRights())
    await flush()
    expect(o.stage()).toBe("new")
  })

  it("створювати можна, а читати ні: «створено», без значень і без помилки", async () => {
    const o = await opened({
      rights: snapshotOf([readRow(S, { action: "create" })]),
    })
    type(o, "title", "first")
    await save(o)
    const { id } = o.runs()[0]!
    expect(o.fake.row(TASK, id)).toBeDefined()
    expect(o.stage()).toBe("final")
    expect(o.status()).toBe(en["state.createdUnseen"])
    expect(o.c.innerHTML).not.toContain("first")
    expect(o.c.querySelector("[data-save-error]")).toBeNull()
    expect(o.openCard).not.toHaveBeenCalled()
    expect(o.leaves()).toBe("leave")
    expect(o.button("action.save")).toBeUndefined()
    expect(o.button("action.openList")).toBeDefined()
  })

  it("право забрали, доки людина вводила: введене лишається на екрані", async () => {
    const o = await opened({
      rights: snapshotOf([readRow(S), readRow(S, { action: "create" })]),
    })
    type(o, "title", "mine")
    grant(o.fake, snapshotOf([readRow(S)]))
    await act(() => o.rightsChanged())
    await flush()
    expect(o.input("title")!.value).toBe("mine")
  })
})
