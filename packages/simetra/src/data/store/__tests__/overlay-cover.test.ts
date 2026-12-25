import type { CommandError } from "simetra/model"
import { describe, expect, it } from "vitest"
import { mutationStatus } from "../mutation-status"
import type { CoreLimits, Mutation, Values } from "../types"
import { TASK, key, settle, type AnyMutationStatus } from "./core-support"
import { K, harness, holdReads, mounted, rowOf, shown } from "./overlay-harness"

/*
 * І-поле (спека відмови поля §5.4): одне правило, за яким новіша мутація
 * знімає покриту відмову, в усіх місцях, де міняється склад черги ключа.
 * Обидві помилки коштують правки: зайве зняття ховає відмову, якої людина ще
 * не бачила, а пропущене лишає стару поряд з новішою. Тож кожне місце має і
 * випадок «виходить», і випадок «лишається».
 */

const BUSY: CommandError = { code: "command.busy", fate: "not_applied" }
/** Refused with a confirming re-read: held reads keep the key busy. */
const INTERNAL: CommandError = { code: "command.internal", fate: "not_applied" }
const LOST: CommandError = { code: "command.unavailable", fate: "unknown" }

/** A mounted task whose `run`s wait for {@link World.answer}. */
async function open(limits?: Partial<CoreLimits>) {
  const h = harness(limits)
  const { card, version } = await mounted(h)
  h.port.hold = true
  const row = () => shown(rowOf(card))
  const fieldsOf = () =>
    Object.fromEntries(
      Object.entries(row().fields).map(([f, m]) => [f, m.value])
    )
  return {
    h,
    row,
    fieldsOf,
    edit: (values: Values, baseValues: Values) =>
      h.core.update(TASK, K, values, { expectedVersion: version, baseValues }),
    command: (values: Values, k = K) =>
      h.core.update(TASK, k, values, { expectedVersion: version }),
    mark: () =>
      h.core.markDeletion(TASK, K, true, { expectedVersion: version }),
    purge: () =>
      h.core.commit((w) => w.purge(TASK, { keys: [K] }), h.core.token()),
    /** Answers the `run` in flight: refused with `error`, else served. */
    async answer(error?: CommandError) {
      h.port.refuse = error
      h.port.release()
      await settle()
      h.port.refuse = undefined
    },
    journal: () => h.inspect.mutations().map((m) => m.id),
  }
}
type World = Awaited<ReturnType<typeof open>>

const statusOf = (m: Mutation): AnyMutationStatus => mutationStatus(m)!
const stateOf = (m: Mutation) => statusOf(m).state

type Write = (t: World) => Mutation
const edit =
  (values: Values, base: Values): Write =>
  (t) =>
    t.edit(values, base)
const command =
  (values: Values): Write =>
  (t) =>
    t.command(values)
const mark: Write = (t) => t.mark()

/** «Що покрито»: the older refusal, the newer mutation, and whether it leaves. */
const RULE: readonly {
  name: string
  older: Write
  newer: Write
  leaves: boolean
}[] = [
  {
    name: "an edit over an edit of its field",
    older: edit({ title: "b" }, { title: "t1" }),
    newer: edit({ title: "c" }, { title: "b" }),
    leaves: true,
  },
  {
    name: "a wider edit over an edit",
    older: edit({ title: "b" }, { title: "t1" }),
    newer: edit({ title: "c", notes: "z" }, { title: "b", notes: "body 1" }),
    leaves: true,
  },
  {
    name: "an edit over a command of its field",
    older: command({ title: "b" }),
    newer: edit({ title: "c" }, { title: "b" }),
    leaves: true,
  },
  {
    name: "a command over a command of its field",
    older: command({ title: "b" }),
    newer: command({ title: "c" }),
    leaves: true,
  },
  {
    name: "a mark over a mark",
    older: mark,
    newer: mark,
    leaves: true,
  },
  {
    // Команда не доводить, що людина бачила відмовлене значення.
    name: "a command without a base over an edit with one",
    older: edit({ title: "b" }, { title: "t1" }),
    newer: command({ title: "c" }),
    leaves: false,
  },
  {
    name: "an edit of one field over a refusal of two",
    older: command({ title: "b", notes: "y" }),
    newer: edit({ title: "c" }, { title: "b" }),
    leaves: false,
  },
  {
    name: "an edit of another field",
    older: command({ title: "b" }),
    newer: edit({ notes: "z" }, { notes: "body 1" }),
    leaves: false,
  },
  {
    name: "a mark over an update",
    older: command({ title: "b" }),
    newer: mark,
    leaves: false,
  },
  {
    name: "an update over a mark",
    older: mark,
    newer: command({ title: "b" }),
    leaves: false,
  },
]

