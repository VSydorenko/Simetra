import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ViewSpec } from "../types"
import { PLACES, ROW, stageOf, type Input } from "./apply-oracle"
import {
  TASK,
  isKeys,
  isValued,
  keysOf,
  settle,
  type FakeRead,
} from "./core-support"
import { T, scopes } from "./rights-support"
import { K1, K2, K3, S } from "./store-support"
import { divergentCell, seen } from "./verdict-divergences"
import { expectMarks, type MarkName } from "./verdict-oracle"
import { openRow, type OpenRow } from "./verdict-world"

/*
 * Хвіст (спека вердикту, А.8 «хвіст», «`denied`», «`absent-newer`», «ліниве
 * поле»): як рядок, чию відповідь відкинуто чи сховано, стає чинним без дії
 * людини, і скількома запитами. Хвіст лічиться запитами сервера, а не чергою
 * сховища: саме їх ядро шле справді.
 */

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

const BOTH = scopes(S, T)
const AT = { object: TASK, key: K1 }
/** The interval of the freshness tick, with a margin. */
const TICK = 61_000

describe("the tail after a refused answer over a live row", () => {
  /** A system re-read started at 20 answers over a row of a read at 40. */
  async function answered(input: Input) {
    const stage = await stageOf(PLACES.readFullAgain, "row", input)
    const { fake } = stage
    const before = new Set(fake.pending)
    const { values, hidden, removed } = await stage.answer()
    const more = fake.pending.filter((read) => !before.has(read))
    stage.close()
    // Крім хвоста цього ключа, відповідь не просить нічого.
    for (const read of more) expect(keysOf(read.query)).toEqual([ROW])
    expect(more.length).toBeLessThanOrEqual(1)
    const { title } = values as { title: number }
    const row = { values: { title }, hidden, removed }
    return { read: 20, seen: seen({ ...row, tail: more.length === 1 }) }
  }

  const kept = seen({ values: { title: 40 }, tail: true })
  const over = (mark: MarkName) => () =>
    answered({ entry: "live", marks: [mark] })
  divergentCell({
    divergence: 1,
    title: "the core: the mark of the section owner",
    expected: kept,
    observe: over("HM*"),
  })
  divergentCell({
    divergence: 2,
    title: "the core: a horizon",
    expected: kept,
    observe: over("HZ:K"),
  })
  divergentCell({
    divergence: 3,
    title: "the core: a buried pair",
    expected: kept,
    observe: over("P:S"),
  })

  // Знімок старший за читання: рядок пари T приніс відсталий сервер.
  const denied = { entry: "live", marks: ["DP<R"], pair: "T" } as const
  divergentCell({
    divergence: 22,
    title: "the core: a visible row moves into a denied pair",
    expected: seen({ ...kept, hidden: true }),
    observe: () => answered(denied),
  })
  it("a lower version from a denied pair changes and asks for nothing", async () => {
    const got = await answered({ ...denied, version: "lower" })
    expect(got.seen).toEqual(seen({ values: { title: 40 } }))
  })
})

/** The visible row moved into the pair the snapshot denies; the tail waits. */
async function movedIntoDenied() {
  const w = await openRow(scopes(S))
  expect(w.rows.get(K1)).toMatchObject({ writtenEpoch: 10 })
  w.hold()
  await w.reread()
  const old = w.fake.take()
  const since = w.epochs.now()
  w.fake.edit(TASK, K1, { title: "20", org: T })
  // Ті самі права новим знімком: жодного рядка прохід не ховає.
  await w.rights(scopes(S))
  expectMarks(w, AT, ["DP"], since)
  expect(w.entry()).toMatchObject({ shown: "10", hidden: false })
  w.until(19)
  old.answer()
  await settle()
  expect(w.entry()).toMatchObject({ hidden: true })
  return w
}

const fail = (read: FakeRead) => read.fail("command.unavailable")

