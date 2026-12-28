import { afterEach, describe, expect, it, vi } from "vitest"
import { cardReader, writerOf, type DataRuntime } from "simetra/data"
import {
  createFormController,
  type FormController,
  type NewRecordPorts,
} from "simetra/ui/model"
import type { CatalogEntry } from "simetra/model"
import {
  ORG,
  ROOT_OBJECTS,
  postedTask,
  S,
  TASK,
  isCard,
  isSection,
  key,
  seed,
  settle,
  task,
} from "../../../data/store/__tests__/core-support"
import { T } from "../../../data/store/__tests__/rights-support"
import { createFakeSource } from "../../../data/store/testing/fake-source"
import { serverEvents } from "../../../data/store/testing/server-events"
import {
  createTestRuntime,
  testCatalog,
} from "../../../data/store/testing/test-runtime"
import { CommandFailure } from "../../../model/runtime"
import {
  catalogEntryAttribute,
  catalogEntrySection,
  catalogRights,
} from "../../../model/runtime/__tests__/entries"
import { LOST, documentServer } from "./document-server"

// Новий запис над справжнім ядром; порти — лише з публічного входу
// `simetra/data`, як у чужому екрані. Оракул — `run` на дроті й рядки сервера.

const EPOCH = "e".repeat(64)
const runtimes: DataRuntime[] = []
const releases: (() => void)[] = []
afterEach(() => {
  for (const release of releases.splice(0)) release()
  for (const runtime of runtimes.splice(0)) runtime.dispose()
  vi.restoreAllMocks()
})

async function opened(
  object = TASK,
  instead?: CatalogEntry,
  lineDefaults?: Record<string, unknown>,
  /** Людина прийшла зі списку: епоху версій сесія вже знає. */
  visited = true
) {
  // Рядок кореня видно лише за правами на нього; тут їх не судимо.
  const objects = ROOT_OBJECTS.map((given) => {
    const o = instead?.name === given.name ? instead : given
    return o.name === "Organization" ? o : { ...o, rights: catalogRights() }
  })
  const fake = createFakeSource({ objects, epoch: EPOCH })
  seed(fake, 1, 1)
  const made = createTestRuntime({ fake, catalog: testCatalog(objects) })
  runtimes.push(made.runtime)
  if (visited)
    releases.push(
      cardReader(made.runtime, { object: TASK, id: key(1) }).subscribe(() => {})
    )
  await settle()
  const cards = fake.log.filter(isCard).length
  const writer = writerOf(made.runtime)
  const entry = objects.find((o) => `${o.kind}.${o.name}` === object)!
  const posting: NewRecordPorts["writer"]["posting"] =
    entry.operationFacts?.post === undefined
      ? undefined
      : {
          posted: "posted",
          create: (id, content) =>
            writer.perform(object, "post", { new: true, key: id }, content),
          post: (id, content, base) =>
            writer.perform(object, "post", { key: id, ...base }, content),
          unpost: (id, base) =>
            writer.perform(object, "unpost", { key: id, ...base }),
        }
  const form = createFormController({
    target: {
      new: true,
      entry,
      timezone: "UTC",
      ...(object === TASK ? { scope: S } : {}),
    },
    open: (id) =>
      cardReader(made.runtime, {
        object,
        id,
        tabularSections: entry.tabularSections.map(({ name }) => name),
      }),
    writer: {
      create: (id, content) =>
        writer.perform(
          object,
          "create",
          { new: true, ...(id === undefined ? {} : { key: id }) },
          content
        ),
      update: (id, content, base) =>
        writer.perform(object, "update", { key: id, ...base }, content),
      defaults: () => writer.defaults(object),
      ...(posting === undefined ? {} : { posting }),
    },
  })
  const heard: string[] = []
  releases.push(
    form.subscribe(() => {
      const { stage, state } = form.getState()
      heard.push(`${stage}/${state}`)
    })
  )
  await settle()
  const server = documentServer(made, object, lineDefaults)
  return {
    fake,
    form,
    /** Читань картки до відкриття форми. */
    cards,
    heard,
    wire: made.wire,
    runtime: made.runtime,
    events: serverEvents(made.runtime),
    ...server,
    async save() {
      expect(form.save()).toBe(true)
      await settle()
    },
  }
}
const type = (form: FormController, field: string, value: unknown) =>
  expect(form.getState().change([{ field, value }])).toEqual(["ok"])

