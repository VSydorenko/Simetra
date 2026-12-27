import { frozenValues, type CommandError } from "simetra/model"
import type { FormChange, FormContent, ObjectForm } from "simetra/ui/model"
import { describe, expect, it } from "vitest"
import type { Mutation } from "simetra/data"
import {
  catalogEntry,
  catalogEntryAttribute,
  catalogEntrySection,
} from "../../../model/runtime/__tests__/entries"
import { HIDDEN, PURGED, live, section, snapshot } from "./form-ports"
import { EMPTY, LOST, SCOPE, opened as openedOver } from "./new-record-ports"

/*
 * Код форми нового запису: коли правку завершено, що бачить обробник, поки рядка
 * на сервері немає, і що з відкритим та чергою стається на переході у форму
 * наявного рядка. Правила самого виконавця — `form-handler.test.ts`.
 */

type Handler = ObjectForm["change"]
type Args = Parameters<Handler>[0]

const BUSY: CommandError = { code: "command.busy", fate: "not_applied" }
const REFUSED: CommandError = {
  code: "command.invalid",
  path: "x",
  pathKind: "attribute",
}
const DAY = "2026-12-25"

const text = (name: string, more = {}) =>
  catalogEntryAttribute({ name, column: name, required: false, ...more })
const whole = (name: string) => text(name, { type: "Integer" })
const base = catalogEntry()
const org = base.attributes.find(({ name }) => name === "org")!
const lines = catalogEntrySection({
  attributes: [whole("qty"), whole("price"), whole("amount")],
})
const ENTRY = catalogEntry({
  attributes: [
    org,
    text("title"),
    text("client"),
    text("number", { insert: false, update: false }),
    text("date", { type: "DateTime", autotime: true, update: true }),
    whole("total"),
  ],
  tabularSections: [lines],
})
const PLAIN = { ...ENTRY, tabularSections: [] }

/** Сума зміненого рядка й підсумок. */
const count = ({ change, draft }: Args) => {
  const all = draft.lines("lines")
  for (const one of all)
    if (change.type === "cell" && change.rowId === one.id)
      one.set("amount", Number(one.get("qty")) * Number(one.get("price")))
  draft.set(
    "total",
    all.reduce((sum, one) => sum + Number(one.get("amount")), 0)
  )
}

function opened(
  body: (args: Args) => unknown = () => undefined,
  { entry = ENTRY, loaded = true } = {}
) {
  const calls: Args["change"][] = []
  const log: string[] = []
  const change: Handler = (args) => {
    calls.push(args.change)
    return body(args) as undefined
  }
  let code = loaded ? change : undefined
  const posted: FormContent[] = []
  const port: { create?: (content: FormContent) => Mutation } = {}
  const o = openedOver(
    entry,
    { date: DAY },
    {
      handler: () => code,
      onHandlerError: () => void log.push("error"),
      posting: {
        posted: "posted",
        create: (_, content) => {
          posted.push(content)
          return port.create!(content)
        },
        post: () => {
          throw new Error("not used")
        },
        unpost: () => {
          throw new Error("not used")
        },
      },
    }
  )
  port.create = (content) => o.writer.update(content, { expectedVersion: 0 })
  o.form.subscribe(() => void log.push("state"))
  const enter = (one: FormChange, commit?: boolean) =>
    expect(o.form.getState().change([one], commit)).toEqual(["ok"])
  return {
    ...o,
    calls,
    log,
    posted,
    enter,
    load: () => {
      code = change
      o.form.handlerReady()
    },
    values: () => o.form.getState().values,
    lines: () => o.form.getState().sections.lines!.lines,
    add(qty: number, price: number) {
      enter({ section: "lines", type: "add" })
      const rowId = this.lines().at(-1)!.key
      const put = (attribute: string, value: number, commit?: boolean) =>
        enter(cell(rowId, attribute, value), commit)
      put("price", price)
      put("qty", qty)
      return rowId
    },
  }
}
type Opened = ReturnType<typeof opened>

