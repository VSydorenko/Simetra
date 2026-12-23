import { type CommandError } from "simetra/model"
import { afterEach, describe, expect, it, vi } from "vitest"
import { DataError } from "../../errors"
import { JOURNAL_MAX } from "../types"
import {
  TASK,
  key,
  S,
  settle,
  watch,
  mutationOf,
  taskValues,
} from "./core-support"
import {
  EPOCH,
  K,
  OTHER_EPOCH,
  harness,
  type Harness,
  rowOf,
  shown,
  mounted,
  keyReads,
  withoutRows,
  holdReads,
} from "./overlay-harness"

afterEach(() => {
  vi.useRealTimers()
})

describe("DataWriter.markDeletion — the version path through the key queue (client-write.md «Черга ключа запису й доказ бази», «Помилки»)", () => {
  const wire = (h: Harness) =>
    h.port.requests.at(-1)!.operation as Record<string, unknown>

  it("always runs, even when the mark equals the current value; ok only from its own answer; the row shows pending until then", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.hold = true
    const m = h.core.markDeletion(TASK, K, false, { expectedVersion: version })
    await settle()
    expect(h.port.runs).toBe(1)
    expect(wire(h)).toMatchObject({
      action: "markDeletion",
      id: K,
      expectedVersion: version,
      mark: false,
    })
    // Ні значень, ні `expectedValues`: лише версійний шлях.
    expect(wire(h)).not.toHaveProperty("values")
    expect(wire(h)).not.toHaveProperty("expectedValues")
    expect(shown(rowOf(card))).toMatchObject({
      state: "pending",
      version,
      mutation: { id: m.id, state: "pending" },
    })
    h.port.release()
    const result = await m.settled
    expect(result.ok).toBe(true)
    await settle()
    expect(shown(rowOf(card)).version).toBeGreaterThan(version)
    expect(mutationOf(shown(rowOf(card)))).toBeUndefined()
  })

  it("a second markDeletion of a busy key waits queued, starts when the first settles and sends the version the first left: it was made over the version before it", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.hold = true
    const first = h.core.markDeletion(TASK, K, true, {
      expectedVersion: version,
    })
    const second = h.core.markDeletion(TASK, K, false, {
      expectedVersion: version,
    })
    await settle()
    expect(h.port.runs).toBe(1)
    expect(h.inspect.mutations().map((x) => x.state)).toEqual([
      "pending",
      "queued",
    ])
    h.port.release()
    expect((await first.settled).ok).toBe(true)
    await settle()
    h.port.release()
    // Версія наступника — з відповіді сервера на запис попередника, лише з
    // доведеною базою (`client-write.md` «Черга ключа запису й доказ бази»), а не викликача: між своїми
    // правками `conflict` немає.
    expect(await second.settled).toMatchObject({ ok: true })
    expect(wire(h)).toMatchObject({ expectedVersion: version + 1 })
    expect(h.port.runs).toBe(2)
  })

  it.each<[CommandError, string]>([
    [
      { code: "command.conflict", reason: "version", fate: "not_applied" },
      "conflict",
    ],
    [{ code: "command.forbidden", fate: "not_applied" }, "failed"],
    [{ code: "command.busy", fate: "not_applied" }, "failed"],
    [{ code: "command.unavailable", fate: "unknown" }, "unknown"],
  ])(
    "the answer %j gives the state %s of the table (client-write.md «Помилки»)",
    async (error, state) => {
      const h = harness()
      const { version } = await mounted(h)
      h.port.refuse = error
      const m = h.core.markDeletion(TASK, K, true, { expectedVersion: version })
      expect(await m.settled).toMatchObject({ ok: false, error })
      await settle()
      expect(h.inspect.mutations().map((x) => x.state)).toEqual([state])
    }
  )

  it("the server stores the mark; a list holding the key shows no hasNewRows after the settle", async () => {
    const h = harness()
    const { version } = await mounted(h)
    const list = h.core.view({ kind: "full", object: TASK })
    watch(list)
    await settle()
    const result = await h.core.markDeletion(TASK, K, true, {
      expectedVersion: version,
    }).settled
    await settle()
    expect(result.ok).toBe(true)
    expect(h.fake.row(TASK, K)!.values.deletionMark).toBe(true)
    expect(list.getSnapshot()).toMatchObject({
      hasNewRows: false,
      rows: [{ key: K }],
    })
  })

  it("unknown re-reads its key (client-write.md «Помилки»): not a root create, whose slot key is never read", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.refuse = { code: "command.unavailable", fate: "unknown" }
    const reads = keyReads(h.fake).length
    const m = h.core.markDeletion(TASK, K, true, { expectedVersion: version })
    expect(await m.settled).toMatchObject({ ok: false })
    await settle()
    expect(shown(rowOf(card)).state).toBe("unknown")
    expect(keyReads(h.fake).length).toBe(reads + 1)
  })

  it("the purge of a pair erases a queued markDeletion", async () => {
    const h = harness()
    await mounted(h)
    h.port.hold = true
    // Ключ без рядка в сховищі: його черги торкається лише `eraseScope`.
    const loose = key(9)
    const first = h.core.markDeletion(TASK, loose, true, {
      expectedVersion: 1,
    })
    const second = h.core.markDeletion(TASK, loose, false, {
      expectedVersion: 1,
    })
    h.core.commit((w) => w.purge(TASK, { scope: S }), h.core.token())
    expect(h.inspect.mutations().map((m) => [m.id, m.erased])).toEqual([
      [first.id, true],
    ])
    expect(await second.settled).toMatchObject({
      ok: false,
      error: { code: "data.mutation-erased" },
    })
    h.port.release()
    await settle()
    await first.settled
    expect(h.port.runs).toBe(1)
  })

  it("stale-client: failed, the object is marked and nothing is retried", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.refuse = { code: "command.stale-client", fate: "not_applied" }
    const m = h.core.markDeletion(TASK, K, true, { expectedVersion: version })
    expect(await m.settled).toMatchObject({
      ok: false,
      error: { code: "command.stale-client" },
    })
    await settle()
    expect(h.onStaleClient).toHaveBeenCalledTimes(1)
    expect(h.port.runs).toBe(1)
    expect(h.inspect.mutations().map((x) => x.state)).toEqual(["failed"])
  })

  it("a failed markDeletion offers retry, which runs it again", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.refuse = { code: "command.busy", fate: "not_applied" }
    await h.core.markDeletion(TASK, K, true, { expectedVersion: version })
      .settled
    await settle()
    h.port.refuse = undefined
    const retried = mutationOf(shown(rowOf(card)))!.retry!()!
    expect((await retried.settled).ok).toBe(true)
    expect(wire(h)).toMatchObject({ action: "markDeletion", mark: true })
    expect(h.port.runs).toBe(2)
  })

  it("«Перезаписати»: a refused markDeletion is replaced by another one, not by an update; an update leaves it in the journal", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.refuse = { code: "command.busy", fate: "not_applied" }
    await h.core.markDeletion(TASK, K, true, { expectedVersion: version })
      .settled
    await h.core.update(TASK, K, { title: "a" }, { expectedVersion: version })
      .settled
    await settle()
    expect(h.inspect.mutations()).toHaveLength(2)
    h.port.refuse = undefined
    await h.core.markDeletion(TASK, K, false, { expectedVersion: version })
      .settled
    await settle()
    // Нова позначка замінила відмовлену позначку; відмовлений `update` лишився.
    expect(h.inspect.mutations()).toHaveLength(1)
    expect(h.inspect.mutations()[0]!.state).toBe("failed")
  })

  it(`the journal holds ${JOURNAL_MAX} mutations: markDeletion settles failed with data.journal-full without the transport`, async () => {
    const h = harness()
    await mounted(h)
    h.port.hold = true
    for (let n = 2; n <= JOURNAL_MAX + 1; n++)
      h.core.update(TASK, key(n), { title: "x" }, { expectedVersion: 1 })
    const runs = h.port.runs
    const m = h.core.markDeletion(TASK, K, true, { expectedVersion: 1 })
    expect(await m.settled).toMatchObject({
      ok: false,
      error: { code: "data.journal-full" },
    })
    expect(h.port.runs).toBe(runs)
    h.port.hold = false
    h.port.release()
    await settle()
  })

  it("a closed core settles with the close reason", async () => {
    const h = harness()
    h.core.close("disposed")
    const m = h.core.markDeletion(TASK, K, true, { expectedVersion: 1 })
    expect(await m.settled).toMatchObject({
      ok: false,
      error: { code: "command.unavailable", reason: "disposed" },
    })
    expect(h.port.runs).toBe(0)
  })

  it("developer errors throw before the journal and the transport: no version, a name outside the catalog", async () => {
    const h = harness()
    await mounted(h)
    expect(() =>
      h.core.markDeletion(TASK, K, true, {} as { expectedVersion: number })
    ).toThrow(DataError)
    expect(() =>
      h.core.markDeletion("nothing", K, true, { expectedVersion: 1 })
    ).toThrow(expect.objectContaining({ code: "data.unknown-object" }))
    expect(h.port.runs).toBe(0)
    expect(h.inspect.mutations()).toHaveLength(0)
  })
})

