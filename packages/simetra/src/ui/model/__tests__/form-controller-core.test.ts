import { afterEach, describe, expect, it } from "vitest"
import {
  cardReader,
  writerOf,
  type DataRuntime,
  type RowView,
} from "simetra/data"
import type { CatalogEntry } from "simetra/model"
import type { LineEdit } from "../draft"
import { createFormController, type FormController } from "simetra/ui/model"
import {
  OBJECTS,
  POSTING_OBJECTS,
  TASK,
  key,
  seed,
  settle,
} from "../../../data/store/__tests__/core-support"
import { failedWrite } from "../../../data/__tests__/support"
import { createFakeSource } from "../../../data/store/testing/fake-source"
import { serverEvents } from "../../../data/store/testing/server-events"
import {
  createTestRuntime,
  testCatalog,
} from "../../../data/store/testing/test-runtime"
import {
  ORGANIZATION_ID,
  REGISTER_ID,
  catalogEntryRegister,
  catalogRights,
} from "../../../model/runtime/__tests__/entries"

// Контролер над справжнім ядром: обидва порти зібрано лише з публічного входу
// `simetra/data`, як у чужому екрані. Оракул — `run` на дроті й рядок сервера.

const K = key(1)
// Власний запис відповідає лише сервер з епохою версій.
const EPOCH = "e".repeat(64)
const runtimes: DataRuntime[] = []
const releases: (() => void)[] = []
afterEach(() => {
  for (const release of releases.splice(0)) release()
  for (const runtime of runtimes.splice(0)) runtime.dispose()
})

/** Порти екрана, який бере лише публічні входи. */
function formOf(runtime: DataRuntime, entry: CatalogEntry): FormController {
  const writer = writerOf(runtime)
  return createFormController({
    entry,
    reader: cardReader(runtime, {
      object: TASK,
      id: K,
      tabularSections: entry.tabularSections.map(({ name }) => name),
    }),
    writer: {
      update: (content, base) =>
        writer.perform(TASK, "update", { key: K, ...base }, content),
      posting: {
        posted: "posted",
        post: (content, base) =>
          writer.perform(TASK, "post", { key: K, ...base }, content),
        unpost: (base) => writer.perform(TASK, "unpost", { key: K, ...base }),
      },
      marking: {
        marked: "deletionMark",
        set: (mark, base) =>
          writer.perform(TASK, "markDeletion", { key: K, ...base }, { mark }),
      },
    },
  })
}

async function opened(
  forms = 1,
  catalog = OBJECTS,
  lines: Record<string, unknown>[] = []
) {
  const objects = catalog.map((o) => ({ ...o, rights: catalogRights() }))
  const fake = createFakeSource({ objects, epoch: EPOCH })
  seed(fake, 1, 1)
  fake.setLines(TASK, K, "lines", lines)
  const shown = {
    ...testCatalog(objects),
    // Регістр, який пише хук: відмова про нього доходить своїм іменем.
    registers: [catalogEntryRegister({ virtualTables: [] })],
  }
  const made = createTestRuntime({ fake, catalog: shown })
  runtimes.push(made.runtime)
  const open = () => {
    const form = formOf(made.runtime, objects[0]!)
    releases.push(form.subscribe(() => {}))
    return form
  }
  const all = Array.from({ length: forms }, open)
  await settle()
  for (const form of all)
    expect(form.getState().values).toMatchObject({ title: "t1" })
  return {
    fake,
    forms: all,
    form: all[0]!,
    wire: made.wire,
    runtime: made.runtime,
    events: serverEvents(made.runtime),
    runs: () =>
      made.wire.calls.filter(({ request }) => request.type === "run").length,
    server: () => fake.row(TASK, K)!.values as Record<string, unknown>,
    lines: () => fake.linesOf(TASK, K, "lines"),
    /** Операції останнього запису. */
    sent: () => {
      const { request } = made.wire.calls
        .filter((call) => call.request.type === "run")
        .at(-1)!
      if (request.type !== "run") throw new Error("not a run")
      return request.batch ?? [request.operation]
    },
  }
}

const type = (form: FormController, field: string, value: unknown) =>
  expect(form.getState().change([{ field, value }])).toEqual(["ok"])

