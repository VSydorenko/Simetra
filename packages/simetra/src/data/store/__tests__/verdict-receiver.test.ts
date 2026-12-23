import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { keyId, pairId } from "../epoch"
import type { Values } from "../types"
import { PLACES, stageOf } from "./apply-oracle"
import { TASK, isKeys, isSection, settle, taskValues } from "./core-support"
import { T, scopes } from "./rights-support"
import { K1, K2, S } from "./store-support"
import { divergentCell, seen } from "./verdict-divergences"
import { expectMarks, placeMarks, type MarkName } from "./verdict-oracle"
import { openRow, type OpenRow } from "./verdict-world"

/*
 * Підказки й рішення вигляду (спека вердикту, А.2 «Підказки й рішення
 * вигляду») через ядро: що вирішує приймач з відповіді на сигнал і що каже
 * людині чи виглядові ТЧ позначка, яка лягла, доки читання летіло. Сам запис
 * рядка судить `verdict-oracle.ts`.
 */

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

const BOTH = scopes(S, T)
/** Two foreign tombstones evict the named one; every bucket is its own. */
const NARROW = { tombstonesMax: 2 }
/** The pause before the first re-read of the minimal version, with a margin. */
const PAUSE = 600

const mark = (w: OpenRow, marks: readonly MarkName[], key = K1) =>
  placeMarks(w, { object: TASK, key }, marks)

describe("`hasNewRows` of a new key", () => {
  /** The signal of a new key; its read starts at 20, the marks come after. */
  async function hintOf(marks: readonly MarkName[], values: Values = {}) {
    // `DP<R`: пару T знімок забороняє ще до читання; рядок у ній — відстала
    // репліка, а сигнал прийшов каналом S.
    const denies = marks.includes("DP<R")
    const w = await openRow(denies ? scopes(S) : BOTH, undefined, NARROW)
    const row = taskValues(2, { ref: K2, ...values })
    const version = w.fake.insert(TASK, row)
    w.hold()
    w.until(19)
    await w.signal(version, K2)
    expect([w.epochs.now(), w.keyReads()]).toEqual([20, 1])
    mark(w, marks, K2)
    expectMarks(w, { object: TASK, key: K2 }, marks, 20)
    await settle()
    expect(w.view.getSnapshot().hasNewRows).toBe(false)
    w.fake.take(isKeys).answer()
    await settle()
    // У сховище новий ключ не йде: є лише підказка.
    expect(w.rows.get(K2)).toBeUndefined()
    const { hasNewRows } = w.view.getSnapshot()
    w.close()
    return { read: 20, seen: seen({ hasNewRows }) }
  }

  it.each<[MarkName | "no mark", boolean]>([
    ["no mark", true],
    ["K", false],
    ["P:S", false],
    ["HZ:K", true],
    ["HZ:S", true],
    ["HM", true],
  ])("a signal, %s: %s", async (name, hasNewRows) => {
    const marks = name === "no mark" ? [] : [name]
    expect((await hintOf(marks)).seen).toEqual(seen({ hasNewRows }))
  })

  divergentCell({
    divergence: 48,
    title: "a signal, the snapshot denies the pair of the row",
    expected: seen({}),
    observe: () => hintOf(["DP<R"], { org: T }),
  })

  // Певну позначку й `hide` системного перечитування судить оракул
  // застосування (рядок 41); горизонт для місця — той самий клас, що й `hide`,
  // тож лише тут видно, що підказки він не гасить.
  it.each(["HZ:K", "HZ:S"] as const)("a re-read, %s: true", async (name) => {
    const none = { entry: "none", marks: [name] } as const
    const stage = await stageOf(PLACES.readFullAgain, "row", none)
    expect(await stage.answer()).toEqual(seen({ hasNewRows: true }))
    stage.close()
  })
})