// Власний запис осів `ok` → новіша мутація в черзі, чия версія дорівнює
// версії «до», бере версію «після» (`client-write.md` «Черга ключа запису й доказ бази»).
describe("the version of a key queue successor on the version path (client-write.md «Черга ключа запису й доказ бази»)", () => {
  const sent = (h: Harness) =>
    h.port.requests.map((r) => r.operation as Record<string, unknown>)

  it("an update, then a markDeletion of the key: both ok, the mark sends the update's version", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.hold = true
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    const mark = h.core.markDeletion(TASK, K, true, {
      expectedVersion: version,
    })
    h.port.release()
    expect((await first.settled).ok).toBe(true)
    await settle()
    h.port.release()
    expect(await mark.settled).toMatchObject({ ok: true })
    expect(sent(h)[1]).toMatchObject({
      action: "markDeletion",
      expectedVersion: version + 1,
    })
    expect(h.fake.row(TASK, K)!.values.deletionMark).toBe(true)
  })

  it("an update without baseValues of another field behind an update: both ok", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.hold = true
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    // Поле `notes` попередник не несе: клітинки немає, лише версія.
    const second = h.core.update(
      TASK,
      K,
      { notes: "b" },
      { expectedVersion: version }
    )
    h.port.release()
    expect((await first.settled).ok).toBe(true)
    await settle()
    h.port.release()
    expect(await second.settled).toMatchObject({ ok: true })
    expect(sent(h)[1]).toMatchObject({ expectedVersion: version + 1 })
    expect(h.fake.row(TASK, K)!.values).toMatchObject({
      title: "a",
      notes: "b",
    })
  })

  it("a predecessor refused after a foreign change gives no version: the mark sends the caller's and gets the server's conflict", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.hold = true
    let foreign = true
    h.port.before = () => {
      if (!foreign) return
      foreign = false
      h.fake.edit(TASK, K, { notes: "theirs" })
    }
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    const mark = h.core.markDeletion(TASK, K, true, {
      expectedVersion: version,
    })
    h.port.release()
    expect(await first.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict" },
    })
    await settle()
    h.port.release()
    // Чужу зміну, якої користувач не бачив, позначка не перекриває.
    expect(await mark.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict", reason: "version" },
    })
    expect(sent(h)[1]).toMatchObject({
      action: "markDeletion",
      expectedVersion: version,
    })
    expect(h.fake.row(TASK, K)!.values.deletionMark).not.toBe(true)
  })

  // Відмова `session-changed` на самому ядрі (без хоста, що закрив би рантайм)
  // знімає лише свій запис і версії не рухає.
  it("a predecessor out by session-changed moves nothing: the successor sends the version the first write left", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.hold = true
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    const second = h.core.update(
      TASK,
      K,
      { title: "b" },
      { expectedVersion: version }
    )
    // Поле `notes` попередники не несуть: клітинки немає, лише версія.
    const third = h.core.update(
      TASK,
      K,
      { notes: "c" },
      { expectedVersion: version }
    )
    h.port.release()
    expect((await first.settled).ok).toBe(true)
    await settle()
    h.port.refuse = {
      code: "command.unauthenticated",
      reason: "session-changed",
      fate: "not_applied",
    }
    h.port.release()
    expect(await second.settled).toMatchObject({
      ok: false,
      error: { code: "command.unauthenticated" },
    })
    await settle()
    expect(h.inspect.mutations().map((m) => m.id)).toEqual([third.id])
    expect(sent(h)).toHaveLength(3)
    expect(sent(h)[2]).toMatchObject({
      values: { notes: "c" },
      expectedVersion: version + 1,
    })
    h.port.refuse = undefined
    h.port.release()
    expect(await third.settled).toMatchObject({ ok: true })
  })

  it("a chain of own version-path writes: an update, a mark, then an update of another field — all ok", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.hold = true
    const calls = [
      h.core.update(TASK, K, { title: "a" }, { expectedVersion: version }),
      h.core.markDeletion(TASK, K, true, { expectedVersion: version }),
      h.core.update(TASK, K, { notes: "b" }, { expectedVersion: version }),
    ]
    for (const call of calls) {
      h.port.release()
      expect(await call.settled).toMatchObject({ ok: true })
      await settle()
    }
    expect(sent(h).map((op) => op.expectedVersion)).toEqual([
      version,
      version + 1,
      version + 2,
    ])
  })

  it("an own write over a foreign change took the row from a version the mark did not see: the mark keeps the caller's and gets the server's conflict", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.hold = true
    let foreign = true
    h.port.before = () => {
      if (!foreign) return
      foreign = false
      h.fake.edit(TASK, K, { notes: "theirs" })
    }
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    const mark = h.core.markDeletion(TASK, K, true, {
      expectedVersion: version,
    })
    h.port.release()
    expect((await first.settled).ok).toBe(true)
    await settle()
    h.port.release()
    // Чужу зміну `notes` користувач не бачив: позначка її не перекриває.
    expect(await mark.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict", reason: "version" },
    })
    expect(sent(h)[1]).toMatchObject({ expectedVersion: version })
  })

  /**
   * На об'єкті з `beforeWrite` сервер судить `update` з `baseValues`
   * версією; рух версії від виду звірки не залежить.
   */
  it("update(base) judged by version, then markDeletion — no conflict, the mark sends the version the update left", async () => {
    const h = harness(undefined, { beforeWrite: [TASK] })
    const { version } = await mounted(h)
    h.port.hold = true
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    const mark = h.core.markDeletion(TASK, K, true, {
      expectedVersion: version,
    })
    h.port.release()
    expect((await first.settled).ok).toBe(true)
    await settle()
    h.port.release()
    expect(await mark.settled).toMatchObject({ ok: true })
    expect(sent(h)[1]).toMatchObject({
      action: "markDeletion",
      expectedVersion: version + 1,
    })
    expect(h.fake.row(TASK, K)!.values.deletionMark).toBe(true)
  })

  it("the chain: update(base), update(base), markDeletion on beforeWrite — no conflict, the mark sends the last written version", async () => {
    const h = harness(undefined, { beforeWrite: [TASK] })
    const { version } = await mounted(h)
    h.port.hold = true
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    const second = h.core.update(
      TASK,
      K,
      { title: "b" },
      { expectedVersion: version, baseValues: { title: "a" } }
    )
    const mark = h.core.markDeletion(TASK, K, true, {
      expectedVersion: version,
    })
    h.port.release()
    expect((await first.settled).ok).toBe(true)
    await settle()
    h.port.release()
    expect((await second.settled).ok).toBe(true)
    await settle()
    h.port.release()
    expect(await mark.settled).toMatchObject({ ok: true })
    expect(sent(h).map((op) => [op.action, op.expectedVersion])).toEqual([
      ["update", version],
      ["update", version + 1],
      ["markDeletion", version + 2],
    ])
  })

  it("a stale base behind an own ok write judged by version: conflict without a run, the written value intact", async () => {
    const h = harness(undefined, { beforeWrite: [TASK] })
    const { version } = await mounted(h)
    h.port.hold = true
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    const second = h.core.update(
      TASK,
      K,
      { title: "b" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    h.port.release()
    expect((await first.settled).ok).toBe(true)
    await settle()
    h.port.release()
    expect(await second.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict", reason: "fields" },
    })
    expect(h.port.runs).toBe(1)
    expect(h.fake.row(TASK, K)!.values.title).toBe("a")
  })

  it("a based write over a foreign change moves nothing: the mark keeps the version of the first write and gets the server's conflict", async () => {
    const h = harness(undefined, { beforeWrite: [TASK] })
    const { version } = await mounted(h)
    h.port.hold = true
    h.port.transform = withoutRows
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    // Старт другої звіряє рядок, перечитаний після чужої зміни.
    const second = h.core.update(
      TASK,
      K,
      { title: "b" },
      { expectedVersion: version + 1, baseValues: { title: "a" } }
    )
    const mark = h.core.markDeletion(TASK, K, true, {
      expectedVersion: version,
    })
    holdReads(h.fake)
    h.port.release()
    await settle()
    h.fake.edit(TASK, K, { notes: "theirs" })
    h.fake.hold = undefined
    h.port.transform = undefined
    h.fake.deliverAll()
    await settle()
    expect((await first.settled).ok).toBe(true)
    h.port.release()
    await settle()
    h.port.release()
    await settle()
    expect((await second.settled).ok).toBe(true)
    // Друга записала над чужою зміною: її «до» — не версія, яку лишила
    // перша, тож позначка лишається на версії першої.
    expect(sent(h).map((op) => [op.action, op.expectedVersion])).toEqual([
      ["update", version],
      ["update", version + 2],
      ["markDeletion", version + 1],
    ])
    expect(await mark.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict", reason: "version" },
    })
    expect(h.fake.row(TASK, K)!.values.deletionMark).not.toBe(true)
  })

  /**
   * `rebase` веде запис над чужою зміною: його «до» — вже не версія, яку
   * бачив викликач позначки.
   */
  it("update(base) rebased over a foreign change moves no version: the row before it is not the one the mark saw, so the mark sends the caller's and gets the server's conflict", async () => {
    const h = harness(undefined, { beforeWrite: [TASK] })
    const { version } = await mounted(h)
    let runs = 0
    h.port.before = () => {
      // Чужа зміна іншого поля між стартом спроби й її `run`.
      if (runs++ === 0) h.fake.edit(TASK, K, { notes: "theirs" })
    }
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    const mark = h.core.markDeletion(TASK, K, true, {
      expectedVersion: version,
    })
    expect((await first.settled).ok).toBe(true)
    expect(await mark.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict", reason: "version" },
    })
    // Перша спроба й повтор від версії рядка після чужої зміни; позначка — від
    // версії викликача, не успадкованої.
    expect(sent(h).map((op) => [op.action, op.expectedVersion])).toEqual([
      ["update", version],
      ["update", version + 1],
      ["markDeletion", version],
    ])
    expect(h.fake.row(TASK, K)!.values.deletionMark).not.toBe(true)
  })

  it("the chain: a write rebased over a foreign change moves nothing further — the mark gets the server's conflict", async () => {
    const h = harness(undefined, { beforeWrite: [TASK] })
    const { version } = await mounted(h)
    let runs = 0
    h.port.before = () => {
      // Чужа зміна перед другим `run`: ланка шле версію запису попередника.
      if (runs++ === 1) h.fake.edit(TASK, K, { notes: "theirs" })
    }
    const p = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    const b = h.core.update(
      TASK,
      K,
      { title: "b" },
      { expectedVersion: version, baseValues: { title: "a" } }
    )
    const mark = h.core.markDeletion(TASK, K, true, {
      expectedVersion: version,
    })
    expect((await p.settled).ok).toBe(true)
    expect((await b.settled).ok).toBe(true)
    expect(await mark.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict", reason: "version" },
    })
    expect(sent(h).map((op) => [op.action, op.expectedVersion])).toEqual([
      ["update", version],
      ["update", version + 1],
      ["update", version + 2],
      ["markDeletion", version + 1],
    ])
    expect(h.fake.row(TASK, K)!.values.deletionMark).not.toBe(true)
  })

  it("a write over a newer version than the mark saw moves nothing: the mark sends the caller's", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.fake.edit(TASK, K, { notes: "theirs" })
    h.port.hold = true
    // Перша правка — від новішої версії, друга — від тієї, що бачив викликач.
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version + 1 }
    )
    const mark = h.core.markDeletion(TASK, K, true, {
      expectedVersion: version,
    })
    h.port.release()
    expect((await first.settled).ok).toBe(true)
    await settle()
    h.port.release()
    expect(await mark.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict", reason: "version" },
    })
    expect(sent(h)[1]).toMatchObject({ expectedVersion: version })
  })

  it("an answer without rows: the mark takes the version of its change", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.hold = true
    h.port.transform = withoutRows
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    const mark = h.core.markDeletion(TASK, K, true, {
      expectedVersion: version,
    })
    h.port.release()
    expect((await first.settled).ok).toBe(true)
    await settle()
    h.port.transform = undefined
    h.port.release()
    await settle()
    expect(await mark.settled).toMatchObject({ ok: true })
    expect(sent(h)[1]).toMatchObject({ expectedVersion: version + 1 })
  })

  it("a foreign write before the confirmation re-read: every successor sends the version of the first write and gets the server's conflict", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.hold = true
    h.port.transform = withoutRows
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    const second = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    const mark = h.core.markDeletion(TASK, K, true, {
      expectedVersion: version,
    })
    holdReads(h.fake)
    h.port.release()
    await settle()
    // Чужий запис до перечитування підтвердження першої: друга без бази шле
    // версію першої, а не перечитаного рядка.
    h.fake.edit(TASK, K, { notes: "theirs" })
    h.fake.hold = undefined
    h.port.transform = undefined
    h.fake.deliverAll()
    await settle()
    expect((await first.settled).ok).toBe(true)
    h.port.release()
    await settle()
    expect(await second.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict", reason: "version" },
    })
    h.port.release()
    await settle()
    expect(sent(h).map((op) => [op.action, op.expectedVersion])).toEqual([
      ["update", version],
      ["update", version + 1],
      ["markDeletion", version + 1],
    ])
    expect(await mark.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict", reason: "version" },
    })
    expect(h.fake.row(TASK, K)!.values.deletionMark).not.toBe(true)
  })

  it("a cancelled predecessor gives no version: the mark takes the one before it", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.hold = true
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    const second = h.core.update(
      TASK,
      K,
      { title: "b" },
      { expectedVersion: version }
    )
    const mark = h.core.markDeletion(TASK, K, true, {
      expectedVersion: version,
    })
    h.port.release()
    expect((await first.settled).ok).toBe(true)
    await settle()
    // Другий відмовлено; поки перечитування підтвердження в дорозі,
    // користувач його скасовує, тож позначка ще не стартувала.
    h.port.refuse = { code: "command.internal", fate: "not_applied" }
    holdReads(h.fake)
    h.port.release()
    expect(await second.settled).toMatchObject({ ok: false })
    await settle()
    h.port.refuse = undefined
    expect(h.port.runs).toBe(2)
    mutationOf(rowOf(card))!.cancel!()
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    h.port.release()
    expect(await mark.settled).toMatchObject({ ok: true })
    expect(sent(h)[2]).toMatchObject({
      action: "markDeletion",
      expectedVersion: version + 1,
    })
  })
})