const versionOf = (row: RowView | undefined) =>
  row !== undefined && "version" in row ? row.version : undefined

describe("контролер форми над ядром", () => {
  it("причина відмови — той самий об'єкт, коли правлять сусіднє місце", async () => {
    const o = await opened(1, OBJECTS, [
      { ref: key(11), lineNumber: 1, qty: 1 },
    ])
    type(o.form, "title", "mine")
    o.wire.replies.push(
      failedWrite({
        code: "command.rejected",
        fate: "not_applied",
        problems: [
          { code: "fill.required", path: "lines.0.qty" },
          { code: "client-closed" },
        ],
      })
    )
    expect(o.form.save()).toBe(true)
    await settle()
    const [cell, whole] = o.form.getState().reasons
    expect(cell!.place).toEqual({
      ...{ section: "lines", rowId: key(11), field: "qty" },
    })
    type(o.form, "title", "later")
    const { reasons } = o.form.getState()
    expect(reasons).toHaveLength(2)
    expect(reasons[0]).toBe(cell)
    expect(reasons[1]).toBe(whole)
  })

  it("зберігає правки одним записом, і форма показує рядок сервера", async () => {
    const o = await opened()
    type(o.form, "title", "mine")
    expect(o.form.atRisk()).toBe("unsaved")
    expect(o.form.save()).toBe(true)
    expect(o.form.atRisk()).toBe("saving")
    await settle()
    expect(o.runs()).toBe(1)
    expect(o.server()).toMatchObject({ title: "mine" })
    expect(o.form.getState()).toMatchObject({
      state: "idle",
      edited: new Set(),
      values: { title: "mine" },
    })
    expect(o.form.atRisk()).toBe("nothing")
  })

  it("два контролери одного рядка: друге збереження — conflict, перша правка ціла; перенесення не пише, далі рівно один запис", async () => {
    const o = await opened(2)
    const [a, b] = o.forms as [FormController, FormController]
    type(a, "title", "from a")
    type(b, "notes", "from b")
    a.save()
    await settle()
    expect(o.server()).toMatchObject({ title: "from a" })
    b.save()
    await settle()
    expect(o.server()).toMatchObject({ title: "from a", notes: "body 1" })
    expect(b.getState()).toMatchObject({
      state: "conflict",
      serverRead: true,
      values: { title: "from a", notes: "from b" },
    })
    const runs = o.runs()
    expect(b.getState().transfer?.()).toBe(true)
    await settle()
    expect(o.runs()).toBe(runs)
    expect(b.getState()).toMatchObject({
      state: "idle",
      base: { version: versionOf(b.getState().shown) },
      values: { notes: "from b" },
    })
    b.save()
    await settle()
    expect(o.runs()).toBe(runs + 1)
    expect(o.server()).toMatchObject({ title: "from a", notes: "from b" })
    expect(b.getState().state).toBe("idle")
  })

  it("зміна зі стану v1 після приходу v2: збереження дає conflict, на сервері чуже значення", async () => {
    const o = await opened()
    const seen = o.form.getState()
    await o.events.foreignChange(TASK, K, { title: "theirs" })
    await settle()
    expect(o.form.getState().values).toMatchObject({ title: "theirs" })
    expect(seen.change([{ field: "title", value: "mine" }])).toEqual(["ok"])
    o.form.save()
    await settle()
    expect(o.form.getState().state).toBe("conflict")
    expect(o.server()).toMatchObject({ title: "theirs" })
  })

  it("відмова й нове збереження: поточні значення, відмови в журналі не лишилось", async () => {
    const o = await opened()
    type(o.form, "title", "first")
    o.wire.replies.push(
      failedWrite({ code: "command.busy", fate: "not_applied" })
    )
    o.form.save()
    await settle()
    expect(o.form.getState()).toMatchObject({ state: "failed" })
    expect(o.form.getState().retry).toBeUndefined()
    type(o.form, "notes", "second")
    o.form.save()
    await settle()
    expect(o.server()).toMatchObject({ title: "first", notes: "second" })
    const { shown } = o.form.getState()
    expect(shown).toMatchObject({ state: "synced" })
    expect(shown).not.toHaveProperty("mutation")
  })

  it("права звужено: значень немає, правка ціла; закритий рантайм правку скидає", async () => {
    const o = await opened()
    type(o.form, "title", "mine")
    await o.events.rightsNarrowed({ hold: true })
    await settle()
    expect(o.form.getState()).toMatchObject({ state: "hidden", values: {} })
    expect(o.form.atRisk()).toBe("unsaved")
    o.runtime.dispose()
    expect(o.form.getState()).toMatchObject({
      state: "purged",
      values: {},
      edited: new Set(),
    })
    expect(o.form.atRisk()).toBe("nothing")
  })
})