describe("новий запис", () => {
  it("щойно відкритий: значення є, виходу не затримує, картки не читає", async () => {
    const o = await opened()
    expect(o.form.getState()).toMatchObject({
      stage: "new",
      state: "idle",
      key: undefined,
      values: { org: S },
      edited: new Set(),
      canSave: true,
    })
    expect(o.form.atRisk()).toBe("nothing")
    expect(o.fake.log.filter(isCard)).toHaveLength(o.cards)
  })

  it("успіх: один рядок у своєму скоупі, далі та сама форма править його від версії запису", async () => {
    const o = await opened()
    type(o.form, "title", "first")
    expect(o.form.atRisk()).toBe("unsaved")
    await o.save()
    expect(o.runs()).toMatchObject([{ values: { org_id: S, title: "first" } }])
    const { id } = o.runs()[0]!
    expect(o.form.getState()).toMatchObject({
      stage: "existing",
      state: "idle",
      key: id,
      values: { title: "first" },
      edited: new Set(),
    })
    expect(o.form.atRisk()).toBe("nothing")
  })

  it("створити, змінити, зберегти: другий запис править той самий рядок від його версії", async () => {
    const o = await opened()
    type(o.form, "title", "first")
    await o.save()
    const { version } = o.rows()[0]!
    type(o.form, "title", "second")
    await o.save()
    expect(o.runs()).toHaveLength(2)
    expect(o.runs()[1]).toMatchObject({
      action: "update",
      id: o.runs()[0]!.id,
      expectedVersion: version,
      values: { title: "second" },
    })
    expect(o.rows()).toHaveLength(1)
    expect(o.rows()[0]!.values).toMatchObject({ title: "second" })
    expect(o.form.getState()).toMatchObject({
      state: "idle",
      edited: new Set(),
    })
  })

  it("подвійне «Зберегти» шле один запис; правка під час польоту лишається правкою", async () => {
    const o = await opened()
    type(o.form, "title", "first")
    o.wire.hold = true
    expect(o.form.save()).toBe(true)
    expect(o.form.save()).toBe(false)
    type(o.form, "notes", "later")
    await settle()
    o.wire.release()
    await settle()
    expect(o.runs()).toHaveLength(1)
    expect(o.rows()).toHaveLength(1)
    expect(o.form.getState()).toMatchObject({
      stage: "existing",
      state: "idle",
      base: { version: o.rows()[0]!.version },
      values: { title: "first", notes: "later" },
      edited: new Set(["notes"]),
      canSave: true,
    })
  })

  it("носій скоупу з форми не міняється", async () => {
    const { form } = await opened()
    expect(form.getState().change([{ field: "org", value: T }])).toEqual([
      "fixed",
    ])
    expect(form.getState().values).toMatchObject({ org: S })
  })

  it("відмова: введене ціле, повтор іде з тим самим ключем", async () => {
    const o = await opened()
    type(o.form, "title", "first")
    o.refuse({ code: "command.busy", fate: "not_applied" })
    await o.save()
    expect(o.form.getState()).toMatchObject({
      stage: "new",
      state: "failed",
      error: { code: "command.busy" },
      values: { title: "first" },
      canSave: true,
    })
    expect(o.form.atRisk()).toBe("unsaved")
    type(o.form, "title", "second")
    await o.save()
    const ids = o.runs().map(({ id }) => id)
    expect(ids[0]).toBeDefined()
    expect(ids).toEqual([ids[0], ids[0]])
    expect(o.rows()).toHaveLength(1)
    expect(o.form.getState()).toMatchObject({
      stage: "existing",
      values: { title: "second" },
    })
  })
})

describe("невідомий наслідок", () => {
  it.each(["чернетка та сама", "чернетку змінено"])(
    "відповідь загублено, рядок видно, %s",
    async (name) => {
      const changed = name === "чернетку змінено"
      const o = await opened()
      type(o.form, "title", "first")
      o.loseAnswer()
      o.wire.hold = true
      o.form.save()
      if (changed) type(o.form, "title", "second")
      await settle()
      o.wire.release()
      await settle()
      expect(o.rows()).toHaveLength(1)
      expect(o.runs()).toHaveLength(1)
      if (!changed) {
        expect(o.form.getState()).toMatchObject({
          stage: "existing",
          state: "idle",
          edited: new Set(),
          values: { title: "first" },
        })
        expect(o.form.atRisk()).toBe("nothing")
        return
      }
      expect(o.form.getState()).toMatchObject({
        stage: "existing",
        state: "conflict",
        edited: new Set(["title"]),
        values: { title: "second" },
        shown: { values: { title: "first" } },
        canSave: false,
      })
      expect(o.form.atRisk()).toBe("unsaved")
      // Чужої відмови в журналі не лишилось.
      expect(o.form.getState().shown).not.toHaveProperty("mutation")
      expect(o.form.getState().transfer?.()).toBe(true)
      expect(o.form.getState()).toMatchObject({
        state: "idle",
        canSave: true,
        base: { version: o.rows()[0]!.version },
      })
    }
  )

  it.each(["та сама", "змінена"])(
    "запит загублено, рядка немає, чернетка %s: «Зберегти» шле той самий ключ, рядок один",
    async (name) => {
      const o = await opened()
      type(o.form, "title", "first")
      o.loseRequest()
      await o.save()
      expect(o.rows()).toHaveLength(0)
      expect(o.form.getState()).toMatchObject({
        stage: "new",
        state: "failed",
        error: { fate: "unknown" },
        canSave: true,
        values: { title: "first" },
      })
      const title = name === "змінена" ? "second" : "first"
      type(o.form, "title", title)
      await o.save()
      const [a, b] = o.runs()
      expect(b!.id).toBe(a!.id)
      expect(o.rows()).toHaveLength(1)
      expect(o.form.getState()).toMatchObject({
        stage: "existing",
        state: "idle",
        values: { title },
      })
    }
  )

  it("доки рядок читається, зберегти не можна; читання не вдалось — «прочитати ще раз»", async () => {
    const o = await opened()
    type(o.form, "title", "first")
    o.loseAnswer()
    o.fake.hold = isCard
    await o.save()
    expect(o.form.getState()).toMatchObject({
      stage: "checking",
      state: "unknown",
      key: undefined,
      canSave: false,
      values: { title: "first" },
    })
    expect(o.form.getState().reread).toBeUndefined()
    expect(o.form.save()).toBe(false)
    for (let i = 0; i < 5 && o.form.getState().reread === undefined; i++) {
      if (o.fake.pending.length > 0)
        o.fake.take(isCard).fail("command.unavailable")
      await settle()
    }
    const failed = o.form.getState()
    expect(failed).toMatchObject({ stage: "checking", canSave: false })
    expect(o.form.atRisk()).toBe("unsaved")
    o.fake.hold = undefined
    expect(failed.reread?.()).toBe(true)
    expect(failed.reread?.()).toBe(false)
    await settle()
    expect(o.form.getState()).toMatchObject({
      stage: "existing",
      values: { title: "first" },
    })
    expect(o.runs()).toHaveLength(1)
  })

  it("друга спроба дістала «ключ зайнято»: той самий рядок і різниця, а не відмова", async () => {
    const o = await opened()
    type(o.form, "title", "first")
    // Записано, але перше читання рядка ще не бачить.
    o.loseAnswer()
    o.fake.hold = isCard
    await o.save()
    const { id } = o.runs()[0]!
    const row = o.rows()[0]!
    o.fake.remove(TASK, id!)
    o.fake.hold = undefined
    await o.events.release()
    await settle()
    expect(o.form.getState().stage).toBe("new")
    o.fake.insert(TASK, { ...(row.values as object), id, title: "first" })
    type(o.form, "title", "second")
    await o.save()
    expect(o.runs().map((r) => r.id)).toEqual([id, id])
    expect(o.rows()).toHaveLength(1)
    expect(o.form.getState()).toMatchObject({
      stage: "existing",
      state: "conflict",
      values: { title: "second" },
      shown: { values: { title: "first" } },
    })
  })
})

