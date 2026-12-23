import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  BOTH,
  AT,
  INTERVAL,
  PAUSE,
  LINES,
  SECTION,
  shownFrom,
  readsIn,
  release,
  second,
  passes,
  STATES,
  type State,
  stateOf,
  sectionReads,
} from "./read-path-support"
import { TASK, isSection, settle } from "./core-support"
import { T, scopes } from "./rights-support"
import { K1, S } from "./store-support"
import { expectMarks, placeMarks } from "./verdict-oracle"
import { openRow } from "./verdict-world"

/*
 * Читання після вердикту (спека вердикту, А.2 «Свіжа епоха слота», А.8
 * «`denied`»; план #954, Р-954-13): кілька відповідей у польоті над схованим
 * рядком чи слотом `removed` і повернення права. Запити лічить фейковий сервер.
 */

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(Math, "random").mockReturnValue(0.5)
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe("two answers in flight: the pair moved from S to a marked T", () => {
  const MARKS = { denied: scopes(S), horizon: BOTH }

  /** The older read saw the row in S, the newer one in T under a mark. */
  async function twoAnswers(state: State, mark: keyof typeof MARKS) {
    const w = await openRow(MARKS[mark], undefined, { tombstonesMax: 2 })
    // Другий вигляд: власне перечитування вигляду скасувало б його перше.
    const other = await second(w)
    await STATES[state](w)
    w.hold()
    const inS = w.fake.edit(TASK, K1, { title: "in S" })
    other.refresh()
    await settle()
    const since = w.epochs.now()
    w.view.refresh()
    await settle()
    const [older, newer, ...others] = w.pending()
    expect(others).toEqual([])
    expect(older!.log.request).not.toBe(newer!.log.request)
    w.fake.edit(TASK, K1, { title: "in T", org: T })
    if (mark === "horizon") placeMarks(w, AT, ["HZ:T"])
    // Позначка лише на парі T: ключ і пара S свою відповідь не відкинуть.
    expectMarks(w, AT, mark === "horizon" ? ["HZ:T"] : ["DP<R"], since)
    expect(stateOf(w)).toBe(state)
    const answers = {
      older: () => w.fake.take((r) => r === older).answer(inS),
      newer: () => w.fake.take((r) => r === newer).answer(),
    }
    const give = async (which: keyof typeof answers) => {
      answers[which]()
      await settle()
    }
    return { w, give }
  }

  /** The end: under the denial the row stays as it is, else T is read anew. */
  const cases = [
    ["hidden", "denied", "hidden", 1],
    ["removed", "denied", "removed", 1],
    ["hidden", "horizon", "in T", 2],
    ["removed", "horizon", "in T", 2],
  ] as const

  // Р-954-13: без свіжої епохи слота старіша відповідь зняла б його.
  it.each(cases)(
    "over a %s entry, %s: the newer first, S is never shown",
    async (state, mark, end, requests) => {
      const { w, give } = await twoAnswers(state, mark)
      const shown = shownFrom(w.view)
      const before = w.reads()
      await give("newer")
      expect(stateOf(w)).toBe(state)
      await give("older")
      expect(stateOf(w)).toBe(state)
      await w.drain()
      expect(await readsIn(w, passes(PAUSE))).toBe(0)
      expect(shown()).not.toContain("in S")
      expect(stateOf(w)).toBe(end)
      expect(w.reads() - before).toBe(requests)
      w.close()
    }
  )

  // Старіша відповідь доводить пару S, доки новішої немає: рядок видно законно.
  it.each(cases)(
    "over a %s entry, %s: the older first, S is gone with the newer",
    async (state, mark, end) => {
      const { w, give } = await twoAnswers(state, mark)
      const before = w.reads()
      await give("older")
      expect(stateOf(w)).toBe("in S")
      const shown = shownFrom(w.view)
      await give("newer")
      // Живий запис переїзд ховає, і хвіст на нього один.
      expect(stateOf(w)).toBe("hidden")
      await w.drain()
      expect(await readsIn(w, passes(PAUSE))).toBe(0)
      expect(shown()).not.toContain("in S")
      expect(stateOf(w)).toBe(end === "in T" ? end : "hidden")
      expect(w.reads() - before).toBe(1)
      w.close()
    }
  )
})