/** Документ, що проводиться: `posted` — стан на сервері. */
async function openedDocument(
  posted: boolean,
  lines?: Parameters<typeof opened>[2]
) {
  const o = await opened(1, POSTING_OBJECTS, lines)
  await o.events.foreignChange(TASK, K, { posted, deletionMark: false })
  await settle()
  expect(o.form.getState().posted).toBe(posted)
  const sent = () =>
    o.wire.calls.flatMap(({ request }) => {
      if (request.type !== "run") return []
      const { batch, operation } = request
      return [(batch ?? [operation]).map(({ action }) => action)]
    })
  return { ...o, sent }
}

describe("проведення збереженого документа", () => {
  it.each([
    { act: "post", posted: false, typed: false, sent: ["post"] },
    { act: "post", posted: false, typed: true, sent: ["update", "post"] },
    { act: "unpost", posted: true, typed: false, sent: ["unpost"] },
    { act: "save", posted: true, typed: true, sent: ["update"] },
  ] as const)(
    "подвійний натиск «$act», правки: $typed — один run $sent",
    async ({ act, posted, typed, sent }) => {
      const o = await openedDocument(posted)
      if (typed) type(o.form, "title", "mine")
      const state = o.form.getState()
      const press = () =>
        act === "save" ? o.form.save() : (state[act]?.() ?? false)
      expect([press(), press()]).toEqual([true, false])
      const flying = o.form.getState()
      expect([flying.action, flying.post, flying.unpost]).toEqual([
        act,
        undefined,
        undefined,
      ])
      expect(o.form.save()).toBe(false)
      await settle()
      expect(o.sent()).toEqual([sent])
      expect(o.server()).toMatchObject({
        title: typed ? "mine" : "t1",
        posted: act !== "unpost",
      })
      expect(o.form.getState()).toMatchObject({
        state: "idle",
        posted: act !== "unpost",
        edited: new Set(),
      })
    }
  )

  it.each([
    { act: "post", posted: false, fate: "refused", state: "failed" },
    { act: "save", posted: true, fate: "refused", state: "failed" },
    { act: "post", posted: false, fate: "unknown", state: "unknown" },
  ] as const)(
    "введене лишається: «$act», наслідок $fate",
    async ({ act, posted, fate, state }) => {
      const o = await openedDocument(posted)
      type(o.form, "title", "mine")
      if (fate === "refused") o.fake.postingRefuses = true
      else o.fake.afterWrite = "unknown"
      if (act === "save") o.form.save()
      else o.form.getState().post!()
      await settle()
      const now = o.form.getState()
      expect(now).toMatchObject({ state, values: { title: "mine" } })
      expect([...now.edited]).toEqual(["title"])
      // Відмова не пише нічого; невідомий наслідок показує рядок сервера.
      expect(now.posted).toBe(fate === "unknown" || posted)
      if (fate === "refused")
        expect(o.server()).toMatchObject({ title: "t1", posted })
    }
  )

  it.each([
    { act: "post", posted: false },
    { act: "unpost", posted: true },
  ] as const)(
    "«$act» без правок, відповідь загублено: перечитаний рядок — успіх без помилки",
    async ({ act, posted }) => {
      const o = await openedDocument(posted)
      o.fake.afterWrite = "unknown"
      o.form.getState()[act]!()
      await settle()
      const now = o.form.getState()
      expect(now).toMatchObject({ state: "idle", posted: !posted })
      expect(now.error).toBeUndefined()
      expect(now.shown).not.toHaveProperty("mutation")
    }
  )
})