const linesOf = (form: FormController) => form.getState().sections.lines!
/** Додає рядок із кількістю й повертає його ключ. */
const add = (form: FormController, qty: number) => {
  const { change } = form.getState()
  expect(change([{ section: "lines", type: "add" }])).toEqual(["ok"])
  const { key } = linesOf(form).lines.at(-1)!
  expect(change([cell(key, qty)])).toEqual(["ok"])
  return key
}
const cell = (rowId: string, qty: number) =>
  ({
    section: "lines",
    type: "cell",
    rowId,
    attribute: "qty",
    value: qty,
  }) as const
const shownLines = (form: FormController) =>
  linesOf(form).lines.map(({ key: id, values }) => [id, values.qty])
const HOOKED = { id: key(77), qty: 7 }

/** Відповідь на перше збереження втрачено; `then` — доки рядок читається. */
async function lost(o: Awaited<ReturnType<typeof opened>>, then: () => void) {
  o.loseAnswer()
  o.fake.hold = isCard
  await o.save()
  expect(o.form.getState().stage).toBe("checking")
  then()
  o.fake.hold = undefined
  while (o.fake.pending.length > 0) {
    o.fake.deliverAll()
    await settle()
  }
  expect(o.runs()).toHaveLength(1)
}

describe("рядки ТЧ нового запису", () => {
  it("документ і рядки йдуть одним записом; далі рядки — серверні й знову правляться", async () => {
    const o = await opened()
    type(o.form, "title", "first")
    const [a, b] = [add(o.form, 1), add(o.form, 2)]
    const c = add(o.form, 3)
    expect(
      o.form.getState().change([
        { section: "lines", type: "remove", rowId: c },
        { section: "lines", type: "order", rowIds: [b, a] },
      ])
    ).toEqual(["ok", "ok"])
    expect(linesOf(o.form)).toMatchObject({ edited: true, blocked: undefined })
    expect(o.form.atRisk()).toBe("unsaved")
    await o.save()
    expect(o.sent()).toEqual([
      [
        { id: b, qty: 2 },
        { id: a, qty: 1 },
      ],
    ])
    expect(o.rows()).toHaveLength(1)
    expect(o.lines()).toMatchObject([
      { ref: b, qty: 2 },
      { ref: a, qty: 1 },
    ])
    expect(o.form.getState()).toMatchObject({
      stage: "existing",
      state: "idle",
    })
    expect(linesOf(o.form)).toMatchObject({
      edited: false,
      blocked: undefined,
    })
    expect(shownLines(o.form)).toEqual([
      [b, 2],
      [a, 1],
    ])
    expect(o.form.atRisk()).toBe("nothing")
  })

  it("без рядків запис ТЧ не несе, і порожню — теж", async () => {
    const o = await opened()
    type(o.form, "title", "first")
    const id = add(o.form, 1)
    o.form.getState().change([{ section: "lines", type: "remove", rowId: id }])
    expect(linesOf(o.form)).toMatchObject({ edited: true, lines: [] })
    await o.save()
    expect(o.runs()[0]).not.toHaveProperty("tabularSections")
  })

  it.each(["запит", "відповідь"])(
    "%s загублено: один документ, кожен рядок раз, ключі рядків ті самі",
    async (name) => {
      const o = await opened()
      type(o.form, "title", "first")
      const ids = [add(o.form, 1), add(o.form, 2)]
      if (name === "запит") o.loseRequest()
      else {
        // Записано, але перше читання рядка ще не бачить.
        o.loseAnswer()
        o.fake.hold = isCard
      }
      await o.save()
      if (name === "відповідь") {
        const { id } = o.runs()[0]!
        const [values] = o.rows()
        const lines = o.lines()
        o.fake.remove(TASK, id!)
        o.fake.hold = undefined
        await o.events.release()
        await settle()
        expect(o.form.getState().stage).toBe("new")
        o.fake.insert(TASK, { ...(values!.values as object), id })
        o.fake.setLines(TASK, id!, "lines", lines)
      }
      expect(o.form.getState()).toMatchObject({ stage: "new", state: "failed" })
      expect(shownLines(o.form)).toEqual([
        [ids[0], 1],
        [ids[1], 2],
      ])
      await o.save()
      const [first, second] = o.sent()
      expect(first!.map(({ id }) => id)).toEqual(ids)
      expect(second).toEqual(first)
      expect(o.runs()[1]!.id).toBe(o.runs()[0]!.id)
      expect(o.rows()).toHaveLength(1)
      expect(o.lines().map(({ ref }) => ref)).toEqual(ids)
      expect(o.form.getState()).toMatchObject({
        stage: "existing",
        state: "idle",
      })
      expect(o.runs()).toHaveLength(2)
    }
  )

  it("рядок, який додав сервер, не затерто: доки його не прочитано, ТЧ не правиться", async () => {
    const o = await opened()
    type(o.form, "title", "first")
    o.hook((lines) => [...lines, HOOKED])
    const before = o.form.getState()
    const both = [
      { section: "lines", type: "add" },
      { field: "notes", value: "lost?" },
    ] as const
    o.wire.hold = true
    o.form.save()
    // Спроба несла лише шапку, а не правиться вся ТЧ, і зі старого стану теж.
    for (const state of [before, o.form.getState()])
      expect(state.change(both)).toEqual(["saving", "saving"])
    expect(linesOf(o.form)).toMatchObject({ lines: [], blocked: "saving" })
    await settle()
    o.fake.hold = isSection
    o.wire.release()
    await settle()
    expect(o.runs()).toHaveLength(1)
    expect(o.form.getState()).toMatchObject({ canSave: false })
    expect(o.form.getState().change(both)).toEqual(["saving", "saving"])
    expect(linesOf(o.form)).toMatchObject({ lines: [], blocked: "saving" })
    expect(o.form.getState().values.notes ?? null).toBeNull()
    o.fake.hold = undefined
    while (o.fake.pending.length > 0) {
      o.fake.deliverAll()
      await settle()
    }
    expect(shownLines(o.form)).toEqual([[HOOKED.id, 7]])
    expect(linesOf(o.form)).toMatchObject({
      edited: false,
      blocked: undefined,
    })
    expect(o.runs()).toHaveLength(1)
  })

  it("після успіху послані рядки не йдуть удруге: другий запис несе лише шапку", async () => {
    const o = await opened()
    type(o.form, "title", "first")
    const id = add(o.form, 1)
    o.wire.hold = true
    o.form.save()
    type(o.form, "notes", "later")
    await settle()
    o.wire.release()
    await settle()
    expect(o.form.getState()).toMatchObject({
      stage: "existing",
      canSave: true,
      edited: new Set(["notes"]),
    })
    await o.save()
    expect(o.runs()).toHaveLength(2)
    expect(o.runs()[1]).toMatchObject({
      action: "update",
      values: { notes: "later" },
    })
    expect(o.runs()[1]).not.toHaveProperty("tabularSections")
    expect(o.lines()).toMatchObject([{ ref: id, qty: 1 }])
    // Рядки тепер старіші за шапку й перечитані: показано ті самі.
    expect(shownLines(o.form)).toEqual([[id, 1]])
    expect(linesOf(o.form).blocked).toBeUndefined()
  })

  it("рядок видалено після втраченої відповіді: він у різниці, а не повертається мовчки", async () => {
    const o = await opened()
    type(o.form, "title", "first")
    const id = add(o.form, 1)
    o.loseAnswer()
    o.fake.hold = isCard
    await o.save()
    expect(o.form.getState()).toMatchObject({
      stage: "checking",
      state: "unknown",
    })
    expect(
      o.form
        .getState()
        .change([{ section: "lines", type: "remove", rowId: id }])
    ).toEqual(["ok"])
    o.fake.hold = undefined
    while (o.fake.pending.length > 0) {
      o.fake.deliverAll()
      await settle()
    }
    expect(o.form.getState()).toMatchObject({
      stage: "existing",
      state: "conflict",
      edited: new Set(),
      transfer: undefined,
      transferBlockedBy: new Set(["lines"]),
      canSave: false,
    })
    expect(linesOf(o.form)).toMatchObject({
      lines: [],
      edited: true,
      blocked: undefined,
      server: {
        read: true,
        lines: [{ key: id }],
        differences: { equal: false, serverOnly: [{ ref: id }] },
      },
    })
    expect(o.form.atRisk()).toBe("unsaved")
    expect(o.runs()).toHaveLength(1)
    expect(o.form.getState().cancel?.()).toBe(true)
    expect(o.form.getState()).toMatchObject({
      state: "idle",
      transferBlockedBy: new Set(),
    })
    expect(shownLines(o.form)).toEqual([[id, 1]])
    expect(o.form.atRisk()).toBe("nothing")
    expect(o.lines()).toMatchObject([{ ref: id }])
  })

  it("збій лише читання рядків: форма чекає з «Прочитати ще раз», введене ціле, далі — суд", async () => {
    const o = await opened()
    type(o.form, "title", "first")
    const id = add(o.form, 1)
    o.loseAnswer()
    o.fake.hold = isCard
    await o.save()
    expect(o.form.getState().change([cell(id, 5)])).toEqual(["ok"])
    o.fake.hold = isSection
    let failed = 0
    for (let i = 0; i < 9 && o.form.getState().reread === undefined; i++) {
      for (const read of [...o.fake.pending])
        if (isSection(read)) {
          o.fake.take(isSection).fail("command.unavailable")
          failed++
        } else o.fake.take(isCard).answer()
      await settle()
    }
    expect(failed).toBeGreaterThan(0)
    expect(o.form.getState()).toMatchObject({
      stage: "checking",
      state: "unknown",
      canSave: false,
    })
    expect(shownLines(o.form)).toEqual([[id, 5]])
    expect(o.form.atRisk()).toBe("unsaved")
    o.fake.hold = undefined
    expect(o.form.getState().reread?.()).toBe(true)
    await settle()
    while (o.fake.pending.length > 0) {
      o.fake.deliverAll()
      await settle()
    }
    expect(o.form.getState()).toMatchObject({
      stage: "existing",
      state: "conflict",
    })
    expect(shownLines(o.form)).toEqual([[id, 5]])
    expect(linesOf(o.form).server).toMatchObject({
      read: true,
      lines: [{ key: id, values: { qty: 1 } }],
    })
    expect(o.runs()).toHaveLength(1)
  })

  it("різниться лише шапка, рядки рівні: перенести можна, рядків запис не несе", async () => {
    const o = await opened()
    type(o.form, "title", "first")
    const id = add(o.form, 1)
    o.loseAnswer()
    o.fake.hold = isCard
    await o.save()
    type(o.form, "title", "second")
    o.fake.hold = undefined
    while (o.fake.pending.length > 0) {
      o.fake.deliverAll()
      await settle()
    }
    expect(o.form.getState()).toMatchObject({
      state: "conflict",
      edited: new Set(["title"]),
      transferBlockedBy: new Set(),
    })
    expect(linesOf(o.form)).toMatchObject({ edited: false, server: undefined })
    expect(o.form.getState().transfer?.()).toBe(true)
    await o.save()
    expect(o.runs()[1]).not.toHaveProperty("tabularSections")
    expect(o.lines()).toMatchObject([{ ref: id, qty: 1 }])
  })

  it("ТЧ, якої людина не торкалась: рядок хука видно, перенести шапку можна, на сервері він цілий", async () => {
    const o = await opened()
    type(o.form, "title", "first")
    o.hook((lines) => [...lines, HOOKED])
    await lost(o, () => type(o.form, "title", "second"))
    expect(o.form.getState()).toMatchObject({
      state: "conflict",
      edited: new Set(["title"]),
      transferBlockedBy: new Set(),
    })
    expect(linesOf(o.form)).toMatchObject({ edited: false, server: undefined })
    expect(shownLines(o.form)).toEqual([[HOOKED.id, 7]])
    expect(o.form.getState().transfer?.()).toBe(true)
    await o.save()
    expect(o.rows()).toMatchObject([{ values: { title: "second" } }])
    expect(o.lines()).toMatchObject([{ ref: HOOKED.id, qty: 7 }])
    expect(shownLines(o.form)).toEqual([[HOOKED.id, 7]])
  })

  it("рядок хука в незайманій ТЧ сам конфлікту не дає", async () => {
    const o = await opened()
    type(o.form, "title", "first")
    o.hook((lines) => [...lines, HOOKED])
    // Чернетка нова, тож рядок судять, а значення ті самі.
    await lost(o, () => type(o.form, "title", "first"))
    expect(o.form.getState()).toMatchObject({
      stage: "existing",
      state: "idle",
      unsent: false,
      transferBlockedBy: new Set(),
    })
    expect(shownLines(o.form)).toEqual([[HOOKED.id, 7]])
  })

  it.each(["підставлена кодом застосунку", "введена й спорожнена"])(
    "ТЧ %s: рядок сервера — різниця",
    async (name) => {
      const o = await opened()
      const id = add(o.form, 1)
      const emptied = name === "введена й спорожнена"
      if (emptied)
        o.form
          .getState()
          .change([{ section: "lines", type: "remove", rowId: id }])
      type(o.form, "title", "first")
      o.hook((lines) => [...lines, HOOKED])
      await lost(o, () => type(o.form, "title", "first"))
      expect(o.form.getState()).toMatchObject({
        state: "conflict",
        edited: new Set(),
        transfer: undefined,
        transferBlockedBy: new Set(["lines"]),
      })
      expect(shownLines(o.form)).toEqual(emptied ? [] : [[id, 1]])
      expect(linesOf(o.form).server).toMatchObject({
        read: true,
        differences: { enteredOnly: [], serverOnly: [{ ref: HOOKED.id }] },
      })
    }
  )

  it("рядки послано й скасовано, а перший запис таки став: вони в різниці", async () => {
    const o = await opened()
    type(o.form, "title", "first")
    const id = add(o.form, 1)
    let late = async () => {}
    const { run } = o.fake.server
    vi.spyOn(o.fake.server, "run").mockImplementationOnce(async (request) => {
      late = async () => void (await run(request))
      throw new CommandFailure(LOST)
    })
    await o.save()
    expect(o.form.getState().stage).toBe("new")
    expect(o.form.getState().cancel?.()).toBe(true)
    expect(linesOf(o.form)).toMatchObject({ lines: [], edited: false })
    await late()
    type(o.form, "title", "first")
    await o.save()
    expect(o.runs()).toHaveLength(2)
    expect(o.runs()[1]).not.toHaveProperty("tabularSections")
    expect(o.form.getState()).toMatchObject({
      stage: "existing",
      state: "conflict",
      edited: new Set(),
      transferBlockedBy: new Set(["lines"]),
    })
    expect(linesOf(o.form)).toMatchObject({
      lines: [],
      server: { read: true, differences: { serverOnly: [{ ref: id }] } },
    })
  })

  it("новий корінь скоупу рядків не приймає й створюється без них", async () => {
    const o = await opened(ORG, {
      ...ROOT_OBJECTS[1]!,
      tabularSections: task.tabularSections,
    })
    expect(
      o.form.getState().change([
        { section: "lines", type: "add" },
        { field: "title", value: "x" },
      ])
    ).toEqual(["root", "root"])
    expect(o.form.getState()).toMatchObject({ edited: new Set() })
    expect(linesOf(o.form)).toMatchObject({ lines: [], blocked: "root" })
    await o.save()
    expect(o.written()).toBe(1)
  })

  it.each(["після відмови", "між успіхом і «прочитано»"])(
    "рантайм закрито %s: рядків немає",
    async (name) => {
      const o = await opened()
      type(o.form, "title", "secret")
      const id = add(o.form, 1)
      if (name === "після відмови")
        o.refuse({ code: "command.busy", fate: "not_applied" })
      else o.fake.hold = isCard
      await o.save()
      expect(shownLines(o.form)).toEqual([[id, 1]])
      o.runtime.dispose()
      await settle()
      expect(o.form.getState().state).toBe("purged")
      expect(o.form.getState().sections).toEqual({})
    }
  )
})