describe("the version of the signal after the write", () => {
  interface Case {
    readonly marks: readonly MarkName[]
    /** The signal names a version the answer does not have yet. */
    readonly above: boolean
    /** A read after the marks wrote the row before the answer came. */
    readonly newer?: boolean
    readonly flag?: "receiver-ignores-horizon"
  }

  /** The answer to a signal over a live row, under marks placed in its flight. */
  async function settled({ marks, above, newer, flag }: Case) {
    const denies = marks.includes("DP<R")
    const w = await openRow(denies ? scopes(S) : BOTH, undefined, NARROW)
    if (flag) w.defects.add(flag)
    const pair = denies ? { org: T } : {}
    const version = w.fake.edit(TASK, K1, { title: "20", ...pair })
    w.hold()
    await w.signal(above ? version + 5 : version)
    const since = w.epochs.now()
    const old = w.fake.take(isKeys)
    // `purge` пари поховав би й ключ її рядка, а він судиться окремо: тож пара —
    // позначкою самої пари. Рядок після позначки приносить новіше читання.
    if (marks.includes("K")) w.commit((c) => c.purge(TASK, { keys: [K1] }))
    else mark(w, marks)
    await settle()
    if (newer) {
      w.view.refresh()
      await settle()
      await w.drain()
    }
    expectMarks(w, { object: TASK, key: K1 }, marks, since)
    // Рядок живий до відповіді: слот і схований судять інші правила.
    const live = w.entry()
    expect(live).toMatchObject({ hidden: false, removed: false })
    expect(live).toMatchObject({ shown: newer ? "20" : "10", min: undefined })
    old.answer()
    await settle()
    const { hidden, min } = w.entry()
    const tail = w.keyReads()
    await w.drain()
    const after = w.entry()
    const before = w.reads()
    await vi.advanceTimersByTimeAsync(PAUSE)
    const paused = w.reads() - before
    w.close()
    return { hidden, waits: min === version + 5, min, tail, paused, after }
  }

  it.each([
    ["not above the answer", false],
    ["above the answer", true],
  ])("no mark, the signal is %s", async (_, above) => {
    expect(await settled({ marks: [], above })).toMatchObject({
      ...{ hidden: false, waits: above, tail: 0, paused: above ? 1 : 0 },
    })
  })

  // І4. Горизонт міг сховати purge, після якого версії сигналу не буде: рядок
  // ховається й перечитується одразу, хоч би якою була давність запису.
  const horizons = (["HZ:K", "HZ:S"] as const).flatMap((name) =>
    [false, true].map((newer) => [name, newer] as const)
  )
  it.each(horizons)("%s, a newer row %s: hides", async (name, newer) => {
    const got = await settled({ marks: [name], above: true, newer })
    expect(got).toMatchObject({ hidden: true, min: undefined, tail: 1 })
    // Хвіст показав те, що має сервер, і вищої версії рядок не чекає.
    expect(got.after).toMatchObject({ shown: "20", hidden: false })
    expect([got.after.min, got.paused]).toEqual([undefined, 0])
  })
  it.each(["HZ:K", "HZ:S"] as const)(
    "%s under the flag: waits for the version",
    async (name) => {
      const flag = "receiver-ignores-horizon"
      const got = await settled({ marks: [name], above: true, flag })
      expect(got).toMatchObject({ hidden: false, waits: true, paused: 1 })
    }
  )
  // Чи пише відповідь під горизонтом сам `put`, каже рядок 2 звіту.
  it("a horizon, the signal is not above the answer: does not hide", async () => {
    const got = await settled({ marks: ["HZ:K"], above: false })
    expect(got).toMatchObject({ hidden: false, min: undefined, paused: 0 })
  })

  // Відмову `buried` приймач бере як кінець. Її хвіст (рядок 3) — не
  // дочитування версії, тож лічиться лише те, що йде після паузи.
  it.each(["K", "P:S"] as const)("%s: no wait, no re-read", async (name) => {
    const got = await settled({ marks: [name], above: true, newer: true })
    expect(got).toMatchObject({ hidden: false, min: undefined, paused: 0 })
  })
  // Сховання й слот, новіші за читання, вердикт називає раніше за надгробок. На
  // позначку версії після них не чекало б уже жодне читання (#374).
  const covered = (["K", "P:S"] as const).flatMap((name) =>
    (["hidden", "removed"] as const).map((state) => [name, state] as const)
  )
  it.each(covered)(
    "%s, then a newer read, then %s: no wait, no re-read",
    async (name, state) => {
      const w = await openRow(BOTH)
      const version = w.fake.edit(TASK, K1, { title: "20" })
      w.hold()
      await w.signal(version + 5)
      const since = w.epochs.now()
      const old = w.fake.take(isKeys)
      const target = name === "K" ? { keys: [K1] } : { scope: S }
      w.commit((c) => c.purge(TASK, target))
      await settle()
      w.view.refresh()
      await settle()
      await w.drain()
      expect(w.entry()).toMatchObject({ shown: "20", hidden: false })
      if (state === "hidden") {
        const lagging = w.fake.clock
        w.fake.edit(TASK, K1, { title: "30" })
        await w.reread()
        await w.drain()
        w.commit((c) => c.hide(TASK, [K1]))
        await settle()
        await w.drain((read) => read.answer(lagging))
      } else {
        const at = w.start()
        w.commit((c) => c.apply(TASK, { rows: [], absent: [K1] }, at, null))
        await settle()
        await w.drain((read) => read.fail("command.unavailable"))
      }
      const id = name === "K" ? keyId(TASK, K1) : pairId(TASK, S)
      expect(w.epochs.buriedSince(id, since)).toBe(true)
      expect(w.entry()).toMatchObject({ [state]: true, min: undefined })
      old.answer()
      await settle()
      expect(w.entry()).toMatchObject({ [state]: true, min: undefined })
      // Крім хвоста відмови, запитів немає й після паузи дочитування.
      expect(w.keyReads()).toBe(1)
      await w.drain((read) => read.fail("command.unavailable"))
      const before = w.reads()
      await vi.advanceTimersByTimeAsync(PAUSE)
      expect([w.reads() - before, w.entry().min]).toEqual([0, undefined])
      w.close()
    }
  )

  // Решта відмов іде в правило сигналу, хоч би що сталося з рядком.
  it.each<[string, Case]>([
    ["`hide`", { marks: ["HM"], above: true, newer: true }],
    ["a denied pair", { marks: ["DP<R"], above: true }],
  ])("%s: waits for the version", async (_, input) => {
    expect(await settled(input)).toMatchObject({ waits: true, paused: 1 })
  })

  it("a slot, the pair of the answer is buried in its flight", async () => {
    const w = await openRow(BOTH)
    w.fake.setObjectScopes(TASK, [T])
    await w.reread()
    w.fake.setObjectScopes(TASK, undefined)
    expect(w.entry()).toMatchObject({ removed: true, min: undefined })
    const version = w.fake.edit(TASK, K1, { title: "20", org: T })
    w.hold()
    w.until(19)
    await w.signal(version + 5)
    expect([w.epochs.now(), w.keyReads()]).toEqual([20, 1])
    w.commit((c) => c.purge(TASK, { scope: T }))
    expectMarks(w, { object: TASK, key: K1 }, ["P:T"], 20)
    w.fake.take(isKeys).answer()
    await settle()
    const { removed, min } = w.entry()
    const tail = w.keyReads() === 1
    // Лише хвіст: дочитування версії після паузи до нього не додається.
    await vi.advanceTimersByTimeAsync(PAUSE)
    expect(w.keyReads()).toBe(1)
    w.close()
    expect(seen({ removed, tail, minVersion: min !== undefined })).toEqual(
      seen({ removed: true, tail: true })
    )
  })
})