const field = (name: string, value: unknown, error?: CommandError) =>
  ({ field: name, value, ...(error === undefined ? {} : { error }) }) as const
const cell = (rowId: string, attribute: string, value: unknown) =>
  ({ section: "lines", type: "cell", rowId, attribute, value }) as const
const byField = (name: string) => ({ type: "field", field: name })

/** Рядок, який віддав сервер: значення форми, поверх них — `more`. */
const row = (o: Opened, more = {}, version = 1) => {
  const { values, sections } = o.form.getState()
  return snapshot(
    live(version, {
      ...{ title: null, client: null, total: null, number: "N1" },
      ...values,
      ...{ org: SCOPE, date: "2026-12-25T08:00:00.000000Z" },
      ...more,
    }),
    {
      tabularSections:
        sections.lines === undefined
          ? {}
          : {
              lines: section(
                sections.lines.lines.map(({ key, values }, i) => ({
                  key,
                  values: frozenValues({ ...values, lineNumber: i + 1 }),
                }))
              ),
            },
    }
  )
}
const last = (o: Opened) => o.writer.attempts.at(-1)!

describe("правку нового запису завершено", () => {
  it("вихід із клітинки: сума рядка й документа одним переходом, сусідній рядок той самий", () => {
    const o = opened(count)
    const first = o.add(2, 10)
    o.add(1, 5)
    o.form.commit()
    const amounts = () => o.lines().map(({ values }) => values.amount)
    expect(amounts()).toEqual([20, 5])
    o.enter(cell(first, "qty", 3))
    expect(amounts()).toEqual([20, 5])
    o.log.length = 0
    o.form.commit()
    expect(amounts()).toEqual([30, 5])
    expect(o.values().total).toBe(35)
    expect(o.log).toEqual(["state"])
  })

  it("вибір завершує сам, одним сповіщенням", () => {
    const o = opened(({ draft }) => void draft.set("title", "of c1"))
    o.log.length = 0
    o.enter(field("client", "c1"), true)
    expect(o.calls).toEqual([byField("client")])
    expect(o.values()).toMatchObject({ client: "c1", title: "of c1" })
    expect(o.log).toEqual(["state"])
  })

  it.each(["save", "post"] as const)(
    "«%s» спершу завершує відкрите: пораховане йде тим самим створенням",
    (action) => {
      const o = opened(count)
      o.add(2, 10)
      if (action === "save") expect(o.form.save()).toBe(true)
      else expect(o.form.getState().post!()).toBe(true)
      const [content] = action === "save" ? o.contents : o.posted
      expect(content!.values.total).toBe(20)
      expect(content!.tabularSections!.lines).toMatchObject([{ amount: 20 }])
    }
  )

  it("запис обробника, якого не бере кодек, спиняє і «Зберегти», і «Провести»", () => {
    const o = opened(({ draft }) => void draft.set("total", "many" as never))
    const { post } = o.form.getState()
    o.enter(field("title", "a"))
    expect(post!()).toBe(false)
    expect(o.form.getState().post!()).toBe(false)
    expect(o.form.save()).toBe(false)
    expect(o.writer.attempts).toEqual([])
    expect(o.form.getState().fieldErrors.total).toBeDefined()
  })

  it("порожнє поле — `null`, день без часу — значення, стандартний реквізит і скоуп закриті", () => {
    const seen: unknown[] = []
    const o = opened(({ draft }) => {
      seen.push(
        ...[draft.get("client"), draft.get("date"), draft.get("org")],
        ...[draft.set("number", "N9"), draft.set("org", "x")],
        draft.set("date", "2026-12-31")
      )
    })
    o.enter(field("title", "a"), true)
    expect(seen).toEqual([null, DAY, SCOPE, "fixed", "fixed", "ok"])
    o.form.save()
    expect(o.contents[0]!.values).toEqual({
      ...{ org: SCOPE, title: "a", date: "2026-12-31" },
    })
  })

  it.each([
    ["той самий день", DAY, 0],
    ["інший день", "2026-12-26", 1],
    ["день дістав час", "2026-12-25T08:00:00.000000Z", 1],
    ["порожньо", null, 1],
  ])("дата без часу → %s: викликів %#", (_, value, times) => {
    const o = opened()
    o.enter(field("date", "25.12", REFUSED))
    o.form.commit()
    expect(o.calls).toEqual([])
    o.enter(field("date", value), true)
    expect(o.calls).toHaveLength(times)
  })

  it("збій: записи відкочено, правка й «Зберегти» лишились, «Скасувати» його знімає", () => {
    const o = opened(({ draft }) => {
      draft.set("total", 1)
      throw new Error("boom")
    })
    o.enter(field("title", "a"))
    o.log.length = 0
    o.form.commit()
    expect(o.log).toEqual(["state", "error"])
    expect(o.form.getState()).toMatchObject({
      ...{ handlerFailed: true, canSave: true },
      edited: new Set(["title"]),
    })
    o.form.getState().cancel!()
    expect(o.form.getState().handlerFailed).toBe(false)
    o.form.commit()
    expect(o.calls).toHaveLength(1)
  })
})

