import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { keyId, pairId } from "../epoch"
import type { FakeSource } from "../testing/fake-source"
import type { ViewHandle } from "../types"
import {
  BOTH,
  INTERVAL,
  KEYS,
  LINES,
  PAUSE,
  SECTION,
  passes,
  readsIn,
  release,
  second,
  sectionReads,
  stateOf,
} from "./read-path-support"
import {
  TASK,
  isKeys,
  isSection,
  isValued,
  key,
  mutationOf,
  readsOf,
  settle,
  taskValues,
  watch,
  type ValuedRow,
} from "./core-support"
import { expectClean } from "./mark-journal"
import { harness } from "./overlay-harness"
import { T, scopes } from "./rights-support"
import { K1, S } from "./store-support"
import { openRow, openWorld, type OpenRow } from "./verdict-world"

/*
 * Що лишається після відмови вердикту і хто її гоїть (спека вердикту §6.2,
 * §6.3, §8): вигляд ТЧ до такту, правка, чиє перечитування не дало рядка,
 * запис після справжнього `purge`, відповідь, старша за нове відкриття
 * прибраного вигляду, і відповіді, старші за звуження, чиї позначки витіснено.
 */

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(Math, "random").mockReturnValue(0.5)
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

// Повний порожній набір людина прочитала б як «рядків немає» і зберегла б
// документ без них.
it("lines refused with an older header of a denied pair: incomplete until the tick brings them", async () => {
  const w = await openRow(scopes(S))
  w.fake.edit(TASK, K1, { org: T })
  const old = w.fake.setLines(TASK, K1, "lines", LINES)
  const version = w.fake.edit(TASK, K1, { title: "new", org: S })
  await w.reread()
  expect(w.rows.get(K1)).toMatchObject({ version, scope: S })
  w.hold()
  const section = await second(w, SECTION)
  const seen: ReturnType<ViewHandle["getSnapshot"]>[] = [section.getSnapshot()]
  section.subscribe(() => void seen.push(section.getSnapshot()))
  for (const read of w.pending()) w.fake.take((r) => r === read).answer(old)
  await settle()
  release(w)
  // Ні хвоста, ні вимоги: рядок списку чинний, а ревізія шапки та сама.
  expect(await readsIn(w, passes(PAUSE))).toBe(0)
  expect(sectionReads(w)).toBe(1)
  const before = section.getSnapshot()
  expect(before.section?.lines ?? []).toEqual([])
  for (const { section: lines } of [...seen, before])
    expect(lines?.complete ?? false).toBe(false)
  await passes(INTERVAL)()
  await settle()
  expect(sectionReads(w)).toBe(2)
  expect(section.getSnapshot().section).toMatchObject({
    lines: [{ key: K1 }],
    complete: true,
  })
  w.close()
})

