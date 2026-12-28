import { mutationStatus } from "simetra/data"
import { frozenValues, type CommandError } from "simetra/model"
import {
  createFormController,
  type FormController,
  type FormWriter,
} from "simetra/ui/model"
import { describe, expect, it } from "vitest"
import { catalogEntry } from "../../../model/runtime/__tests__/entries"
import type { DraftLine, LineEdit } from "../draft"
import { problemsOf } from "../draft-view"
import { draftSteps } from "./draft-steps"
import {
  HIDDEN,
  PURGED,
  SERVER,
  fakeReader,
  fakeWriter,
  live,
  section,
  snapshot,
} from "./form-ports"
import { EMPTY, LOST, opened as openedNew } from "./new-record-ports"

// Відкриті причини відмови: місце — за рядками, які пішли в запит, а знімає
// причину лише зміна значення її місця.

const A = "00000000-0000-4000-8000-0000000000a1"
const B = "00000000-0000-4000-8000-0000000000a2"
const C = "00000000-0000-4000-8000-0000000000a3"
const ENTRY = catalogEntry()

type Reason = string | undefined | { path?: string; code: string; en?: string }
const refusal = (...reasons: Reason[]) =>
  ({
    code: "command.rejected",
    reason: "fill.required",
    fate: "not_applied",
    problems: reasons.map((one) => {
      const {
        path,
        code,
        en = undefined,
      } = typeof one === "object" ? one : { path: one, code: "fill.required" }
      return {
        code,
        ...(path === undefined ? {} : { path }),
        ...(en === undefined ? {} : { message: { en } }),
      }
    }),
  }) satisfies CommandError

const line = (key: string, lineNumber: number, more = {}) => ({
  key,
  values: frozenValues({
    ...{ ref: key, lineNumber, qty: lineNumber, comment: null },
    ...more,
  }),
})
const card = (
  version = 1,
  { lines = [line(A, 1), line(B, 2)], complete = true } = {}
) =>
  snapshot(live(version, { ...SERVER, posted: false }), {
    tabularSections: { lines: section(lines, complete) },
  })
const cell = (rowId: string, attribute: string, value: unknown) =>
  ({ section: "lines", type: "cell", rowId, attribute, value }) as const
const remove = (rowId: string) =>
  ({ section: "lines", type: "remove", rowId }) as const
const order = (...rowIds: string[]) =>
  ({ section: "lines", type: "order", rowIds }) as const

/** Місця відкритих причин за порядком. */
const placesOf = (form: FormController) =>
  form.getState().reasons.map(({ place }) => place)
const enter = (
  form: FormController,
  ...changes: Parameters<ReturnType<FormController["getState"]>["change"]>[0]
) => expect(form.getState().change(changes)).toEqual(changes.map(() => "ok"))

function opened(first = card()) {
  const reader = fakeReader()
  reader.set(first)
  const writer = fakeWriter()
  const ports: FormWriter = {
    update: writer.update,
    posting: {
      posted: "posted",
      post: (content, base) => writer.update(content ?? { values: {} }, base),
      unpost: (base) => writer.update({ values: {} }, base),
    },
  }
  const form = createFormController({ entry: ENTRY, reader, writer: ports })
  form.subscribe(() => {})
  const refuse = (error: CommandError) =>
    writer.attempts.at(-1)!.refuse("failed", error)
  return { reader, writer, form, refuse }
}
/** Обидва рядки введено й послано, а сервер відмовив. */
async function refused(...reasons: Reason[]) {
  const o = opened()
  enter(o.form, cell(A, "comment", "a"), { field: "title", value: "mine" })
  expect(o.form.save()).toBe(true)
  const error = refusal(...reasons)
  await o.refuse(error)
  return { ...o, error }
}