/*
 * Базою є пара «номер і епоха» (`client-write.md` «`update`: база — клітинки й
 * версія»). Епоху на дроті судить `overlay-epoch.test.ts`, а тут — чи рушив
 * версію власний запис черги: рухає лише мутацію своєї епохи. Рушена чужа мутація
 * тихо стерла б значення, якого її автор не бачив.
 */
describe("the version epoch of a queued mutation", () => {
  const versions = (h: Harness) =>
    h.port.requests.map(
      (r) => (r.operation as { expectedVersion?: number }).expectedVersion
    )

  /** Lets every held `run` go until the queue is empty. */
  const drain = async (h: Harness, runs: number) => {
    for (let i = 0; i < runs; i++) {
      h.port.release()
      await settle()
    }
  }

  it("two mutations of different epochs and an equal number: only the one of the answer's epoch moves", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.hold = true
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version, versionEpoch: EPOCH }
    )
    const foreignMark = h.core.markDeletion(TASK, K, true, {
      expectedVersion: version,
      versionEpoch: OTHER_EPOCH,
    })
    const foreignEdit = h.core.update(
      TASK,
      K,
      { notes: "old draft" },
      { expectedVersion: version, versionEpoch: OTHER_EPOCH }
    )
    const own = h.core.update(
      TASK,
      K,
      { notes: "own" },
      { expectedVersion: version, versionEpoch: EPOCH }
    )
    await drain(h, 4)
    expect(await first.settled).toMatchObject({ ok: true })
    for (const foreign of [foreignMark, foreignEdit])
      expect(await foreign.settled).toMatchObject({
        ok: false,
        error: { code: "command.conflict", reason: "version" },
      })
    expect(await own.settled).toMatchObject({ ok: true })
    expect(versions(h)).toEqual([version, version, version, version + 1])
    expect(h.fake.row(TASK, K)!.values).toMatchObject({ notes: "own" })
  })

  /** Another key switches the session: the row of `K` stays in `EPOCH`. */
  async function switched(h: Harness) {
    h.fake.insert(TASK, taskValues(2))
    const other = h.core.view({ kind: "keys", object: TASK, keys: [key(2)] })
    watch(other)
    await settle()
    return async () => {
      h.fake.epoch = OTHER_EPOCH
      other.refresh()
      await settle()
      expect(h.inspect.versionEpochs().current).toBe(OTHER_EPOCH)
    }
  }

  it("no epoch of the caller: the number of the held row belongs to the row's epoch, not to the session's", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    const switchEpoch = await switched(h)
    h.port.hold = true
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      // Пару нової епохи дано явно: інакше сервер відхилив би й першу.
      { expectedVersion: version, versionEpoch: OTHER_EPOCH }
    )
    await switchEpoch()
    expect(shown(rowOf(card))).toMatchObject({ version, versionEpoch: EPOCH })
    const second = h.core.update(
      TASK,
      K,
      { notes: "over the old row" },
      { expectedVersion: version }
    )
    await drain(h, 2)
    expect(await first.settled).toMatchObject({ ok: true })
    expect(await second.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict", reason: "version" },
    })
    expect(versions(h)).toEqual([version, version])
  })

  it("no epoch of the caller and another number than the held row's: the session's epoch", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    const switchEpoch = await switched(h)
    const newer = h.fake.edit(TASK, K, { title: "restored" })
    await switchEpoch()
    expect(shown(rowOf(card))).toMatchObject({ version, versionEpoch: EPOCH })
    expect(newer).not.toBe(version)
    h.port.hold = true
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: newer }
    )
    const second = h.core.update(
      TASK,
      K,
      { notes: "b" },
      { expectedVersion: newer }
    )
    await drain(h, 2)
    expect(await first.settled).toMatchObject({ ok: true })
    expect(await second.settled).toMatchObject({ ok: true })
    expect(versions(h)).toEqual([newer, newer + 1])
  })

  it.each([null, "", "x", 7, "E".repeat(64)])(
    "a versionEpoch that is not an epoch (%j) is data.version-required, before the journal and the transport",
    async (versionEpoch) => {
      const h = harness()
      const { version } = await mounted(h)
      const options = { expectedVersion: version, versionEpoch } as never
      const refusal = expect.objectContaining({ code: "data.version-required" })
      expect(() => h.core.update(TASK, K, { title: "x" }, options)).toThrow(
        refusal
      )
      expect(() => h.core.markDeletion(TASK, K, true, options)).toThrow(refusal)
      expect(h.port.runs).toBe(0)
      expect(h.inspect.mutations()).toHaveLength(0)
    }
  )
})

