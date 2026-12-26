import { frozenValues, type CommandError } from "simetra/model"
import { createFormController } from "simetra/ui/model"
import { describe, expect, it } from "vitest"
import { catalogEntry } from "../../../model/runtime/__tests__/entries"
import {
  PURGED,
  fakeReader,
  fakeWriter,
  live,
  section,
  snapshot,
} from "./form-ports"

// Рядки збереженого документа в мить, якої сервер фейка сам не дає. Рядки на
// дроті й на сервері судить `form-controller-core.test.ts`.

const A = "00000000-0000-4000-8000-0000000000a1"
const B = "00000000-0000-4000-8000-0000000000a2"
const LOST: CommandError = { code: "command.unavailable", fate: "unknown" }
const BUSY: CommandError = { code: "command.busy", fate: "not_applied" }

const line = (key: string, lineNumber: number, more = {}) => ({
  key,
  values: frozenValues({ ref: key, lineNumber, qty: lineNumber, ...more }),
})
const card = (
  version: number,
  { lines = [line(A, 1), line(B, 2)], complete = true } = {}
) =>
  snapshot(live(version), {
    tabularSections: { lines: section(lines, complete) },
  })
const cell = (qty: unknown, rowId = A) =>
  ({
    section: "lines",
    type: "cell",
    rowId,
    attribute: "qty",
    value: qty,
  }) as const

function opened(first = card(1)) {
  const reader = fakeReader()
  reader.set(first)
  const writer = fakeWriter()
  const form = createFormController({ entry: catalogEntry(), reader, writer })
  form.subscribe(() => {})
  const lines = () => form.getState().sections.lines!
  const qty = () => lines().lines.map(({ values }) => values.qty)
  return { reader, writer, form, lines, qty }
}

describe("коли рядки можна почати правити", () => {
  it("рядки показаної версії не прочитано повністю: весь виклик відмовлено", () => {
    const o = opened(card(1, { complete: false }))
    expect(o.lines().blocked).toBe("unread")
    expect(
      o.form.getState().change([{ field: "title", value: "x" }, cell(5)])
    ).toEqual(["unread", "unread"])
    expect(o.form.getState().edited).toEqual(new Set())
    o.reader.show(card(1))
    expect(o.form.getState().change([cell(5)])).toEqual(["ok"])
  })

  it("кадр старіший за сховище: рядки, яких людина не бачила, не затерто", () => {
    const o = opened()
    const old = o.form.getState()
    o.reader.show(card(2, { lines: [line(A, 1), line(B, 2, { qty: 9 })] }))
    expect(old.change([cell(5)])).toEqual(["stale-row"])
    expect(o.lines().edited).toBe(false)
    expect(o.form.getState().change([cell(5)])).toEqual(["ok"])
    expect(o.qty()).toEqual([5, 9])
  })

  it("чернетка почата над старішою версією: спершу «Скасувати»; ТЧ, яку вона вже тримає, правиться далі", () => {
    const o = opened()
    o.form.getState().change([{ field: "title", value: "mine" }])
    o.reader.show(card(2))
    expect(o.lines().blocked).toBe("ahead")
    expect(o.form.getState().change([cell(5)])).toEqual(["ahead"])
    expect(o.form.getState().cancel!()).toBe(true)
    expect(o.form.getState().change([cell(5)])).toEqual(["ok"])
    o.reader.show(card(3))
    expect(o.lines().blocked).toBeUndefined()
    expect(o.form.getState().change([cell(6)])).toEqual(["ok"])
    // Базою лишається версія, з якої правку почато: чуже судить `conflict`.
    o.form.save()
    expect(o.writer.attempts[0]!.base).toEqual({ expectedVersion: 2 })
  })

  it("рядок, якого писати не можна, рядків ТЧ теж не бере", () => {
    const o = opened()
    o.reader.show({ ...card(1), writable: "stale-client", editable: false })
    expect(o.form.getState().change([cell(5)])).toEqual(["stale-client"])
  })
})

describe("вміст запису", () => {
  it("`undefined` у клітинці — відмова кодека, а не мовчазний пропуск", () => {
    const o = opened()
    expect(o.form.getState().change([cell(undefined)])).toEqual(["ok"])
    expect(o.lines().lineErrors).toMatchObject({
      [A]: { qty: { code: "command.invalid", path: "qty" } },
    })
    expect(o.form.save()).toBe(false)
  })

  it("доступ утрачено, доки летів запис: послані рядки не повертаються", async () => {
    const o = opened()
    o.form.getState().change([cell(5)])
    o.form.save()
    o.reader.show(PURGED)
    await o.writer.attempts[0]!.succeed(2)
    o.reader.show(card(2, { lines: [], complete: false }))
    expect(o.qty()).toEqual([])
  })

  it("рядки йдуть у порядку номерів, без номера, власника й невідомого цій версії значення", () => {
    const o = opened(
      card(1, {
        lines: [
          line(B, 2, { parent: "p", comment: "b" }),
          line(A, 1, { comment: undefined }),
        ],
      })
    )
    expect(o.qty()).toEqual([1, 2])
    o.form.getState().change([cell(5)])
    o.form.save()
    expect(o.writer.attempts[0]).toMatchObject({ values: {} })
    expect(o.writer.attempts[0]!.lines).toStrictEqual({
      lines: [
        { ref: A, qty: 5 },
        { ref: B, qty: 2, comment: "b" },
      ],
    })
  })

  it.each([
    ["failed", BUSY],
    ["unknown", LOST],
  ] as const)(
    "%s лишає введені рядки, і їх можна зберегти знову",
    async (state, error) => {
      const o = opened()
      o.form.getState().change([cell(5)])
      o.form.save()
      await o.writer.attempts[0]!.refuse(state, error)
      expect(o.qty()).toEqual([5, 2])
      expect(o.lines()).toMatchObject({ edited: true, blocked: undefined })
      expect(o.form.atRisk()).toBe("unsaved")
      if (state === "unknown") expect(o.form.getState().dismiss!()).toBe(true)
      expect(o.form.save()).toBe(true)
      expect(o.writer.attempts[1]!.lines).toEqual(o.writer.attempts[0]!.lines)
    }
  )
})

describe("вибір рядків у conflict", () => {
  async function conflicted(theirs: ReturnType<typeof card>) {
    const o = opened()
    o.form.getState().change([cell(5)])
    o.form.save()
    await o.writer.attempts[0]!.refuse("conflict", {
      code: "command.conflict",
      fate: "not_applied",
    })
    o.reader.show(theirs)
    return o
  }

  it("чужих рядків ще не прочитано: ні вибору, ні перенесення", async () => {
    const o = await conflicted(card(2, { complete: false }))
    expect(o.lines()).toMatchObject({ server: { read: false } })
    expect(o.lines().choice).toBeUndefined()
    const { transfer, transferBlockedBy } = o.form.getState()
    expect(transfer).toBeUndefined()
    expect(transferBlockedBy).toEqual(new Set(["lines"]))
  })

  it("значення, якого ця версія не знає: «мої» затерли б його, лишається «серверна»", async () => {
    const o = await conflicted(
      card(2, {
        lines: [
          // Декодер викидає значення, якого каталог не знає.
          { ...line(A, 1), values: frozenValues({ ref: A, lineNumber: 1 }) },
        ] as never,
      })
    )
    expect(o.lines().choice!.mineBlocked).toBe(true)
    expect(o.lines().choice!.choose("mine")).toBe(false)
    expect(o.form.getState().transfer).toBeUndefined()
    expect(o.lines().choice!.choose("server")).toBe(true)
    expect(o.form.getState().transfer).toBeDefined()
  })
})