describe("типові значення нового рядка", () => {
  const [qty, comment] = catalogEntrySection().attributes
  // `DEFAULT` бази — літерали: правило клієнта тут під судом.
  const DEFAULTS = { qty: 3, comment: null, tags: [] }
  const document = {
    ...task,
    tabularSections: [
      catalogEntrySection({
        attributes: [
          // Реквізит із `DEFAULT` каталог обов'язковим не називає.
          { ...qty!, required: false, defaultValue: 3 },
          comment!,
          catalogEntryAttribute({
            name: "tags",
            column: "tags",
            required: false,
            array: true,
            defaultValue: { empty: true },
          }),
          // Пише лише сервер: права вставки немає.
          catalogEntryAttribute({
            name: "rank",
            column: "rank",
            type: "Integer",
            required: false,
            insert: false,
            update: false,
            defaultValue: 5,
          }),
        ],
      }),
    ],
  }
  async function withLine() {
    const o = await opened(TASK, document, DEFAULTS)
    type(o.form, "title", "first")
    expect(
      o.form.getState().change([{ section: "lines", type: "add" }])
    ).toEqual(["ok"])
    return { ...o, id: linesOf(o.form).lines.at(-1)!.key }
  }

  it("літерал і `empty` видно до збереження, і їх несе дріт; реквізиту без права вставки немає ніде", async () => {
    const o = await withLine()
    expect(linesOf(o.form).lines).toStrictEqual([
      { key: o.id, values: { ref: o.id, qty: 3, tags: [] } },
    ])
    await o.save()
    expect(o.sent()).toStrictEqual([[{ id: o.id, qty: 3, tags: [] }]])
    expect(o.form.getState()).toMatchObject({
      stage: "existing",
      state: "idle",
    })
    expect(o.lines()).toMatchObject([{ ref: o.id, qty: 3, tags: [] }])
  })

  it("після втраченої відповіді й правки шапки рядок із типовими різниці не дає", async () => {
    const o = await withLine()
    o.loseAnswer()
    o.fake.hold = isCard
    await o.save()
    expect(o.form.getState().stage).toBe("checking")
    type(o.form, "title", "second")
    o.fake.hold = undefined
    while (o.fake.pending.length > 0) {
      o.fake.deliverAll()
      await settle()
    }
    // Рядки прочитано, і порівнювати було що.
    expect(o.lines()).toMatchObject([{ ref: o.id, qty: 3, tags: [] }])
    expect(o.form.getState()).toMatchObject({
      stage: "existing",
      state: "conflict",
      edited: new Set(["title"]),
      transferBlockedBy: new Set(),
    })
    expect(linesOf(o.form)).toMatchObject({ edited: false, server: undefined })
    expect(o.form.getState().transfer).toBeDefined()
  })

  it.each(["відповідь дійшла", "відповідь загублено, шапку змінено"])(
    "числове типове `Numeric` і `BigInt` у шапці й рядку зберігається без правок і різниці не дає: %s",
    async (name) => {
      const numbers = [
        catalogEntryAttribute({
          name: "price",
          column: "price",
          type: "Numeric",
          precision: 20,
          scale: 10,
          required: false,
          defaultValue: 1e-7,
        }),
        catalogEntryAttribute({
          name: "count",
          column: "count",
          type: "BigInt",
          required: false,
          defaultValue: 3,
        }),
      ]
      const o = await opened(TASK, {
        ...task,
        attributes: [...task.attributes, ...numbers],
        tabularSections: [catalogEntrySection({ attributes: numbers })],
      })
      type(o.form, "title", "first")
      o.form.getState().change([{ section: "lines", type: "add" }])
      const { key: id } = linesOf(o.form).lines.at(-1)!
      // База віддає `numeric` із масштабом колонки.
      o.hook((lines) => lines.map((l) => ({ ...l, price: "0.0000001000" })))
      if (name === "відповідь дійшла") await o.save()
      else await lost(o, () => type(o.form, "title", "second"))
      const sent = { price: "0.0000001", count: "3" }
      expect(o.runs()).toMatchObject([{ values: sent }])
      expect(o.sent()).toStrictEqual([[{ id, ...sent }]])
      expect(o.form.getState()).toMatchObject({
        stage: "existing",
        ...(name === "відповідь дійшла"
          ? { state: "idle", edited: new Set() }
          : { state: "conflict", edited: new Set(["title"]) }),
        transferBlockedBy: new Set(),
      })
      expect(linesOf(o.form)).toMatchObject({
        edited: false,
        server: undefined,
        lines: [{ key: id, values: { price: "0.0000001000", count: 3n } }],
      })
    }
  )

  it("масив поліморфних посилань із порожнім типовим: на дріт не йде, запис проходить", async () => {
    const watched = catalogEntryAttribute({
      name: "watched",
      column: "watched_id",
      type: "Ref",
      array: true,
      required: false,
      pair: task.attributes.find((a) => a.name === "subject")!.pair!,
      defaultValue: { empty: true },
    })
    watched.pair = { ...watched.pair!, typeColumn: "watched_type" }
    const [qty] = catalogEntrySection().attributes
    const o = await opened(TASK, {
      ...task,
      attributes: [...task.attributes, watched],
      tabularSections: [
        catalogEntrySection({
          attributes: [{ ...qty!, required: false, defaultValue: 3 }, watched],
        }),
      ],
    })
    type(o.form, "title", "first")
    o.form.getState().change([{ section: "lines", type: "add" }])
    const { key: id } = linesOf(o.form).lines.at(-1)!
    await o.save()
    expect(o.form.getState()).toMatchObject({
      stage: "existing",
      state: "idle",
    })
    expect(o.runs()).toHaveLength(1)
    expect(o.runs()[0]!.values).toStrictEqual({ org_id: S, title: "first" })
    expect(o.sent()).toStrictEqual([[{ id, qty: 3 }]])
    // Фейк ставить NULL: масиву пар, який поставила б база, не бере й декодер.
    expect(o.rows()).toHaveLength(1)
  })

  it("`null` у `add` перекриває типове й на дроті: база свого не ставить", async () => {
    const o = await opened(TASK, document, DEFAULTS)
    type(o.form, "title", "first")
    o.form
      .getState()
      .change([{ section: "lines", type: "add", values: { qty: null } }])
    const { key: id } = linesOf(o.form).lines.at(-1)!
    await o.save()
    expect(o.sent()).toStrictEqual([[{ id, qty: null, tags: [] }]])
    expect(o.lines()).toMatchObject([{ ref: id, qty: null }])
  })
})