describe("a row hidden in a denied pair", () => {
  it("one tail for the move", async () => {
    const w = await movedIntoDenied()
    expect([w.keyReads(), w.pending()]).toEqual([1, [expect.anything()]])
    w.close()
  })

  divergentCell({
    divergence: 23,
    title: "the core: the tail brings the same denied pair",
    expected: seen({ values: { title: 10 }, hidden: true }),
    async observe() {
      const w = await movedIntoDenied()
      expect(w.epochs.now()).toBe(20)
      w.fake.take(isKeys).answer()
      await settle()
      const title = Number(w.rows.get(K1)?.row?.values.title)
      const { hidden } = w.entry()
      const tail = w.pending().length > 0
      w.close()
      return { read: 20, seen: seen({ values: { title }, hidden, tail }) }
    },
  })

  /** Hidden with no tail, as the refused repeat leaves it (row 23). */
  async function hiddenByDenied() {
    const w = await movedIntoDenied()
    // На `main` повтор рядок показав би, тож того самого стану доводить збій.
    await w.drain(fail)
    return w
  }
  /** Hidden with no tail: the lagging replica gave the tail a lower version. */
  async function hiddenByLower() {
    const w = await openRow(BOTH)
    const lagging = w.fake.clock
    w.fake.edit(TASK, K1, { title: "15" })
    await w.reread()
    w.hold()
    w.commit((c) => c.hide(TASK, [K1]))
    await settle()
    expect(w.keyReads()).toBe(1)
    await w.drain((read) => read.answer(lagging))
    return w
  }
  const STATES = {
    "a denied pair": hiddenByDenied,
    "a lower version": hiddenByLower,
  }
  const WAYS: Record<string, (w: OpenRow, version: number) => unknown> = {
    "the tick": () => vi.advanceTimersByTimeAsync(TICK),
    "`refresh()`": (w) => w.view.refresh(),
    "a change signal": (w, version) => w.signal(version),
  }
  const cases = Object.keys(STATES).flatMap((state) =>
    Object.keys(WAYS).map((way) => [state, way] as const)
  )
  it.each(cases)("after %s: %s returns the row", async (state, way) => {
    const w = await STATES[state as keyof typeof STATES]()
    w.fake.hold = undefined
    const before = w.reads()
    // Хвоста немає: ні негайного, ні з паузою.
    await vi.advanceTimersByTimeAsync(5_000)
    await settle()
    expect([w.entry().hidden, w.reads() - before]).toEqual([true, 0])
    const version = w.fake.edit(TASK, K1, { title: "30", org: S })
    await WAYS[way]!(w, version)
    await settle()
    expect(w.entry()).toMatchObject({ shown: "30", hidden: false })
    expect(w.reads() - before).toBeGreaterThan(0)
    w.close()
  })

  it.each([
    ["the right returns: so does the row", BOTH, true],
    ["the same rights: nothing", scopes(S), false],
  ])("a new snapshot, %s", async (_, rights, returns) => {
    const w = await hiddenByDenied()
    w.fake.hold = undefined
    const before = w.reads()
    await w.rights(rights)
    expect(w.entry()).toMatchObject({
      ...{ shown: returns ? "20" : undefined, hidden: !returns },
    })
    expect(w.reads() > before).toBe(returns)
    w.close()
  })

  // Слот знімок не ховає, тож сам його не перечитує: чекає такту.
  it("the right returns over a `removed` slot: the tick returns the row", async () => {
    const w = await movedIntoDenied()
    w.fake.setObjectScopes(TASK, [S])
    w.fake.take(isKeys).answer()
    await settle()
    expect(w.entry()).toMatchObject({ removed: true })
    w.fake.hold = undefined
    w.fake.setObjectScopes(TASK, undefined)
    const before = w.reads()
    await w.rights(BOTH)
    expect(w.entry()).toMatchObject({ removed: true })
    expect(w.reads()).toBe(before)
    await vi.advanceTimersByTimeAsync(TICK)
    await settle()
    expect(w.entry()).toMatchObject({ shown: "20", removed: false })
    w.close()
  })

  // Склад списку сталий (ADR-0080): рядок без запису для нього новий.
  it.each<ViewSpec>([
    { kind: "full", object: TASK },
    { kind: "keys", object: TASK, keys: [K1] },
  ])("the right returns, no entry, $kind: only the hint", async (spec) => {
    const w = await openRow(BOTH, spec)
    w.fake.setObjectScopes(TASK, [T])
    await w.rights(scopes(T))
    expect(w.rows.get(K1)).toBeUndefined()
    w.fake.setObjectScopes(TASK, undefined)
    const seenBy = () => {
      const { rows, hasNewRows } = w.view.getSnapshot()
      return [rows.length, hasNewRows]
    }
    const before = w.reads()
    await w.rights(BOTH)
    expect([seenBy(), w.reads()]).toEqual([[0, false], before])
    await vi.advanceTimersByTimeAsync(TICK)
    await settle()
    expect([seenBy(), w.rows.get(K1)]).toEqual([[0, true], undefined])
    w.view.refresh()
    await settle()
    expect([seenBy(), w.entry().shown]).toEqual([[1, false], "10"])
    w.close()
  })
})