// Хук зберігання чи проведення пише інший об'єкт або регістр зі звіркою
// прочитаного: сам документ ніхто не міняв, тож перенести чи скинути нема чого.
describe("конфлікт пов'язаних даних", () => {
  const related = (object: string) =>
    failedWrite({
      code: "command.conflict",
      reason: "version",
      object,
      fate: "not_applied",
    })

  it("після «Зберегти» введене на місці, і друге «Зберегти» пише його", async () => {
    const o = await opened()
    type(o.form, "title", "mine")
    o.wire.replies.push(related(ORGANIZATION_ID))
    o.form.save()
    await settle()
    expect(o.runs()).toBe(1)
    expect(o.form.getState()).toMatchObject({
      state: "failed",
      error: { object: { kind: "Catalog", name: "Organization" } },
      values: { title: "mine" },
      edited: new Set(["title"]),
      canSave: true,
    })
    expect(o.server()).toMatchObject({ title: "t1" })
    expect(o.form.save()).toBe(true)
    await settle()
    expect(o.runs()).toBe(2)
    expect(o.server()).toMatchObject({ title: "mine" })
    expect(o.form.getState().state).toBe("idle")
  })

  it("після «Провести» без правок воно знову доступне й проводить", async () => {
    const o = await openedDocument(false)
    o.wire.replies.push(related(REGISTER_ID))
    expect(o.form.getState().post!()).toBe(true)
    await settle()
    const refused = o.form.getState()
    expect(refused).toMatchObject({
      state: "failed",
      error: { object: { kind: "AccumulationRegister", name: "Stock" } },
      posted: false,
    })
    expect(refused.post?.()).toBe(true)
    await settle()
    expect(o.sent()).toEqual([["post"], ["post"]])
    expect(o.form.getState()).toMatchObject({ state: "idle", posted: true })
  })
})

describe("позначка на видалення", () => {
  const marked = async (mark: boolean, posted = false) => {
    const o = await openedDocument(posted)
    await o.events.foreignChange(TASK, K, { deletionMark: mark })
    await settle()
    expect(o.form.getState().marked).toBe(mark)
    return o
  }

  it.each([
    { act: "mark", from: false, posted: false },
    { act: "mark", from: false, posted: true },
    { act: "unmark", from: true, posted: false },
  ] as const)(
    "подвійний натиск «$act», проведений: $posted — одна операція",
    async ({ act, from, posted }) => {
      const o = await marked(from, posted)
      const state = o.form.getState()
      expect([state.mark === undefined, state.unmark === undefined]).toEqual([
        from,
        !from,
      ])
      expect([state[act]!(), state[act]!()]).toEqual([true, false])
      expect(o.form.getState()).toMatchObject({ state: "saving", action: act })
      await settle()
      expect(o.sent()).toEqual([["markDeletion"]])
      expect(o.server()).toMatchObject({ deletionMark: !from, posted: false })
      expect(o.form.getState()).toMatchObject({
        ...{ state: "idle", marked: !from, posted: false },
      })
    }
  )

  it.each([false, true])(
    "з правками дії немає, введене лишається; позначено: %s",
    async (mark) => {
      const o = await marked(mark)
      const before = o.form.getState()
      type(o.form, "title", "mine")
      const now = o.form.getState()
      expect([now.mark, now.unmark]).toEqual([undefined, undefined])
      // Кнопка попереднього кадру правок теж не обходить.
      expect((before.mark ?? before.unmark)!()).toBe(false)
      expect(o.sent()).toEqual([])
      expect(now.values).toMatchObject({ title: "mine" })
    }
  )

  it.each([
    { act: "mark", from: false },
    { act: "unmark", from: true },
  ] as const)(
    "«$act», відповідь загублено: перечитаний рядок — успіх без помилки",
    async ({ act, from }) => {
      const o = await marked(from)
      o.fake.afterWrite = "unknown"
      o.form.getState()[act]!()
      await settle()
      const now = o.form.getState()
      expect(now).toMatchObject({ state: "idle", marked: !from })
      expect(now.error).toBeUndefined()
    }
  )

  it("«mark» не дійшла: рядок без позначки успіхом не є", async () => {
    const o = await marked(false)
    o.wire.replies.push(
      failedWrite({ code: "command.unavailable", fate: "unknown" })
    )
    o.form.getState().mark!()
    await settle()
    expect(o.form.getState()).toMatchObject({ state: "unknown", marked: false })
  })
})