it("нова картка: з утратою доступу причина застосунку зникає разом зі спробою", async () => {
  const TEXT = "Клієнт закритий"
  const o = await opened()
  type(o.form, "title", "secret")
  o.refuse({
    code: "command.rejected",
    reason: "client-closed",
    fate: "not_applied",
    problems: [{ code: "client-closed", message: { uk: TEXT } }],
  })
  await o.save()
  expect(o.form.getState().error).toMatchObject({
    problems: [{ message: { uk: TEXT } }],
  })
  await o.events.accessLost()
  await settle()
  expect(JSON.stringify(o.form.getState())).not.toContain(TEXT)
})

describe("закриття рантайму", () => {
  it("після відмови: введене зникає в самому сповіщенні про закриття", async () => {
    const o = await opened()
    type(o.form, "title", "secret")
    o.refuse({ code: "command.busy", fate: "not_applied" })
    await o.save()
    o.runtime.dispose()
    expect(o.heard.at(-1)).toBe("final/purged")
    expect(o.form.getState()).toMatchObject({ values: {}, canSave: false })
  })

  it("під час запису: теж", async () => {
    const o = await opened()
    type(o.form, "title", "secret")
    o.wire.hold = true
    o.form.save()
    o.runtime.dispose()
    await settle()
    expect(o.form.getState()).toMatchObject({ state: "purged", values: {} })
  })
})