const left = { state: "settled", result: { ok: false } }

describe.each(RULE)("$name: leaves $leaves", ({ older, newer, leaves }) => {
  it.each([
    { on: "a free key", error: BUSY, busy: false },
    { on: "a key the re-read holds", error: INTERNAL, busy: true },
  ])("at the call on $on", async ({ error, busy }) => {
    const t = await open()
    if (busy) holdReads(t.h.fake)
    const refused = older(t)
    await t.answer(error)
    expect(t.h.inspect.keyBusy(TASK, K)).toBe(busy)
    expect(stateOf(refused)).toBe("failed")
    const next = newer(t)
    if (leaves) expect(statusOf(refused)).toMatchObject(left)
    else expect(statusOf(refused)).toHaveProperty("cancel")
    expect(t.journal()).toEqual(leaves ? [next.id] : [refused.id, next.id])
  })

  it("when the refusal settles behind it", async () => {
    const t = await open()
    const refused = older(t)
    const next = newer(t)
    expect(stateOf(next)).toBe("queued")
    await t.answer(BUSY)
    if (leaves) expect(statusOf(refused)).toMatchObject(left)
    else expect(statusOf(refused)).toHaveProperty("cancel")
    // Новіша могла осісти локально, але місця в журналі не втратила.
    expect(t.journal()).toEqual(leaves ? [next.id] : [refused.id, next.id])
  })
})

/*
 * Відмова `command.internal` з відкритим перечитуванням, а людина вже пише
 * нове в те саме поле. `foreign` — таке саме значення тим часом записав інший
 * автор: нове йому суперечить, і рядок показує власний `conflict`, а не стару
 * відмову.
 */
describe("a new update over failed command.internal, its re-read open: the row does not stay failed", () => {
  it.each([
    { form: "with a base", base: { title: "b" }, foreign: false },
    { form: "without a base", base: undefined, foreign: false },
    { form: "with a base", base: { title: "b" }, foreign: true },
    { form: "without a base", base: undefined, foreign: true },
  ])(
    "$form, the same value written by another author: $foreign",
    async ({ base, foreign }) => {
      const t = await open()
      const write = (title: string, over: Values | undefined) =>
        over === undefined ? t.command({ title }) : t.edit({ title }, over)
      holdReads(t.h.fake)
      const refused = write("b", base && { title: "t1" })
      if (foreign) t.h.fake.edit(TASK, K, { title: "b" })
      await t.answer(INTERNAL)
      expect(t.row().state).toBe("failed")
      expect(t.h.inspect.keyBusy(TASK, K)).toBe(true)

      const newer = write("c", base)
      // Уже на виклику: `ok` новішої зняв би стару відмову й сам.
      expect(t.journal()).toEqual([newer.id])
      expect(await refused.settled).toEqual({ ok: false, error: INTERNAL })
      expect(t.row().state).not.toBe("failed")
      expect(t.fieldsOf()).toEqual({ title: "c" })

      t.h.fake.hold = undefined
      t.h.fake.deliverAll()
      await settle()
      await t.answer()
      if (foreign) {
        expect(t.row().state).toBe("conflict")
        expect(await newer.settled).toMatchObject({
          ok: false,
          error: { code: "command.conflict" },
        })
        // Набране лишається в полі: чужим для бази воно не затерте.
        expect(t.fieldsOf()).toEqual({ title: "c" })
        expect(t.h.fake.row(TASK, K)!.values.title).toBe("b")
        return
      }
      expect(t.row()).toMatchObject({ state: "synced", values: { title: "c" } })
      expect(await newer.settled).toMatchObject({ ok: true })
      expect(t.journal()).toEqual([])
      expect(t.h.fake.row(TASK, K)!.values.title).toBe("c")
    }
  )
})