/*
 * Відмова `conflict` `version` запускає повтор версійного шляху
 * лише з `not_applied` (`docs/architecture/client-write.md` «Помилки»). Сценарій, де повтор справді
 * йде: база, чужа зміна іншого поля (клітинка бази та сама), нова версія,
 * перечитування завершено.
 */
describe("the version path retries only a refusal that wrote nothing", () => {
  async function versionRefused(fate: "not_applied" | "applied" | "unknown") {
    const h = harness(undefined, { beforeWrite: [TASK] })
    const { card, version } = await mounted(h)
    const theirs = h.fake.edit(TASK, K, { notes: "theirs" })
    h.port.refuse = {
      code: "command.conflict",
      reason: "version",
      currentVersion: theirs,
      fate,
    }
    holdReads(h.fake)
    const m = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    await settle()
    expect(h.port.runs).toBe(1)
    // Друга відповідь сервера — його власна: повтор пройшов би.
    h.port.refuse = undefined
    h.fake.hold = undefined
    h.fake.deliverAll()
    const result = await m.settled
    await settle()
    return { h, card, m, result, version, theirs }
  }

  it("not_applied (the control): the re-read settles and the second run writes", async () => {
    const { h, card, result, theirs } = await versionRefused("not_applied")
    expect(result).toMatchObject({ ok: true })
    expect(h.port.runs).toBe(2)
    expect(h.port.requests[1]!.operation).toMatchObject({
      expectedVersion: theirs,
      expectedValues: { title: "t1" },
    })
    expect(h.fake.row(TASK, K)!.values).toMatchObject({
      title: "a",
      notes: "theirs",
    })
    expect(mutationOf(shown(rowOf(card)))).toBeUndefined()
  })

  it.each(["unknown", "applied"] as const)(
    "%s: no rebase, no second run — the mutation is unknown with dismiss only",
    async (fate) => {
      const { h, card, m, result } = await versionRefused(fate)
      expect(result).toEqual({
        ok: false,
        error: {
          code: "command.conflict",
          reason: "version",
          currentVersion: h.fake.row(TASK, K)!.version,
          fate,
        },
      })
      expect(h.port.runs).toBe(1)
      expect(h.fake.row(TASK, K)!.values.title).toBe("t1")
      const member = mutationOf(shown(rowOf(card)))!
      expect(member).toMatchObject({ id: m.id, state: "unknown" })
      expect(
        Object.keys(member).filter(
          (k) => k !== "id" && k !== "state" && k !== "error"
        )
      ).toEqual(["dismiss"])
    }
  )
})