describe("корінь скоупу", () => {
  it("ключ дає сервер: після успіху форма працює з ним", async () => {
    const o = await opened(ORG)
    await o.save()
    expect(o.runs()[0]).not.toHaveProperty("id")
    expect(o.written()).toBe(1)
    expect(o.form.getState()).toMatchObject({ stage: "existing" })
    expect(o.form.getState().key).toEqual(expect.any(String))
  })

  it("невідомий наслідок — форма кінцева, також після «Скасувати показ»", async () => {
    const o = await opened(ORG)
    o.loseAnswer()
    await o.save()
    expect(o.form.getState()).toMatchObject({
      stage: "final",
      state: "unknown",
      canSave: false,
    })
    expect(o.form.getState().dismiss?.()).toBe(true)
    expect(o.form.getState()).toMatchObject({ stage: "final", canSave: false })
    expect(o.form.save()).toBe(false)
    expect(o.form.atRisk()).toBe("nothing")
    expect(o.runs()).toHaveLength(1)
    expect(o.written()).toBe(1)
  })
})

describe("«Зберегти й провести» новий документ", () => {
  const LINE = { qty: 3 }
  /** Новий документ із шапкою й рядком; що пішло на дріт — `sent`. */
  async function document() {
    const o = await opened(TASK, postedTask)
    type(o.form, "title", "mine")
    expect(
      o.form
        .getState()
        .change([{ section: "lines", type: "add", values: LINE }])
    ).toEqual(["ok"])
    const sent = () =>
      o.wire.calls.flatMap(({ request }) =>
        request.type === "run" ? [request.batch ?? [request.operation]] : []
      )
    return { ...o, sent }
  }

  it("подвійний натиск — один run [create, post]; форма показує проведений", async () => {
    const o = await document()
    const state = o.form.getState()
    expect([state.post?.(), state.post?.()]).toEqual([true, false])
    expect(o.form.getState()).toMatchObject({ state: "saving", action: "post" })
    expect(o.form.getState().post).toBeUndefined()
    expect(o.form.save()).toBe(false)
    await settle()
    expect(o.sent().map((ops) => ops.map(({ action }) => action))).toEqual([
      ["create", "post"],
    ])
    expect(o.rows()).toHaveLength(1)
    expect(o.form.getState()).toMatchObject({
      stage: "existing",
      state: "idle",
      posted: true,
      values: { title: "mine" },
    })
    // Форма прочитаного рядка вміє й скасувати.
    expect(o.form.getState().unpost).toBeDefined()
  })

  it("відмова проведення: на сервері нічого, введене ціле, повтор іде з тим самим ключем", async () => {
    const o = await document()
    o.fake.postingRefuses = true
    o.form.getState().post!()
    await settle()
    expect(o.rows()).toHaveLength(0)
    const refused = o.form.getState()
    expect(refused).toMatchObject({
      ...{ stage: "new", state: "failed", action: "post", carried: true },
      values: { title: "mine" },
    })
    expect(refused.sections.lines!.lines).toMatchObject([{ values: LINE }])
    o.fake.postingRefuses = false
    refused.post!()
    await settle()
    const [first, second] = o.sent()
    expect(second).toEqual(first)
    expect(o.rows()).toHaveLength(1)
    expect(o.form.getState()).toMatchObject({ stage: "existing", posted: true })
  })

  it("відповідь загублено: знайдений документ показано проведеним, другого run немає", async () => {
    const o = await document()
    o.loseAnswer()
    o.form.getState().post!()
    await settle()
    expect(o.sent()).toHaveLength(1)
    expect(o.form.getState()).toMatchObject({
      ...{ stage: "existing", state: "idle", posted: true },
      edited: new Set(),
    })
  })
})