describe("the marks over the owner of a tabular section", () => {
  const spec = {
    ...({ kind: "section", object: TASK, section: "lines" } as const),
    owner: K1,
  }
  /** A section view that is loaded, or whose first read still flies. */
  async function section(loaded: boolean, first = BOTH) {
    const list = { kind: "full", object: TASK } as const
    const w = await openRow(first, list, NARROW)
    const older = w.fake.clock
    w.fake.setLines(TASK, K1, "lines", [{ ref: S, qty: 1, lineNumber: 1 }])
    await w.reread()
    if (!loaded) w.hold()
    const view = w.core.view(spec)
    view.subscribe(() => {})
    await settle()
    w.hold()
    const count = () => w.fake.log.filter(isSection).length
    const before = count()
    const quantities = () =>
      view.getSnapshot().section?.lines.map(({ values }) => values.qty)
    expect(quantities() ?? []).toEqual(loaded ? [1] : [])
    return { ...w, older, quantities, again: () => count() - before }
  }
  type Section = Awaited<ReturnType<typeof section>>

  // `sectionStale`: `hide` ховає рядки ТЧ зараз, і вигляд читає їх сам; схований
  // горизонтом власник чекає хвоста шапки, а позначка без сховання — нічого.
  it.each<[string, (w: Section) => unknown, number[], number]>([
    ["`hide`", (w) => w.commit((c) => c.hide(TASK, [K1])), [], 1],
    [
      "the mark of the owner by a snapshot",
      (w) => {
        // Рядки невідомої пари: знімок ставить мітку, хоч шапка лишається живою.
        w.lines(w.start(), "unknown", w.rows.get(K1)!.version)
        return w.rights(scopes(S))
      },
      [],
      1,
    ],
    [
      "a header hidden by the horizon",
      (w) => w.commit((c) => c.hideByHorizon(TASK, [K1])),
      [],
      0,
    ],
    [
      "the horizon alone",
      (w) => {
        mark(w, ["HZ:K"])
        // Горизонт шапки не міняє, тож перевірку вигляду дає новий слухач: без
        // неї кейс нічого не судив би.
        w.core.view(spec).subscribe(() => {})
      },
      [1],
      0,
    ],
  ])("a loaded section, %s", async (_, place, shown, again) => {
    const w = await section(true, scopes(S))
    await place(w)
    await settle()
    expect([w.quantities(), w.again()]).toEqual([shown, again])
    await w.drain()
    expect([w.quantities(), w.again()]).toEqual([[1], again])
    w.close()
  })

  // `hiddenSinceRead`: відповідь ТЧ відкинуто, а шапка тієї самої пачки старша
  // за збережену, тож ревізія не змінилась. Підставу повтору дає лише позначка,
  // що могла лягти після старту читання.
  it.each<[MarkName | "no mark", number]>([
    ["no mark", 0],
    ["HM*", 1],
    ["HZ:K", 1],
  ])("a section read in flight, %s: %i more", async (name, again) => {
    const marks = name === "no mark" ? [] : [name]
    const w = await section(false)
    const since = w.epochs.now()
    const first = w.pending()
    mark(w, marks)
    expectMarks(w, { object: TASK, key: K1 }, marks, since)
    await settle()
    for (const read of first) {
      const taken = w.fake.take((other) => other === read)
      taken.answer(isSection(read) ? undefined : w.older)
    }
    await settle()
    expect([w.quantities(), w.again()]).toEqual([again === 0 ? [1] : [], again])
    await w.drain()
    expect([w.quantities(), w.again()]).toEqual([[1], again])
    w.close()
  })
})