describe("місця причин", () => {
  it("номер рядка — серед посланих, а не чинних; порядок — як прийшли", async () => {
    const o = await refused(
      "lines.1.qty",
      undefined,
      "title",
      "lines.0",
      "lines"
    )
    const places = [
      { section: "lines", rowId: B, field: "qty" },
      undefined,
      { field: "title" },
      { section: "lines", rowId: A },
      { section: "lines" },
    ]
    expect(placesOf(o.form)).toEqual(places)
    const state = o.form.getState()
    expect(state).toMatchObject({ reasonsTotal: 5, reasonsCut: false })
    expect(state.reasons.map(({ index }) => index)).toEqual([0, 1, 2, 3, 4])
    expect(state.reasons[1]!.refusal).toEqual({
      ...o.error,
      problems: [{ code: "fill.required" }],
    })
    // Причина лишається за своїм рядком, хоч він уже перший.
    enter(o.form, order(B, A))
    expect(placesOf(o.form)).toEqual(places.slice(0, 4))
    enter(o.form, remove(A))
    expect(placesOf(o.form)).toEqual(places.slice(0, 3))
  })

  it("форма ловить і одну причину; обрізаний перелік позначено", async () => {
    const o = opened()
    enter(o.form, { field: "title", value: "mine" })
    o.form.save()
    const error = {
      ...refusal("lines.0.qty"),
      problemsTruncated: true,
    } as const
    await o.refuse(error)
    expect(o.form.getState()).toMatchObject({
      reasons: [{ index: 0, refusal: error }],
      reasonsTotal: 1,
      reasonsCut: true,
      error,
    })
  })

  it("ТЧ не надіслано: рядки показаної версії, над якою йде запис", async () => {
    const o = opened(card(1, { lines: [line(B, 2), line(A, 1)] }))
    expect(o.form.getState().post!()).toBe(true)
    await o.refuse(refusal("lines.1.qty"))
    expect(o.writer.attempts[0]!.lines).toBeUndefined()
    expect(placesOf(o.form)).toEqual([
      { section: "lines", rowId: B, field: "qty" },
    ])
    enter(o.form, cell(A, "qty", 9))
    expect(placesOf(o.form)).toHaveLength(1)
    enter(o.form, remove(B))
    expect(placesOf(o.form)).toEqual([])
  })

  it.each([
    ["рядки не дочитано", card(1, { complete: false })],
    ["показано вже іншу версію", card(2)],
  ])("ТЧ не надіслано, %s: причина всієї ТЧ", async (_, shown) => {
    const o = opened()
    enter(o.form, { field: "title", value: "mine" })
    o.reader.show(shown)
    expect(o.form.save()).toBe(true)
    // Рядки, прочитані згодом, могли бути вже не тими.
    o.reader.show(card(1))
    await o.refuse(refusal("lines.1.qty"))
    expect(placesOf(o.form)).toEqual([{ section: "lines", field: "qty" }])
  })

  it("картка, відкрита наново, рядків спроби не знає: причина всієї ТЧ", () => {
    const row = live(1)
    const o = opened(
      snapshot(
        {
          ...row,
          mutation: {
            ...{ id: "m1", state: "failed", error: refusal("lines.1.qty") },
            ...{ retry: undefined, cancel: () => true },
          },
        } as unknown as typeof row,
        { tabularSections: { lines: section([line(A, 1), line(B, 2)]) } }
      )
    )
    expect(placesOf(o.form)).toEqual([{ section: "lines", field: "qty" }])
    expect(o.form.getState().sections.lines!.error).toBeDefined()
  })

  it("інший об'єкт причини місця тут не має", async () => {
    const o = await refused()
    enter(o.form, { field: "title", value: "again" })
    o.form.save()
    await o.refuse({
      ...refusal("title", "lines.0.qty"),
      object: { kind: "Catalog", name: "Other" },
    })
    expect(placesOf(o.form)).toEqual([undefined, undefined])
  })
})