describe("форму відкрито за адресою: до створення сесія нічого не читала", () => {
  const RESTORED = "f".repeat(64)
  it.each<{
    case: string
    /** Що стається між створенням і читанням рядка. */
    between?: (o: Awaited<ReturnType<typeof opened>>, id: string) => void
    after: "idle" | "conflict"
    notes: string | null
  }>([
    { case: "чужої зміни немає", after: "idle", notes: "later" },
    {
      case: "чужа зміна",
      between: (o, id) => void o.fake.edit(TASK, id, { notes: "theirs" }),
      after: "conflict",
      notes: "theirs",
    },
    {
      case: "читання принесло іншу епоху",
      between: (o) => void (o.fake.epoch = RESTORED),
      after: "conflict",
      notes: null,
    },
  ])("набір під час «Зберегти», $case → $after", async (one) => {
    const o = await opened(TASK, undefined, undefined, false)
    type(o.form, "title", "first")
    o.wire.hold = true
    o.form.save()
    type(o.form, "notes", "later")
    await settle()
    const id = o.runs()[0]!.id!
    const run = o.fake.server.run
    o.fake.server.run = async (request) => {
      const value = await run.call(o.fake.server, request)
      o.fake.server.run = run
      one.between?.(o, id)
      return value
    }
    o.wire.release()
    await settle()
    // Створення своє в кожному випадку: чуже судить лише збереження.
    expect(o.form.getState()).toMatchObject({
      stage: "existing",
      state: "idle",
      canSave: true,
      storeAhead: one.after === "conflict",
      edited: new Set(["notes"]),
    })
    await o.save()
    expect(o.form.getState().state).toBe(one.after)
    expect(o.form.getState().values.notes).toBe("later")
    expect(o.fake.row(TASK, id)!.values.notes).toBe(one.notes)
  })
})