describe("рядки збереженого документа", () => {
  const A = key(11)
  const B = key(12)
  const STORED = [
    { ref: A, lineNumber: 1, qty: 1, comment: "a" },
    { ref: B, lineNumber: 2, qty: 2, comment: "b" },
  ]
  const change = (
    form: FormController,
    ...edits: (LineEdit extends infer E
      ? E extends { type: "add" }
        ? { type: "add" }
        : E
      : never)[]
  ) =>
    form.getState().change(edits.map((edit) => ({ section: "lines", ...edit })))
  const qty = (rowId: string, value: unknown) =>
    ({ type: "cell", rowId, attribute: "qty", value }) as const
  const shown = (form: FormController) =>
    form.getState().sections.lines!.lines.map(({ values }) => values.qty)

  it("змінити, додати й видалити рядок: одна операція, на сервері рівно введене, далі рядки знову правляться", async () => {
    const o = await opened(1, OBJECTS, STORED)
    expect(shown(o.form)).toEqual([1, 2])
    expect(change(o.form, qty(A, 5), { type: "remove", rowId: B })).toEqual([
      "ok",
      "ok",
    ])
    expect(change(o.form, { type: "add" })).toEqual(["ok"])
    const added = o.form.getState().sections.lines!.lines.at(-1)!.key
    expect(change(o.form, qty(added, 7))).toEqual(["ok"])
    expect(o.form.save()).toBe(true)
    expect(change(o.form, qty(A, 9))).toEqual(["saving"])
    await settle()
    expect(o.runs()).toBe(1)
    expect(o.sent()).toHaveLength(1)
    expect(o.lines()).toMatchObject([
      { ref: A, qty: 5, comment: "a" },
      { ref: added, qty: 7 },
    ])
    expect(o.form.getState()).toMatchObject({ state: "idle", canSave: false })
    expect(o.form.getState().sections.lines).toMatchObject({
      edited: false,
      blocked: undefined,
    })
    expect(shown(o.form)).toEqual([5, 7])
    expect(change(o.form, qty(A, 6))).toEqual(["ok"])
  })

  it("видалено останній рядок: на сервері порожньо", async () => {
    const o = await opened(1, OBJECTS, STORED)
    change(o.form, { type: "remove", rowId: A }, { type: "remove", rowId: B })
    o.form.save()
    await settle()
    expect(o.lines()).toEqual([])
    expect(shown(o.form)).toEqual([])
  })

  it("чужий рядок між відкриттям і збереженням: conflict, на сервері чуже, введене видно; без вибору перенесення немає", async () => {
    const o = await opened(1, OBJECTS, STORED)
    change(o.form, qty(A, 5))
    // Сама шапка перенеслась би: не пускають лише рядки.
    type(o.form, "title", "mine")
    const theirs = [...STORED, { ref: key(13), lineNumber: 3, qty: 3 }]
    o.fake.setLines(TASK, K, "lines", theirs)
    o.form.save()
    await settle()
    expect(o.lines()).toMatchObject(theirs)
    const state = o.form.getState()
    expect(state).toMatchObject({ state: "conflict", serverRead: true })
    expect(state.transfer).toBeUndefined()
    expect(state.sections.lines).toMatchObject({
      edited: true,
      server: { read: true, lines: [{}, {}, {}] },
    })
    expect(shown(o.form)).toEqual([5, 2])
    // «Відкинути всі мої зміни» відкриває чужі рядки для правки.
    expect(state.cancel!()).toBe(true)
    expect(shown(o.form)).toEqual([1, 2, 3])
    expect(change(o.form, qty(A, 5))).toEqual(["ok"])
  })

  /** Мої правки рядків і шапки проти чужих рядків, у `conflict`. */
  async function conflicted(theirs: Parameters<typeof STORED.concat>[0][]) {
    const o = await opened(1, OBJECTS, STORED)
    change(o.form, qty(A, 5))
    type(o.form, "title", "mine")
    o.fake.setLines(TASK, K, "lines", theirs as typeof STORED)
    o.form.save()
    await settle()
    expect(o.form.getState().state).toBe("conflict")
    const choice = () => o.form.getState().sections.lines!.choice
    const sent = () =>
      o.wire.calls.flatMap(({ request }) =>
        request.type === "run" ? [request.operation] : []
      )
    return { ...o, choice, sent }
  }
  const ADDED = { ref: key(13), lineNumber: 2, qty: 3, comment: "c" }

  it("«Лишити мої»: без вибору й над новішою версією перенесення немає; далі пише лише «Зберегти»", async () => {
    // Інший видалив мій змінений рядок і додав свій.
    const o = await conflicted([STORED[1]!, ADDED])
    expect(o.choice()).toMatchObject({ chosen: undefined, mineBlocked: false })
    expect(o.form.getState().transfer).toBeUndefined()
    const stale = o.choice()!
    expect(stale.choose("mine")).toBe(true)
    expect(stale.choose("server")).toBe(false)
    expect(o.choice()!.chosen).toBe("mine")
    expect(o.form.getState().transferBlockedBy).toEqual(new Set())
    // Нова версія — нові чужі рядки, яких людина ще не бачила.
    await o.events.foreignChange(TASK, K, { notes: "again" })
    await settle()
    expect(o.choice()!.chosen).toBeUndefined()
    expect(o.form.getState().transfer).toBeUndefined()

    const before = o.sent().length
    o.choice()!.choose("mine")
    expect(o.form.getState().transfer!()).toBe(true)
    await settle()
    expect(o.sent()).toHaveLength(before)
    expect(o.form.getState()).toMatchObject({ state: "idle", canSave: true })
    expect(shown(o.form)).toEqual([5, 2])
    o.form.save()
    await settle()
    expect(o.sent()).toHaveLength(before + 1)
    // Видалений рядок повернувся з тим самим ключем, чужого немає.
    expect(o.lines()).toMatchObject([
      { ref: A, qty: 5 },
      { ref: B, qty: 2 },
    ])
    expect(o.server()).toMatchObject({ title: "mine", notes: "again" })
  })

  it("«Взяти з сервера»: чужі рядки, а правка шапки ціла; рядків запис не несе", async () => {
    const o = await conflicted([STORED[1]!, ADDED])
    o.choice()!.choose("server")
    // Набране після згоди мовчки не зникає: вибір треба зробити знову.
    expect(change(o.form, qty(B, 77))).toEqual(["ok"])
    expect(o.choice()!.chosen).toBeUndefined()
    expect(o.form.getState().transfer).toBeUndefined()
    o.choice()!.choose("server")
    expect(o.form.getState().transfer!()).toBe(true)
    expect(shown(o.form)).toEqual([2, 3])
    expect(o.form.getState()).toMatchObject({
      state: "idle",
      edited: new Set(["title"]),
    })
    o.form.save()
    await settle()
    expect(o.sent().at(-1)).not.toHaveProperty("tabularSections")
    expect(o.lines()).toMatchObject([{ ref: B }, { ref: ADDED.ref }])
    expect(o.server()).toMatchObject({ title: "mine" })
  })

  it("інший змінив лише шапку: питання немає, мої рядки переходять", async () => {
    const o = await conflicted([...STORED])
    expect(o.choice()).toBeUndefined()
    expect(o.form.getState().transfer!()).toBe(true)
    expect(shown(o.form)).toEqual([5, 2])
    o.form.save()
    await settle()
    expect(o.lines()).toMatchObject([{ qty: 5 }, { qty: 2 }])
  })

  it("«Провести» лише зі зміненими рядками несе їх у тому самому пакеті", async () => {
    const o = await openedDocument(false, STORED)
    change(o.form, qty(A, 5))
    expect(o.form.getState().post!()).toBe(true)
    await settle()
    expect(o.sent()).toEqual([["update", "post"]])
    expect(o.lines()).toMatchObject([{ qty: 5 }, { qty: 2 }])
    expect(o.form.getState()).toMatchObject({ state: "idle", posted: true })
  })
})