it("a refusal a command does not cover keeps its value, base and retry", async () => {
  const t = await open()
  const refused = t.edit({ title: "b" }, { title: "t1" })
  await t.answer(BUSY)
  const next = t.command({ notes: "z", title: "x" })
  await t.answer(BUSY)
  statusOf(next).cancel!()
  await settle()
  expect(t.fieldsOf()).toEqual({ title: "b" })
  statusOf(refused).retry!()
  await t.answer()
  expect(t.h.fake.row(TASK, K)!.values).toMatchObject({
    title: "b",
    notes: "body 1",
  })
})

describe("an erased refusal is covered by any newer mutation", () => {
  // Правило йде після циклу: інакше старшу судили б, поки її сусіди ще не
  // стерті, і вона лишилась би назавжди.
  it("a newer refusal of other fields: only the newest stays", async () => {
    const t = await open()
    const older = t.command({ title: "b" })
    await t.answer(BUSY)
    const newer = t.command({ notes: "y" })
    await t.answer(BUSY)
    expect(t.journal()).toEqual([older.id, newer.id])
    t.purge()
    expect(t.h.inspect.mutations()).toMatchObject([
      { id: newer.id, state: "failed", erased: true },
    ])
    expect(statusOf(older)).toMatchObject(left)
  })

  it("a newer mutation in flight: the refusal leaves, no write starts", async () => {
    const t = await open()
    const older = t.edit({ title: "b" }, { title: "t1" })
    await t.answer(BUSY)
    const newer = t.command({ notes: "y" })
    const { runs } = t.h.port
    t.purge()
    expect(statusOf(older)).toMatchObject(left)
    expect(t.h.inspect.mutations()).toMatchObject([
      { id: newer.id, state: "pending", erased: true },
    ])
    expect(t.h.port.runs).toBe(runs)
  })

  // Долі `unknown` людина ще не бачила: стирання її не ховає.
  it("an unknown one stays until the newer settles ok", async () => {
    const t = await open()
    const older = t.edit({ title: "b" }, { title: "t1" })
    const newer = t.command({ title: "c" })
    await t.answer(LOST)
    t.purge()
    expect(statusOf(older)).toMatchObject({
      state: "unknown",
      dismiss: expect.any(Function),
    })
    expect(stateOf(newer)).toBe("pending")
    await t.answer()
    expect(await newer.settled).toMatchObject({ ok: true })
    expect(stateOf(older)).toBe("settled")
    expect(t.journal()).toEqual([])
  })
})

