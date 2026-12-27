import type { CatalogEntry, CommandError } from "simetra/model"
import { describe, expect, it } from "vitest"
import {
  catalogEntry,
  catalogEntryAttribute,
} from "../../../model/runtime/__tests__/entries"
import { TASK, key, settle, taskValues, watch } from "./core-support"
import {
  K,
  cardOf,
  harness,
  rowOf,
  shown,
  withoutRows,
} from "./overlay-harness"

/*
 * Дата документа, послана днем, повертається моментом (`client-write.md`
 * «`update`: база — клітинки й версія»). День — значення, яке людина бачила над
 * власним записом, що ще летить: він база наступної правки. Пояс проєкту —
 * Київ, а день моменту в UTC — попередній. Кожен сценарій іде обома шляхами
 * звірки: за полями й за версією (`beforeWrite`).
 */

const DAY = "2026-12-25"
/** 00:30 of the day in Kyiv. */
const MOMENT = "2026-12-24T22:30:00.123456Z"
/** 10:00 and 11:00 of the day in Kyiv. */
const TEN = "2026-12-25T08:00:00.000000Z"
const ELEVEN = "2026-12-25T09:00:00.000000Z"

const entry = catalogEntry()
const documentEntry: CatalogEntry = {
  ...entry,
  attributes: [
    ...entry.attributes,
    catalogEntryAttribute({
      name: "date",
      column: "date",
      type: "DateTime",
      update: true,
      autotime: true,
    }),
  ],
}

const conflict = {
  ok: false,
  error: { code: "command.conflict", reason: "fields", fate: "not_applied" },
}
const BUSY: CommandError = { code: "command.busy", fate: "not_applied" }

/** Documents at 10:00, 11:00 of the day; the first is on a card, its `run`s wait. */
async function opened(beforeWrite = false) {
  const h = harness(undefined, {
    objects: [documentEntry],
    ...(beforeWrite ? { beforeWrite: [TASK] } : {}),
  })
  h.fake.momentOf = () => MOMENT
  h.fake.insert(TASK, { ...taskValues(1), date: TEN })
  h.fake.insert(TASK, { ...taskValues(2), date: ELEVEN })
  const card = cardOf(h.core)
  watch(card)
  await settle()
  h.port.hold = true
  const row = () => shown(rowOf(card))
  const { version } = row()
  return {
    h,
    card,
    row,
    version,
    server: () => h.fake.row(TASK, K)!.values.date,
    wire: () =>
      h.port.requests.map(
        ({ operation }) => operation as Record<string, unknown>
      ),
    answer: async () => {
      h.port.release()
      await settle()
    },
    edit: (date: string, base: string, expectedVersion = version) =>
      h.core.update(
        TASK,
        K,
        { date },
        { expectedVersion, baseValues: { date: base } }
      ),
  }
}

