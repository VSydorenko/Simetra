// @vitest-environment jsdom
import { act, cleanup, fireEvent } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { writerOf } from "simetra/data"
import { en } from "simetra/ui/model"
import { failedWrite } from "../../../data/__tests__/support"
import {
  postedTask,
  S,
  TASK,
  isCard,
  org,
  settle,
  task,
} from "../../../data/store/__tests__/core-support"
import {
  T,
  grant,
  readRow,
  snapshotOf,
} from "../../../data/store/__tests__/rights-support"
import { CommandFailure } from "../../../model/runtime"
import {
  catalogEntryAttribute,
  catalogRights,
} from "../../../model/runtime/__tests__/entries"
import { takeFocus } from "../focus-handover"
import {
  CREATE_RIGHTS,
  LOST,
  REPLACE,
  click,
  flush,
  opened,
  save,
  type,
  type Opened,
} from "./new-card.support"

// Екран нового запису над справжнім ядром. Правила форми судять тести
// контролера; тут — що бачить людина, у який скоуп іде запис і коли міняється
// адреса. Оракул запису — `run` на дроті й рядок сервера.

describe("NewCardHost — створення", () => {
  it("автора ставить сервер (`createdBy`): запис зберігається й поля не несе", async () => {
    const o = await opened({
      rights: snapshotOf([readRow(S), readRow(S, { action: "create" })]),
      entry: {
        attributes: [
          ...task.attributes,
          catalogEntryAttribute({
            ...{ name: "createdBy", column: "created_by_id", type: "UUID" },
            ...{ required: false, insert: false, update: false },
          }),
        ],
        rights: catalogRights({
          actions: CREATE_RIGHTS.actions,
          ownership: [
            { carrier: { attribute: "createdBy" }, owner: { users: true } },
          ],
        }),
      },
    })
    type(o, "title", "first")
    await save(o)
    expect(o.runs().map(({ values }) => values)).toEqual([
      { org_id: S, title: "first" },
    ])
    expect(o.openCard).toHaveBeenCalledTimes(1)
  })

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

  it.each([
    { granted: ["create", "post"], offered: true },
    { granted: ["create"], offered: false },
  ])(
    "новий документ, права $granted: «Зберегти й провести» — $offered",
    async ({ granted, offered }) => {
      const actions = ["read", ...granted]
      const o = await opened({
        rights: snapshotOf(actions.map((action) => readRow(S, { action }))),
        entry: {
          attributes: postedTask.attributes,
          operationFacts: postedTask.operationFacts,
          rights: catalogRights({
            actions: (
              ["read", "create", "update", "post", "unpost"] as const
            ).map((action) => ({
              action,
              extents: [{ form: "any" as const }],
            })),
          }),
        },
      })
      expect(o.button("action.saveAndPost") !== undefined).toBe(offered)
      expect(o.button("action.save")).toBeDefined()
      if (!offered) return
      type(o, "title", "first")
      click(o, "action.saveAndPost")
      await flush()
      expect(o.openCard).toHaveBeenCalledTimes(1)
      const [, id] = o.openCard.mock.calls[0] as [string, string]
      expect(o.fake.row(TASK, id)!.values).toMatchObject({ posted: true })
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
    act(() => o.c.querySelector<HTMLElement>('[data-do="addLine"]')!.click())
    const line =
      o.c.querySelector<HTMLElement>("[data-line-key]")!.dataset.lineKey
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

  it("сторінка лишає картці місце фокусу", async () => {
    const o = await opened()
    type(o, "title", "first")
    act(() => o.input("title")!.focus())
    await save(o)
    const [, id, { still }] = o.openCard.mock.lastCall as [
      string,
      string,
      { still(): boolean },
    ]
    expect(still()).toBe(true)
    cleanup()
    const card = document.createElement("div")
    card.tabIndex = -1
    document.body.append(card)
    takeFocus(TASK, id, card)
    expect(document.activeElement).toBe(card)
    card.remove()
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
    const o = await opened({
      object: "Catalog.Organization",
      scope: {},
      page: true,
    })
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
      page: true,
      rights: snapshotOf([readRow(T, { action: "create" })], [T]),
    })
    expect(o.input("title")).toBeNull()
    expect(o.c.querySelector('[data-hint="create-denied"]')).not.toBeNull()
    click(o, "action.openList")
    expect(o.openList).toHaveBeenCalledWith(TASK)
  })

  it("вбудована форма шляху до списку не дає — ні відкрита, ні закрита", async () => {
    const open = await opened()
    expect(open.stage()).toBe("new")
    expect(open.button("action.openList")).toBeUndefined()
    cleanup()
    const closed = await opened({
      rights: snapshotOf([readRow(T, { action: "create" })], [T]),
    })
    expect(closed.stage()).toBe("closed")
    expect(closed.button("action.openList")).toBeUndefined()
  })

  // Довідники прав: команду дозволяє `administerRights`, а дії `create` немає.
  it.each([
    ["administerRights", true],
    ["read", false],
  ])(
    "право створювати називає каталог; є %s — форма: %s",
    async (has, open) => {
      const o = await opened({
        entry: {
          operationFacts: { create: { right: "administerRights" } },
          rights: catalogRights({
            actions: ["read", "administerRights"].map((action) => ({
              action,
              extents: [{ form: "any" as const }],
            })),
          }),
        },
        rights: snapshotOf([readRow(S), readRow(S, { action: has })]),
      })
      expect(o.input("title") !== null).toBe(open)
      expect(o.c.querySelector('[data-hint="create-denied"]') !== null).toBe(
        !open
      )
    }
  )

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
      page: true,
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

describe("NewCardHost — дата з autotime", () => {
  const entry = {
    attributes: [
      ...task.attributes,
      catalogEntryAttribute({
        ...{ name: "date", column: "date", type: "DateTime" },
        ...{ required: false, notNull: true, autotime: true },
      }),
    ],
  }
  afterEach(() => void vi.useRealTimers())

  it("відкривається днем поясу проєкту й пише саме його, хоч настала нова доба", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    // У Києві вже наступний день.
    vi.setSystemTime("2026-12-31T22:30:00Z")
    const o = await opened({ entry, timezone: "Europe/Kyiv" })
    const date = o.c.querySelector<HTMLInputElement>(
      'input[data-field="date"]'
    )!
    expect(date.value).toBe("2027-01-01")
    vi.setSystemTime("2027-01-05T10:00:00Z")
    type(o, "title", "first")
    await save(o)
    expect(o.runs().map(({ values }) => values)).toEqual([
      { org_id: S, title: "first", date: "2027-01-01" },
    ])
  })

  it("стерта дата каже, що її поставить сервер", async () => {
    const o = await opened({ entry })
    type(o, "date", "")
    expect(o.c.querySelector(".simetra-date__note")!.textContent).toBe(
      en["value.dateAutomatic"]
    )
  })
})