describe("a slot that appeared while the tail was in flight", () => {
  /** The tail starts at 20; a read that was under way misses the row. */
  async function slotUnderTail() {
    const w = await openRow(BOTH)
    w.hold()
    await w.reread()
    const older = w.fake.take()
    w.until(19)
    w.commit((c) => c.hide(TASK, [K1]))
    await settle()
    // Частини одного запиту осідають разом, тож доводимо кінець обом.
    const request = [...w.pending()]
    expect([w.epochs.now(), w.keyReads()]).toEqual([20, 1])
    const gone = w.fake.setObjectScopes(TASK, [])
    w.fake.setObjectScopes(TASK, undefined)
    older.answer(gone)
    await settle()
    for (const read of w.pending().filter((r) => !request.includes(r)))
      w.fake.take((other) => other === read).answer(gone)
    await settle()
    expect(w.rows.get(K1)!.removed!.epoch).toBeGreaterThan(20)
    /** Ends the request of the tail; what waits after it was asked anew. */
    const finish = async (end: (read: FakeRead) => void) => {
      for (const read of request) end(w.fake.take((other) => other === read))
      await settle()
    }
    return { w, finish }
  }

  divergentCell({
    divergence: 17,
    title: "the core: the tail brings the row",
    expected: seen({ removed: true, tail: true }),
    async observe() {
      const { w, finish } = await slotUnderTail()
      await finish((read) => read.answer())
      await settle()
      const { removed } = w.entry()
      const tail = w.keyReads() === 1
      // Поставлений хвіст і повертає рядок: нової події не було.
      if (tail) {
        await w.drain()
        expect(w.entry()).toMatchObject({ shown: "10", removed: false })
      }
      w.close()
      return { read: 20, seen: seen({ removed, tail }) }
    },
  })

  it("a read started after the slot returns the row", async () => {
    const { w, finish } = await slotUnderTail()
    await finish(fail)
    await settle()
    expect(w.entry()).toMatchObject({ removed: true })
    w.fake.hold = undefined
    await w.reread()
    expect(w.entry()).toMatchObject({ shown: "10", removed: false })
    w.close()
  })
})