describe("a newer mutation that drops without a run", () => {
  const ERASED = { ok: false, error: { code: "data.mutation-erased" } }
  const CHANGED: CommandError = {
    code: "command.unauthenticated",
    reason: "session-changed",
    fate: "not_applied",
  }

  /** A newer edit that started and waits for the re-read of its base: no `run` yet. */
  async function waiting(
    older: Write,
    error: CommandError,
    // Типова новіша відмови не покриває: забирає її лише стирання.
    { write, takes }: { write: Write; takes: boolean } = {
      write: edit({ notes: "z" }, { notes: "body 1" }),
      takes: false,
    }
  ) {
    const t = await open()
    const refused = older(t)
    await t.answer(error)
    // Непідтверджена клітинка: правка стартує з перечитування, а не з `run`.
    t.h.core.commit((w) => w.markStale(TASK, [K], 9), t.h.core.token())
    holdReads(t.h.fake)
    const { runs } = t.h.port
    const newer = write(t)
    expect(stateOf(newer)).toBe("pending")
    expect(t.journal()).toEqual(takes ? [newer.id] : [refused.id, newer.id])
    expect(t.h.port.runs).toBe(runs)
    const drop = async () => {
      t.purge()
      t.h.fake.hold = undefined
      t.h.fake.deliverAll()
      await settle()
      // Стан — до `settled`: надісланий `run` інакше висів би до тайм-ауту.
      expect(t.h.port.runs).toBe(runs)
      expect(stateOf(newer)).toBe("dropped")
      expect(await newer.settled).toMatchObject(ERASED)
      expect(t.h.inspect.keyBusy(TASK, K)).toBe(false)
    }
    return { t, refused, newer, drop }
  }

  // Обидві долі хост дістав через `settled`, а значення стерто з правами:
  // порожній журнал нічого не ховає.
  it("an erased refusal leaves for it: the journal is empty, both settled", async () => {
    const { t, refused, drop } = await waiting(
      edit({ title: "b" }, { title: "t1" }),
      BUSY
    )
    await drop()
    expect(t.journal()).toEqual([])
    expect(await refused.settled).toMatchObject({ ok: false, error: BUSY })
    expect(statusOf(refused)).toMatchObject(left)
  })

  // Новіша забрала відмову ще на своєму виклику, тож стирання бере останню
  // копію правки: обидві долі хост має з `settled` (§5.11).
  describe("the newer one took the refusal over at its call", () => {
    async function replaced() {
      const w = await waiting(edit({ title: "b" }, { title: "t1" }), BUSY, {
        write: edit({ title: "c" }, { title: "b" }),
        takes: true,
      })
      expect(statusOf(w.refused)).toMatchObject(left)
      return w
    }

    it("erased before its run: the journal is empty, both settled refused, nothing is sent", async () => {
      const { t, refused, drop } = await replaced()
      const { version } = t.h.fake.row(TASK, K)!
      await drop()
      expect(t.journal()).toEqual([])
      expect(await refused.settled).toMatchObject({ ok: false, error: BUSY })
      expect(t.h.fake.row(TASK, K)).toMatchObject({
        version,
        values: { title: "t1" },
      })
    })

    it("not erased: it runs with its value over the base it took", async () => {
      const { t, newer } = await replaced()
      t.h.fake.hold = undefined
      t.h.fake.deliverAll()
      await settle()
      expect(stateOf(newer)).toBe("pending")
      expect(t.h.port.requests.at(-1)!.operation).toMatchObject({
        values: { title: "c" },
        // Відмовлене «b» до сервера не дійшло: база — те, що було під ним.
        expectedValues: { title: "t1" },
      })
      await t.answer()
      expect(await newer.settled).toMatchObject({ ok: true })
      expect(t.h.fake.row(TASK, K)!.values.title).toBe("c")
    })
  })

  it("an erased unknown stays: nobody has shown its fate", async () => {
    const { t, refused, drop } = await waiting(
      edit({ title: "b" }, { title: "t1" }),
      LOST
    )
    await drop()
    expect(t.journal()).toEqual([refused.id])
    expect(statusOf(refused)).toMatchObject({
      state: "unknown",
      dismiss: expect.any(Function),
    })
  })

  // Та, що чекала в черзі, вийшла зі стиранням і не покриває нікого.
  it("an erased refusal stays when the newer one never started", async () => {
    const t = await open()
    holdReads(t.h.fake)
    const refused = t.edit({ title: "b" }, { title: "t1" })
    await t.answer(INTERNAL)
    const newer = t.edit({ notes: "z" }, { notes: "body 1" })
    expect(stateOf(newer)).toBe("queued")
    t.purge()
    expect(await newer.settled).toMatchObject(ERASED)
    expect(t.h.inspect.mutations()).toMatchObject([
      { id: refused.id, state: "failed", erased: true },
    ])
    expect(statusOf(refused)).toHaveProperty("cancel")
  })

  // Стирання бере чергу цілою. Стерта лише новіша лишила б у журналі
  // значення, на яке прав уже немає; новіша іншого ключа чужої не бере.
  it("a purge erases the older refusal too, and only of its key", async () => {
    const t = await open()
    const other = t.command({ title: "x" }, key(2))
    await t.answer(BUSY)
    const { t: same, refused, drop } = await waiting(mark, BUSY)
    await drop()
    expect(same.journal()).toEqual([])
    expect(stateOf(refused)).toBe("settled")
    t.command({ title: "c" })
    t.purge()
    expect(t.h.inspect.mutations()).toMatchObject([
      { id: other.id, state: "failed", erased: false },
      { erased: true },
    ])
  })

  // Відмову зі значенням забирає лише мутація, що стоїть у журналі, а не
  // та, що з нього випадає: інакше обидві правки зникли б без сліду.
  it.each([
    {
      name: "a refusal it covers in part",
      older: command({ title: "b", notes: "y" }),
      error: BUSY,
      fields: { title: "b", notes: "y" },
    },
    {
      name: "an unknown it covers",
      older: command({ title: "b" }),
      error: LOST,
      fields: { title: "b" },
    },
  ])("$name keeps its value", async ({ older, error, fields }) => {
    const t = await open()
    const refused = older(t)
    const newer = t.command({ title: "c" })
    await t.answer(error)
    expect(stateOf(newer)).toBe("pending")
    await t.answer(CHANGED)
    expect(stateOf(newer)).toBe("dropped")
    expect(t.journal()).toEqual([refused.id])
    expect(t.fieldsOf()).toEqual(fields)
  })
})