describe("перехід у форму наявного рядка", () => {
  /** Послане збережено, шапку правлено під час запису. */
  async function flying(body?: (args: Args) => unknown) {
    const o = opened(body)
    o.add(2, 10)
    o.form.save()
    o.calls.length = 0
    return o
  }

  it("завершене під час запису чекає рядків і рахується над ними", async () => {
    const o = await flying(({ draft }) => {
      draft.set("total", draft.lines("lines").length * 100)
    })
    o.enter(field("client", "c1"), true)
    expect(o.calls).toEqual([])
    await last(o).succeed(1)
    expect(o.form.getState().stage).toBe("checking")
    expect(o.calls).toEqual([])
    const read = row(o, { client: null, total: 5 })
    await o.read("read", {
      ...read,
      tabularSections: { lines: section([], false) },
    })
    expect(o.form.getState().stage).toBe("existing")
    expect(o.calls).toEqual([])
    o.log.length = 0
    o.reader.show(read)
    expect(o.calls).toEqual([byField("client")])
    expect(o.log).toEqual(["state"])
    expect(o.values()).toMatchObject({ client: "c1", total: 100 })
    expect(o.form.save()).toBe(true)
    expect(o.updated).toHaveLength(1)
    expect(last(o).values).toEqual({ client: "c1", total: 100 })
  })

  it.each([
    ["повернуте початкове", null, 0],
    ["інше", "c2", 1],
  ])(
    "відкрите під час запису тримає свій початок: %s",
    async (_, value, times) => {
      const o = await flying()
      o.enter(field("client", "c1"))
      await last(o).succeed(1)
      await o.read("read", row(o, { client: null }))
      expect(o.form.getState().stage).toBe("existing")
      expect(o.calls).toEqual([])
      o.enter(field("client", value))
      o.form.commit()
      expect(o.calls).toHaveLength(times)
    }
  )

  it("код прийшов після запису: послане вже пораховано, пізніше — ні", async () => {
    const o = opened(undefined, { loaded: false })
    o.enter(field("title", "a"), true)
    o.form.save()
    o.enter(field("client", "c1"), true)
    await last(o).succeed(1)
    await o.read("read", row(o, { client: null }))
    o.load()
    expect(o.calls).toEqual([byField("client")])
  })

  it("збій коду форми на переході сказано раз, після сповіщення", async () => {
    const o = await flying(() => {
      throw new Error("boom")
    })
    o.log.length = 0
    o.enter(field("client", "c1"), true)
    await last(o).succeed(1)
    const read = row(o, { client: null })
    o.reader.show(read)
    o.log.length = 0
    await o.read("read")
    expect(o.form.getState()).toMatchObject({
      ...{ stage: "existing", handlerFailed: true },
    })
    expect(o.log).toEqual(["state", "error"])
  })

  it("вибір, зроблений уже над наявним рядком, завершується одразу", async () => {
    const o = await flying()
    await last(o).succeed(1)
    const old = o.form.getState()
    await o.read("read", row(o))
    old.change([field("client", "c1")], true)
    expect(o.calls).toEqual([byField("client")])
  })
})