describe.each([
  ["by fields", false],
  ["by version", true],
])("a document date sent as a day (%s)", (_, beforeWrite) => {
  it("the time erased on the same day is an edit: it is sent over the moment, and the row gets a new one", async () => {
    const o = await opened(beforeWrite)
    const m = o.edit(DAY, TEN)
    // У польоті поле показує день, а рядок — момент сервера.
    expect(o.row()).toMatchObject({
      values: { date: TEN },
      fields: { date: { state: "pending", value: DAY } },
    })
    await o.answer()
    expect(await m.settled).toMatchObject({ ok: true })
    expect(o.wire()).toMatchObject([
      { values: { date: DAY }, expectedValues: { date: TEN } },
    ])
    expect(o.row()).toMatchObject({
      state: "synced",
      values: { date: MOMENT },
      fields: {},
    })
  })

  it("a foreign change of the time within the same day is a conflict that keeps the day", async () => {
    const o = await opened(beforeWrite)
    o.h.fake.edit(TASK, K, { date: ELEVEN })
    const m = o.edit(DAY, TEN)
    await o.answer()
    expect(await m.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict" },
    })
    await settle()
    expect(o.server()).toBe(ELEVEN)
    expect(o.row()).toMatchObject({
      values: { date: ELEVEN },
      fields: { date: { state: "conflict", value: DAY } },
    })
  })

  it.each([
    ["the row of the answer", false],
    ["a re-read: the answer has no row", true],
  ])(
    "a second edit over the day in flight goes over the moment of %s, never over the day",
    async (_, omitted) => {
      const o = await opened(beforeWrite)
      if (omitted) o.h.port.transform = withoutRows as typeof o.h.port.transform
      const first = o.edit(DAY, TEN)
      const second = o.edit(ELEVEN, DAY)
      await o.answer()
      expect(await first.settled).toMatchObject({ ok: true })
      await o.answer()
      expect(await second.settled).toMatchObject({ ok: true })
      expect(o.wire()[1]).toMatchObject({
        values: { date: ELEVEN },
        expectedValues: { date: MOMENT },
      })
      expect(o.server()).toBe(ELEVEN)
    }
  )

  it("an edit begun over the day and saved after the answer is a conflict: the version of the caller does not vouch for the time", async () => {
    const o = await opened(beforeWrite)
    const first = o.edit(DAY, TEN)
    await o.answer()
    const written = await first.settled
    if (!written.ok) throw new Error("the first edit was refused")
    const second = o.edit(ELEVEN, DAY, written.writtenVersions[0])
    expect(o.h.port.runs).toBe(1)
    expect(await second.settled).toEqual(conflict)
    expect(o.server()).toBe(MOMENT)
  })

  it.each([
    ["alone", false],
    ["behind an own edit of another field", true],
  ])(
    "a foreign time read while the own answer still travels is a conflict, %s: the version of that row is no proof",
    async (_, between) => {
      const o = await opened(beforeWrite)
      const first = o.edit(DAY, TEN)
      // Сервер записав, а відповідь ще в дорозі.
      let deliver: () => void = () => {}
      o.h.port.transform = (value) =>
        new Promise((resolve) => (deliver = () => resolve(value)))
      await o.answer()
      expect(o.server()).toBe(MOMENT)
      o.h.port.transform = undefined
      const theirs = "2026-12-25T10:00:00.000000Z"
      o.h.fake.edit(TASK, K, { date: theirs })
      o.card.refresh()
      await settle()
      expect(o.row()).toMatchObject({
        values: { date: theirs },
        fields: { date: { state: "pending", value: DAY } },
      })
      const seen = o.row().version
      if (between)
        void o.h.core.update(
          TASK,
          K,
          { title: "mine" },
          { expectedVersion: seen, baseValues: { title: o.row().values.title } }
        )
      const second = o.edit(ELEVEN, DAY, seen)
      deliver()
      await settle()
      await o.answer()
      expect(await first.settled).toMatchObject({ ok: true })
      expect(o.h.port.runs).toBe(between ? 2 : 1)
      expect(await second.settled).toEqual(conflict)
      expect(o.server()).toBe(theirs)
    }
  )

  it("an own edit of another field on either side of the day does not break the chain", async () => {
    const o = await opened(beforeWrite)
    const title = (from: string, to: string) =>
      o.h.core.update(
        TASK,
        K,
        { title: to },
        { expectedVersion: o.version, baseValues: { title: from } }
      )
    void title("t1", "a")
    void o.edit(DAY, TEN)
    void title("a", "b")
    const last = o.edit(ELEVEN, DAY)
    for (let i = 0; i < 4; i++) await o.answer()
    expect(o.h.port.runs).toBe(4)
    expect(await last.settled).toMatchObject({ ok: true })
    expect(o.wire()[3]).toMatchObject({ expectedValues: { date: MOMENT } })
  })

  it("a foreign change of another field before the own write: the next edit is a conflict, nothing is lost", async () => {
    const o = await opened(beforeWrite)
    o.h.fake.edit(TASK, K, { notes: "theirs" })
    const first = o.edit(DAY, TEN)
    const second = o.edit(ELEVEN, DAY)
    await o.answer()
    await o.answer()
    expect(await first.settled).toMatchObject({ ok: true })
    expect(await second.settled).toEqual(conflict)
    expect(o.server()).toBe(MOMENT)
  })

  it.each([
    ["same day", TEN],
    ["another day", "2026-12-25T22:00:00.000000Z"],
  ])(
    "a foreign time after the own answer (%s) is a conflict: the day alone does not vouch for it",
    async (_, theirs) => {
      const o = await opened(beforeWrite)
      const first = o.edit(DAY, TEN)
      const second = o.edit(ELEVEN, DAY)
      // Чужа зміна — між власним записом і рядком, що його підтвердить.
      o.h.port.transform = (value) => {
        if (o.h.port.requests.length === 1)
          o.h.fake.edit(TASK, K, { date: theirs })
        return withoutRows(value)
      }
      await o.answer()
      expect(await first.settled).toMatchObject({ ok: true })
      // До `settled`: запис, що пішов, чекав би відповіді вічно.
      expect(o.h.port.runs).toBe(1)
      expect(await second.settled).toEqual(conflict)
      expect(o.server()).toBe(theirs)
    }
  )

  it("the same day again over the day in flight is no edit: the time is not rewritten", async () => {
    const o = await opened(beforeWrite)
    const first = o.edit(DAY, TEN)
    const again = o.edit(DAY, DAY)
    await o.answer()
    expect(await first.settled).toMatchObject({ ok: true })
    expect(o.h.port.runs).toBe(1)
    expect(await again.settled).toMatchObject({ ok: true, rows: [undefined] })
  })

  it("another day over the day in flight is an edit", async () => {
    const o = await opened(beforeWrite)
    void o.edit(DAY, TEN)
    const second = o.edit("2026-12-26", DAY)
    await o.answer()
    await o.answer()
    expect(await second.settled).toMatchObject({ ok: true })
    expect(o.h.port.runs).toBe(2)
  })

  it("the day was refused: the next edit takes the moment it stood over", async () => {
    const o = await opened(beforeWrite)
    o.h.port.refuse = BUSY
    const first = o.edit(DAY, TEN)
    await o.answer()
    expect(await first.settled).toMatchObject({ ok: false })
    o.h.port.refuse = undefined
    const second = o.edit(ELEVEN, DAY)
    await o.answer()
    expect(await second.settled).toMatchObject({ ok: true })
    expect(o.wire()[1]).toMatchObject({ expectedValues: { date: TEN } })
  })

  it("the answer was lost and the day was written: the next edit is a conflict, not a silent write", async () => {
    const o = await opened(beforeWrite)
    o.h.fake.afterWrite = "unknown"
    const first = o.edit(DAY, TEN)
    await o.answer()
    expect(await first.settled).toMatchObject({ ok: false })
    o.h.fake.afterWrite = undefined
    const second = o.edit(ELEVEN, DAY)
    await o.answer()
    expect(await second.settled).toEqual(conflict)
    expect(o.server()).toBe(MOMENT)
  })
})

describe("a list over a day in flight", () => {
  it("keeps the order and the filter by the moment of the server until the answer", async () => {
    const o = await opened()
    // 08:00: пізніше за день як текст, раніше за момент рядка в польоті.
    const early = "2026-12-25T06:00:00.000000Z"
    o.h.fake.insert(TASK, { ...taskValues(3), date: early })
    const list = o.h.core.view({
      kind: "full",
      object: TASK,
      where: { attribute: "date", op: "gte", value: early },
      orderBy: [{ attribute: "date", direction: "asc" }],
    })
    watch(list)
    await settle()
    const keys = () => list.getSnapshot().rows.map((r) => r.key)
    expect(keys()).toEqual([key(3), key(1), key(2)])
    void o.edit(DAY, TEN)
    expect(keys()).toEqual([key(3), key(1), key(2)])
    expect(list.getSnapshot()).toMatchObject({
      status: "ready",
      needsRefresh: false,
    })
    expect(shown(list.getSnapshot().rows[1]!).fields.date).toMatchObject({
      value: DAY,
    })
    await o.answer()
    // 00:30 — уже поза відбором «від 08:00»: рядок судять за моментом.
    expect(keys()).toEqual([key(3), key(2)])
  })
})