describe("що знімає причину", () => {
  it("лише зміна значення її місця; давнє значення її не вертає", async () => {
    const o = await refused("lines.0.qty", "lines.1.qty", "title", undefined)
    const [first, second, title, whole] = o.form.getState().reasons
    enter(o.form, { field: "notes", value: "n" }, cell(A, "comment", "b"))
    const after = o.form.getState().reasons
    // Той самий об'єкт: інакше кожна правка перемалювала б усі рядки.
    expect(after).toHaveLength(4)
    expect(after[0]).toBe(first)
    expect(after[1]).toBe(second)
    expect(after[2]).toBe(title)
    expect(after[3]).toBe(whole)
    // Те саме значення — не зміна.
    enter(o.form, cell(A, "qty", 1), { field: "title", value: "mine" })
    expect(o.form.getState().reasons).toEqual(after)
    enter(o.form, cell(A, "qty", 5), { field: "title", value: "x" })
    enter(o.form, cell(A, "qty", 1), { field: "title", value: "mine" })
    expect(o.form.getState().reasons).toEqual([second, whole])
    expect(o.form.getState()).toMatchObject({
      reasonsTotal: 4,
      error: o.error,
    })
  })

  it("перша правка місця, якого чернетка не тримала: те саме значення — не зміна", async () => {
    const o = opened()
    expect(o.form.getState().post!()).toBe(true)
    await o.refuse(refusal("title", "lines.0.qty"))
    enter(o.form, { field: "title", value: "server" }, cell(A, "qty", 1))
    expect(placesOf(o.form)).toHaveLength(2)
    enter(o.form, { field: "title", value: "mine" }, cell(A, "qty", 2))
    expect(placesOf(o.form)).toEqual([])
  })

  it("причину рядка — будь-яка його клітинка, причину всієї ТЧ — будь-яка зміна рядків", async () => {
    const o = await refused("lines.0", "lines.1", "lines")
    expect(o.form.getState().sections.lines!.error).toMatchObject({
      problems: [{ path: "lines" }],
    })
    enter(o.form, cell(B, "comment", "b"))
    expect(placesOf(o.form)).toEqual([{ section: "lines", rowId: A }])
    expect(o.form.getState().sections.lines!.error).toBeUndefined()
    enter(o.form, cell(A, "comment", "b"))
    expect(o.form.getState()).toMatchObject({ reasons: [], reasonsTotal: 3 })
    expect(o.form.getState().error).toBeUndefined()
  })

  it.each([
    ["додано", { section: "lines", type: "add" } as const],
    ["видалено", remove(B)],
    ["переставлено", order(B, A)],
  ])("рядок %s: причини всієї ТЧ немає, клітинки — є", async (_, change) => {
    const o = await refused("lines", "lines.0.qty")
    enter(o.form, change)
    expect(placesOf(o.form)).toEqual([
      { section: "lines", rowId: A, field: "qty" },
    ])
  })

  it("правка шапки, поки запис летів, причини не знімає", async () => {
    const o = opened()
    enter(o.form, { field: "title", value: "" })
    o.form.save()
    enter(o.form, { field: "title", value: "later" })
    await o.refuse(refusal("title"))
    expect(placesOf(o.form)).toEqual([{ field: "title" }])
    enter(o.form, { field: "title", value: "after" })
    expect(placesOf(o.form)).toEqual([])
  })

  it("наступний запис прибирає всі, також без місця; вдалий їх не вертає", async () => {
    const o = opened()
    enter(o.form, cell(A, "comment", "a"))
    expect(o.form.getState().post!()).toBe(true)
    await o.refuse(refusal("lines.0.qty", undefined))
    expect(o.form.getState().reasons).toHaveLength(2)
    o.form.save()
    const NONE = { reasons: [], reasonsTotal: 0, reasonsCut: false }
    expect(o.form.getState()).toMatchObject(NONE)
    await o.writer.attempts[1]!.succeed(2)
    o.reader.show(card(2))
    expect(o.form.getState()).toMatchObject(NONE)
    expect(o.form.getState().error).toBeUndefined()
  })

  // Рядки ТЧ форма в цю мить закриває, а сама чернетка — ні.
  it("чернетка: рядок, доданий і видалений, доки запис летів", () => {
    const store = draftSteps()
    const lines: DraftLine[] = [line(A, 1), line(B, 2)]
    const edit = (one: LineEdit) =>
      store.apply({
        ...{ type: "lines", section: "lines", edit: one, lines },
        base: { version: 1 },
      })
    const change = (rowId: string, value: unknown) =>
      edit({ type: "cell", rowId, attribute: "qty", value })
    change(A, 5)
    const sent = { lines: store.now().sections.lines!.lines }
    store.apply({ type: "sent" })
    edit({ type: "add", line: line(C, 3) })
    edit({ type: "order", rowIds: [C, B, A] })
    edit({ type: "remove", rowId: A })
    change(B, 7)
    store.apply({ type: "refused" })
    const error = refusal("lines.0.qty", "lines.1.qty", "lines")
    const open = () =>
      problemsOf(store.now(), error, ENTRY, sent).reasons.map(
        ({ place }) => place
      )
    const ofB = { section: "lines", rowId: B, field: "qty" }
    expect(open()).toEqual([ofB, { section: "lines" }])
    change(C, 4)
    expect(open()).toEqual([ofB])
    change(B, 8)
    expect(open()).toEqual([])
  })

  it("чернетка: `replace` над ТЧ, якої вона не тримала, — зміна лише інших клітинок", () => {
    const store = draftSteps()
    const lines: DraftLine[] = [line(A, 1), line(B, 2)]
    store.apply({ type: "sent" })
    store.apply({ type: "refused" })
    const replace = (next: DraftLine[], errors = {}) =>
      store.apply({
        ...{ type: "lines", section: "lines", base: { version: 1 }, lines },
        edit: { type: "replace", lines: next, errors },
      })
    const error = refusal(
      "lines.0.qty",
      "lines.0.comment",
      "lines.1.qty",
      "lines"
    )
    const open = () =>
      problemsOf(store.now(), error, ENTRY, { lines }).reasons.map(
        ({ index }) => index
      )
    replace([line(A, 1), line(B, 2)])
    expect(open()).toEqual([0, 1, 2, 3])
    replace([line(A, 1, { comment: "x" }), line(B, 2)])
    expect(open()).toEqual([0, 2])
    // Те саме значення, але кодек його вже не бере.
    replace([line(A, 1, { comment: "x" }), line(B, 2)], {
      [B]: { qty: { code: "command.invalid" } },
    })
    expect(open()).toEqual([0])
  })
})