describe("спроба без успіху", () => {
  it("відмова звільняє рядки: черга виконується", async () => {
    const o = opened(count)
    o.add(2, 10)
    o.form.save()
    o.calls.length = 0
    o.enter(field("client", "c1"), true)
    expect(o.calls).toEqual([])
    await last(o).refuse("failed", BUSY)
    expect(o.calls).toEqual([byField("client")])
    expect(o.form.getState().stage).toBe("new")
  })

  it("відповідь загублено, а рядок — той самий: послане вже пораховано", async () => {
    const o = opened(undefined, { loaded: false })
    o.enter(field("title", "a"), true)
    o.form.save()
    await last(o).refuse("unknown", LOST)
    await o.read("read", row(o))
    expect(o.form.getState()).toMatchObject({
      stage: "existing",
      unsent: false,
    })
    o.load()
    expect(o.calls).toEqual([])
  })

  it("рядок схований: відкрите й черга чекають, доки не видно, що його немає", async () => {
    const o = opened(undefined, { loaded: false })
    o.enter(field("title", "a"), true)
    o.form.save()
    await last(o).refuse("unknown", LOST)
    await o.read("read", snapshot(HIDDEN))
    o.load()
    expect(o.calls).toEqual([])
    expect(o.form.getState().reread!()).toBe(true)
    await o.read("read", EMPTY)
    expect(o.form.getState().stage).toBe("new")
    expect(o.calls).toEqual([byField("title")])
  })

  it("доступ відкликано: ні черги, ні збою", async () => {
    const o = opened(undefined, { loaded: false })
    o.enter(field("title", "a"), true)
    o.form.save()
    await last(o).succeed(1)
    o.enter(field("client", "c1"), true)
    o.reader.show(PURGED)
    o.load()
    expect(o.form.getState().state).toBe("purged")
    expect(o.calls).toEqual([])
  })

  it("доступ відкликано: збій іде разом із чернеткою", async () => {
    const o = opened(() => {
      throw new Error("boom")
    })
    o.enter(field("title", "a"), true)
    o.form.save()
    await last(o).refuse("unknown", LOST)
    expect(o.form.getState()).toMatchObject({
      ...{ stage: "checking", handlerFailed: true },
    })
    o.reader.show(PURGED)
    expect(o.form.getState()).toMatchObject({
      ...{ state: "purged", handlerFailed: false },
    })
  })
})

describe("успішний запис скидає збій, який він уже порахував", () => {
  const failing = ({ change }: Args) => {
    if (change.type === "field" && change.field !== "number")
      throw new Error("boom")
  }

  it("правка до запису — так", async () => {
    const o = opened(failing)
    o.enter(field("title", "a"), true)
    expect(o.form.getState().handlerFailed).toBe(true)
    o.form.save()
    expect(o.form.getState().handlerFailed).toBe(true)
    await last(o).succeed(1)
    expect(o.form.getState().handlerFailed).toBe(false)
    await o.read("read", row(o))
    expect(o.form.getState()).toMatchObject({
      ...{ stage: "existing", handlerFailed: false },
    })
  })

  it("правка під час запису — ні: її він не ніс", async () => {
    const o = opened(failing, { entry: PLAIN })
    o.form.save()
    o.enter(field("title", "a"), true)
    expect(o.form.getState().handlerFailed).toBe(true)
    await last(o).succeed(1)
    expect(o.form.getState().handlerFailed).toBe(true)
  })
})