// Відповідь старша за позначки й бачить T, а читання, що стартувало після
// позначок, бачило ще S. Першою відмовляє позначка ключа чи пари S, та переїзд
// у позначену T від цього не зникає.
describe("the older answer moved the row into T, its own mark refused it first", () => {
  it.each([
    ["removed", "HM", 1],
    ["removed", "HM*", 1],
    ["removed", "HZ:K", 1],
    ["removed", "HZ:S", 1],
    ["a visible row", "HM", 1],
  ] as const)("%s, %s: S is never shown", async (state, own, requests) => {
    const w = await openRow(BOTH, undefined, { tombstonesMax: 2 })
    const other = await second(w)
    if (state === "removed") await STATES.removed(w)
    w.hold()
    other.refresh()
    await settle()
    const [older] = w.pending()
    const since = w.epochs.now()
    placeMarks(w, AT, ["HZ:T", own])
    expectMarks(w, AT, ["HZ:T", own], since)
    await settle()
    const inS = w.fake.edit(TASK, K1, { title: "in S" })
    const known = w.pending()
    w.view.refresh()
    await settle()
    const [newer, ...none] = w.pending().filter((r) => !known.includes(r))
    expect(none).toEqual([])
    w.fake.edit(TASK, K1, { title: "in T", org: T })
    const kept = state === "removed" ? state : "hidden"
    if (state === "removed") expect(stateOf(w)).toBe(state)
    const shown = shownFrom(w.view)
    w.fake.take((r) => r === older).answer()
    await settle()
    expect(stateOf(w)).toBe(kept)
    w.fake.take((r) => r === newer).answer(inS)
    await settle()
    expect(stateOf(w)).toBe(kept)
    const before = w.reads()
    await w.drain()
    expect(await readsIn(w, passes(PAUSE))).toBe(0)
    expect(w.reads() - before).toBe(requests)
    expect(shown()).not.toContain("in S")
    expect(stateOf(w)).toBe("in T")
    w.close()
  })
})

// Епоху слота оновлює лише суд іншої пари: інакше кожна відмова відсувала б і
// читання, що вже має право зняти слот.
describe("a refusal of the same pair renews no slot", () => {
  it.each(["hidden", "removed"] as const)(
    "over a %s entry: a read after the mark returns the row",
    async (state) => {
      const w = await openRow(BOTH)
      const other = await second(w)
      w.hold()
      other.refresh()
      await settle()
      const [older, ...none] = w.pending()
      expect(none).toEqual([])
      if (state === "hidden") w.write((at) => w.rows.hideKeys(at, [K1]))
      else w.write((at) => w.rows.remove(at, K1, w.start()))
      await settle()
      const tail = w.pending().filter((read) => read !== older)
      expect([tail.length, stateOf(w)]).toEqual([
        state === "hidden" ? 1 : 0,
        state,
      ])
      w.view.refresh()
      await settle()
      const newer = w.pending().at(-1)!
      expect([older, ...tail]).not.toContain(newer)
      w.fake.take((read) => read === older).answer()
      await settle()
      expect(stateOf(w)).toBe(state)
      w.fake.take((read) => read === newer).answer()
      await settle()
      expect(stateOf(w)).toBe("10")
      // Відмова поставила рівно один хвіст, слідом за наявним.
      const before = w.reads()
      const queued = w.keyReads()
      await w.drain()
      expect(queued + w.reads() - before).toBe(tail.length + 1)
      w.close()
    }
  )
})

/** The row in the state, then moved into T, which the snapshot denies. */
async function deniedRow(state: State) {
  const w = await openRow(scopes(S))
  await STATES[state](w)
  w.fake.edit(TASK, K1, { title: "in T", org: T })
  release(w)
  return w
}

describe("views over a row of a denied pair do not read by a circle", () => {
  it.each(["hidden", "removed"] as const)(
    "two views in turn over a %s entry: each reads once an interval",
    async (state) => {
      const w = await openRow(scopes(S))
      const other = await second(w)
      await STATES[state](w)
      w.fake.edit(TASK, K1, { title: "in T", org: T })
      release(w)
      w.view.refresh()
      await passes(INTERVAL / 2)()
      other.refresh()
      await settle()
      expect(stateOf(w)).toBe(state)
      const counts: number[] = []
      for (let n = 0; n < 4; n++)
        counts.push(await readsIn(w, passes(INTERVAL / 2)))
      expect(counts).toEqual([1, 1, 1, 1])
      expect(stateOf(w)).toBe(state)
      w.close()
    }
  )

  it.each(
    (["hidden", "removed"] as const).flatMap((state) =>
      (["HM", "HZ:K"] as const).map((own) => [state, own] as const)
    )
  )(
    "two views in turn over a %s entry, %s over an answer in flight: each reads once an interval",
    async (state, own) => {
      const w = await openRow(scopes(S), undefined, { tombstonesMax: 2 })
      const other = await second(w)
      await STATES[state](w)
      w.fake.edit(TASK, K1, { title: "in T", org: T })
      w.hold()
      w.view.refresh()
      await settle()
      const since = w.epochs.now()
      placeMarks(w, AT, [own])
      expectMarks(w, AT, [own, "DP<R"], since)
      await settle()
      await w.drain()
      release(w)
      await passes(INTERVAL / 2)()
      other.refresh()
      await settle()
      expect(stateOf(w)).toBe(state)
      const counts: number[] = []
      for (let n = 0; n < 4; n++)
        counts.push(await readsIn(w, passes(INTERVAL / 2)))
      expect(counts).toEqual([1, 1, 1, 1])
      expect(stateOf(w)).toBe(state)
      w.close()
    }
  )

  // «EH > R» діє й за забороненої пари (А.2), а слот судить правило DP.
  it.each([
    ["hidden", 1],
    ["removed", 0],
  ] as const)(
    "both answers in flight over a %s entry: tails %i, then quiet",
    async (state, tails) => {
      const w = await openRow(scopes(S))
      const other = await second(w)
      await STATES[state](w)
      w.fake.edit(TASK, K1, { title: "in T", org: T })
      w.hold()
      other.refresh()
      await settle()
      w.view.refresh()
      await settle()
      const both = w.pending()
      expect(both).toHaveLength(2)
      const more = await readsIn(w, async () => {
        for (const read of both) {
          w.fake.take((r) => r === read).answer()
          await settle()
          expect(stateOf(w)).toBe(state)
        }
        await w.drain()
        await passes(PAUSE)()
      })
      expect([more, stateOf(w)]).toEqual([tails, state])
      w.close()
    }
  )

  it("a section over a `removed` slot: one load, then one read an interval", async () => {
    const w = await deniedRow("removed")
    w.fake.setLines(TASK, K1, "lines", LINES)
    const section = await second(w, SECTION)
    expect(stateOf(w)).toBe("removed")
    expect(await readsIn(w, passes(PAUSE))).toBe(0)
    expect(sectionReads(w)).toBe(1)
    await passes(INTERVAL)()
    await passes(INTERVAL)()
    await settle()
    expect([sectionReads(w), stateOf(w)]).toEqual([3, "removed"])
    expect(section.getSnapshot().section?.lines ?? []).toEqual([])
    w.close()
  })

  it("the slot is renewed while the section reads its header: no circle", async () => {
    const w = await deniedRow("removed")
    w.fake.setLines(TASK, K1, "lines", LINES)
    w.hold()
    await second(w, SECTION)
    const own = w.pending()
    expect(own.some(isSection)).toBe(true)
    w.view.refresh()
    await settle()
    const list = w.pending().find((read) => !own.includes(read))!
    w.fake.take((r) => r === list).answer()
    await settle()
    await w.drain()
    // Свіжа епоха слота — одне додаткове читання, і власна шапка його не множить.
    expect([sectionReads(w), stateOf(w)]).toEqual([2, "removed"])
    release(w)
    expect(await readsIn(w, passes(PAUSE))).toBe(0)
    w.close()
  })
})

