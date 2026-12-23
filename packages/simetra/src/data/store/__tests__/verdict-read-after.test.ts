import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { keyId, pairId } from "../epoch"
import type { ViewHandle } from "../types"
import {
  BOTH,
  INTERVAL,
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
  mutationOf,
  settle,
  taskValues,
  watch,
  type ValuedRow,
} from "./core-support"
import { harness } from "./overlay-harness"
import { T, scopes } from "./rights-support"
import { K1, S } from "./store-support"
import { openRow, openWorld } from "./verdict-world"

/*
 * Що лишається після відмови вердикту і хто її гоїть (спека вердикту §6.2,
 * §6.3, §8): вигляд ТЧ до такту, правка, чиє перечитування не дало рядка,
 * запис після справжнього `purge` і відповідь, старша за нове відкриття
 * прибраного вигляду.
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