describe("an edit whose re-read gave no row", () => {
  /** The first `run` is refused by the version; its re-read waits. */
  async function refused(title = "mine") {
    const h = harness(undefined, { beforeWrite: [TASK] })
    h.fake.insert(TASK, taskValues(1, { ref: K1, title: "base" }))
    const list = h.core.view({ kind: "full", object: TASK })
    watch(list)
    await settle()
    // Чужа зміна іншого поля: без позначки повтор пройшов би сам.
    h.fake.edit(TASK, K1, { status: "Open" })
    h.fake.hold = (read) => read.object === TASK
    const base = { expectedVersion: 1, baseValues: { title: "base" } }
    const m = h.core.update(TASK, K1, { title }, base)
    await settle()
    const [reread, ...more] = h.fake.pending
    expect([isKeys(reread!), more, h.port.runs]).toEqual([true, [], 1])
    return { ...h, list, m, reread: reread! }
  }
  const rowOf = (view: ViewHandle) => view.getSnapshot().rows[0]!

  it("without a mark the retry passes by itself", async () => {
    const h = await refused()
    h.fake.take((read) => read === h.reread).answer()
    await settle()
    expect(await h.m.settled).toMatchObject({ ok: true })
    expect(h.port.runs).toBe(2)
    h.core.close("disposed")
  })

  it("under a `hide`: a conflict, the tail reads the row, the overwrite passes at once", async () => {
    const h = await refused()
    h.core.commit((w) => w.hide(TASK, [K1]), h.core.token())
    await settle()
    h.fake.take((read) => read === h.reread).answer()
    await settle()
    expect(await h.m.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict", reason: "version" },
    })
    // Звіряти не було з чим: повтору не послано, а рядок ще схований.
    expect(h.port.runs).toBe(1)
    expect(rowOf(h.list).state).toBe("hidden")
    expect(h.fake.pending.length).toBeGreaterThan(0)
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    const row = rowOf(h.list)
    expect(row).toMatchObject({
      state: "conflict",
      values: { title: "base", status: "Open" },
    })
    // «Перезаписати» — нове `update` з базою показаного рядка.
    const { version, values } = row as Extract<typeof row, { version: number }>
    const again = h.core.update(
      TASK,
      K1,
      { title: "mine" },
      { expectedVersion: version, baseValues: { title: values.title } }
    )
    await settle()
    expect(await again.settled).toMatchObject({ ok: true })
    expect(h.port.runs).toBe(2)
    expect(h.fake.row(TASK, K1)!.values).toMatchObject({
      title: "mine",
      status: "Open",
    })
    h.core.close("disposed")
  })
})

// База ще не звірена (ліниве поле, якого список не читав): `confirm`
// перечитує ключ до `run`, а звуження прав ховає рядок, доки читання летить.
describe("an edit whose base re-read gave no row", () => {
  /** The edit waits for its base; the row is of S, which stays allowed. */
  async function unread() {
    const w = await openRow(BOTH)
    const run = vi.spyOn(w.fake.server, "run")
    w.fake.edit(TASK, K1, { notes: "base" })
    await w.reread()
    const base = {
      expectedVersion: w.fake.row(TASK, K1)!.version,
      baseValues: { notes: "base" },
    }
    w.hold()
    const m = w.core.update(TASK, K1, { notes: "mine" }, base)
    await settle()
    const [reread, ...more] = w.pending()
    expect([more, run.mock.calls.length]).toEqual([[], 0])
    return { w, m, run, reread: reread! }
  }

  it("without a mark the edit passes by itself", async () => {
    const { w, m, run, reread } = await unread()
    w.fake.take((read) => read === reread).answer()
    release(w)
    await w.drain()
    expect(await m.settled).toMatchObject({ ok: true })
    expect(run).toHaveBeenCalledTimes(1)
    w.close()
  })

  it("under a narrowing: `failed` with `retry`, a read brings the row, the retry passes at once", async () => {
    const { w, m, run, reread } = await unread()
    await w.rights(scopes(S))
    w.fake.take((read) => read === reread).answer()
    await settle()
    // Нічого не послано, рядок схований, і його вже читають.
    expect([run.mock.calls.length, stateOf(w)]).toEqual([0, "hidden"])
    expect(await m.settled).toMatchObject({
      ok: false,
      error: { reason: "base-unread", fate: "not_applied" },
    })
    expect(w.pending().length).toBeGreaterThan(0)
    release(w)
    await w.drain()
    expect(w.rows.get(K1)?.scope).toBe(S)
    const row = w.view.getSnapshot().rows[0]
    expect(row).toMatchObject({ state: "failed", values: { title: "10" } })
    const again = mutationOf(row as ValuedRow)!.retry!()!
    await settle()
    expect(await again.settled).toMatchObject({ ok: true })
    expect(run).toHaveBeenCalledTimes(1)
    expect(w.fake.row(TASK, K1)!.values).toMatchObject({ notes: "mine" })
    w.close()
  })
})