describe("the right to the pair comes back", () => {
  it("a hidden row: the snapshot itself reads it", async () => {
    // Той самий знімок над видимим рядком: ціна самого звуження прав.
    const plain = await openRow(scopes(S))
    const narrowing = await readsIn(plain, () => plain.rights(BOTH))
    expect([narrowing, stateOf(plain)]).toEqual([2, "10"])
    plain.close()
    const w = await deniedRow("hidden")
    await w.reread()
    expect(stateOf(w)).toBe("hidden")
    expect(await readsIn(w, () => w.rights(BOTH))).toBe(narrowing)
    expect(stateOf(w)).toBe("in T")
    expect(await readsIn(w, passes(PAUSE))).toBe(0)
    w.close()
  })

  // Картку після повернення права тримає `purged` (#1197): тут лише список.
  it("a `removed` slot: the snapshot itself reads it", async () => {
    const w = await deniedRow("removed")
    await w.reread()
    expect(stateOf(w)).toBe("removed")
    // Слот звуження не ховає: читання — лише вимога складу, без хвоста.
    expect(await readsIn(w, () => w.rights(BOTH))).toBe(1)
    expect(stateOf(w)).toBe("in T")
    expect(await readsIn(w, passes(PAUSE))).toBe(0)
    w.close()
  })
})

describe("the row is absent for a read older than the refusal", () => {
  it.each([
    ["visible", 1],
    ["hidden", 0],
  ] as const)(
    "over a %s row: hidden, back with the right",
    async (was, tails) => {
      const w = await openRow(scopes(S))
      const other = await second(w)
      if (was === "hidden") await STATES.hidden(w)
      const written = w.rows.get(K1)!.writtenEpoch
      w.start()
      w.hold()
      other.refresh()
      await settle()
      // Без цього обидва читання мали б одну епоху старту.
      w.start()
      w.view.refresh()
      await settle()
      const [absent, denied] = w.pending()
      expect(w.epochs.now()).toBeGreaterThan(written)
      const gone = w.fake.setObjectScopes(TASK, [])
      w.fake.setObjectScopes(TASK, undefined)
      w.fake.edit(TASK, K1, { title: "in T", org: T })
      const shown = shownFrom(w.view)
      const more = await readsIn(w, async () => {
        w.fake.take((r) => r === denied).answer()
        await settle()
        expect(stateOf(w)).toBe("hidden")
        w.fake.take((r) => r === absent).answer(gone)
        await settle()
        expect(stateOf(w)).toBe("removed")
        await w.drain()
        await passes(PAUSE)()
      })
      // Доказ не старший за прийняте значення: свого хвоста він не ставить.
      expect([more, stateOf(w)]).toEqual([tails, "removed"])
      expect(
        shown().filter((title) => title !== "hidden" && title !== "removed")
      ).toEqual([])
      release(w)
      // Два вигляди — по одному читанню на новий знімок.
      expect(await readsIn(w, () => w.rights(BOTH))).toBe(2)
      expect(stateOf(w)).toBe("in T")
      expect(await readsIn(w, passes(PAUSE))).toBe(0)
      w.close()
    }
  )
})