describe("a saved value whose confirming read was refused", () => {
  /** Foreign tombstones evict one another from the only bucket. */
  const NARROW = { tombstonesMax: 2, horizonBuckets: 1 }
  const horizon = (w: OpenRow) =>
    w.commit((c) => c.purge(TASK, { keys: [K2, K3, "u"] }))
  const REASONS: Record<
    string,
    readonly [(w: OpenRow) => unknown, readonly MarkName[]]
  > = {
    "the horizon": [horizon, ["DP<R", "HZ:K", "HZ:S", "HZ:T"]],
    // Скоуп рядків невідомий, пару T заборонено: знімок мітить власника, а
    // шапка лишається живою.
    "the mark of the section owner": [
      (w) => {
        w.lines(w.start(), "unknown", w.rows.get(K1)!.version)
        return w.rights(scopes(S))
      },
      ["DP", "HM*"],
    ],
  }
  const cases = Object.keys(REASONS).flatMap((reason) => [
    [reason, "title", 1] as const,
    [reason, "notes", 2] as const,
  ])

  // На `main` відповідь під позначкою пише сам `put` (рядки 1 і 2), тож хвоста
  // тут ще немає: точний хвіст судять клітинки вище. Б1, закривши їх, міняє
  // межу на рівність.
  it.each(cases)("%s, %s: %i requests at most", async (reason, field, most) => {
    const card = { kind: "card", ...AT } as const
    const list = { kind: "full", object: TASK } as const
    // Картка тримає ліниве поле; список просить лише хвіст.
    const lazy = field === "notes"
    const w = await openRow(scopes(S), lazy ? card : list, NARROW)
    w.hold()
    const expectedVersion = w.rows.get(K1)!.version
    const value = { [field]: "saved" }
    const m = w.core.update(TASK, K1, value, { expectedVersion })
    // Відповідь команди лінивого поля не несе, тож позначка на неї зайва.
    if (!lazy) horizon(w)
    await settle()
    const old = lazy ? "body 1" : "10"
    expect(w.rows.get(K1)?.row?.values[field]).toBe(old)
    const [confirm, ...others] = w.pending()
    expect([confirm!.object, others]).toEqual([TASK, []])
    const since = w.epochs.now()
    const [place, marks] = REASONS[reason]!
    await place(w)
    expectMarks(w, AT, marks, since)
    const before = w.reads()
    w.fake.take((read) => read === confirm).answer()
    await settle()
    expect(await m.settled).toMatchObject({ ok: true })
    await w.drain()
    // Перечитування з паузою теж запит: далі сервер відповідає сам.
    w.fake.hold = undefined
    await vi.advanceTimersByTimeAsync(5_000)
    await settle()
    const row = w.view.getSnapshot().rows[0]
    expect(isValued(row) && row).toMatchObject({
      ...{ values: value, staleFields: [] },
    })
    expect(w.reads() - before).toBeLessThanOrEqual(most)
    w.close()
  })
})

// І7. Правку старого значення поруч з новою версією зупиняє саме ця відповідь.
describe("a lazy value of an older version is a stale field", () => {
  it.each([
    ["a list read", (w: OpenRow) => w.reread()],
    // Хвіст знімає `hide`; скинуте ним поле — теж не прочитане.
    [
      "the tail",
      async (w: OpenRow) => {
        w.commit((c) => c.hide(TASK, [K1]))
        await settle()
        expect(w.entry()).toMatchObject({ hidden: true })
      },
    ],
  ] as const)("after %s", async (_, read) => {
    const w = await openRow(BOTH, { kind: "card", ...AT })
    const writable = () => w.core.writable(TASK, K1, "notes")
    expect(writable()).toBe("ok")
    w.fake.edit(TASK, K1, { title: "20" })
    w.hold()
    await read(w)
    expect(w.keyReads()).toBeGreaterThan(0)
    // Лише читання списковою формою; дочитування картки чекає.
    for (const list of w.pending().filter(isKeys)) {
      w.fake.take((other) => other === list).answer()
      await settle()
    }
    expect(w.entry()).toMatchObject({ shown: "20", hidden: false })
    expect(writable()).toBe("stale-field")
    await w.drain()
    expect(writable()).toBe("ok")
    w.close()
  })
})

// І8. Позначку зняв хвіст списковою формою: старого значення він не довів.
it("a lazy value the tail did not bring is gone, and the card reads the new one by itself", async () => {
  const w = await openRow(BOTH, { kind: "card", ...AT })
  const notes = () => {
    const shown = w.view.getSnapshot().rows[0]
    return isValued(shown) ? shown.values.notes : shown?.state
  }
  expect(notes()).toBe("body 1")
  w.hold()
  w.commit((c) => c.hide(TASK, [K1]))
  await settle()
  expect(notes()).toBe("hidden")
  w.fake.edit(TASK, K1, { notes: "new" })
  for (const list of w.pending().filter(isKeys)) {
    w.fake.take((other) => other === list).answer()
    await settle()
  }
  expect([w.entry().hidden, notes()]).toEqual([false, undefined])
  await w.drain()
  expect(notes()).toBe("new")
  w.close()
})