describe("що причини кажуть формі", () => {
  it("поле й ТЧ показують першу відкриту, клітинка — лише в `reasons`; запису не блокують", async () => {
    const o = await refused(
      { path: "title", code: "app.first" },
      { path: "title", code: "app.second" },
      { path: "lines", code: "app.third" },
      { path: "lines", code: "app.fourth" },
      "lines.0.qty"
    )
    const state = o.form.getState()
    expect(state.reasons).toHaveLength(5)
    expect(state.fieldErrors).toEqual({ title: state.reasons[0]!.refusal })
    const lines = state.sections.lines!
    expect(lines.error).toBe(state.reasons[2]!.refusal)
    expect(lines.lineErrors).toEqual({})
    expect(state.error).toBe(o.error)
    expect(state.canSave).toBe(true)
    expect(state.post).toBeDefined()
  })

  it("блокує лише кодек, і його відмова поля стоїть перед причиною", async () => {
    const o = await refused("title", "notes")
    const error: CommandError = {
      code: "command.invalid",
      path: "notes",
      pathKind: "attribute",
    }
    enter(o.form, { field: "notes", value: "x", error })
    const state = o.form.getState()
    expect(state.canSave).toBe(false)
    expect(state.fieldErrors.notes).toEqual(error)
    expect(placesOf(o.form)).toEqual([{ field: "title" }])
  })

  it("«обов'язкове» платформи поруч зі словами застосунку не рахується", async () => {
    const o = await refused("title", {
      ...{ path: "title", code: "app.title" },
      en: "Say what it is",
    })
    expect(o.form.getState()).toMatchObject({
      reasons: [{ index: 1, refusal: { reason: "app.title" } }],
      reasonsTotal: 1,
    })
  })

  it.each([
    ["схований", snapshot(HIDDEN)],
    ["purged", PURGED],
  ])("%s рядок причин не показує", async (_, shown) => {
    const o = await refused("title", undefined)
    o.reader.show(shown)
    expect(o.form.getState()).toMatchObject({
      reasons: [],
      reasonsTotal: 0,
      reasonsCut: false,
    })
  })

  it("доля невідома чи причин немає — без переліку, відмова цілою", async () => {
    const o = await refused()
    expect(o.form.getState()).toMatchObject({
      reasons: [],
      reasonsTotal: 0,
      error: o.error,
    })
    enter(o.form, { field: "title", value: "again" })
    o.form.save()
    const error = { ...refusal("title", "notes"), fate: "unknown" } as const
    await o.writer.attempts[1]!.refuse("unknown", error)
    expect(o.form.getState()).toMatchObject({ reasons: [], error })
  })
})