// Клітинки `outlives` оракула А.2 садять старий запис під витіснений надгробок
// повз `purge`. Справжній `purge` прибирає запис тим самим `commit`, що ставить
// позначку, тож значення, старшого за неї, не лишається ні до, ні після
// витіснення.
it.each([
  { what: "the key", target: { keys: [K1] }, id: keyId(TASK, K1) },
  { what: "the pair", target: { scope: S }, id: pairId(TASK, S) },
])(
  "a purge of $what leaves no older value under its evicted mark",
  async ({ target, id }) => {
    const w = await openWorld(BOTH)
    w.put(10, "10")
    const read = w.start()
    expect(w.shown()).toBe("10")
    w.commit((c) => c.purge(TASK, target))
    expect(w.rows.get(K1)).toBeUndefined()
    w.evict()
    // Лишився самий горизонт: надгробка, що назвав би цей ключ, уже немає.
    expect(w.epochs.tombstoneAt(id)).toBeUndefined()
    expect(w.epochs.evictedSince(id, read)).toBe(true)
    expect(w.rows.get(K1)).toBeUndefined()
    // Читання, старше за позначку, значення теж не показує.
    w.put(read, "old")
    expect(w.shown()).toBeUndefined()
    w.close()
  }
)

// #1197: дія людини над `purged` — нове відкриття, та читання, старші за
// втрату доступу, ще летять.
it("a purged card opened anew: an answer older than the loss writes nothing", async () => {
  const w = await openRow(BOTH, { kind: "card", object: TASK, key: K1 })
  const lagging = w.fake.clock
  const version = w.fake.edit(TASK, K1, { title: "30" })
  w.hold()
  await w.signal(version)
  const [old, ...more] = w.pending()
  expect([isKeys(old!), more]).toEqual([true, []])
  await w.rights(scopes(T))
  expect(w.view.getSnapshot().status).toBe("purged")
  await w.rights(BOTH)
  w.view.refresh()
  await settle()
  // Нове відкриття читає відсталу репліку: стара відповідь новіша версією.
  for (const read of w.pending().filter((r) => r !== old))
    w.fake.take((r) => r === read).answer(lagging)
  await settle()
  expect([w.view.getSnapshot().status, stateOf(w)]).toEqual(["ready", "10"])
  w.fake.take((r) => r === old).answer()
  await settle()
  expect(stateOf(w)).toBe("10")
  expect(w.keyReads()).toBe(1)
  await w.drain()
  expect(stateOf(w)).toBe("30")
  w.close()
})