describe("a covered unknown", () => {
  /** An `unknown` edit with a newer edit of its field in the queue. */
  const lost = async (t: World, newer: Write) => {
    const older = t.command({ title: "b" })
    const next = newer(t)
    await t.answer(LOST)
    expect(statusOf(older)).toMatchObject({
      state: "unknown",
      dismiss: expect.any(Function),
    })
    expect(stateOf(next)).toBe("pending")
    return { older, next }
  }

  it("stays while the newer one flies, and leaves when it settles ok", async () => {
    const t = await open()
    const { older, next } = await lost(t, command({ title: "c" }))
    await t.answer()
    expect(await next.settled).toMatchObject({ ok: true })
    expect(statusOf(older)).toMatchObject(left)
    expect(t.journal()).toEqual([])
    expect(t.fieldsOf()).toEqual({})
  })

  it("stays when a newer one that does not cover it settles ok", async () => {
    const t = await open()
    const { older, next } = await lost(t, command({ notes: "z" }))
    await t.answer()
    expect(await next.settled).toMatchObject({ ok: true })
    expect(stateOf(older)).toBe("unknown")
  })

  it("is in the field again once the newer one is refused and cancelled", async () => {
    const t = await open()
    const { older, next } = await lost(t, command({ title: "c" }))
    await t.answer(BUSY)
    expect(stateOf(older)).toBe("unknown")
    expect(t.fieldsOf()).toEqual({ title: "c" })
    statusOf(next).cancel!()
    await settle()
    expect(stateOf(older)).toBe("unknown")
    expect(t.fieldsOf()).toEqual({ title: "b" })
  })

  it.each([
    { on: "a free key", held: false },
    { on: "a key its own re-read holds", held: true },
  ])("is replaced at the call on $on: the user saw it", async ({ held }) => {
    const t = await open()
    if (held) holdReads(t.h.fake)
    const older = t.command({ title: "b" })
    await t.answer(LOST)
    expect(t.h.inspect.keyBusy(TASK, K)).toBe(held)
    const next = t.command({ title: "c" })
    expect(statusOf(older)).toMatchObject(left)
    expect(t.journal()).toEqual([next.id])
  })

  // Стерта — та сама доля: правило для `unknown` одне.
  it("is replaced at the call once erased, by any newer mutation", async () => {
    const t = await open()
    const older = t.command({ title: "b" })
    await t.answer(LOST)
    t.purge()
    expect(t.h.inspect.mutations()).toMatchObject([
      { id: older.id, state: "unknown", erased: true },
    ])
    const next = t.command({ notes: "z" })
    expect(statusOf(older)).toMatchObject(left)
    expect(t.journal()).toEqual([next.id])
  })

  it("is replaced at the call also while an earlier covering one flies", async () => {
    const t = await open()
    const { older, next } = await lost(t, command({ title: "c" }))
    const last = t.command({ title: "d" })
    expect(stateOf(older)).toBe("settled")
    expect(t.journal()).toEqual([next.id, last.id])
  })

  it("stays at the call of a mutation that does not cover it, under one that does", async () => {
    const t = await open()
    const { older, next } = await lost(t, command({ title: "c" }))
    const last = t.command({ notes: "z" })
    expect(stateOf(older)).toBe("unknown")
    expect(t.journal()).toEqual([older.id, next.id, last.id])
  })

  // Ключ тримає перечитування самої `unknown`: нова правка ще `queued`, і
  // лише доля не дає їй бази, з якої чужий запис `t1` здався б своїм.
  it("hands its base to nobody at the call on a busy key", async () => {
    const t = await open()
    holdReads(t.h.fake)
    const older = t.edit({ title: "b" }, { title: "t1" })
    await t.answer(LOST)
    const next = t.edit({ title: "c" }, { title: "b" })
    expect(stateOf(next)).toBe("queued")
    expect(stateOf(older)).toBe("settled")
    t.h.fake.hold = undefined
    t.h.fake.deliverAll()
    await settle()
    await t.answer()
    expect(await next.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict" },
    })
    expect(t.h.fake.row(TASK, K)!.values.title).toBe("t1")
  })

  // Базу `unknown` не передають ні на виклику, ні на осіданні `ok`: чи лягло
  // значення, невідомо, тож `t1` людина вже не бачила.
  it("hands its base to nobody when it leaves at the ok of the newer", async () => {
    const t = await open()
    t.edit({ title: "b" }, { title: "t1" })
    t.edit({ title: "c" }, { title: "t1" })
    const last = t.edit({ title: "d" }, { title: "b" })
    await t.answer(LOST)
    await t.answer()
    expect(await last.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict" },
    })
    expect(t.h.port.runs).toBe(2)
    expect(t.h.fake.row(TASK, K)!.values.title).toBe("c")
  })
})