describe("новий запис", () => {
  it("перша правка поля тим самим значенням, також порожнім, — не зміна", async () => {
    const o = openedNew()
    o.form.save()
    await o.writer.attempts[0]!.refuse("failed", refusal("title", "status"))
    enter(
      o.form,
      { field: "title", value: null },
      { field: "status", value: "Open" }
    )
    expect(placesOf(o.form)).toEqual([{ field: "title" }, { field: "status" }])
    enter(o.form, { field: "status", value: "Closed" })
    expect(placesOf(o.form)).toEqual([{ field: "title" }])
  })

  it("відмова, яку вже зняли деінде, — не дія форми: наявний і новий запис", async () => {
    const existing = await refused("title")
    const created = openedNew()
    enter(created.form, { field: "title", value: "mine" })
    created.form.save()
    await created.writer.attempts[0]!.refuse("failed", refusal("title"))
    for (const { form, writer } of [existing, created]) {
      expect(form.getState()).toMatchObject({ action: "save", carried: true })
      const status = mutationStatus(writer.attempts[0]!.mutation)
      if (status.state !== "failed") throw new Error("not refused")
      status.cancel()
      expect(form.getState()).toMatchObject({
        ...{ action: undefined, carried: false, reasons: [] },
      })
    }
  })

  it("рядок сховано правами: ні причин, ні самої відмови", async () => {
    const o = openedNew()
    enter(o.form, { field: "title", value: "mine" })
    o.form.save()
    await o.writer.attempts[0]!.refuse("unknown", LOST)
    await o.read("read", EMPTY)
    expect(o.form.getState().stage).toBe("new")
    o.form.save()
    const error = { ...refusal("title"), problemsTruncated: true } as const
    await o.writer.attempts[1]!.refuse("failed", error)
    const seen = () => {
      const { reasons, reasonsTotal, reasonsCut, fieldErrors, error } =
        o.form.getState()
      return { reasons, reasonsTotal, reasonsCut, fieldErrors, error }
    }
    // Перша спроба могла записати рядок, тож форма ще перевіряє.
    expect(o.form.getState().stage).toBe("checking")
    expect(seen()).toMatchObject({
      ...{ reasons: [{ index: 0 }], reasonsTotal: 1, reasonsCut: true },
      ...{ fieldErrors: { title: error }, error },
    })
    await o.read("read", snapshot(HIDDEN))
    expect(o.form.getState().state).toBe("hidden")
    expect(seen()).toEqual({
      ...{ reasons: [], reasonsTotal: 0, reasonsCut: false },
      ...{ fieldErrors: {}, error: undefined },
    })
  })

  it("та сама функція: послані рядки, зміна місця, наступний запис", async () => {
    const o = openedNew()
    const add = () => {
      enter(o.form, { section: "lines", type: "add" })
      return o.form.getState().sections.lines!.lines.at(-1)!.key
    }
    const [first, second] = [add(), add()]
    o.form.save()
    await o.writer.attempts[0]!.refuse(
      "failed",
      refusal("lines.1.qty", "lines.0.qty", "title")
    )
    const at = (rowId: string) => ({ section: "lines", rowId, field: "qty" })
    expect(placesOf(o.form)).toEqual([
      at(second),
      at(first),
      { field: "title" },
    ])
    const [kept] = o.form.getState().reasons
    enter(o.form, remove(first), { field: "title", value: "t" })
    expect(o.form.getState().reasons).toEqual([kept])
    expect(o.form.getState().reasons[0]).toBe(kept)
    expect(o.form.getState()).toMatchObject({ reasonsTotal: 3, canSave: true })
    enter(o.form, cell(second, "qty", 2))
    expect(placesOf(o.form)).toEqual([])
    expect(o.form.getState().error).toBeUndefined()
    o.form.save()
    expect(o.form.getState().reasonsTotal).toBe(0)
  })
})