// Усі позначки звуження витіснено, а відповіді, старші за нього, ще летять.
// Кадри беремо з кожного вигляду: рядок, показаний на один `commit`, — уже витік.
describe("a narrowing whose marks are evicted, older answers in flight", () => {
  const OWN = key(2)
  const FORBIDDEN = "forbidden-title"
  const FORBIDDEN_QTY = 987_654
  const OLD_LINES = [{ ref: K1, qty: FORBIDDEN_QTY, lineNumber: 1 }]
  const ROW = taskValues(1, { ref: K1, title: FORBIDDEN })

  const NARROWINGS = {
    /** The pair S is denied; the allowed row is of T. */
    "the loss of the scope": {
      home: T,
      snapshot: scopes(T),
      change: (w: OpenRow) => void w.fake.setObjectScopes(TASK, [T]),
    },
    /**
     * The pair S stays allowed. The fake judges scopes only, so a row that
     * became foreign is a row the server no longer gives.
     */
    "`any` → `own`": {
      home: S,
      snapshot: {
        ...BOTH,
        rights: BOTH.rights.map((r) =>
          r.object === "task" && r.scope === S ? { ...r, extent: "own" } : r
        ),
      },
      change: (w: OpenRow) => w.fake.remove(TASK, K1),
    },
  } as const
  type Narrowing = keyof typeof NARROWINGS
  type Entry = "stored" | "removed" | "none"

  /** The views have read `entry`; their re-reads wait, then the narrowing. */
  async function narrowed(by: Narrowing, entry: Entry) {
    const { home, snapshot, change } = NARROWINGS[by]
    const w = await openRow(BOTH, undefined, undefined, (fake) => {
      fake.insert(TASK, taskValues(2, { org: home, title: "allowed" }))
      if (entry === "none") return
      fake.insert(TASK, ROW)
      fake.setLines(TASK, K1, "lines", OLD_LINES)
    })
    const views = {
      list: w.view,
      keys: await second(w, { kind: "keys", object: TASK, keys: [K1, OWN] }),
      card: await second(w, { kind: "card", object: TASK, key: K1 }),
      section: await second(w, SECTION),
    }
    if (entry === "removed") {
      w.fake.remove(TASK, K1)
      await w.reread()
    }
    if (entry !== "stored") {
      w.fake.insert(TASK, ROW)
      w.fake.setLines(TASK, K1, "lines", OLD_LINES)
    }
    expect(w.rows.get(K1) === undefined ? "none" : stateOf(w)).toBe(
      entry === "stored" ? FORBIDDEN : entry
    )
    // Системне перечитування: «Оновити» звуження перезапустило б, і стара
    // відповідь до вердикту не дійшла б.
    w.hold()
    await w.reread()
    const started = w.epochs.now()
    const old = w.pending()
    expect(old.length).toBeGreaterThan(0)
    expect(old.some(isKeys) && old.some(isSection)).toBe(true)
    for (const read of old)
      expect(w.fake.row(TASK, K1, read.issuedAt)?.values.title).toBe(FORBIDDEN)

    const frames: ReturnType<ViewHandle["getSnapshot"]>[] = []
    for (const view of Object.values(views))
      view.subscribe(() => void frames.push(view.getSnapshot()))
    const look = () => {
      for (const view of Object.values(views)) frames.push(view.getSnapshot())
    }
    change(w)
    const before = w.reads()
    await w.rights(snapshot)
    look()
    const pair = pairId(TASK, S)
    const id = keyId(TASK, K1)
    const denied = by === "the loss of the scope"
    expect(w.epochs.denied(pair)).toBe(denied)
    expect(w.epochs.tombstoneAt(pair)).toBeGreaterThan(started)
    // Ключ позначено лише там, де звуження мало що прибрати чи сховати.
    const marked = entry === "stored"
    const ofKey = () =>
      denied ? w.epochs.tombstoneAt(id) : w.epochs.hiddenMarkAt(id)
    if (marked) expect(ofKey()).toBeGreaterThan(started)
    w.evict()
    expect([w.epochs.tombstoneAt(pair), w.epochs.hiddenMarkAt(id)]).toEqual([
      undefined,
      undefined,
    ])
    if (marked) expect(w.epochs.tombstoneAt(id)).toBeUndefined()
    expect(w.epochs.evictedSince(pair, started)).toBe(true)
    if (marked) expect(w.epochs.evictedSince(id, started)).toBe(true)
    // Старі відповіді ще в польоті.
    for (const read of old) expect(w.fake.pending).toContain(read)

    return {
      ...{ w, views, old },
      /** `headerAt` — the moment the header of the lines is answered as of. */
      async giveOld(headerAt?: number) {
        const { request } = old.find(isSection)!.log
        for (const read of old) {
          const header = !isSection(read) && read.log.request === request
          const at = header ? (headerAt ?? read.issuedAt) : read.issuedAt
          w.fake.take((r) => r === read).answer(at)
          await settle()
          look()
        }
      },
      /** The key reads the server got since the narrowing. */
      keyReads: () => readsOf(w.fake, TASK).slice(before).filter(isKeys).length,
      expectNeverShown() {
        look()
        expect(frames.length).toBeGreaterThan(0)
        const seen = JSON.stringify(frames)
        expect(seen).not.toContain(FORBIDDEN)
        expect(seen).not.toContain(String(FORBIDDEN_QTY))
        expectClean(w.journal)
      },
      /** The reads end: the allowed row is there, the forbidden one is not. */
      async expectSettled() {
        await w.drain()
        expect(await readsIn(w, passes(PAUSE))).toBe(0)
        for (const view of [views.list, views.keys]) {
          const { rows } = view.getSnapshot()
          expect(rows.filter(isValued)).toMatchObject([
            { key: OWN, state: "synced", values: { title: "allowed" } },
          ])
          expect(rows.map((r) => r.state)).not.toContain("hidden")
        }
        expect(views.section.getSnapshot().section?.lines ?? []).toEqual([])
      },
    }
  }

  // Скільки читань за ключем пішло після звуження, разом із хвостом, якого
  // просить відкинута стара відповідь.
  const cases = [
    ["the loss of the scope", "stored", 3],
    ["the loss of the scope", "removed", 3],
    ["the loss of the scope", "none", 4],
    ["`any` → `own`", "stored", 5],
    ["`any` → `own`", "removed", 5],
    ["`any` → `own`", "none", 4],
  ] as const

  it.each(cases)(
    "%s, the key is %s, the old answers first: hidden until a newer read",
    async (by, entry, keyReads) => {
      const { w, ...n } = await narrowed(by, entry)
      await n.giveOld()
      // Дозволений рядок теж чекає: стара відповідь не доводить і його.
      for (const view of [n.views.list, n.views.keys])
        expect(view.getSnapshot().rows.filter(isValued)).toEqual([])
      n.expectNeverShown()
      await n.expectSettled()
      n.expectNeverShown()
      expect(n.keyReads()).toBe(keyReads)
      w.close()
    }
  )

  it.each(cases)(
    "%s, the key is %s, the old answers last: the row does not come back",
    async (by, entry, keyReads) => {
      const { w, ...n } = await narrowed(by, entry)
      for (const read of w.pending().filter((r) => !n.old.includes(r))) {
        w.fake.take((r) => r === read).answer()
        await settle()
      }
      expect(n.views.list.getSnapshot().rows.filter(isValued)).toHaveLength(1)
      await n.giveOld()
      await n.expectSettled()
      n.expectNeverShown()
      expect(n.keyReads()).toBe(keyReads)
      w.close()
    }
  )

  // Шапку дала відстала репліка: пара рядків ТЧ невідома, і надгробок пари її
  // не судить.
  it.each(["the loss of the scope", "`any` → `own`"] as const)(
    "%s, no entry, the old lines come without their header",
    async (by) => {
      const { w, ...n } = await narrowed(by, "none")
      await n.giveOld(0)
      expect(w.sections.get(K1, "lines")).toBeUndefined()
      await n.expectSettled()
      n.expectNeverShown()
      w.close()
    }
  )

  // Змонтований вигляд ТЧ звуження перечитує саме, і стару відповідь витісняє
  // його нове завантаження. Вигляд без слухача її приймає, тож рядки ТЧ судить
  // уже вердикт. Над збереженою шапкою їх спиняє ще й слот чи її власна епоха
  // сховання; шапка, якої на мить звуження не було, їх не має, і версія рядків
  // збігається з нею: лишається сам горизонт пари.
  it.each(
    (["the loss of the scope", "`any` → `own`"] as const).flatMap((by) =>
      (["hidden", "read anew", "first read after it"] as const).map(
        (header) => [by, header] as const
      )
    )
  )(
    "%s, the header is %s: a section without a listener takes no old lines",
    async (by, header) => {
      const { home, snapshot } = NARROWINGS[by]
      const stored = header !== "first read after it"
      const fill = (fake: FakeSource) => {
        fake.insert(TASK, { ...ROW, org: home, title: "allowed" })
        fake.setLines(TASK, K1, "lines", OLD_LINES)
      }
      const w = await openRow(BOTH, KEYS, {}, stored ? fill : () => {})
      const section = w.core.view(SECTION)
      const { unsubscribe } = watch(section)
      await settle()
      const linesOf = () => section.getSnapshot().section?.lines ?? []
      expect(linesOf()).toHaveLength(stored ? 1 : 0)
      if (!stored) fill(w.fake)
      w.hold()
      await w.reread()
      // Людина пішла з вигляду, поки він читається.
      unsubscribe()
      const started = w.epochs.now()
      const old = w.pending()
      expect(old.some(isSection)).toBe(true)
      expect(w.rows.get(K1) !== undefined).toBe(stored)
      if (stored) w.fake.setLines(TASK, K1, "lines", LINES)
      await w.rights(snapshot)
      const id = keyId(TASK, K1)
      const pair = pairId(TASK, home)
      expect(w.epochs.tombstoneAt(pair)).toBeGreaterThan(started)
      if (stored) expect(w.epochs.hiddenMarkAt(id)).toBeGreaterThan(started)
      w.evict()
      expect(w.epochs.tombstoneAt(pair)).toBeUndefined()
      expect(w.epochs.hiddenMarkAt(id)).toBeUndefined()
      expect(w.epochs.evictedSince(pair, started)).toBe(true)
      if (stored) expect(w.epochs.evictedSince(id, started)).toBe(true)
      // Шапку, якої сховище не тримало, приносить картка, відкрита вже тепер.
      if (!stored) await second(w, { kind: "card", object: TASK, key: K1 })
      if (header !== "hidden") {
        // Нове читання самої ТЧ падає: свіжі рядки сховали б пропуск старих.
        for (const read of w.pending().filter((r) => !old.includes(r))) {
          const part = w.fake.take((r) => r === read)
          if (isSection(read)) part.fail("command.unavailable")
          else part.answer()
        }
        await settle()
      }
      expect(stateOf(w)).toBe(header === "hidden" ? "hidden" : "allowed")
      for (const read of old) {
        expect(w.fake.pending).toContain(read)
        w.fake.take((r) => r === read).answer(read.issuedAt)
      }
      await settle()
      expect(w.sections.get(K1, "lines")).toBeUndefined()
      // Людина вертається до вигляду: перший кадр — уже без старих рядків.
      const frames = [linesOf()]
      section.subscribe(() => void frames.push(linesOf()))
      frames.push(linesOf())
      await settle()
      expect(frames.flat()).toEqual([])
      await w.drain()
      expect(await readsIn(w, passes(PAUSE))).toBe(0)
      // Рядки, що їх сервер змінив до звуження, не показано ні разу.
      if (stored)
        expect(JSON.stringify(frames)).not.toContain(String(FORBIDDEN_QTY))
      expect(section.getSnapshot().section).toMatchObject({
        lines: [{ values: { qty: stored ? 1 : FORBIDDEN_QTY } }],
        complete: true,
      })
      expectClean(w.journal)
      w.close()
    }
  )

  // Над читанням, старшим за звуження, горизонт заступає слот, тож сам слот видно
  // лише на читанні між ними: воно новіше за звуження, а репліка відстала.
  it("a read between the narrowing and the slot, from a lagging replica, does not lift the slot", async () => {
    const { w, ...n } = await narrowed("`any` → `own`", "stored")
    const waiting = w.pending().filter((r) => !n.old.includes(r))
    n.views.keys.refresh()
    await settle()
    const [lagging, ...more] = w
      .pending()
      .filter((r) => !n.old.includes(r) && !waiting.includes(r))
    expect([isKeys(lagging!), more]).toEqual([true, []])
    for (const read of waiting) w.fake.take((r) => r === read).answer()
    await settle()
    expect(stateOf(w)).toBe("removed")
    w.fake.take((r) => r === lagging).answer(n.old[0]!.issuedAt)
    await settle()
    expect(stateOf(w)).toBe("removed")
    await n.expectSettled()
    n.expectNeverShown()
    w.close()
  })
})