// Клітинки в команди немає, і для відмовленого `undefined` вона «збігається»:
// лише покриття каже, що база не її. З чужою базою команда взяла б версію рядка
// й лягла б поверх зміни, якої викликач не бачив.
it("a command between a refused undefined and the edit that covers it takes no base", async () => {
  const t = await open()
  const held = t.mark()
  const refused = t.edit({ title: undefined }, { title: "t1" })
  const command = t.command({ title: "c" })
  t.edit({ title: "d" }, { title: "t1" })
  t.h.fake.edit(TASK, K, { notes: "theirs" })
  await t.h.core.revalidate(TASK, { visibleOnly: false })
  await settle()
  expect(t.row().version).toBe(2)
  await t.answer(BUSY)
  expect(stateOf(held)).toBe("failed")
  expect(await refused.settled).toMatchObject({
    ok: false,
    error: { code: "command.invalid" },
  })
  expect(stateOf(refused)).toBe("settled")
  await settle()
  t.h.port.release()
  expect(await command.settled).toMatchObject({
    ok: false,
    error: { code: "command.conflict", reason: "version", currentVersion: 2 },
  })
  const sent = t.h.port.requests
    .map((r) => r.operation)
    .find((op) => op?.action === "update" && op.values?.title === "c")
  expect(sent).toMatchObject({ expectedVersion: 1 })
  expect(t.h.fake.row(TASK, K)).toMatchObject({
    version: 2,
    values: { title: "t1", notes: "theirs" },
  })
})

describe("a call that covers a refusal does not grow the journal", () => {
  const FULL = { ok: false, error: { code: "data.journal-full" } }

  it("on a key the re-read holds", async () => {
    const t = await open({ journalMax: 2 })
    holdReads(t.h.fake)
    const refused = t.command({ title: "b" })
    await t.answer(INTERNAL)
    t.command({ title: "x" }, key(2))
    expect(await t.command({ notes: "z" }).settled).toMatchObject(FULL)
    expect(stateOf(refused)).toBe("failed")
    const next = t.command({ title: "c" })
    expect(stateOf(next)).toBe("queued")
    expect(t.h.inspect.mutations()).toHaveLength(2)
  })

  it("a covered unknown takes the last place: another write is refused, a covering one takes it", async () => {
    const t = await open({ journalMax: 2 })
    const older = t.command({ title: "b" })
    const next = t.command({ title: "c" })
    await t.answer(LOST)
    expect(t.journal()).toEqual([older.id, next.id])
    // Стан — до `await`: прийнята мутація чекала б відповіді й дала б тайм-аут.
    const other = t.command({ title: "x" }, key(2))
    expect(stateOf(other)).toBe("refused")
    expect(await other.settled).toMatchObject(FULL)
    expect(stateOf(older)).toBe("unknown")
    const last = t.command({ title: "d" })
    expect(t.journal()).toEqual([next.id, last.id])
  })

  // Живий попередник — не відмова: місця новій мутації він не звільняє.
  it("a live mutation of the same field is covered by nobody", async () => {
    const t = await open({ journalMax: 1 })
    const live = t.command({ title: "b" })
    expect(await t.command({ title: "c" }).settled).toMatchObject(FULL)
    expect(stateOf(live)).toBe("pending")
  })

  it("a command over a full journal is refused above an edit it does not cover", async () => {
    const t = await open({ journalMax: 1 })
    const refused = t.edit({ title: "b" }, { title: "t1" })
    await t.answer(BUSY)
    expect(stateOf(t.command({ title: "c" }))).toBe("refused")
    expect(stateOf(refused)).toBe("failed")
  })
})
